import React, { useEffect, useMemo, useRef } from 'react';
import { Music, Music2, Sparkles, Wand2 } from 'lucide-react';
import { formatTime } from '../lib/karaoke.js';
import { findActiveNoteIndex, pitchToMidi } from '../lib/notes.js';

export { findActiveNoteIndex, pitchToMidi };

function PitchContourPills({ notes = [], progress = 0, isActive = false, compact = false }) {
  const items = useMemo(() => {
    if (!Array.isArray(notes) || notes.length === 0) return [];
    const midis = notes.map(pitchToMidi);
    const minM = Math.min(...midis);
    const maxM = Math.max(...midis);
    const span = Math.max(4, maxM - minM);
    return notes.map((n, i) => ({
      name: n,
      heightPct: Math.round(28 + ((midis[i] - minM) / span) * 72),
    }));
  }, [notes]);

  if (items.length === 0) return null;

  return (
    <div className={`notes-contour-row ${compact ? 'is-compact' : ''}`}>
      {items.map((item, idx) => {
        const segStart = idx / items.length;
        const segEnd = (idx + 1) / items.length;
        const state = !isActive
          ? 'idle'
          : progress >= segEnd
            ? 'lit'
            : progress >= segStart
              ? 'current'
              : 'dim';
        return (
          <div key={`${item.name}-${idx}`} className={`note-pill-col state-${state}`}>
            <div className="note-pitch-bar-wrap" aria-hidden="true">
              <div className="note-pitch-bar" style={{ height: `${item.heightPct}%` }} />
            </div>
            <span className="note-pitch-label">{item.name}</span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Live Synced Musical Notes Stage:
 * - `variant="full"`: Full scrolling musical notes & chord timeline (used in Notes Mode & Instrumental Auto-Mode).
 * - `variant="strip"`: Compact pinned live chord + melody contour strip shown above lyrics in Both Mode.
 */
export default function NotesStage({
  song,
  nowMs = 0,
  isPlaying = false,
  hasAudio = false,
  busyAction = null,
  lowEndMode = false,
  variant = 'full', // 'full' | 'strip'
  onSeekMs,
  onGenerateNotes,
  onRunAiSync,
}) {
  const listRef = useRef(null);
  const rowRefs = useRef(new Map());
  const userScrollLockUntil = useRef(0);
  const lastScrolledIdx = useRef(-99);

  const noteCues = Array.isArray(song?.noteCues) ? song.noteCues : [];
  const { activeIdx, nextIdx } = useMemo(
    () => findActiveNoteIndex(noteCues, nowMs),
    [noteCues, nowMs]
  );

  const activeCue = activeIdx >= 0 ? noteCues[activeIdx] : null;
  const nextCue = nextIdx >= 0 ? noteCues[nextIdx] : null;

  const activeProgress = useMemo(() => {
    if (!activeCue) return 0;
    const dur = Math.max(250, (activeCue.endMs || 0) - (activeCue.startMs || 0));
    return Math.min(1, Math.max(0, (nowMs - (activeCue.startMs || 0)) / dur));
  }, [activeCue, nowMs]);

  const targetIdx = activeIdx >= 0 ? activeIdx : nextIdx >= 0 && nextIdx > 0 ? nextIdx - 1 : nextIdx;

  useEffect(() => {
    if (variant !== 'full' || targetIdx < 0) return;
    if (targetIdx === lastScrolledIdx.current) return;
    if (performance.now() < userScrollLockUntil.current) return;
    const container = listRef.current;
    const el = rowRefs.current.get(targetIdx);
    if (!container || !el) return;
    lastScrolledIdx.current = targetIdx;
    const containerRect = container.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const desiredTop =
      elRect.top - containerRect.top + container.scrollTop - container.clientHeight * 0.36 + el.clientHeight * 0.5;
    container.scrollTo({
      top: Math.max(0, desiredTop),
      behavior: lowEndMode ? 'auto' : 'smooth',
    });
  }, [targetIdx, variant, lowEndMode]);

  useEffect(() => {
    lastScrolledIdx.current = -99;
    userScrollLockUntil.current = 0;
    if (listRef.current) listRef.current.scrollTo({ top: 0, behavior: 'auto' });
  }, [song?.id, variant]);

  const canGenerate = Boolean(hasAudio || (song?.source === 'youtube' && song?.youtubeId));

  // Compact live pinned strip for "Both" mode
  if (variant === 'strip') {
    if (noteCues.length === 0) {
      return (
        <div className="notes-live-strip is-empty">
          <div className="notes-strip-empty-info">
            <Music2 size={14} />
            <span>No AI musical notes generated yet for this track.</span>
          </div>
          {canGenerate && onGenerateNotes && (
            <button
              type="button"
              className="btn-accent btn-xs"
              disabled={Boolean(busyAction)}
              onClick={onGenerateNotes}
            >
              <Sparkles size={12} />
              {busyAction === 'notes' ? 'Listening & mapping notes…' : 'Generate Notes (AI)'}
            </button>
          )}
        </div>
      );
    }

    const displayCue = activeCue || nextCue || noteCues[0];
    const isNowActive = Boolean(activeCue);
    return (
      <div
        className={`notes-live-strip ${isNowActive ? 'is-live' : ''}`}
        onClick={() => displayCue && onSeekMs?.(displayCue.startMs)}
        title="Live AI musical notes & chords (click to jump)"
      >
        <div className="notes-strip-meta">
          <div className="notes-chord-badge">
            {displayCue?.chord || (song?.musicalKey ? song.musicalKey : '♪')}
          </div>
          <div className="notes-strip-sub">
            <span className="notes-inst-tag">{displayCue?.instrument || 'Melody'}</span>
            {song?.musicalKey && <span className="notes-key-pill">{song.musicalKey}</span>}
            {displayCue?.motif && <span className="notes-motif-inline">{displayCue.motif}</span>}
          </div>
          {nextCue && nextCue !== displayCue && (
            <div className="notes-strip-next">
              <span>Next:</span>
              <strong>{nextCue.chord || nextCue.notes?.[0] || '♪'}</strong>
            </div>
          )}
        </div>
        <PitchContourPills
          notes={displayCue?.notes || []}
          progress={isNowActive ? activeProgress : 0}
          isActive={isNowActive}
          compact
        />
      </div>
    );
  }

  // Full Musical Notes Stage ("Notes" mode or auto-activated Instrumental mode)
  if (noteCues.length === 0) {
    return (
      <div className="lyrics-empty-state">
        <div className="empty-orb">♫</div>
        <h3>{song?.isInstrumental ? 'Instrumental Track — Ready for AI Notes' : 'No musical notes generated yet'}</h3>
        <p>
          Gemini AI listens directly to the audio and extracts synchronized melody notes, chords,
          lead instruments, musical key, and tempo.
        </p>
        <div className="empty-actions">
          {canGenerate && onGenerateNotes && (
            <button
              type="button"
              className="btn-accent"
              onClick={onGenerateNotes}
              disabled={Boolean(busyAction)}
            >
              <Music size={15} />
              {busyAction === 'notes' ? 'Listening & extracting notes…' : 'Generate Musical Notes (AI)'}
            </button>
          )}
          {canGenerate && onRunAiSync && (
            <button
              type="button"
              className="btn-ghost"
              onClick={onRunAiSync}
              disabled={Boolean(busyAction)}
            >
              <Wand2 size={15} />
              {busyAction === 'sync' ? 'Analyzing audio…' : 'AI Full Audio Scan (Lyrics + Notes)'}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="notes-full-wrap">
      {/* Musical Key / BPM / Regenerate Header */}
      <div className="notes-header-bar">
        <div className="notes-header-pills">
          {song?.isInstrumental && (
            <span className="meta-pill meta-pill-good">Instrumental · Notes Only</span>
          )}
          {song?.musicalKey && (
            <span className="meta-pill meta-pill-neutral">Key: {song.musicalKey}</span>
          )}
          {song?.bpm && <span className="meta-pill meta-pill-neutral">{song.bpm} BPM</span>}
          <span className="muted-label">{noteCues.length} note phrases</span>
        </div>
        {canGenerate && onGenerateNotes && (
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={Boolean(busyAction)}
            onClick={onGenerateNotes}
            title="Re-analyze audio with AI to refresh musical notes"
          >
            <Sparkles size={12} />
            {busyAction === 'notes' ? 'Generating…' : 'Regenerate Notes'}
          </button>
        )}
      </div>

      {/* Scrolling Synced Musical Note Cards */}
      <div
        ref={listRef}
        className="lyrics-scroll notes-scroll"
        onWheel={() => {
          userScrollLockUntil.current = performance.now() + 4200;
        }}
        onTouchStart={() => {
          userScrollLockUntil.current = performance.now() + 4200;
        }}
      >
        <div className="lyrics-inner notes-inner">
          <div className="lyrics-spacer-top" />
          {noteCues.map((nc, idx) => {
            const prevSec = idx > 0 ? noteCues[idx - 1].section : '';
            const showSection = nc.section && nc.section !== prevSec;
            const isActive = idx === activeIdx;
            const isPast = activeIdx >= 0 ? idx < activeIdx : nowMs > (nc.endMs || 0);
            const status = isActive ? 'active' : isPast ? 'past' : 'upcoming';
            const dist =
              activeIdx >= 0
                ? Math.abs(idx - activeIdx)
                : nextIdx >= 0
                  ? Math.abs(idx - nextIdx)
                  : idx;
            const depthClass =
              isActive ? 'depth-0' : dist === 1 ? 'depth-1' : dist === 2 ? 'depth-2' : 'depth-3';

            return (
              <React.Fragment key={nc.id ?? idx}>
                {showSection && (
                  <div
                    className={`lyric-section-divider intensity-${nc.intensity || 'normal'} ${
                      activeCue?.section === nc.section ? 'is-current-section' : ''
                    }`}
                  >
                    <span className="sec-pill">{nc.section}</span>
                    <span className="sec-rule" />
                  </div>
                )}
                <div
                  ref={(el) => {
                    if (el) rowRefs.current.set(idx, el);
                    else rowRefs.current.delete(idx);
                  }}
                  className={`note-cue-card ${depthClass} status-${status} intensity-${nc.intensity || 'normal'}`}
                  onClick={() => onSeekMs?.(nc.startMs)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSeekMs?.(nc.startMs);
                    }
                  }}
                >
                  <div className="note-cue-top">
                    <span className="lyric-time-tag">{formatTime((nc.startMs || 0) / 1000)}</span>
                    {nc.chord && <span className="notes-chord-badge">{nc.chord}</span>}
                    <span className="notes-inst-tag">{nc.instrument || 'Melody'}</span>
                    {nc.motif && <span className="notes-motif-text">{nc.motif}</span>}
                  </div>
                  <PitchContourPills
                    notes={nc.notes || []}
                    progress={isActive ? activeProgress : isPast ? 1 : 0}
                    isActive={isActive}
                  />
                </div>
              </React.Fragment>
            );
          })}
          <div className="lyrics-spacer-bottom" />
        </div>
      </div>
    </div>
  );
}
