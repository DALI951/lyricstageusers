import 'dart:async';
import 'dart:convert';
import 'dart:math';
import 'package:audio_session/audio_session.dart';
import 'package:flutter/foundation.dart';
import 'package:just_audio/just_audio.dart';
import 'package:audio_service/audio_service.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../models/song.dart';
import 'auto_dj.dart';
import 'library_repo.dart';
import 'media_importer.dart';
import 'media_session.dart';
import 'playback_queue.dart';
import 'sync_manager.dart';

enum RepeatModeKind { off, all, one }

enum SleepTimerMode { off, timed, endOfTrack }

/// Imperative hook attached by the single persistent chrome-free YouTube WebView.
class YouTubeBridge {
  Future<void> Function()? play;
  Future<void> Function()? pause;
  Future<void> Function(double sec)? seekTo;
  Future<void> Function(double v01)? setVolume;
  Future<void> Function(bool muted)? setMuted;
  Future<void> Function(double rate)? setPlaybackRate;
}

/// Single global music player & karaoke clock engine.
/// Splits `viewedSong` from `playingSong` so browsing other tracks NEVER stops
/// the currently playing song — playback only stops when paused or another song starts!
class PlayerController extends ChangeNotifier {
  final LibraryRepository repo;
  final SyncManager? sync;
  final AudioPlayer _audio;

  /// False when the player belongs to the media session: we must not dispose
  /// it, the notification / lock screen keep using it.
  final bool _ownsAudio;
  final LyricStageAudioHandler? session;

  /// Last `playing` flag sent to the media session, so every play/pause change
  /// (including track end, errors and the stall watchdog) reaches the
  /// notification without spamming it on every 55 ms clock tick.
  bool? _publishedPlaying;
  final YouTubeBridge ytBridge = YouTubeBridge();

  /// True when we paused because another app took audio focus, so we know it is
  /// safe to resume when the focus comes back (a call, a voice note, Maps...).
  bool _resumeAfterInterruption = false;
  double? _volumeBeforeDuck;

  // Stall watchdog: "the song just stopped for no reason" used to be invisible.
  double _watchPos = -1;
  DateTime _watchAt = DateTime.now();
  int _watchRecoveries = 0;

  Timer? _clockTimer;
  DateTime _lastTick = DateTime.now();

  String? _viewedSongId;
  String? _playingSongId;
  String? _playRecordedForId;

  /// Explicit playback queue.
  ///
  /// "Next" must NEVER be derived from `repo.songs` indexes: that list is
  /// re-sorted by `updatedAt` while you listen, so the playing song keeps
  /// jumping to index 0 and Next ping-pongs between two tracks (fixed here).
  final PlaybackQueue _queue = PlaybackQueue();
  bool _advancing = false;
  int _playEpoch = 0;
  int _armedCompletionEpoch = -1;
  int _completedEpoch = -1;

  /// High-frequency (~50fps) playback clock notifiers so ONLY the seek slider
  /// and active karaoke line rebuild on every frame — preventing full-app
  /// rebuild stutter during library browsing and lyric scrolling!
  final ValueNotifier<double> positionNotifier = ValueNotifier<double>(0.0);
  final ValueNotifier<int> deckNowMsNotifier = ValueNotifier<int>(0);

  List<String> get queue => _queue.ids;
  int get queueIndex => _queue.index;

  bool isPlaying = false;
  bool loadingAudio = false;
  bool needsAudioFile = false;
  String? statusNotice;
  double currentSec = 0;
  double durationSec = 0;
  double volume = 0.9;
  bool muted = false;
  double playbackRate = 1.0;
  int pitchSemitones = 0; // -6 .. +6 semitones
  double? loopA;
  double? loopB;
  bool _loopSeeking = false;
  bool shuffle = false;
  RepeatModeKind repeatMode = RepeatModeKind.off;
  bool autoDj = false;
  bool smartSilenceTrim = false;
  String? _smartTrimTriggeredSongId;
  bool _smartFadeActive = false;

  String primaryTrack = 'original'; // original | english | phonetic
  String secondaryTrack = 'none';

  // ---- Sleep timer ----
  SleepTimerMode sleepTimerMode = SleepTimerMode.off;
  DateTime? _sleepEndsAt;
  Timer? _sleepTimer;

  // ---- Last playback position & queue persistence ----
  static const String _prefLastSongId = 'ls_last_playing_song_id_v1';
  static const String _prefLastPosSec = 'ls_last_playing_pos_sec_v1';
  static const String _prefQueueJson = 'ls_playback_queue_v1';
  static const String _prefShuffle = 'ls_shuffle_v1';
  static const String _prefRepeatMode = 'ls_repeat_mode_v1';
  static const String _prefAutoDj = 'ls_auto_dj_v1';
  static const String _prefSmartTrim = 'ls_smart_silence_trim_v1';
  DateTime _lastPosSaveAt = DateTime.fromMillisecondsSinceEpoch(0);
  double _lastSavedPosSec = -1;
  String? _lastSavedSongId;

  bool _isBpmTimer = false;
  double _ytLastSec = 0;
  DateTime _ytLastPoll = DateTime.now();

  // Sub-frame audio clock interpolation so karaoke highlighting sweeps smoothly
  // at ~50fps between ExoPlayer's native position update ticks.
  double _audioAnchorSec = -1;
  DateTime _audioAnchorAt = DateTime.now();

  void _resetAudioClockAnchor([double? sec]) {
    _audioAnchorSec = sec ?? -1;
    _audioAnchorAt = DateTime.now();
  }

  PlayerController(this.repo, {this.sync, AudioPlayer? audio, this.session})
      : _audio = audio ?? AudioPlayer(handleInterruptions: false),
        _ownsAudio = audio == null {
    repo.addListener(_onRepoChanged);
    _bindSession();
    _bindAudioStreamsAndClock();
    unawaited(_initAudioSession());
  }

  void _onRepoChanged() {
    if (_queue.isEmpty) return;
    final validIds = repo.songs.map((s) => s.id).toSet();
    if (_queue.pruneMissing(validIds)) {
      unawaited(persistQueueState());
      notifyListeners();
    }
  }

  void _syncClockNotifiers() {
    if ((positionNotifier.value - currentSec).abs() > 0.0005) {
      positionNotifier.value = currentSec;
    }
    final nextMs = deckNowMs;
    if (deckNowMsNotifier.value != nextMs) {
      deckNowMsNotifier.value = nextMs;
    }
  }

