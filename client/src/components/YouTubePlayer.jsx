import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';

let ytApiPromise = null;

function loadYouTubeApi() {
  if (typeof window === 'undefined') return Promise.reject(new Error('No window'));
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prev === 'function') prev();
      resolve(window.YT);
    };
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    tag.async = true;
    tag.onerror = () => {
      ytApiPromise = null;
      reject(new Error('Could not load YouTube IFrame API.'));
    };
    document.head.appendChild(tag);
  });
  return ytApiPromise;
}

/**
 * Aggressively disables YouTube's own built-in CC/subtitle overlay even when
 * the viewer's browser/YouTube account has captions enabled by default.
 */
function stripNativeYouTubeCaptions(target) {
  if (!target) return;
  try {
    target.unloadModule?.('captions');
    target.unloadModule?.('cc');
    target.setOption?.('captions', 'track', {});
    target.setOption?.('cc', 'track', {});
  } catch {
    // ignore if caption module isn't mounted for this video
  }
}

function lockIframeNonInteractive(target) {
  try {
    const iframe = target?.getIframe?.();
    if (!iframe) return;
    iframe.setAttribute('tabindex', '-1');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.pointerEvents = 'none';
  } catch {
    // ignore
  }
}

/**
 * Pure, chrome-free, non-interactive YouTube video surface.
 * - Zero YouTube controls, logo, title bar, annotations, captions, pause shelf, or hover overlays.
 * - Controlled exclusively via the imperative ref wired to LyricStage's bottom PlayerDock.
 */
