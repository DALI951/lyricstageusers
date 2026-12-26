import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  cleanTrackMetadataForLookup,
  fetchLyricsFromLyricsOvh,
  fetchLyricsFromNetEase,
  resolveLocalTrackLyrics,
} from '../server/lib/local-lyrics.js';
import {
  applyGlobalOffsetToCues,
  estimateGlobalVocalOffsetMs,
  evaluateCaptionQuality,
} from '../server/lib/vocal-cadence.js';
import { computeSmartOutroStartSec, pickAutoDjTracks } from '../client/src/lib/auto-dj.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

test('cleanTrackMetadataForLookup splits Artist - Title even when YouTube artist is a record label, VEVO, or Topic channel', () => {
  const vevo = cleanTrackMetadataForLookup("Drake - God's Plan (Official Video)", 'DrakeVEVO');
  assert.equal(vevo.artist, 'Drake');
  assert.equal(vevo.title, "God's Plan");

  const label = cleanTrackMetadataForLookup('Coldplay - Yellow (Official Music Video) | 4K', 'Atlantic Records');
  assert.equal(label.artist, 'Coldplay');
  assert.equal(label.title, 'Yellow');

  const topic = cleanTrackMetadataForLookup('Blinding Lights', 'The Weeknd - Topic');
  assert.equal(topic.artist, 'The Weeknd');
  assert.equal(topic.title, 'Blinding Lights');
  assert.ok(topic.candidates.length >= 1);
});

