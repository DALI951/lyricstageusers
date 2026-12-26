import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Clock,
  Copy,
  Disc3,
  Heart,
  Languages,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../lib/api.js';
import {
  CURRENT_LYRICS_ENGINE_VERSION,
  formatOriginLabel,
  formatVersionBadge,
} from '../lib/lyrics-engine-ui.js';

function formatHoursMin(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

const SCOPE_OPTIONS = [
  { id: 'outdated', label: 'Outdated / Legacy', hint: 'Songs below v2.8.0 AI engine' },
  { id: 'all', label: 'All Songs (even with lyrics)', hint: 'Re-analyze every song directly from audio with AI' },
  { id: 'ai_and_asr', label: 'Old AI / YT Captions', hint: 'Replace old captions & timing with fresh Gemini AI' },
  { id: 'missing', label: 'Missing / Unsynced', hint: 'Songs without synced lyrics or notes yet' },
];

const MODE_OPTIONS = [
  {
    id: 'ai_full',
    label: 'AI Full Audio Scan (Lyrics + Timing + Notes)',
    hint: 'Gemini listens directly to the audio for exact verbatim lyrics, sound-locked word sync, and musical notes (auto-detects instrumentals)',
  },
  {
    id: 'ai_notes_only',
    label: 'AI Musical Notes Only',
    hint: 'Keeps existing lyrics untouched; listens to the audio to generate synced melody notes, chords, instruments & key',
  },
];

export default function StatsModal({
  open,
  settings,
  rescanProgress,
  onClose,
  onPlaySong,
  onDeleteSong,
  onLibraryChanged,
  onSettingsSaved,
  onNotify,
}) {
  const [health, setHealth] = useState(null);
  const [loading, setLoading] = useState(false);
  const [rescanStatus, setRescanStatus] = useState(null);
  const [startingRescan, setStartingRescan] = useState(false);
  const [cancellingRescan, setCancellingRescan] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);

  const [scope, setScope] = useState('outdated');
  const [mode, setMode] = useState('ai_full');
  const [protectManual, setProtectManual] = useState(settings?.protectManualLyrics !== false);
  const [policy, setPolicy] = useState(settings?.lyricsEnginePolicy || 'new_only');

  useEffect(() => {
    if (settings) {
      setPolicy(settings.lyricsEnginePolicy || 'new_only');
      setProtectManual(settings.protectManualLyrics !== false);
    }
  }, [settings]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [h, rs] = await Promise.all([
        api.getLibraryHealth(),
        api.getLibraryLyricsRescanStatus().catch(() => null),
      ]);
      setHealth(h);
      if (rs) setRescanStatus(rs);
    } catch (err) {
      onNotify?.(err?.message || 'Could not load library stats.', 'error', 4000);
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    if (open) load();
  }, [open, load]);

  useEffect(() => {
    if (!open || !rescanProgress) return;
    setRescanStatus(rescanProgress);
    if (!rescanProgress.running && rescanProgress.finishedAt) {
      api.getLibraryHealth().then(setHealth).catch(() => {});
    }
  }, [open, rescanProgress]);

  if (!open) return null;

  const isRunning = Boolean(rescanStatus?.running);
  const eng = health?.engineBreakdown || null;
  const currentEngineVer = health?.currentLyricsEngineVersion || CURRENT_LYRICS_ENGINE_VERSION;

  const handlePolicyChange = async (nextPolicy) => {
    setPolicy(nextPolicy);
    setSavingPolicy(true);
    try {
      const updated = await api.saveSettings({ lyricsEnginePolicy: nextPolicy });
      onSettingsSaved?.(updated);
      onNotify?.(
        nextPolicy === 'auto_upgrade_outdated'
          ? `Engine Policy: auto-upgrading outdated songs to v${currentEngineVer} as you play.`
          : `Engine Policy: using v${currentEngineVer} engine for newly added songs only.`,
        'good',
        3600
      );
    } catch (err) {
      onNotify?.(err?.message || 'Could not save engine policy.', 'error', 4000);
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleProtectManualToggle = async (checked) => {
    setProtectManual(checked);
    try {
      const updated = await api.saveSettings({ protectManualLyrics: checked });
      onSettingsSaved?.(updated);
    } catch {
      // keep local toggle even if save fails
    }
  };

  const handleStartRescan = async () => {
    if (isRunning || startingRescan) return;
    setStartingRescan(true);
    try {
      const res = await api.startLibraryLyricsRescan({
        scope,
        mode,
        protectManual,
      });
      setRescanStatus(res);
      if (!res.started) {
        onNotify?.(res.message || 'No songs matched the selected scope.', 'info', 3600);
      } else {
        onNotify?.(
          `Started v${currentEngineVer} rescan for ${res.total} song${res.total === 1 ? '' : 's'}…`,
          'info',
          3500
        );
      }
    } catch (err) {
      onNotify?.(err?.message || 'Could not start lyric rescan.', 'error', 4500);
    } finally {
      setStartingRescan(false);
    }
  };

  const handleCancelRescan = async () => {
    if (!isRunning || cancellingRescan) return;
    setCancellingRescan(true);
    try {
      const res = await api.cancelLibraryLyricsRescan();
      setRescanStatus(res);
      onNotify?.('Stopping rescan — already-upgraded songs are saved.', 'info', 3500);
    } catch (err) {
      onNotify?.(err?.message || 'Could not stop rescan.', 'error', 4000);
    } finally {
      setCancellingRescan(false);
    }
  };

  const handleDeleteDuplicate = async (song) => {
    if (!song?.id) return;
    await onDeleteSong?.(song.id);
    await load();
  };

  const progressPct =
    rescanStatus && rescanStatus.total > 0
      ? Math.min(100, Math.round((rescanStatus.processed / rescanStatus.total) * 100))
      : 0;

  const selectedScopeCount = (() => {
    if (!eng) return null;
    if (scope === 'outdated') return eng.outdatedCount;
    if (scope === 'all') return protectManual ? Math.max(0, eng.total - eng.manualCount) : eng.total;
    if (scope === 'ai_and_asr') return eng.aiAsrCount;
    if (scope === 'missing') return eng.missingCount;
    return eng.total;
  })();

  const topOrigins = Object.entries(eng?.byOrigin || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-wide stats-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div className="modal-title-row">
            <BarChart3 size={18} />
            <h2>Listening Insights &amp; Lyric Engine Studio</h2>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button type="button" className="btn-ghost btn-xs" onClick={load} disabled={loading}>
              <RefreshCw size={13} className={loading ? 'spin' : ''} /> Refresh
            </button>
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="modal-body stats-body">
          {loading && !health ? (
            <div className="stats-loading">
              <Loader2 size={22} className="spin" />
              <span>Analyzing your library…</span>
            </div>
          ) : health ? (
            <>
              {/* Summary KPI cards */}
              <div className="stats-kpi-grid">
                <div className="stats-kpi">
                  <Disc3 size={16} />
                  <strong>{health.totalSongs}</strong>
                  <span>Tracks ({health.totalPlaylists} playlists)</span>
                </div>
                <div className="stats-kpi">
                  <Play size={16} />
                  <strong>{health.totalPlays}</strong>
                  <span>Total Plays</span>
                </div>
                <div className="stats-kpi">
                  <Clock size={16} />
                  <strong>{formatHoursMin(health.estimatedListeningSec)}</strong>
                  <span>Listening Time</span>
                </div>
                <div className="stats-kpi">
                  <Heart size={16} />
                  <strong>{health.favoriteCount}</strong>
                  <span>Favorites</span>
                </div>
              </div>

              {/* Lyric Engine Version & Library Rescan Studio */}
              <div className="stats-section">
                <div className="stats-sec-head">
                  <h3>
                    <Sparkles size={15} /> Lyric Engine v{currentEngineVer} &amp; Library Rescan
                  </h3>
                  <span style={{ fontSize: 12, opacity: 0.78 }}>
                    {eng ? `${eng.currentCount}/${eng.total} on v${currentEngineVer}` : ''}
                  </span>
                </div>

                {/* Version & provenance pills */}
                {eng && (
                  <div className="health-pills" style={{ marginBottom: 10 }}>
                    <span className="health-pill ok">
                      <CheckCircle2 size={13} /> v{currentEngineVer} Current: {eng.currentCount}
                    </span>
                    <span className={`health-pill ${eng.outdatedCount > 0 ? 'warn' : 'ok'}`}>
                      <AlertTriangle size={13} /> Outdated / Legacy: {eng.outdatedCount}
                    </span>
                    <span className="health-pill">
                      AI / YT Auto-ASR: {eng.aiAsrCount}
                    </span>
                    <span className="health-pill">
                      DB / ID3 Verified: {eng.dbCount}
                    </span>
                    <span className="health-pill">
                      <ShieldCheck size={13} /> Manual Protected: {eng.manualCount}
                    </span>
                    <span className="health-pill">
                      <Languages size={13} /> {health.translatedCount} Translated
                    </span>
                  </div>
                )}

                {topOrigins.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
                    {topOrigins.map(([originKey, count]) => (
                      <span
                        key={originKey}
                        style={{
                          fontSize: 11,
                          padding: '3px 8px',
                          borderRadius: 999,
                          background: 'rgba(255,255,255,0.06)',
                          border: '1px solid rgba(255,255,255,0.1)',
                          color: 'rgba(255,255,255,0.82)',
                        }}
                      >
                        {formatOriginLabel(originKey)}: <strong>{count}</strong>
                      </span>
                    ))}
                  </div>
                )}

                {/* Engine Upgrade Policy toggle */}
                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: 12,
                    background: 'rgba(255,255,255,0.04)',
                    border: '1px solid rgba(255,255,255,0.1)',
                    marginBottom: 12,
                  }}
                >
                  <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>
                    Engine Rollout Policy (how new versions apply to your library)
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      disabled={savingPolicy}
                      className={`btn-xs ${policy === 'new_only' ? 'btn-primary' : 'btn-ghost'}`}
                      onClick={() => handlePolicyChange('new_only')}
                    >
                      New Songs Only
                    </button>
                    <button
                      type="button"
                      disabled={savingPolicy}
                      className={`btn-xs ${policy === 'auto_upgrade_outdated' ? 'btn-primary' : 'btn-ghost'}`}
                      onClick={() => handlePolicyChange('auto_upgrade_outdated')}
                    >
                      Auto-Upgrade Outdated Songs on Play
                    </button>
                  </div>
                  <div style={{ fontSize: 11.5, opacity: 0.72, marginTop: 6 }}>
                    {policy === 'auto_upgrade_outdated'
                      ? `Legacy songs automatically run Free Smart Upgrade (DBs + Auto-Align) to v${currentEngineVer} when played. Manually edited songs stay protected.`
                      : `Existing songs keep their current lyrics & engine version until you trigger a manual rescan below. Newly added songs always use v${currentEngineVer}.`}
                  </div>
                </div>

                {/* Rescan Scope */}
                <div style={{ marginBottom: 10 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>1. Which songs to rescan</div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {SCOPE_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={isRunning}
                        className={`btn-xs ${scope === opt.id ? 'btn-primary' : 'btn-ghost'}`}
                        onClick={() => setScope(opt.id)}
                        title={opt.hint}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Rescan Mode */}
                <div style={{ marginBottom: 10 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>2. Upgrade method</div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {MODE_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={isRunning}
                        className={`btn-xs ${mode === opt.id ? 'btn-primary' : 'btn-ghost'}`}
                        onClick={() => setMode(opt.id)}
                        title={opt.hint}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <div style={{ fontSize: 11.5, opacity: 0.72, marginTop: 5 }}>
                    {MODE_OPTIONS.find((m) => m.id === mode)?.hint}
                  </div>
                </div>

                {/* Protect Manual + Start / Stop buttons */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    flexWrap: 'wrap',
                    marginTop: 10,
                  }}
                >
                  <label className="checkbox-label" style={{ fontSize: 12.5 }}>
                    <input
                      type="checkbox"
                      disabled={isRunning}
                      checked={protectManual}
                      onChange={(e) => handleProtectManualToggle(e.target.checked)}
                    />
                    <span>Protect manually edited &amp; Tap-Synced lyrics</span>
                  </label>

                  <div style={{ display: 'flex', gap: 8 }}>
                    {isRunning ? (
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        style={{ color: '#fca5a5', borderColor: 'rgba(248,113,113,0.45)' }}
                        disabled={cancellingRescan || rescanStatus?.cancelRequested}
                        onClick={handleCancelRescan}
                      >
                        <Square size={13} fill="currentColor" />
                        {rescanStatus?.cancelRequested ? 'Stopping…' : 'Stop / Cancel'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn-primary btn-sm"
                        disabled={startingRescan || selectedScopeCount === 0}
                        onClick={handleStartRescan}
                      >
                        {startingRescan ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                        {selectedScopeCount != null
                          ? `Rescan ${selectedScopeCount} Song${selectedScopeCount === 1 ? '' : 's'}`
                          : 'Start Rescan'}
                      </button>
                    )}
                  </div>
                </div>

                {/* Live Rescan Progress & Per-Song Audit Log */}
                {rescanStatus && rescanStatus.total > 0 && (
                  <div
                    style={{
                      marginTop: 12,
                      padding: '10px 12px',
                      borderRadius: 12,
                      background: 'rgba(0,0,0,0.28)',
                      border: '1px solid rgba(255,255,255,0.1)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        fontSize: 12,
                        marginBottom: 6,
                      }}
                    >
                      <strong>
                        {isRunning
                          ? `Scanning ${rescanStatus.processed + 1}/${rescanStatus.total}: ${rescanStatus.currentTitle || '…'}`
                          : rescanStatus.cancelled
                            ? `Stopped at ${rescanStatus.processed}/${rescanStatus.total} (completed upgrades kept)`
                            : `Finished ${rescanStatus.processed}/${rescanStatus.total} songs`}
                      </strong>
                      <span className="mono-val">{progressPct}%</span>
                    </div>

                    <div
                      style={{
                        height: 6,
                        borderRadius: 999,
                        background: 'rgba(255,255,255,0.1)',
                        overflow: 'hidden',
                        marginBottom: 8,
                      }}
                    >
                      <div
                        style={{
                          height: '100%',
                          width: `${progressPct}%`,
                          background: rescanStatus.cancelled ? '#fbbf24' : 'var(--accent, #ff8cc6)',
                          transition: 'width 200ms ease',
                        }}
                      />
                    </div>

                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11.5, opacity: 0.85, marginBottom: 8 }}>
                      <span>Upgraded: <strong>{rescanStatus.upgraded || 0}</strong></span>
                      <span>Re-aligned: <strong>{rescanStatus.realigned || 0}</strong></span>
                      <span>Kept/Audited: <strong>{rescanStatus.unchanged || 0}</strong></span>
                      {(rescanStatus.skipped || 0) > 0 && <span>Skipped: <strong>{rescanStatus.skipped}</strong></span>}
                      {(rescanStatus.failed || 0) > 0 && (
                        <span style={{ color: '#fca5a5' }}>Failed: <strong>{rescanStatus.failed}</strong></span>
                      )}
                    </div>

                    {Array.isArray(rescanStatus.results) && rescanStatus.results.length > 0 && (
                      <div style={{ maxHeight: 165, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {rescanStatus.results.slice(0, 25).map((r, idx) => (
                          <div
                            key={`${r.songId}-${idx}`}
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              gap: 8,
                              fontSize: 11.5,
                              padding: '4px 6px',
                              borderRadius: 6,
                              background: 'rgba(255,255,255,0.03)',
                            }}
                          >
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '45%' }}>
                              <strong>{r.title}</strong>
                            </span>
                            <span
                              style={{
                                opacity: 0.82,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                color:
                                  r.status === 'upgraded' || r.status === 'realigned'
                                    ? '#6ee7b7'
                                    : r.status === 'failed'
                                      ? '#fca5a5'
                                      : 'inherit',
                              }}
                              title={r.detail}
                            >
                              {formatOriginLabel(r.beforeOrigin)} ({formatVersionBadge(r.beforeVersion)}) →{' '}
                              {formatOriginLabel(r.afterOrigin)} ({formatVersionBadge(r.afterVersion)})
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Library Health summary */}
              <div className="stats-section">
                <div className="stats-sec-head">
                  <h3>
                    <Activity size={15} /> Library Health
                  </h3>
                </div>
                <div className="health-pills">
                  <span className="health-pill ok">
                    <CheckCircle2 size={13} /> {health.syncedCount}/{health.totalSongs} Synced
                  </span>
                  <span className="health-pill">
                    <Disc3 size={13} /> {health.withAudioCount}/{health.totalSongs} With Audio
                  </span>
                  {health.stemsCount > 0 && (
                    <span className="health-pill">{health.stemsCount} AI Stems</span>
                  )}
                  {health.duplicates.length > 0 && (
                    <span className="health-pill warn">
                      <AlertTriangle size={13} /> {health.duplicates.length} Duplicate group
                      {health.duplicates.length === 1 ? '' : 's'}
                    </span>
                  )}
                </div>
              </div>

              {/* Duplicates */}
              {health.duplicates.length > 0 && (
                <div className="stats-section">
                  <div className="stats-sec-head">
                    <h3>
                      <Copy size={15} /> Potential Duplicates ({health.duplicates.length})
                    </h3>
                  </div>
                  <div className="dup-list">
                    {health.duplicates.map((grp, gi) => (
                      <div key={gi} className="dup-group">
                        <div className="dup-reason">{grp.reason}</div>
                        {grp.songs.map((s) => (
                          <div key={s.id} className="dup-row">
                            <div className="dup-meta">
                              <strong>{s.title}</strong>
                              <span>
                                {s.artist || 'Unknown'} · {s.source} · {formatOriginLabel(s.lyricsOrigin, s.timingSource)}{' '}
                                ({formatVersionBadge(s.lyricsEngineVersion)}) · {s.cueCount} lines
                              </span>
                            </div>
                            <div className="dup-actions">
                              <button
                                type="button"
                                className="btn-ghost btn-xs"
                                onClick={() => {
                                  onPlaySong?.(s.id);
                                  onClose();
                                }}
                              >
                                <Play size={12} /> Play
                              </button>
                              <button
                                type="button"
                                className="btn-ghost btn-xs dup-del"
                                onClick={() => handleDeleteDuplicate(s)}
                                title="Delete duplicate track"
                              >
                                <Trash2 size={12} /> Delete
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Mood Distribution */}
              {health.moodBreakdown.length > 0 && (
                <div className="stats-section">
                  <div className="stats-sec-head">
                    <h3>Mood Breakdown</h3>
                  </div>
                  <div className="mood-bars">
                    {health.moodBreakdown.slice(0, 6).map((m) => {
                      const pct = Math.max(8, Math.round((m.count / Math.max(1, health.totalSongs)) * 100));
                      return (
                        <div key={m.label} className="mood-bar-row">
                          <span className="mood-bar-label">{m.label}</span>
                          <div className="mood-bar-track">
                            <div
                              className="mood-bar-fill"
                              style={{ width: `${pct}%`, background: m.accent || '#ff8cc6' }}
                            />
                          </div>
                          <span className="mood-bar-val">
                            {m.count} ({m.plays}▶)
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Top Songs & Top Artists side-by-side */}
              <div className="stats-two-col">
                <div className="stats-section">
                  <div className="stats-sec-head">
                    <h3>Most Played Tracks</h3>
                  </div>
                  {health.topSongs.length === 0 ? (
                    <p className="stats-empty">Play a few songs to see your most-played chart!</p>
                  ) : (
                    <div className="top-list">
                      {health.topSongs.slice(0, 6).map((s, idx) => (
                        <button
                          key={s.id}
                          type="button"
                          className="top-row"
                          onClick={() => {
                            onPlaySong?.(s.id);
                            onClose();
                          }}
                        >
                          <span className="top-rank">#{idx + 1}</span>
                          <span className="top-name">
                            <strong>{s.title}</strong>
                            <small>{s.artist || 'Unknown'}</small>
                          </span>
                          <span className="top-plays">{s.playCount} plays</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="stats-section">
                  <div className="stats-sec-head">
                    <h3>Top Artists</h3>
                  </div>
                  {health.topArtists.length === 0 ? (
                    <p className="stats-empty">No artists yet.</p>
                  ) : (
                    <div className="top-list">
                      {health.topArtists.slice(0, 6).map((a, idx) => (
                        <div key={a.artist} className="top-row static">
                          <span className="top-rank">#{idx + 1}</span>
                          <span className="top-name">
                            <strong>{a.artist}</strong>
                            <small>{a.songs} track{a.songs === 1 ? '' : 's'}</small>
                          </span>
                          <span className="top-plays">{a.plays} plays</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