const YouTubePlayer = forwardRef(function YouTubePlayer(
  {
    videoId,
    coverUrl = '',
    initialVolume = 0.9,
    initialMuted = false,
    initialPlaybackRate = 1,
    onPlayStateChange,
    onDuration,
    onError,
    className = '',
  },
  ref
) {
  const hostRef = useRef(null);
  const playerRef = useRef(null);
  const mountedRef = useRef(true);
  const readyRef = useRef(false);
  const loadedIdRef = useRef('');
  const videoIdRef = useRef(videoId);
  videoIdRef.current = videoId;
  const pendingPlayRef = useRef(false);
  const pendingSeekRef = useRef(null);
  const revealTimerRef = useRef(null);
  const wasPlayingRef = useRef(false);
  const audioPrefsRef = useRef({
    volume: initialVolume,
    muted: initialMuted,
    playbackRate: initialPlaybackRate,
  });
  audioPrefsRef.current = {
    volume: initialVolume,
    muted: initialMuted,
    playbackRate: initialPlaybackRate,
  };

  const [embedError, setEmbedError] = useState(null);
  // Keep clean borderless cover visible whenever unstarted / paused / ended so YouTube's
  // center play icon, pause dim, and "More videos" shelf NEVER appear.
  const [videoRevealed, setVideoRevealed] = useState(false);

  const callbacksRef = useRef({ onPlayStateChange, onDuration, onError });
  callbacksRef.current = { onPlayStateChange, onDuration, onError };

  useImperativeHandle(ref, () => ({
    play() {
      if (readyRef.current && loadedIdRef.current === videoIdRef.current && playerRef.current?.playVideo) {
        pendingPlayRef.current = false;
        playerRef.current.playVideo();
      } else {
        pendingPlayRef.current = true;
      }
    },
    pause() {
      pendingPlayRef.current = false;
      clearTimeout(revealTimerRef.current);
      wasPlayingRef.current = false;
      setVideoRevealed(false);
      if (readyRef.current && playerRef.current?.pauseVideo) {
        playerRef.current.pauseVideo();
      }
    },
    seekTo(sec) {
      const targetSec = Math.max(0, sec);
      if (readyRef.current && loadedIdRef.current === videoIdRef.current && playerRef.current?.seekTo) {
        pendingSeekRef.current = null;
        playerRef.current.seekTo(targetSec, true);
      } else {
        pendingSeekRef.current = targetSec;
      }
    },
    setVolume(v01) {
      audioPrefsRef.current.volume = v01;
      if (readyRef.current && playerRef.current?.setVolume) {
        playerRef.current.setVolume(Math.round(Math.max(0, Math.min(1, v01)) * 100));
      }
    },
    setMuted(muted) {
      audioPrefsRef.current.muted = muted;
      if (!readyRef.current || !playerRef.current) return;
      if (muted) playerRef.current.mute?.();
      else playerRef.current.unMute?.();
    },
    setPlaybackRate(rate) {
      audioPrefsRef.current.playbackRate = rate;
      if (readyRef.current && playerRef.current?.setPlaybackRate) {
        playerRef.current.setPlaybackRate(rate);
      }
    },
    getCurrentTime() {
      if (readyRef.current && typeof playerRef.current?.getCurrentTime === 'function') {
        return playerRef.current.getCurrentTime() || 0;
      }
      return 0;
    },
    getDuration() {
      if (readyRef.current && typeof playerRef.current?.getDuration === 'function') {
        return playerRef.current.getDuration() || 0;
      }
      return 0;
    },
    isPlaying() {
      if (readyRef.current && typeof playerRef.current?.getPlayerState === 'function') {
        return playerRef.current.getPlayerState() === 1;
      }
      return false;
    },
  }));

  useEffect(() => {
    let cancelled = false;
    clearTimeout(revealTimerRef.current);
    setEmbedError(null);
    setVideoRevealed(false);
    wasPlayingRef.current = false;
    pendingPlayRef.current = false;
    pendingSeekRef.current = null;

    if (!videoId) return;

    loadYouTubeApi()
      .then((YT) => {
        if (cancelled || !hostRef.current) return;

        if (playerRef.current && readyRef.current) {
          if (loadedIdRef.current !== videoId) {
            loadedIdRef.current = videoId;
            const startSeconds = pendingSeekRef.current ?? 0;
            const shouldPlay = pendingPlayRef.current;
            pendingSeekRef.current = null;
            pendingPlayRef.current = false;
            if (shouldPlay) {
              playerRef.current.loadVideoById?.({ videoId, startSeconds });
            } else {
              playerRef.current.cueVideoById?.({ videoId, startSeconds });
            }
            stripNativeYouTubeCaptions(playerRef.current);
            lockIframeNonInteractive(playerRef.current);
          }
          return;
        }

        hostRef.current.innerHTML = '';
        const mount = document.createElement('div');
        hostRef.current.appendChild(mount);
        loadedIdRef.current = videoId;

        playerRef.current = new YT.Player(mount, {
          videoId,
          width: '100%',
          height: '100%',
          playerVars: {
            autoplay: 0,
            controls: 0,
            disablekb: 1,
            fs: 0,
            rel: 0,
            modestbranding: 1,
            playsinline: 1,
            iv_load_policy: 3,
            cc_load_policy: 0,
            enablejsapi: 1,
            origin: window.location.origin,
          },
          events: {
            onReady: (e) => {
              if (!mountedRef.current) return;
              readyRef.current = true;
              const target = e.target;
              lockIframeNonInteractive(target);
              stripNativeYouTubeCaptions(target);

              // Apply bottom-dock audio settings immediately once player is ready
              const prefs = audioPrefsRef.current;
              target.setVolume?.(Math.round(Math.max(0, Math.min(1, prefs.volume)) * 100));
              if (prefs.muted) target.mute?.();
              else target.unMute?.();
              if (prefs.playbackRate && prefs.playbackRate !== 1) {
                target.setPlaybackRate?.(prefs.playbackRate);
              }

              const d = target.getDuration?.();
              if (d && d > 0) callbacksRef.current.onDuration?.(d);

              if (pendingSeekRef.current !== null) {
                target.seekTo?.(pendingSeekRef.current, true);
                pendingSeekRef.current = null;
              }
              if (pendingPlayRef.current) {
                pendingPlayRef.current = false;
                target.playVideo?.();
              }
            },
            onApiChange: (e) => {
              if (!mountedRef.current) return;
              stripNativeYouTubeCaptions(e.target);
              lockIframeNonInteractive(e.target);
            },
            onStateChange: (e) => {
              if (!mountedRef.current) return;
              const st = e.data;
              stripNativeYouTubeCaptions(e.target);

              if (st === 1) {
                // PLAYING — reveal raw video after YouTube's brief center ripple clears
                const d = e.target.getDuration?.();
                if (d && d > 0) callbacksRef.current.onDuration?.(d);
                callbacksRef.current.onPlayStateChange?.(true, false);
                clearTimeout(revealTimerRef.current);
                if (wasPlayingRef.current) {
                  setVideoRevealed(true);
                } else {
                  revealTimerRef.current = setTimeout(() => {
                    if (mountedRef.current) {
                      wasPlayingRef.current = true;
                      setVideoRevealed(true);
                    }
                  }, 280);
                }
              } else if (st === 2 || st === 5 || st === -1) {
                // PAUSED / CUED / UNSTARTED — hide all YouTube pause/play chrome behind clean cover
                clearTimeout(revealTimerRef.current);
                wasPlayingRef.current = false;
                setVideoRevealed(false);
                if (st === 2 || st === 5) {
                  callbacksRef.current.onPlayStateChange?.(false, false);
                }
              } else if (st === 0) {
                // ENDED — hide YouTube suggested-videos wall behind clean cover
                clearTimeout(revealTimerRef.current);
                wasPlayingRef.current = false;
                setVideoRevealed(false);
                callbacksRef.current.onPlayStateChange?.(false, true);
              }
              // Note: st === 3 (BUFFERING while scrubbing) keeps current reveal state smoothly
            },
            onError: (e) => {
              if (!mountedRef.current) return;
              clearTimeout(revealTimerRef.current);
              setVideoRevealed(false);
              const code = e.data;
              const msg =
                code === 101 || code === 150 || code === 153
                  ? 'The uploader disabled embedded playback for this video. Attach a local audio file to play inside LyricStage.'
                  : `YouTube player error (${code}).`;
              setEmbedError(msg);
              callbacksRef.current.onError?.(msg);
            },
          },
        });
      })
      .catch((err) => {
        if (!cancelled) setEmbedError(err?.message || 'YouTube player unavailable offline.');
      });

    return () => {
      cancelled = true;
      clearTimeout(revealTimerRef.current);
    };
  }, [videoId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(revealTimerRef.current);
      readyRef.current = false;
      try {
        playerRef.current?.destroy?.();
      } catch {
        // ignore
      }
      playerRef.current = null;
    };
  }, []);

  const posterSrc = coverUrl || (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : '');

  return (
    <div
      className={`yt-frame-wrap ${videoRevealed ? 'is-revealed' : 'is-veiled'} ${className}`}
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* Overscanned vertically into YouTube's letterbox bars: 0% crop on 16:9 video, 100% clips YouTube title & watermark */}
      <div ref={hostRef} className="yt-frame-host" aria-hidden="true" />

      {/* Clean borderless poster shown while unstarted/paused/ended — hides YouTube play button & "More videos" shelf */}
      <div className="yt-clean-veil" aria-hidden="true">
        {posterSrc && <img src={posterSrc} alt="" draggable={false} />}
      </div>

      {/* Full transparent interaction shield — hovering, gliding, clicking, or right-clicking does NOTHING */}
      <div
        className="yt-glass-shield"
        aria-hidden="true"
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onDoubleClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onContextMenu={(e) => e.preventDefault()}
      />

      {embedError && (
        <div className="yt-embed-error">
          <p>{embedError}</p>
        </div>
      )}
    </div>
  );
});

export default YouTubePlayer;
