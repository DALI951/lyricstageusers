import 'dart:async';

import 'package:audio_service/audio_service.dart';
import 'package:just_audio/just_audio.dart';

/// The Android media session: the lock-screen card, the notification, the
/// Samsung media panel and Bluetooth/headset buttons all talk to this handler.
///
/// It used to come from `just_audio_background`, which derives its buttons from
/// the just_audio *playlist*. This app plays one file at a time and keeps its
/// own queue, so `hasNext` / `hasPrevious` were always false and the notification
/// showed no Previous / Next buttons. Own handler => the buttons are always
/// there and they call straight into [PlayerController].
class LyricStageAudioHandler extends BaseAudioHandler with SeekHandler {
  LyricStageAudioHandler() {
    // One player for the whole app; PlayerController is given this instance so
    // the media session and the UI can never drift apart.
    player.playbackEventStream.listen((_) => pushState());
    player.playerStateStream.listen((_) => pushState());
    mediaItem.add(const MediaItem(id: 'lyricstage', title: 'LyricStage'));
  }

  /// `handleInterruptions: false`: [PlayerController] owns audio-focus,
  /// ducking and becoming-noisy handling. Leaving just_audio's built-in handler
  /// on as well made both react to the same event (double pause / resume, and
  /// just_audio's un-duck doubling the volume that we had already restored).
  final AudioPlayer player = AudioPlayer(handleInterruptions: false);

  Future<void> Function()? onPlayRequested;
  Future<void> Function()? onPauseRequested;
  Future<void> Function()? onTogglePlayRequested;
  Future<void> Function()? onNextRequested;
  Future<void> Function()? onPreviousRequested;
  Future<void> Function(double seconds)? onSeekRequested;

  /// Boots the foreground service. Call once, before `runApp`.
  static Future<LyricStageAudioHandler> start() {
    return AudioService.init<LyricStageAudioHandler>(
      builder: LyricStageAudioHandler.new,
      config: const AudioServiceConfig(
        androidNotificationChannelId: 'app.lyricstage.users.audio',
        androidNotificationChannelName: 'LyricStage playback',
        androidNotificationChannelDescription:
            'Keeps your song playing with the screen off',
        // Do NOT hand the foreground service back to Android when playback
        // pauses for a second (audio focus, a notification sound, a stall):
        // Samsung then treats the app as idle and kills it, which is exactly
        // the "song just stopped and never came back" bug.
        androidStopForegroundOnPause: false,
        androidNotificationOngoing: false,
        androidNotificationClickStartsActivity: true,
        androidResumeOnClick: true,
        androidShowNotificationBadge: false,
        fastForwardInterval: Duration(seconds: 15),
        rewindInterval: Duration(seconds: 15),
      ),
    );
  }

  /// The three buttons in the notification (and Samsung's media panel).
  ///
  /// Previous / Next are ALWAYS present: the app owns the queue, so hiding them
  /// (which `just_audio_background` did whenever the audio source was a single
  /// file) is wrong.
  static List<MediaControl> controlsFor(bool playing) => [
        MediaControl.skipToPrevious,
        playing ? MediaControl.pause : MediaControl.play,
        MediaControl.skipToNext,
      ];

  /// Actions always advertised on Android's `PlaybackStateCompat` so Samsung
  /// AOD (Always-On Display), lock-screen cards, and Bluetooth headsets never
  /// disable or ignore Play/Pause/Next/Previous taps.
  static const Set<MediaAction> defaultSystemActions = {
    MediaAction.play,
    MediaAction.pause,
    MediaAction.playPause,
    MediaAction.skipToNext,
    MediaAction.skipToPrevious,
    MediaAction.seek,
    MediaAction.seekForward,
    MediaAction.seekBackward,
  };

