import 'dart:math';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricstage_mobile/models/song.dart';
import 'package:lyricstage_mobile/services/playback_queue.dart';

/// Regression suite for the "next jumps between two songs" bug (2026-12-08).
///
/// Root cause: playNext() read its position from `repo.songs`, which is sorted
/// by `updatedAt`. Recording a play bumped that song to index 0, so "next" was
/// always index 1 — the track you just left. Playback ping-ponged forever.
void main() {
  const library = ['a', 'b', 'c', 'd', 'e'];

  test('next walks forward through the queue and stops at the end', () {
    final q = PlaybackQueue()..replace(library, startId: 'b');
    expect(q.index, 1);

    final visited = <String>[];
    for (var i = 0; i < 4; i++) {
      final next = q.nextId();
      if (next == null) break;
      visited.add(next);
      q.syncTo(next, library);
    }
    expect(visited, ['c', 'd', 'e']);
    expect(q.currentId, 'e');
    expect(q.nextId(), isNull, reason: 'no repeat: end of queue stops');
  });

  test('re-sorting the library mid-playback cannot move the cursor', () {
    final q = PlaybackQueue()..replace(library, startId: 'b');
    expect(q.currentId, 'b');

    // The old bug in one line: the played song gets bumped to the front.
    const resorted = ['b', 'a', 'c', 'd', 'e'];
    q.syncTo('b', resorted);

    expect(q.currentId, 'b');
    expect(q.nextId(), 'c', reason: 'next must follow the queue, not the sort');
  });

  test('playing a song keeps a stable cursor across repeated next calls', () {
    final q = PlaybackQueue()..replace(library, startId: 'a');
    final played = <String>[];
    for (var i = 0; i < 4; i++) {
      final next = q.nextId();
      if (next == null) break;
      played.add(next);
      // Simulate recordPlay -> upsertSong -> library re-sort.
      q.syncTo(next, [next, ...library.where((id) => id != next)]);
    }
    expect(played, ['b', 'c', 'd', 'e']);
    expect(played.toSet().length, played.length, reason: 'never revisit a track');
  });

  test('previous walks backwards and wraps only with repeat all', () {
    final q = PlaybackQueue()..replace(library, startId: 'c');
    expect(q.previousId(), 'b');
    q.syncTo('a', library);
    expect(q.previousId(), isNull);
    expect(q.previousId(repeatAll: true), 'e');
  });

  test('repeat all wraps forward to the first track', () {
    final q = PlaybackQueue()..replace(library, startId: 'e');
    expect(q.nextId(), isNull);
    expect(q.nextId(repeatAll: true), 'a');
  });

  test('deleting the playing song keeps the cursor inside the queue', () {
    final q = PlaybackQueue()..replace(library, startId: 'e');
    q.remove('e');
    expect(q.length, 4);
    expect(q.index, 3);
    expect(q.currentId, 'd');
  });

  test('shuffle never repeats the current track', () {
    final q = PlaybackQueue()..replace(library, startId: 'c');
    final rnd = Random(7);
    for (var i = 0; i < 50; i++) {
      final pick = q.randomOtherId(random: rnd);
      expect(pick, isNotNull);
      expect(pick, isNot('c'));
      expect(library.contains(pick), isTrue);
    }
  });

  test('first play builds the queue from the library and locates the song', () {
    final q = PlaybackQueue();
    expect(q.index, -1);
    q.syncTo('d', library);
    expect(q.ids, library);
    expect(q.index, 3);
    expect(q.nextId(), 'e');
  });

  test('setShuffle pins active track, walks all songs once, and restores original order', () {
    final q = PlaybackQueue()..replace(library, startId: 'c');
    q.setShuffle(true, random: Random(42));

    expect(q.isShuffled, isTrue);
    expect(q.index, 0);
    expect(q.currentId, 'c');
    expect(q.ids.toSet(), library.toSet());

    final visited = <String>[q.currentId!];
    while (true) {
      final n = q.nextId();
      if (n == null) break;
      q.syncTo(n, library);
      visited.add(q.currentId!);
    }
    expect(visited.length, library.length);
    expect(visited.toSet().length, library.length);

    final activeAtEnd = q.currentId!;
    q.setShuffle(false);
    expect(q.isShuffled, isFalse);
    expect(q.ids, library);
    expect(q.currentId, activeAtEnd);
  });

  test('pruneMissing and syncTo never wipe or scramble an active queue', () {
    final q = PlaybackQueue()..replace(library, startId: 'c');

    // Deleting 'a' (before cursor) shifts index down without changing order or resetting to 0
    final pruned = q.pruneMissing({'b', 'c', 'd', 'e'});
    expect(pruned, isTrue);
    expect(q.ids, ['b', 'c', 'd', 'e']);
    expect(q.currentId, 'c');
    expect(q.index, 1);

    // Syncing to a newly imported song inserts after cursor instead of wiping the queue
    q.syncTo('z_new', ['z_new', 'e', 'd', 'c', 'b']);
    expect(q.currentId, 'z_new');
    expect(q.nextId(), 'd');
    expect(q.previousId(), 'c');
  });

  test('toJson and restoreFromJson persist queue state and prune deleted IDs', () {
    final q = PlaybackQueue()..replace(library, startId: 'd');
    q.setShuffle(true, random: Random(9));
    final expectedSecond = q.nextId()!;
    q.syncTo(expectedSecond, library);

    final restored = PlaybackQueue();
    final ok = restored.restoreFromJson(q.toJson(), {'a', 'b', 'c', 'd', 'e'});
    expect(ok, isTrue);
    expect(restored.ids, q.ids);
    expect(restored.currentId, expectedSecond);
    expect(restored.isShuffled, isTrue);
  });

  test('findActiveCueIndex bridges micro breath gaps and applies subtle lookahead', () {
    const cues = [
      LyricCue(id: 0, text: 'Line 1', startMs: 1000, endMs: 3000),
      LyricCue(id: 1, text: 'Line 2', startMs: 3250, endMs: 5000),
      LyricCue(id: 2, text: 'After break', startMs: 9000, endMs: 11000),
    ];

    // 65ms lookahead before line 0
    expect(findActiveCueIndex(cues, 950).activeIdx, 0);
    // Still in intro before lookahead
    expect(findActiveCueIndex(cues, 500).activeIdx, -1);
    expect(findActiveCueIndex(cues, 500).nextIdx, 0);
    // 250ms breath gap between line 0 and line 1 stays bridged
    expect(findActiveCueIndex(cues, 3100).activeIdx, 0);
    // 4-second instrumental break is NOT bridged (allows countdown dots)
    expect(findActiveCueIndex(cues, 6500).activeIdx, -1);
    expect(findActiveCueIndex(cues, 6500).nextIdx, 2);
  });
}