  /// Wires the notification / lock-screen buttons to the real queue engine.
  void _bindSession() {
    final s = session;
    if (s == null) return;
    s.onPlayRequested = _resume;
    s.onPauseRequested = _pause;
    s.onTogglePlayRequested = togglePlay;
    s.onNextRequested = () => playNext();
    s.onPreviousRequested = () => playPrevious();
    s.onSeekRequested = (sec) => seekTo(sec);
  }

  /// Notification "play" — resume, never toggle (the button only shows while
  /// paused, so a toggle would just pause us again).
  Future<void> _resume() async {
    if (isPlaying) return;
    await togglePlay();
  }

  /// Notification "pause" — pause, never toggle.
  Future<void> _pause() async {
    if (!isPlaying) return;
    await togglePlay();
  }

  void _publishNowPlayingMeta(SongRecord song) {
    final s = session;
    if (s == null) return;
    final localCov = repo.getCoverFile(song);
    final artUri = localCov != null
        ? Uri.file(localCov.path)
        : (song.bestRemoteCover.startsWith('https://')
            ? Uri.tryParse(song.bestRemoteCover)
            : null);
    s.nowPlaying(
      MediaItem(
        id: song.id,
        title: song.title,
        artist: song.artist.isNotEmpty ? song.artist : song.source.toUpperCase(),
        album: song.palette.label,
        duration: song.durationSec > 0
            ? Duration(milliseconds: (song.durationSec * 1000).round())
            : null,
        artUri: artUri,
      ),
    );
  }

  void _publishSessionState() {
    _publishedPlaying = isPlaying;
    session?.pushState(
      playing: isPlaying,
      position: Duration(milliseconds: (currentSec * 1000).round()),
      processingState: AudioProcessingState.ready,
    );
  }

  @override
  void notifyListeners() {
    _syncClockNotifiers();
    if (session != null && _publishedPlaying != isPlaying) {
      _publishSessionState();
    }
    super.notifyListeners();
  }

  /// The user (or a track change) took control: never auto-resume a stale
  /// interruption, and give the stall watchdog a fresh grace period.
  void _userTookControl() {
    _resumeAfterInterruption = false;
    _resetStallWatch();
  }

  SongRecord? get viewedSong =>
      _viewedSongId != null ? repo.getById(_viewedSongId!) : repo.songs.firstOrNull;
  SongRecord? get playingSong =>
      _playingSongId != null ? repo.getById(_playingSongId!) : viewedSong;
  bool get isViewingPlaying =>
      viewedSong != null && playingSong != null && viewedSong!.id == playingSong!.id;
  bool get isViewingOther =>
      viewedSong != null && playingSong != null && viewedSong!.id != playingSong!.id;
  /// YouTube tracks now run in pure audio-only + cover-photo mode (no embedded video WebView!).
  bool get isPlayingYouTube => false;
  // (Screen-off playback runs through `audio_service`, see media_session.dart.)

  int get deckNowMs =>
      max(0, (currentSec * 1000).round() - (playingSong?.syncOffsetMs ?? 0));

  Future<void> _initAudioSession() async {
    try {
      final session = await AudioSession.instance;
      await session.configure(const AudioSessionConfiguration.music());

      // ---- Audio focus / interruptions -------------------------------------
      // Without this, another app taking focus (call, voice note, Maps, even a
      // loud notification) pauses us and NOTHING ever resumes: this is the
      // "song stops for no reason" bug. We now pause deliberately and resume
      // when the other app is done.
      session.interruptionEventStream.listen((event) {
        if (event.begin) {
          switch (event.type) {
            case AudioInterruptionType.duck:
              // Duck relative to the user's volume, never to an already
              // ducked value (nested ducks used to compound towards silence).
              _volumeBeforeDuck ??= muted ? 0.0 : volume;
              unawaited(_audio.setVolume(_volumeBeforeDuck! * 0.25));
            case AudioInterruptionType.pause:
              if (isPlaying && !isPlayingYouTube && !_isBpmTimer) {
                _resumeAfterInterruption = true;
                unawaited(_audio.pause());
              }
            case AudioInterruptionType.unknown:
              // Android: permanent focus loss (another music app started).
              // Pause, but do NOT come back on our own later.
              _resumeAfterInterruption = false;
              if (isPlaying && !isPlayingYouTube && !_isBpmTimer) {
                unawaited(_audio.pause());
              }
          }
        } else {
          switch (event.type) {
            case AudioInterruptionType.duck:
              _volumeBeforeDuck = null;
              // Always the CURRENT user volume: it may have changed meanwhile.
              unawaited(_audio.setVolume(muted ? 0.0 : volume));
            case AudioInterruptionType.pause:
              if (_resumeAfterInterruption && !isPlaying) {
                _resumeAfterInterruption = false;
                _resetStallWatch();
                unawaited(_audio.play().catchError((Object _) {}));
              }
              _resumeAfterInterruption = false;
            case AudioInterruptionType.unknown:
              _resumeAfterInterruption = false;
          }
        }
      });

      // Headphones unplugged / Bluetooth dropped: pause instead of blasting the
      // speaker.
      session.becomingNoisyEventStream.listen((_) {
        _resumeAfterInterruption = false;
        if (isPlaying && !isPlayingYouTube && !_isBpmTimer) {
          unawaited(_audio.pause());
        }
      });
    } catch (_) {}
  }