test('multi-DB lyric cascade falls through LRCLIB -> NetEase synced LRC -> Lyrics.ovh plain', async () => {
  const neteaseFetch = async (url) => {
    const s = String(url);
    if (s.includes('lrclib.net')) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    if (s.includes('music.163.com/api/search/get')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          result: {
            songs: [
              {
                id: 998877,
                name: 'Skyfall',
                duration: 286000,
                artists: [{ name: 'Adele' }],
                album: { name: 'Skyfall' },
              },
            ],
          },
        }),
      };
    }
    if (s.includes('music.163.com/api/song/lyric')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          lrc: {
            lyric:
              '[00:01.00] 作词 : Adele\n[00:12.00] This is the end\n[00:17.50] Hold your breath and count to ten\n[00:23.00] Feel the Earth move and then',
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const neRes = await resolveLocalTrackLyrics(
    { title: 'Adele - Skyfall (Official Lyric Video)', artist: 'AdeleVEVO', durationSec: 286 },
    neteaseFetch
  );
  assert.ok(neRes);
  assert.equal(neRes.found, true);
  assert.equal(neRes.synced, true);
  assert.equal(neRes.source, 'netease');
  assert.equal(neRes.cues.length, 3, 'Should strip top NetEase credit line and keep real lyrics');
  assert.equal(neRes.cues[0].text, 'This is the end');

  // Lyrics.ovh plain fallback when neither LRCLIB nor NetEase finds a match
  const ovhFetch = async (url) => {
    const s = String(url);
    if (s.includes('api.lyrics.ovh/v1/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          lyrics:
            'Paroles de la chanson Test Song\nFirst verified line of the verse\nSecond verified line of the verse\nThird verified chorus line here\nFourth verified chorus line here',
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const ovhDirect = await fetchLyricsFromLyricsOvh(
    { title: 'Test Song', artist: 'Test Artist', durationSec: 180 },
    ovhFetch
  );
  assert.ok(ovhDirect);
  assert.equal(ovhDirect.found, true);
  assert.equal(ovhDirect.synced, false);
  assert.equal(ovhDirect.source, 'lyrics-ovh');
  assert.ok(!ovhDirect.rawLyrics.includes('Paroles de la chanson'));
  assert.equal(ovhDirect.cues.length, 4);

  const neDirect = await fetchLyricsFromNetEase(
    { title: 'Skyfall', artist: 'Adele', durationSec: 286 },
    neteaseFetch
  );
  assert.equal(neDirect?.source, 'netease');
});

test('estimateGlobalVocalOffsetMs detects studio-vs-music-video intro shift and applyGlobalOffsetToCues shifts cleanly', () => {
  const hopMs = 20;
  const durationSec = 70;
  const nFrames = (durationSec * 1000) / hopMs;
  const vocal = new Float32Array(nFrames).fill(0.01);
  const flux = new Float32Array(nFrames).fill(0.002);

  // Actual audio singing happens +2200ms LATER than studio LRC timestamps!
  const trueShiftMs = 2200;
  const baseCues = [];
  for (let i = 0; i < 8; i++) {
    const sMs = 5000 + i * 7000;
    const eMs = sMs + 3600;
    baseCues.push({ id: i, text: `Sung lyric line number ${i + 1}`, startMs: sMs, endMs: eMs });
    const fStart = Math.round((sMs + trueShiftMs) / hopMs);
    const fEnd = Math.round((eMs + trueShiftMs) / hopMs);
    for (let f = fStart; f <= fEnd && f < nFrames; f++) {
      vocal[f] = 0.28;
    }
  }

  const env = {
    vocal,
    flux,
    hopMs,
    nFrames,
    durationMs: durationSec * 1000,
    globalP15: 0.01,
    globalP50: 0.04,
    globalP85: 0.28,
  };

  const est = estimateGlobalVocalOffsetMs(baseCues, env, { maxShiftMs: 5000 });
  assert.equal(est.applied, true, `Expected offset calibration applied, got ${JSON.stringify(est)}`);
  assert.ok(
    Math.abs(est.offsetMs - trueShiftMs) <= 220,
    `Expected offset near +${trueShiftMs}ms, got ${est.offsetMs}ms`
  );

  const shifted = applyGlobalOffsetToCues(baseCues, est.offsetMs, env.durationMs);
  assert.equal(shifted[0].startMs, baseCues[0].startMs + est.offsetMs);
});

test('evaluateCaptionQuality distinguishes good, partial (missed verse), and poor/looped ASR captions', () => {
  const looped = Array.from({ length: 10 }, (_, i) => ({
    id: i,
    text: 'Thank you for watching',
    startMs: i * 4000,
    endMs: i * 4000 + 3000,
  }));
  assert.equal(evaluateCaptionQuality(looped, null, 120).quality, 'poor');

  const mostlyMusic = [
    { id: 0, text: '[Music]', startMs: 0, endMs: 5000 },
    { id: 1, text: '[Music]', startMs: 10000, endMs: 25000 },
    { id: 2, text: '[Music]', startMs: 30000, endMs: 45000 },
    { id: 3, text: 'One line only', startMs: 50000, endMs: 54000 },
  ];
  assert.equal(evaluateCaptionQuality(mostlyMusic, null, 120).quality, 'poor');

  // Partial ASR: covers verse 1 and final chorus, misses verse 2 vocals (35s..55s)
  const hopMs = 20;
  const durationSec = 90;
  const nFrames = (durationSec * 1000) / hopMs;
  const vocal = new Float32Array(nFrames).fill(0.01);
  const flux = new Float32Array(nFrames).fill(0.002);
  for (let f = 250; f < 1400; f++) vocal[f] = 0.25; // 5s..28s (covered)
  for (let f = 1800; f < 2650; f++) vocal[f] = 0.25; // 36s..53s (MISSED!)
  for (let f = 3100; f < 4200; f++) vocal[f] = 0.25; // 62s..84s (covered)
  const env = { vocal, flux, hopMs, nFrames, durationMs: durationSec * 1000, globalP15: 0.01, globalP50: 0.05, globalP85: 0.25 };

  const partial = [
    { id: 0, text: 'Verse one line one', startMs: 5000, endMs: 15000 },
    { id: 1, text: 'Verse one line two', startMs: 15500, endMs: 28000 },
    { id: 2, text: 'Final chorus line one', startMs: 62000, endMs: 73000 },
    { id: 3, text: 'Final chorus line two', startMs: 73500, endMs: 84000 },
  ];
  const rep = evaluateCaptionQuality(partial, env, durationSec);
  assert.equal(rep.quality, 'partial');
  assert.equal(rep.missedGaps.length, 1);
});

test('Auto-DJ scores matching mood, BPM & language while avoiding recent plays, and smart outro trim preserves vocals', () => {
  const current = {
    id: 'cur',
    artist: 'Artist A',
    bpm: 120,
    sourceLanguage: 'en',
    mood: { id: 'neon', energy: 0.8 },
    styleTags: 'synthwave, energetic',
  };
  const library = [
    current,
    {
      id: 'best_match',
      artist: 'Artist B',
      bpm: 124,
      sourceLanguage: 'en',
      mood: { id: 'neon', energy: 0.82 },
      styleTags: 'synthwave',
      audioUrl: '/a.mp3',
    },
    {
      id: 'recent_match',
      artist: 'Artist C',
      bpm: 120,
      sourceLanguage: 'en',
      mood: { id: 'neon', energy: 0.8 },
      audioUrl: '/b.mp3',
    },
    {
      id: 'slow_mismatch',
      artist: 'Artist D',
      bpm: 64,
      sourceLanguage: 'ja',
      mood: { id: 'acoustic', energy: 0.2 },
    },
  ];
  const picks = pickAutoDjTracks({
    currentSong: current,
    library,
    recentIds: ['recent_match'],
    count: 2,
  });
  assert.equal(picks[0], 'best_match', 'Best mood/BPM/unplayed match must rank #1');
  assert.ok(!picks.includes('cur'));

  // Song with 20s dead outro after last lyric line (160s of 185s) -> triggers cleanly at 162.6s
  const longOutroSong = {
    durationSec: 185,
    syncOffsetMs: 0,
    cues: [
      { id: 0, text: 'Line 1', startMs: 10000, endMs: 15000 },
      { id: 1, text: 'Line 2', startMs: 80000, endMs: 90000 },
      { id: 2, text: 'Final line', startMs: 150000, endMs: 160000 },
    ],
  };
  assert.equal(computeSmartOutroStartSec(longOutroSong, 185), 162.6);

  // Song with vocals right to the end (181s of 185s) -> returns null so vocals are NEVER cut off!
  const tightOutroSong = {
    durationSec: 185,
    syncOffsetMs: 0,
    cues: [
      { id: 0, text: 'Line 1', startMs: 10000, endMs: 15000 },
      { id: 1, text: 'Line 2', startMs: 80000, endMs: 90000 },
      { id: 2, text: 'Final held note', startMs: 175000, endMs: 181000 },
    ],
  };
  assert.equal(computeSmartOutroStartSec(tightOutroSong, 185), null);
});

test('server exposes paired LAN remote state/command/export-video & auto-align endpoints', () => {
  const srv = fs.readFileSync(path.join(root, 'server', 'index.js'), 'utf8');
  assert.match(srv, /\/api\/sync\/remote\/state/);
  assert.match(srv, /\/api\/sync\/remote\/command/);
  assert.match(srv, /\/api\/sync\/songs\/:id\/export-video/);
  assert.match(srv, /\/api\/songs\/:id\/auto-align/);
  assert.match(srv, /resolveSmartYouTubeLyrics/);
});
