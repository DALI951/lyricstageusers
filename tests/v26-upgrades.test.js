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

test('desktop shell has background tray + update notifier, extension has shortcut + now-playing, and stage removes redundant Download MP3', () => {
  const mainSrc = fs.readFileSync(path.join(root, 'desktop', 'main.cjs'), 'utf8');
  assert.match(mainSrc, /createSystemTray/);
  assert.match(mainSrc, /__lyricstageOnUpdateReady/);
  assert.match(mainSrc, /mainWindow\.hide\(\)/);

  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8'));
  assert.equal(manifest.commands['send-current-tab'].suggested_key.default, 'Alt+Shift+L');

  const popupHtml = fs.readFileSync(path.join(root, 'extension', 'popup.html'), 'utf8');
  assert.match(popupHtml, /id="now-playing"/);
  assert.match(popupHtml, /id="np-play"/);

  const bgJs = fs.readFileSync(path.join(root, 'extension', 'background.js'), 'utf8');
  assert.match(bgJs, /return \{ ok: true, \.\.\.data \}/);

  const stageSrc = fs.readFileSync(path.join(root, 'client', 'src', 'components', 'KaraokeStage.jsx'), 'utf8');
  assert.doesNotMatch(stageSrc, />Download MP3</);

  const serverSrc = fs.readFileSync(path.join(root, 'server', 'index.js'), 'utf8');
  assert.doesNotMatch(serverSrc, /\bbroadcastEvent\(/);
  assert.doesNotMatch(serverSrc, /\bscheduleCloudSync\(/);
  assert.match(serverSrc, /res\.json\(\{ ok: true, state: _latestRemoteState \}\)/);
});

test('update-downloader resumes mid-stream network drops via HTTP Range 206 and cleans stale installers', async () => {
  const {
    downloadFileResumable,
    readReadyUpdate,
    saveReadyUpdate,
    parseContentRangeTotal,
  } = await import('../server/lib/update-downloader.js');

  assert.equal(parseContentRangeTotal('bytes 5000-19999/20000'), 20000);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-upd-resume-'));
  try {
    // 24 KB fake installer payload
    const fullPayload = Buffer.alloc(24 * 1024, 0x41);
    for (let i = 0; i < fullPayload.length; i++) fullPayload[i] = i % 251;

    const rangeHeadersSeen = [];
    let callCount = 0;

    const fakeFetch = async (_url, opts) => {
      callCount++;
      const rangeHeader = opts?.headers?.Range || '';
      rangeHeadersSeen.push(rangeHeader);

      if (callCount === 1) {
        // First request sends first 10 KB then drops connection (simulates Wi-Fi switch!)
        const firstChunk = fullPayload.subarray(0, 10 * 1024);
        let sent = false;
        return {
          status: 200,
          ok: true,
          headers: new Headers({ 'content-length': String(fullPayload.length) }),
          body: new ReadableStream({
            pull(ctrl) {
              if (!sent) {
                sent = true;
                ctrl.enqueue(firstChunk);
              } else {
                ctrl.error(new Error('Simulated Wi-Fi switch disconnect'));
              }
            },
          }),
        };
      }

      // Second request MUST carry Range: bytes=10240- and receive HTTP 206 Partial Content!
      const m = /^bytes=(\d+)-$/.exec(rangeHeader);
      assert.ok(m, `Expected Range header on resume, got "${rangeHeader}"`);
      const offset = parseInt(m[1], 10);
      assert.equal(offset, 10 * 1024);
      const rest = fullPayload.subarray(offset);
      return {
        status: 206,
        ok: true,
        headers: new Headers({
          'content-length': String(rest.length),
          'content-range': `bytes ${offset}-${fullPayload.length - 1}/${fullPayload.length}`,
        }),
        body: new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(rest);
            ctrl.close();
          },
        }),
      };
    };

    const destPath = path.join(tmpDir, 'LyricStage-Setup.exe');
    const res = await downloadFileResumable({
      url: 'https://example.test/LyricStage-Setup.exe',
      destPath,
      expectedSize: fullPayload.length,
      maxAttempts: 4,
      retryBaseMs: 20,
      fetchImpl: fakeFetch,
    });

    assert.equal(callCount, 2);
    assert.deepEqual(rangeHeadersSeen, ['', `bytes=${10 * 1024}-`]);
    assert.equal(res.sizeBytes, fullPayload.length);
    assert.deepEqual(fs.readFileSync(destPath), fullPayload);

    // Save ready metadata and confirm detection for older installed version + auto-cleanup after upgrade
    saveReadyUpdate(tmpDir, {
      tag: 'v9.9.9',
      assetName: 'LyricStage-Setup.exe',
      filePath: destPath,
      verifiedSha256: true,
    });
    const ready = readReadyUpdate(tmpDir, '2.6.2');
    assert.equal(ready?.status, 'ready');
    assert.equal(ready?.tag, 'v9.9.9');
    assert.equal(ready?.verifiedSha256, true);

    // Once user is running v9.9.9, stale installer is cleaned up automatically
    const afterUpgrade = readReadyUpdate(tmpDir, '9.9.9');
    assert.equal(afterUpgrade, null);
    assert.equal(fs.existsSync(destPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
