import 'dart:async';
import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:just_audio/just_audio.dart';
import 'package:lyricstage_mobile/models/song.dart';
import 'package:lyricstage_mobile/services/library_repo.dart';
import 'package:lyricstage_mobile/services/player_controller.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Faithful ExoPlayer / just_audio double that reproduces real track-end
/// `PlayerState` behavior:
///   - Reaching track end emits `PlayerState(true, ProcessingState.completed)`
///     (in `just_audio`, `playWhenReady` remains `true` at `STATE_ENDED`).
///   - Calling `pause()` while `completed` emits `(false, completed)`.
///   - Calling `setAudioSource()` transitions through `loading -> ready`.
class _FakeAudioPlayer implements AudioPlayer {
  final _stateCtrl = StreamController<PlayerState>.broadcast();
  final _durCtrl = StreamController<Duration?>.broadcast();
  final _evtCtrl = StreamController<PlaybackEvent>.broadcast();

  bool _playing = false;
  ProcessingState _procState = ProcessingState.idle;
  Duration _pos = Duration.zero;
  Duration? _dur = const Duration(seconds: 180);
  double _speed = 1.0;
  final List<String> loadedPaths = [];

  @override
  bool get playing => _playing;

  @override
  ProcessingState get processingState => _procState;

  @override
  Duration get position => _pos;

  @override
  Duration? get duration => _dur;

  @override
  double get speed => _speed;

  @override
  Stream<PlayerState> get playerStateStream => _stateCtrl.stream;

  @override
  Stream<Duration?> get durationStream => _durCtrl.stream;

  @override
  Stream<PlaybackEvent> get playbackEventStream => _evtCtrl.stream;

  void _emitState() {
    if (!_stateCtrl.isClosed) {
      _stateCtrl.add(PlayerState(_playing, _procState));
    }
  }

  /// Simulates ExoPlayer naturally reaching the end of the active audio file.
  void simulateTrackCompleted() {
    _pos = _dur ?? const Duration(seconds: 180);
    _procState = ProcessingState.completed;
    // Notice `_playing` stays `true` just like real ExoPlayer `playWhenReady`!
    _emitState();
  }

  @override
  Future<Duration?> setAudioSource(
    AudioSource source, {
    bool preload = true,
    int? initialIndex,
    Duration? initialPosition,
  }) async {
    if (source is UriAudioSource) {
      loadedPaths.add(source.uri.toFilePath());
    }
    _procState = ProcessingState.loading;
    _emitState();
    await Future<void>.delayed(const Duration(milliseconds: 5));
    _pos = initialPosition ?? Duration.zero;
    _dur = const Duration(seconds: 180);
    _procState = ProcessingState.ready;
    _emitState();
    if (!_durCtrl.isClosed) _durCtrl.add(_dur);
    return _dur;
  }

  @override
  Future<void> play() async {
    if (_procState == ProcessingState.completed) {
      // Mirrors real just_audio: calling play() on a completed player without
      // seeking/reloading does NOT restart playback!
      return;
    }
    _playing = true;
    _emitState();
  }

  @override
  Future<void> pause() async {
    _playing = false;
    _emitState();
  }

  @override
  Future<void> stop() async {
    _playing = false;
    _procState = ProcessingState.idle;
    _emitState();
  }

  @override
  Future<void> seek(Duration? position, {int? index}) async {
    _pos = position ?? Duration.zero;
    if (_procState == ProcessingState.completed && _pos < (_dur ?? Duration.zero)) {
      _procState = ProcessingState.ready;
      _emitState();
    }
  }

  @override
  Future<void> setVolume(double volume) async {}

  @override
  Future<void> setSpeed(double speed) async {
    _speed = speed;
  }

  @override
  Future<void> setPitch(double pitch) async {}

