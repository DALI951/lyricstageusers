import 'package:flutter_test/flutter_test.dart';
import 'package:lyricstage_mobile/models/song.dart';
import 'package:lyricstage_mobile/services/karaoke_schedule.dart';

void main() {
  group('Adaptive mobile karaoke timing engine', () {
    test('countSyllables handles Latin silent-e, Arabic, and CJK', () {
      expect(countSyllables('time'), 1);
      expect(countSyllables('little'), 2);
      expect(countSyllables('unbelievable'), 5);
      expect(countSyllables('歌が聞こえる'), 6);
      expect(countSyllables('حبيبي'), greaterThanOrEqualTo(2));
    });

    test('computeSongPace distinguishes fast rap from slow ballads', () {
      final rapCues = [
        const LyricCue(id: 0, text: '[Music]', startMs: 0, endMs: 5000),
        const LyricCue(
          id: 1,
          text: 'Moving fast through the night never gonna slow down',
          startMs: 5000,
          endMs: 6500,
        ),
        const LyricCue(
          id: 2,
          text: 'Every syllable hits like thunder on the beat right now',
          startMs: 6500,
          endMs: 8200,
        ),
        const LyricCue(
          id: 3,
          text: 'Running past every shadow till we finally reach the crown',
          startMs: 8200,
          endMs: 9900,
        ),
      ];

      final balladCues = [
        const LyricCue(id: 0, text: 'Stay with me tonight', startMs: 0, endMs: 2400),
        const LyricCue(id: 1, text: 'Hold my hand so tight', startMs: 3000, endMs: 5600),
        const LyricCue(id: 2, text: 'Watch the fading light', startMs: 6000, endMs: 8700),
        const LyricCue(id: 3, text: 'Everything feels right', startMs: 9000, endMs: 11800),
      ];

      final rapPace = computeSongPace(rapCues);
      final balladPace = computeSongPace(balladCues);
      expect(rapPace.msPerSyllable, lessThan(170));
      expect(balladPace.msPerSyllable, greaterThan(320));
    });

    test('clamps overlapping rolling captions using nextCueStartMs', () {
      const cue = LyricCue(
        id: 0,
        text: 'Look at the sky we are ready to fly',
        startMs: 1000,
        endMs: 9000,
      );
      final sched = buildWordSchedule(
        cue: cue,
        displayText: cue.text,
        nextCueStartMs: 3200,
      );
      expect(sched.flat.last.endMs, lessThanOrEqualTo(3200));
    });

    test('adds real breath pauses after commas instead of stretching words', () {
      const cue = LyricCue(
        id: 0,
        text: 'Stop. Breathe, and run',
        startMs: 0,
        endMs: 4000,
      );
      final sched = buildWordSchedule(cue: cue, displayText: cue.text);
      final sentenceGap = sched.flat[1].startMs - sched.flat[0].endMs;
      final commaGap = sched.flat[2].startMs - sched.flat[1].endMs;
      expect(sentenceGap, greaterThanOrEqualTo(140));
      expect(commaGap, greaterThanOrEqualTo(70));
      expect(sentenceGap, greaterThan(commaGap));
      expect(sched.flat[3].startMs - sched.flat[2].endMs, lessThanOrEqualTo(5));
    });

    test('rejects burst-collapsed 100ms STT lines and repairs clipped 100ms stubs', () {
      const collapsed = [
        WordSpan(text: 'I', startMs: 1000, endMs: 1100),
        WordSpan(text: 'cant', startMs: 1100, endMs: 1200),
        WordSpan(text: 'get', startMs: 1200, endMs: 1300),
        WordSpan(text: 'this', startMs: 1300, endMs: 1400),
        WordSpan(text: 'feeling', startMs: 1400, endMs: 1500),
        WordSpan(text: 'out', startMs: 1500, endMs: 1600),
        WordSpan(text: 'of', startMs: 1600, endMs: 1700),
        WordSpan(text: 'my', startMs: 1700, endMs: 1800),
        WordSpan(text: 'head', startMs: 1800, endMs: 1900),
      ];
      expect(sanitizeWordTimings(collapsed, 1000, 6000), isNull);

      const stubbed = [
        WordSpan(text: 'Glowing', startMs: 1000, endMs: 1100),
        WordSpan(text: 'lights', startMs: 1650, endMs: 1750),
        WordSpan(text: 'keep', startMs: 2250, endMs: 2350),
        WordSpan(text: 'shining', startMs: 2800, endMs: 2900),
      ];
      final repaired = sanitizeWordTimings(
        stubbed,
        1000,
        4200,
        songPace: const SongPace(msPerSyllable: 240, p75MsPerSyllable: 300, sampleCount: 10),
      );
      expect(repaired, isNotNull);
      expect(repaired![0].startMs, 1000);
      expect(repaired[0].endMs, greaterThanOrEqualTo(1500));
      expect(repaired[3].endMs, greaterThanOrEqualTo(3300));
    });

    test('caps pathological YouTube ASR last-word tail stretches', () {
      const beats = [
        BeatPoint(timeMs: 10000, progress: 0.0),
        BeatPoint(timeMs: 10300, progress: 0.2),
        BeatPoint(timeMs: 10600, progress: 0.42),
        BeatPoint(timeMs: 10900, progress: 0.65),
        BeatPoint(timeMs: 11160, progress: 0.83),
        BeatPoint(timeMs: 13520, progress: 1.0),
      ];
      final cleaned = sanitizeBeatCurve(beats, 10000, 14000);
      expect(cleaned, isNotNull);
      expect(cleaned!.last.timeMs, lessThan(12000));
    });

    test('aligns YouTube char-indexed beats without short-word skew', () {
      const cue = LyricCue(
        id: 0,
        text: 'I am supercalifragilistic',
        startMs: 0,
        endMs: 4000,
        beats: [
          BeatPoint(timeMs: 0, progress: 0.0),
          BeatPoint(timeMs: 200, progress: 1 / 23),
          BeatPoint(timeMs: 500, progress: 3 / 23),
          BeatPoint(timeMs: 4000, progress: 1.0),
        ],
      );
      final sched = buildWordSchedule(cue: cue, displayText: cue.text);
      expect((sched.flat[0].endMs - 200).abs(), lessThanOrEqualTo(5));
      expect((sched.flat[1].endMs - 500).abs(), lessThanOrEqualTo(5));
      expect((sched.flat[2].startMs - 500).abs(), lessThanOrEqualTo(5));
    });
  });
}
