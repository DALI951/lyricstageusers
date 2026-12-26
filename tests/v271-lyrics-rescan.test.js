import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CURRENT_LYRICS_ENGINE_VERSION,
  appendAutoAlignOrigin,
  buildLyricsMeta,
  compareEngineVersions,
  computeEngineBreakdown,
  formatEngineVersionBadge,
  formatLyricsOriginLabel,
  inferLyricsOrigin,
  isManualLyrics,
  isSongOutdatedEngine,
  originFromDbSource,
  selectSongsForRescan,
} from '../server/lib/lyrics-engine.js';
import { DEFAULT_SETTINGS } from '../server/lib/config.js';
import { analyzeLibraryHealth, summarizeSong } from '../server/lib/library-store.js';

const ROOT = process.cwd();

test('compareEngineVersions handles legacy empty versions and semver ordering', () => {
  assert.equal(compareEngineVersions('', '2.7.1'), -1);
  assert.equal(compareEngineVersions('2.7.0', '2.7.1'), -1);
  assert.equal(compareEngineVersions('2.7.1', '2.7.1'), 0);
  assert.equal(compareEngineVersions('2.8.0', '2.7.1'), 1);
  assert.equal(compareEngineVersions('v2.7.1', '2.7.1'), 0);
});

test('inferLyricsOrigin and formatLyricsOriginLabel identify legacy and tagged origins accurately', () => {
  assert.equal(
    inferLyricsOrigin({ timingSource: 'yt-asr', cues: [{ id: 0, text: 'hi' }] }),
    'yt:asr'
  );
  assert.equal(
    inferLyricsOrigin({ timingSource: 'lrclib', cues: [{ id: 0, text: 'hi' }] }),
    'db:lrclib'
  );
  assert.equal(
    inferLyricsOrigin({ timingSource: 'manual', cues: [{ id: 0, text: 'hi' }] }),
    'manual:tap-sync'
  );
  assert.equal(
    inferLyricsOrigin({ timingSource: 'none', cues: [] }),
    'none'
  );
  assert.equal(
    originFromDbSource('netease', { autoAligned: true }),
    'db:netease+auto-align'
  );
  assert.equal(
    appendAutoAlignOrigin('yt:cc'),
    'yt:cc+auto-align'
  );
  assert.equal(formatLyricsOriginLabel('db:lrclib+auto-align'), 'LRCLIB · Aligned');
  assert.equal(formatEngineVersionBadge(''), 'Legacy');
  assert.equal(formatEngineVersionBadge('2.7.1'), 'v2.7.1');
});

