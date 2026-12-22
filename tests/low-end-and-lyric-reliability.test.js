import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_SETTINGS } from '../server/lib/config.js';
import { detectMissedVocalGaps, isSparseOrNonVocalCaptions } from '../server/lib/vocal-cadence.js';
import { alignCuesToTranscriptWords, normalizeWordToken } from '../server/lib/word-aligner.js';
import { mergeRecoveredCues, safeParseModelJson } from '../server/lib/gemini-service.js';
import { isTrackCached as isServerTrackCached } from '../server/lib/library-store.js';
import { findActiveCueIndex, isTrackCached as isClientTrackCached } from '../client/src/lib/karaoke.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const readText = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('Low-End PC Mode defaults to OFF and is wired cleanly across desktop, client, and CSS', () => {
  assert.equal(DEFAULT_SETTINGS.lowEndMode, false);

  const moodCanvas = readText('client/src/components/MoodStageCanvas.jsx');
  assert.match(moodCanvas, /if \(lowEndMode\) return undefined;/);
  assert.match(moodCanvas, /stage-bg-lite/);

  const visCanvas = readText('client/src/components/VisualizerCanvas.jsx');
  assert.match(visCanvas, /if \(disabled\) return undefined;/);
  assert.match(visCanvas, /if \(disabled\) return null;/);

  const appSrc = readText('client/src/App.jsx');
  assert.match(appSrc, /document\.body\.classList\.toggle\('low-end-mode', lowEndMode\)/);
  assert.match(appSrc, /desktop:set-low-end-mode|setLowEndMode/);
  assert.match(appSrc, /document\.hidden/);

  const desktopMain = readText('desktop/main.cjs');
  assert.match(desktopMain, /desktop:set-low-end-mode/);
  assert.match(desktopMain, /setBackgroundThrottling/);

  const css = readText('client/src/styles.css');
  assert.match(css, /body\.low-end-mode/);
  assert.match(css, /backdrop-filter:\s*none\s*!important/);
});

test('detectMissedVocalGaps pinpoints skipped sung verses while ignoring quiet instrumental solos', () => {
  const hopMs = 20;
  const durationSec = 120;
  const nFrames = (durationSec * 1000) / hopMs; // 6000 frames
  const vocal = new Float32Array(nFrames).fill(0.015);
  const flux = new Float32Array(nFrames).fill(0.005);

  // Sung section 1: 5s - 25s (covered by cues)
  for (let f = 250; f < 1250; f++) vocal[f] = 0.24;
  // Missed sung verse: 42s - 64s (NOT covered by cues!)
  for (let f = 2100; f < 3200; f++) vocal[f] = 0.23;
  // Quiet instrumental solo: 66s - 85s (stays at 0.015)
  // Sung section 3: 88s - 112s (covered by cues)
  for (let f = 4400; f < 5600; f++) vocal[f] = 0.25;

  const env = {
    vocal,
    flux,
    hopMs,
    nFrames,
    durationMs: durationSec * 1000,
    globalP15: 0.015,
    globalP50: 0.05,
    globalP85: 0.24,
  };

  const partialCues = [
    { id: 0, text: 'First verse opening line', startMs: 5000, endMs: 15000 },
    { id: 1, text: 'First verse closing line', startMs: 15200, endMs: 25000 },
    { id: 2, text: 'Final chorus enters here', startMs: 88000, endMs: 100000 },
    { id: 3, text: 'Final chorus outro line', startMs: 100200, endMs: 112000 },
  ];

  const gaps = detectMissedVocalGaps(partialCues, env, durationSec);
  assert.equal(gaps.length, 1, 'Should detect exactly one missed vocal region');
  assert.ok(gaps[0].startMs >= 39000 && gaps[0].startMs <= 43000, `Unexpected gap start: ${gaps[0].startMs}`);
  assert.ok(gaps[0].endMs >= 63000 && gaps[0].endMs <= 67000, `Unexpected gap end: ${gaps[0].endMs}`);

  // When the gap is purely instrumental (quiet), nothing should be flagged
  for (let f = 2100; f < 3200; f++) vocal[f] = 0.015;
  const noGaps = detectMissedVocalGaps(partialCues, env, durationSec);
  assert.equal(noGaps.length, 0, 'Should ignore purely instrumental gaps');
});

