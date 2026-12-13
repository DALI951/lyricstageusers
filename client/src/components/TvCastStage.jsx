import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Maximize2,
  Minimize2,
  Music2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Tv,
  Wifi,
  WifiOff,
} from 'lucide-react';
import MoodStageCanvas from './MoodStageCanvas.jsx';
import KaraokeLine from './KaraokeLine.jsx';
import { AudioReactiveEngine } from '../lib/audio-engine.js';
import { api } from '../lib/api.js';
import { computeSongPace, findActiveCueIndex, resolveTrackText } from '../lib/karaoke.js';

const DEFAULT_MOOD = {
  id: 'midnight-velvet',
  label: 'Midnight Velvet',
  palette: {
    bgDeep: '#09070f',
    bgMid: '#181028',
    bgOrb1: '#ff6eb4',
    bgOrb2: '#8b5cf6',
    bgOrb3: '#22d3ee',
    accent: '#ff8cc6',
    accent2: '#a855f7',
    lit: '#ffe3f1',
    litGlow: 'rgba(255, 140, 198, 0.52)',
    textMuted: 'rgba(255, 255, 255, 0.54)',
  },
  fonts: {
    display: "'Plus Jakarta Sans', system-ui, sans-serif",
    lyrics: "'Plus Jakarta Sans', system-ui, sans-serif",
    ui: "'Plus Jakarta Sans', system-ui, sans-serif",
    lyricWeight: 800,
    lyricTracking: '-0.02em',
  },
  stage: {
    particles: 'bokeh',
    lyricMotion: 'silk',
  },
};

function trackLabel(k) {
  if (k === 'follow') return 'Follow PC';
  if (k === 'original') return 'Original';
  if (k === 'english') return 'English';
  if (k === 'phonetic') return 'Sounds Like';
  if (k === 'none') return 'Off';
  if (k.startsWith('lang:')) return k.slice(5).toUpperCase();
  return k;
}