  /// Attaches `just_audio` stream listeners & playback clock SYNCHRONOUSLY in
  /// the constructor so track completion (`ProcessingState.completed`) can NEVER
  /// be missed even if `AudioSession.instance` is slow or unavailable.
  void _bindAudioStreamsAndClock() {
    _audio.playerStateStream.listen((st) {
      if (isPlayingYouTube || _isBpmTimer) return;
      if (st.processingState == ProcessingState.completed) {
        // Ignore stale `completed` emissions triggered while switching/pausing
        // the previous track (e.g. pausing an ended ExoPlayer emits
        // `playing: false, completed` AFTER `_playEpoch++` which previously
        // poisoned `_completedEpoch` and blocked Track 2 -> Track 3 auto-next!).
        if (_armedCompletionEpoch != _playEpoch ||
            _completedEpoch == _playEpoch ||
            _audio.processingState != ProcessingState.completed) {
          return;
        }
        _completedEpoch = _playEpoch;
        _armedCompletionEpoch = -1;
        unawaited(_handleTrackEnded());
        return;
      }
      if (isPlaying != st.playing) {
        isPlaying = st.playing;
        _resetAudioClockAnchor();
        _maybeRecordPlay();
        if (!isPlaying) unawaited(persistPlaybackState(force: true));
        _publishSessionState();
        notifyListeners();
      }
    });

    _audio.durationStream.listen((d) {
      if (d != null && d.inMilliseconds > 0 && !isPlayingYouTube) {
        durationSec = d.inMilliseconds / 1000.0;
        notifyListeners();
      }
    });

    _audio.playbackEventStream.listen(
      (_) {},
      onError: (Object e, StackTrace _) {
        isPlaying = false;
        loadingAudio = false;
        statusNotice = 'Audio playback error: $e';
        notifyListeners();
      },
    );

    _clockTimer = Timer.periodic(const Duration(milliseconds: 20), (_) {
      final now = DateTime.now();
      final dt = min(0.25, now.difference(_lastTick).inMicroseconds / 1e6);
      _lastTick = now;

      final deck = playingSong;
      if (deck == null || !isPlaying) {
        // Paused time must never count as "frozen" once playback resumes.
        _watchAt = now;
        _resetAudioClockAnchor();
        return;
      }

      if (isPlayingYouTube) {
        final elapsed =
            min(0.4, now.difference(_ytLastPoll).inMicroseconds / 1e6);
        currentSec = _ytLastSec + elapsed * playbackRate;
        _syncClockNotifiers();
      } else if (_isBpmTimer) {
        final maxD = max(10.0, durationSec > 0 ? durationSec : (deck.durationSec > 0 ? deck.durationSec : 180.0));
        final next = currentSec + dt * playbackRate;
        if (hasActiveLoop && next >= loopB!) {
          currentSec = loopA!;
        } else if (next >= maxD) {
          currentSec = maxD;
          isPlaying = false;
          _syncClockNotifiers();
          notifyListeners();
          unawaited(_handleTrackEnded());
          return;
        } else {
          currentSec = next;
        }
        _syncClockNotifiers();
      } else {
        final rawPos = _audio.position.inMilliseconds / 1000.0;
        _guardStall(rawPos);
        final isReady =
            _audio.processingState == ProcessingState.ready && _audio.playing;
        if (!isReady) {
          _resetAudioClockAnchor(rawPos);
          currentSec = rawPos;
        } else {
          if (_audioAnchorSec < 0 || (rawPos - _audioAnchorSec).abs() > 0.001) {
            _audioAnchorSec = rawPos;
            _audioAnchorAt = now;
            currentSec = rawPos;
          } else {
            final extra = min(
              0.09,
              now.difference(_audioAnchorAt).inMicroseconds / 1e6,
            );
            final maxD = durationSec > 0 ? durationSec : rawPos + 0.1;
            currentSec = min(maxD, _audioAnchorSec + extra * playbackRate);
          }
        }
        if (hasActiveLoop && rawPos >= loopB! && !_loopSeeking) {
          _triggerLoopSeek();
        }
        // Smart Silence-Trimmed Outro: smoothly fades & transitions early when a song
        // enters dead trailing outro silence past its final sung lyric line!
        if (smartSilenceTrim &&
            !hasActiveLoop &&
            repeatMode != RepeatModeKind.one &&
            isReady &&
            _smartTrimTriggeredSongId != deck.id) {
          final outroSec = AutoDj.computeSmartOutroStartSec(deck, durationSec);
          if (outroSec != null && currentSec >= outroSec) {
            const fadeSpan = 2.4;
            final rem = (outroSec + fadeSpan - currentSec).clamp(0.0, fadeSpan);
            final hasNext =
                _queue.nextId(repeatAll: repeatMode == RepeatModeKind.all) != null ||
                    (autoDj && repo.songs.length > 1);
            if (hasNext) {
              if (rem > 0.08) {
                _smartFadeActive = true;
                final baseVol = muted ? 0.0 : volume;
                unawaited(_audio.setVolume((baseVol * (rem / fadeSpan)).clamp(0.02, 1.0)));
              } else {
                _smartTrimTriggeredSongId = deck.id;
                _smartFadeActive = false;
                unawaited(_handleTrackEnded());
              }
            }
          } else if (_smartFadeActive) {
            _smartFadeActive = false;
            unawaited(_audio.setVolume(muted ? 0.0 : volume));
          }
        }
        _maybePersistPlaybackPosition();
        _syncClockNotifiers();
      }
    });
  }

  /// Detects a frozen audio clock and kicks playback back to life.
  ///
  /// Just_audio can end up "playing" with a position that never moves (a stalled
  /// ExoPlayer, a decoder hiccup after a long screen-off session, a file that
  /// Android revoked). Before, the UI silently kept going and the sound stopped
  /// for no visible reason.
  static const String _recoveringNotice = 'Recovering playback…';

  void _resetStallWatch() {
    _watchPos = -1;
    _watchAt = DateTime.now();
    _watchRecoveries = 0;
  }

  void _guardStall(double pos) {
    final now = DateTime.now();
    // Loading / buffering is not a stall, and the speed may be legitimately 0.
    final ps = _audio.processingState;
    if (ps != ProcessingState.ready || !_audio.playing || _audio.speed <= 0) {
      _watchAt = now;
      return;
    }
    if ((pos - _watchPos).abs() > 0.35) {
      _watchPos = pos;
      _watchAt = now;
      if (_watchRecoveries > 0 && statusNotice == _recoveringNotice) {
        statusNotice = null; // it worked
      }
      _watchRecoveries = 0;
      return;
    }
    if (now.difference(_watchAt) < const Duration(seconds: 4)) return;
    _watchAt = now;
    if (_watchRecoveries >= 3) {
      if (isPlaying) {
        // Really stop the engine too: otherwise just_audio still thinks it is
        // playing and the next "play" tap would PAUSE it (two taps needed).
        isPlaying = false;
        statusNotice = 'Playback stalled — tap play to resume.';
        unawaited(_audio.pause().catchError((Object _) {}));
        notifyListeners();
      }
      return;
    }
    _watchRecoveries++;
    statusNotice = _recoveringNotice;
    notifyListeners();
    // `play()` is a no-op while just_audio already believes it is playing, so
    // re-seek to the current position first: that re-prepares the decoder.
    unawaited(() async {
      try {
        await _audio.seek(Duration(milliseconds: (pos * 1000).round()));
        if (!_audio.playing) await _audio.play();
      } catch (_) {}
    }());
  }

