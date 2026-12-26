import React, { useMemo, useRef, useState } from 'react';
import {
  Captions,
  Download,
  FileUp,
  Film,
  Heart,
  ListMusic,
  Maximize2,
  Minimize2,
  Moon,
  Pause,
  Pencil,
  Play,
  Repeat,
  Repeat1,
  RotateCcw,
  RotateCw,
  Shuffle,
  SkipBack,
  SkipForward,
  Sliders,
  SlidersHorizontal,
  Sparkles,
  Timer,
  Upload,
  Volume2,
  VolumeX,
  Wand2,
} from 'lucide-react';
import { formatTime } from '../lib/karaoke.js';
import { api } from '../lib/api.js';
import {
  formatOriginLabel,
  formatVersionBadge,
  isSongOutdatedEngine,
} from '../lib/lyrics-engine-ui.js';

const SPEEDS = [0.75, 0.85, 1, 1.1, 1.25];

export default function PlayerDock({
  song,
  isPlaying,
  isViewingOther = false,
  isSilentTimer = false,
  currentSec,
  durationSec,
  volume,
  muted,
  playbackRate,
  focusMode,
  isFullscreen,
  primaryTrack,
  secondaryTrack,
  busyAction,
  tapSyncActive,
  canPrev,
  canNext,
  shuffle = false,
  repeatMode = 'off',
  loopA = null,
  loopB = null,
  studioActive = false,
  queueCount = 0,
  sleepTimerMode = 'off',
  sleepTimerLabel = '',
  onSetSleepTimer = null,
  onTogglePlay,
  onSeekSec,
  onSkipSec,
  onPrev,
  onNext,
  onToggleShuffle,
  onCycleRepeat,
  onVolumeChange,
  onToggleMute,
  onPlaybackRateChange,
  onToggleFavorite,
  onAdjustOffset,
  onResetOffset,
  onStartTapSync,
  onRunAiSync,
  onGenerateNotes = null,
  onOpenRescanStudio = null,
  onAttachAudio,
  onImportSubtitles,
  onOpenEdit,
  onOpenVideoExport = null,
  onOpenStudio,
  onOpenQueue,
  onToggleFocus,
  onToggleFullscreen,
  onFocusPlayingSong = null,
}) {
  const barRef = useRef(null);
  const subInputRef = useRef(null);
  const [hoverInfo, setHoverInfo] = useState(null);
  const [syncMenuOpen, setSyncMenuOpen] = useState(false);
  const [sleepMenuOpen, setSleepMenuOpen] = useState(false);

  const safeDur = Math.max(durationSec || song?.durationSec || 0, 0.1);
  const progressPct = Math.min(100, Math.max(0, (currentSec / safeDur) * 100));
  const loopAPct = loopA !== null ? Math.min(100, Math.max(0, (loopA / safeDur) * 100)) : null;
  const loopBPct = loopB !== null ? Math.min(100, Math.max(0, (loopB / safeDur) * 100)) : null;

  const sectionMarkers = useMemo(() => {
    const cues = song?.cues || [];
    if (!cues.length || safeDur <= 1) return [];
    const markers = [];
    let lastSec = '';
    for (const c of cues) {
      if (c.section && c.section !== lastSec) {
        lastSec = c.section;
        const pct = Math.min(98, Math.max(1, (c.startMs / 1000 / safeDur) * 100));
        markers.push({
          pct,
          short: c.sectionShort || c.section.slice(0, 2).toUpperCase(),
          label: c.section,
          sec: c.startMs / 1000,
        });
      }
    }
    return markers;
  }, [song?.cues, safeDur]);

  const computeSecFromPointer = (clientX) => {
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return ratio * safeDur;
  };

  const handleBarPointerDown = (e) => {
    if (!song) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    onSeekSec(computeSecFromPointer(e.clientX));
  };

  const handleBarPointerMove = (e) => {
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const sec = ratio * safeDur;
    setHoverInfo({ pct: ratio * 100, sec });
    if (e.buttons === 1 && song) {
      onSeekSec(sec);
    }
  };

  const cycleSpeed = () => {
    const idx = SPEEDS.indexOf(playbackRate);
    const next = SPEEDS[(idx + 1) % SPEEDS.length];
    onPlaybackRateChange(next);
  };

  const offsetMs = song?.syncOffsetMs || 0;

  return (
    <footer className="player-dock">
      <input
        ref={subInputRef}
        type="file"
        accept=".lrc,.srt,.vtt,text/plain"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f && onImportSubtitles) onImportSubtitles(f);
        }}
      />

      {/* Full-width top glow progress scrubber with section markers + A-B loop band */}
      <div
        ref={barRef}
        className="dock-scrubber"
        onPointerDown={handleBarPointerDown}
        onPointerMove={handleBarPointerMove}
        onPointerLeave={() => setHoverInfo(null)}
        role="slider"
        aria-label="Seek track"
        aria-valuemin={0}
        aria-valuemax={Math.round(safeDur)}
        aria-valuenow={Math.round(currentSec)}
        tabIndex={0}
      >
        <div className="scrubber-rail">
          {loopAPct !== null && loopBPct !== null && loopBPct > loopAPct && (
            <div
              className="scrubber-loop-band"
              style={{ left: `${loopAPct}%`, width: `${loopBPct - loopAPct}%` }}
              title={`Loop ${formatTime(loopA)} → ${formatTime(loopB)}`}
            />
          )}
          <div className="scrubber-fill" style={{ width: `${progressPct}%` }} />
          {sectionMarkers.map((mk, i) => (
            <span
              key={i}
              className="scrubber-marker"
              style={{ left: `${mk.pct}%` }}
              title={`${mk.label} (${formatTime(mk.sec)})`}
            />
          ))}
          {loopAPct !== null && (
            <span className="scrubber-ab-pin" style={{ left: `${loopAPct}%` }} title={`Loop A (${formatTime(loopA)})`} />
          )}
          {loopBPct !== null && (
            <span className="scrubber-ab-pin" style={{ left: `${loopBPct}%` }} title={`Loop B (${formatTime(loopB)})`} />
          )}
          <div className="scrubber-thumb" style={{ left: `${progressPct}%` }} />
        </div>
        {hoverInfo && song && (
          <div className="scrubber-tooltip" style={{ left: `${hoverInfo.pct}%` }}>
            {formatTime(hoverInfo.sec)}
          </div>
        )}
      </div>

      <div className="dock-body">
        {/* Left: Mini track info (single playback deck — click to return when browsing another song) */}
        <div className="dock-left">
          {song ? (
            <>
              <div
                className={`dock-left-jump ${isViewingOther ? 'is-clickable' : ''}`}
                onClick={isViewingOther && onFocusPlayingSong ? onFocusPlayingSong : undefined}
                role={isViewingOther ? 'button' : undefined}
                tabIndex={isViewingOther ? 0 : undefined}
                onKeyDown={
                  isViewingOther && onFocusPlayingSong
                    ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onFocusPlayingSong();
                        }
                      }
                    : undefined
                }
                title={isViewingOther ? `Return to playing track: ${song.title}` : song.title}
              >
                <div className="dock-thumb">
                  {song.coverUrl ? (
                    <img src={song.coverUrl} alt="" />
                  ) : (
                    <span className="dock-thumb-fallback">♪</span>
                  )}
                </div>
                <div className="dock-meta">
                  <div className="dock-title">
                    <span>{song.title}</span>
                    {isViewingOther && isPlaying && (
                      <span className="dock-playing-badge">Playing</span>
                    )}
                  </div>
                  <div className="dock-sub">
                    <span>{song.artist || 'Unknown'}</span>
                    <span className="dock-dot">·</span>
                    <span className="dock-time-mono">
                      {formatTime(currentSec)} / {formatTime(durationSec || song.durationSec || 0)}
                    </span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                className={`icon-btn ${song.favorite ? 'is-fav' : ''}`}
                onClick={onToggleFavorite}
                title={song.favorite ? 'Remove from favorites' : 'Favorite track'}
              >
                <Heart size={16} fill={song.favorite ? 'currentColor' : 'none'} />
              </button>
            </>
          ) : (
            <div className="dock-empty-label">Add a Suno link, YouTube video, or lyric block</div>
          )}
        </div>

        {/* Center: Transport controls + Shuffle/Repeat */}
        <div className="dock-center">
          {onToggleShuffle && (
            <button
              type="button"
              className={`icon-btn hide-compact ${shuffle ? 'is-active' : ''}`}
              onClick={onToggleShuffle}
              title={shuffle ? 'Shuffle On (R)' : 'Shuffle Off (R)'}
            >
              <Shuffle size={15} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            onClick={onPrev}
            disabled={!canPrev}
            title="Previous song"
          >
            <SkipBack size={18} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => onSkipSec(-5)}
            disabled={!song}
            title="Rewind 5s (←)"
          >
            <RotateCcw size={16} />
          </button>
          <button
            type="button"
            className="play-btn-main"
            onClick={onTogglePlay}
            disabled={!song}
            title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
          >
            {isPlaying ? <Pause size={21} fill="currentColor" /> : <Play size={21} fill="currentColor" style={{ marginLeft: 2 }} />}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => onSkipSec(5)}
            disabled={!song}
            title="Forward 5s (→)"
          >
            <RotateCw size={16} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={onNext}
            disabled={!canNext}
            title="Next song"
          >
            <SkipForward size={18} />
          </button>
          {onCycleRepeat && (
            <button
              type="button"
              className={`icon-btn hide-compact ${repeatMode !== 'off' ? 'is-active' : ''}`}
              onClick={onCycleRepeat}
              title={`Repeat: ${repeatMode} (L)`}
            >
              {repeatMode === 'one' ? <Repeat1 size={15} /> : <Repeat size={15} />}
            </button>
          )}
        </div>

        {/* Right: Studio, Queue, Speed, Sync & Export, Volume, Fullscreen */}
        <div className="dock-right">
          {song && isSilentTimer && (
            <button
              type="button"
              className="dock-silent-pill"
              onClick={onAttachAudio || onOpenEdit}
              title="No local audio file loaded — click to pick an MP3/WAV"
            >
              <Upload size={12} />
              <span>Add MP3</span>
            </button>
          )}

          {onOpenStudio && (
            <button
              type="button"
              className={`dock-chip-btn ${studioActive ? 'active' : ''}`}
              onClick={onOpenStudio}
              title="Audio Studio: Vocal Remover, 5-Band EQ, Reverb, A-B Loop & Mic Tuner (E)"
            >
              <Sliders size={13} />
              <span className="hide-compact">Studio</span>
            </button>
          )}

          {onOpenQueue && (
            <button
              type="button"
              className={`icon-btn queue-btn-badge ${queueCount > 0 ? 'is-active' : ''}`}
              onClick={onOpenQueue}
              title="Up Next Queue (Q)"
            >
              <ListMusic size={16} />
              {queueCount > 0 && <span className="tiny-badge">{queueCount}</span>}
            </button>
          )}

          {onSetSleepTimer && (
            <div className="popover-anchor">
              <button
                type="button"
                className={`dock-chip-btn hide-compact ${sleepTimerMode !== 'off' ? 'active' : ''}`}
                onClick={() => setSleepMenuOpen((v) => !v)}
                title={sleepTimerMode !== 'off' ? `Sleep Timer: ${sleepTimerLabel}` : 'Sleep Timer'}
              >
                <Moon size={13} />
                {sleepTimerMode !== 'off' && <span>{sleepTimerLabel}</span>}
              </button>
              {sleepMenuOpen && (
                <>
                  <div className="popover-backdrop" onClick={() => setSleepMenuOpen(false)} />
                  <div className="floating-popover sync-popover" style={{ minWidth: 180 }}>
                    <div className="pop-head">
                      <span>Sleep Timer</span>
                      {sleepTimerMode !== 'off' && (
                        <span className="mono-val">{sleepTimerLabel}</span>
                      )}
                    </div>
                    {[
                      { id: 'off', label: 'Off' },
                      { id: '15', label: '15 minutes' },
                      { id: '30', label: '30 minutes' },
                      { id: '60', label: '60 minutes' },
                      { id: 'end', label: 'End of current track' },
                    ].map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className="pop-action-item"
                        onClick={() => {
                          setSleepMenuOpen(false);
                          onSetSleepTimer(opt.id);
                        }}
                      >
                        <span>
                          {opt.label}
                          {(opt.id === 'off' && sleepTimerMode === 'off') ||
                          (opt.id === 'end' && sleepTimerMode === 'end')
                            ? ' ✓'
                            : ''}
                        </span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}

          <button
            type="button"
            className={`dock-chip-btn hide-compact ${playbackRate !== 1 ? 'active' : ''}`}
            onClick={cycleSpeed}
            disabled={!song}
            title="Cycle playback speed"
          >
            {playbackRate}×
          </button>

          <div className="popover-anchor">
            <button
              type="button"
              className={`dock-chip-btn ${syncMenuOpen || offsetMs !== 0 || tapSyncActive ? 'active' : ''}`}
              onClick={() => setSyncMenuOpen((v) => !v)}
              disabled={!song}
              title="Lyric timing, Tap-to-Sync, import & export"
            >
              <SlidersHorizontal size={14} />
              <span>{offsetMs !== 0 ? `${offsetMs > 0 ? '+' : ''}${offsetMs}ms` : 'Sync'}</span>
            </button>

            {syncMenuOpen && song && (
              <>
                <div className="popover-backdrop" onClick={() => setSyncMenuOpen(false)} />
                <div className="floating-popover sync-popover">
                  <div className="pop-head">
                    <span>Timing Offset</span>
                    <span className="mono-val">
                      {offsetMs > 0 ? `+${offsetMs}` : offsetMs} ms
                    </span>
                  </div>
                  <div className="offset-row">
                    <button type="button" className="btn-ghost btn-xs" onClick={() => onAdjustOffset(-500)}>-0.5s</button>
                    <button type="button" className="btn-ghost btn-xs" onClick={() => onAdjustOffset(-100)}>-0.1s</button>
                    <button type="button" className="btn-ghost btn-xs" onClick={onResetOffset}>0</button>
                    <button type="button" className="btn-ghost btn-xs" onClick={() => onAdjustOffset(100)}>+0.1s</button>
                    <button type="button" className="btn-ghost btn-xs" onClick={() => onAdjustOffset(500)}>+0.5s</button>
                  </div>
                  <p className="pop-hint">Shortcuts: <kbd>[</kbd> earlier · <kbd>]</kbd> later</p>

                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      padding: '6px 8px',
                      marginTop: 6,
                      borderRadius: 8,
                      background: 'rgba(255,255,255,0.05)',
                      fontSize: 11.5,
                    }}
                  >
                    <span style={{ opacity: 0.78 }}>
                      Source: <strong>{formatOriginLabel(song.lyricsOrigin, song.timingSource)}</strong>
                    </span>
                    <span
                      style={{
                        padding: '1px 7px',
                        borderRadius: 999,
                        fontSize: 10.5,
                        fontWeight: 700,
                        background: isSongOutdatedEngine(song)
                          ? 'rgba(251,191,36,0.18)'
                          : 'rgba(16,185,129,0.2)',
                        color: isSongOutdatedEngine(song) ? '#fde68a' : '#6ee7b7',
                      }}
                    >
                      {formatVersionBadge(song.lyricsEngineVersion)}
                    </span>
                  </div>

                  <div className="pop-divider" />

                  <button
                    type="button"
                    className="pop-action-item"
                    disabled={Boolean(busyAction)}
                    onClick={() => {
                      setSyncMenuOpen(false);
                      onRunAiSync({ forceAi: true });
                    }}
                    title="Gemini AI listens directly to the audio to transcribe exact lyrics, lock word timing, and generate musical notes"
                  >
                    <Wand2 size={15} />
                    <span>
                      {busyAction === 'sync'
                        ? 'AI Listening & Syncing…'
                        : 'AI Sync Lyrics & Notes'}
                    </span>
                  </button>

                  {onGenerateNotes && (
                    <button
                      type="button"
                      className="pop-action-item"
                      disabled={Boolean(busyAction)}
                      onClick={() => {
                        setSyncMenuOpen(false);
                        onGenerateNotes();
                      }}
                      title="Generate synced musical notes, chords, instruments & key with Gemini AI"
                    >
                      <Sparkles size={15} />
                      <span>
                        {busyAction === 'notes'
                          ? 'AI Extracting Notes…'
                          : 'AI Generate Musical Notes'}
                      </span>
                    </button>
                  )}

                  {onOpenRescanStudio && (
                    <button
                      type="button"
                      className="pop-action-item"
                      onClick={() => {
                        setSyncMenuOpen(false);
                        onOpenRescanStudio();
                      }}
                    >
                      <RotateCw size={15} />
                      <span>Batch AI Scan Library…</span>
                    </button>
                  )}

                  <button
                    type="button"
                    className="pop-action-item"
                    disabled={!song.cues?.length}
                    onClick={() => {
                      setSyncMenuOpen(false);
                      onStartTapSync();
                    }}
                  >
                    <Timer size={15} />
                    <span>{tapSyncActive ? 'Tap-to-Sync Active' : 'Tap-to-Sync Manually (T)'}</span>
                  </button>

                  {onImportSubtitles && (
                    <button
                      type="button"
                      className="pop-action-item"
                      onClick={() => {
                        setSyncMenuOpen(false);
                        subInputRef.current?.click();
                      }}
                    >
                      <FileUp size={15} />
                      <span>Import .LRC / .SRT / .VTT</span>
                    </button>
                  )}

                  <button
                    type="button"
                    className="pop-action-item"
                    onClick={() => {
                      setSyncMenuOpen(false);
                      onOpenEdit();
                    }}
                  >
                    <Pencil size={15} />
                    <span>Edit Lyrics &amp; Audio</span>
                  </button>

                  {(song.cues?.length > 0 || song.audioUrl) && (
                    <>
                      <div className="pop-divider" />
                      <div className="pop-section-label">Export Subtitles &amp; Media</div>
                      <div className="pop-export-grid">
                        {song.cues?.length > 0 && (
                          <>
                            <a href={api.exportUrl(song.id, { format: 'lrc', track: primaryTrack })} className="btn-ghost btn-xs" download>
                              <Download size={12} /> .LRC
                            </a>
                            <a href={api.exportUrl(song.id, { format: 'elrc', track: primaryTrack })} className="btn-ghost btn-xs" download title="Word-level <mm:ss.xx> karaoke LRC">
                              <Download size={12} /> .eLRC
                            </a>
                            <a href={api.exportUrl(song.id, { format: 'srt', track: primaryTrack, secondary: secondaryTrack })} className="btn-ghost btn-xs" download>
                              <Download size={12} /> .SRT
                            </a>
                            <a href={api.exportUrl(song.id, { format: 'vtt', track: primaryTrack, secondary: secondaryTrack })} className="btn-ghost btn-xs" download>
                              <Download size={12} /> .VTT
                            </a>
                            <a href={api.exportUrl(song.id, { format: 'ass', track: primaryTrack, secondary: secondaryTrack })} className="btn-ghost btn-xs" download title="VLC / ffmpeg progressive \\kf karaoke wipe">
                              <Download size={12} /> .ASS
                            </a>
                          </>
                        )}
                        {song.audioUrl && (
                          <a href={api.audioDownloadUrl(song.id)} className="btn-ghost btn-xs" download title="Save a copy of this track's MP3 file">
                            <Download size={12} /> .MP3
                          </a>
                        )}
                        {song.cues?.length > 0 && onOpenVideoExport && (
                          <button
                            type="button"
                            className="btn-ghost btn-xs"
                            onClick={() => {
                              setSyncMenuOpen(false);
                              onOpenVideoExport();
                            }}
                            title="Render 9:16 or 16:9 karaoke MP4 video"
                          >
                            <Film size={12} /> .MP4
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </>
            )}
          </div>

          <div className="volume-box">
            <button
              type="button"
              className="icon-btn"
              onClick={onToggleMute}
              title={muted ? 'Unmute (M)' : 'Mute (M)'}
            >
              {muted || volume <= 0.01 ? <VolumeX size={16} /> : <Volume2 size={16} />}
            </button>
            <input
              type="range"
              min="0"
              max="1"
              step="0.02"
              value={muted ? 0 : volume}
              onChange={(e) => onVolumeChange(parseFloat(e.target.value))}
              className="volume-slider"
              aria-label="Volume"
            />
          </div>

          <button
            type="button"
            className={`icon-btn ${focusMode ? 'is-active' : ''}`}
            onClick={onToggleFocus}
            disabled={!song}
            title="Lyrics focus mode"
          >
            <Sparkles size={16} />
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={onToggleFullscreen}
            title={isFullscreen ? 'Exit fullscreen (F)' : 'Fullscreen (F)'}
          >
            {isFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
        </div>
      </div>
    </footer>
  );
}
