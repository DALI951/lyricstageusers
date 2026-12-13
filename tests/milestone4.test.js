import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  detectStemEngine,
  findDemucsStemOutputs,
  parseDemucsProgress,
  removeSongStemFiles,
  resolveCachedStems,
} from '../server/lib/stem-separator.js';
import { exportSongAss } from '../server/lib/subtitle-io.js';
import {
  buildVideoExportArgs,
  escapeFfmpegFilterPath,
  hexToFfmpegColor,
  renderSongLyricVideo,
  resolveVideoAspect,
} from '../server/lib/video-exporter.js';
import { findFfmpegBinary } from '../server/lib/youtube-extractor.js';
import { detectClapLatencyMs, encodeWavArrayBuffer } from '../client/src/lib/recorder.js';

test('stem-separator: parses Demucs tqdm stderr progress percentages', () => {
  assert.equal(parseDemucsProgress(' 42%|████▏     | 12.6/30.0 [00:05<00:07]'), 42);
  assert.equal(parseDemucsProgress('10%|█| 50%|█████| 87%|████████▋|'), 87);
  assert.equal(parseDemucsProgress('no progress info here'), null);
});

test('stem-separator: locates Demucs output files and manages song stem cache', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-stem-test-'));
  try {
    const nested = path.join(tmp, 'htdemucs', 'track');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'vocals.wav'), Buffer.alloc(64));
    fs.writeFileSync(path.join(nested, 'no_vocals.wav'), Buffer.alloc(64));

    const found = findDemucsStemOutputs(tmp);
    assert.ok(found.vocalsPath.endsWith('vocals.wav'));
    assert.ok(found.instrumentalPath.endsWith('no_vocals.wav'));

    const mediaDir = path.join(tmp, 'media');
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.writeFileSync(path.join(mediaDir, 'stem_vocals.mp3'), Buffer.alloc(64));
    fs.writeFileSync(path.join(mediaDir, 'stem_instrumental.mp3'), Buffer.alloc(64));

    const song = {
      id: 'song_1',
      stems: { vocalsFile: 'stem_vocals.mp3', instrumentalFile: 'stem_instrumental.mp3' },
    };
    const cached = resolveCachedStems(song, mediaDir);
    assert.ok(cached);
    assert.ok(cached.vocalsPath.endsWith('stem_vocals.mp3'));

    const removed = removeSongStemFiles(mediaDir);
    assert.equal(removed, 2);
    assert.equal(resolveCachedStems(song, mediaDir), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('stem-separator: detectStemEngine returns structured status safely', () => {
  const st = detectStemEngine();
  assert.equal(typeof st.available, 'boolean');
  assert.ok(st.installHint.includes('demucs'));
});

test('video-exporter: escapes Windows paths for FFmpeg ass filter and normalizes colors', () => {
  assert.equal(
    escapeFfmpegFilterPath("C:\\Users\\DemoUser\\AppData\\Local\\Temp\\song's [1]\\lyrics.ass"),
    "C\\:/Users/DemoUser/AppData/Local/Temp/song\\'s \\[1\\]/lyrics.ass"
  );
  assert.equal(hexToFfmpegColor('#ff6eb4'), '0xff6eb4');
  assert.equal(hexToFfmpegColor('invalid', '0x120814'), '0x120814');
  assert.equal(resolveVideoAspect('9:16').width, 1080);
  assert.equal(resolveVideoAspect('9:16').height, 1920);
  assert.equal(resolveVideoAspect('16:9').width, 1920);
  assert.equal(resolveVideoAspect('16:9').height, 1080);
});

test('subtitle-io: exportSongAss supports 9:16 vertical layout, title headers, and clip trimming', () => {
  const song = {
    title: 'Neon Night',
    artist: 'Synth Duo',
    durationSec: 40,
    syncOffsetMs: 0,
    mood: { palette: { lit: '#ff8cc6', accent: '#a855f7', bgDeep: '#100816' } },
    cues: [
      { id: 0, startMs: 1000, endMs: 4000, text: 'First skipped line' },
      { id: 1, startMs: 10000, endMs: 13500, text: 'Hello karaoke world' },
      { id: 2, startMs: 25000, endMs: 28000, text: 'After clip end' },
    ],
    tracks: { english: { 1: 'Hello translated world' } },
  };

  const ass = exportSongAss(song, 'original', 'english', {
    playResX: 1080,
    playResY: 1920,
    showHeader: true,
    trimStartMs: 8000,
    trimEndMs: 20000,
    totalDurationMs: 12000,
  });

  assert.ok(ass.includes('PlayResX: 1080'));
  assert.ok(ass.includes('PlayResY: 1920'));
  assert.ok(ass.includes('Style: TitleHeader,'));
  assert.ok(ass.includes('Neon Night'));
  assert.ok(!ass.includes('First skipped line'));
  assert.ok(!ass.includes('After clip end'));
  // Cue 1 at 10s shifted by 8s trimStart -> starts at 0:00:02.00
  assert.ok(ass.includes('Dialogue: 1,0:00:02.00,0:00:05.50,Karaoke'));
  assert.ok(ass.includes('Hello translated world'));
});

test('video-exporter: buildVideoExportArgs generates valid filtergraph and renders real MP4 via bundled ffmpeg', async () => {
  const ffmpegBin = findFfmpegBinary();
  assert.ok(ffmpegBin, 'Expected bundled ffmpeg-static or system ffmpeg to be available');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-vid-test-'));
  try {
    // Generate a 1.5s 440Hz sine WAV file using our pure WAV encoder
    const sampleRate = 44100;
    const len = Math.floor(sampleRate * 1.5);
    const ch = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      ch[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.25;
    }
    const wavPath = path.join(tmp, 'test.wav');
    fs.writeFileSync(wavPath, Buffer.from(encodeWavArrayBuffer([ch, ch], sampleRate)));

    const built = buildVideoExportArgs({
      audioPath: wavPath,
      assPath: path.join(tmp, 'lyrics.ass'),
      outputPath: path.join(tmp, 'out.mp4'),
      aspect: '9:16',
      durationSec: 1.5,
    });
    assert.ok(built.args.includes('-filter_complex'));
    assert.equal(built.spec.width, 1080);

    const song = {
      title: 'Smoke Test Song',
      artist: 'LyricStage',
      durationSec: 1.5,
      mood: { palette: { lit: '#ff8cc6', accent: '#a855f7', bgDeep: '#120814' } },
      cues: [{ id: 0, startMs: 100, endMs: 1300, text: 'Testing karaoke MP4 render' }],
    };

    const rendered = await renderSongLyricVideo({
      song,
      audioPath: wavPath,
      aspect: '9:16',
      track: 'original',
      secondary: 'none',
    });

    try {
      const stat = fs.statSync(rendered.outputPath);
      assert.ok(stat.size > 4000, `Expected valid MP4 size > 4KB, got ${stat.size}`);
      const head = fs.readFileSync(rendered.outputPath).subarray(0, 16).toString('latin1');
      assert.ok(head.includes('ftyp'), 'Output file must be a valid MP4 container (ftyp box)');
    } finally {
      rendered.cleanup();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('recorder: encodes valid 16-bit PCM WAV header and detects synthetic mic click latency', () => {
  const sr = 44100;
  const buf = encodeWavArrayBuffer([new Float32Array(100), new Float32Array(100)], sr);
  const view = new DataView(buf);
  const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  const wave = String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11));
  assert.equal(riff, 'RIFF');
  assert.equal(wave, 'WAVE');
  assert.equal(view.getUint16(22, true), 2); // stereo
  assert.equal(view.getUint32(24, true), sr);
  assert.equal(buf.byteLength, 44 + 100 * 2 * 2);

  // Synthetic 135ms round-trip latency test across 4 clicks
  const clickTimes = [0.35, 0.85, 1.35, 1.85];
  const samples = new Float32Array(Math.floor(sr * 2.5));
  for (const t of clickTimes) {
    const hitIdx = Math.floor((t + 0.135) * sr);
    for (let k = 0; k < 40; k++) {
      samples[hitIdx + k] = 0.8 * Math.exp(-k / 10);
    }
  }
  const res = detectClapLatencyMs(samples, sr, clickTimes);
  assert.equal(res.peaksFound, 4);
  assert.ok(
    res.latencyMs >= 133 && res.latencyMs <= 137,
    `Expected ~135ms detected latency, got ${res.latencyMs}`
  );
});
