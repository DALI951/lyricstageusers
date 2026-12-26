import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioLines,
  BarChart3,
  BookOpen,
  Captions,
  ChevronDown,
  Film,
  Globe,
  Image as ImageIcon,
  Languages,
  Library,
  Loader2,
  PictureInPicture2,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Tv,
  Youtube,
  Link2,
  FileText,
  Zap,
} from 'lucide-react';
import { api } from './lib/api.js';
import {
  formatOriginLabel,
  formatVersionBadge,
  isManualClientSong,
  isSongOutdatedEngine,
} from './lib/lyrics-engine-ui.js';
import { analyzeAudioUrlCadence, buildSongCadenceMap } from './lib/audio-cadence.js';
import { AudioReactiveEngine, EQ_PRESETS } from './lib/audio-engine.js';
import { computeSmartOutroStartSec, pickAutoDjTracks } from './lib/auto-dj.js';
import { buildEffectiveMood, extractCoverColors } from './lib/color-extract.js';
import { findActiveCueIndex, isTrackCached, resolveTrackText } from './lib/karaoke.js';
import {
  clearUpcomingQueue,
  createEmptyQueue,
  currentQueueId,
  deserializeQueue,
  enqueueSongs,
  getNextQueueId,
  getPrevQueueId,
  getUpcomingQueueItems,
  insertQueueNext,
  jumpQueueToIndex,
  moveQueueItem,
  pruneMissingFromQueue,
  removeQueueAt,
  replaceQueue,
  serializeQueue,
  setQueueShuffle,
  syncQueueToSong,
} from './lib/playback-queue.js';
import MoodStageCanvas from './components/MoodStageCanvas.jsx';
import KaraokeStage from './components/KaraokeStage.jsx';
import YouTubePlayer from './components/YouTubePlayer.jsx';
import PlayerDock from './components/PlayerDock.jsx';
import LibrarySidebar from './components/LibrarySidebar.jsx';
import MoodPopover from './components/MoodPopover.jsx';
import AddSongModal from './components/AddSongModal.jsx';
import SettingsModal from './components/SettingsModal.jsx';
import EditSongModal from './components/EditSongModal.jsx';
import AudioStudioDrawer from './components/AudioStudioDrawer.jsx';
import QueuePanel from './components/QueuePanel.jsx';
import InsightsModal from './components/InsightsModal.jsx';
import PosterModal from './components/PosterModal.jsx';
import RecordStudioModal from './components/RecordStudioModal.jsx';
import VideoExportModal from './components/VideoExportModal.jsx';
import TvCastModal from './components/TvCastModal.jsx';
import StatsModal from './components/StatsModal.jsx';
import CommandPalette from './components/CommandPalette.jsx';
import LoginGate from './components/LoginGate.jsx';

const FALLBACK_MOOD = {
  id: 'dreamy',
  label: 'Dreamy Synth',
  tagline: 'Soft analog glow & tape haze',
  energy: 0.36,
  palette: {
    bgDeep: '#120814',
    bgMid: '#241029',
    bgOrb1: '#ff6eb4',
    bgOrb2: '#8b5cf6',
    bgOrb3: '#fda4af',
    surface: 'rgba(30, 14, 34, 0.56)',
    surfaceBorder: 'rgba(255, 182, 217, 0.18)',
    accent: '#ff8cc6',
    accentSoft: 'rgba(255, 140, 198, 0.24)',
    lit: '#ffb3db',
    litEdge: '#ffe6f3',
    unlit: 'rgba(255, 236, 246, 0.42)',
    glow: 'rgba(255, 122, 192, 0.62)',
    textPrimary: '#fff4fa',
    textMuted: 'rgba(255, 224, 240, 0.66)',
  },
  fonts: {
    display: '"Fraunces", Georgia, serif',
    lyrics: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
    ui: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
    displayStyle: 'italic',
    lyricWeight: 700,
    lyricTracking: '-0.015em',
  },
  stage: {
    particleMode: 'bokeh',
    visualizer: 'ribbon',
    motionSpeed: 0.45,
    lyricMotion: 'silk',
    artShape: 'rounded',
    vinylSheen: false,
    tapeGrain: 0.08,
    scanlines: 0.055,
    vignette: 0.58,
    blurAmount: 78,
  },
};

