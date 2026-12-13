import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeQrMatrix, qrToSvgDataUri } from '../client/src/lib/qr-svg.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('qr-svg generates spec-compliant QR matrices and valid SVG data URIs', () => {
  const shortQr = encodeQrMatrix('http://192.168.1.50:4785/tv');
  assert.equal(shortQr.size, 17 + 4 * shortQr.version);
  assert.equal(shortQr.modules.length, shortQr.size);
  // Top-left 7x7 finder pattern outer border & center 3x3
  assert.equal(shortQr.modules[0][0], 1);
  assert.equal(shortQr.modules[0][6], 1);
  assert.equal(shortQr.modules[6][0], 1);
  assert.equal(shortQr.modules[3][3], 1);
  assert.equal(shortQr.modules[1][1], 0);
  // Dark module at (size - 8, 8)
  assert.equal(shortQr.modules[shortQr.size - 8][8], 1);

  const longUrl =
    'lyricstage://pair?url=http%3A%2F%2F192.168.1.50%3A4785&urls=http%3A%2F%2F192.168.1.50%3A4785%2Chttp%3A%2F%2F10.0.0.25%3A4785&code=847291';
  const longQr = encodeQrMatrix(longUrl);
  assert.ok(longQr.version >= 5 && longQr.version <= 10);

  const svgUri = qrToSvgDataUri('http://192.168.1.50:4785/tv');
  assert.ok(svgUri.startsWith('data:image/svg+xml;utf8,'));
  const decoded = decodeURIComponent(svgUri.slice('data:image/svg+xml;utf8,'.length));
  assert.match(decoded, /^<svg[^>]*viewBox="0 0 \d+ \d+"/);
  assert.match(decoded, /<path d="M/);
});

test('analyzeLibraryHealth computes stats, top songs/artists, moods, and duplicate groups', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-health-test-'));
  const prevData = process.env.LYRICSTAGE_DATA_DIR;
  const prevOwner = process.env.LYRICSTAGE_OWNER_PROFILE;
  process.env.LYRICSTAGE_DATA_DIR = tmpDir;
  process.env.LYRICSTAGE_OWNER_PROFILE = '';

  try {
    const store = await import(`../server/lib/library-store.js?t=${Date.now()}`);
    store.upsertSong({
      id: 'song_a',
      source: 'youtube',
      externalId: 'vid12345678',
      title: 'Midnight Runner (Official Music Video)',
      artist: 'Nova Pulse',
      durationSec: 200,
      playCount: 5,
      favorite: true,
      audioUrl: '/api/media/song_a/audio.mp3',
      timingSource: 'ai-word',
      cues: [{ id: 0, text: 'Running through the night', startMs: 1000, endMs: 4000 }],
      tracks: { english: { 0: 'Running through the night' } },
      mood: { id: 'dreamy', label: 'Dreamy Synth', palette: { accent: '#ff8cc6' } },
    });
    store.upsertSong({
      id: 'song_b',
      source: 'local',
      title: 'Midnight Runner',
      artist: 'Nova Pulse',
      durationSec: 198,
      playCount: 1,
      timingSource: 'none',
      cues: [],
      mood: { id: 'dreamy', label: 'Dreamy Synth', palette: { accent: '#ff8cc6' } },
    });
    store.upsertSong({
      id: 'song_c',
      source: 'suno',
      externalId: 'suno-999',
      title: 'Neon Horizon',
      artist: 'Echo Sky',
      durationSec: 150,
      playCount: 3,
      timingSource: 'lrclib',
      cues: [{ id: 0, text: 'Lights up high', startMs: 500, endMs: 2500 }],
      mood: { id: 'cyber', label: 'Neon Cyber', palette: { accent: '#22d3ee' } },
    });

    const health = store.analyzeLibraryHealth();
    assert.equal(health.totalSongs, 3);
    assert.equal(health.totalPlays, 9);
    assert.equal(health.syncedCount, 2);
    assert.equal(health.favoriteCount, 1);
    assert.equal(health.translatedCount, 1);
    assert.deepEqual(health.missingLyricsIds, ['song_b']);
    assert.equal(health.topSongs[0].id, 'song_a');
    assert.equal(health.topArtists[0].artist, 'Nova Pulse');
    assert.equal(health.topArtists[0].plays, 6);
    assert.equal(health.moodBreakdown[0].label, 'Dreamy Synth');
    assert.equal(health.moodBreakdown[0].count, 2);
    assert.equal(health.duplicates.length, 1);
    assert.equal(health.duplicates[0].songs.length, 2);
  } finally {
    if (prevData === undefined) delete process.env.LYRICSTAGE_DATA_DIR;
    else process.env.LYRICSTAGE_DATA_DIR = prevData;
    if (prevOwner === undefined) delete process.env.LYRICSTAGE_OWNER_PROFILE;
    else process.env.LYRICSTAGE_OWNER_PROFILE = prevOwner;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('desktop shell has tray + global media keys and extension has shortcut + now-playing controls', () => {
  const mainSrc = fs.readFileSync(path.join(root, 'desktop', 'main.cjs'), 'utf8');
  assert.match(mainSrc, /createSystemTray/);
  assert.match(mainSrc, /MediaPlayPause/);
  assert.match(mainSrc, /MediaNextTrack/);
  assert.match(mainSrc, /MediaPreviousTrack/);

  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8'));
  assert.equal(manifest.commands['send-current-tab'].suggested_key.default, 'Alt+Shift+L');

  const popupHtml = fs.readFileSync(path.join(root, 'extension', 'popup.html'), 'utf8');
  assert.match(popupHtml, /id="now-playing"/);
  assert.match(popupHtml, /id="np-play"/);
});
