import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeNoteCues, normalizeNoteCues } from '../server/lib/gemini-service.js';
import { findActiveNoteIndex, pitchToMidi } from '../client/src/lib/notes.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const readText = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('normalizeNoteCues & mergeNoteCues clean pitch notation, clamp overlaps, and sort chronologically', () => {
  const raw = [
    { start: 8.5, end: 12.0, notes: ['a4', 'c#5', 'invalid!', 'e5'], chord: 'Am7', instrument: 'Piano', section: 'Chorus' },
    { start: 1.0, end: 9.2, notes: ['e4', 'g4', 'b4'], chord: 'Em', instrument: 'Guitar', section: 'Intro' },
    { start: 2.0, end: 3.0, notes: [], chord: '', motif: '' }, // empty -> dropped
  ];
  const norm = normalizeNoteCues(raw, 180000);
  assert.equal(norm.length, 2);
  assert.equal(norm[0].id, 0);
  assert.equal(norm[0].chord, 'Em');
  assert.deepEqual(norm[0].notes, ['E4', 'G4', 'B4']);
  // Overlap clamped cleanly to next cue startMs (8500)
  assert.equal(norm[0].endMs, 8500);
  assert.equal(norm[1].id, 1);
  assert.deepEqual(norm[1].notes, ['A4', 'C#5', 'E5']);

  // Deduplicating overlapping chunk merges
  const merged = mergeNoteCues(norm, [
    { startMs: 8550, endMs: 12000, notes: ['A4', 'C#5', 'E5'], chord: 'Am7', instrument: 'Piano' },
    { startMs: 13000, endMs: 16500, notes: ['F4', 'A4', 'C5'], chord: 'Fmaj7', instrument: 'Synth' },
  ]);
  assert.equal(merged.length, 3);
  assert.equal(merged[2].chord, 'Fmaj7');
});

test('NotesStage pitchToMidi & findActiveNoteIndex compute melody contour and active cue accurately', () => {
  assert.equal(pitchToMidi('C4'), 60);
  assert.equal(pitchToMidi('A4'), 69);
  assert.equal(pitchToMidi('C#5'), 73);
  assert.equal(pitchToMidi('Bb3'), 58);

  const cues = [
    { id: 0, startMs: 1000, endMs: 4000, notes: ['C4', 'E4'], chord: 'C' },
    { id: 1, startMs: 5000, endMs: 9000, notes: ['G4', 'B4'], chord: 'G' },
  ];
  assert.deepEqual(findActiveNoteIndex(cues, 500), { activeIdx: -1, nextIdx: 0 });
  assert.deepEqual(findActiveNoteIndex(cues, 960), { activeIdx: 0, nextIdx: 1 }); // 55ms lookahead
  assert.deepEqual(findActiveNoteIndex(cues, 2500), { activeIdx: 0, nextIdx: 1 });
  assert.deepEqual(findActiveNoteIndex(cues, 4500), { activeIdx: -1, nextIdx: 1 });
  assert.deepEqual(findActiveNoteIndex(cues, 6000), { activeIdx: 1, nextIdx: -1 });
});

test('v2.8.0 pure-AI engine upgrades to gemini-helium + gemini-transcribe-1 and wires Notes + Send-to-PC handoff', () => {
  const geminiSrc = readText('server/lib/gemini-service.js');
  assert.match(geminiSrc, /'gemini-helium'/);
  assert.match(geminiSrc, /'gemini-transcribe-1'/);
  assert.match(geminiSrc, /export async function generateNotesWithAi/);

  const srvSrc = readText('server/index.js');
  assert.match(srvSrc, /app\.post\('\/api\/songs\/:id\/generate-notes'/);
  assert.match(srvSrc, /app\.post\('\/api\/sync\/remote\/handoff'/);
  assert.match(srvSrc, /Bearer\\s\+/i, 'requireSyncAuth should accept Authorization Bearer as well as X-LyricStage-Token');
  assert.match(srvSrc, /__lyricstageOnRemoteHandoff/, 'server should wake desktop window on remote handoff');

  const mainCjs = readText('desktop/main.cjs');
  assert.match(mainCjs, /autoplay-policy.*no-user-gesture-required/);
  assert.match(mainCjs, /__lyricstageOnRemoteHandoff/);

  const stageSrc = readText('client/src/components/KaraokeStage.jsx');
  assert.match(stageSrc, /stage-mode-switcher/);
  assert.match(stageSrc, /autoNotesOnly/);
  assert.doesNotMatch(stageSrc, /Fetch Synced Lyrics \(Free\)/);

  const dockSrc = readText('client/src/components/PlayerDock.jsx');
  assert.match(dockSrc, /AI Sync Lyrics & Notes/);
  assert.match(dockSrc, /AI Generate Musical Notes/);
  assert.doesNotMatch(dockSrc, /Re-fetch YouTube Captions/);
  assert.doesNotMatch(dockSrc, /Auto-Align Pace & Offset \(Free\)/);
});

test('library-store preserves and merges noteCues, musicalKey, and isInstrumental across syncs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-v280-notes-'));
  const prevDataDir = process.env.LYRICSTAGE_DATA_DIR;
  process.env.LYRICSTAGE_DATA_DIR = tmpDir;
  try {
    const store = await import(`../server/lib/library-store.js?v280=${Date.now()}`);
    const now = Date.now();
    store.upsertSong({
      id: 'song_inst_1',
      source: 'local',
      title: 'Midnight Piano Solo',
      artist: 'Studio',
      cues: [],
      noteCues: [
        { id: 0, startMs: 1000, endMs: 5000, notes: ['C4', 'E4', 'G4'], chord: 'C', instrument: 'Piano' },
      ],
      musicalKey: 'C major',
      isInstrumental: true,
      notesModel: 'gemini-helium',
      notesUpdatedAt: now,
      timingSource: 'ai-instrumental',
      createdAt: now - 1000,
      updatedAt: now,
    });

    // Simulate incoming remote update (e.g. favorite toggled on another device without noteCues)
    store.mergeSyncState({
      songs: [
        {
          id: 'song_inst_1',
          source: 'local',
          title: 'Midnight Piano Solo',
          artist: 'Studio',
          cues: [],
          favorite: true,
          timingSource: 'none',
          createdAt: now - 1000,
          updatedAt: now + 5000,
        },
      ],
    });

    const merged = store.getSong('song_inst_1');
    assert.equal(merged.favorite, true);
    assert.equal(merged.noteCues.length, 1);
    assert.equal(merged.musicalKey, 'C major');
    assert.equal(merged.isInstrumental, true);
    const summary = store.summarizeSong(merged);
    assert.equal(summary.noteCount, 1);
    assert.equal(summary.isInstrumental, true);
    assert.equal(summary.musicalKey, 'C major');
  } finally {
    if (prevDataDir === undefined) delete process.env.LYRICSTAGE_DATA_DIR;
    else process.env.LYRICSTAGE_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