export default function App() {
  const [settings, setSettings] = useState(null);
  const settingsRef = useRef(null);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  const resolvePreferredTrack = useCallback((song, st = settingsRef.current) => {
    const raw = st?.defaultLyricTrack || 'original';
    const pref =
      raw === 'custom' ? `lang:${st?.customLang || 'ar'}` : raw;
    if (!song || pref === 'original') return 'original';
    return isTrackCached(song, pref) ? pref : 'original';
  }, []);
  const [moodPresets, setMoodPresets] = useState([]);
  const [songs, setSongs] = useState([]);
  const [activeSong, setActiveSong] = useState(null); // currently viewed song on stage
  const [playingSong, setPlayingSong] = useState(null); // currently loaded/playing deck song
  const [loadingInit, setLoadingInit] = useState(true);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [viewMode, setViewMode] = useState('stage'); // 'stage' | 'subtitle'
  const [stageDisplayMode, setStageDisplayMode] = useState(() => {
    try {
      const saved = localStorage.getItem('lyricstage_display_mode');
      return ['lyrics', 'notes', 'both'].includes(saved) ? saved : 'lyrics';
    } catch {
      return 'lyrics';
    }
  });
  const handleStageDisplayModeChange = useCallback((nextMode) => {
    if (!['lyrics', 'notes', 'both'].includes(nextMode)) return;
    setStageDisplayMode(nextMode);
    try {
      localStorage.setItem('lyricstage_display_mode', nextMode);
    } catch {
      // ignore
    }
  }, []);
  const [focusMode, setFocusMode] = useState(false);
  const [primaryTrack, setPrimaryTrack] = useState('original'); // 'original' | 'english' | 'phonetic' | 'lang:<code>'
  const [secondaryTrack, setSecondaryTrack] = useState('none');
  const [subMenuOpen, setSubMenuOpen] = useState(false);
  const [moodOpen, setMoodOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [droppedFile, setDroppedFile] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [studioOpen, setStudioOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [insightsOpen, setInsightsOpen] = useState(false);
  const [posterOpen, setPosterOpen] = useState(false);
  const [posterInitialCueIds, setPosterInitialCueIds] = useState(null);
  const [recordOpen, setRecordOpen] = useState(false);
  const [videoExportOpen, setVideoExportOpen] = useState(false);
  const [tvCastOpen, setTvCastOpen] = useState(false);
  const [statsOpen, setStatsOpen] = useState(false);
  const [rescanProgress, setRescanProgress] = useState(null);
  const autoUpgradedIdsRef = useRef(new Set());
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);
  const [authStatus, setAuthStatus] = useState(null);
  const [authSyncEvent, setAuthSyncEvent] = useState(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [updateInfo, setUpdateInfo] = useState(null);
  const quickAudioInputRef = useRef(null);
  const playRecordedRef = useRef(null);
  const videoSlotRef = useRef(null);
  const ytLayerRef = useRef(null);
  const [ytOverlayHost, setYtOverlayHost] = useState(null);
  const pendingAutoPlayRef = useRef(null);
  const pendingRestoreSecRef = useRef(null);
  const lastSavedPosAtRef = useRef(0);

  // Sleep Timer ('off' | 'timed' | 'end')
  const [sleepTimerMode, setSleepTimerMode] = useState('off');
  const [sleepEndsAt, setSleepEndsAt] = useState(0);
  const [sleepRemainingSec, setSleepRemainingSec] = useState(0);
  const sleepTimerModeRef = useRef('off');
  sleepTimerModeRef.current = sleepTimerMode;

  // Playlists, Snapshot Playback Queue, Shuffle & Repeat
  // Playback order is owned strictly by `playbackQueue` (a persisted snapshot of
  // song IDs) so library refreshes, syncs, favorites, or browsing another
  // playlist can NEVER reorder playback or jump back to index 0.
  const [playlists, setPlaylists] = useState([]);
  const [activePlaylistId, setActivePlaylistId] = useState(null);
  const [playbackQueue, setPlaybackQueue] = useState(() => createEmptyQueue());
  const playbackQueueRef = useRef(playbackQueue);
  playbackQueueRef.current = playbackQueue;
  const queueHydratedRef = useRef(false);
  const advancingTrackRef = useRef(false);
  const songsRef = useRef(songs);
  songsRef.current = songs;
  const [shuffle, setShuffle] = useState(() => {
    try {
      const m = JSON.parse(localStorage.getItem('lyricstage_playback_modes_v1') || '{}');
      return Boolean(m.shuffle);
    } catch {
      return false;
    }
  });
  const shuffleRef = useRef(shuffle);
  shuffleRef.current = shuffle;
  const [repeatMode, setRepeatMode] = useState(() => {
    try {
      const m = JSON.parse(localStorage.getItem('lyricstage_playback_modes_v1') || '{}');
      return m.repeatMode === 'all' || m.repeatMode === 'one' ? m.repeatMode : 'off';
    } catch {
      return 'off';
    }
  });
  const repeatModeRef = useRef(repeatMode);
  repeatModeRef.current = repeatMode;
  const [autoDj, setAutoDj] = useState(() => {
    try {
      const m = JSON.parse(localStorage.getItem('lyricstage_playback_modes_v1') || '{}');
      return Boolean(m.autoDj);
    } catch {
      return false;
    }
  });
  const autoDjRef = useRef(autoDj);
  autoDjRef.current = autoDj;

  const commitQueue = useCallback((updater) => {
    const prev = playbackQueueRef.current;
    const next = typeof updater === 'function' ? updater(prev) : updater;
    playbackQueueRef.current = next;
    try {
      localStorage.setItem('lyricstage_playback_queue_v1', serializeQueue(next));
    } catch {
      // ignore storage quota errors
    }
    setPlaybackQueue(next);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(
        'lyricstage_playback_modes_v1',
        JSON.stringify({ shuffle, repeatMode, autoDj })
      );
    } catch {
      // ignore
    }
  }, [shuffle, repeatMode, autoDj]);

  const stableLibraryIds = useCallback((list = songsRef.current) => {
    return [...(list || [])]
      .sort(
        (a, b) =>
          (b.createdAt || 0) - (a.createdAt || 0) ||
          String(a.id || '').localeCompare(String(b.id || ''))
      )
      .map((s) => s.id);
  }, []);

  // Audio Studio DSP & A-B Loop (persisted across restarts)
  const savedDsp = useMemo(() => {
    try {
      const raw = localStorage.getItem('lyricstage_dsp_v1');
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }, []);
  const [vocalRemoval, setVocalRemoval] = useState(0);
  const [eqGains, setEqGains] = useState(() =>
    Array.isArray(savedDsp.eqGains) && savedDsp.eqGains.length === 5
      ? savedDsp.eqGains
      : [0, 0, 0, 0, 0]
  );
  const [eqPreset, setEqPreset] = useState(() => savedDsp.eqPreset || 'flat');
  const [reverbMix, setReverbMix] = useState(() => Number(savedDsp.reverbMix) || 0);
  const [stereoWidth, setStereoWidth] = useState(() =>
    Number.isFinite(Number(savedDsp.stereoWidth)) ? Number(savedDsp.stereoWidth) : 1.0
  );
  const [loudnessNorm, setLoudnessNorm] = useState(() => Boolean(savedDsp.loudnessNorm));
  const [crossfadeSec, setCrossfadeSec] = useState(() => Number(savedDsp.crossfadeSec) || 0);
  const [smartSilenceTrim, setSmartSilenceTrim] = useState(() => Boolean(savedDsp.smartSilenceTrim));
  const smartSilenceTrimRef = useRef(smartSilenceTrim);
  smartSilenceTrimRef.current = smartSilenceTrim;
  const smartTrimTriggeredRef = useRef('');
  const [pitchSemitones, setPitchSemitones] = useState(0);
  const [loopA, setLoopA] = useState(null);
  const [loopB, setLoopB] = useState(null);

  useEffect(() => {
    try {
      localStorage.setItem(
        'lyricstage_dsp_v1',
        JSON.stringify({ eqGains, eqPreset, reverbMix, stereoWidth, loudnessNorm, crossfadeSec, smartSilenceTrim })
      );
    } catch {
      // ignore storage quota errors
    }
  }, [eqGains, eqPreset, reverbMix, stereoWidth, loudnessNorm, crossfadeSec, smartSilenceTrim]);

  // Optional AI Stems (Demucs) & Video Export Progress
  const [stemsStatus, setStemsStatus] = useState(null);
  const [stemJobs, setStemJobs] = useState({});
  const [stemMode, setStemMode] = useState('original'); // 'original' | 'instrumental' | 'vocals'
  const [stemGuideLevel, setStemGuideLevel] = useState(0);
  const [videoExportProgress, setVideoExportProgress] = useState(null);

  const [busyAction, setBusyAction] = useState(null); // 'sync' | 'english' | 'phonetic' | 'mood' | 'lang:...'
  const [toast, setToast] = useState(null);

  // Playback state
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentSec, setCurrentSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const [volume, setVolume] = useState(0.9);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);

  // Tap-to-Sync state
  const [tapSync, setTapSync] = useState({ active: false, nextIndex: 0, stamps: [] });

  // Cover-derived palette
  const [coverColors, setCoverColors] = useState(null);

  // Refs for 60fps smooth clock & Web Audio FFT
  const audioRef = useRef(null);
  const guideVocalsRef = useRef(null);
  const pendingStemSwitchRef = useRef(null);
  const remoteCmdRef = useRef({});
  const ytRef = useRef(null);
  const isPlayingRef = useRef(false);
  isPlayingRef.current = isPlaying;
  const playingSongRef = useRef(null);
  playingSongRef.current = playingSong;
  const reactiveRef = useRef(null);
  const metricsRef = useRef({ bass: 0.08, mid: 0.08, energy: 0.08, bins: new Float32Array(32) });
  const ytClockRef = useRef({ lastPollPerf: 0, lastYtTime: 0 });
  const audioClockRef = useRef({ lastAudioSec: -1, anchorPerf: 0, songId: '' });
  const bpmClockRef = useRef({ lastPerf: 0, sec: 0 });
  const [audioCadenceMap, setAudioCadenceMap] = useState(null);
  const pipWindowRef = useRef(null);
  const toastTimerRef = useRef(null);
  const offsetTimerRef = useRef(null);

  if (!reactiveRef.current) {
    reactiveRef.current = new AudioReactiveEngine();
  }

  const showToast = useCallback((message, kind = 'info', durationMs = 3400) => {
    clearTimeout(toastTimerRef.current);
    setToast({ message, kind });
    if (durationMs > 0) {
      toastTimerRef.current = setTimeout(() => setToast(null), durationMs);
    }
  }, []);

  const refreshLibrary = useCallback(async () => {
    const { songs: list } = await api.listSongs();
    setSongs(list);
    if (queueHydratedRef.current) {
      const validSet = new Set(list.map((s) => s.id));
      commitQueue((prev) => pruneMissingFromQueue(prev, validSet));
    }
    return list;
  }, [commitQueue]);

  const applyUpdatedSong = useCallback((updated) => {
    if (!updated?.id) return;
    setActiveSong((cur) => (cur?.id === updated.id ? updated : cur));
    setPlayingSong((cur) => (cur?.id === updated.id ? updated : cur));
  }, []);

  // Browse/view a song. If another song is currently playing, KEEP IT PLAYING uninterrupted!
  // It only stops when the user explicitly stops/pauses it or explicitly starts another song.
  const selectSongById = useCallback(async (id, resetTrack = true) => {
    if (!id) return;
    const { song } = await api.getSong(id);
    setActiveSong(song);
    if (resetTrack) {
      setPrimaryTrack(resolvePreferredTrack(song));
      setSecondaryTrack('none');
    }
    try {
      localStorage.setItem('lyricstage_last_song', id);
    } catch {
      // ignore
    }

    const curPlaying = playingSongRef.current;
    if (curPlaying?.id === song.id) {
      // Returning to the currently loaded/playing track — do not interrupt clock or audio
      setPlayingSong(song);
      return;
    }

    if (isPlayingRef.current && curPlaying) {
      // Another track is actively playing — stay working in the background!
      setTapSync({ active: false, nextIndex: 0, stamps: [] });
      return;
    }

    // Nothing is currently playing -> cue this viewed track onto the bottom dock (paused at 0)
    pendingAutoPlayRef.current = null;
    setCurrentSec(0);
    setDurationSec(song.durationSec || 0);
    bpmClockRef.current.sec = 0;
    ytClockRef.current = { lastPollPerf: 0, lastYtTime: 0 };
    setTapSync({ active: false, nextIndex: 0, stamps: [] });
    setLoopA(null);
    setLoopB(null);
    playRecordedRef.current = null;
    setPlayingSong(song);
    if (playbackQueueRef.current.ids.includes(song.id)) {
      commitQueue((prev) => syncQueueToSong(prev, song.id, [], { shuffle: shuffleRef.current }));
    }
  }, [commitQueue, resolvePreferredTrack]);

  // Explicitly stop the current track (if different) and start playing another song.
  const playSongById = useCallback(
    async (id, { startSec = 0, resetTrack = true, queueContextIds = null } = {}) => {
      if (!id) return;
      const safeStart = Math.max(0, Number(startSec) || 0);
      if (Array.isArray(queueContextIds) && queueContextIds.length > 0) {
        commitQueue((prev) =>
          replaceQueue(prev, queueContextIds, {
            startId: id,
            shuffle: shuffleRef.current,
          })
        );
      } else {
        commitQueue((prev) =>
          syncQueueToSong(prev, id, stableLibraryIds(), {
            shuffle: shuffleRef.current,
          })
        );
      }
      const curPlaying = playingSongRef.current;

      if (curPlaying?.id === id) {
        if (activeSong?.id !== id) {
          setActiveSong(curPlaying);
        }
        const isYt = false;
        const hasAudio = Boolean(curPlaying.audioUrl);
        if (!hasAudio && curPlaying.source === 'youtube' && curPlaying.youtubeId) {
          downloadYtAudioRef.current?.(curPlaying, { autoPlay: true, startSec: safeStart });
          return;
        }
        if (safeStart > 0) {
          setCurrentSec(safeStart);
          if (hasAudio && audioRef.current) audioRef.current.currentTime = safeStart;
          else if (isYt && ytRef.current) {
            ytClockRef.current = { lastPollPerf: performance.now(), lastYtTime: safeStart };
            ytRef.current.seekTo(safeStart);
          } else {
            bpmClockRef.current.sec = safeStart;
          }
        }
        if (hasAudio && audioRef.current) {
          attachAudioEngineIfNeeded(audioRef.current);
          audioRef.current.play().catch((err) => showToast(err.message, 'error'));
        } else if (isYt && ytRef.current) {
          ytRef.current.play();
        } else {
          bpmClockRef.current.lastPerf = performance.now();
          setIsPlaying(true);
        }
        return;
      }

      // Stop previous track cleanly before switching deck to the new track
      if (audioRef.current) audioRef.current.pause();
      ytRef.current?.pause?.();
      setIsPlaying(false);
      setCurrentSec(safeStart);
      bpmClockRef.current = { lastPerf: performance.now(), sec: safeStart };
      ytClockRef.current = { lastPollPerf: 0, lastYtTime: safeStart };
      setTapSync({ active: false, nextIndex: 0, stamps: [] });
      setLoopA(null);
      setLoopB(null);
      playRecordedRef.current = null;

      const { song } = await api.getSong(id);
      pendingAutoPlayRef.current = { songId: song.id, startSec: safeStart };
      setActiveSong(song);
      setPlayingSong(song);
      setDurationSec(song.durationSec || 0);
      if (resetTrack) {
        setPrimaryTrack(resolvePreferredTrack(song));
        setSecondaryTrack('none');
      }
      try {
        localStorage.setItem('lyricstage_last_song', id);
      } catch {
        // ignore
      }
    },
    [activeSong?.id, commitQueue, stableLibraryIds, showToast]
  );

  // Initial load
  useEffect(() => {
    (async () => {
      try {
        const [st, md, lib, pls] = await Promise.all([
          api.getSettings(),
          api.getMoods(),
          api.listSongs(),
          api.listPlaylists().catch(() => ({ playlists: [] })),
        ]);
        setSettings(st);
        setMoodPresets(md.moods || []);
        setSongs(lib.songs || []);
        setPlaylists(pls.playlists || []);
        setViewMode(st.defaultViewMode || 'stage');
        // Silent background self-update check
        api.checkUpdate(false).then((info) => {
          if (info?.ok) setUpdateInfo(info);
        }).catch(() => {});

        // Account sign-in is optional. Probe status in background (no forced gate).
        api.getAuthStatus(true).then((ast) => {
          if (ast?.ok) setAuthStatus(ast);
        }).catch(() => {});

        const savedId = (() => {
          try {
            return localStorage.getItem('lyricstage_last_song');
          } catch {
            return null;
          }
        })();
        const allSongs = lib.songs || [];
        const validSet = new Set(allSongs.map((s) => s.id));
        const restoredQueue = (() => {
          try {
            return deserializeQueue(localStorage.getItem('lyricstage_playback_queue_v1'), validSet);
          } catch {
            return createEmptyQueue();
          }
        })();
        const orderedSeed = stableLibraryIds(allSongs);
        const initial =
          (savedId && allSongs.find((s) => s.id === savedId)) ||
          (restoredQueue.ids.length > 0 &&
            restoredQueue.index >= 0 &&
            allSongs.find((s) => s.id === restoredQueue.ids[restoredQueue.index])) ||
          (orderedSeed[0] && allSongs.find((s) => s.id === orderedSeed[0])) ||
          allSongs[0] ||
          null;
        if (restoredQueue.ids.length > 0) {
          commitQueue(
            initial
              ? syncQueueToSong(restoredQueue, initial.id, orderedSeed, { shuffle: shuffleRef.current })
              : restoredQueue
          );
        } else if (orderedSeed.length > 0) {
          commitQueue(
            replaceQueue(createEmptyQueue(), orderedSeed, {
              startId: initial?.id || null,
              shuffle: shuffleRef.current,
            })
          );
        }
        queueHydratedRef.current = true;
        if (initial) {
          const { song } = await api.getSong(initial.id);
          let restoredSec = 0;
          try {
            const rawPos = localStorage.getItem('lyricstage_last_pos');
            if (rawPos) {
              const parsed = JSON.parse(rawPos);
              if (parsed?.songId === song.id && Number.isFinite(parsed.sec) && parsed.sec > 1) {
                restoredSec = Math.min(parsed.sec, song.durationSec || parsed.sec);
              }
            }
          } catch {
            // ignore
          }
          setActiveSong(song);
          setPlayingSong(song);
          setDurationSec(song.durationSec || 0);
          setPrimaryTrack(resolvePreferredTrack(song, st));
          if (restoredSec > 0) {
            pendingRestoreSecRef.current = { songId: song.id, sec: restoredSec };
            setCurrentSec(restoredSec);
            bpmClockRef.current.sec = restoredSec;
          }
        }
      } catch (err) {
        showToast(err.message || 'Could not connect to local server.', 'error', 6000);
      } finally {
        setLoadingInit(false);
      }
    })();
  }, [showToast]);

  // Collapse sidebar automatically on narrow screens
  useEffect(() => {
    if (window.innerWidth < 1100) setSidebarOpen(false);
  }, []);

  // Track fullscreen changes
  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  // Live SSE stream: receives real-time extension imports (Suno download + AI sync) & Phone/Cloud sync updates!
  useEffect(() => {
    if (typeof EventSource === 'undefined') return undefined;
    const es = new EventSource('/api/remote/stream');

    es.addEventListener('import_progress', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        if (data.stage === 'error') {
          showToast(data.message || 'Import failed.', 'error', 5200);
          setBusyAction((b) => (b === 'sync' ? null : b));
          return;
        }
        if (data.stage === 'extracting' || data.stage === 'downloading' || data.stage === 'syncing') {
          setBusyAction(data.stage === 'syncing' ? 'sync' : null);
          if (data.message) showToast(data.message, 'info', 0);
        } else if (data.stage === 'ready') {
          setBusyAction((b) => (b === 'sync' ? null : b));
          if (data.message) showToast(data.message, 'good', 4400);
        }
        if (data.song) {
          applyUpdatedSong(data.song);
          refreshLibrary().catch(() => {});
          if (data.focus) {
            setActiveSong(data.song);
            if (data.preferStageMode) setViewMode('stage');
            setPrimaryTrack(resolvePreferredTrack(data.song));
            setSecondaryTrack('none');
            // Respect continuous playback: only cue into dock if nothing is currently playing!
            if (!isPlayingRef.current) {
              pendingAutoPlayRef.current = null;
              setPlayingSong(data.song);
              setDurationSec(data.song.durationSec || 0);
              setCurrentSec(0);
              bpmClockRef.current.sec = 0;
              ytClockRef.current = { lastPollPerf: 0, lastYtTime: 0 };
            }
          }
        }
      } catch {
        // ignore malformed SSE event
      }
    });

    es.addEventListener('auth-status', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        setAuthSyncEvent(data);
        if (data.phase === 'ready') {
          Promise.all([
            api.getSettings().catch(() => null),
            api.listSongs().catch(() => null),
            api.listPlaylists().catch(() => null),
            api.getAuthStatus(false).catch(() => null),
          ]).then(([st, lib, pls, ast]) => {
            if (st) setSettings(st);
            if (lib?.songs) {
              setSongs(lib.songs);
              if (lib.songs.length > 0) {
                setActiveSong((prev) => {
                  if (prev) return prev;
                  api.getSong(lib.songs[0].id).then(({ song }) => {
                    if (song) {
                      setActiveSong(song);
                      setPlayingSong((cur) => cur || song);
                      setDurationSec((d) => d || song.durationSec || 0);
                    }
                  }).catch(() => {});
                  return prev;
                });
              }
            }
            if (pls?.playlists) setPlaylists(pls.playlists);
            if (ast?.ok) setAuthStatus(ast);
          });
          showToast(data.message || 'Account synced!', 'good', 4200);
        } else if (data.phase === 'error' && data.error) {
          showToast(data.error, 'error', 5200);
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener('library_changed', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        refreshLibrary().catch(() => {});
        api.listPlaylists().then((r) => setPlaylists(r.playlists || [])).catch(() => {});
        if (data.songId) {
          api.getSong(data.songId).then(({ song }) => applyUpdatedSong(song)).catch(() => {});
        }
        if (data.reason === 'lan_sync' && (data.added || data.updated || data.deleted)) {
          showToast(
            `Phone synced: +${data.added || 0} new, ~${data.updated || 0} updated${data.deleted ? `, -${data.deleted} removed` : ''}`,
            'good',
            3200
          );
        } else if (data.reason === 'cloud' && (data.added || data.updated || data.deleted)) {
          showToast(
            `Cloud synced: +${data.added || 0} new, ~${data.updated || 0} updated`,
            'info',
            2800
          );
        } else if (data.reason === 'device_paired') {
          showToast(`Paired phone: ${data.deviceName || 'Android'}!`, 'good', 3600);
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener('stems_progress', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        if (!data.songId) return;
        setStemJobs((prev) => ({ ...prev, [data.songId]: data }));
        if (data.status === 'error' && data.message) {
          showToast(data.message, 'error', 5200);
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener('stems_ready', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        if (data.song) {
          applyUpdatedSong(data.song);
          refreshLibrary().catch(() => {});
        }
        if (data.songId) {
          setStemJobs((prev) => {
            const next = { ...prev };
            delete next[data.songId];
            return next;
          });
        }
        showToast('AI vocal & instrumental stems ready!', 'good', 4200);
      } catch {
        // ignore
      }
    });

    es.addEventListener('video_export_progress', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        setVideoExportProgress(data);
      } catch {
        // ignore
      }
    });

    es.addEventListener('lyrics_rescan_progress', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        setRescanProgress(data);
      } catch {
        // ignore
      }
    });

    es.addEventListener('update_progress', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        setUpdateInfo((prev) => ({
          ...(prev || {}),
          ok: true,
          hasUpdate: data.status === 'ready' || data.status === 'downloading' || data.status === 'waiting_network' ? true : prev?.hasUpdate,
          latestTag: data.tag || prev?.latestTag || '',
          downloadState: data,
        }));
      } catch {
        // ignore
      }
    });

    es.addEventListener('command', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        const c = data.command;
        if (c === 'togglePlay') remoteCmdRef.current.togglePlay?.();
        else if (c === 'play') remoteCmdRef.current.play?.();
        else if (c === 'pause') remoteCmdRef.current.pause?.();
        else if (c === 'next') remoteCmdRef.current.next?.(true);
        else if (c === 'prev') remoteCmdRef.current.prev?.();
        else if (c === 'seek' && Number.isFinite(Number(data.sec))) {
          remoteCmdRef.current.seek?.(Number(data.sec));
        } else if (c === 'setVolume' && Number.isFinite(Number(data.volume))) {
          remoteCmdRef.current.setVolume?.(Number(data.volume));
        } else if (c === 'toggleMute') remoteCmdRef.current.toggleMute?.();
        else if (c === 'setVocalRemoval' && Number.isFinite(Number(data.value))) {
          remoteCmdRef.current.setVocalRemoval?.(Number(data.value));
        } else if (c === 'setStemMode' && typeof data.mode === 'string') {
          remoteCmdRef.current.setStemMode?.(data.mode);
        } else if (c === 'setTrack') {
          remoteCmdRef.current.setTrack?.(data.primary, data.secondary);
        } else if (c === 'adjustOffset' && Number.isFinite(Number(data.delta))) {
          remoteCmdRef.current.adjustOffset?.(Number(data.delta));
        } else if (c === 'playSong' && typeof data.songId === 'string') {
          remoteCmdRef.current.playSong?.(data.songId, Number(data.startSec) || 0);
        } else if (c === 'handoffLoad') {
          remoteCmdRef.current.handoffLoad?.(data);
        }
      } catch {
        // ignore
      }
    });

    return () => es.close();
  }, [applyUpdatedSong, refreshLibrary, showToast]);

  // Sample cover-art colors when song cover changes
  const lowEndMode = Boolean(settings?.lowEndMode);
  const lowEndModeRef = useRef(lowEndMode);
  lowEndModeRef.current = lowEndMode;

  const attachAudioEngineIfNeeded = useCallback(
    (el) => {
      if (!el) return;
      const needsDsp =
        !lowEndModeRef.current ||
        reactiveRef.current.hasActiveDsp() ||
        crossfadeSec > 0;
      if (!needsDsp) return;
      reactiveRef.current.attach(el);
      reactiveRef.current.resume();
    },
    [crossfadeSec]
  );

  // Apply Low-End PC Mode body class & Electron background-throttling IPC (zero effect when OFF)
  useEffect(() => {
    document.body.classList.toggle('low-end-mode', lowEndMode);
    window.lyricStageDesktop?.setLowEndMode?.(lowEndMode);
    return () => {
      document.body.classList.remove('low-end-mode');
    };
  }, [lowEndMode]);

  // Keep React state in sync if the user toggles Low-End Mode from the Electron System Tray
  useEffect(() => {
    const onTrayToggle = (ev) => {
      const next = Boolean(ev?.detail);
      setSettings((prev) => (prev ? { ...prev, lowEndMode: next } : prev));
    };
    window.addEventListener('lyricstage:low-end-mode', onTrayToggle);
    return () => window.removeEventListener('lyricstage:low-end-mode', onTrayToggle);
  }, []);

  const toggleLowEndMode = useCallback(async () => {
    const next = !lowEndModeRef.current;
    setSettings((prev) => (prev ? { ...prev, lowEndMode: next } : prev));
    try {
      const updated = await api.saveSettings({ lowEndMode: next });
      setSettings(updated);
      showToast(
        next
          ? 'Low-End PC Mode ON — compact UI, zero canvas/blur/background overhead!'
          : 'Low-End PC Mode OFF — full studio visuals restored.',
        'good',
        3200
      );
    } catch (err) {
      showToast(err?.message || 'Could not save Low-End Mode setting.', 'error');
    }
  }, [showToast]);

  // Extract album cover colors for mood palette blending (skipped in Low-End PC Mode)
  useEffect(() => {
    let active = true;
    if (lowEndMode || !activeSong?.coverUrl) {
      setCoverColors(null);
      return;
    }
    extractCoverColors(activeSong.coverUrl).then((colors) => {
      if (active) setCoverColors(colors);
    });
    return () => {
      active = false;
    };
  }, [activeSong?.coverUrl, lowEndMode]);

  const effectiveMood = useMemo(() => {
    const base = activeSong?.mood || FALLBACK_MOOD;
    return buildEffectiveMood(base, coverColors, settings?.useCoverPalette !== false);
  }, [activeSong?.mood, coverColors, settings?.useCoverPalette]);

  // Apply dynamic CSS variables onto :root so the ENTIRE PC player adopts the song's soul!
  useEffect(() => {
    const m = effectiveMood || FALLBACK_MOOD;
    const r = document.documentElement.style;
    r.setProperty('--bg-deep', m.palette.bgDeep);
    r.setProperty('--bg-mid', m.palette.bgMid);
    r.setProperty('--orb-1', m.palette.bgOrb1);
    r.setProperty('--orb-2', m.palette.bgOrb2);
    r.setProperty('--orb-3', m.palette.bgOrb3);
    r.setProperty('--surface', m.palette.surface);
    r.setProperty('--surface-border', m.palette.surfaceBorder);
    r.setProperty('--accent', m.palette.accent);
    r.setProperty('--accent-soft', m.palette.accentSoft);
    r.setProperty('--lit', m.palette.lit);
    r.setProperty('--lit-edge', m.palette.litEdge || '#ffffff');
    r.setProperty('--unlit', m.palette.unlit);
    r.setProperty('--glow', m.palette.glow);
    r.setProperty('--text-primary', m.palette.textPrimary);
    r.setProperty('--text-muted', m.palette.textMuted);
    r.setProperty('--font-display', m.fonts.display);
    r.setProperty('--font-display-style', m.fonts.displayStyle || 'normal');
    r.setProperty('--font-lyrics', m.fonts.lyrics);
    r.setProperty('--font-ui', m.fonts.ui);
    r.setProperty('--lyric-weight', String(m.fonts.lyricWeight || 700));
    r.setProperty('--lyric-tracking', m.fonts.lyricTracking || '-0.015em');
  }, [effectiveMood]);

  // Separate viewed song (activeSong) from active playback deck (deckSong = playingSong || activeSong)
  const deckSong = playingSong || activeSong;
  const isViewingPlaying = Boolean(activeSong && deckSong && activeSong.id === deckSong.id);
  const isViewingOther = Boolean(activeSong && playingSong && activeSong.id !== playingSong.id);

  // Check local Demucs AI stem availability when Audio Studio opens
  const refreshStemsStatus = useCallback(() => {
    api
      .getStemsStatus()
      .then((res) => setStemsStatus(res))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (studioOpen) refreshStemsStatus();
  }, [studioOpen, refreshStemsStatus]);

  // Reset stemMode if the newly active deck track does not have separated stems
  useEffect(() => {
    if (!deckSong?.stems?.instrumentalUrl && stemMode !== 'original') {
      setStemMode('original');
    }
  }, [deckSong?.id, deckSong?.stems?.instrumentalUrl, stemMode]);

  const activeDeckAudioUrl = useMemo(() => {
    if (!deckSong) return '';
    if (stemMode === 'instrumental' && deckSong.stems?.instrumentalUrl) {
      return deckSong.stems.instrumentalUrl;
    }
    if (stemMode === 'vocals' && deckSong.stems?.vocalsUrl) {
      return deckSong.stems.vocalsUrl;
    }
    return deckSong.audioUrl || '';
  }, [deckSong, stemMode]);

  const hasGuideVocalsActive = Boolean(
    stemMode === 'instrumental' && stemGuideLevel > 0.01 && deckSong?.stems?.vocalsUrl
  );

  const handleStemModeChange = useCallback(
    (nextMode) => {
      if (nextMode === stemMode) return;
      const el = audioRef.current;
      if (el && deckSong?.id) {
        pendingStemSwitchRef.current = {
          songId: deckSong.id,
          sec: el.currentTime || 0,
          wasPlaying: !el.paused,
        };
      }
      setStemMode(nextMode);
    },
    [stemMode, deckSong?.id]
  );

  const handleSeparateStems = useCallback(
    async (songId) => {
      try {
        const res = await api.separateSongStems(songId);
        if (res.cached && res.song) {
          applyUpdatedSong(res.song);
          showToast('Cached AI stems loaded!', 'good', 2400);
        } else if (res.job) {
          setStemJobs((prev) => ({ ...prev, [songId]: res.job }));
          showToast('AI stem separation started (Demucs)…', 'info', 3400);
        }
      } catch (err) {
        showToast(err?.message || 'Could not start AI stem separation.', 'error', 5200);
      }
    },
    [applyUpdatedSong, showToast]
  );

  const handleDeleteStems = useCallback(
    async (songId) => {
      try {
        if (deckSong?.id === songId && stemMode !== 'original') {
          handleStemModeChange('original');
        }
        const res = await api.deleteSongStems(songId);
        if (res?.song) {
          applyUpdatedSong(res.song);
          refreshLibrary().catch(() => {});
        }
        showToast('Cached AI stems deleted.', 'info', 2200);
      } catch (err) {
        showToast(err?.message || 'Could not delete stems.', 'error');
      }
    },
    [deckSong?.id, stemMode, handleStemModeChange, applyUpdatedSong, refreshLibrary, showToast]
  );

  // Sync volume/mute/speed/pitch + Web Audio Studio DSP params on the single playback deck
  useEffect(() => {
    const pitchRatio = Math.pow(2, pitchSemitones / 12);
    const rate = Math.max(0.5, Math.min(2.0, playbackRate * pitchRatio));
    if (audioRef.current) {
      audioRef.current.volume = muted ? 0 : volume;
      audioRef.current.preservesPitch = pitchSemitones === 0;
      audioRef.current.playbackRate = rate;
    }
    if (guideVocalsRef.current) {
      guideVocalsRef.current.volume = muted ? 0 : Math.min(1, volume * stemGuideLevel);
      guideVocalsRef.current.preservesPitch = pitchSemitones === 0;
      guideVocalsRef.current.playbackRate = rate;
      if (hasGuideVocalsActive && isPlaying && audioRef.current) {
        const target = audioRef.current.currentTime || 0;
        if (Math.abs((guideVocalsRef.current.currentTime || 0) - target) > 0.08) {
          try {
            guideVocalsRef.current.currentTime = target;
          } catch {
            // ignore
          }
        }
        if (guideVocalsRef.current.paused) {
          guideVocalsRef.current.play().catch(() => {});
        }
      } else if (!guideVocalsRef.current.paused) {
        guideVocalsRef.current.pause();
      }
    }
    ytRef.current?.setVolume?.(volume);
    ytRef.current?.setMuted?.(muted);
    ytRef.current?.setPlaybackRate?.(playbackRate);
  }, [volume, muted, playbackRate, pitchSemitones, deckSong?.id, stemGuideLevel, hasGuideVocalsActive, isPlaying]);

  useEffect(() => {
    // Disable Mid/Side vocal remover automatically when playing isolated AI stems
    reactiveRef.current.setVocalRemoval(stemMode === 'original' ? vocalRemoval : 0);
    if (audioRef.current && reactiveRef.current.hasActiveDsp()) {
      reactiveRef.current.attach(audioRef.current);
      reactiveRef.current.resume();
    }
  }, [vocalRemoval, stemMode]);

  useEffect(() => {
    reactiveRef.current.setEqGains(eqGains);
    if (audioRef.current && reactiveRef.current.hasActiveDsp()) {
      reactiveRef.current.attach(audioRef.current);
      reactiveRef.current.resume();
    }
  }, [eqGains]);

  useEffect(() => {
    reactiveRef.current.setReverbMix(reverbMix);
    if (audioRef.current && reactiveRef.current.hasActiveDsp()) {
      reactiveRef.current.attach(audioRef.current);
      reactiveRef.current.resume();
    }
  }, [reverbMix]);

  useEffect(() => {
    reactiveRef.current.setStereoWidth(stereoWidth);
    if (audioRef.current && reactiveRef.current.hasActiveDsp()) {
      reactiveRef.current.attach(audioRef.current);
      reactiveRef.current.resume();
    }
  }, [stereoWidth]);

  useEffect(() => {
    reactiveRef.current.setLoudnessNorm(loudnessNorm);
    if (audioRef.current && reactiveRef.current.hasActiveDsp()) {
      reactiveRef.current.attach(audioRef.current);
      reactiveRef.current.resume();
    }
  }, [loudnessNorm]);

  // Playback source flags (YouTube uses downloaded audio-only + cover photo through <audio> & DSP!)
  const isPlayingYouTube = false;
  const hasPlayingHtmlAudio = Boolean(deckSong?.audioUrl);
  const isPlayingBpmOnly = Boolean(deckSong) && !hasPlayingHtmlAudio;

  // Viewed stage source flags (for KaraokeStage & drag-drop)
  const isViewedYouTube = false;
  const hasViewedHtmlAudio = Boolean(activeSong?.audioUrl);

  const resolveAudioHref = useCallback((url) => {
    if (!url) return '';
    try {
      return new URL(url, window.location.href).href;
    } catch {
      return String(url);
    }
  }, []);

  const fulfillPendingAutoPlay = useCallback(
    (el, { requireCurrentSrcMatch = true } = {}) => {
      const req = pendingAutoPlayRef.current;
      if (!req || !deckSong || req.songId !== deckSong.id || !el) return false;
      const expectedHref = resolveAudioHref(activeDeckAudioUrl);
      if (requireCurrentSrcMatch && expectedHref && el.currentSrc !== expectedHref) {
        return false;
      }
      pendingAutoPlayRef.current = null;
      if (req.startSec > 0) {
        try {
          el.currentTime = req.startSec;
        } catch {
          // ignore
        }
      }
      attachAudioEngineIfNeeded(el);
      el.play().catch((err) => {
        if (err?.name === 'AbortError') {
          // Load race during rapid src swap: keep request armed for the real onCanPlay!
          pendingAutoPlayRef.current = req;
          return;
        }
        showToast(err.message, 'error');
      });
      return true;
    },
    [deckSong, activeDeckAudioUrl, resolveAudioHref, showToast]
  );

  // Fulfill explicit playSongById() auto-start once deckSong has committed to DOM
  useEffect(() => {
    const req = pendingAutoPlayRef.current;
    if (!req || !deckSong || req.songId !== deckSong.id) return;

    if (hasPlayingHtmlAudio && audioRef.current) {
      const el = audioRef.current;
      const expectedHref = resolveAudioHref(activeDeckAudioUrl);
      // CRITICAL: Right after React updates `<audio src={newUrl} />`, Chromium's
      // resource selection runs asynchronously, so `el.readyState` is STILL `4`
      // from the PREVIOUS ended song! Only start synchronously when `el.currentSrc`
      // actually matches the new track URL and isn't ended; otherwise let
      // `<audio onLoadedData / onCanPlay>` start playback once the new song loads.
      if (expectedHref && el.currentSrc === expectedHref && !el.ended && el.readyState >= 2) {
        fulfillPendingAutoPlay(el, { requireCurrentSrcMatch: true });
      }
    } else if (deckSong.source === 'youtube' && deckSong.youtubeId) {
      pendingAutoPlayRef.current = null;
      downloadYtAudioRef.current?.(deckSong, { autoPlay: true, startSec: req.startSec || 0 });
    } else if (isPlayingBpmOnly) {
      pendingAutoPlayRef.current = null;
      bpmClockRef.current = { lastPerf: performance.now(), sec: req.startSec || 0 };
      setCurrentSec(req.startSec || 0);
      setIsPlaying(true);
      showToast(
        deckSong.source === 'suno'
          ? 'No MP3 attached yet for this Suno track (Suno CDN blocks direct download) — attach your MP3 file to hear sound.'
          : 'Lyric timer only (no audio file attached) — attach or drop an MP3/WAV to hear sound.',
        'info',
        4600
      );
    }
  }, [deckSong, deckSong?.id, activeDeckAudioUrl, hasPlayingHtmlAudio, isPlayingBpmOnly, resolveAudioHref, fulfillPendingAutoPlay, showToast]);

  // Automatically compute real-audio vocal cadence curves in background (~100ms, 100% offline)
  // so line-only tracks adapt speed to real vocal phrasing, fast bursts & trailing silence!
  // Skipped in Low-End PC Mode to avoid full-MP3 Float32 PCM decoding RAM/CPU spikes.
  useEffect(() => {
    const s = activeSong;
    if (lowEndMode || !s?.id || !s.audioUrl || !Array.isArray(s.cues) || s.cues.length === 0) {
      setAudioCadenceMap(null);
      return undefined;
    }
    let cancelled = false;
    analyzeAudioUrlCadence(s.audioUrl, `${s.id}:${s.audioFile || ''}`)
      .then((env) => {
        if (cancelled || !env) return;
        setAudioCadenceMap(buildSongCadenceMap(env, s.cues, s.bpm));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [lowEndMode, activeSong?.id, activeSong?.audioUrl, activeSong?.audioFile, activeSong?.cues, activeSong?.bpm]);

  // Compute lyric clock in ms for the playing deck (incorporating its live sync offset!)
  const deckNowMs = Math.max(0, currentSec * 1000 - (deckSong?.syncOffsetMs || 0));

  const { activeIdx: deckActiveIdx, nextIdx: deckNextIdx } = useMemo(
    () => findActiveCueIndex(deckSong?.cues || [], deckNowMs),
    [deckSong?.cues, deckNowMs]
  );

  const deckActiveCue = deckActiveIdx >= 0 ? deckSong?.cues?.[deckActiveIdx] : null;
  const currentIntensity = deckActiveCue?.intensity || 'normal';

  // Master clock loop:
  // - Normal mode: full 60fps loop with smooth interpolation & live FFT metrics for Canvas/Visualizer
  // - Low-End PC Mode: ZERO ticks when paused or hidden/in tray; lightweight ~12fps interval when playing & visible
  useEffect(() => {
    if (lowEndMode) {
      if (!isPlaying) return undefined;
      let timerId = 0;

      const stepLite = () => {
        if (document.hidden) return;
        const perfNow = performance.now();
        if (hasPlayingHtmlAudio && audioRef.current) {
          let tSec = audioRef.current.currentTime || 0;
          if (loopA !== null && loopB !== null && loopB > loopA + 0.3 && tSec >= loopB) {
            audioRef.current.currentTime = loopA;
            if (guideVocalsRef.current && hasGuideVocalsActive) {
              try {
                guideVocalsRef.current.currentTime = loopA;
              } catch {}
            }
            tSec = loopA;
          }
          setCurrentSec(tSec);
        } else if (isPlayingBpmOnly) {
          const dt = bpmClockRef.current.lastPerf
            ? Math.min(0.25, (perfNow - bpmClockRef.current.lastPerf) / 1000)
            : 0;
          bpmClockRef.current.lastPerf = perfNow;
          const maxDur = Math.max(10, durationSec || deckSong?.durationSec || 120);
          let nextT = bpmClockRef.current.sec + dt * playbackRate;
          if (loopA !== null && loopB !== null && loopB > loopA + 0.3 && nextT >= loopB) {
            nextT = loopA;
          }
          if (nextT >= maxDur) {
            bpmClockRef.current.sec = maxDur;
            setCurrentSec(maxDur);
            setIsPlaying(false);
          } else {
            bpmClockRef.current.sec = nextT;
            setCurrentSec(nextT);
          }
        }
      };

      const startOrPauseTimer = () => {
        if (timerId) {
          clearInterval(timerId);
          timerId = 0;
        }
        if (!document.hidden) {
          bpmClockRef.current.lastPerf = performance.now();
          stepLite();
          timerId = window.setInterval(stepLite, 85);
        }
      };

      startOrPauseTimer();
      document.addEventListener('visibilitychange', startOrPauseTimer);
      return () => {
        if (timerId) clearInterval(timerId);
        document.removeEventListener('visibilitychange', startOrPauseTimer);
      };
    }

    let rafId = 0;
    const tick = (perfNow) => {
      let tSec = currentSec;

      if (hasPlayingHtmlAudio && audioRef.current) {
        const rawSec = audioRef.current.currentTime || 0;
        const effRate = Math.max(0.5, Math.min(2.0, playbackRate * Math.pow(2, pitchSemitones / 12)));
        const clk = audioClockRef.current;
        const curId = deckSong?.id || '';
        if (!isPlaying || clk.songId !== curId || Math.abs(rawSec - clk.lastAudioSec) > 0.004) {
          clk.lastAudioSec = rawSec;
          clk.anchorPerf = perfNow;
          clk.songId = curId;
          tSec = rawSec;
        } else {
          // Smooth sub-frame 60fps clock interpolation between OS/Bluetooth audio.currentTime steps
          const dt = Math.min(0.085, Math.max(0, (perfNow - clk.anchorPerf) / 1000));
          tSec = rawSec + dt * effRate;
        }
        if (isPlaying && loopA !== null && loopB !== null && loopB > loopA + 0.3 && tSec >= loopB) {
          audioRef.current.currentTime = loopA;
          clk.lastAudioSec = loopA;
          clk.anchorPerf = perfNow;
          if (guideVocalsRef.current && hasGuideVocalsActive) {
            try {
              guideVocalsRef.current.currentTime = loopA;
            } catch {
              // ignore
            }
          }
          tSec = loopA;
        }
        // Smooth track-end fade-out & fade-in (plus Smart Outro Silence Trim!)
        const dur = audioRef.current.duration || durationSec || 0;
        const smartOutroSec =
          isPlaying &&
          smartSilenceTrimRef.current &&
          loopB === null &&
          repeatModeRef.current !== 'one'
            ? computeSmartOutroStartSec(deckSong, dur)
            : null;
        if (smartOutroSec !== null && tSec >= smartOutroSec) {
          const fadeSpan = Math.max(2.0, crossfadeSec || 2.4);
          const remSmart = Math.max(0, smartOutroSec + fadeSpan - tSec);
          if (remSmart > 0.08) {
            reactiveRef.current.setFadeGain(Math.max(0.05, remSmart / fadeSpan));
          } else if (smartTrimTriggeredRef.current !== deckSong?.id) {
            smartTrimTriggeredRef.current = deckSong?.id || '';
            const hasUpcoming = Boolean(
              getNextQueueId(playbackQueueRef.current, { repeatAll: repeatModeRef.current === 'all' }) ||
                autoDjRef.current
            );
            if (hasUpcoming) {
              trackEndedRef.current?.();
            }
          }
        } else if (isPlaying && crossfadeSec > 0 && loopB === null) {
          if (dur > crossfadeSec * 2 + 2) {
            const rem = dur - tSec;
            if (rem <= crossfadeSec && rem >= 0) {
              reactiveRef.current.setFadeGain(Math.max(0.04, rem / crossfadeSec));
            } else if (tSec < Math.min(1.6, crossfadeSec * 0.5)) {
              reactiveRef.current.setFadeGain(Math.min(1, Math.max(0.08, tSec / Math.min(1.6, crossfadeSec * 0.5))));
            } else if (reactiveRef.current.fadeLevel < 0.99) {
              reactiveRef.current.setFadeGain(1, 0.12);
            }
          }
        } else if (reactiveRef.current.fadeLevel < 0.99) {
          reactiveRef.current.setFadeGain(1, 0.12);
        }
        if (isPlaying) setCurrentSec(tSec);
      } else if (isPlayingYouTube && isPlaying && ytRef.current) {
        const ytT = ytRef.current.getCurrentTime();
        if (Math.abs(ytT - ytClockRef.current.lastYtTime) > 0.015) {
          ytClockRef.current.lastYtTime = ytT;
          ytClockRef.current.lastPollPerf = perfNow;
          tSec = ytT;
        } else if (ytClockRef.current.lastPollPerf > 0) {
          const dt = Math.min(0.35, (perfNow - ytClockRef.current.lastPollPerf) / 1000);
          tSec = ytClockRef.current.lastYtTime + dt * playbackRate;
        } else {
          tSec = ytT;
        }
        if (loopA !== null && loopB !== null && loopB > loopA + 0.3 && tSec >= loopB) {
          ytRef.current.seekTo(loopA);
          ytClockRef.current = { lastPollPerf: perfNow, lastYtTime: loopA };
          tSec = loopA;
        }
        setCurrentSec(tSec);
      } else if (isPlayingBpmOnly && isPlaying) {
        const dt = bpmClockRef.current.lastPerf
          ? Math.min(0.1, (perfNow - bpmClockRef.current.lastPerf) / 1000)
          : 0;
        bpmClockRef.current.lastPerf = perfNow;
        const maxDur = Math.max(10, durationSec || deckSong?.durationSec || 120);
        let nextT = bpmClockRef.current.sec + dt * playbackRate;
        if (loopA !== null && loopB !== null && loopB > loopA + 0.3 && nextT >= loopB) {
          nextT = loopA;
        }
        if (nextT >= maxDur) {
          bpmClockRef.current.sec = maxDur;
          setCurrentSec(maxDur);
          setIsPlaying(false);
          trackEndedRef.current?.();
        } else {
          bpmClockRef.current.sec = nextT;
          tSec = nextT;
          setCurrentSec(nextT);
        }
      } else {
        bpmClockRef.current.lastPerf = perfNow;
      }

      const boost =
        currentIntensity === 'peak'
          ? 1.25
          : currentIntensity === 'build'
            ? 1.1
            : currentIntensity === 'soft'
              ? 0.8
              : currentIntensity === 'whisper'
                ? 0.65
                : 1.0;

      metricsRef.current = reactiveRef.current.sample({
        isPlaying,
        hasLiveAudio: hasPlayingHtmlAudio,
        bpm: deckSong?.bpm || 96,
        timeSec: tSec,
        sectionBoost: boost,
      });

      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [lowEndMode, hasPlayingHtmlAudio, isPlayingYouTube, isPlayingBpmOnly, isPlaying, playbackRate, pitchSemitones, durationSec, deckSong?.id, deckSong?.bpm, deckSong?.durationSec, currentIntensity, loopA, loopB, crossfadeSec, hasGuideVocalsActive]);

  // Keep single persistent YouTube player aligned pixel-perfectly to .cinema-video-box
  // (or parked off-screen when browsing another track so audio keeps playing without iframe reload!)
  useEffect(() => {
    if (!isPlayingYouTube) return;

    const syncRect = () => {
      const layer = ytLayerRef.current;
      if (!layer) return;
      const slot = isViewingPlaying ? videoSlotRef.current : null;
      if (!slot) {
        layer.classList.add('is-bg');
        return;
      }
      const r = slot.getBoundingClientRect();
      if (r.width < 20 || r.height < 20) {
        layer.classList.add('is-bg');
        return;
      }
      layer.classList.remove('is-bg');
      layer.style.left = `${Math.round(r.left) + 1}px`;
      layer.style.top = `${Math.round(r.top) + 1}px`;
      layer.style.width = `${Math.max(0, Math.round(r.width) - 2)}px`;
      layer.style.height = `${Math.max(0, Math.round(r.height) - 2)}px`;
    };

    syncRect();

    let ro = null;
    if (isViewingPlaying && videoSlotRef.current && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncRect);
      ro.observe(videoSlotRef.current);
    }
    window.addEventListener('resize', syncRect);
    document.addEventListener('scroll', syncRect, true);

    // Track smoothly across CSS transitions (e.g. sidebar slide, mode toggle)
    let rafId = 0;
    const until = performance.now() + 420;
    const glide = (now) => {
      syncRect();
      if (now < until) rafId = requestAnimationFrame(glide);
    };
    rafId = requestAnimationFrame(glide);

    return () => {
      cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener('resize', syncRect);
      document.removeEventListener('scroll', syncRect, true);
    };
  }, [isPlayingYouTube, isViewingPlaying, activeSong?.id, viewMode, sidebarOpen, focusMode, isFullscreen, studioOpen, queueOpen]);

  // Update floating Document Picture-in-Picture mini-lyrics window if open (follows playing deck!)
  useEffect(() => {
    const win = pipWindowRef.current;
    if (!win || win.closed) return;
    const pEl = win.document.getElementById('pip-primary');
    const sEl = win.document.getElementById('pip-secondary');
    const mEl = win.document.getElementById('pip-meta');
    const fillEl = win.document.getElementById('pip-progress-fill');
    const playBtn = win.document.getElementById('pip-play');
    if (!pEl) return;

    const pal = effectiveMood?.palette || FALLBACK_MOOD.palette;
    win.document.body.style.background = `radial-gradient(circle at 20% 20%, ${pal.bgOrb1}33, transparent 60%), ${pal.bgDeep}`;
    pEl.style.color = pal.lit;
    pEl.style.textShadow = `0 0 18px ${pal.glow}`;
    if (fillEl) {
      const safeDur = Math.max(0.1, durationSec || deckSong?.durationSec || 0);
      const pct = Math.min(100, Math.max(0, (currentSec / safeDur) * 100));
      fillEl.style.width = `${pct.toFixed(2)}%`;
      fillEl.style.background = pal.accent;
    }
    if (playBtn) {
      playBtn.textContent = isPlaying ? '⏸' : '▶';
    }

    if (mEl) {
      mEl.textContent = deckSong
        ? `${deckSong.title}${deckActiveCue?.section ? ` · ${deckActiveCue.section}` : ''}`
        : 'LyricStage';
    }
    if (deckActiveCue) {
      pEl.textContent = resolveTrackText(deckSong, deckActiveCue, primaryTrack);
      const secTxt =
        secondaryTrack && secondaryTrack !== 'none' && secondaryTrack !== primaryTrack
          ? resolveTrackText(deckSong, deckActiveCue, secondaryTrack)
          : '';
      if (sEl) {
        sEl.textContent = secTxt && secTxt !== pEl.textContent ? secTxt : '';
      }
    } else if (deckNextIdx >= 0 && deckSong?.cues?.[deckNextIdx]) {
      pEl.textContent = '♪  ·  ·  ·';
      if (sEl) sEl.textContent = `Next: ${resolveTrackText(deckSong, deckSong.cues[deckNextIdx], primaryTrack)}`;
    } else {
      pEl.textContent = '♪';
      if (sEl) sEl.textContent = '';
    }
  }, [deckSong, deckActiveCue, deckNextIdx, primaryTrack, secondaryTrack, effectiveMood, currentSec, durationSec, isPlaying]);

  const triggerSilentHint = useCallback(() => {
    showToast('Lyric timer only (no audio file attached) — attach or drop an MP3/WAV to hear sound.', 'info', 4500);
  }, [showToast]);

  // Transport controls (single control deck bound strictly to deckSong)
  const togglePlay = useCallback(() => {
    if (!deckSong) return;
    if (hasPlayingHtmlAudio && audioRef.current) {
      attachAudioEngineIfNeeded(audioRef.current);
      if (audioRef.current.paused) {
        audioRef.current.play().catch((err) => showToast(err.message, 'error'));
      } else {
        audioRef.current.pause();
      }
    } else if (isPlayingYouTube && ytRef.current) {
      if (isPlaying) ytRef.current.pause();
      else ytRef.current.play();
    } else if (!hasPlayingHtmlAudio && deckSong.source === 'youtube' && deckSong.youtubeId) {
      downloadYtAudioRef.current?.(deckSong, { autoPlay: true, startSec: currentSec });
    } else if (isPlayingBpmOnly) {
      const starting = !isPlaying;
      if (starting && currentSec >= (durationSec || deckSong.durationSec || 0) - 0.3) {
        bpmClockRef.current.sec = 0;
        setCurrentSec(0);
      }
      bpmClockRef.current.lastPerf = performance.now();
      setIsPlaying(starting);
      if (starting) triggerSilentHint();
    }
  }, [deckSong, hasPlayingHtmlAudio, isPlayingYouTube, isPlayingBpmOnly, isPlaying, currentSec, durationSec, showToast, triggerSilentHint]);

  const seekToSec = useCallback(
    (sec) => {
      const clamped = Math.max(0, Math.min(durationSec || deckSong?.durationSec || 3600, sec));
      setCurrentSec(clamped);
      if (hasPlayingHtmlAudio && audioRef.current) {
        audioRef.current.currentTime = clamped;
        if (guideVocalsRef.current && hasGuideVocalsActive) {
          try {
            guideVocalsRef.current.currentTime = clamped;
          } catch {
            // ignore
          }
        }
      } else if (isPlayingYouTube && ytRef.current) {
        ytClockRef.current = { lastPollPerf: performance.now(), lastYtTime: clamped };
        ytRef.current.seekTo(clamped);
      } else if (isPlayingBpmOnly) {
        bpmClockRef.current.sec = clamped;
        bpmClockRef.current.lastPerf = performance.now();
      }
    },
    [durationSec, deckSong?.durationSec, hasPlayingHtmlAudio, isPlayingYouTube, isPlayingBpmOnly]
  );

  const seekToCueMs = useCallback(
    (cueStartMs) => {
      const targetSec = Math.max(0, (cueStartMs + (deckSong?.syncOffsetMs || 0)) / 1000);
      seekToSec(targetSec);
      if (!isPlaying) {
        if (hasPlayingHtmlAudio && audioRef.current) {
          attachAudioEngineIfNeeded(audioRef.current);
          audioRef.current.play().catch(() => {});
        } else if (isPlayingYouTube && ytRef.current) {
          ytRef.current.play();
        } else if (isPlayingBpmOnly) {
          bpmClockRef.current.lastPerf = performance.now();
          setIsPlaying(true);
        }
      }
    },
    [deckSong?.syncOffsetMs, seekToSec, isPlaying, hasPlayingHtmlAudio, isPlayingYouTube, isPlayingBpmOnly]
  );

  const handleStageSeekMs = useCallback(
    (cueStartMs) => {
      if (isViewingPlaying) {
        seekToCueMs(cueStartMs);
      } else if (activeSong) {
        const targetSec = Math.max(0, (cueStartMs + (activeSong.syncOffsetMs || 0)) / 1000);
        playSongById(activeSong.id, { startSec: targetSec, resetTrack: false });
      }
    },
    [isViewingPlaying, seekToCueMs, activeSong, playSongById]
  );

  const skipSec = useCallback(
    (delta) => seekToSec(currentSec + delta),
    [currentSec, seekToSec]
  );

  // Snapshot playback queue navigation: completely decoupled from live `songs` sorting
  // and sidebar browsing so syncs, favorites, offset edits, or browsing another playlist
  // can NEVER reorder playback or jump back to the start of the queue!
  const upcomingQueueItems = useMemo(
    () => getUpcomingQueueItems(playbackQueue),
    [playbackQueue]
  );

  const activeContextIds = useMemo(() => {
    if (activePlaylistId) {
      const pl = playlists.find((p) => p.id === activePlaylistId);
      if (pl?.songIds?.length) {
        const valid = new Set(songs.map((s) => s.id));
        const resolved = pl.songIds.filter((id) => valid.has(id));
        if (resolved.length > 0) return resolved;
      }
    }
    return stableLibraryIds(songs);
  }, [activePlaylistId, playlists, songs, stableLibraryIds]);

  const handleToggleShuffle = useCallback(() => {
    const next = !shuffleRef.current;
    shuffleRef.current = next;
    setShuffle(next);
    commitQueue((prev) => {
      let base = prev;
      if (base.ids.length === 0 && deckSong?.id) {
        base = syncQueueToSong(base, deckSong.id, activeContextIds, { shuffle: false });
      }
      return setQueueShuffle(base, next);
    });
  }, [commitQueue, deckSong?.id, activeContextIds]);

  const handlePrevSong = useCallback(async () => {
    if (currentSec > 4) {
      seekToSec(0);
      return;
    }
    if (advancingTrackRef.current) return;
    advancingTrackRef.current = true;
    try {
      let q = playbackQueueRef.current;
      if (q.ids.length === 0 && deckSong?.id) {
        q = syncQueueToSong(q, deckSong.id, activeContextIds, { shuffle: shuffleRef.current });
        commitQueue(q);
      }
      const prevId = getPrevQueueId(q, { repeatAll: repeatModeRef.current === 'all' });
      if (prevId) {
        if (isPlayingRef.current) await playSongById(prevId);
        else {
          commitQueue((cur) => syncQueueToSong(cur, prevId, activeContextIds, { shuffle: shuffleRef.current }));
          await selectSongById(prevId);
        }
      } else {
        seekToSec(0);
      }
    } finally {
      advancingTrackRef.current = false;
    }
  }, [currentSec, seekToSec, deckSong?.id, activeContextIds, commitQueue, playSongById, selectSongById]);

  const handleNextSong = useCallback(
    async (autoPlay = false) => {
      if (advancingTrackRef.current) return;
      advancingTrackRef.current = true;
      try {
        let q = playbackQueueRef.current;
        if (q.ids.length === 0 && deckSong?.id) {
          q = syncQueueToSong(q, deckSong.id, activeContextIds, { shuffle: shuffleRef.current });
          commitQueue(q);
        }
        const nextId = getNextQueueId(q, { repeatAll: repeatModeRef.current === 'all' });
        if (!nextId) return;
        if (autoPlay || isPlayingRef.current) {
          await playSongById(nextId);
        } else {
          commitQueue((cur) => syncQueueToSong(cur, nextId, activeContextIds, { shuffle: shuffleRef.current }));
          await selectSongById(nextId);
        }
      } finally {
        advancingTrackRef.current = false;
      }
    },
    [deckSong?.id, activeContextIds, commitQueue, playSongById, selectSongById]
  );

  // OS Hardware Media Keys & Windows 11 Media Flyout integration (navigator.mediaSession)
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      if (deckSong) {
        const artwork = deckSong.coverUrl
          ? [{ src: new URL(deckSong.coverUrl, window.location.origin).href, sizes: '512x512', type: 'image/jpeg' }]
          : [];
        navigator.mediaSession.metadata = new MediaMetadata({
          title: deckSong.title || 'LyricStage',
          artist: deckSong.artist || 'LyricStage Studio',
          album: effectiveMood?.label || 'LyricStage',
          artwork,
        });
      }
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
    } catch {
      // ignore unsupported MediaMetadata errors
    }
  }, [deckSong?.id, deckSong?.title, deckSong?.artist, deckSong?.coverUrl, effectiveMood?.label, isPlaying]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const setHandler = (action, fn) => {
      try {
        ms.setActionHandler(action, fn);
      } catch {
        // ignore unsupported action
      }
    };
    setHandler('play', () => {
      if (!isPlayingRef.current) togglePlay();
    });
    setHandler('pause', () => {
      if (isPlayingRef.current) togglePlay();
    });
    setHandler('previoustrack', () => handlePrevSong());
    setHandler('nexttrack', () => handleNextSong(true));
    setHandler('seekbackward', (d) => skipSec(-(d?.seekOffset || 10)));
    setHandler('seekforward', (d) => skipSec(d?.seekOffset || 10));
    setHandler('seekto', (d) => {
      if (Number.isFinite(d?.seekTime)) seekToSec(d.seekTime);
    });
  }, [togglePlay, handlePrevSong, handleNextSong, skipSec, seekToSec]);

  const handleSetSleepTimer = useCallback(
    (choice) => {
      if (choice === 'off') {
        setSleepTimerMode('off');
        setSleepEndsAt(0);
        setSleepRemainingSec(0);
        showToast('Sleep timer cancelled', 'info', 1800);
        return;
      }
      if (choice === 'end') {
        setSleepTimerMode('end');
        setSleepEndsAt(0);
        setSleepRemainingSec(0);
        showToast('Sleep timer: will pause at end of current track', 'info', 2600);
        return;
      }
      const mins = Number(choice);
      if (Number.isFinite(mins) && mins > 0) {
        const ends = Date.now() + mins * 60 * 1000;
        setSleepTimerMode('timed');
        setSleepEndsAt(ends);
        setSleepRemainingSec(mins * 60);
        showToast(`Sleep timer set for ${mins} min`, 'info', 2400);
      }
    },
    [showToast]
  );

  // Broadcast live playback state for Party / TV Cast Mode & Phone Remote Control / 1-Tap Handoff
  const pushLiveRemoteState = useCallback(
    (overrideSec = null) => {
      const tSec =
        overrideSec !== null
          ? overrideSec
          : hasPlayingHtmlAudio && audioRef.current
            ? audioRef.current.currentTime || 0
            : currentSec;
      const nowMs = Math.max(0, tSec * 1000 - (deckSong?.syncOffsetMs || 0));
      const { activeIdx, nextIdx } = findActiveCueIndex(deckSong?.cues || [], nowMs);
      const curCue = activeIdx >= 0 ? deckSong?.cues?.[activeIdx] : null;
      const nxtCue = nextIdx >= 0 ? deckSong?.cues?.[nextIdx] : null;
      api
        .pushRemoteState({
          songId: deckSong?.id || '',
          title: deckSong?.title || '',
          artist: deckSong?.artist || '',
          coverUrl: deckSong?.coverUrl || '',
          isPlaying,
          currentSec: tSec,
          durationSec: durationSec || deckSong?.durationSec || 0,
          volume,
          muted,
          vocalRemoval,
          stemMode,
          hasStems: Boolean(deckSong?.stems?.instrumentalUrl),
          playbackRate,
          syncOffsetMs: deckSong?.syncOffsetMs || 0,
          primaryTrack,
          secondaryTrack,
          shuffle,
          repeatMode,
          autoDj,
          queueIds: playbackQueueRef.current.ids,
          queueIndex: playbackQueueRef.current.index,
          activeCueText: curCue ? resolveTrackText(deckSong, curCue, primaryTrack) : '',
          nextCueText: nxtCue ? resolveTrackText(deckSong, nxtCue, primaryTrack) : '',
          deviceName: settingsRef.current?.syncDeviceName || 'LyricStage PC',
          mood: effectiveMood,
        })
        .catch(() => {});
    },
    [
      deckSong,
      hasPlayingHtmlAudio,
      isPlaying,
      currentSec,
      durationSec,
      volume,
      muted,
      vocalRemoval,
      stemMode,
      playbackRate,
      primaryTrack,
      secondaryTrack,
      shuffle,
      repeatMode,
      autoDj,
      effectiveMood,
    ]
  );

  // Push immediately on song/play/track/mood/control changes
  useEffect(() => {
    pushLiveRemoteState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deckSong?.id, isPlaying, primaryTrack, secondaryTrack, playbackRate, volume, muted, vocalRemoval, stemMode, shuffle, repeatMode, autoDj, deckSong?.syncOffsetMs, effectiveMood?.id]);

  // Reset smart silence-trim guard whenever active deck song changes
  useEffect(() => {
    smartTrimTriggeredRef.current = '';
  }, [deckSong?.id]);

  // Lightweight 1.2s sync heartbeat while playing so Party / TV browsers & Phone Remote stay locked in
  useEffect(() => {
    if (!isPlaying || !deckSong?.id) return undefined;
    const id = setInterval(() => pushLiveRemoteState(), 1200);
    return () => clearInterval(id);
  }, [isPlaying, deckSong?.id, pushLiveRemoteState]);

  remoteCmdRef.current = {
    togglePlay,
    play: () => {
      if (!isPlayingRef.current) togglePlay();
    },
    pause: () => {
      if (isPlayingRef.current) togglePlay();
    },
    next: handleNextSong,
    prev: handlePrevSong,
    seek: (sec) => {
      seekToSec(sec);
      pushLiveRemoteState(sec);
    },
    setVolume: (v) => {
      const clamped = Math.max(0, Math.min(1, v));
      setVolume(clamped);
      if (clamped > 0 && muted) setMuted(false);
    },
    toggleMute: () => setMuted((m) => !m),
    setVocalRemoval: (val) => {
      const clamped = Math.max(0, Math.min(1, val));
      setVocalRemoval(clamped);
      showToast(clamped > 0.1 ? `Vocal Remover: ${Math.round(clamped * 100)}% (from phone)` : 'Vocal Remover: OFF', 'info', 1600);
    },
    setStemMode: (mode) => handleStemModeChange(mode),
    setTrack: (primary, secondary) => {
      if (typeof primary === 'string' && primary) setPrimaryTrack(primary);
      if (typeof secondary === 'string' && secondary) setSecondaryTrack(secondary);
    },
    adjustOffset: (delta) => {
      const target = playingSongRef.current || activeSong;
      if (!target) return;
      const next = Math.max(-15000, Math.min(15000, (target.syncOffsetMs || 0) + delta));
      applyUpdatedSong({ ...target, syncOffsetMs: next });
      api.updateSong(target.id, { syncOffsetMs: next }).catch(() => {});
    },
    playSong: (songId, startSec = 0) => {
      playSongById(songId, { startSec });
    },
    handoffLoad: async (payload) => {
      try {
        const songId = String(payload?.songId || '').trim();
        const startSec = Math.max(0, Number(payload?.startSec) || 0);
        const qIds = Array.isArray(payload?.queueIds)
          ? payload.queueIds.filter((x) => typeof x === 'string' && x)
          : [];
        if (typeof payload?.shuffle === 'boolean') {
          shuffleRef.current = payload.shuffle;
          setShuffle(payload.shuffle);
        }
        if (payload?.repeatMode === 'off' || payload?.repeatMode === 'all' || payload?.repeatMode === 'one') {
          repeatModeRef.current = payload.repeatMode;
          setRepeatMode(payload.repeatMode);
        }
        // Always refresh library if the song sent from phone isn't in memory yet!
        let knownSongs = songsRef.current;
        if (songId && !knownSongs.some((s) => s.id === songId)) {
          await refreshLibrary();
          knownSongs = songsRef.current;
        }
        if (qIds.length > 0) {
          const valid = new Set(knownSongs.map((s) => s.id));
          if (songId) valid.add(songId);
          const filtered = qIds.filter((id) => valid.has(id));
          if (filtered.length > 0) {
            commitQueue(
              replaceQueue(createEmptyQueue(), filtered, {
                startId: songId && valid.has(songId) ? songId : filtered[0],
                shuffle: false,
              })
            );
          }
        }
        if (songId) {
          await playSongById(songId, { startSec });
          pushLiveRemoteState(startSec);
          showToast('Handoff received from phone — playing on PC!', 'good', 2800);
        }
      } catch (err) {
        showToast(`Phone handoff failed: ${err?.message || 'Could not load track on PC.'}`, 'error', 4800);
      }
    },
  };

  // Sleep timer countdown ticker
  useEffect(() => {
    if (sleepTimerMode !== 'timed' || !sleepEndsAt) return undefined;
    const id = setInterval(() => {
      const rem = Math.max(0, Math.ceil((sleepEndsAt - Date.now()) / 1000));
      setSleepRemainingSec(rem);
      if (rem <= 0) {
        clearInterval(id);
        setSleepTimerMode('off');
        setSleepEndsAt(0);
        if (audioRef.current) audioRef.current.pause();
        ytRef.current?.pause?.();
        setIsPlaying(false);
        showToast('Sleep timer paused playback', 'info', 4000);
      }
    }, 1000);
    return () => clearInterval(id);
  }, [sleepTimerMode, sleepEndsAt, showToast]);

  const sleepTimerLabel = useMemo(() => {
    if (sleepTimerMode === 'end') return 'End';
    if (sleepTimerMode === 'timed') {
      const m = Math.floor(sleepRemainingSec / 60);
      const s = sleepRemainingSec % 60;
      return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return '';
  }, [sleepTimerMode, sleepRemainingSec]);

  // Persist last playback position (throttled while playing, immediate on pause/unload)
  useEffect(() => {
    const songId = playingSong?.id;
    if (!songId) return;
    const now = Date.now();
    if (isPlaying && now - lastSavedPosAtRef.current < 5000) return;
    lastSavedPosAtRef.current = now;
    try {
      localStorage.setItem(
        'lyricstage_last_pos',
        JSON.stringify({ songId, sec: Math.round(currentSec * 10) / 10 })
      );
    } catch {
      // ignore
    }
  }, [playingSong?.id, currentSec, isPlaying]);

  const handleTrackEnded = useCallback(() => {
    if (sleepTimerModeRef.current === 'end') {
      setSleepTimerMode('off');
      setSleepEndsAt(0);
      setSleepRemainingSec(0);
      setIsPlaying(false);
      showToast('Sleep timer paused at end of track', 'info', 3600);
      return;
    }
    if (repeatModeRef.current === 'one') {
      seekToSec(0);
      if (hasPlayingHtmlAudio && audioRef.current) {
        audioRef.current.play().catch(() => {});
      } else if (isPlayingYouTube && ytRef.current) {
        ytRef.current.play();
      }
      return;
    }
    let q = playbackQueueRef.current;
    const curId = playingSongRef.current?.id || activeSong?.id;
    if (curId && (q.ids.length === 0 || currentQueueId(q) !== curId)) {
      q = syncQueueToSong(q, curId, activeContextIds, { shuffle: shuffleRef.current });
      commitQueue(q);
    }
    const nextId = getNextQueueId(q, {
      repeatAll: repeatModeRef.current === 'all',
    });
    if (nextId) {
      handleNextSong(true);
    } else if (autoDjRef.current && songsRef.current.length > 1) {
      const cur = playingSongRef.current || activeSong;
      const recent = playbackQueueRef.current.ids.slice(-10);
      const picks = pickAutoDjTracks({
        currentSong: cur,
        library: songsRef.current,
        recentIds: recent,
        count: 5,
      });
      if (picks.length > 0) {
        commitQueue((prev) => enqueueSongs(prev, picks));
        showToast(`Auto-DJ queued ${picks.length} matching mood tracks!`, 'good', 2600);
        playSongById(picks[0]);
      } else {
        setIsPlaying(false);
      }
    } else {
      setIsPlaying(false);
    }
  }, [seekToSec, hasPlayingHtmlAudio, isPlayingYouTube, handleNextSong, showToast, activeSong, activeContextIds, commitQueue, playSongById]);

  // Keep Windows media flyout progress bar in sync (throttled safely)
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !deckSong) return;
    if (typeof navigator.mediaSession.setPositionState !== 'function') return;
    const dur = durationSec || deckSong.durationSec || 0;
    if (!Number.isFinite(dur) || dur <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: Math.max(0.25, Math.min(4, playbackRate || 1)),
        position: Math.max(0, Math.min(dur, currentSec || 0)),
      });
    } catch {
      // ignore invalid position state
    }
  }, [deckSong?.id, durationSec, playbackRate, Math.floor(currentSec / 2)]);

  // Record play count once per track start
  useEffect(() => {
    if (isPlaying && deckSong?.id && playRecordedRef.current !== deckSong.id) {
      playRecordedRef.current = deckSong.id;
      api.recordPlay(deckSong.id).then((res) => {
        if (res?.song) {
          setSongs((prev) => prev.map((s) => (s.id === res.song.id ? { ...s, playCount: res.song.playCount } : s)));
        }
      }).catch(() => {});
    }
  }, [isPlaying, deckSong?.id]);

  // Playlists & Queue helpers
  const handleEnqueueSong = useCallback(
    (s) => {
      commitQueue((prev) => {
        let base = prev;
        if (base.ids.length === 0 && playingSongRef.current?.id) {
          base = syncQueueToSong(base, playingSongRef.current.id, stableLibraryIds(), {
            shuffle: shuffleRef.current,
          });
        }
        return insertQueueNext(base, s.id);
      });
      showToast(`Queued “${s.title}” to play next`, 'info', 1800);
    },
    [commitQueue, stableLibraryIds, showToast]
  );

  const handleCreatePlaylist = async (name) => {
    try {
      const res = await api.createPlaylist(name, effectiveMood?.palette?.accent || '#ff8cc6');
      setPlaylists(res.playlists || []);
      if (res.playlist) setActivePlaylistId(res.playlist.id);
      showToast(`Created playlist “${name}”`, 'good');
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  const handleDeletePlaylist = async (id, name) => {
    if (!window.confirm(`Delete playlist “${name}”? Songs remain in your library.`)) return;
    const res = await api.deletePlaylist(id);
    setPlaylists(res.playlists || []);
    if (activePlaylistId === id) setActivePlaylistId(null);
    showToast(`Deleted playlist “${name}”`, 'info');
  };

  const handleToggleSongPlaylist = async (playlistId, songId) => {
    const res = await api.toggleSongInPlaylist(playlistId, songId);
    setPlaylists(res.playlists || []);
    showToast(res.added ? 'Added to playlist' : 'Removed from playlist', 'info', 1600);
  };

  const handleReorderPlaylist = async (playlistId, nextSongIds) => {
    try {
      const res = await api.updatePlaylist(playlistId, { songIds: nextSongIds });
      setPlaylists(res.playlists || []);
    } catch (err) {
      showToast(err.message || 'Could not reorder playlist.', 'error');
    }
  };

  const handleBatchAddToPlaylist = async (playlistId, songIds) => {
    const pl = playlists.find((p) => p.id === playlistId);
    if (!pl || !songIds.length) return;
    const merged = Array.from(new Set([...(pl.songIds || []), ...songIds]));
    try {
      const res = await api.updatePlaylist(playlistId, { songIds: merged });
      setPlaylists(res.playlists || []);
      showToast(`Added ${songIds.length} songs to “${pl.name}”`, 'good', 2200);
    } catch (err) {
      showToast(err.message || 'Batch playlist update failed.', 'error');
    }
  };

  const handleBatchDeleteSongs = async (songIds) => {
    if (!songIds.length) return;
    if (!window.confirm(`Delete ${songIds.length} selected songs?`)) return;
    try {
      for (const id of songIds) {
        await api.deleteSong(id);
      }
      const deletedSet = new Set(songIds);
      const list = await refreshLibrary();
      const validSet = new Set(list.map((s) => s.id));
      commitQueue((q) => pruneMissingFromQueue(q, validSet));
      if (playingSong && deletedSet.has(playingSong.id)) {
        if (audioRef.current) audioRef.current.pause();
        ytRef.current?.pause?.();
        setIsPlaying(false);
        setPlayingSong(null);
      }
      if (activeSong && deletedSet.has(activeSong.id)) {
        if (list.length > 0) await selectSongById(list[0].id);
        else setActiveSong(null);
      }
      showToast(`Deleted ${songIds.length} songs`, 'info', 2200);
    } catch (err) {
      showToast(err.message || 'Batch delete failed.', 'error');
    }
  };

  const handleBatchEnqueue = (songIds) => {
    if (!songIds.length) return;
    commitQueue((prev) => {
      let base = prev;
      if (base.ids.length === 0 && playingSongRef.current?.id) {
        base = syncQueueToSong(base, playingSongRef.current.id, stableLibraryIds(), {
          shuffle: shuffleRef.current,
        });
      }
      return enqueueSongs(base, songIds);
    });
    showToast(`Queued ${songIds.length} songs`, 'info', 1800);
  };

  const handleImportSubtitles = async (file, targetSong = activeSong) => {
    if (!targetSong || !file) return;
    try {
      const res = await api.importSongSubtitles(targetSong.id, { file });
      applyUpdatedSong(res.song);
      await refreshLibrary();
      showToast(`Imported ${res.cueCount} synced lines from ${file.name}!`, 'good');
    } catch (err) {
      showToast(err.message || 'Subtitle import failed.', 'error');
    }
  };

  const handleUpdateMoodStage = async (stagePatch) => {
    if (!activeSong) return;
    const base = activeSong.mood || effectiveMood || FALLBACK_MOOD;
    const nextMood = {
      ...base,
      stage: { ...(base.stage || {}), ...stagePatch },
    };
    const { song: updated } = await api.updateSong(activeSong.id, { mood: nextMood });
    applyUpdatedSong(updated);
    await refreshLibrary();
  };

  const handleJumpToLyric = async (hit) => {
    if (!hit) return;
    if (hit.track && hit.track !== 'original') {
      setPrimaryTrack(hit.track);
    }
    await playSongById(hit.songId, {
      startSec: Math.max(0, (hit.startMs || 0) / 1000),
      resetTrack: !(hit.track && hit.track !== 'original'),
    });
  };

  const handlePaletteAction = (actionId) => {
    if (actionId === 'add') setAddOpen(true);
    else if (actionId === 'studio') setStudioOpen(true);
    else if (actionId === 'vocal') {
      setVocalRemoval((v) => {
        const next = v > 0.1 ? 0 : 1;
        showToast(next ? 'Vocal Remover: ON (100%)' : 'Vocal Remover: OFF', 'info', 1600);
        return next;
      });
    } else if (actionId === 'phonetic') ensureTrack('phonetic');
    else if (actionId === 'fetchlyrics' && activeSong) fetchLocalLyrics(activeSong);
    else if (actionId === 'insights') setInsightsOpen(true);
    else if (actionId === 'poster') setPosterOpen(true);
    else if (actionId === 'record') {
      if (audioRef.current && !audioRef.current.paused) audioRef.current.pause();
      setRecordOpen(true);
    } else if (actionId === 'video') setVideoExportOpen(true);
    else if (actionId === 'tv') setTvCastOpen(true);
    else if (actionId === 'stats') setStatsOpen(true);
    else if (actionId === 'mini') openMiniLyrics();
    else if (actionId === 'queue') setQueueOpen(true);
    else if (actionId === 'tapsync') startTapSync();
    else if (actionId === 'focus') setFocusMode((f) => !f);
    else if (actionId === 'fullscreen') toggleFullscreen();
    else if (actionId === 'settings') setSettingsOpen(true);
  };

  const cycleRepeat = useCallback(() => {
    setRepeatMode((m) => (m === 'off' ? 'all' : m === 'all' ? 'one' : 'off'));
  }, []);

  // Pure AI Audio Engine: listens directly to the audio for verbatim lyrics, sound-locked timing & musical notes!
  const runAiSync = useCallback(
    async (targetSong = activeSong, opts = {}) => {
      if (!targetSong || busyAction) return;
      if (!settings?.hasApiKey) {
        showToast('Add your Gemini API key in Settings to run AI audio sync & notes.', 'error');
        setSettingsOpen(true);
        return;
      }
      setBusyAction('sync');
      showToast(
        'Gemini AI is listening to the audio to track exact lyrics, sound timing & musical notes…',
        'info',
        0
      );
      try {
        const { song: updated, meta } = await api.syncSong(targetSong.id, {
          ignoreExistingLyrics: Boolean(opts?.forceAi),
          includeNotes: true,
        });
        applyUpdatedSong(updated);
        await refreshLibrary();
        const noteSuffix =
          (updated.noteCues?.length || 0) > 0 ? ` · ${updated.noteCues.length} note phrases` : '';
        const label = updated.isInstrumental
          ? `Instrumental detected — generated ${updated.noteCues?.length || 0} synced musical note phrases${updated.musicalKey ? ` (${updated.musicalKey})` : ''}!`
          : meta?.timingSource === 'ai-word'
            ? `AI Word-Synced (${Math.round((meta.confidence || 0.9) * 100)}% via ${meta.modelUsed})${noteSuffix}!`
            : `AI Audio-Synced (${updated.cues?.length || 0} lines${noteSuffix}) via ${meta?.modelUsed || 'Gemini'}!`;
        showToast(label, 'good', 4500);
      } catch (err) {
        if (err?.code === 'NO_KEY') setSettingsOpen(true);
        showToast(err.message || 'AI sync failed.', 'error', 5200);
      } finally {
        setBusyAction(null);
      }
    },
    [activeSong, busyAction, settings?.hasApiKey, applyUpdatedSong, refreshLibrary, showToast]
  );

  const handleGenerateNotes = useCallback(
    async (targetSong = activeSong) => {
      if (!targetSong || busyAction) return;
      if (!settings?.hasApiKey) {
        showToast('Add your Gemini API key in Settings to generate musical notes with AI.', 'error');
        setSettingsOpen(true);
        return;
      }
      setBusyAction('notes');
      showToast(`Gemini AI is listening to “${targetSong.title}” to extract musical notes & chords…`, 'info', 0);
      try {
        const res = await api.generateNotes(targetSong.id);
        if (res?.song) {
          applyUpdatedSong(res.song);
          await refreshLibrary();
          const keyLabel = res.song.musicalKey ? ` · ${res.song.musicalKey}` : '';
          showToast(
            `Generated ${res.song.noteCues?.length || 0} synced musical note phrases${keyLabel}!`,
            'good',
            4200
          );
        }
      } catch (err) {
        if (err?.code === 'NO_KEY') setSettingsOpen(true);
        showToast(err?.message || 'AI musical notes generation failed.', 'error', 5000);
      } finally {
        setBusyAction(null);
      }
    },
    [activeSong, busyAction, settings?.hasApiKey, applyUpdatedSong, refreshLibrary, showToast]
  );

  // Automatic quiet AI upgrade on play when Engine Policy === 'auto_upgrade_outdated'
  useEffect(() => {
    const policy = settings?.lyricsEnginePolicy || 'new_only';
    if (policy !== 'auto_upgrade_outdated' || !playingSong?.id || !settings?.hasApiKey) return;
    if (!isSongOutdatedEngine(playingSong)) return;
    if (settings?.protectManualLyrics !== false && isManualClientSong(playingSong)) return;
    if (autoUpgradedIdsRef.current.has(playingSong.id)) return;
    autoUpgradedIdsRef.current.add(playingSong.id);

    let cancelled = false;
    api
      .rescanSongLyrics(playingSong.id, { mode: 'ai_full' })
      .then((res) => {
        if (cancelled || !res?.song) return;
        applyUpdatedSong(res.song);
        if (res.status === 'upgraded') {
          refreshLibrary();
          showToast(
            `AI-upgraded “${res.song.title}” to v2.8.0 (${formatOriginLabel(res.song.lyricsOrigin, res.song.timingSource)})`,
            'good',
            3600
          );
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [playingSong?.id, playingSong?.lyricsEngineVersion, settings?.lyricsEnginePolicy, settings?.protectManualLyrics, settings?.hasApiKey, applyUpdatedSong, refreshLibrary, showToast]);

  const fetchLocalLyrics = useCallback(
    async (targetSong = activeSong) => {
      if (!targetSong || busyAction) return;
      setBusyAction('fetch-lyrics');
      showToast(`Checking embedded tags & LRCLIB for “${targetSong.title}”…`, 'info', 0);
      try {
        const res = await api.fetchSongLyrics(targetSong.id);
        if (res?.song) {
          applyUpdatedSong(res.song);
          await refreshLibrary();
          const via = res.source === 'id3-sylt' || res.source === 'id3-lrc'
            ? 'embedded ID3 tags'
            : res.source === 'lrclib'
              ? 'LRCLIB (synced)'
              : res.source === 'id3-uslt'
                ? 'embedded ID3 lyrics'
                : 'LRCLIB (plain)';
          showToast(
            `Loaded ${res.song.cues?.length || 0} lines via ${via}!`,
            'good',
            4200
          );
        }
      } catch (err) {
        showToast(err.message || 'No lyrics found on LRCLIB.', 'error', 4800);
      } finally {
        setBusyAction(null);
      }
    },
    [activeSong, busyAction, applyUpdatedSong, refreshLibrary, showToast]
  );

  const downloadYtAudioRef = useRef(null);

  const downloadYtAudio = useCallback(
    async (targetSong = activeSong, { autoPlay = false, startSec = 0, force = false } = {}) => {
      if (!targetSong) return;
      if (busyAction === 'yt-download') return;
      setBusyAction('yt-download');
      showToast(`Fetching MP3 & cover for “${targetSong.title}”…`, 'info', 0);
      try {
        const res = await api.downloadSongAudio(targetSong.id, force);
        if (res?.song) {
          applyUpdatedSong(res.song);
          await refreshLibrary();
          const fmt = (res.audioFormat || 'mp3').toUpperCase();
          const where = res.musicPath ? ` → Music\\LyricStage` : '';
          showToast(
            res.fromCache
              ? `Audio ready (${fmt})${where}!`
              : res.recoveredFrom
                ? `Loaded ${fmt} from ${res.recoveredFrom}${where}!`
                : `Saved ${fmt} audio${where}!`,
            'good',
            3600
          );
          if (autoPlay && res.song.audioUrl) {
            pendingAutoPlayRef.current = { songId: res.song.id, startSec };
            setPlayingSong(res.song);
          }
        }
      } catch (err) {
        showToast(err?.message || 'Could not download audio.', 'error', 6000);
      } finally {
        setBusyAction(null);
      }
    },
    [activeSong, busyAction, applyUpdatedSong, refreshLibrary, showToast]
  );
  downloadYtAudioRef.current = downloadYtAudio;

  const saveAndDownloadMp3 = useCallback(
    async (targetSong = activeSong) => {
      if (!targetSong || busyAction === 'save-mp3') return;
      setBusyAction('save-mp3');
      showToast(`Saving MP3 to Music\\LyricStage for “${targetSong.title}”…`, 'info', 0);
      try {
        const saved = await api.saveSongToMusicFolder(targetSong.id);
        if (saved?.song) applyUpdatedSong(saved.song);
        showToast(
          `Saved to ${saved.filePath || 'Music\\LyricStage'}!`,
          'good',
          3800
        );
      } catch (err) {
        showToast(err?.message || 'Could not save MP3 to Music folder.', 'error', 5000);
      } finally {
        setBusyAction(null);
      }
    },
    [activeSong, busyAction, applyUpdatedSong, showToast]
  );

  const ensureTrack = useCallback(
    async (trackKey, { targetSong = activeSong, force = false, setAs = 'primary' } = {}) => {
      if (!targetSong) return;
      if (trackKey === 'original' || trackKey === 'none') {
        if (setAs === 'primary') setPrimaryTrack('original');
        else setSecondaryTrack(trackKey);
        return;
      }

      const cuesLen = targetSong.cues?.length || 0;
      if (!force && cuesLen > 0 && isTrackCached(targetSong, trackKey)) {
        if (setAs === 'primary') setPrimaryTrack(trackKey);
        else setSecondaryTrack(trackKey);
        return;
      }

      if (cuesLen === 0) {
        showToast('No lyrics to transform yet — run AI Sync or paste lyrics first.', 'error');
        return;
      }

      if (!settings?.hasApiKey) {
        showToast('Add your Gemini API key in Settings for English & phonetic tracks.', 'error');
        setSettingsOpen(true);
        return;
      }

      const mode =
        trackKey === 'phonetic' ? 'phonetic' : trackKey === 'english' ? 'english' : 'translate';
      const targetLang = trackKey.startsWith('lang:') ? trackKey.slice(5) : 'en';
      const friendly =
        mode === 'phonetic'
          ? 'phonetic “Sounds Like” English'
          : mode === 'english'
            ? 'English translation'
            : `${targetLang.toUpperCase()} translation`;

      setBusyAction(trackKey);
      showToast(`Generating ${friendly}…`, 'info', 0);
      try {
        const { song: updated, fromCache } = await api.transformSong(targetSong.id, {
          mode,
          targetLang,
          force,
        });
        applyUpdatedSong(updated);
        if (setAs === 'primary') setPrimaryTrack(trackKey);
        else setSecondaryTrack(trackKey);
        await refreshLibrary();
        showToast(
          fromCache
            ? `Loaded saved ${friendly}!`
            : `${friendly[0].toUpperCase() + friendly.slice(1)} saved!`,
          'good',
          2800
        );
      } catch (err) {
        showToast(err.message || `Could not build ${friendly}.`, 'error', 5000);
      } finally {
        setBusyAction(null);
      }
    },
    [activeSong, settings?.hasApiKey, applyUpdatedSong, refreshLibrary, showToast]
  );

  const handleDesignAiMood = async () => {
    if (!activeSong) return;
    if (!settings?.hasApiKey) {
      setMoodOpen(false);
      setSettingsOpen(true);
      showToast('Add your Gemini API key to design bespoke AI themes.', 'error');
      return;
    }
    setBusyAction('mood');
    try {
      const { song: updated } = await api.designAiMood(activeSong.id);
      applyUpdatedSong(updated);
      await refreshLibrary();
      setMoodOpen(false);
      showToast(`Applied AI mood: ${updated.mood?.label}`, 'good');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSelectMoodPreset = async (presetId) => {
    if (!activeSong) return;
    const { song: updated } = await api.updateSong(activeSong.id, { moodPresetId: presetId });
    applyUpdatedSong(updated);
    await refreshLibrary();
  };

  // After importing a new song (do NOT interrupt another currently playing song!)
  const handleSongImported = async (song, opts = {}) => {
    await refreshLibrary();
    setActiveSong(song);
    if (!isPlayingRef.current) {
      pendingAutoPlayRef.current = null;
      setPlayingSong(song);
      setDurationSec(song.durationSec || 0);
      setCurrentSec(0);
      bpmClockRef.current.sec = 0;
      ytClockRef.current = { lastPollPerf: 0, lastYtTime: 0 };
      setLoopA(null);
      setLoopB(null);
      playRecordedRef.current = null;
    }
    setPrimaryTrack(resolvePreferredTrack(song));
    setSecondaryTrack('none');
    if (opts.preferStageMode) setViewMode('stage');
    else if (opts.preferSubtitleMode) setViewMode('subtitle');
    try {
      localStorage.setItem('lyricstage_last_song', song.id);
    } catch {
      // ignore
    }
    showToast(`Imported “${song.title}”`, 'good');

    let latest = song;
    if (opts.autoSync) {
      await runAiSync(latest);
      try {
        latest = (await api.getSong(song.id)).song;
      } catch {
        // ignore
      }
    }
    if (opts.autoAiMood) {
      try {
        const m = await api.designAiMood(latest.id);
        latest = m.song;
        applyUpdatedSong(latest);
        await refreshLibrary();
      } catch {
        // ignore
      }
    }
    if (opts.autoEnglish) {
      await ensureTrack('english', { targetSong: latest, setAs: 'secondary' });
    }
    if (opts.autoPhonetic) {
      await ensureTrack('phonetic', { targetSong: latest, setAs: 'primary' });
    }
    const st = settingsRef.current;
    if (st?.autoTranslateOnImport && st?.hasApiKey && (latest.cues?.length || 0) > 0) {
      const lang = String(st.autoTranslateLang || 'en').trim();
      const autoKey =
        lang === 'en' || lang === 'english'
          ? 'english'
          : lang === 'phonetic'
            ? 'phonetic'
            : lang.startsWith('lang:')
              ? lang
              : `lang:${lang}`;
      if (!isTrackCached(latest, autoKey)) {
        await ensureTrack(autoKey, { targetSong: latest, setAs: 'primary' });
      } else if (resolvePreferredTrack(latest, st) !== 'original') {
        setPrimaryTrack(resolvePreferredTrack(latest, st));
      }
    }
  };

  // Sync offset nudge with debounced persistence
  const persistOffset = useCallback((songId, nextOffset) => {
    clearTimeout(offsetTimerRef.current);
    offsetTimerRef.current = setTimeout(() => {
      api.updateSong(songId, { syncOffsetMs: nextOffset }).catch(() => {});
    }, 350);
  }, []);

  const adjustOffset = useCallback(
    (delta) => {
      if (!deckSong) return;
      const next = Math.max(-15000, Math.min(15000, (deckSong.syncOffsetMs || 0) + delta));
      applyUpdatedSong({ ...deckSong, syncOffsetMs: next });
      persistOffset(deckSong.id, next);
      showToast(`Sync offset: ${next > 0 ? '+' : ''}${next} ms`, 'info', 1400);
    },
    [deckSong, applyUpdatedSong, persistOffset, showToast]
  );

  const resetOffset = useCallback(() => {
    if (!deckSong) return;
    applyUpdatedSong({ ...deckSong, syncOffsetMs: 0 });
    persistOffset(deckSong.id, 0);
    showToast('Sync offset reset to 0 ms', 'info', 1400);
  }, [deckSong, applyUpdatedSong, persistOffset, showToast]);

  // Tap-to-Sync workflow
  const startTapSync = useCallback(() => {
    const target = activeSong;
    if (!target?.cues?.length) return;
    setViewMode('stage');
    if (playingSongRef.current?.id !== target.id) {
      if (audioRef.current) audioRef.current.pause();
      ytRef.current?.pause?.();
      setIsPlaying(false);
      setPlayingSong(target);
      setDurationSec(target.durationSec || 0);
      setCurrentSec(0);
      bpmClockRef.current.sec = 0;
      ytClockRef.current = { lastPollPerf: 0, lastYtTime: 0 };
    } else {
      seekToSec(0);
    }
    setTapSync({ active: true, nextIndex: 0, stamps: [] });
    showToast('Tap-to-Sync started — press ↓ or Enter as each line begins!', 'info', 4000);
  }, [activeSong, seekToSec, showToast]);

  const stampTapLine = useCallback(() => {
    setTapSync((prev) => {
      if (!prev.active || !activeSong?.cues?.length) return prev;
      if (prev.nextIndex >= activeSong.cues.length) return prev;
      const stampedMs = Math.max(0, Math.round(currentSec * 1000));
      const stamps = [...prev.stamps, stampedMs];
      return { active: true, nextIndex: prev.nextIndex + 1, stamps };
    });
  }, [activeSong?.cues?.length, currentSec]);

  const undoTapLine = useCallback(() => {
    setTapSync((prev) => {
      if (!prev.active || prev.nextIndex <= 0) return prev;
      return { active: true, nextIndex: prev.nextIndex - 1, stamps: prev.stamps.slice(0, -1) };
    });
  }, []);

  const saveTapSync = useCallback(async () => {
    if (!activeSong || tapSync.stamps.length === 0) {
      setTapSync({ active: false, nextIndex: 0, stamps: [] });
      return;
    }
    const maxMs = Math.round((durationSec || activeSong.durationSec || 240) * 1000);
    const updatedCues = activeSong.cues.map((c, idx) => {
      if (idx >= tapSync.stamps.length) return c;
      const startMs = tapSync.stamps[idx];
      const nextStart =
        idx + 1 < tapSync.stamps.length
          ? tapSync.stamps[idx + 1]
          : idx + 1 < activeSong.cues.length
            ? Math.max(startMs + 2600, activeSong.cues[idx + 1].startMs)
            : Math.min(maxMs, startMs + 4200);
      const endMs = Math.max(startMs + 400, nextStart - 80);
      return {
        ...c,
        startMs,
        endMs,
        vocalStartMs: startMs,
        vocalEndMs: endMs,
        words: null,
        beats: null,
      };
    });
    const { song: saved } = await api.updateSong(activeSong.id, {
      cues: updatedCues,
      timingSource: 'manual',
      syncOffsetMs: 0,
    });
    applyUpdatedSong(saved);
    setTapSync({ active: false, nextIndex: 0, stamps: [] });
    await refreshLibrary();
    showToast(`Saved timing for ${tapSync.stamps.length} lines!`, 'good');
  }, [activeSong, tapSync.stamps, durationSec, applyUpdatedSong, refreshLibrary, showToast]);

  const quickAttachAudio = useCallback(
    async (file) => {
      if (!file || !activeSong) return;
      setBusyAction('upload');
      showToast(`Attaching ${file.name}…`, 'info', 0);
      try {
        const { song: updated } = await api.uploadSongMedia(activeSong.id, { audioFile: file });
        applyUpdatedSong(updated);
        if (playingSongRef.current?.id === updated.id) {
          setIsPlaying(false);
          setCurrentSec(0);
        }
        await refreshLibrary();
        if (settings?.hasApiKey) {
          showToast('Audio attached! Syncing lyrics to vocals with Gemini AI…', 'good', 3000);
          await runAiSync(updated);
        } else {
          showToast('Audio attached! Press Play to listen.', 'good', 3800);
        }
      } catch (err) {
        showToast(err.message || 'Could not attach audio file.', 'error', 5000);
      } finally {
        setBusyAction(null);
      }
    },
    [activeSong, settings?.hasApiKey, applyUpdatedSong, refreshLibrary, runAiSync, showToast]
  );

  const openQuickAudioPicker = useCallback(() => {
    quickAudioInputRef.current?.click();
  }, []);

  // Delete / Favorite (only stops playback if deleting the currently playing track!)
  const handleDeleteSong = async (id, title) => {
    if (!window.confirm(`Delete “${title}” from your LyricStage library?`)) return;
    await api.deleteSong(id);
    const nextList = await refreshLibrary();
    commitQueue((prev) => pruneMissingFromQueue(prev, new Set(nextList.map((s) => s.id))));
    const deletedPlaying = playingSongRef.current?.id === id;
    const deletedActive = activeSong?.id === id;

    if (deletedPlaying) {
      if (audioRef.current) audioRef.current.pause();
      ytRef.current?.pause?.();
      setIsPlaying(false);
      setCurrentSec(0);
      setLoopA(null);
      setLoopB(null);
      playRecordedRef.current = null;
      if (nextList[0]) {
        const { song } = await api.getSong(nextList[0].id);
        setPlayingSong(song);
        setDurationSec(song.durationSec || 0);
        if (deletedActive) setActiveSong(song);
      } else {
        setPlayingSong(null);
        setDurationSec(0);
        if (deletedActive) setActiveSong(null);
      }
    } else if (deletedActive) {
      if (playingSongRef.current) {
        setActiveSong(playingSongRef.current);
      } else if (nextList[0]) {
        await selectSongById(nextList[0].id);
      } else {
        setActiveSong(null);
      }
    }
    showToast(`Deleted “${title}”`, 'info');
  };

  const handleToggleFavorite = async (id, nextVal) => {
    const { song: updated } = await api.updateSong(id, { favorite: nextVal });
    applyUpdatedSong(updated);
    setSongs((prev) => prev.map((s) => (s.id === id ? { ...s, favorite: nextVal } : s)));
  };

  // Fullscreen & Document Picture-in-Picture floating lyrics window!
  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }, []);

  const openMiniLyrics = async () => {
    if (pipWindowRef.current && !pipWindowRef.current.closed) {
      pipWindowRef.current.focus();
      return;
    }
    try {
      let win;
      if ('documentPictureInPicture' in window) {
        win = await window.documentPictureInPicture.requestWindow({ width: 640, height: 192 });
      } else {
        win = window.open('', 'LyricStageMini', 'width=640,height=200,menubar=no,toolbar=no,location=no,status=no');
      }
      if (!win) {
        showToast('Popup blocked — allow popups for Mini Lyrics.', 'error');
        return;
      }
      win.document.title = 'LyricStage · Mini Karaoke';
      win.document.body.innerHTML = `
        <style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          body {
            height: 100vh; display: flex; flex-direction: column; justify-content: center;
            align-items: center; text-align: center; padding: 14px 24px 36px;
            font-family: "Plus Jakarta Sans", "Cairo", "Segoe UI", sans-serif;
            background: #120814; color: #fff; overflow: hidden; user-select: none; position: relative;
          }
          #pip-progress { position: fixed; top: 0; left: 0; right: 0; height: 3px; background: rgba(255,255,255,0.12); }
          #pip-progress-fill { height: 100%; width: 0%; background: #ff8cc6; transition: width .12s linear; }
          #pip-meta { font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.62; margin-bottom: 6px; max-width: 92%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
          #pip-primary { font-size: clamp(19px, 4vw, 28px); font-weight: 800; line-height: 1.26; transition: color .15s; }
          #pip-secondary { font-size: clamp(12.5px, 2.2vw, 16px); opacity: 0.78; margin-top: 5px; line-height: 1.28; }
          #pip-controls {
            position: fixed; bottom: 7px; left: 50%; transform: translateX(-50%);
            display: flex; gap: 8px; align-items: center; opacity: 0.45; transition: opacity .18s;
          }
          body:hover #pip-controls { opacity: 1; }
          #pip-controls button {
            border: 1px solid rgba(255,255,255,0.16); background: rgba(255,255,255,0.08);
            color: #fff; border-radius: 999px; width: 28px; height: 26px; cursor: pointer;
            font-size: 12px; display: inline-flex; align-items: center; justify-content: center;
          }
          #pip-controls button:hover { background: rgba(255,255,255,0.22); }
        </style>
        <div id="pip-progress"><div id="pip-progress-fill"></div></div>
        <div id="pip-meta">LyricStage</div>
        <div id="pip-primary">♪</div>
        <div id="pip-secondary"></div>
        <div id="pip-controls">
          <button id="pip-prev" title="Previous">⏮</button>
          <button id="pip-play" title="Play / Pause">${isPlaying ? '⏸' : '▶'}</button>
          <button id="pip-next" title="Next">⏭</button>
        </div>
      `;
      win.document.getElementById('pip-prev')?.addEventListener('click', () => remoteCmdRef.current.prev?.());
      win.document.getElementById('pip-play')?.addEventListener('click', () => remoteCmdRef.current.togglePlay?.());
      win.document.getElementById('pip-next')?.addEventListener('click', () => remoteCmdRef.current.next?.(true));
      pipWindowRef.current = win;
    } catch (err) {
      showToast(err.message || 'Mini Lyrics not supported in this browser.', 'error');
    }
  };

  // Global keyboard shortcuts (including Ctrl+K universal search & studio hotkeys!)
  useEffect(() => {
    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      const tag = (e.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) {
        return;
      }
      if (
        addOpen ||
        settingsOpen ||
        editOpen ||
        insightsOpen ||
        posterOpen ||
        recordOpen ||
        videoExportOpen ||
        tvCastOpen ||
        statsOpen ||
        loginOpen ||
        paletteOpen
      ) {
        if (e.key === 'Escape') {
          setAddOpen(false);
          setSettingsOpen(false);
          setEditOpen(false);
          setInsightsOpen(false);
          setPosterOpen(false);
          setRecordOpen(false);
          setVideoExportOpen(false);
          setTvCastOpen(false);
          setStatsOpen(false);
          setLoginOpen(false);
          setPaletteOpen(false);
        }
        return;
      }

      if (tapSync.active && (e.key === 'ArrowDown' || e.key === 'Enter')) {
        e.preventDefault();
        stampTapLine();
        return;
      }

      const lk = e.key.toLowerCase();
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        skipSec(-5);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        skipSec(5);
      } else if (e.key === '1') {
        ensureTrack('original');
      } else if (e.key === '2') {
        ensureTrack('english');
      } else if (e.key === '3') {
        ensureTrack('phonetic');
      } else if (lk === 's') {
        setViewMode((m) => (m === 'stage' ? 'subtitle' : 'stage'));
      } else if (lk === 'e') {
        setStudioOpen((v) => !v);
      } else if (lk === 'q') {
        setQueueOpen((v) => !v);
      } else if (lk === 'v' && hasPlayingHtmlAudio) {
        setVocalRemoval((v) => {
          const next = v > 0.1 ? 0 : 1;
          showToast(next ? 'Vocal Remover: ON (100%)' : 'Vocal Remover: OFF', 'info', 1500);
          return next;
        });
      } else if (lk === 'a' && deckSong) {
        setLoopA(currentSec);
        showToast('Loop point A set', 'info', 1300);
      } else if (lk === 'b' && deckSong) {
        if (loopA !== null && currentSec > loopA + 0.3) {
          setLoopB(currentSec);
          showToast('A–B practice loop active!', 'good', 1600);
        } else {
          setLoopA(null);
          setLoopB(null);
          showToast('Loop cleared', 'info', 1200);
        }
      } else if (lk === 'r') {
        handleToggleShuffle();
      } else if (lk === 'l') {
        cycleRepeat();
      } else if (e.key === '[') {
        adjustOffset(-100);
      } else if (e.key === ']') {
        adjustOffset(100);
      } else if (lk === 'f') {
        toggleFullscreen();
      } else if (lk === 'm') {
        setMuted((v) => !v);
      } else if (lk === 't') {
        if (tapSync.active) saveTapSync();
        else startTapSync();
      } else if (e.key === 'Escape') {
        setMoodOpen(false);
        setSubMenuOpen(false);
        setStudioOpen(false);
        setQueueOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    addOpen,
    settingsOpen,
    editOpen,
    insightsOpen,
    posterOpen,
    recordOpen,
    videoExportOpen,
    tvCastOpen,
    statsOpen,
    loginOpen,
    paletteOpen,
    tapSync.active,
    hasPlayingHtmlAudio,
    deckSong,
    currentSec,
    loopA,
    stampTapLine,
    togglePlay,
    skipSec,
    ensureTrack,
    handleToggleShuffle,
    cycleRepeat,
    adjustOffset,
    toggleFullscreen,
    saveTapSync,
    startTapSync,
    showToast,
  ]);

  const trackEndedRef = useRef(handleTrackEnded);
  trackEndedRef.current = handleTrackEnded;

  // Single persistent non-reparented YouTube element tied strictly to deckSong
  // so browsing other songs or toggling Stage <-> Subtitle NEVER reloads the iframe!
  const youtubeNode = useMemo(() => {
    if (!isPlayingYouTube || !deckSong?.youtubeId) return null;
    return (
      <YouTubePlayer
        ref={ytRef}
        videoId={deckSong.youtubeId}
        coverUrl={deckSong.coverUrl || ''}
        initialVolume={volume}
        initialMuted={muted}
        initialPlaybackRate={playbackRate}
        onPlayStateChange={(playing, ended) => {
          setIsPlaying(playing);
          if (playing) {
            ytClockRef.current.lastPollPerf = performance.now();
          }
          if (ended) trackEndedRef.current?.();
        }}
        onDuration={(d) => {
          if (d > 0) setDurationSec(d);
        }}
        onError={(msg) => showToast(msg, 'error', 6000)}
      />
    );
    // Keep mounted across volume/speed/viewMode changes (synced imperatively via ytRef)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlayingYouTube, deckSong?.youtubeId, deckSong?.coverUrl, showToast]);

  const customLangCode = settings?.customLang || 'ar';
  const customLangObj = settings?.languages?.find((l) => l.code === customLangCode) || {
    code: customLangCode,
    name: customLangCode.toUpperCase(),
  };

  const trackLabel = (key) => {
    if (key === 'original') return 'Original';
    if (key === 'english') return 'English';
    if (key === 'phonetic') return 'Sounds Like';
    if (key === 'none') return 'Off';
    if (key.startsWith('lang:')) return key.slice(5).toUpperCase();
    return key;
  };

  const anyModalOpen =
    addOpen ||
    settingsOpen ||
    editOpen ||
    insightsOpen ||
    posterOpen ||
    recordOpen ||
    videoExportOpen ||
    tvCastOpen ||
    statsOpen ||
    loginOpen ||
    paletteOpen;
  const studioActive =
    stemMode !== 'original' ||
    vocalRemoval > 0.02 ||
    reverbMix > 0.02 ||
    loudnessNorm ||
    Math.abs(stereoWidth - 1.0) > 0.04 ||
    crossfadeSec > 0 ||
    pitchSemitones !== 0 ||
    eqGains.some((g) => Math.abs(g) > 0.2) ||
    (loopA !== null && loopB !== null);

  return (
    <div
      className={`app-root mood-${effectiveMood?.id || 'dreamy'} ${dragOver ? 'is-drag-over' : ''} ${anyModalOpen ? 'modal-is-open' : ''}`}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragOver(false);
      }}
      onDrop={async (e) => {
        e.preventDefault();
        setDragOver(false);
        const allFiles = Array.from(e.dataTransfer?.files || []);
        if (!allFiles.length) return;
        const audioFiles = allFiles.filter(
          (f) => f.type.startsWith('audio/') || /\.(mp3|m4a|wav|ogg|flac|webm)$/i.test(f.name)
        );
        // Multi-file album drop: import every dropped audio file with auto ID3 + LRCLIB synced lyrics!
        if (audioFiles.length > 1) {
          let imported = 0;
          let lastSong = null;
          for (let i = 0; i < audioFiles.length; i++) {
            const af = audioFiles[i];
            showToast(`Importing ${i + 1}/${audioFiles.length}: ${af.name}…`, 'info', 0);
            try {
              const titleGuess = af.name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
              const res = await api.importPaste({ rawLyrics: '', title: titleGuess, audioFile: af });
              if (res?.song) {
                lastSong = res.song;
                imported++;
              }
            } catch {
              // continue remaining tracks
            }
          }
          await refreshLibrary();
          if (lastSong) {
            setActiveSong(lastSong);
            if (!isPlayingRef.current) setPlayingSong(lastSong);
          }
          showToast(`Imported ${imported}/${audioFiles.length} audio tracks!`, imported > 0 ? 'good' : 'error', 4200);
          return;
        }
        const f = allFiles[0];
        if (/\.(lrc|srt|vtt)$/i.test(f.name) && activeSong) {
          handleImportSubtitles(f);
          return;
        }
        if (audioFiles.length === 1) {
          if (activeSong && !hasViewedHtmlAudio && !isViewedYouTube && !addOpen) {
            quickAttachAudio(f);
          } else {
            setDroppedFile(f);
            setAddOpen(true);
          }
        }
      }}
    >
      {/* Hidden 1-click MP3/WAV attachment input for active song */}
      <input
        ref={quickAudioInputRef}
        type="file"
        accept="audio/*,.mp3,.m4a,.wav,.ogg,.flac,.webm,.aac"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) quickAttachAudio(f);
        }}
      />

      {/* Hidden HTML5 Audio Engine (bound strictly to deckSong so browsing never stops audio) */}
      <audio
        ref={audioRef}
        src={hasPlayingHtmlAudio ? activeDeckAudioUrl : undefined}
        preload="auto"
        onLoadedData={(e) => {
          fulfillPendingAutoPlay(e.currentTarget, { requireCurrentSrcMatch: true });
        }}
        onCanPlay={(e) => {
          const sw = pendingStemSwitchRef.current;
          if (sw && deckSong && sw.songId === deckSong.id) {
            pendingStemSwitchRef.current = null;
            try {
              e.currentTarget.currentTime = sw.sec;
            } catch {
              // ignore
            }
            setCurrentSec(sw.sec);
            if (sw.wasPlaying) {
              attachAudioEngineIfNeeded(e.currentTarget);
              e.currentTarget.play().catch(() => {});
            }
            return;
          }
          fulfillPendingAutoPlay(e.currentTarget, { requireCurrentSrcMatch: true });
        }}
        onPlay={() => {
          reactiveRef.current.resume();
          setIsPlaying(true);
          if (guideVocalsRef.current && hasGuideVocalsActive) {
            try {
              guideVocalsRef.current.currentTime = audioRef.current?.currentTime || 0;
            } catch {
              // ignore
            }
            guideVocalsRef.current.play().catch(() => {});
          }
        }}
        onPause={() => {
          setIsPlaying(false);
          if (guideVocalsRef.current && !guideVocalsRef.current.paused) {
            guideVocalsRef.current.pause();
          }
        }}
        onEnded={handleTrackEnded}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) {
            setDurationSec(d);
            if (deckSong && Math.abs((deckSong.durationSec || 0) - d) > 2) {
              api.updateSong(deckSong.id, { durationSec: d }).catch(() => {});
            }
          }
          const restore = pendingRestoreSecRef.current;
          if (restore && deckSong && restore.songId === deckSong.id) {
            pendingRestoreSecRef.current = null;
            const target = Math.min(restore.sec, Number.isFinite(d) && d > 0 ? d : restore.sec);
            try {
              e.currentTarget.currentTime = target;
            } catch {
              // ignore
            }
            setCurrentSec(target);
          }
        }}
        onError={() => {
          if (hasPlayingHtmlAudio) showToast('Could not play audio file.', 'error');
        }}
      />

      {/* Optional synced Guide Vocals stem (active when blending guide vocals over AI Instrumental) */}
      <audio
        ref={guideVocalsRef}
        src={deckSong?.stems?.vocalsUrl || undefined}
        preload="none"
        style={{ display: 'none' }}
      />

      {/* Full-bleed Living Mood Canvas Background */}
      <MoodStageCanvas
        mood={effectiveMood}
        coverUrl={activeSong?.coverUrl}
        metricsRef={metricsRef}
        sectionIntensity={currentIntensity}
        reducedMotion={Boolean(settings?.reducedMotion)}
        lowEndMode={lowEndMode}
      />

      {/* Top Glass Header Bar */}
      <header className="top-bar">
        <div className="top-left">
          <button
            type="button"
            className={`icon-btn ${sidebarOpen ? 'is-active' : ''}`}
            onClick={() => setSidebarOpen((v) => !v)}
            title="Toggle library"
          >
            <Library size={18} />
          </button>

          <div className="brand-mark">
            <span className="brand-glyph" aria-hidden="true">
              <AudioLines size={17} />
            </span>
            <span className="brand-name">LyricStage</span>
          </div>

          {activeSong && (
            <div className="popover-anchor">
              <button
                type="button"
                className="mood-pill-btn"
                onClick={() => setMoodOpen((v) => !v)}
                title="Change song mood atmosphere"
              >
                <span className="mood-pill-dot" />
                <span>{effectiveMood?.label}</span>
                <ChevronDown size={13} />
              </button>
              <MoodPopover
                open={moodOpen}
                moods={moodPresets}
                currentMood={activeSong.mood || effectiveMood}
                useCoverPalette={settings?.useCoverPalette !== false}
                busy={busyAction === 'mood'}
                onClose={() => setMoodOpen(false)}
                onSelectPreset={handleSelectMoodPreset}
                onUpdateStage={handleUpdateMoodStage}
                onDesignAiMood={handleDesignAiMood}
                onToggleCoverPalette={async (val) => {
                  const updated = await api.saveSettings({ useCoverPalette: val });
                  setSettings(updated);
                }}
              />
            </div>
          )}
        </div>

        {/* Center: View Mode + Lyric Track Pills */}
        {activeSong && (
          <div className="top-center">
            <div className="seg-group" role="tablist" aria-label="Display mode">
              <button
                type="button"
                className={`seg-btn ${viewMode === 'stage' ? 'active' : ''}`}
                onClick={() => setViewMode('stage')}
                title="Full Karaoke Stage (S)"
              >
                <Tv size={13} />
                <span>Karaoke</span>
              </button>
              <button
                type="button"
                className={`seg-btn ${viewMode === 'subtitle' ? 'active' : ''}`}
                onClick={() => setViewMode('subtitle')}
                title="Subtitle Overlay Mode (S)"
              >
                <Captions size={14} />
                <span>Subtitles</span>
              </button>
            </div>

            <div className="seg-group" role="tablist" aria-label="Lyric language track">
              <button
                type="button"
                className={`seg-btn ${primaryTrack === 'original' ? 'active' : ''}`}
                onClick={() => ensureTrack('original')}
                title="Original lyrics (1)"
              >
                Original
              </button>
              <button
                type="button"
                className={`seg-btn ${primaryTrack === 'english' ? 'active' : ''}`}
                onClick={() => ensureTrack('english')}
                disabled={busyAction === 'english'}
                title={isTrackCached(activeSong, 'english') ? 'English translation (saved — click to view) (2)' : 'Generate English translation (2)'}
              >
                {busyAction === 'english' && <Loader2 size={12} className="spin" />}
                <span>English{isTrackCached(activeSong, 'english') ? ' · ✓' : ''}</span>
              </button>
              <button
                type="button"
                className={`seg-btn ${primaryTrack === 'phonetic' ? 'active' : ''}`}
                onClick={() => ensureTrack('phonetic')}
                disabled={busyAction === 'phonetic'}
                title={isTrackCached(activeSong, 'phonetic') ? 'Phonetic English (saved — click to view) (3)' : 'Phonetic English — spelled how the song sounds in any language! (3)'}
              >
                {busyAction === 'phonetic' ? (
                  <Loader2 size={12} className="spin" />
                ) : (
                  <Languages size={13} />
                )}
                <span>Sounds Like{isTrackCached(activeSong, 'phonetic') ? ' · ✓' : ''}</span>
              </button>

              <div className="popover-anchor">
                <button
                  type="button"
                  className={`seg-btn ${secondaryTrack !== 'none' || primaryTrack.startsWith('lang:') ? 'active' : ''}`}
                  onClick={() => setSubMenuOpen((v) => !v)}
                  title="Dual-line sub-lyrics & extra languages"
                >
                  <Globe size={13} />
                  <span>{secondaryTrack !== 'none' ? `+ ${trackLabel(secondaryTrack)}` : 'Dual'}</span>
                  <ChevronDown size={12} />
                </button>

                {subMenuOpen && (
                  <>
                    <div className="popover-backdrop" onClick={() => setSubMenuOpen(false)} />
                    <div className="floating-popover track-popover">
                      <div className="pop-section-label">Secondary Line Underneath</div>
                      {[
                        { k: 'none', label: 'Off (Single line)' },
                        { k: 'original', label: 'Original lyrics' },
                        { k: 'english', label: 'English translation' },
                        { k: 'phonetic', label: 'Phonetic “Sounds Like”' },
                        { k: `lang:${customLangCode}`, label: `${customLangObj.name} translation` },
                      ].map((opt) => (
                        <button
                          key={opt.k}
                          type="button"
                          className={`pop-action-item ${secondaryTrack === opt.k ? 'is-selected' : ''}`}
                          onClick={() => {
                            setSubMenuOpen(false);
                            ensureTrack(opt.k, { setAs: 'secondary' });
                          }}
                        >
                          <span>{opt.label}</span>
                          {secondaryTrack === opt.k && <span className="check-dot" />}
                        </button>
                      ))}

                      <div className="pop-divider" />
                      <div className="pop-section-label">Display Song In Language</div>
                      <div style={{ maxHeight: 190, overflowY: 'auto' }}>
                        {(settings?.languages || [])
                          .filter((l) => l.code !== 'en')
                          .map((l) => {
                            const k = `lang:${l.code}`;
                            const cached = isTrackCached(activeSong, k);
                            return (
                              <button
                                key={k}
                                type="button"
                                className={`pop-action-item ${primaryTrack === k ? 'is-selected' : ''}`}
                                onClick={() => {
                                  setSubMenuOpen(false);
                                  ensureTrack(k, { setAs: 'primary' });
                                }}
                              >
                                <span>
                                  {l.name} ({l.nativeName}){cached ? ' · ✓' : ''}
                                </span>
                                {primaryTrack === k && <span className="check-dot" />}
                              </button>
                            );
                          })}
                      </div>

                      <div className="pop-divider" />
                      <button
                        type="button"
                        className="pop-action-item"
                        onClick={async () => {
                          setSubMenuOpen(false);
                          try {
                            const updated = await api.saveSettings({ defaultLyricTrack: primaryTrack });
                            setSettings(updated);
                            showToast(`Default display language set to ${trackLabel(primaryTrack)}`, 'good');
                          } catch (err) {
                            showToast(err.message || 'Could not save default language.', 'error');
                          }
                        }}
                      >
                        <Globe size={13} />
                        <span>
                          {settings?.defaultLyricTrack === primaryTrack
                            ? `Default language: ${trackLabel(primaryTrack)} ✓`
                            : `Always open songs in ${trackLabel(primaryTrack)}`}
                        </span>
                      </button>

                      {primaryTrack !== 'original' && (
                        <>
                          <div className="pop-divider" />
                          <button
                            type="button"
                            className="pop-action-item"
                            onClick={() => {
                              setSubMenuOpen(false);
                              ensureTrack(primaryTrack, { force: true, setAs: 'primary' });
                            }}
                          >
                            <RefreshCw size={13} />
                            <span>Regenerate {trackLabel(primaryTrack)}</span>
                          </button>
                        </>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        <div className="top-right">
          <button
            type="button"
            className="icon-btn"
            onClick={() => setPaletteOpen(true)}
            title="Universal search & commands (Ctrl+K)"
          >
            <Search size={16} />
          </button>

          {activeSong && (
            <>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setInsightsOpen(true)}
                title="AI Song Meaning, Tips & Vocabulary"
              >
                <BookOpen size={16} />
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setPosterOpen(true)}
                title="Export HD Lyric Quote Poster (PNG)"
              >
                <ImageIcon size={16} />
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setVideoExportOpen(true)}
                title="Export Karaoke Lyric Video (9:16 Reels / 16:9 YouTube MP4)"
              >
                <Film size={16} />
              </button>
              {hasViewedHtmlAudio && (
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => {
                    if (audioRef.current && !audioRef.current.paused) audioRef.current.pause();
                    setRecordOpen(true);
                  }}
                  title="Sing & Record Cover (with Mic Latency Calibration)"
                >
                  <Radio size={16} />
                </button>
              )}
            </>
          )}

          <button
            type="button"
            className="icon-btn"
            onClick={() => setStatsOpen(true)}
            title="Listening Stats, Wrapped & Library Health"
          >
            <BarChart3 size={16} />
          </button>

          <button
            type="button"
            className={`icon-btn ${lowEndMode ? 'is-active low-end-toggle-on' : ''}`}
            onClick={toggleLowEndMode}
            title={
              lowEndMode
                ? 'Low-End PC Mode is ON (Ultra-Light) — click to restore full studio visuals'
                : 'Enable Low-End PC Mode (Ultra-Light, zero lag on low-spec laptops)'
            }
          >
            <Zap size={16} />
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={() => setTvCastOpen(true)}
            title="Party / TV Cast Mode (Full-Screen LAN Lyric Stage)"
          >
            <Tv size={16} />
          </button>

          <button
            type="button"
            className="btn-accent btn-sm add-song-btn"
            onClick={() => {
              setDroppedFile(null);
              setAddOpen(true);
            }}
          >
            <Plus size={15} />
            <span>Add Song</span>
          </button>

          {activeSong && (
            <button
              type="button"
              className="icon-btn"
              onClick={openMiniLyrics}
              title="Pop-out always-on-top Mini Lyrics window"
            >
              <PictureInPicture2 size={17} />
            </button>
          )}

          {(updateInfo?.hasUpdate || updateInfo?.downloadState?.status === 'ready') && (
            <button
              type="button"
              className="btn-accent btn-xs"
              onClick={() => setSettingsOpen(true)}
              title={
                updateInfo?.downloadState?.status === 'ready'
                  ? `Update ${updateInfo.downloadState.tag || updateInfo.latestTag} downloaded & ready — click to install!`
                  : updateInfo?.downloadState?.label || `Update available: ${updateInfo.latestTag}`
              }
            >
              <RefreshCw
                size={12}
                className={updateInfo?.downloadState?.status === 'downloading' ? 'spin' : ''}
              />
              <span>
                {updateInfo?.downloadState?.status === 'ready'
                  ? `Install Update ${updateInfo.downloadState.tag || updateInfo.latestTag}`
                  : updateInfo?.downloadState?.status === 'downloading'
                    ? `Downloading ${Math.round((updateInfo.downloadState.progress || 0) * 100)}%`
                    : `Update ${updateInfo.latestTag}`}
              </span>
            </button>
          )}

          <button
            type="button"
            className={`icon-btn ${settings && !settings.hasApiKey ? 'needs-key' : ''}`}
            onClick={() => setSettingsOpen(true)}
            title={updateInfo?.hasUpdate ? `Update available (${updateInfo.latestTag})` : 'Settings & Gemini API Key'}
          >
            <Settings size={17} />
          </button>
        </div>
      </header>

      {/* Middle Workspace: Collapsible Library + Main Stage */}
      <div className="workspace-body">
        <LibrarySidebar
          open={sidebarOpen}
          songs={songs}
          playlists={playlists}
          activePlaylistId={activePlaylistId}
          activeSongId={activeSong?.id}
          playingSongId={deckSong?.id}
          isPlaying={isPlaying}
          onClose={() => setSidebarOpen(false)}
          onSelectSong={selectSongById}
          onPlaySong={(id, visibleIds) =>
            playSongById(id, {
              queueContextIds:
                Array.isArray(visibleIds) && (visibleIds.length > 1 || Boolean(activePlaylistId))
                  ? visibleIds
                  : null,
            })
          }
          onDeleteSong={handleDeleteSong}
          onToggleFavorite={handleToggleFavorite}
          onEnqueueSong={handleEnqueueSong}
          onSelectPlaylist={setActivePlaylistId}
          onCreatePlaylist={handleCreatePlaylist}
          onDeletePlaylist={handleDeletePlaylist}
          onToggleSongPlaylist={handleToggleSongPlaylist}
          onReorderPlaylist={handleReorderPlaylist}
          onBatchAddToPlaylist={handleBatchAddToPlaylist}
          onBatchDeleteSongs={handleBatchDeleteSongs}
          onBatchEnqueue={handleBatchEnqueue}
          onOpenAdd={() => {
            setDroppedFile(null);
            setAddOpen(true);
          }}
        />

        <main className="main-stage-wrap">
          {loadingInit ? (
            <div className="welcome-hero">
              <Loader2 size={28} className="spin" />
              <p>Warming up the stage…</p>
            </div>
          ) : activeSong ? (
            <KaraokeStage
              song={activeSong}
              mood={effectiveMood}
              viewMode={viewMode}
              stageDisplayMode={stageDisplayMode}
              onStageDisplayModeChange={handleStageDisplayModeChange}
              focusMode={focusMode}
              primaryTrack={primaryTrack}
              secondaryTrack={secondaryTrack}
              subtitleBackdrop={settings?.subtitleBackdrop || 'subtle'}
              fontScale={settings?.fontScale || 1.0}
              nowMs={isViewingPlaying ? deckNowMs : 0}
              activeIdx={isViewingPlaying ? deckActiveIdx : -1}
              nextIdx={isViewingPlaying ? deckNextIdx : -1}
              isPlaying={isViewingPlaying ? isPlaying : false}
              isViewingPlaying={isViewingPlaying}
              hasAudio={hasViewedHtmlAudio}
              audioCadenceMap={audioCadenceMap}
              metricsRef={metricsRef}
              videoSlotRef={videoSlotRef}
              ytOverlayHost={isPlayingYouTube && isViewingPlaying ? ytOverlayHost : null}
              busyAction={busyAction}
              tapSync={tapSync}
              lowEndMode={lowEndMode}
              onPlayThisSong={() => playSongById(activeSong.id)}
              onSeekMs={handleStageSeekMs}
              onRunAiSync={() => runAiSync(activeSong, { forceAi: true })}
              onGenerateNotes={() => handleGenerateNotes(activeSong)}
              onDownloadYtAudio={() => downloadYtAudio(activeSong)}
              onAttachAudio={openQuickAudioPicker}
              onOpenEdit={() => setEditOpen(true)}
              onOpenMood={() => setMoodOpen(true)}
              onTapStamp={stampTapLine}
              onTapUndo={undoTapLine}
              onTapSave={saveTapSync}
              onTapCancel={() => setTapSync({ active: false, nextIndex: 0, stamps: [] })}
              onBackdropChange={async (b) => {
                const updated = await api.saveSettings({ subtitleBackdrop: b });
                setSettings(updated);
              }}
              onFontScaleChange={async (sc) => {
                setSettings((prev) => (prev ? { ...prev, fontScale: sc } : prev));
                api.saveSettings({ fontScale: sc }).catch(() => {});
              }}
              onLoopSection={(startSec, endSec, label) => {
                if (!activeSong) return;
                const offsetSec = (activeSong.syncOffsetMs || 0) / 1000;
                const a = Math.max(0, startSec + offsetSec);
                const b = Math.max(a + 1.0, endSec + offsetSec);
                if (!isViewingPlaying) {
                  playSongById(activeSong.id, { startSec: a, resetTrack: false });
                } else {
                  seekToSec(a);
                  if (!isPlaying) togglePlay();
                }
                setLoopA(a);
                setLoopB(b);
                showToast(`Looping ${label || 'section'}!`, 'good', 2400);
              }}
              onTogglePinCue={async (cueId) => {
                if (!activeSong) return;
                const cur = Array.isArray(activeSong.pinnedCueIds) ? activeSong.pinnedCueIds : [];
                const next = cur.includes(cueId) ? cur.filter((x) => x !== cueId) : [...cur, cueId];
                applyUpdatedSong({ ...activeSong, pinnedCueIds: next });
                try {
                  const { song: saved } = await api.updateSong(activeSong.id, { pinnedCueIds: next });
                  applyUpdatedSong(saved);
                } catch {
                  // keep optimistic state
                }
              }}
              onCopyLyric={(text) => {
                navigator.clipboard?.writeText(text).then(
                  () => showToast('Lyric line copied!', 'good', 1600),
                  () => showToast('Could not copy lyric line.', 'error', 2000)
                );
              }}
              onOpenPosterWithPinned={(ids) => {
                setPosterInitialCueIds(ids.slice(0, 4));
                setPosterOpen(true);
              }}
            />
          ) : (
            <div className="welcome-hero">
              <div className="welcome-badge">
                <Sparkles size={14} />
                Mood-Adaptive PC Karaoke
              </div>
              <h1 className="welcome-title">Every song gets its own atmosphere.</h1>
              <p className="welcome-copy">
                Works 100% locally out of the box — no account required. Drop local MP3s (auto-fetched synced lyrics via ID3 &amp; LRCLIB), paste a YouTube or Suno link, or pair with your Android phone in Settings.
              </p>
              <div className="welcome-cards">
                <button type="button" className="welcome-card" onClick={() => setAddOpen(true)}>
                  <Link2 size={22} />
                  <strong>Suno AI Link</strong>
                  <span>Auto-extract cover, audio, tags &amp; lyrics</span>
                </button>
                <button type="button" className="welcome-card" onClick={() => setAddOpen(true)}>
                  <Youtube size={22} />
                  <strong>YouTube Video</strong>
                  <span>Offline MP3, English &amp; phonetic subtitles</span>
                </button>
                <button type="button" className="welcome-card" onClick={() => setAddOpen(true)}>
                  <FileText size={22} />
                  <strong>Local MP3 / Lyrics</strong>
                  <span>Auto-fetch synced LRCLIB &amp; ID3 lyrics</span>
                </button>
                <button type="button" className="welcome-card" onClick={() => setSettingsOpen(true)}>
                  <Settings size={22} />
                  <strong>Pair Phone &amp; Sync</strong>
                  <span>Optional Wi-Fi sync, Cloud DB, or AI key</span>
                </button>
              </div>
            </div>
          )}
        </main>

        {/* Single persistent non-reparented YouTube video surface (never reloads when browsing songs!) */}
        {isPlayingYouTube && (
          <div ref={ytLayerRef} className="yt-persist-frame is-bg">
            {youtubeNode}
            <div ref={setYtOverlayHost} className="yt-persist-overlay" />
          </div>
        )}
      </div>

      {/* Bottom Floating Media Player Dock (THE single sound & transport control surface) */}
      <PlayerDock
        song={deckSong}
        isPlaying={isPlaying}
        isViewingOther={isViewingOther}
        isSilentTimer={isPlayingBpmOnly}
        currentSec={currentSec}
        durationSec={durationSec}
        volume={volume}
        muted={muted}
        playbackRate={playbackRate}
        focusMode={focusMode}
        isFullscreen={isFullscreen}
        primaryTrack={primaryTrack}
        secondaryTrack={secondaryTrack}
        busyAction={busyAction}
        tapSyncActive={tapSync.active}
        canPrev={
          currentSec > 4 ||
          Boolean(getPrevQueueId(playbackQueue, { repeatAll: repeatMode === 'all' }))
        }
        canNext={Boolean(getNextQueueId(playbackQueue, { repeatAll: repeatMode === 'all' }))}
        shuffle={shuffle}
        repeatMode={repeatMode}
        loopA={loopA}
        loopB={loopB}
        studioActive={studioActive}
        queueCount={upcomingQueueItems.length}
        sleepTimerMode={sleepTimerMode}
        sleepTimerLabel={sleepTimerLabel}
        onSetSleepTimer={handleSetSleepTimer}
        onTogglePlay={togglePlay}
        onSeekSec={seekToSec}
        onSkipSec={skipSec}
        onPrev={handlePrevSong}
        onNext={() => handleNextSong(isPlaying)}
        onToggleShuffle={handleToggleShuffle}
        onCycleRepeat={cycleRepeat}
        onVolumeChange={(v) => {
          setVolume(v);
          if (v > 0 && muted) setMuted(false);
        }}
        onToggleMute={() => setMuted((m) => !m)}
        onPlaybackRateChange={setPlaybackRate}
        onToggleFavorite={() =>
          deckSong && handleToggleFavorite(deckSong.id, !deckSong.favorite)
        }
        onAdjustOffset={adjustOffset}
        onResetOffset={resetOffset}
        onStartTapSync={startTapSync}
        onRunAiSync={(opts) => runAiSync(deckSong, opts)}
        onGenerateNotes={() => handleGenerateNotes(deckSong)}
        onOpenRescanStudio={() => setStatsOpen(true)}
        onAttachAudio={() => {
          if (deckSong && activeSong?.id !== deckSong.id) setActiveSong(deckSong);
          openQuickAudioPicker();
        }}
        onImportSubtitles={(f) => handleImportSubtitles(f, deckSong)}
        onOpenEdit={() => {
          if (deckSong && activeSong?.id !== deckSong.id) setActiveSong(deckSong);
          setEditOpen(true);
        }}
        onOpenVideoExport={() => {
          if (deckSong && activeSong?.id !== deckSong.id) setActiveSong(deckSong);
          setVideoExportOpen(true);
        }}
        onOpenStudio={() => setStudioOpen((v) => !v)}
        onOpenQueue={() => setQueueOpen((v) => !v)}
        onToggleFocus={() => setFocusMode((f) => !f)}
        onToggleFullscreen={toggleFullscreen}
        onFocusPlayingSong={() => {
          if (playingSong) setActiveSong(playingSong);
        }}
      />

      {/* Global Drag-Drop Audio Overlay */}
      {dragOver && (
        <div className="drop-overlay">
          <div className="drop-overlay-box">
            <AudioLines size={38} />
            <strong>
              {activeSong && !hasViewedHtmlAudio && !isViewedYouTube && !addOpen
                ? `Drop audio to attach to “${activeSong.title}”`
                : 'Drop audio file to add a karaoke track'}
            </strong>
            <span>
              {activeSong && !hasViewedHtmlAudio && !isViewedYouTube && !addOpen
                ? 'Automatically unlocks audio playback, live FFT visuals & AI word-sync'
                : 'MP3, M4A, WAV, OGG, FLAC, WebM'}
            </span>
          </div>
        </div>
      )}

      {/* Floating Status Toast */}
      {toast && (
        <div className={`toast toast-${toast.kind}`} role="status">
          {busyAction && toast.kind === 'info' && <Loader2 size={14} className="spin" />}
          <span>{toast.message}</span>
        </div>
      )}

      {/* Modals */}
      <AddSongModal
        open={addOpen}
        initialAudioFile={droppedFile}
        hasApiKey={Boolean(settings?.hasApiKey)}
        onClose={() => {
          setAddOpen(false);
          setDroppedFile(null);
        }}
        onImported={handleSongImported}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <SettingsModal
        open={settingsOpen}
        settings={settings}
        updateInfo={updateInfo}
        onClose={() => setSettingsOpen(false)}
        onSaved={(updated) => {
          setSettings(updated);
          if (activeSong) {
            setPrimaryTrack(resolvePreferredTrack(activeSong, updated));
          }
        }}
        onUpdateChecked={(info) => setUpdateInfo(info)}
        onOpenStats={() => setStatsOpen(true)}
        onOpenLogin={() => {
          setSettingsOpen(false);
          setAuthSyncEvent(null);
          setLoginOpen(true);
          api.getAuthStatus(true).then((ast) => ast?.ok && setAuthStatus(ast)).catch(() => {});
        }}
        onLibraryRestored={(res) => {
          if (res?.songs) setSongs(res.songs);
          if (res?.playlists) setPlaylists(res.playlists);
        }}
      />

      <LoginGate
        open={loginOpen}
        authStatus={authStatus}
        syncEvent={authSyncEvent}
        canDismiss={true}
        onClose={() => {
          setLoginOpen(false);
          setAuthSyncEvent(null);
        }}
        onSignedIn={(res) => {
          if (res?.settings) setSettings(res.settings);
          if (res?.songs) setSongs(res.songs);
          if (res?.playlists) setPlaylists(res.playlists);
          api.getAuthStatus(false).then((ast) => ast?.ok && setAuthStatus(ast)).catch(() => {});
        }}
      />

      <EditSongModal
        open={editOpen}
        song={activeSong}
        onClose={() => setEditOpen(false)}
        onUpdated={async (updated) => {
          applyUpdatedSong(updated);
          await refreshLibrary();
          showToast('Track updated!', 'good');
        }}
      />

      <AudioStudioDrawer
        open={studioOpen}
        song={deckSong}
        hasHtmlAudio={hasPlayingHtmlAudio}
        stemsStatus={stemsStatus}
        stemJob={deckSong?.id ? stemJobs[deckSong.id] || null : null}
        stemMode={stemMode}
        stemGuideLevel={stemGuideLevel}
        vocalRemoval={vocalRemoval}
        eqGains={eqGains}
        eqPreset={eqPreset}
        reverbMix={reverbMix}
        stereoWidth={stereoWidth}
        loudnessNorm={loudnessNorm}
        crossfadeSec={crossfadeSec}
        smartSilenceTrim={smartSilenceTrim}
        pitchSemitones={pitchSemitones}
        loopA={loopA}
        loopB={loopB}
        currentSec={currentSec}
        onClose={() => setStudioOpen(false)}
        onStemModeChange={handleStemModeChange}
        onStemGuideLevelChange={setStemGuideLevel}
        onSeparateStems={handleSeparateStems}
        onDeleteStems={handleDeleteStems}
        onRefreshStemsStatus={refreshStemsStatus}
        onOpenRecordStudio={() => {
          if (audioRef.current && !audioRef.current.paused) audioRef.current.pause();
          setRecordOpen(true);
        }}
        onVocalRemovalChange={setVocalRemoval}
        onEqBandChange={(idx, val) => {
          setEqPreset('custom');
          setEqGains((prev) => prev.map((g, i) => (i === idx ? val : g)));
        }}
        onSelectEqPreset={(id) => {
          if (EQ_PRESETS[id]) {
            setEqPreset(id);
            setEqGains([...EQ_PRESETS[id].gains]);
          }
        }}
        onReverbChange={setReverbMix}
        onStereoWidthChange={setStereoWidth}
        onLoudnessNormChange={setLoudnessNorm}
        onCrossfadeChange={setCrossfadeSec}
        onSmartSilenceTrimChange={setSmartSilenceTrim}
        onPitchChange={setPitchSemitones}
        onSetLoopA={(sec) => {
          setLoopA(sec);
          if (loopB !== null && loopB <= sec) setLoopB(null);
        }}
        onSetLoopB={(sec) => {
          if (loopA !== null && sec > loopA + 0.3) setLoopB(sec);
        }}
        onClearLoop={() => {
          setLoopA(null);
          setLoopB(null);
        }}
        onResetAll={() => {
          if (stemMode !== 'original') handleStemModeChange('original');
          setStemGuideLevel(0);
          setVocalRemoval(0);
          setEqPreset('flat');
          setEqGains([0, 0, 0, 0, 0]);
          setReverbMix(0);
          setStereoWidth(1.0);
          setLoudnessNorm(false);
          setCrossfadeSec(0);
          setSmartSilenceTrim(false);
          setPitchSemitones(0);
          setLoopA(null);
          setLoopB(null);
          showToast('Audio Studio reset to Flat', 'info', 1400);
        }}
      />

      <QueuePanel
        open={queueOpen}
        activeSong={deckSong}
        songs={songs}
        upcomingItems={upcomingQueueItems}
        shuffle={shuffle}
        repeatMode={repeatMode}
        autoDj={autoDj}
        onClose={() => setQueueOpen(false)}
        onJumpQueue={(qIdx) => {
          const { state: nextQ, songId } = jumpQueueToIndex(playbackQueueRef.current, qIdx);
          if (songId) {
            commitQueue(nextQ);
            playSongById(songId);
          }
        }}
        onMoveQueue={(from, to) => commitQueue((prev) => moveQueueItem(prev, from, to))}
        onRemoveQueue={(idx) => commitQueue((prev) => removeQueueAt(prev, idx))}
        onClearQueue={() => commitQueue((prev) => clearUpcomingQueue(prev))}
        onToggleShuffle={handleToggleShuffle}
        onCycleRepeat={cycleRepeat}
        onToggleAutoDj={() => {
          setAutoDj((v) => {
            const next = !v;
            showToast(
              next ? 'Auto-DJ Radio ON — matching songs will queue automatically!' : 'Auto-DJ Radio OFF',
              'info',
              2200
            );
            return next;
          });
        }}
        onFillQueueFromLibrary={() => {
          const seed = activeContextIds;
          commitQueue((prev) =>
            replaceQueue(prev, seed, {
              startId: deckSong?.id || seed[0] || null,
              shuffle: shuffleRef.current,
            })
          );
          showToast(`Queued ${Math.max(0, seed.length - (deckSong ? 1 : 0))} upcoming tracks`, 'info', 1600);
        }}
      />

      <InsightsModal
        open={insightsOpen}
        song={activeSong}
        hasApiKey={Boolean(settings?.hasApiKey)}
        onClose={() => setInsightsOpen(false)}
        onSongUpdated={(updated) => {
          applyUpdatedSong(updated);
          refreshLibrary();
        }}
        onOpenSettings={() => {
          setInsightsOpen(false);
          setSettingsOpen(true);
        }}
      />

      <PosterModal
        open={posterOpen}
        song={activeSong}
        mood={effectiveMood}
        activeIdx={isViewingPlaying ? deckActiveIdx : 0}
        primaryTrack={primaryTrack}
        secondaryTrack={secondaryTrack}
        initialSelectedIds={posterInitialCueIds}
        onClose={() => {
          setPosterOpen(false);
          setPosterInitialCueIds(null);
        }}
      />

      <RecordStudioModal
        open={recordOpen}
        song={activeSong || deckSong}
        primaryTrack={primaryTrack}
        secondaryTrack={secondaryTrack}
        initialStartSec={isViewingPlaying ? currentSec : 0}
        onClose={() => setRecordOpen(false)}
        onNotify={showToast}
      />

      <VideoExportModal
        open={videoExportOpen}
        song={activeSong || deckSong}
        mood={effectiveMood}
        primaryTrack={primaryTrack}
        secondaryTrack={secondaryTrack}
        loopA={loopA}
        loopB={loopB}
        progressEvent={videoExportProgress}
        onClose={() => setVideoExportOpen(false)}
        onNotify={showToast}
      />

      <TvCastModal
        open={tvCastOpen}
        onClose={() => setTvCastOpen(false)}
        onNotify={showToast}
      />

      <StatsModal
        open={statsOpen}
        settings={settings}
        rescanProgress={rescanProgress}
        onClose={() => setStatsOpen(false)}
        onPlaySong={(id) => playSongById(id)}
        onDeleteSong={handleDeleteSong}
        onLibraryChanged={refreshLibrary}
        onSettingsSaved={(updated) => setSettings(updated)}
        onNotify={showToast}
      />

      <CommandPalette
        open={paletteOpen}
        songs={songs}
        hasActiveSong={Boolean(activeSong)}
        onClose={() => setPaletteOpen(false)}
        onSelectSong={selectSongById}
        onJumpToLyric={handleJumpToLyric}
        onAction={handlePaletteAction}
      />
    </div>
  );
}