  @override
  Future<void> dispose() async {
    await _stateCtrl.close();
    await _durCtrl.close();
    await _evtCtrl.close();
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

Future<void> _pumpMicrotasks() async {
  for (var i = 0; i < 8; i++) {
    await Future<void>.delayed(const Duration(milliseconds: 15));
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('PlayerController auto-advances across Track 1 -> 2 -> 3 -> 4 without epoch poisoning',
      () async {
    SharedPreferences.setMockInitialValues({});
    final tmp = await Directory.systemTemp.createTemp('ls_autonext_');
    addTearDown(() async {
      await _pumpMicrotasks();
      if (await tmp.exists()) {
        await tmp.delete(recursive: true);
      }
    });

    final repo = LibraryRepository();
    await repo.init(customRootDir: tmp);

    final now = DateTime.now().millisecondsSinceEpoch;
    final ids = ['song_1', 'song_2', 'song_3', 'song_4'];
    for (var i = 0; i < ids.length; i++) {
      final id = ids[i];
      await repo.upsertSong(
        SongRecord(
          id: id,
          source: 'local',
          title: 'Track ${i + 1}',
          artist: 'Artist',
          durationSec: 180,
          createdAt: now - i * 1000,
          updatedAt: now - i * 1000,
        ),
        triggerSync: false,
      );
      await repo.saveLocalAudioBytes(id, [0x49, 0x44, 0x33, 0x03, 0x00, i]);
    }

    final fakeAudio = _FakeAudioPlayer();
    final player = PlayerController(repo, audio: fakeAudio);
    addTearDown(player.dispose);

    player.setQueue(ids, startId: 'song_1');
    await player.playSong('song_1');
    expect(player.playingSong?.id, 'song_1');
    expect(player.isPlaying, isTrue);

    // Track 1 ends -> must advance to Track 2
    fakeAudio.simulateTrackCompleted();
    await _pumpMicrotasks();
    expect(player.playingSong?.id, 'song_2',
        reason: 'Track 1 completion must advance to Track 2');
    expect(player.isPlaying, isTrue);

    // Track 2 ends -> MUST advance to Track 3 (previously poisoned by pause() at completed!)
    fakeAudio.simulateTrackCompleted();
    await _pumpMicrotasks();
    expect(player.playingSong?.id, 'song_3',
        reason: 'Track 2 completion must advance to Track 3');
    expect(player.isPlaying, isTrue);

    // Track 3 ends -> MUST advance to Track 4
    fakeAudio.simulateTrackCompleted();
    await _pumpMicrotasks();
    expect(player.playingSong?.id, 'song_4',
        reason: 'Track 3 completion must advance to Track 4');
    expect(player.isPlaying, isTrue);

    // Track 4 ends (last song, repeat off) -> stops cleanly
    fakeAudio.simulateTrackCompleted();
    await _pumpMicrotasks();
    expect(player.playingSong?.id, 'song_4');
    expect(player.isPlaying, isFalse);

    // Tapping togglePlay on a completed track must restart it cleanly
    await player.togglePlay();
    await _pumpMicrotasks();
    expect(player.isPlaying, isTrue);
    expect(fakeAudio.processingState, ProcessingState.ready);
  });

  test('PlayerController Repeat One loops the same track repeatedly without locking up',
      () async {
    SharedPreferences.setMockInitialValues({});
    final tmp = await Directory.systemTemp.createTemp('ls_repeat1_');
    addTearDown(() async {
      await _pumpMicrotasks();
      if (await tmp.exists()) {
        await tmp.delete(recursive: true);
      }
    });

    final repo = LibraryRepository();
    await repo.init(customRootDir: tmp);
    final now = DateTime.now().millisecondsSinceEpoch;
    await repo.upsertSong(
      SongRecord(
        id: 'loop_me',
        source: 'local',
        title: 'Loop Song',
        durationSec: 120,
        createdAt: now,
        updatedAt: now,
      ),
      triggerSync: false,
    );
    await repo.saveLocalAudioBytes('loop_me', [0x49, 0x44, 0x33, 0x03, 0x00]);

    final fakeAudio = _FakeAudioPlayer();
    final player = PlayerController(repo, audio: fakeAudio);
    addTearDown(player.dispose);

    player.repeatMode = RepeatModeKind.one;
    await player.playSong('loop_me');
    expect(fakeAudio.loadedPaths.length, 1);

    // Loop 1
    fakeAudio.simulateTrackCompleted();
    await _pumpMicrotasks();
    expect(fakeAudio.loadedPaths.length, 2);
    expect(player.isPlaying, isTrue);

    // Loop 2
    fakeAudio.simulateTrackCompleted();
    await _pumpMicrotasks();
    expect(fakeAudio.loadedPaths.length, 3);
    expect(player.isPlaying, isTrue);
  });
}
