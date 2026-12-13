import 'dart:math';
import 'package:flutter_test/flutter_test.dart';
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
}
