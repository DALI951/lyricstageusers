import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricstage_mobile/models/song.dart';
import 'package:lyricstage_mobile/screens/lyrics_rescan_sheet.dart';
import 'package:lyricstage_mobile/services/library_repo.dart';
import 'package:lyricstage_mobile/services/lyrics_engine.dart';
import 'package:lyricstage_mobile/services/sync_manager.dart';

SongRecord _makeSong({
  required String id,
  required String title,
  String source = 'youtube',
  String timingSource = 'none',
  String lyricsEngineVersion = '',
  String lyricsOrigin = '',
  int? lyricsUpdatedAt,
  bool hasCue = true,
}) {
  return SongRecord(
    id: id,
    source: source,
    title: title,
    artist: 'Artist',
    timingSource: timingSource,
    lyricsEngineVersion: lyricsEngineVersion,
    lyricsOrigin: lyricsOrigin,
    lyricsUpdatedAt: lyricsUpdatedAt,
    cues: hasCue
        ? const [
            LyricCue(
              id: 0,
              text: 'Hello world',
              startMs: 1000,
              endMs: 4000,
              vocalStartMs: 1000,
              vocalEndMs: 4000,
            ),
          ]
        : const [],
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  );
}

void main() {
  test('SongRecord round-trips lyricsEngineVersion, lyricsOrigin, and lyricsUpdatedAt in JSON', () {
    final s = _makeSong(
      id: 'song_1',
      title: 'Midnight',
      timingSource: 'lrclib',
      lyricsEngineVersion: LyricsEngine.currentVersion,
      lyricsOrigin: 'db:lrclib+auto-align',
      lyricsUpdatedAt: 1760000000000,
    );
    final json = s.toPortableJson();
    expect(json['lyricsEngineVersion'], LyricsEngine.currentVersion);
    expect(json['lyricsOrigin'], 'db:lrclib+auto-align');
    expect(json['lyricsUpdatedAt'], 1760000000000);

    final parsed = SongRecord.fromJson(json);
    expect(parsed.lyricsEngineVersion, LyricsEngine.currentVersion);
    expect(parsed.lyricsOrigin, 'db:lrclib+auto-align');
    expect(parsed.lyricsUpdatedAt, 1760000000000);
    expect(
      LyricsEngine.formatSongBadge(parsed),
      'LRCLIB · Aligned · v${LyricsEngine.currentVersion}',
    );
  });

  test('LyricsEngine selects songs across all scopes including ALL songs even with existing lyrics', () {
    final songs = [
      _makeSong(
        id: 'legacy_asr',
        title: 'Old YT ASR',
        timingSource: 'yt-asr',
        lyricsEngineVersion: '',
      ),
      _makeSong(
        id: 'current_db',
        title: 'Fresh DB',
        timingSource: 'lrclib',
        lyricsOrigin: 'db:lrclib',
        lyricsEngineVersion: LyricsEngine.currentVersion,
      ),
      _makeSong(
        id: 'manual_tap',
        title: 'Hand Synced',
        timingSource: 'manual',
        lyricsOrigin: 'manual:tap-sync',
        lyricsEngineVersion: '2.6.0',
      ),
      _makeSong(
        id: 'missing',
        title: 'Empty',
        timingSource: 'none',
        hasCue: false,
      ),
    ];

    expect(LyricsEngine.isOutdated(songs[0]), isTrue);
    expect(LyricsEngine.isOutdated(songs[1]), isFalse);
    expect(LyricsEngine.isManualLyrics(songs[2]), isTrue);

    final outdated = LyricsEngine.selectSongsForRescan(
      songs,
      scope: LyricsEngine.scopeOutdated,
      protectManual: true,
    );
    expect(outdated.map((s) => s.id).toList(), ['legacy_asr', 'missing']);

    final allProtected = LyricsEngine.selectSongsForRescan(
      songs,
      scope: LyricsEngine.scopeAll,
      protectManual: true,
    );
    expect(
      allProtected.map((s) => s.id).toList(),
      ['legacy_asr', 'current_db', 'missing'],
    );

    final allUnprotected = LyricsEngine.selectSongsForRescan(
      songs,
      scope: LyricsEngine.scopeAll,
      protectManual: false,
    );
    expect(allUnprotected.length, 4);

    final aiAsr = LyricsEngine.selectSongsForRescan(
      songs,
      scope: LyricsEngine.scopeAiAndAsr,
      protectManual: true,
    );
    expect(aiAsr.map((s) => s.id).toList(), ['legacy_asr']);

    final bd = LyricsEngine.computeBreakdown(songs);
    expect(bd.total, 4);
    expect(bd.currentCount, 1);
    expect(bd.outdatedCount, 3);
    expect(bd.manualCount, 1);
    expect(bd.aiAsrCount, 1);
    expect(bd.dbCount, 1);
    expect(bd.missingCount, 1);
  });

  testWidgets('LyricsRescanSheet renders policy controls, All Songs scope, and Protect Manual toggle',
      (tester) async {
    tester.view.physicalSize = const Size(1080, 2400);
    tester.view.devicePixelRatio = 2.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final repo = LibraryRepository();
    final sync = SyncManager(repo);

    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData.dark(),
        home: Scaffold(
          body: LyricsRescanSheet(repo: repo, sync: sync),
        ),
      ),
    );
    await tester.pump();

    expect(find.textContaining('Rescan Studio'), findsOneWidget);
    expect(find.text('New Songs Only'), findsOneWidget);
    expect(find.text('Auto-Upgrade Outdated on Play'), findsOneWidget);
    expect(find.text('All Songs (even with lyrics)'), findsOneWidget);
    expect(find.text('Protect manually edited & Tap-Synced lyrics'), findsOneWidget);
  });
}
