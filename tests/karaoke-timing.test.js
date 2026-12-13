import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  countSyllables,
  computeWordWeight,
  computePostWordPauseWeight,
  computeSongPace,
  sanitizeWordTimings,
  sanitizeBeatCurve,
  buildWordSchedule,
  isNonVocalCueText,
} from '../client/src/lib/karaoke.js';
import {
  computeVocalEnvelopeFromChannels,
  buildCueCadenceFromEnvelope,
} from '../client/src/lib/audio-cadence.js';
import {
  alignCuesToTranscriptWords,
  repairAndScoreWordTimings,
} from '../server/lib/word-aligner.js';

const require = createRequire(import.meta.url);
const { parseTimedText } = require('../server/lib/vendor/subtitle-parser.cjs');

test('countSyllables handles Latin, silent-e, Arabic, CJK, and Cyrillic accurately', () => {
  assert.equal(countSyllables('time'), 1);
  assert.equal(countSyllables('little'), 2);
  assert.equal(countSyllables('beautiful'), 3);
  assert.equal(countSyllables('unbelievable'), 5);
  assert.equal(countSyllables('歌が聞こえる'), 6);
  assert.ok(countSyllables('حبيبي') >= 2);
  assert.ok(countSyllables('I') === 1);
  assert.ok(computeWordWeight('unbelievable') > computeWordWeight('I') * 2);
});

test('post-word pauses create genuine breath gaps AFTER commas/periods instead of stretching words', () => {
  assert.equal(computePostWordPauseWeight('hello,', false, false), 0.65);
  assert.equal(computePostWordPauseWeight('done.', false, false), 1.2);
  assert.equal(computePostWordPauseWeight('end', true, false), 1.35);
  assert.equal(computePostWordPauseWeight('last.', false, true), 0);

  const cue = { id: 0, text: 'Stop. Breathe, and run', startMs: 0, endMs: 4000 };
  const sched = buildWordSchedule(cue, cue.text, true);
  const words = sched.lines[0];
  assert.equal(words.length, 4);
  // Sentence pause after "Stop." is bigger than comma pause after "Breathe,"
  const sentenceGap = words[1].startMs - words[0].endMs;
  const commaGap = words[2].startMs - words[1].endMs;
  assert.ok(sentenceGap >= 140, `period must leave a clear breath gap (got ${sentenceGap}ms)`);
  assert.ok(commaGap >= 70, `comma must leave a real breath gap (got ${commaGap}ms)`);
  assert.ok(sentenceGap > commaGap, 'sentence gap must exceed comma gap');
  // No artificial breath gap between "and" and "run"
  assert.ok(words[3].startMs - words[2].endMs <= 5, 'non-punctuated words flow continuously');
});

test('computeSongPace distinguishes fast rap from slow ballads and ignores [Music] tags', () => {
  assert.equal(isNonVocalCueText('[Music]'), true);
  assert.equal(isNonVocalCueText('(Instrumental)'), true);
  assert.equal(isNonVocalCueText('Hello world'), false);

  const fastRapCues = [
    { id: 0, text: '[Music]', startMs: 0, endMs: 5000 },
    { id: 1, text: 'Moving fast through the night never gonna slow down', startMs: 5000, endMs: 6500 },
    { id: 2, text: 'Every syllable hits like thunder on the beat right now', startMs: 6500, endMs: 8200 },
    { id: 3, text: 'Running past every shadow till we finally reach the crown', startMs: 8200, endMs: 9900 },
    { id: 4, text: 'Never stop never fold keep the fire burning loud', startMs: 9900, endMs: 11400 },
  ];

  const slowBalladCues = [
    { id: 0, text: 'Stay with me tonight', startMs: 0, endMs: 2400 },
    { id: 1, text: 'Hold my hand so tight', startMs: 3000, endMs: 5600 },
    { id: 2, text: 'Watch the fading light', startMs: 6000, endMs: 8700 },
    { id: 3, text: 'Everything feels right', startMs: 9000, endMs: 11800 },
  ];

  const rapPace = computeSongPace(fastRapCues);
  const balladPace = computeSongPace(slowBalladCues);
  assert.ok(rapPace.msPerSyllable < 170, `expected fast rap pace < 170ms/syll, got ${rapPace.msPerSyllable}`);
  assert.ok(balladPace.msPerSyllable > 320, `expected slow ballad pace > 320ms/syll, got ${balladPace.msPerSyllable}`);
  assert.ok(balladPace.msPerSyllable > rapPace.msPerSyllable * 2);
});

test('buildWordSchedule clamps overlapping rolling cues so lines finish cleanly before next cue starts', () => {
  // Simulates YouTube ASR rolling overlap (e.g. Rap dos 9 Titas / Notion: cue ends at 9000ms while next cue starts at 3200ms)
  const cue = {
    id: 0,
    text: 'Look at the sky we are ready to fly',
    startMs: 1000,
    endMs: 9000,
  };
  const sched = buildWordSchedule(cue, cue.text, true, 'en', { nextCueStartMs: 3200 });
  const words = sched.lines[0];
  assert.ok(words[words.length - 1].endMs <= 3200, 'last word must finish before next cue starts');
  assert.ok(words[0].startMs >= 1000);
});

