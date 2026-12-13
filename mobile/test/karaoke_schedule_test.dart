import 'package:flutter_test/flutter_test.dart';
import 'package:lyricstage_mobile/models/song.dart';
import 'package:lyricstage_mobile/services/karaoke_schedule.dart';

/// Regression suite for phone karaoke (2026-12-10).
///
/// The Android app used to highlight words ONLY when a song carried Gemini
/// word timestamps (`cue.words`), so 18 of 20 library songs showed a static
/// line while the PC app sang along word-by-word. Every cue must now produce a
/// complete, monotonic word timeline.
void main() {
  LyricCue cue({
    int startMs = 1000,
    int endMs = 5000,
    int vocalStartMs = -1,
    int vocalEndMs = -1,
    List<WordSpan>? words,
    List<BeatPoint>? beats,
  }) =>
      LyricCue(
        id: 0,
        text: 'I woke up in the glow of a screen',
        startMs: startMs,
        endMs: endMs,
        vocalStartMs: vocalStartMs,
        vocalEndMs: vocalEndMs,
        words: words,
        beats: beats,
      );

  group('buildWordSchedule', () {
    test('uses real Gemini word timestamps when present', () {
      final c = cue(words: const [
        WordSpan(text: 'I', startMs: 1000, endMs: 1200),
        WordSpan(text: 'woke', startMs: 1200, endMs: 1600),
        WordSpan(text: 'up', startMs: 1600, endMs: 1900),
      ]);
      final s = buildWordSchedule(cue: c, displayText: c.text);
      expect(s.totalWords, 3);
      expect(s.flat.map((w) => w.text), ['I', 'woke', 'up']);
      expect(s.flat[1].startMs, 1200);
      expect(s.flat[2].endMs, 1900);
    });

    test('interpolates a word timeline for cues WITHOUT word timings', () {
      final c = cue();
      final s = buildWordSchedule(cue: c, displayText: c.text);

      expect(s.totalWords, 9, reason: 'every word must be scheduled');
      expect(s.flat.first.startMs, greaterThanOrEqualTo(c.startMs));
      expect(s.flat.last.endMs, lessThanOrEqualTo(c.endMs));
      for (var i = 1; i < s.flat.length; i++) {
        expect(s.flat[i].startMs,
            greaterThanOrEqualTo(s.flat[i - 1].startMs),
            reason: 'word times must be monotonic');
      }
    });

    test('respects the vocal window so words do not drift into silence', () {
      final c = cue(vocalStartMs: 2000, vocalEndMs: 3000);
      final s = buildWordSchedule(cue: c, displayText: c.text);
      expect(s.flat.first.startMs, 2000);
      expect(s.flat.last.endMs, lessThanOrEqualTo(3000));
    });

    test('honours PC beat curves when the cue carries them', () {
      final c = cue(
        startMs: 0,
        endMs: 4000,
        vocalStartMs: 0,
        vocalEndMs: 4000,
        beats: const [
          BeatPoint(timeMs: 0, progress: 0),
          BeatPoint(timeMs: 1000, progress: 0.9),
          BeatPoint(timeMs: 4000, progress: 1),
        ],
      );
      final s = buildWordSchedule(cue: c, displayText: 'la la la la');
      expect(s.totalWords, 4);
      // 90% of the words land in the first second of a 4s cue.
      expect(s.flat[3].startMs, lessThan(2000));
    });

    test('ignores word timings for translated tracks (they never match)', () {
      final c = cue(words: const [
        WordSpan(text: 'I', startMs: 1000, endMs: 1200),
        WordSpan(text: 'woke', startMs: 1200, endMs: 1600),
      ]);
      final s = buildWordSchedule(
        cue: c,
        displayText: 'Je me suis réveillé dans la lueur d un écran',
        isOriginalTrack: false,
      );
      expect(s.flat.map((w) => w.text).first, 'Je');
    });

    test('splits CJK lines into individual characters', () {
      final c = LyricCue(id: 1, text: '歌が聞こえる', startMs: 0, endMs: 3000);
      final s = buildWordSchedule(cue: c, displayText: '歌が聞こえる');
      expect(s.totalWords, 6);
    });

    test('empty lyric text yields an empty schedule instead of throwing', () {
      final c = LyricCue(id: 2, text: '', startMs: 0, endMs: 1000);
      expect(buildWordSchedule(cue: c, displayText: '').isEmpty, isTrue);
    });
  });

  group('getWordState', () {
    const w = KaraokeWord(text: 'glow', index: 0, startMs: 1000, endMs: 2000);

    test('upcoming before its start', () {
      expect(getWordState(w, 500).isUpcoming, isTrue);
    });

    test('progresses through the word while it is sung', () {
      final mid = getWordState(w, 1500);
      expect(mid.isActive, isTrue);
      expect(mid.progress, closeTo(0.5, 0.001));
    });

    test('lit at and after its end', () {
      expect(getWordState(w, 2000).isLit, isTrue);
      expect(getWordState(w, 9000).progress, 1);
    });
  });

  test('lineProgress sweeps from 0 to 1 across the line', () {
    final c = cue();
    final s = buildWordSchedule(cue: c, displayText: c.text);
    expect(lineProgress(s, 0), 0);
    expect(lineProgress(s, 5000), closeTo(1, 0.001));
    final mid = lineProgress(s, 3000);
    expect(mid, greaterThan(0.2));
    expect(mid, lessThan(0.9));
  });

  test('highlight sweeps left-to-right and never lights words in reverse', () {
    final c = cue();
    final s = buildWordSchedule(cue: c, displayText: c.text);
    final litAt = <int>[];
    for (var t = c.startMs; t <= c.endMs; t += 200) {
      litAt.add(s.flat.where((w) => getWordState(w, t).progress > 0).length);
    }
    for (var i = 1; i < litAt.length; i++) {
      expect(litAt[i], greaterThanOrEqualTo(litAt[i - 1]),
          reason: 'karaoke must only move forward (t=${c.startMs + i * 200}ms)');
    }
    expect(litAt.first, 0);
    expect(litAt.last, s.totalWords);
  });

  test('cue JSON round-trip keeps vocal window, beats and words', () {
    final c = cue(
      vocalStartMs: 1200,
      vocalEndMs: 4400,
      beats: const [BeatPoint(timeMs: 1200, progress: 0)],
      words: const [WordSpan(text: 'I', startMs: 1200, endMs: 1500)],
    );
    final back = LyricCue.fromJson(c.toJson());
    expect(back.vocalStartMs, 1200);
    expect(back.vocalEndMs, 4400);
    expect(back.beats!.single.timeMs, 1200);
    expect(back.words!.single.text, 'I');
  });
}