test('isSparseOrNonVocalCaptions rejects [Music]-only and sparse broken captions', () => {
  assert.equal(isSparseOrNonVocalCaptions([], 180), true);
  assert.equal(
    isSparseOrNonVocalCaptions(
      [
        { startMs: 1000, endMs: 4000, text: '[Music]' },
        { startMs: 12000, endMs: 16000, text: '♪ ♪' },
      ],
      180
    ),
    true
  );
  assert.equal(
    isSparseOrNonVocalCaptions(
      [
        { startMs: 5000, endMs: 9000, text: 'Just one sparse line' },
        { startMs: 9500, endMs: 14000, text: 'And a second one' },
      ],
      200
    ),
    true
  );
  assert.equal(
    isSparseOrNonVocalCaptions(
      Array.from({ length: 16 }, (_, i) => ({
        startMs: 5000 + i * 9000,
        endMs: 9000 + i * 9000,
        text: `Real lyric line number ${i + 1}`,
      })),
      180
    ),
    false
  );
});

test('mergeRecoveredCues merges, deduplicates overlap boundaries, and re-indexes chronologically', () => {
  const base = [
    { id: 0, text: 'Line one start', startMs: 5000, endMs: 9000 },
    { id: 1, text: 'Line four later', startMs: 40000, endMs: 45000 },
  ];
  const recovered = [
    { id: 0, text: 'Line one start', startMs: 5300, endMs: 9100 }, // duplicate near boundary
    { id: 1, text: 'Missed verse line two', startMs: 15000, endMs: 21000 },
    { id: 2, text: 'Missed verse line three', startMs: 22000, endMs: 29000 },
  ];
  const merged = mergeRecoveredCues(base, recovered, 60000);
  assert.equal(merged.length, 4);
  assert.deepEqual(
    merged.map((c) => c.text),
    ['Line one start', 'Missed verse line two', 'Missed verse line three', 'Line four later']
  );
  assert.deepEqual(
    merged.map((c) => c.id),
    [0, 1, 2, 3]
  );
});

test('normalizeWordToken handles Arabic letter variants and sung elongations', () => {
  assert.equal(normalizeWordToken('أحبّك'), normalizeWordToken('احبك'));
  assert.equal(normalizeWordToken('حياة'), normalizeWordToken('حياه'));
  assert.equal(normalizeWordToken('إلى'), normalizeWordToken('الي'));
  assert.equal(normalizeWordToken('حبيـــبي'), normalizeWordToken('حبيبي'));
  assert.equal(normalizeWordToken('looooove'), normalizeWordToken('loove'));
});

test('alignCuesToTranscriptWords anchors unmatched words onto vocal-active audio envelope window', () => {
  const cues = [
    { id: 0, text: 'opening line', startMs: 0, endMs: 2000 },
    { id: 1, text: 'quiet hidden phrase', startMs: 10000, endMs: 13000 },
    { id: 2, text: 'closing line', startMs: 25000, endMs: 27000 },
  ];
  // STT only heard opening and closing lines, skipping cue 1 inside a 23-second gap
  const transcriptWords = [
    { text: 'opening', startMs: 1000, endMs: 1400 },
    { text: 'line', startMs: 1500, endMs: 2000 },
    { text: 'closing', startMs: 25000, endMs: 25600 },
    { text: 'line', startMs: 25700, endMs: 26300 },
  ];

  // Build vocal envelope where 2s-14s is instrumental silence and 15s-18.5s has actual singing!
  const hopMs = 20;
  const nFrames = 1500; // 30s
  const vocal = new Float32Array(nFrames).fill(0.01);
  for (let f = 50; f < 100; f++) vocal[f] = 0.25;
  for (let f = 750; f < 925; f++) vocal[f] = 0.24; // 15000ms .. 18500ms
  for (let f = 1250; f < 1320; f++) vocal[f] = 0.25;
  const vocalEnvelope = { vocal, hopMs, nFrames, globalP15: 0.01, globalP85: 0.25 };

  const res = alignCuesToTranscriptWords(cues, transcriptWords, 30, { vocalEnvelope });
  assert.ok(res.cues[1].startMs >= 14500 && res.cues[1].startMs <= 16000, `Expected cue 1 anchored near 15s, got ${res.cues[1].startMs}`);
  assert.ok(res.cues[1].endMs <= 19200, `Expected cue 1 end near 18.5s, got ${res.cues[1].endMs}`);
});