test('sanitizeWordTimings rejects burst-collapsed 100ms STT lines and repairs clipped 100ms word stubs', () => {
  // Burst-collapsed STT line (9 words crammed into 900ms out of a 5s cue at ~40 chars/sec)
  const burstWords = [
    { text: 'I', startMs: 1000, endMs: 1100 },
    { text: 'cant', startMs: 1100, endMs: 1200 },
    { text: 'get', startMs: 1200, endMs: 1300 },
    { text: 'this', startMs: 1300, endMs: 1400 },
    { text: 'feeling', startMs: 1400, endMs: 1500 },
    { text: 'out', startMs: 1500, endMs: 1600 },
    { text: 'of', startMs: 1600, endMs: 1700 },
    { text: 'my', startMs: 1700, endMs: 1800 },
    { text: 'head', startMs: 1800, endMs: 1900 },
  ];
  assert.equal(sanitizeWordTimings(burstWords, 1000, 6000), null);

  // Valid word start onsets with stubbed 100ms word end durations (e.g. "Pink Static")
  const stubbedWords = [
    { text: 'Glowing', startMs: 1000, endMs: 1100 },
    { text: 'lights', startMs: 1650, endMs: 1750 },
    { text: 'keep', startMs: 2250, endMs: 2350 },
    { text: 'shining', startMs: 2800, endMs: 2900 },
  ];
  const repaired = sanitizeWordTimings(stubbedWords, 1000, 4200, { msPerSyllable: 240 });
  assert.ok(repaired, 'stubbed words with real onsets must be preserved and repaired');
  assert.equal(repaired[0].startMs, 1000);
  assert.equal(repaired[1].startMs, 1650);
  assert.ok(repaired[0].endMs >= 1500 && repaired[0].endMs <= 1620, `expected smooth extended hold, got ${repaired[0].endMs}`);
  assert.ok(repaired[3].endMs >= 3300, `expected final word extended hold, got ${repaired[3].endMs}`);
});

test('sanitizeBeatCurve caps YouTube ASR pathological last-word tail stretch', () => {
  // Simulates JVKE - her: 83% finished in 1.16s, then 2.36s frozen tail on "eyes."
  const rawBeats = [
    { timeMs: 10000, progress: 0 },
    { timeMs: 10300, progress: 0.2 },
    { timeMs: 10600, progress: 0.42 },
    { timeMs: 10900, progress: 0.65 },
    { timeMs: 11160, progress: 0.83 },
    { timeMs: 13520, progress: 1.0 },
  ];
  const cleaned = sanitizeBeatCurve(rawBeats, 10000, 14000);
  assert.ok(cleaned);
  const lastTime = cleaned[cleaned.length - 1].timeMs;
  assert.ok(lastTime < 12000, `expected pathological 2.36s tail to be capped below 12000ms, got ${lastTime}`);
});

test('char-indexed YouTube beats align short words accurately without skew', () => {
  // Beats map exact non-space char offsets ("I"=1, "am"=2, "supercalifragilistic"=20 -> total 23)
  const cue = {
    id: 0,
    text: 'I am supercalifragilistic',
    startMs: 0,
    endMs: 4000,
    beats: [
      { timeMs: 0, progress: 0 },
      { timeMs: 200, progress: 1 / 23 },
      { timeMs: 500, progress: 3 / 23 },
      { timeMs: 4000, progress: 1 },
    ],
  };
  const sched = buildWordSchedule(cue, cue.text, true);
  const words = sched.lines[0];
  assert.equal(words[0].startMs, 0);
  assert.ok(Math.abs(words[0].endMs - 200) <= 5, `expected "I" end near 200ms, got ${words[0].endMs}`);
  assert.ok(Math.abs(words[1].endMs - 500) <= 5, `expected "am" end near 500ms, got ${words[1].endMs}`);
  assert.ok(Math.abs(words[2].startMs - 500) <= 5, `expected long word start near 500ms, got ${words[2].startMs}`);
});