export default function TvCastStage() {
  const [connected, setConnected] = useState(false);
  const [remoteState, setRemoteState] = useState(null);
  const [song, setSong] = useState(null);
  const [nowSec, setNowSec] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fontScale, setFontScale] = useState(1.15);
  const [trackOverride, setTrackOverride] = useState('follow');
  const [showSecondary, setShowSecondary] = useState(true);
  const [controlsVisible, setControlsVisible] = useState(false);

  const anchorRef = useRef({ sec: 0, perf: 0, isPlaying: false, rate: 1 });
  const loadedSongIdRef = useRef('');
  const reactiveRef = useRef(null);
  if (!reactiveRef.current) reactiveRef.current = new AudioReactiveEngine();
  const metricsRef = useRef({ bass: 0.12, mid: 0.12, energy: 0.12, bins: new Float32Array(32) });
  const hideTimerRef = useRef(0);

  // Fullscreen listener
  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  // Apply incoming remote state snapshot
  const applyRemoteState = (st) => {
    if (!st || typeof st !== 'object') return;
    setRemoteState(st);
    const incomingSec = Number(st.currentSec) || 0;
    const playing = Boolean(st.isPlaying);
    const rate = Number(st.playbackRate) || 1;
    // Compensate slightly for network/SSE delivery latency if server timestamp is close
    anchorRef.current = {
      sec: incomingSec,
      perf: performance.now(),
      isPlaying: playing,
      rate,
    };
    setNowSec(incomingSec);

    const nextId = String(st.songId || '');
    if (nextId && nextId !== loadedSongIdRef.current) {
      loadedSongIdRef.current = nextId;
      api
        .getSong(nextId)
        .then((res) => {
          if (res?.song && loadedSongIdRef.current === nextId) {
            setSong(res.song);
          }
        })
        .catch(() => {});
    } else if (!nextId) {
      loadedSongIdRef.current = '';
      setSong(null);
    }
  };

  // Subscribe to SSE live stream + fetch initial state
  useEffect(() => {
    let active = true;
    api
      .getRemoteState()
      .then((res) => {
        if (active && res?.state) applyRemoteState(res.state);
      })
      .catch(() => {});

    const es = new EventSource('/api/remote/stream');
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.addEventListener('state', (ev) => {
      setConnected(true);
      try {
        applyRemoteState(JSON.parse(ev.data || '{}'));
      } catch {
        // ignore
      }
    });
    es.addEventListener('library_changed', () => {
      if (loadedSongIdRef.current) {
        api
          .getSong(loadedSongIdRef.current)
          .then((res) => {
            if (active && res?.song) setSong(res.song);
          })
          .catch(() => {});
      }
    });

    return () => {
      active = false;
      es.close();
    };
  }, []);

  const effectiveMood = remoteState?.mood || song?.mood || DEFAULT_MOOD;

  // Apply mood CSS custom properties so KaraokeLine glows match the active song
  useEffect(() => {
    const m = effectiveMood || DEFAULT_MOOD;
    const p = m.palette || DEFAULT_MOOD.palette;
    const f = m.fonts || DEFAULT_MOOD.fonts;
    const r = document.documentElement.style;
    r.setProperty('--bg-deep', p.bgDeep || '#09070f');
    r.setProperty('--bg-mid', p.bgMid || '#181028');
    r.setProperty('--accent', p.accent || '#ff8cc6');
    r.setProperty('--accent-2', p.accent2 || '#a855f7');
    r.setProperty('--lit', p.lit || '#ffe3f1');
    r.setProperty('--lit-glow', p.litGlow || 'rgba(255,140,198,0.5)');
    r.setProperty('--text-muted', p.textMuted || 'rgba(255,255,255,0.55)');
    r.setProperty('--font-display', f.display || DEFAULT_MOOD.fonts.display);
    r.setProperty('--font-lyrics', f.lyrics || DEFAULT_MOOD.fonts.lyrics);
    r.setProperty('--font-ui', f.ui || DEFAULT_MOOD.fonts.ui);
    r.setProperty('--lyric-weight', String(f.lyricWeight || 800));
    r.setProperty('--lyric-tracking', f.lyricTracking || '-0.02em');
    document.title = song?.title ? `${song.title} · LyricStage TV` : 'LyricStage Party TV';
  }, [effectiveMood, song?.title]);

  // Smooth 60fps local clock interpolation + ambient canvas motion
  useEffect(() => {
    let raf = 0;
    const tick = (perfNow) => {
      const a = anchorRef.current;
      let tSec = a.sec;
      if (a.isPlaying) {
        const dt = Math.max(0, (perfNow - a.perf) / 1000);
        tSec = a.sec + dt * a.rate;
      }
      setNowSec(tSec);
      metricsRef.current = reactiveRef.current.sample({
        isPlaying: a.isPlaying,
        hasLiveAudio: false,
        bpm: song?.bpm || 96,
        timeSec: tSec,
        sectionBoost: 1.08,
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [song?.bpm]);

  const availableTracks = useMemo(() => {
    const out = ['follow', 'original'];
    for (const k of Object.keys(song?.tracks || {})) {
      if (song.tracks[k] && Object.keys(song.tracks[k]).length > 0 && !out.includes(k)) {
        out.push(k);
      }
    }
    return out;
  }, [song?.tracks]);

  const activePrimaryTrack =
    trackOverride === 'follow' ? remoteState?.primaryTrack || 'original' : trackOverride;
  const activeSecondaryTrack = showSecondary
    ? remoteState?.secondaryTrack && remoteState.secondaryTrack !== 'none'
      ? remoteState.secondaryTrack
      : activePrimaryTrack === 'original'
        ? song?.tracks?.english
          ? 'english'
          : song?.tracks?.phonetic
            ? 'phonetic'
            : 'none'
        : 'original'
    : 'none';

  const syncOffsetMs =
    typeof remoteState?.syncOffsetMs === 'number'
      ? remoteState.syncOffsetMs
      : song?.syncOffsetMs || 0;
  const nowMs = Math.max(0, nowSec * 1000 - syncOffsetMs);
  const cues = song?.cues || [];
  const songPace = useMemo(() => computeSongPace(cues, song?.bpm), [cues, song?.bpm]);
  const { activeIdx, nextIdx } = useMemo(() => findActiveCueIndex(cues, nowMs), [cues, nowMs]);

  const activeCue = activeIdx >= 0 ? cues[activeIdx] : null;
  const prevCue = activeIdx > 0 ? cues[activeIdx - 1] : null;
  const nextCue = nextIdx >= 0 ? cues[nextIdx] : null;
  const afterNextCue = nextIdx >= 0 && nextIdx + 1 < cues.length ? cues[nextIdx + 1] : null;

  const countdownSec = useMemo(() => {
    if (activeCue || !nextCue || !remoteState?.isPlaying) return null;
    const waitMs = nextCue.startMs - nowMs;
    if (waitMs < 400 || waitMs > 25000) return null;
    return Math.max(1, Math.ceil(waitMs / 1000));
  }, [activeCue, nextCue, remoteState?.isPlaying, nowMs]);

  const wakeControls = () => {
    setControlsVisible(true);
    clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => setControlsVisible(false), 3200);
  };

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // ignore
    }
  };

  const sendCmd = (command) => {
    api.sendRemoteCommand(command).catch(() => {});
  };

  const lyricMotion = effectiveMood?.stage?.lyricMotion || 'silk';

  return (
    <div
      className="tv-stage-root"
      onMouseMove={wakeControls}
      onTouchStart={wakeControls}
      onClick={wakeControls}
    >
      <MoodStageCanvas
        mood={effectiveMood}
        coverUrl={song?.coverUrl || remoteState?.coverUrl}
        metricsRef={metricsRef}
        sectionIntensity={activeCue?.intensity || 'normal'}
        reducedMotion={false}
      />

      {/* Top Subtle Now-Playing Glass Pill */}
      <header className="tv-top-bar">
        {song ? (
          <div className="tv-song-pill">
            {song.coverUrl ? (
              <img src={song.coverUrl} alt="" className="tv-cover" />
            ) : (
              <div className="tv-cover tv-cover-fallback">
                <Music2 size={20} />
              </div>
            )}
            <div className="tv-song-meta">
              <div className="tv-song-title">{song.title}</div>
              <div className="tv-song-artist">
                {song.artist || 'LyricStage'}
                {activeCue?.section ? ` · ${activeCue.section}` : ''}
              </div>
            </div>
          </div>
        ) : (
          <div className="tv-song-pill">
            <div className="tv-cover tv-cover-fallback">
              <Tv size={20} />
            </div>
            <div className="tv-song-meta">
              <div className="tv-song-title">LyricStage Party TV</div>
              <div className="tv-song-artist">Live LAN Stage</div>
            </div>
          </div>
        )}

        <div className={`tv-conn-badge ${connected ? 'is-live' : ''}`}>
          {connected ? <Wifi size={13} /> : <WifiOff size={13} />}
          <span>{connected ? (remoteState?.isPlaying ? 'LIVE' : 'CONNECTED') : 'RECONNECTING…'}</span>
        </div>
      </header>

      {/* Center Cinema Karaoke Lyrics */}
      <main className="tv-lyrics-center" style={{ '--tv-scale': fontScale }}>
        {!song ? (
          <div className="tv-standby">
            <Tv size={54} className="tv-standby-icon" />
            <h1>Party / TV Stage Ready</h1>
            <p>Play any song on your LyricStage PC and synced karaoke lyrics will appear here automatically.</p>
          </div>
        ) : cues.length === 0 ? (
          <div className="tv-standby">
            <h1>{song.title}</h1>
            <p>{song.artist || 'Instrumental / No lyrics attached yet'}</p>
          </div>
        ) : (
          <div className="tv-cue-stack">
            {prevCue && (
              <div className="tv-line-prev">
                {resolveTrackText(song, prevCue, activePrimaryTrack)}
              </div>
            )}

            {activeCue ? (
              <div className="tv-line-active-wrap">
                <div className="tv-line-active">
                  <KaraokeLine
                    cue={activeCue}
                    text={resolveTrackText(song, activeCue, activePrimaryTrack)}
                    isOriginal={activePrimaryTrack === 'original'}
                    nextCueStartMs={activeIdx >= 0 && activeIdx + 1 < cues.length ? cues[activeIdx + 1].startMs : null}
                    songPace={songPace}
                    status="active"
                    nowMs={nowMs}
                    lyricMotion={lyricMotion}
                    variant="stage"
                  />
                </div>
                {activeSecondaryTrack !== 'none' &&
                  activeSecondaryTrack !== activePrimaryTrack &&
                  resolveTrackText(song, activeCue, activeSecondaryTrack) !==
                    resolveTrackText(song, activeCue, activePrimaryTrack) && (
                    <div className="tv-line-secondary">
                      {resolveTrackText(song, activeCue, activeSecondaryTrack)}
                    </div>
                  )}
              </div>
            ) : countdownSec !== null ? (
              <div className="tv-countdown">
                <span className="tv-countdown-ring">{countdownSec}</span>
                <span>Get ready to sing…</span>
              </div>
            ) : (
              <div className="tv-line-active tv-line-waiting">
                {nextCue ? resolveTrackText(song, nextCue, activePrimaryTrack) : '♪'}
              </div>
            )}

            {nextCue && (activeCue || countdownSec !== null) && (
              <div className="tv-line-next">
                {resolveTrackText(song, nextCue, activePrimaryTrack)}
              </div>
            )}
            {afterNextCue && activeCue && (
              <div className="tv-line-after">
                {resolveTrackText(song, afterNextCue, activePrimaryTrack)}
              </div>
            )}
          </div>
        )}
      </main>

      {/* Bottom Live Song Progress Line */}
      {song && (
        <div className="tv-progress-rail" aria-hidden="true">
          <div
            className="tv-progress-fill"
            style={{
              width: `${Math.min(100, Math.max(0, (nowSec / Math.max(0.1, remoteState?.durationSec || song.durationSec || 1)) * 100)).toFixed(2)}%`,
            }}
          />
        </div>
      )}

      {/* Auto-Hiding Hover Party Controls */}
      <footer className={`tv-hover-controls ${controlsVisible ? 'is-visible' : ''}`}>
        <button
          type="button"
          className="chip-mini"
          onClick={() => sendCmd('prev')}
          title="Previous Song on PC"
        >
          <SkipBack size={13} /> Prev
        </button>
        <button
          type="button"
          className="chip-mini"
          onClick={() => sendCmd('togglePlay')}
          title="Play / Pause on PC"
        >
          {remoteState?.isPlaying ? <Pause size={13} /> : <Play size={13} />}
          {remoteState?.isPlaying ? 'Pause' : 'Play'}
        </button>
        <button
          type="button"
          className="chip-mini"
          onClick={() => sendCmd('next')}
          title="Next Song on PC"
        >
          <SkipForward size={13} /> Next
        </button>

        <div className="tv-ctrl-sep" />

        <select
          className="select-input tv-select"
          value={trackOverride}
          onChange={(e) => setTrackOverride(e.target.value)}
          aria-label="TV Lyric Language"
        >
          {availableTracks.map((k) => (
            <option key={k} value={k}>
              {trackLabel(k)}
            </option>
          ))}
        </select>

        <button
          type="button"
          className={`chip-mini ${showSecondary ? 'active' : ''}`}
          onClick={() => setShowSecondary((v) => !v)}
        >
          Dual Line
        </button>

        <div className="tv-ctrl-sep" />

        {[
          { label: 'A-', val: Math.max(0.75, +(fontScale - 0.15).toFixed(2)) },
          { label: 'A+', val: Math.min(1.65, +(fontScale + 0.15).toFixed(2)) },
        ].map((b) => (
          <button
            key={b.label}
            type="button"
            className="chip-mini"
            onClick={() => setFontScale(b.val)}
          >
            {b.label}
          </button>
        ))}

        <button type="button" className="chip-mini active" onClick={toggleFullscreen}>
          {isFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          {isFullscreen ? 'Exit' : 'Fullscreen'}
        </button>
      </footer>
    </div>
  );
}
