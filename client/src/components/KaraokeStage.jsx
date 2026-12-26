import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Bookmark,
  Check,
  Copy,
  Download,
  ExternalLink,
  Image as ImageIcon,
  Music2,
  Pencil,
  Play,
  Repeat,
  RotateCcw,
  Search,
  Sparkles,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import KaraokeLine from './KaraokeLine.jsx';
import NotesStage from './NotesStage.jsx';
import VisualizerCanvas from './VisualizerCanvas.jsx';
import { computeSongPace, formatTime, resolveTrackText } from '../lib/karaoke.js';

function TimingBadge({ timingSource, syncConfidence, isInstrumental }) {
  if (timingSource === 'ai-instrumental' || isInstrumental) {
    return <span className="meta-pill meta-pill-good">AI Notes · Instrumental</span>;
  }
  if (timingSource === 'ai-word') {
    const pct = typeof syncConfidence === 'number' ? ` · ${Math.round(syncConfidence * 100)}%` : '';
    return <span className="meta-pill meta-pill-good">AI Word Sync{pct}</span>;
  }
  if (timingSource === 'ai-line' || timingSource === 'ai-youtube') {
    return <span className="meta-pill meta-pill-good">AI Audio Sync</span>;
  }
  if (timingSource === 'manual') {
    return <span className="meta-pill meta-pill-good">Tap Synced</span>;
  }
  if (timingSource === 'bpm') {
    return <span className="meta-pill meta-pill-warn">BPM Timing</span>;
  }
  return <span className="meta-pill meta-pill-muted">Not AI Synced</span>;
}

function GenerativeCover({ title, artist, mood }) {
  const letters = (title || 'LS')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || '')
    .join('');

  return (
    <div
      className="gen-cover"
      style={{
        background: `radial-gradient(circle at 25% 20%, ${mood?.palette?.bgOrb1 || '#ff6eb4'}, transparent 58%), radial-gradient(circle at 80% 78%, ${mood?.palette?.bgOrb2 || '#8b5cf6'}, transparent 60%), linear-gradient(145deg, ${mood?.palette?.bgMid || '#241029'}, ${mood?.palette?.bgDeep || '#120814'})`,
      }}
    >
      <div className="gen-cover-rings" />
      <span className="gen-cover-mono">{letters || '♪'}</span>
      <span className="gen-cover-sub">{artist || mood?.label || 'LyricStage'}</span>
    </div>
  );
}

function CountdownDots({ waitMs, totalGapMs }) {
  const frac = Math.min(1, Math.max(0, 1 - waitMs / Math.max(1, totalGapMs)));
  const activeCount = frac < 0.33 ? 1 : frac < 0.66 ? 2 : 3;
  return (
    <div className="vocal-countdown" aria-label={`Vocals in ${Math.ceil(waitMs / 1000)} seconds`}>
      <span className={`vc-dot ${activeCount >= 1 ? 'vc-lit' : ''}`} />
      <span className={`vc-dot ${activeCount >= 2 ? 'vc-lit' : ''}`} />
      <span className={`vc-dot ${activeCount >= 3 ? 'vc-lit' : ''}`} />
      <span className="vc-label">{Math.max(1, Math.ceil(waitMs / 1000))}s</span>
    </div>
  );
}

