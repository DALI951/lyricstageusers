import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Clock,
  Disc3,
  Heart,
  Languages,
  Loader2,
  Music2,
  Play,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../lib/api.js';

function formatHoursMin(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (hrs > 0) return `${hrs}h ${mins}m`;
  if (mins > 0) return `${mins}m`;
  return `${s}s`;
}

export default function StatsModal({
  open,
  onClose,
  onPlaySong,
  onDeleteSong,
  onLibraryChanged,
  onNotify = null,
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [error, setError] = useState('');

  const loadHealth = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.getLibraryHealth();
      setData(res);
    } catch (err) {
      setError(err?.message || 'Could not load library stats.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) loadHealth();
  }, [open]);

  if (!open) return null;

  const syncedPct =
    data && data.totalSongs > 0 ? Math.round((data.syncedCount / data.totalSongs) * 100) : 0;
  const maxMoodCount = Math.max(1, ...(data?.moodBreakdown || []).map((m) => m.count));

  const handleBatchLyrics = async () => {
    setBatchBusy(true);
    try {
      const res = await api.batchFetchMissingLyrics(15);
      onNotify?.(
        res.matched > 0
          ? `Fetched lyrics for ${res.matched}/${res.checked} songs (${res.synced} synced)!`
          : `Checked ${res.checked} songs — no new LRCLIB matches found.`,
        res.matched > 0 ? 'good' : 'info',
        4200
      );
      await onLibraryChanged?.();
      await loadHealth();
    } catch (err) {
      onNotify?.(err?.message || 'Batch lyrics fetch failed.', 'error');
    } finally {
      setBatchBusy(false);
    }
  };

  const handleDeleteDup = async (song) => {
    if (!onDeleteSong) return;
    await onDeleteSong(song.id, song.title);
    await loadHealth();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-wide" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-head">
          <div>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <BarChart3 size={18} />
              Listening Stats &amp; Library Health
            </h2>
            <p className="modal-sub">Your personal karaoke wrapped, top vibes &amp; one-click library cleanup</p>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <button type="button" className="btn-ghost btn-xs" onClick={loadHealth} disabled={loading}>
              <RefreshCw size={12} className={loading ? 'spin' : ''} />
              Refresh
            </button>
            <button type="button" className="icon-btn" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="modal-body">
          {loading && !data ? (
            <div className="insights-loading">
              <Loader2 size={24} className="spin" />
              <p>Crunching your music stats…</p>
            </div>
          ) : error ? (
            <div className="alert-banner alert-error">{error}</div>
          ) : data ? (
            <div className="stats-dashboard">
              {/* KPI Grid */}
              <div className="stats-kpi-grid">
                <div className="stats-kpi">
                  <Music2 size={15} />
                  <strong>{data.totalSongs}</strong>
                  <span>Total Tracks</span>
                </div>
                <div className="stats-kpi">
                  <Play size={15} />
                  <strong>{data.totalPlays}</strong>
                  <span>Total Plays</span>
                </div>
                <div className="stats-kpi">
                  <Clock size={15} />
                  <strong>{formatHoursMin(data.estimatedListeningSec)}</strong>
                  <span>Est. Listening</span>
                </div>
                <div className="stats-kpi">
                  <Sparkles size={15} />
                  <strong>{syncedPct}%</strong>
                  <span>Synced Karaoke</span>
                </div>
                <div className="stats-kpi">
                  <Languages size={15} />
                  <strong>{data.translatedCount}</strong>
                  <span>Translated</span>
                </div>
                <div className="stats-kpi">
                  <Heart size={15} />
                  <strong>{data.favoriteCount}</strong>
                  <span>Favorites</span>
                </div>
              </div>

              {/* Mood Breakdown */}
              {data.moodBreakdown?.length > 0 && (
                <div className="stats-section">
                  <div className="pop-section-label">Your Sound Atmosphere &amp; Moods</div>
                  <div className="stats-mood-list">
                    {data.moodBreakdown.slice(0, 6).map((m) => (
                      <div key={m.label} className="stats-mood-row">
                        <span className="stats-mood-name">
                          <span className="pal-dot" style={{ background: m.accent }} />
                          {m.label}
                        </span>
                        <div className="stats-bar-track">
                          <div
                            className="stats-bar-fill"
                            style={{
                              width: `${Math.max(8, (m.count / maxMoodCount) * 100)}%`,
                              background: m.accent,
                            }}
                          />
                        </div>
                        <span className="mono-val">{m.count}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Top Played Songs + Top Artists */}
              <div className="stats-two-col">
                <div className="stats-section">
                  <div className="pop-section-label">Most Played Tracks</div>
                  {data.topSongs?.length > 0 ? (
                    <div className="stats-rank-list">
                      {data.topSongs.slice(0, 6).map((s, idx) => (
                        <button
                          key={s.id}
                          type="button"
                          className="stats-rank-row"
                          onClick={() => {
                            onPlaySong?.(s.id);
                            onClose();
                          }}
                        >
                          <span className="stats-rank-num">#{idx + 1}</span>
                          <span className="stats-rank-main">
                            <strong>{s.title}</strong>
                            <small>{s.artist || s.source}</small>
                          </span>
                          <span className="mono-val">{s.playCount} plays</span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="studio-hint">Play some tracks to build your leaderboard!</p>
                  )}
                </div>

                <div className="stats-section">
                  <div className="pop-section-label">Top Artists</div>
                  {data.topArtists?.length > 0 ? (
                    <div className="stats-rank-list">
                      {data.topArtists.slice(0, 6).map((a, idx) => (
                        <div key={a.artist} className="stats-rank-row is-static">
                          <span className="stats-rank-num">#{idx + 1}</span>
                          <span className="stats-rank-main">
                            <strong>{a.artist}</strong>
                            <small>{a.songs} track{a.songs === 1 ? '' : 's'}</small>
                          </span>
                          <span className="mono-val">{a.plays} plays</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="studio-hint">No artist stats yet.</p>
                  )}
                </div>
              </div>

              {/* Library Health & One-Click Fixers */}
              <div className="stats-section">
                <div className="pop-section-label">Library Health &amp; Cleanup</div>
                <div className="stats-health-row">
                  <div>
                    <strong>{data.missingLyricsIds?.length || 0} songs missing synced lyrics</strong>
                    <p className="studio-hint" style={{ margin: '2px 0 0' }}>
                      {data.withAudioCount}/{data.totalSongs} have offline audio · {data.stemsCount} have AI stems cached
                    </p>
                  </div>
                  {(data.missingLyricsIds?.length || 0) > 0 && (
                    <button
                      type="button"
                      className="btn-accent btn-sm"
                      disabled={batchBusy}
                      onClick={handleBatchLyrics}
                    >
                      {batchBusy ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                      {batchBusy ? 'Fetching…' : 'Auto-Fetch Missing Lyrics (Free)'}
                    </button>
                  )}
                </div>

                {data.duplicates?.length > 0 && (
                  <div className="stats-dup-box">
                    <div className="stats-dup-head">
                      <AlertTriangle size={14} />
                      <span>
                        Found {data.duplicates.length} possible duplicate group
                        {data.duplicates.length === 1 ? '' : 's'}
                      </span>
                    </div>
                    {data.duplicates.map((grp, i) => (
                      <div key={i} className="stats-dup-group">
                        <small className="studio-hint">{grp.reason}:</small>
                        {grp.songs.map((s) => (
                          <div key={s.id} className="stats-dup-item">
                            <span>
                              <strong>{s.title}</strong>
                              <small>
                                {' '}· {s.artist || s.source} · {s.cueCount} lines
                                {s.hasAudio ? ' · Audio ✓' : ''}
                              </small>
                            </span>
                            <button
                              type="button"
                              className="btn-ghost btn-xs"
                              onClick={() => handleDeleteDup(s)}
                              title="Delete duplicate copy"
                            >
                              <Trash2 size={12} /> Remove
                            </button>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                )}

                {data.duplicates?.length === 0 && (data.missingLyricsIds?.length || 0) === 0 && (
                  <p className="studio-hint" style={{ color: '#6ee7b7', marginTop: 8 }}>
                    <Disc3 size={12} style={{ verticalAlign: '-2px', marginRight: 5 }} />
                    Your library is spotless — zero duplicates and every track has synced lyrics!
                  </p>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