test('audio-cadence trims dead silent tails and accelerates/slows with real vocal bursts', () => {
  const sampleRate = 8000;
  const totalSec = 5.0;
  const len = Math.floor(sampleRate * totalSec);
  const mid = new Float32Array(len);
  const side = new Float32Array(len);

  // First 0.8s: silence; 0.8s..1.4s: fast bright vocal burst (1000Hz center-panned);
  // 1.4s..2.8s: quiet breath pause; 2.8s..3.4s: second vocal phrase; 3.4s..5.0s: silent tail.
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    let amp = 0.002;
    if (t >= 0.8 && t <= 1.4) amp = 0.65;
    else if (t >= 2.8 && t <= 3.4) amp = 0.6;
    mid[i] = amp * Math.sin(2 * Math.PI * 1000 * t);
    side[i] = 0;
  }

  const env = computeVocalEnvelopeFromChannels(mid, side, sampleRate);
  const cadence = buildCueCadenceFromEnvelope(env, {
    id: 0,
    text: 'Look at the bright night sky and sing out loud',
    startMs: 0,
    endMs: 5000,
  });
  assert.ok(cadence, 'cadence should be extracted from vocal signal');
  assert.ok(cadence.vocalStartMs >= 550 && cadence.vocalStartMs <= 900, `expected trimmed head ~800ms, got ${cadence.vocalStartMs}`);
  assert.ok(cadence.vocalEndMs >= 3300 && cadence.vocalEndMs <= 3750, `expected trimmed tail ~3400ms, got ${cadence.vocalEndMs}`);
  assert.ok(cadence.beats.length >= 4);
  // Progress should move faster during the vocal burst (0.8..1.4) than during the quiet mid-pause (1.6..2.6)
  const pAt = (ms) => {
    const b = cadence.beats;
    for (let i = 0; i < b.length - 1; i++) {
      if (ms >= b[i].timeMs && ms <= b[i + 1].timeMs) {
        const f = (ms - b[i].timeMs) / Math.max(1, b[i + 1].timeMs - b[i].timeMs);
        return b[i].progress + f * (b[i + 1].progress - b[i].progress);
      }
    }
    return ms < b[0].timeMs ? 0 : 1;
  };
  const burstDelta = pAt(1400) - pAt(800);
  const pauseDelta = pAt(2600) - pAt(1600);
  assert.ok(burstDelta > pauseDelta * 1.4, `expected faster progress during singing (${burstDelta.toFixed(2)}) than quiet gap (${pauseDelta.toFixed(2)})`);
});

test('word-aligner detects burst-collapsed STT output and honors trustGuideWindows on repeated choruses', () => {
  const collapsedCues = Array.from({ length: 6 }, (_, idx) => ({
    id: idx,
    text: 'One two three four five six seven eight',
    startMs: idx * 5000,
    endMs: idx * 5000 + 4800,
    words: ['One', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map((t, wi) => ({
      text: t,
      startMs: idx * 5000 + wi * 100,
      endMs: idx * 5000 + wi * 100 + 100,
    })),
  }));
  const report = repairAndScoreWordTimings(collapsedCues, 30);
  assert.equal(report.timingQuality, 'collapsed');

  // Repeated chorus at 10s and 50s: guide cue at 50s should align to the 50s chorus, not jump to 10s
  const asrWords = [
    { text: 'shine', startMs: 10000, endMs: 10500 },
    { text: 'bright', startMs: 10500, endMs: 11000 },
    { text: 'tonight', startMs: 11000, endMs: 11600 },
    { text: 'shine', startMs: 50000, endMs: 50500 },
    { text: 'bright', startMs: 50500, endMs: 51000 },
    { text: 'tonight', startMs: 51000, endMs: 51600 },
  ];
  const guideCues = [
    { id: 0, text: 'shine bright tonight', startMs: 50100, endMs: 51700 },
  ];
  const aligned = alignCuesToTranscriptWords(guideCues, asrWords, 60, { trustGuideWindows: true });
  assert.equal(aligned.cues.length, 1);
  assert.ok(aligned.cues[0].startMs >= 49000, `expected chorus pinned near 50s, got ${aligned.cues[0].startMs}`);
});

test('subtitle-parser clamps overlapping rolling ASR cues and caps pathological last-word tails', () => {
  const json3 = JSON.stringify({
    events: [
      {
        tStartMs: 1000,
        dDurationMs: 6000,
        segs: [
          { utf8: 'Look' },
          { utf8: ' at', tOffsetMs: 250 },
          { utf8: ' my', tOffsetMs: 500 },
          { utf8: ' eyes', tOffsetMs: 750 },
        ],
      },
      {
        tStartMs: 3200,
        dDurationMs: 5000,
        segs: [
          { utf8: 'Next' },
          { utf8: ' line', tOffsetMs: 300 },
          { utf8: ' starts', tOffsetMs: 650 },
          { utf8: ' here', tOffsetMs: 950 },
        ],
      },
    ],
  });

  const parsed = parseTimedText(json3, { isAsr: true });
  assert.equal(parsed.cues.length, 2);
  // Cue 0 must be clamped to <= Cue 1's startMs (3200)
  assert.ok(parsed.cues[0].endMs <= 3200, `expected cue 0 endMs <= 3200, got ${parsed.cues[0].endMs}`);
  // Cue 1's last word ("here" starting at 4150) must NOT stretch all the way to 8200ms!
  const c1Beats = parsed.cues[1].beats;
  assert.ok(c1Beats && c1Beats.length >= 2);
  assert.ok(
    c1Beats[c1Beats.length - 1].timeMs < 5600,
    `expected cue 1 tail beat capped well below 8200ms, got ${c1Beats[c1Beats.length - 1].timeMs}`
  );
});
