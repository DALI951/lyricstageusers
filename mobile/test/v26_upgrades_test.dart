import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:lyricstage_mobile/models/song.dart';
import 'package:lyricstage_mobile/services/library_repo.dart';
import 'package:lyricstage_mobile/services/player_controller.dart';
import 'package:lyricstage_mobile/services/updater_service.dart';

void main() {
  test('PlayerController setLoopRange and setPlaybackRate clamp cleanly', () async {
    TestWidgetsFlutterBinding.ensureInitialized();
    SharedPreferences.setMockInitialValues({});
    final dir = await Directory.systemTemp.createTemp('ls_v26_test_');
    addTearDown(() async {
      if (await dir.exists()) await dir.delete(recursive: true);
    });

    final repo = LibraryRepository();
    await repo.init(customRootDir: dir);
    addTearDown(repo.dispose);
    await repo.upsertSong(SongRecord(
      id: 's1',
      source: 'local',
      title: 'Chorus Practice',
      artist: 'Artist',
      durationSec: 180,
      cues: const [
        LyricCue(id: 0, text: 'Verse line', section: 'Verse 1', startMs: 5000, endMs: 12000),
        LyricCue(id: 1, text: 'Chorus line', section: 'Chorus', startMs: 40000, endMs: 55000),
      ],
      createdAt: 1000,
      updatedAt: 1000,
    ));

    final player = PlayerController(repo);
    addTearDown(player.dispose);

    player.viewSong('s1');
    player.setLoopRange(40.0, 55.0);
    expect(player.hasActiveLoop, isTrue);
    expect(player.loopA, 40.0);
    expect(player.loopB, 55.0);

    // Invalid (too short / inverted) loop range is ignored without wiping existing loop
    player.setLoopRange(60.0, 60.1);
    expect(player.loopA, 40.0);
    expect(player.loopB, 55.0);

    await player.setPlaybackRate(1.15);
    expect(player.playbackRate, closeTo(1.15, 0.001));

    await player.setPlaybackRate(9.0);
    expect(player.playbackRate, 2.0);

    await player.setPlaybackRate(0.1);
    expect(player.playbackRate, 0.5);
  });

  test('UpdaterService parses HTTP Content-Range totals and UpdateDownloadState maps cleanly', () {
    expect(UpdaterService.parseContentRangeTotal('bytes 1024-4095/4096'), 4096);
    expect(UpdaterService.parseContentRangeTotal('bytes 0-99/*'), isNull);
    expect(UpdaterService.parseContentRangeTotal(null), isNull);

    final ready = UpdateDownloadState.fromMap({
      'status': 'ready',
      'tag': 'v2.6.2',
      'progress': 1.0,
      'bytesDownloaded': 42000000,
      'totalBytes': 42000000,
      'label': 'Update v2.6.2 ready — tap to install',
      'apkPath': '/data/user/0/app/files/updates/lyricstage-v2.6.2.apk',
      'verifiedSha256': true,
    });
    expect(ready.isReady, isTrue);
    expect(ready.isActive, isFalse);
    expect(ready.verifiedSha256, isTrue);

    final waiting = UpdateDownloadState.fromMap({
      'status': 'waiting_network',
      'tag': 'v2.6.2',
      'progress': 0.45,
      'label': 'Network changed — saved 45%, resuming…',
    });
    expect(waiting.isActive, isTrue);
    expect(waiting.isWaitingNetwork, isTrue);
    expect(waiting.isReady, isFalse);
  });
}