export default function KaraokeStage({
  song,
  mood,
  viewMode, // 'stage' | 'subtitle'
  stageDisplayMode = 'lyrics', // 'lyrics' | 'notes' | 'both'
  onStageDisplayModeChange = null,
  focusMode,
  primaryTrack,
  secondaryTrack,
  subtitleBackdrop,
  fontScale,
  nowMs,
  activeIdx,
  nextIdx,
  isPlaying,
  isViewingPlaying = true,
  hasAudio,
  audioCadenceMap = null,
  metricsRef,
  videoSlotRef = null,
  ytOverlayHost = null,
  busyAction,
  tapSync,
  onPlayThisSong = null,
  onSeekMs,
  onRunAiSync,
  onGenerateNotes = null,
  onDownloadYtAudio = null,
  onSaveMp3 = null,
  onAttachAudio,
  onOpenEdit,
  onOpenMood,
  onTapStamp,
  onTapUndo,
  onTapSave,
  onTapCancel,
  onBackdropChange,
  onFontScaleChange,
  onLoopSection = null,
  onTogglePinCue = null,
  onCopyLyric = null,
  onOpenPosterWithPinned = null,
  lowEndMode = false,
}) {
  const listRef = useRef(null);
  const lineRefs = useRef(new Map());
  const userScrollLockUntil = useRef(0);
  const lastScrolledIdx = useRef(-99);
  const [hoverScroll, setHoverScroll] = useState(false);
  const [lyricFilterOpen, setLyricFilterOpen] = useState(false);
  const [lyricFilter, setLyricFilter] = useState('');

  const cues = song?.cues || [];
  const noteCues = Array.isArray(song?.noteCues) ? song.noteCues : [];
  const hasNoLyricsAtAll = cues.length === 0;
  const autoNotesOnly = hasNoLyricsAtAll && (noteCues.length > 0 || Boolean(song?.isInstrumental));
  const effectiveDisplayMode = autoNotesOnly
    ? 'notes'
    : ['lyrics', 'notes', 'both'].includes(stageDisplayMode)
      ? stageDisplayMode
      : 'lyrics';

  // Map each lyric cue to the overlapping musical note/chord cue for inline display in "Both" mode
  const noteForCueMs = useMemo(() => {
    if (effectiveDisplayMode !== 'both' || noteCues.length === 0) return () => null;
    return (ms) => {
      for (let i = 0; i < noteCues.length; i++) {
        const nc = noteCues[i];
        if (ms >= (nc.startMs || 0) - 400 && ms <= (nc.endMs || 0) + 400) return nc;
      }
      return null;
    };
  }, [effectiveDisplayMode, noteCues]);

  const songPace = useMemo(() => computeSongPace(cues, song?.bpm), [cues, song?.bpm]);
  const pinnedSet = useMemo(() => new Set(song?.pinnedCueIds || []), [song?.pinnedCueIds]);
  const sectionJumpList = useMemo(() => {
    const groups = [];
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      if (!c.section) continue;
      const last = groups[groups.length - 1];
      if (!last || last.label !== c.section) {
        groups.push({
          label: c.section,
          startMs: c.startMs,
          endMs: c.endMs,
          firstIdx: i,
          lastIdx: i,
        });
      } else {
        last.endMs = Math.max(last.endMs, c.endMs);
        last.lastIdx = i;
      }
    }
    return groups;
  }, [cues]);
  const activeCue = activeIdx >= 0 ? cues[activeIdx] : null;
  const nextCue = nextIdx >= 0 ? cues[nextIdx] : null;
  const lyricMotion = mood?.stage?.lyricMotion || 'silk';

  const currentSectionLabel = useMemo(() => {
    if (activeCue?.section) return activeCue.section;
    if (nextCue?.section && nowMs < nextCue.startMs) return `Up next · ${nextCue.section}`;
    return '';
  }, [activeCue, nextCue, nowMs]);

  // Countdown indicator during intro or long instrumental break (> 1.4s before next line)
  const countdown = useMemo(() => {
    if (activeIdx >= 0 || !nextCue || !isPlaying) return null;
    const waitMs = nextCue.startMs - nowMs;
    if (waitMs < 500 || waitMs > 28000) return null;
    const prevEnd = nextIdx > 0 ? cues[nextIdx - 1].endMs : 0;
    const gap = Math.max(2500, nextCue.startMs - prevEnd);
    if (gap < 2200) return null;
    return { waitMs, totalGapMs: gap };
  }, [activeIdx, nextCue, nextIdx, cues, nowMs, isPlaying]);

  // Smooth auto-scroll keeping the active (or tap-sync target) line optically balanced at ~38% height
  const targetScrollIdx = tapSync.active
    ? Math.min(cues.length - 1, Math.max(0, tapSync.nextIndex))
    : activeIdx >= 0
      ? activeIdx
      : nextIdx >= 0 && nextIdx === 0 && nowMs < 3000
        ? 0
        : nextIdx > 0
          ? nextIdx - 1
          : -1;

  useEffect(() => {
    if (viewMode !== 'stage') return;
    if (targetScrollIdx < 0) return;
    if (targetScrollIdx === lastScrolledIdx.current) return;
    if (performance.now() < userScrollLockUntil.current && !tapSync.active) return;

    const container = listRef.current;
    const el = lineRefs.current.get(targetScrollIdx);
    if (!container || !el) return;

    lastScrolledIdx.current = targetScrollIdx;
    const containerRect = container.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const currentScrollTop = container.scrollTop;
    const elOffsetInContainer = elRect.top - containerRect.top + currentScrollTop;
    const desiredTop = elOffsetInContainer - container.clientHeight * 0.36 + el.clientHeight * 0.5;

    container.scrollTo({
      top: Math.max(0, desiredTop),
      behavior: lowEndMode ? 'auto' : 'smooth',
    });
  }, [targetScrollIdx, viewMode, tapSync.active, lowEndMode]);

  // Reset scroll index & inline lyric search on song change
  useEffect(() => {
    lastScrolledIdx.current = -99;
    userScrollLockUntil.current = 0;
    setLyricFilter('');
    setLyricFilterOpen(false);
    if (listRef.current) {
      listRef.current.scrollTo({ top: 0, behavior: 'auto' });
    }
  }, [song?.id, viewMode]);

  const handleManualWheel = () => {
    userScrollLockUntil.current = performance.now() + 4200;
  };

  const isYouTubeSource = song?.source === 'youtube' && Boolean(song?.youtubeId);
  // YouTube tracks now run in pure audio-only + cover-photo mode (no embedded video iframe)
  const isYouTube = false;
  const isVinyl = !lowEndMode && Boolean(mood?.stage?.vinylSheen);
  const artShape = mood?.stage?.artShape || 'rounded';
  const coverSrc =
    song?.coverUrl || (song?.youtubeId ? `https://i.ytimg.com/vi/${song.youtubeId}/hqdefault.jpg` : '');
  const ytPosterSrc = coverSrc;

  const sourceLabel =
    song?.source === 'suno'
      ? `Suno AI${song.modelVersion ? ` · ${song.modelVersion.toUpperCase()}` : ''}`
      : song?.source === 'youtube'
        ? hasAudio
          ? 'YouTube · Audio'
          : 'YouTube'
        : song?.source === 'local'
          ? 'Local Audio'
          : 'Lyric Sheet (BPM)';

  const primaryTextFor = (cue) => resolveTrackText(song, cue, primaryTrack);
  const secondaryTextFor = (cue) => {
    if (!secondaryTrack || secondaryTrack === 'none' || secondaryTrack === primaryTrack) return '';
    const txt = resolveTrackText(song, cue, secondaryTrack);
    return txt && txt !== primaryTextFor(cue) ? txt : '';
  };

  const showSyncPrompt =
    song &&
    ((song.timingSource === 'bpm' && hasAudio) ||
      (cues.length === 0 && noteCues.length === 0 && (hasAudio || isYouTubeSource)));

  const isSubtitleMode = viewMode === 'subtitle';
  const ytSubtitleOverlay =
    isSubtitleMode && isYouTube ? (
      <div className="subtitle-overlay-anchor" data-backdrop={subtitleBackdrop}>
        {activeCue ? (
          <div className="sub-cue-box">
            <KaraokeLine
              cue={activeCue}
              text={primaryTextFor(activeCue)}
              isOriginal={primaryTrack === 'original'}
              langCode={primaryTrack.startsWith('lang:') ? primaryTrack.slice(5) : song.sourceLanguage}
              nextCueStartMs={activeIdx >= 0 && activeIdx + 1 < cues.length ? cues[activeIdx + 1].startMs : null}
              songPace={songPace}
              audioCadence={audioCadenceMap?.get(activeCue.id) || null}
              status="active"
              nowMs={nowMs}
              lyricMotion={lyricMotion}
              variant="subtitle"
            />
            {secondaryTextFor(activeCue) && (
              <div className="sub-secondary-line">{secondaryTextFor(activeCue)}</div>
            )}
          </div>
        ) : countdown ? (
          <div className="sub-countdown-wrap">
            <CountdownDots waitMs={countdown.waitMs} totalGapMs={countdown.totalGapMs} />
          </div>
        ) : null}
      </div>
    ) : null;

  return (
    <div
      className={`stage-shell ${isSubtitleMode ? 'mode-subtitle' : 'mode-stage'} ${focusMode && !isSubtitleMode ? 'mode-focus' : ''}`}
      style={{ '--lyric-scale': fontScale }}
    >
      {/* LEFT / CINEMA MEDIA COLUMN */}
      <section className={`stage-media-col ${isYouTube ? 'is-youtube' : 'is-audio'}`}>
        <div className="media-stage-card">
          {isYouTube ? (
            <div ref={videoSlotRef} className="cinema-video-box">
              {/* When viewing a different YouTube track while another song is playing, show its clean borderless poster */}
              {!isViewingPlaying && ytPosterSrc && (
                <img src={ytPosterSrc} alt="" className="yt-preview-poster" draggable={false} />
              )}
              {ytSubtitleOverlay &&
                (isViewingPlaying && ytOverlayHost
                  ? createPortal(ytSubtitleOverlay, ytOverlayHost)
                  : ytSubtitleOverlay)}
            </div>
          ) : (
            <div className={`artwork-stage ${isVinyl ? 'has-vinyl' : ''} ${isPlaying ? 'is-playing' : ''}`}>
              {isVinyl && <div className="vinyl-disc" aria-hidden="true"><div className="vinyl-label" /></div>}
              <div className={`artwork-frame art-${artShape}`}>
                {coverSrc ? (
                  <img src={coverSrc} alt={song.title} className="artwork-img" draggable={false} />
                ) : (
                  <GenerativeCover title={song?.title} artist={song?.artist} mood={mood} />
                )}
                <div className="artwork-sheen" aria-hidden="true" />
              </div>
            </div>
          )}

          {/* Track Identity & Live Metadata */}
          <div className="track-identity">
            <div className="track-source-row">
              <span className="source-chip">
                <Music2 size={12} />
                {sourceLabel}
              </span>
              {song?.source === 'suno' && song.isPublic === false && (
                <span className="meta-pill meta-pill-muted">Unlisted</span>
              )}
              <TimingBadge
                timingSource={song?.timingSource}
                syncConfidence={song?.syncConfidence}
                isInstrumental={song?.isInstrumental}
              />
              {song?.sourceUrl && (
                <a
                  href={song.sourceUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="icon-link-subtle"
                  title="Open original link"
                >
                  <ExternalLink size={13} />
                </a>
              )}
            </div>

            <h1 className="track-title" title={song?.title}>
              {song?.title}
            </h1>

            <div className="track-artist-row">
              {song?.avatarUrl && (
                <img src={song.avatarUrl} alt="" className="creator-avatar" />
              )}
              <span className="track-artist">{song?.artist || 'Unknown Artist'}</span>
              {song?.artistHandle && (
                <span className="track-handle">@{song.artistHandle}</span>
              )}
              {song?.bpm && <span className="track-bpm-chip">{song.bpm} BPM</span>}
            </div>

            {!isSubtitleMode && (
              <>
                <button
                  type="button"
                  className="mood-tagline-btn"
                  onClick={onOpenMood}
                  title="Click to switch mood preset or design AI theme"
                >
                  <Sparkles size={13} />
                  <span>{mood?.label}</span>
                  <span className="mood-sep">—</span>
                  <span className="mood-tagline-text">{mood?.tagline}</span>
                </button>

                {song?.displayTags?.length > 0 && (
                  <div className="tag-chips-row">
                    {song.displayTags.slice(0, 6).map((tag) => (
                      <span key={tag} className="style-chip">
                        {tag}
                      </span>
                    ))}
                  </div>
                )}
              </>
            )}

            <VisualizerCanvas
              mood={mood}
              metricsRef={metricsRef}
              height={isSubtitleMode ? 44 : 40}
              className="track-visualizer"
              disabled={lowEndMode}
            />

            {!isSubtitleMode && (
              <div className="media-action-row">
                {!isViewingPlaying && onPlayThisSong && (
                  <button
                    type="button"
                    className="btn-accent btn-sm"
                    onClick={onPlayThisSong}
                  >
                    <Play size={13} fill="currentColor" />
                    Play This Track
                  </button>
                )}
                {showSyncPrompt && (
                  <button
                    type="button"
                    className={!isViewingPlaying && onPlayThisSong ? 'btn-ghost btn-sm' : 'btn-accent btn-sm'}
                    onClick={onRunAiSync}
                    disabled={Boolean(busyAction)}
                  >
                    <Wand2 size={14} />
                    {busyAction === 'sync'
                      ? 'AI listening & syncing…'
                      : cues.length === 0
                        ? 'AI Lyrics & Notes'
                        : 'AI Sync to Audio'}
                  </button>
                )}
                {!hasAudio && isYouTubeSource && onDownloadYtAudio && (
                  <button
                    type="button"
                    className="btn-accent btn-sm"
                    onClick={onDownloadYtAudio}
                    disabled={busyAction === 'yt-download'}
                  >
                    <Download size={13} />
                    {busyAction === 'yt-download'
                      ? 'Downloading MP3…'
                      : 'Download MP3 & Cover'}
                  </button>
                )}
                {!hasAudio && !isYouTubeSource && (
                  <>
                    {song?.source === 'suno' && onDownloadYtAudio && (
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={onDownloadYtAudio}
                        disabled={busyAction === 'yt-download'}
                        title="Check Music folder, Cloud DB, Drive backup & Suno CDN for MP3"
                      >
                        <Download size={13} />
                        {busyAction === 'yt-download' ? 'Checking…' : 'Fetch MP3'}
                      </button>
                    )}
                    <button
                      type="button"
                      className={song?.source === 'suno' ? 'btn-accent btn-sm' : 'btn-ghost btn-sm'}
                      onClick={onAttachAudio || onOpenEdit}
                      disabled={busyAction === 'upload'}
                    >
                      <Upload size={13} />
                      {busyAction === 'upload'
                        ? 'Uploading…'
                        : song?.source === 'suno'
                          ? 'Attach MP3 (Syncs Everywhere)'
                          : 'Attach Audio (MP3/WAV)'}
                    </button>
                  </>
                )}
                <button type="button" className="btn-ghost btn-sm" onClick={onOpenEdit}>
                  <Pencil size={13} />
                  Edit Track
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Subtitle Overlay Mode bar for non-YouTube audio cinema */}
        {isSubtitleMode && !isYouTube && (
          <div className="subtitle-cinema-stage" data-backdrop={subtitleBackdrop}>
            {currentSectionLabel && (
              <div className="sub-section-pill">{currentSectionLabel}</div>
            )}
            {activeCue ? (
              <div className="sub-cue-box sub-cue-cinema">
                <KaraokeLine
                  cue={activeCue}
                  text={primaryTextFor(activeCue)}
                  isOriginal={primaryTrack === 'original'}
                  langCode={primaryTrack.startsWith('lang:') ? primaryTrack.slice(5) : song.sourceLanguage}
                  nextCueStartMs={activeIdx >= 0 && activeIdx + 1 < cues.length ? cues[activeIdx + 1].startMs : null}
                  songPace={songPace}
                  audioCadence={audioCadenceMap?.get(activeCue.id) || null}
                  status="active"
                  nowMs={nowMs}
                  lyricMotion={lyricMotion}
                  variant="subtitle"
                />
                {secondaryTextFor(activeCue) && (
                  <div className="sub-secondary-line">
                    {secondaryTextFor(activeCue)}
                  </div>
                )}
              </div>
            ) : countdown ? (
              <CountdownDots waitMs={countdown.waitMs} totalGapMs={countdown.totalGapMs} />
            ) : nextCue ? (
              <div className="sub-cue-preview">{primaryTextFor(nextCue)}</div>
            ) : (
              <div className="sub-cue-preview sub-cue-muted">
                {cues.length === 0 ? 'No lyrics loaded yet — run AI Sync or click Edit Track.' : '♪'}
              </div>
            )}
            {activeCue && nextCue && (
              <div className="sub-upnext">{primaryTextFor(nextCue)}</div>
            )}
          </div>
        )}

        {/* Quick Subtitle Style Toolbar in Subtitle Mode */}
        {isSubtitleMode && (
          <div className="subtitle-quickbar">
            <div className="sq-group">
              <span className="sq-label">Backdrop</span>
              {['none', 'subtle', 'solid'].map((b) => (
                <button
                  key={b}
                  type="button"
                  className={`sq-pill ${subtitleBackdrop === b ? 'active' : ''}`}
                  onClick={() => onBackdropChange(b)}
                >
                  {b === 'none' ? 'Clean' : b === 'subtle' ? 'Glass' : 'Solid'}
                </button>
              ))}
            </div>
            <div className="sq-group">
              <span className="sq-label">Size</span>
              <input
                type="range"
                min="0.75"
                max="1.5"
                step="0.05"
                value={fontScale}
                onChange={(e) => onFontScaleChange(parseFloat(e.target.value))}
                className="sq-slider"
                aria-label="Subtitle font size"
              />
            </div>
                {!isViewingPlaying && onPlayThisSong && (
                  <button
                    type="button"
                    className="btn-accent btn-xs"
                    onClick={onPlayThisSong}
                  >
                    <Play size={12} fill="currentColor" />
                    Play This Track
                  </button>
                )}
                {showSyncPrompt && (
                  <button
                    type="button"
                    className="btn-accent btn-xs"
                    onClick={onRunAiSync}
                    disabled={Boolean(busyAction)}
                  >
                    <Wand2 size={12} />
                    {busyAction === 'sync' ? 'Syncing…' : isYouTubeSource ? 'Subtitles / AI' : 'AI Sync'}
                  </button>
                )}
          </div>
        )}
      </section>

      {/* RIGHT LYRICS COLUMN (visible in Karaoke Stage Mode) */}
      {!isSubtitleMode && (
        <section
          className={`stage-lyrics-col ${hoverScroll ? 'lyrics-hovering' : ''}`}
          onMouseEnter={() => setHoverScroll(true)}
          onMouseLeave={() => setHoverScroll(false)}
        >
          {/* Floating Status / Section Bar */}
          <div className="lyrics-top-strip">
            <div className="section-live-badge">
              {currentSectionLabel ? (
                <>
                  <span
                    className={`live-dot intensity-${activeCue?.intensity || 'normal'} ${isPlaying ? 'pulsing' : ''}`}
                  />
                  <span>{currentSectionLabel}</span>
                </>
              ) : (
                <span className="muted-label">
                  {effectiveDisplayMode === 'notes'
                    ? noteCues.length > 0
                      ? `${noteCues.length} note phrases${song?.musicalKey ? ` · ${song.musicalKey}` : ''}`
                      : 'Musical Notes'
                    : cues.length > 0
                      ? `${cues.length} lines`
                      : 'AI Audio Ready'}
                </span>
              )}
            </div>

            {onStageDisplayModeChange && (
              <div className="stage-mode-switcher" role="tablist" aria-label="Display mode: Lyrics, Notes, or Both">
                {[
                  { id: 'lyrics', label: 'Lyrics', disabled: autoNotesOnly },
                  { id: 'notes', label: 'Notes', disabled: false },
                  { id: 'both', label: 'Both', disabled: autoNotesOnly },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="tab"
                    aria-selected={effectiveDisplayMode === opt.id}
                    disabled={opt.disabled}
                    className={`stage-mode-pill ${effectiveDisplayMode === opt.id ? 'is-active' : ''}`}
                    title={
                      opt.disabled
                        ? 'This track has no lyrics — showing Musical Notes only'
                        : `Show ${opt.label}`
                    }
                    onClick={() => onStageDisplayModeChange(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}

            {countdown && (
              <CountdownDots waitMs={countdown.waitMs} totalGapMs={countdown.totalGapMs} />
            )}

            {primaryTrack === 'phonetic' && (
              <span className="track-mode-hint">Read in English to sound like the vocals</span>
            )}

            <div className="lyrics-top-tools">
              {pinnedSet.size > 0 && onOpenPosterWithPinned && (
                <button
                  type="button"
                  className="chip-mini active"
                  onClick={() => onOpenPosterWithPinned([...pinnedSet])}
                  title="Open Quote Poster Studio with your pinned favorite lines"
                >
                  <ImageIcon size={11} />
                  <span>{pinnedSet.size} pinned · Poster</span>
                </button>
              )}
              {cues.length > 0 && (
                <button
                  type="button"
                  className={`icon-btn ${lyricFilterOpen ? 'is-active' : ''}`}
                  onClick={() => {
                    setLyricFilterOpen((v) => {
                      if (v) setLyricFilter('');
                      return !v;
                    });
                  }}
                  title="Search lyrics in this song"
                >
                  <Search size={13} />
                </button>
              )}
            </div>
          </div>

          {/* Section Jump & Chorus Loop Bar */}
          {sectionJumpList.length > 1 && !tapSync.active && (
            <div className="section-jump-bar" aria-label="Jump to song section">
              {sectionJumpList.map((sec, i) => {
                const isCur = activeIdx >= sec.firstIdx && activeIdx <= sec.lastIdx;
                return (
                  <button
                    key={`${sec.label}-${i}`}
                    type="button"
                    className={`section-jump-pill ${isCur ? 'is-active' : ''}`}
                    title="Click to jump · Shift+Click to loop this entire section"
                    onClick={(e) => {
                      if (e.shiftKey && onLoopSection) {
                        onLoopSection(sec.startMs / 1000, sec.endMs / 1000, sec.label);
                      } else {
                        onSeekMs(sec.startMs);
                      }
                    }}
                  >
                    <span>{sec.label}</span>
                    {onLoopSection && (
                      <span
                        role="button"
                        tabIndex={-1}
                        className="section-loop-btn"
                        title={`Practice loop ${sec.label}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onLoopSection(sec.startMs / 1000, sec.endMs / 1000, sec.label);
                        }}
                      >
                        <Repeat size={10} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {/* Inline Lyric Filter / Quick Jump */}
          {lyricFilterOpen && cues.length > 0 && (
            <div className="lyric-inline-search">
              <Search size={13} />
              <input
                type="text"
                value={lyricFilter}
                onChange={(e) => setLyricFilter(e.target.value)}
                placeholder="Jump to a lyric phrase in this song…"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setLyricFilter('');
                    setLyricFilterOpen(false);
                  }
                  if (e.key === 'Enter' && lyricFilter.trim()) {
                    const q = lyricFilter.trim().toLowerCase();
                    const hit = cues.find(
                      (c) =>
                        primaryTextFor(c).toLowerCase().includes(q) ||
                        secondaryTextFor(c).toLowerCase().includes(q)
                    );
                    if (hit) onSeekMs(hit.startMs);
                  }
                }}
              />
              {lyricFilter && (
                <button type="button" className="clear-x" onClick={() => setLyricFilter('')}>
                  <X size={12} />
                </button>
              )}
            </div>
          )}

          {/* Tap-to-Sync Interactive Strip */}
          {tapSync.active && (
            <div className="tapsync-banner">
              <div className="tapsync-info">
                <strong>Tap-to-Sync</strong>
                <span>
                  Line {Math.min(tapSync.nextIndex + 1, cues.length)} / {cues.length} — Press{' '}
                  <kbd>↓</kbd> or <kbd>Enter</kbd> right when each line begins
                </span>
              </div>
              <div className="tapsync-actions">
                <button
                  type="button"
                  className="btn-accent btn-xs"
                  onClick={onTapStamp}
                  disabled={tapSync.nextIndex >= cues.length}
                >
                  Stamp ({formatTime(nowMs / 1000)})
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={onTapUndo}
                  disabled={tapSync.nextIndex <= 0}
                  title="Undo last line"
                >
                  <RotateCcw size={13} />
                </button>
                <button type="button" className="btn-good btn-xs" onClick={onTapSave}>
                  <Check size={13} />
                  Save
                </button>
                <button type="button" className="btn-ghost btn-xs" onClick={onTapCancel}>
                  <X size={13} />
                </button>
              </div>
            </div>
          )}

          {/* Pinned Live Notes Strip when in "Both" mode */}
          {effectiveDisplayMode === 'both' && !tapSync.active && (
            <NotesStage
              song={song}
              nowMs={nowMs}
              isPlaying={isPlaying}
              hasAudio={hasAudio}
              busyAction={busyAction}
              lowEndMode={lowEndMode}
              variant="strip"
              onSeekMs={onSeekMs}
              onGenerateNotes={onGenerateNotes}
              onRunAiSync={onRunAiSync}
            />
          )}

          {/* Dedicated Full Notes Stage when user selects Notes OR song has no lyrics (Instrumental) */}
          {effectiveDisplayMode === 'notes' && !tapSync.active ? (
            <NotesStage
              song={song}
              nowMs={nowMs}
              isPlaying={isPlaying}
              hasAudio={hasAudio}
              busyAction={busyAction}
              lowEndMode={lowEndMode}
              variant="full"
              onSeekMs={onSeekMs}
              onGenerateNotes={onGenerateNotes}
              onRunAiSync={onRunAiSync}
            />
          ) : (
          /* Scrolling Lyric Stream */
          <div
            ref={listRef}
            className="lyrics-scroll"
            onWheel={handleManualWheel}
            onTouchStart={handleManualWheel}
          >
            {cues.length === 0 ? (
              <div className="lyrics-empty-state">
                <div className="empty-orb">♪</div>
                <h3>No AI lyrics or notes yet</h3>
                <p>
                  {hasAudio || isYouTubeSource
                    ? 'Let Gemini AI listen directly to the audio to track exact lyrics, word timing, and musical notes (shows Notes Only automatically if instrumental).'
                    : 'Attach an audio file or paste lyrics to get started.'}
                </p>
                <div className="empty-actions">
                  {(hasAudio || isYouTubeSource) && (
                    <button
                      type="button"
                      className="btn-accent"
                      onClick={onRunAiSync}
                      disabled={Boolean(busyAction)}
                    >
                      <Wand2 size={16} />
                      {busyAction === 'sync'
                        ? 'AI listening to audio…'
                        : 'AI Sync Lyrics & Notes'}
                    </button>
                  )}
                  {(hasAudio || isYouTubeSource) && onGenerateNotes && (
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={onGenerateNotes}
                      disabled={Boolean(busyAction)}
                    >
                      <Music2 size={15} />
                      {busyAction === 'notes'
                        ? 'Generating notes…'
                        : 'Generate Notes Only (AI)'}
                    </button>
                  )}
                  <button type="button" className="btn-ghost" onClick={onOpenEdit}>
                    <Pencil size={15} />
                    Paste Lyrics
                  </button>
                </div>
              </div>
            ) : (
              <div className="lyrics-inner">
                <div className="lyrics-spacer-top" />
                {cues.map((cue, idx) => {
                  const prevSec = idx > 0 ? cues[idx - 1].section : '';
                  const showSectionHeader = cue.section && cue.section !== prevSec;

                  const isTapTarget = tapSync.active && idx === tapSync.nextIndex;
                  const isTapDone = tapSync.active && idx < tapSync.nextIndex;

                  const status = tapSync.active
                    ? isTapTarget
                      ? 'active'
                      : isTapDone
                        ? 'past'
                        : 'upcoming'
                    : idx === activeIdx
                      ? 'active'
                      : activeIdx >= 0
                        ? idx < activeIdx
                          ? 'past'
                          : 'upcoming'
                        : nextIdx >= 0 && idx < nextIdx
                          ? 'past'
                          : nowMs > cue.endMs
                            ? 'past'
                            : 'upcoming';

                  const dist =
                    activeIdx >= 0
                      ? Math.abs(idx - activeIdx)
                      : nextIdx >= 0
                        ? Math.abs(idx - nextIdx)
                        : idx;
                  const depthClass =
                    status === 'active'
                      ? 'depth-0'
                      : dist === 1
                        ? 'depth-1'
                        : dist === 2
                          ? 'depth-2'
                          : dist <= 4
                            ? 'depth-3'
                            : 'depth-far';

                  const pText = primaryTextFor(cue);
                  const sText = secondaryTextFor(cue);
                  const filterQ = lyricFilter.trim().toLowerCase();
                  if (
                    filterQ &&
                    !pText.toLowerCase().includes(filterQ) &&
                    !sText.toLowerCase().includes(filterQ)
                  ) {
                    return null;
                  }
                  const isPinned = pinnedSet.has(cue.id);

                  return (
                    <React.Fragment key={cue.id}>
                      {showSectionHeader && !filterQ && (
                        <div
                          className={`lyric-section-divider intensity-${cue.intensity || 'normal'} ${
                            activeCue?.section === cue.section ? 'is-current-section' : ''
                          }`}
                        >
                          <span className="sec-pill">{cue.section}</span>
                          <span className="sec-rule" />
                        </div>
                      )}
                      <div
                        ref={(el) => {
                          if (el) lineRefs.current.set(idx, el);
                          else lineRefs.current.delete(idx);
                        }}
                        className={`lyric-cue-row ${isPinned ? 'is-pinned' : ''}`}
                      >
                        <button
                          type="button"
                          className={`lyric-cue-btn ${depthClass} status-${status} intensity-${cue.intensity || 'normal'} ${
                            isTapTarget ? 'tap-target' : ''
                          } ${filterQ ? 'is-filter-hit' : ''}`}
                          onClick={() => {
                            if (tapSync.active) {
                              onTapStamp();
                            } else {
                              onSeekMs(cue.startMs);
                            }
                          }}
                        >
                          <span className="lyric-time-tag">{formatTime(cue.startMs / 1000)}</span>
                          <span className="lyric-text-stack">
                            <KaraokeLine
                              cue={cue}
                              text={pText}
                              isOriginal={primaryTrack === 'original'}
                              langCode={
                                primaryTrack.startsWith('lang:')
                                  ? primaryTrack.slice(5)
                                  : song.sourceLanguage
                              }
                              nextCueStartMs={idx + 1 < cues.length ? cues[idx + 1].startMs : null}
                              songPace={songPace}
                              audioCadence={audioCadenceMap?.get(cue.id) || null}
                              status={status}
                              nowMs={nowMs}
                              lyricMotion={lyricMotion}
                              variant="stage"
                            />
                            {sText && (
                              <span className={`lyric-sub-line status-${status}`}>
                                {sText}
                              </span>
                            )}
                            {effectiveDisplayMode === 'both' && (() => {
                              const nc = noteForCueMs(cue.startMs);
                              if (!nc) return null;
                              return (
                                <span className="lyric-inline-notes">
                                  {nc.chord && <strong className="inline-chord">{nc.chord}</strong>}
                                  {nc.notes?.length > 0 && (
                                    <span className="inline-note-seq">{nc.notes.slice(0, 6).join(' · ')}</span>
                                  )}
                                </span>
                              );
                            })()}
                          </span>
                        </button>
                        {!tapSync.active && (
                          <div className="lyric-line-actions">
                            {onTogglePinCue && (
                              <button
                                type="button"
                                className={`lyric-act-btn ${isPinned ? 'is-pinned' : ''}`}
                                title={isPinned ? 'Unpin favorite line' : 'Pin favorite line'}
                                onClick={() => onTogglePinCue(cue.id)}
                              >
                                <Bookmark size={13} fill={isPinned ? 'currentColor' : 'none'} />
                              </button>
                            )}
                            {onCopyLyric && (
                              <button
                                type="button"
                                className="lyric-act-btn"
                                title="Copy lyric line"
                                onClick={() => onCopyLyric(sText ? `${pText}\n${sText}` : pText)}
                              >
                                <Copy size={13} />
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </React.Fragment>
                  );
                })}
                <div className="lyrics-spacer-bottom" />
              </div>
            )}
          </div>
          )}
        </section>
      )}
    </div>
  );
}
