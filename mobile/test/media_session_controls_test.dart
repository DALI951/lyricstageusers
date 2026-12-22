import 'package:audio_service/audio_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricstage_mobile/services/media_session.dart';

/// Regression suite for "the lock-screen / notification card has no Previous,
/// Next or Pause buttons".
///
/// `just_audio_background` built its buttons from the just_audio playlist, and
/// the app plays one file at a time, so `hasNext` / `hasPrevious` were always
/// false. Our own handler must always expose the three buttons.
void main() {
  List<MediaAction> actions(bool playing) =>
      LyricStageAudioHandler.controlsFor(playing).map((c) => c.action).toList();

  test('paused: Previous, Play, Next', () {
    expect(actions(false), [
      MediaAction.skipToPrevious,
      MediaAction.play,
      MediaAction.skipToNext,
    ]);
  });

  test('playing: Previous, Pause, Next', () {
    expect(actions(true), [
      MediaAction.skipToPrevious,
      MediaAction.pause,
      MediaAction.skipToNext,
    ]);
  });

  test('there are always exactly three compact buttons', () {
    // Samsung shows the compact row, so three is the maximum that fits.
    expect(LyricStageAudioHandler.controlsFor(true).length, 3);
    expect(LyricStageAudioHandler.controlsFor(false).length, 3);
  });

  test('defaultSystemActions always advertises AOD/lockscreen transport actions',
      () {
    expect(
      LyricStageAudioHandler.defaultSystemActions,
      containsAll(<MediaAction>[
        MediaAction.play,
        MediaAction.pause,
        MediaAction.playPause,
        MediaAction.skipToNext,
        MediaAction.skipToPrevious,
        MediaAction.seek,
      ]),
    );
  });

  test('resolveProcessingState prevents active -> idle kill during track switch',
      () {
    expect(
      LyricStageAudioHandler.resolveProcessingState(
        previous: AudioProcessingState.ready,
        next: AudioProcessingState.idle,
      ),
      AudioProcessingState.ready,
    );
    expect(
      LyricStageAudioHandler.resolveProcessingState(
        previous: AudioProcessingState.loading,
        next: AudioProcessingState.idle,
      ),
      AudioProcessingState.ready,
    );
    // Explicit stop() is still allowed to transition to idle.
    expect(
      LyricStageAudioHandler.resolveProcessingState(
        previous: AudioProcessingState.ready,
        next: AudioProcessingState.idle,
        allowIdle: true,
      ),
      AudioProcessingState.idle,
    );
    // Initial cold-start idle stays idle.
    expect(
      LyricStageAudioHandler.resolveProcessingState(
        previous: AudioProcessingState.idle,
        next: AudioProcessingState.idle,
      ),
      AudioProcessingState.idle,
    );
  });
}
