import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:lyricstage_mobile/models/song.dart';
import 'package:lyricstage_mobile/screens/edit_song_screen.dart';
import 'package:lyricstage_mobile/services/library_repo.dart';
import 'package:lyricstage_mobile/services/library_sort.dart';
import 'package:lyricstage_mobile/services/playback_queue.dart';

SongRecord _makeSong({
  required String id,
  required String title,
  String artist = '',
  int playCount = 0,
  int createdAt = 1000,
  int updatedAt = 1000,
  List<LyricCue> cues = const [],
}) {
  return SongRecord(
    id: id,
    source: 'paste',
    title: title,
    artist: artist,
    durationSec: 180,
    playCount: playCount,
    cues: cues,
    rawLyrics: cues.map((c) => c.text).join('\n'),
    timingSource: cues.isNotEmpty ? 'ai-word' : 'none',
    createdAt: createdAt,
    updatedAt: updatedAt,
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('PlaybackQueue Up-Next operations', () {
    test('insertNext places song immediately after current index and keeps cursor', () {
      final q = PlaybackQueue(ids: ['a', 'b', 'c', 'd'], index: 1); // current = b
      q.insertNext('d');
      expect(q.ids, ['a', 'b', 'd', 'c']);
      expect(q.currentId, 'b');
      expect(q.index, 1);

      // Moving an earlier item after current shifts current index cleanly
      q.insertNext('a');
      expect(q.ids, ['b', 'a', 'd', 'c']);
      expect(q.currentId, 'b');
      expect(q.index, 0);
    });

    test('enqueue appends new or moves non-active item to tail', () {
      final q = PlaybackQueue(ids: ['a', 'b', 'c'], index: 1); // current = b
      q.enqueue('z');
      expect(q.ids, ['a', 'b', 'c', 'z']);
      expect(q.currentId, 'b');

      q.enqueue('a');
      expect(q.ids, ['b', 'c', 'z', 'a']);
      expect(q.currentId, 'b');
      expect(q.index, 0);
    });

    test('move preserves currentId when dragging items around cursor', () {
      final q = PlaybackQueue(ids: ['a', 'b', 'c', 'd'], index: 1); // current = b
      // Flutter onReorderItem passes final target index directly: move index 0 -> index 2
      q.move(0, 2);
      expect(q.ids, ['b', 'c', 'a', 'd']);
      expect(q.currentId, 'b');
      expect(q.index, 0);

      // Moving current track itself updates cursor to its new slot
      q.move(0, 2);
      expect(q.ids, ['c', 'a', 'b', 'd']);
      expect(q.currentId, 'b');
      expect(q.index, 2);
    });

    test('removeAt and clearUpcoming adjust cursor safely', () {
      final q = PlaybackQueue(ids: ['a', 'b', 'c', 'd'], index: 2); // current = c
      q.removeAt(0); // remove 'a' before current
      expect(q.ids, ['b', 'c', 'd']);
      expect(q.currentId, 'c');
      expect(q.index, 1);

      q.clearUpcoming();
      expect(q.ids, ['b', 'c']);
      expect(q.currentId, 'c');
    });
  });

  group('LibrarySortMode view sorting', () {
    final songs = [
      _makeSong(id: 's1', title: 'Zephyr', artist: 'Bob', playCount: 2, createdAt: 300, updatedAt: 500),
      _makeSong(id: 's2', title: 'Alpha', artist: '', playCount: 9, createdAt: 100, updatedAt: 900),
      _makeSong(id: 's3', title: 'Moonlight', artist: 'Alice', playCount: 5, createdAt: 400, updatedAt: 200),
    ];

    test('supports recent, A-Z, artist (blanks last), mostPlayed, and newest', () {
      expect(sortSongsView(songs, LibrarySortMode.recent).map((s) => s.id), ['s2', 's1', 's3']);
      expect(sortSongsView(songs, LibrarySortMode.titleAsc).map((s) => s.id), ['s2', 's3', 's1']);
      expect(sortSongsView(songs, LibrarySortMode.artistAsc).map((s) => s.id), ['s3', 's1', 's2']);
      expect(sortSongsView(songs, LibrarySortMode.mostPlayed).map((s) => s.id), ['s2', 's3', 's1']);
      expect(sortSongsView(songs, LibrarySortMode.newest).map((s) => s.id), ['s3', 's1', 's2']);
    });
  });

  group('LibraryRepository playlist reorder and batch ops', () {
    late Directory tmp;
    late LibraryRepository repo;

    setUp(() async {
      SharedPreferences.setMockInitialValues({});
      tmp = await Directory.systemTemp.createTemp('ls_m2_repo_');
      repo = LibraryRepository();
      await repo.init(customRootDir: tmp);
    });

    tearDown(() async {
      repo.dispose();
      if (await tmp.exists()) await tmp.delete(recursive: true);
    });

    test('batch add, playlist drag-reorder, and batch delete keep tombstones clean', () async {
      await repo.upsertSong(_makeSong(id: 's1', title: 'One'));
      await repo.upsertSong(_makeSong(id: 's2', title: 'Two'));
      await repo.upsertSong(_makeSong(id: 's3', title: 'Three'));
      final pl = await repo.createPlaylist('Roadtrip');

      await repo.addSongsToPlaylist(pl.id, ['s1', 's2', 's3']);
      expect(repo.playlists.first.songIds, ['s1', 's2', 's3']);

      // Reorder s3 (index 2) to top (index 0)
      await repo.reorderPlaylistSongs(pl.id, 2, 0);
      expect(repo.playlists.first.songIds, ['s3', 's1', 's2']);

      // Batch delete s1 & s3
      await repo.deleteSongsBatch(['s1', 's3']);
      expect(repo.songs.map((s) => s.id), ['s2']);
      expect(repo.playlists.first.songIds, ['s2']);
      expect(repo.deletedSongs.containsKey('s1'), isTrue);
      expect(repo.deletedSongs.containsKey('s3'), isTrue);
    });
  });

  group('EditSongScreen Tap-to-Sync & lyric editing', () {
    test('buildCuesFromTapStamps computes crisp non-overlapping cue ranges', () {
      const existing = [
        LyricCue(id: 0, text: 'Line one', startMs: 0, endMs: 2000),
        LyricCue(id: 1, text: 'Line two', startMs: 2000, endMs: 4000),
        LyricCue(id: 2, text: 'Line three', startMs: 4000, endMs: 6000),
      ];
      final res = EditSongScreen.buildCuesFromTapStamps(
        existing,
        [1500, 4200, 7800],
        12.0,
      );
      expect(res.length, 3);
      expect(res[0].startMs, 1500);
      expect(res[0].endMs, 4120);
      expect(res[1].startMs, 4200);
      expect(res[1].endMs, 7720);
      expect(res[2].startMs, 7800);
      expect(res[2].endMs, greaterThan(7800));
    });

    test('rebuildCuesForEditedLyrics preserves timing when line count matches', () {
      final song = _makeSong(
        id: 'ed1',
        title: 'Test',
        cues: const [
          LyricCue(id: 0, text: 'Old line 1', startMs: 1200, endMs: 3400),
          LyricCue(id: 1, text: 'Old line 2', startMs: 3600, endMs: 6100),
        ],
      );
      final sameCount = EditSongScreen.rebuildCuesForEditedLyrics(
        song,
        'New line 1\nNew line 2',
      );
      expect(sameCount.timingSource, 'ai-word');
      expect(sameCount.cues.length, 2);
      expect(sameCount.cues[0].text, 'New line 1');
      expect(sameCount.cues[0].startMs, 1200);
      expect(sameCount.cues[1].endMs, 6100);

      final diffCount = EditSongScreen.rebuildCuesForEditedLyrics(
        song,
        'First\nSecond\nThird',
      );
      expect(diffCount.timingSource, 'bpm');
      expect(diffCount.cues.length, 3);
    });
  });
}