test('findActiveCueIndex bridges micro breath pauses and applies subtle beat lookahead without breaking interludes', () => {
  const cues = [
    { id: 0, startMs: 1000, endMs: 4000, text: 'Line one' },
    { id: 1, startMs: 4250, endMs: 7000, text: 'Line two' }, // 250ms breath gap
    { id: 2, startMs: 12000, endMs: 15000, text: 'Line three' }, // 5000ms instrumental break
  ];

  // Inside 250ms breath gap: stays active on line 0 (no flicker!)
  assert.equal(findActiveCueIndex(cues, 4100).activeIdx, 0);
  // 50ms before line 1 starts: smooth lookahead handoff into line 1
  assert.equal(findActiveCueIndex(cues, 4200).activeIdx, 1);
  // Inside genuine 5s instrumental break: activeIdx is -1 so countdown works
  assert.equal(findActiveCueIndex(cues, 9000).activeIdx, -1);
  assert.equal(findActiveCueIndex(cues, 9000).nextIdx, 2);
});

test('safeParseModelJson recovers prose-wrapped fenced JSON & trailing commas and rejects empty output', () => {
  const proseWrapped = 'Sure! Here is your translation:\n```json\n{"items":[{"i":0,"t":"مرحبا",},]}\n```\nHope this helps!';
  const parsed = safeParseModelJson(proseWrapped);
  assert.equal(parsed.items[0].t, 'مرحبا');

  assert.throws(() => safeParseModelJson('   '), (err) => err?.code === 'EMPTY_RESPONSE' && err?.retryable === true);
  assert.throws(() => safeParseModelJson('not json at all'), (err) => err?.code === 'JSON_PARSE_ERROR' && err?.retryable === true);
});

test('isTrackCached rejects untranslated English cached under non-Latin language track', () => {
  const cues = [
    { id: 0, text: 'Hello darkness my old friend' },
    { id: 1, text: 'I have come to talk with you again' },
    { id: 2, text: 'Because a vision softly creeping' },
    { id: 3, text: 'Left its seeds while I was sleeping' },
  ];
  const brokenArabicCache = {
    0: 'Hello darkness my old friend',
    1: 'I have come to talk with you again',
    2: 'Because a vision softly creeping',
    3: 'Left its seeds while I was sleeping',
  };
  const validArabicCache = {
    0: 'مرحبا أيها الظلام صديقي القديم',
    1: 'لقد جئت لأتحدث معك مجددا',
    2: 'لأن رؤية تتسلل بهدوء',
    3: 'تركت بذورها بينما كنت نائما',
  };

  assert.equal(isServerTrackCached(cues, brokenArabicCache, 'lang:ar'), false);
  assert.equal(isServerTrackCached(cues, validArabicCache, 'lang:ar'), true);

  assert.equal(isClientTrackCached({ cues, tracks: { 'lang:ar': brokenArabicCache } }, 'lang:ar'), false);
  assert.equal(isClientTrackCached({ cues, tracks: { 'lang:ar': validArabicCache } }, 'lang:ar'), true);
});