  /// Prevents `ready -> idle` transitions during track switches: in
  /// `audio_service`'s `AudioService.java`, pushing `AudioProcessingState.idle`
  /// after an active state immediately calls `stop()` -> `deactivateMediaSession()`
  /// + `stopSelf()`, which leaves Samsung AOD / lock-screen buttons dead.
  static AudioProcessingState resolveProcessingState({
    required AudioProcessingState previous,
    required AudioProcessingState next,
    bool allowIdle = false,
  }) {
    if (!allowIdle &&
        next == AudioProcessingState.idle &&
        previous != AudioProcessingState.idle) {
      return AudioProcessingState.ready;
    }
    return next;
  }

  /// Publishes the now-playing card (title, artist, cover).
  void nowPlaying(MediaItem item) => mediaItem.add(item);

  /// Re-publishes the media session state. Needed for the modes that are not
  /// driven by the audio engine (YouTube audio-only, silent lyric timer) and
  /// whenever we pause/resume by ourselves.
  void pushState({
    bool? playing,
    Duration? position,
    AudioProcessingState? processingState,
    bool allowIdle = false,
  }) {
    final current = playbackState.valueOrNull;
    final isPlaying = playing ?? player.playing;
    final prevState = current?.processingState ?? AudioProcessingState.idle;
    final nextState = resolveProcessingState(
      previous: prevState,
      next: processingState ?? _processingState(),
      allowIdle: allowIdle,
    );
    playbackState.add(
      (current ?? PlaybackState()).copyWith(
        controls: controlsFor(isPlaying),
        androidCompactActionIndices: const [0, 1, 2],
        systemActions: defaultSystemActions,
        processingState: nextState,
        playing: isPlaying,
        updatePosition: position ?? player.position,
        bufferedPosition: player.bufferedPosition,
        speed: player.speed > 0 ? player.speed : 1.0,
      ),
    );
  }

  AudioProcessingState _processingState() => switch (player.processingState) {
        ProcessingState.idle => AudioProcessingState.idle,
        ProcessingState.loading => AudioProcessingState.loading,
        ProcessingState.buffering => AudioProcessingState.buffering,
        ProcessingState.ready => AudioProcessingState.ready,
        ProcessingState.completed => AudioProcessingState.completed,
      };

  @override
  Future<void> play() async {
    final callback = onPlayRequested;
    if (callback != null) {
      await callback();
    } else {
      await player.play();
    }
  }

  @override
  Future<void> pause() async {
    final callback = onPauseRequested;
    if (callback != null) {
      await callback();
    } else {
      await player.pause();
    }
  }

  @override
  Future<void> click([MediaButton button = MediaButton.media]) async {
    switch (button) {
      case MediaButton.media:
        final toggle = onTogglePlayRequested;
        if (toggle != null) {
          await toggle();
        } else if (playbackState.valueOrNull?.playing == true) {
          await pause();
        } else {
          await play();
        }
        break;
      case MediaButton.next:
        await skipToNext();
        break;
      case MediaButton.previous:
        await skipToPrevious();
        break;
    }
  }

  @override
  Future<void> skipToNext() async {
    await onNextRequested?.call();
  }

  @override
  Future<void> skipToPrevious() async {
    await onPreviousRequested?.call();
  }

  @override
  Future<void> seek(Duration position) async {
    final callback = onSeekRequested;
    if (callback != null) {
      await callback(position.inMilliseconds / 1000.0);
    } else {
      await player.seek(position);
    }
  }

  @override
  Future<void> onTaskRemoved() async {
    // Keep background playback alive even when the user removes LyricStage from
    // the Android Recents panel. Re-publish active state so the media card stays
    // responsive on Samsung/Xiaomi/Pixel panels.
    if (player.playing || playbackState.valueOrNull?.playing == true) {
      pushState(playing: true);
    }
  }

  @override
  Future<void> onNotificationDeleted() async {
    // Only stop when the user explicitly dismisses the playback notification
    // while not playing.
    if (!player.playing && playbackState.valueOrNull?.playing != true) {
      await stop();
    }
  }

  @override
  Future<void> stop() async {
    await onPauseRequested?.call();
    await player.stop();
    await super.stop();
  }
}