  void _maybeRecordPlay() {
    final deck = playingSong;
    if (isPlaying && deck != null && _playRecordedForId != deck.id) {
      _playRecordedForId = deck.id;
      unawaited(repo.recordPlay(deck.id));
    }
  }

  void onYouTubeState({required bool playing, bool ended = false, double? timeSec, double? durSec}) {
    if (!isPlayingYouTube) return;
    if (durSec != null && durSec > 0) durationSec = durSec;
    if (timeSec != null && timeSec >= 0) {
      _ytLastSec = timeSec;
      _ytLastPoll = DateTime.now();
      currentSec = timeSec;
    }
    if (ended) {
      isPlaying = false;
      unawaited(_handleTrackEnded());
      notifyListeners();
      return;
    }
    if (isPlaying != playing) {
      isPlaying = playing;
      _maybeRecordPlay();
    }
    notifyListeners();
  }

  /// Stable Date-Added library order used ONLY when seeding an empty queue.
  Iterable<String> _stableSeedIds() {
    final sorted = List<SongRecord>.from(repo.songs)
      ..sort((a, b) {
        final c = b.createdAt.compareTo(a.createdAt);
        return c != 0 ? c : a.id.compareTo(b.id);
      });
    return sorted.map((s) => s.id);
  }

  Future<void> persistQueueState() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_prefQueueJson, jsonEncode(_queue.toJson()));
      await prefs.setBool(_prefShuffle, shuffle);
      await prefs.setString(_prefRepeatMode, repeatMode.name);
      await prefs.setBool(_prefAutoDj, autoDj);
      await prefs.setBool(_prefSmartTrim, smartSilenceTrim);
    } catch (_) {}
  }

  int _ensureQueueIndex(String? id) {
    final prevIdx = _queue.index;
    final prevLen = _queue.length;
    final idx = _queue.syncTo(
      id,
      _stableSeedIds(),
      shuffle: shuffle,
    );
    if (idx != prevIdx || _queue.length != prevLen) {
      unawaited(persistQueueState());
    }
    return idx;
  }

  /// Explicitly replaces the queue (playlist "play all", sorted/filtered library view...).
  void setQueue(Iterable<String> songIds, {String? startId}) {
    final known = repo.songs.map((s) => s.id).toSet();
    _queue.replace(
      songIds.where(known.contains),
      startId: startId,
      shuffle: shuffle,
    );
    unawaited(persistQueueState());
    notifyListeners();
  }

  /// Inserts [songId] right after the currently playing track.
  void playNextInQueue(String songId) {
    if (repo.getById(songId) == null) return;
    if (_queue.isEmpty && playingSong != null) {
      _ensureQueueIndex(playingSong!.id);
    }
    _queue.insertNext(songId);
    unawaited(persistQueueState());
    notifyListeners();
  }

  /// Appends [songId] to the end of the Up Next queue.
  void addToQueue(String songId) {
    if (repo.getById(songId) == null) return;
    if (_queue.isEmpty && playingSong != null) {
      _ensureQueueIndex(playingSong!.id);
    }
    _queue.enqueue(songId);
    unawaited(persistQueueState());
    notifyListeners();
  }

  /// Reorders the playback queue (Flutter ReorderableListView semantics).
  void reorderQueue(int oldIndex, int newIndex) {
    _queue.move(oldIndex, newIndex);
    unawaited(persistQueueState());
    notifyListeners();
  }

  /// Removes the queue entry at [index] without stopping an unrelated track.
  void removeFromQueueAt(int index) {
    if (index < 0 || index >= _queue.length) return;
    final wasCurrent = index == _queue.index;
    _queue.removeAt(index);
    unawaited(persistQueueState());
    if (wasCurrent && _queue.currentId != null && isPlaying) {
      unawaited(playSong(_queue.currentId!));
    }
    notifyListeners();
  }

  /// Jumps directly to [index] in the queue and begins playing it.
  Future<void> playQueueIndex(int index) async {
    final target = _queue.jumpTo(index);
    if (target != null) {
      unawaited(persistQueueState());
      await playSong(target, forceRestart: true);
    }
  }

  void clearUpcomingQueue() {
    _queue.clearUpcoming();
    unawaited(persistQueueState());
    notifyListeners();
  }

  // ---- Sleep Timer ----

  bool get hasSleepTimer => sleepTimerMode != SleepTimerMode.off;

  Duration? get sleepTimerRemaining {
    if (sleepTimerMode != SleepTimerMode.timed || _sleepEndsAt == null) {
      return null;
    }
    final diff = _sleepEndsAt!.difference(DateTime.now());
    return diff.isNegative ? Duration.zero : diff;
  }

  String get sleepTimerLabel {
    if (sleepTimerMode == SleepTimerMode.endOfTrack) return 'End of song';
    if (sleepTimerMode == SleepTimerMode.timed) {
      final rem = sleepTimerRemaining ?? Duration.zero;
      final totalSec = rem.inSeconds;
      final m = totalSec ~/ 60;
      final s = totalSec % 60;
      return '${m.toString().padLeft(2, '0')}:${s.toString().padLeft(2, '0')}';
    }
    return '';
  }

  void setSleepTimerMinutes(int minutes) {
    _sleepTimer?.cancel();
    if (minutes <= 0) {
      cancelSleepTimer();
      return;
    }
    sleepTimerMode = SleepTimerMode.timed;
    _sleepEndsAt = DateTime.now().add(Duration(minutes: minutes));
    _sleepTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      final rem = sleepTimerRemaining;
      if (rem == null || rem <= Duration.zero) {
        unawaited(_triggerSleepPause('Sleep timer paused playback.'));
      } else {
        notifyListeners();
      }
    });
    notifyListeners();
  }

  void setSleepTimerEndOfTrack() {
    _sleepTimer?.cancel();
    _sleepTimer = null;
    _sleepEndsAt = null;
    sleepTimerMode = SleepTimerMode.endOfTrack;
    notifyListeners();
  }

  void cancelSleepTimer() {
    _sleepTimer?.cancel();
    _sleepTimer = null;
    _sleepEndsAt = null;
    if (sleepTimerMode != SleepTimerMode.off) {
      sleepTimerMode = SleepTimerMode.off;
      notifyListeners();
    }
  }

  Future<void> _triggerSleepPause(String reason) async {
    _sleepTimer?.cancel();
    _sleepTimer = null;
    _sleepEndsAt = null;
    sleepTimerMode = SleepTimerMode.off;
    if (isPlaying) {
      await _pause();
    }
    statusNotice = reason;
    unawaited(persistPlaybackState(force: true));
    notifyListeners();
  }

  // ---- Last Playback Position Persistence ----

  void _maybePersistPlaybackPosition() {
    final now = DateTime.now();
    if (now.difference(_lastPosSaveAt) < const Duration(seconds: 5)) return;
    unawaited(persistPlaybackState());
  }

  Future<void> persistPlaybackState({bool force = false}) async {
    final deck = playingSong;
    if (deck == null) return;
    final rounded = (currentSec * 10).round() / 10.0;
    if (!force &&
        _lastSavedSongId == deck.id &&
        (rounded - _lastSavedPosSec).abs() < 1.0) {
      return;
    }
    _lastPosSaveAt = DateTime.now();
    _lastSavedSongId = deck.id;
    _lastSavedPosSec = rounded;
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_prefLastSongId, deck.id);
      await prefs.setDouble(_prefLastPosSec, rounded);
    } catch (_) {}
  }

  /// Restores the last playing track, timestamp (paused), playback queue, and
  /// shuffle/repeat modes after app restart so the queue never resets to 0.
  Future<bool> restoreLastPlaybackPosition() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final validIds = repo.songs.map((s) => s.id).toSet();

      shuffle = prefs.getBool(_prefShuffle) ?? false;
      autoDj = prefs.getBool(_prefAutoDj) ?? false;
      smartSilenceTrim = prefs.getBool(_prefSmartTrim) ?? false;
      final savedRepeat = prefs.getString(_prefRepeatMode);
      repeatMode = switch (savedRepeat) {
        'all' => RepeatModeKind.all,
        'one' => RepeatModeKind.one,
        _ => RepeatModeKind.off,
      };

      final rawQueue = prefs.getString(_prefQueueJson);
      if (rawQueue != null && rawQueue.isNotEmpty) {
        try {
          final decoded = jsonDecode(rawQueue);
          if (decoded is Map) {
            _queue.restoreFromJson(Map<String, dynamic>.from(decoded), validIds);
          }
        } catch (_) {}
      }

      final savedId = prefs.getString(_prefLastSongId) ?? _queue.currentId;
      final savedSec = prefs.getDouble(_prefLastPosSec) ?? 0.0;
      if (savedId == null || savedId.isEmpty) return false;
      final song = repo.getById(savedId);
      if (song == null) return false;
      _viewedSongId = song.id;
      _playingSongId = song.id;
      primaryTrack = sync?.resolvePreferredTrackForSong(song) ?? 'original';
      _ensureQueueIndex(song.id);
      durationSec = song.durationSec;
      final maxD = song.durationSec > 0 ? song.durationSec : 36000.0;
      currentSec = savedSec.clamp(0.0, maxD);
      _lastSavedSongId = song.id;
      _lastSavedPosSec = currentSec;
      _publishNowPlayingMeta(song);
      notifyListeners();
      return true;
    } catch (_) {
      return false;
    }
  }

  /// Serialises track changes so a manual Next racing the "completed" event
  /// can never advance twice.
  Future<void> _guardedAdvance(Future<void> Function() body) async {
    if (_advancing) return;
    _advancing = true;
    try {
      await body();
    } finally {
      _advancing = false;
    }
  }

  /// Single-tap browsing: shows the song on Stage WITHOUT stopping what's playing!
  void viewSong(String id) {
    final s = repo.getById(id);
    if (s == null) return;
    _viewedSongId = s.id;
    primaryTrack = sync?.resolvePreferredTrackForSong(s) ?? 'original';
    secondaryTrack = 'none';
    if (!isPlaying && _playingSongId != s.id) {
      _playingSongId = s.id;
      if (_queue.isEmpty || _queue.ids.contains(s.id)) {
        _ensureQueueIndex(s.id);
      }
      loopA = null;
      loopB = null;
      currentSec = 0;
      durationSec = s.durationSec;
      _isBpmTimer = false;
      needsAudioFile = false;
      statusNotice = null;
      _playRecordedForId = null;
      unawaited(_audio.stop());
    }
    notifyListeners();
  }

  void focusPlayingSong() {
    if (_playingSongId != null) {
      _viewedSongId = _playingSongId;
      notifyListeners();
    }
  }

  /// Explicitly stops the old track and starts playing `id` (optionally from `startSec`).
  Future<void> playSong(String id, {double startSec = 0, bool forceRestart = false}) async {
    final initialSong = repo.getById(id);
    if (initialSong == null) return;
    var song = initialSong;
    statusNotice = null;
    needsAudioFile = false;
    final clampedStart = max(0.0, startSec);

    if (!forceRestart &&
        _playingSongId == song.id &&
        _audio.processingState != ProcessingState.completed &&
        (isPlaying || _audio.duration != null)) {
      _viewedSongId = song.id;
      _ensureQueueIndex(song.id);
      if (clampedStart > 0) await seekTo(clampedStart);
      if (!isPlaying) await togglePlay();
      notifyListeners();
      return;
    }

    _userTookControl();
    // Disarm completion detection BEFORE incrementing epoch / pausing previous
    // player so any trailing `ProcessingState.completed` event from the prior
    // song can NEVER poison `_completedEpoch` for the newly loading track.
    _armedCompletionEpoch = -1;
    _playEpoch++;
    final myEpoch = _playEpoch;
    _smartTrimTriggeredSongId = null;
    _smartFadeActive = false;
    if (_playingSongId != song.id) {
      loopA = null;
      loopB = null;
    }
    // Pause previous engine cleanly WITHOUT calling `_audio.stop()` —
    // `just_audio.stop()` transitions to `ProcessingState.idle`, which causes
    // `audio_service` to deactivate the MediaSession & kill AOD controls.
    // Skip pausing when already `completed` so ExoPlayer doesn't re-emit a
    // redundant `(playing: false, completed)` event during track handoff.
    await ytBridge.pause?.call();
    if (_audio.playing && _audio.processingState != ProcessingState.completed) {
      await _audio.pause();
    }
    isPlaying = false;
    _isBpmTimer = false;
    _viewedSongId = song.id;
    _playingSongId = song.id;
    primaryTrack = sync?.resolvePreferredTrackForSong(song) ?? 'original';
    _ensureQueueIndex(song.id);
    _playRecordedForId = null;
    currentSec = clampedStart;
    durationSec = song.durationSec;
    _ytLastSec = clampedStart;
    _ytLastPoll = DateTime.now();
    _publishNowPlayingMeta(song);
    session?.pushState(
      playing: false,
      position: Duration(milliseconds: (clampedStart * 1000).round()),
      processingState: AudioProcessingState.loading,
    );
    unawaited(persistPlaybackState(force: true));
    notifyListeners();

    // Local, Suno, or YouTube audio-only -> plays via the Android foreground
    // media service (audio_service) so music keeps playing with the screen locked!
    var file = repo.getAudioFile(song);
    if (file == null && sync != null && sync!.isDriveBackupConfigured) {
      loadingAudio = true;
      statusNotice = 'Fetching MP3 from Google Drive…';
      notifyListeners();
      file = await sync!.tryDownloadAudioFromCloudOrDrive(song).catchError((_) => null);
      song = repo.getById(id) ?? song;
      loadingAudio = false;
      statusNotice = null;
      if (_playingSongId != id) {
        notifyListeners();
        return;
      }
    }
    if (file == null && song.isYouTube) {
      loadingAudio = true;
      statusNotice = 'Downloading YouTube audio & cover photo…';
      notifyListeners();
      try {
        final res = await MediaImporter.downloadAudioForExistingYouTubeSong(
          song: song,
          repo: repo,
          autoTreatIfNoLyrics: false,
          fetchFromCloud: sync?.tryDownloadAudioFromCloudOrDrive,
          fetchFromPc: sync?.tryDownloadAudioFromPcLan,
          onProgress: (m) {
            if (_playingSongId == id) {
              statusNotice = m;
              notifyListeners();
            }
          },
        );
        song = res.song;
        file = repo.getAudioFile(song);
        statusNotice = null;
      } catch (e) {
        statusNotice =
            'Could not download YouTube audio: ${e.toString().replaceFirst('Exception: ', '')}';
      } finally {
        loadingAudio = false;
      }
      // User switched to another track while downloading
      if (_playingSongId != id) {
        notifyListeners();
        return;
      }
    } else if (file == null && song.isSuno) {
      loadingAudio = true;
      statusNotice = 'Checking Cloud DB & Suno audio…';
      notifyListeners();
      file = await MediaImporter.ensureSunoAudioCached(
        song,
        repo,
        fetchFromCloud: sync?.tryDownloadAudioFromCloudOrDrive,
        fetchFromPc: sync?.tryDownloadAudioFromPcLan,
        onProgress: (m) {
          if (_playingSongId == id) {
            statusNotice = m;
            notifyListeners();
          }
        },
      );
      unawaited(MediaImporter.ensureCoverCached(song, repo));
      song = repo.getById(id) ?? song;
      loadingAudio = false;
      statusNotice = null;
      if (_playingSongId != id) {
        notifyListeners();
        return;
      }
    }

    if (file != null) {
      try {
        final source = AudioSource.file(file.path);
        // Publish the now-playing card to the lock screen / notification / AOD.
        _publishNowPlayingMeta(song);
        await _audio.setAudioSource(source);
        await _audio.setVolume(muted ? 0 : volume);
        await _audio.setSpeed(playbackRate);
        try {
          await _audio.setPitch(pitchFactorForSemitones(pitchSemitones));
        } catch (_) {}
        if (clampedStart > 0) {
          await _audio.seek(Duration(milliseconds: (clampedStart * 1000).round()));
        }
        _resetAudioClockAnchor(clampedStart);
        // Only arm track-end auto-advance if this playSong call is still the
        // active epoch (user didn't switch tracks while loading).
        if (myEpoch != _playEpoch || _playingSongId != id) {
          return;
        }
        // IMPORTANT: Do NOT await `_audio.play()` — in `just_audio`, the returned Future
        // stays pending until playback is paused or reaches the end of the track!
        unawaited(
          _audio.play().catchError((Object e) {
            isPlaying = false;
            statusNotice = 'Could not play audio: $e';
            notifyListeners();
          }),
        );
        _armedCompletionEpoch = myEpoch;
        isPlaying = true;
        needsAudioFile = false;
        _maybeRecordPlay();
        _publishSessionState();
      } catch (e) {
        isPlaying = false;
        statusNotice = 'Could not play audio: $e';
      }
      notifyListeners();
      return;
    }

    // Do NOT silently pretend to play a missing MP3 — surface a clear message + action!
    isPlaying = false;
    _isBpmTimer = false;
    needsAudioFile = true;
    statusNotice ??= song.isSuno
        ? 'No MP3 yet for this Suno song (Suno blocks direct download). Tap "Attach MP3" or sync with PC over Wi-Fi.'
        : song.isYouTube
            ? 'YouTube audio not downloaded yet — tap "Download Audio" or sync with PC over Wi-Fi.'
            : song.needsLanAudioTransfer
                ? 'Audio file missing — sync with PC over Wi-Fi or tap "Attach MP3".'
                : 'No audio file attached yet — tap "Attach MP3" to hear sound.';
    notifyListeners();
  }

  /// Optional explicit silent lyric-timer mode when a user wants to read timed lyrics without an MP3.
  void startSilentLyricTimer() {
    final deck = playingSong;
    if (deck == null) return;
    _isBpmTimer = true;
    _lastTick = DateTime.now();
    isPlaying = true;
    statusNotice = 'Silent lyric timer (no audio file attached).';
    notifyListeners();
  }

  Future<void> togglePlay() async {
    final deck = playingSong;
    if (deck == null) return;
    _userTookControl();
    if (_playingSongId != deck.id) {
      await playSong(deck.id, startSec: currentSec);
      return;
    }
    if (isPlayingYouTube) {
      if (isPlaying) {
        await ytBridge.pause?.call();
        isPlaying = false;
      } else {
        await ytBridge.play?.call();
        isPlaying = true;
        _ytLastPoll = DateTime.now();
      }
      _publishSessionState();
      notifyListeners();
      return;
    }
    if (_isBpmTimer) {
      isPlaying = !isPlaying;
      _lastTick = DateTime.now();
      _publishSessionState();
      notifyListeners();
      return;
    }
    if (_audio.processingState == ProcessingState.idle ||
        _audio.processingState == ProcessingState.completed) {
      await playSong(
        deck.id,
        startSec: _audio.processingState == ProcessingState.completed
            ? 0
            : currentSec,
        forceRestart: _audio.processingState == ProcessingState.completed,
      );
      return;
    }
    if (_audio.playing) {
      await _audio.pause();
      isPlaying = false;
    } else {
      _armedCompletionEpoch = _playEpoch;
      if (_completedEpoch == _playEpoch) _completedEpoch = -1;
      unawaited(
        _audio.play().catchError((Object e) {
          isPlaying = false;
          statusNotice = 'Could not play audio: $e';
          notifyListeners();
        }),
      );
      isPlaying = true;
    }
    _publishSessionState();
    notifyListeners();
  }

  Future<void> seekTo(double sec) async {
    final deck = playingSong;
    if (deck == null) return;
    final maxD = durationSec > 0 ? durationSec : (deck.durationSec > 0 ? deck.durationSec : 3600.0);
    final clamped = sec.clamp(0.0, maxD);
    currentSec = clamped;
    _resetAudioClockAnchor(clamped);
    if (isPlayingYouTube) {
      _ytLastSec = clamped;
      _ytLastPoll = DateTime.now();
      await ytBridge.seekTo?.call(clamped);
    } else if (!_isBpmTimer && _audio.processingState != ProcessingState.idle) {
      await _audio.seek(Duration(milliseconds: (clamped * 1000).round()));
      // Re-arm completion when seeking back before track end so auto-next works again.
      if (maxD <= 0 || clamped < maxD - 0.5) {
        _armedCompletionEpoch = _playEpoch;
        if (_completedEpoch == _playEpoch) _completedEpoch = -1;
      }
    }
    _publishSessionState();
    unawaited(persistPlaybackState(force: true));
    notifyListeners();
  }

  Future<void> skip(double deltaSec) => seekTo(currentSec + deltaSec);

  Future<void> setVolume(double v) async {
    volume = v.clamp(0.0, 1.0);
    if (volume > 0 && muted) muted = false;
    await _audio.setVolume(muted ? 0 : volume);
    await ytBridge.setVolume?.call(volume);
    await ytBridge.setMuted?.call(muted);
    notifyListeners();
  }

  Future<void> toggleMute() async {
    muted = !muted;
    await _audio.setVolume(muted ? 0 : volume);
    await ytBridge.setMuted?.call(muted);
    notifyListeners();
  }

  Future<void> cycleSpeed() async {
    const speeds = [0.75, 0.85, 1.0, 1.15, 1.25];
    final idx = speeds.indexOf(playbackRate);
    await setPlaybackRate(speeds[(idx + 1) % speeds.length]);
  }

  Future<void> setPlaybackRate(double rate) async {
    playbackRate = rate.clamp(0.5, 2.0);
    _resetAudioClockAnchor();
    try {
      await _audio.setSpeed(playbackRate);
    } catch (_) {}
    await ytBridge.setPlaybackRate?.call(playbackRate);
    notifyListeners();
  }

  void setLoopRange(double startSec, double endSec) {
    final maxD = durationSec > 0
        ? durationSec
        : (playingSong?.durationSec ?? 0) > 0
            ? playingSong!.durationSec
            : 36000.0;
    final a = startSec.clamp(0.0, maxD);
    final b = endSec.clamp(0.0, maxD);
    if (b <= a + 0.35) return;
    loopA = a;
    loopB = b;
    notifyListeners();
  }

  // ---- Practice Tools: Pitch / Key Shift & A-B Loop ----

  static double pitchFactorForSemitones(int semitones) =>
      pow(2.0, semitones.clamp(-6, 6) / 12.0).toDouble();

  bool get hasActiveLoop =>
      loopA != null && loopB != null && loopB! > loopA! + 0.35;

  bool get hasLoopPoints => loopA != null || loopB != null;

  Future<void> setPitchSemitones(int semitones) async {
    final clamped = semitones.clamp(-6, 6);
    pitchSemitones = clamped;
    try {
      await _audio.setPitch(pitchFactorForSemitones(clamped));
    } catch (_) {}
    notifyListeners();
  }

  void setLoopA([double? sec]) {
    final maxD = durationSec > 0
        ? durationSec
        : (playingSong?.durationSec ?? 0) > 0
            ? playingSong!.durationSec
            : 36000.0;
    final val = (sec ?? currentSec).clamp(0.0, maxD);
    loopA = val;
    if (loopB != null && loopB! <= val + 0.35) {
      loopB = null;
    }
    notifyListeners();
  }

  void setLoopB([double? sec]) {
    final maxD = durationSec > 0
        ? durationSec
        : (playingSong?.durationSec ?? 0) > 0
            ? playingSong!.durationSec
            : 36000.0;
    final val = (sec ?? currentSec).clamp(0.0, maxD);
    loopA ??= 0.0;
    if (val <= loopA! + 0.35) {
      // If user tapped B before A, treat the new earlier point as A and old A as B.
      final oldA = loopA!;
      if (oldA > val + 0.35) {
        loopA = val;
        loopB = oldA;
      } else {
        loopB = min(maxD, loopA! + 1.0);
      }
    } else {
      loopB = val;
    }
    notifyListeners();
  }

  void clearLoop() {
    if (loopA == null && loopB == null) return;
    loopA = null;
    loopB = null;
    notifyListeners();
  }

  void _triggerLoopSeek() {
    final target = loopA;
    if (target == null) return;
    _loopSeeking = true;
    currentSec = target;
    unawaited(() async {
      try {
        await _audio.seek(Duration(milliseconds: (target * 1000).round()));
      } catch (_) {
      } finally {
        _loopSeeking = false;
      }
    }());
  }

  Future<void> pauseIfPlaying() async {
    if (isPlaying) {
      await _pause();
    }
  }

  /// Applies a 1-tap Handoff from the paired LyricStage PC: adopts the PC's queue,
  /// shuffle/repeat modes, and starts playing at the exact transferred second!
  Future<void> applyHandoffFromPc({
    required String songId,
    required double startSec,
    List<String> queueIds = const [],
    bool? nextShuffle,
    String? nextRepeatMode,
  }) async {
    if (nextShuffle != null) shuffle = nextShuffle;
    if (nextRepeatMode != null) {
      repeatMode = switch (nextRepeatMode) {
        'all' => RepeatModeKind.all,
        'one' => RepeatModeKind.one,
        _ => RepeatModeKind.off,
      };
    }
    final known = repo.songs.map((s) => s.id).toSet();
    final validQueue = queueIds.where(known.contains).toList();
    if (validQueue.isNotEmpty) {
      _queue.replace(
        validQueue,
        startId: known.contains(songId) ? songId : validQueue.first,
        shuffle: false,
      );
      unawaited(persistQueueState());
    }
    if (known.contains(songId)) {
      await playSong(songId, startSec: startSec, forceRestart: true);
    }
  }

  void toggleAutoDj() {
    autoDj = !autoDj;
    statusNotice = autoDj
        ? 'Auto-DJ Radio ON — matching songs will queue automatically.'
        : 'Auto-DJ Radio OFF.';
    unawaited(persistQueueState());
    notifyListeners();
  }

  void toggleSmartSilenceTrim() {
    smartSilenceTrim = !smartSilenceTrim;
    if (!smartSilenceTrim && _smartFadeActive) {
      _smartFadeActive = false;
      unawaited(_audio.setVolume(muted ? 0.0 : volume));
    }
    unawaited(persistQueueState());
    notifyListeners();
  }

  void toggleShuffle() {
    shuffle = !shuffle;
    if (_queue.isEmpty && playingSong != null) {
      _queue.replace(_stableSeedIds(), startId: playingSong!.id, shuffle: shuffle);
    } else {
      _queue.setShuffle(shuffle);
    }
    unawaited(persistQueueState());
    notifyListeners();
  }

  void cycleRepeat() {
    repeatMode = switch (repeatMode) {
      RepeatModeKind.off => RepeatModeKind.all,
      RepeatModeKind.all => RepeatModeKind.one,
      RepeatModeKind.one => RepeatModeKind.off,
    };
    unawaited(persistQueueState());
    notifyListeners();
  }

  void setTracks({String? primary, String? secondary}) {
    if (primary != null) primaryTrack = primary;
    if (secondary != null) secondaryTrack = secondary;
    notifyListeners();
  }

  Future<void> playPrevious() async {
    if (currentSec > 4) {
      await seekTo(0);
      return;
    }
    await _guardedAdvance(_advancePrevious);
  }

  Future<void> _advancePrevious() async {
    final curId = playingSong?.id;
    _ensureQueueIndex(curId);
    if (_queue.isEmpty) return;
    final prev = _queue.previousId(repeatAll: repeatMode == RepeatModeKind.all);
    if (prev != null) {
      await playSong(prev);
      return;
    }
    // First track: restart it instead of silently doing nothing.
    if (curId != null) await seekTo(0);
  }

  Future<void> playNext() => _guardedAdvance(_advanceNext);

  Future<void> _advanceNext() async {
    final curId = playingSong?.id;
    _ensureQueueIndex(curId);
    if (_queue.isEmpty) return;
    final next = _queue.nextId(repeatAll: repeatMode == RepeatModeKind.all);
    if (next != null) await playSong(next);
  }

  Future<void> _handleTrackEnded() async {
    if (hasActiveLoop && playingSong != null) {
      await seekTo(loopA!);
      if (!isPlaying) await togglePlay();
      return;
    }
    if (sleepTimerMode == SleepTimerMode.endOfTrack) {
      cancelSleepTimer();
      isPlaying = false;
      currentSec = 0;
      statusNotice = 'Sleep timer paused at end of track.';
      unawaited(persistPlaybackState(force: true));
      notifyListeners();
      return;
    }
    if (repeatMode == RepeatModeKind.one && playingSong != null) {
      // `forceRestart` because a completed player would otherwise fall into the
      // "already loaded" early-return of playSong and stay silent.
      await playSong(playingSong!.id, startSec: 0, forceRestart: true);
      return;
    }
    _ensureQueueIndex(playingSong?.id);
    final hasNext = _queue.nextId(repeatAll: repeatMode == RepeatModeKind.all) != null;
    if (hasNext) {
      await _guardedAdvance(_advanceNext);
    } else if (autoDj && repo.songs.length > 1) {
      final recent = _queue.ids.length > 10
          ? _queue.ids.sublist(_queue.ids.length - 10)
          : _queue.ids;
      final picks = AutoDj.pickNextTracks(
        currentSong: playingSong,
        library: repo.songs,
        recentIds: recent,
        count: 5,
      );
      if (picks.isNotEmpty) {
        for (final id in picks) {
          _queue.enqueue(id);
        }
        unawaited(persistQueueState());
        statusNotice = 'Auto-DJ queued ${picks.length} matching mood tracks!';
        await _guardedAdvance(_advanceNext);
      } else {
        isPlaying = false;
        notifyListeners();
      }
    } else {
      isPlaying = false;
      notifyListeners();
    }
  }

  Future<void> stopIfDeleted(String songId) async {
    _queue.remove(songId);
    unawaited(persistQueueState());
    if (_playingSongId == songId) {
      await ytBridge.pause?.call();
      await _audio.stop();
      isPlaying = false;
      _playingSongId = _queue.currentId ?? repo.songs.firstOrNull?.id;
      currentSec = 0;
    }
    if (_viewedSongId == songId) {
      _viewedSongId = _playingSongId ?? _queue.currentId ?? repo.songs.firstOrNull?.id;
    }
    notifyListeners();
  }

  @override
  void dispose() {
    repo.removeListener(_onRepoChanged);
    _clockTimer?.cancel();
    _sleepTimer?.cancel();
    positionNotifier.dispose();
    deckNowMsNotifier.dispose();
    if (_ownsAudio) _audio.dispose();
    super.dispose();
  }
}