test('selectSongsForRescan supports all scopes including ALL songs even when lyrics exist and manual protection', () => {
  const sampleSongs = [
    {
      id: 's_legacy_asr',
      title: 'Legacy ASR',
      timingSource: 'yt-asr',
      lyricsEngineVersion: '',
      cues: [{ id: 0, text: 'line' }],
    },
    {
      id: 's_current_db',
      title: 'Current LRCLIB',
      timingSource: 'lrclib',
      lyricsOrigin: 'db:lrclib',
      lyricsEngineVersion: CURRENT_LYRICS_ENGINE_VERSION,
      cues: [{ id: 0, text: 'line' }],
    },
    {
      id: 's_manual',
      title: 'Tap Synced Manual',
      timingSource: 'manual',
      lyricsOrigin: 'manual:tap-sync',
      lyricsEngineVersion: '2.6.0',
      cues: [{ id: 0, text: 'line' }],
    },
    {
      id: 's_ai_current',
      title: 'AI Word Current',
      timingSource: 'ai-word',
      lyricsOrigin: 'ai:word',
      lyricsEngineVersion: CURRENT_LYRICS_ENGINE_VERSION,
      cues: [{ id: 0, text: 'line' }],
    },
    {
      id: 's_missing',
      title: 'No Lyrics Yet',
      timingSource: 'none',
      lyricsEngineVersion: '',
      cues: [],
    },
    {
      id: 's_paste_bpm',
      title: 'Pasted Unsynced',
      timingSource: 'bpm',
      lyricsOrigin: 'manual:paste',
      lyricsEngineVersion: '2.7.0',
      cues: [{ id: 0, text: 'line' }],
    },
  ];

  // Manual protection distinguishes hand-timed/edited from plain BPM paste
  assert.equal(isManualLyrics(sampleSongs[2]), true);
  assert.equal(isManualLyrics(sampleSongs[5]), false);
  assert.equal(isSongOutdatedEngine(sampleSongs[0]), true);
  assert.equal(isSongOutdatedEngine(sampleSongs[1]), false);

  // Scope: outdated (default protectManual=true skips s_manual)
  const outdatedProtected = selectSongsForRescan(sampleSongs, {
    scope: 'outdated',
    protectManual: true,
  });
  assert.deepEqual(
    outdatedProtected.map((s) => s.id),
    ['s_legacy_asr', 's_missing', 's_paste_bpm']
  );

  // Scope: all (includes songs that ALREADY have lyrics AND are already on v2.7.1!)
  const allProtected = selectSongsForRescan(sampleSongs, {
    scope: 'all',
    protectManual: true,
  });
  assert.deepEqual(
    allProtected.map((s) => s.id),
    ['s_legacy_asr', 's_current_db', 's_ai_current', 's_missing', 's_paste_bpm']
  );

  // Scope: all with protectManual=false includes literally every song
  const allUnprotected = selectSongsForRescan(sampleSongs, {
    scope: 'all',
    protectManual: false,
  });
  assert.equal(allUnprotected.length, sampleSongs.length);

  // Scope: ai_and_asr
  const aiAsr = selectSongsForRescan(sampleSongs, {
    scope: 'ai_and_asr',
    protectManual: true,
  });
  assert.deepEqual(
    aiAsr.map((s) => s.id),
    ['s_legacy_asr', 's_ai_current']
  );

  // Scope: missing
  const missing = selectSongsForRescan(sampleSongs, {
    scope: 'missing',
  });
  assert.deepEqual(
    missing.map((s) => s.id),
    ['s_missing', 's_paste_bpm']
  );

  // Scope: selected
  const selected = selectSongsForRescan(sampleSongs, {
    scope: 'selected',
    songIds: ['s_manual', 's_current_db'],
  });
  assert.deepEqual(
    selected.map((s) => s.id),
    ['s_current_db', 's_manual']
  );

  // Breakdown counters
  const bd = computeEngineBreakdown(sampleSongs);
  assert.equal(bd.total, 6);
  assert.equal(bd.currentCount, 2);
  assert.equal(bd.outdatedCount, 4);
  assert.equal(bd.manualCount, 1);
  assert.equal(bd.aiAsrCount, 2);
  assert.equal(bd.dbCount, 1);
  assert.equal(bd.missingCount, 2);
});

test('config defaults, summarizeSong, and analyzeLibraryHealth expose engine tracking metadata', () => {
  assert.equal(DEFAULT_SETTINGS.lyricsEnginePolicy, 'new_only');
  assert.equal(DEFAULT_SETTINGS.protectManualLyrics, true);

  const meta = buildLyricsMeta({ origin: 'db:lrclib' });
  assert.equal(meta.lyricsEngineVersion, CURRENT_LYRICS_ENGINE_VERSION);
  assert.equal(meta.lyricsOrigin, 'db:lrclib');
  assert.equal(typeof meta.lyricsUpdatedAt, 'number');

  const summary = summarizeSong({
    id: 'song_x',
    source: 'youtube',
    title: 'Test',
    timingSource: 'lrclib',
    ...meta,
    cues: [{ id: 0, text: 'hello' }],
  });
  assert.equal(summary.lyricsEngineVersion, CURRENT_LYRICS_ENGINE_VERSION);
  assert.equal(summary.lyricsOrigin, 'db:lrclib');

  const health = analyzeLibraryHealth();
  assert.equal(health.currentLyricsEngineVersion, CURRENT_LYRICS_ENGINE_VERSION);
  assert.ok(health.engineBreakdown);
  assert.equal(typeof health.engineBreakdown.outdatedCount, 'number');
  assert.equal(typeof health.engineBreakdown.currentCount, 'number');
});

test('server exposes full rescan studio routes with single-job lock, cancel, and paired LAN route', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.match(src, /app\.get\('\/api\/library\/rescan-lyrics\/status'/);
  assert.match(src, /app\.post\('\/api\/library\/rescan-lyrics'/);
  assert.match(src, /app\.post\('\/api\/library\/rescan-lyrics\/cancel'/);
  assert.match(src, /app\.post\('\/api\/songs\/:id\/rescan-lyrics'/);
  assert.match(src, /app\.post\('\/api\/sync\/songs\/:id\/rescan-lyrics'/);
  assert.match(src, /broadcastSse\('lyrics_rescan_progress'/);
  assert.match(src, /res\.status\(409\)/);
});
