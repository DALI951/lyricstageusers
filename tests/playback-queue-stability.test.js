import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clearUpcomingQueue,
  createEmptyQueue,
  currentQueueId,
  deserializeQueue,
  enqueueSongs,
  getNextQueueId,
  getPrevQueueId,
  getUpcomingQueueItems,
  insertQueueNext,
  jumpQueueToIndex,
  moveQueueItem,
  pruneMissingFromQueue,
  removeQueueAt,
  replaceQueue,
  serializeQueue,
  setQueueShuffle,
  syncQueueToSong,
} from '../client/src/lib/playback-queue.js';

function makeSeededRng(seed = 42) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

test('PC PlaybackQueue snapshots order and never resets to index 0 on library refresh/resort', () => {
  const initial = ['s1', 's2', 's3', 's4', 's5'];
  let q = replaceQueue(createEmptyQueue(), initial, { startId: 's3' });
  assert.equal(currentQueueId(q), 's3');
  assert.equal(q.index, 2);
  assert.equal(getNextQueueId(q), 's4');
  assert.equal(getPrevQueueId(q), 's2');

  // Simulate library refresh where s3 jumped to index 0 (e.g. favorited/synced/edited)
  const validSet = new Set(['s3', 's1', 's2', 's4', 's5']);
  q = pruneMissingFromQueue(q, validSet);
  assert.deepEqual(q.ids, initial);
  assert.equal(currentQueueId(q), 's3');
  assert.equal(getNextQueueId(q), 's4');

  // Syncing to a newly imported track inserts it without wiping the queue
  q = syncQueueToSong(q, 's_new', ['s_new', ...initial]);
  assert.equal(currentQueueId(q), 's_new');
  assert.equal(getNextQueueId(q), 's4');
  assert.equal(getPrevQueueId(q), 's3');
});

test('PC PlaybackQueue shuffle pins current track, walks every song once, and restores original order', () => {
  const rng = makeSeededRng(1337);
  const initial = ['a', 'b', 'c', 'd', 'e', 'f'];
  let q = replaceQueue(createEmptyQueue(), initial, { startId: 'c' });

  q = setQueueShuffle(q, true, { rng });
  assert.equal(q.shuffled, true);
  assert.equal(q.index, 0);
  assert.equal(currentQueueId(q), 'c');
  assert.equal(q.ids.length, initial.length);
  assert.deepEqual([...q.ids].sort(), [...initial].sort());

  // Walk Next through entire shuffled queue without repeating
  const visited = [currentQueueId(q)];
  while (true) {
    const next = getNextQueueId(q);
    if (!next) break;
    q = syncQueueToSong(q, next, initial);
    visited.push(currentQueueId(q));
  }
  assert.equal(visited.length, initial.length);
  assert.equal(new Set(visited).size, initial.length);

  // Previous returns to the exact previous track in shuffle history
  const beforeLast = visited[visited.length - 2];
  assert.equal(getPrevQueueId(q), beforeLast);

  // Turning shuffle OFF restores exact original order anchored on the active track
  const activeBeforeUnshuffle = currentQueueId(q);
  q = setQueueShuffle(q, false);
  assert.equal(q.shuffled, false);
  assert.deepEqual(q.ids, initial);
  assert.equal(currentQueueId(q), activeBeforeUnshuffle);
});

test('PC PlaybackQueue Up-Next operations and JSON persistence preserve cursor & order', () => {
  let q = replaceQueue(createEmptyQueue(), ['a', 'b', 'c', 'd'], { startId: 'b' });
  q = insertQueueNext(q, 'd');
  assert.deepEqual(q.ids, ['a', 'b', 'd', 'c']);
  assert.equal(currentQueueId(q), 'b');

  q = enqueueSongs(q, ['e', 'f']);
  assert.deepEqual(q.ids, ['a', 'b', 'd', 'c', 'e', 'f']);

  q = moveQueueItem(q, 2, 4); // move 'd' down
  assert.equal(currentQueueId(q), 'b');
  assert.equal(q.ids[4], 'd');

  const upcoming = getUpcomingQueueItems(q);
  assert.equal(upcoming[0].id, 'c');
  assert.equal(upcoming[0].queueIndex, 2);

  // Persist & restore with 'c' deleted remotely
  const raw = serializeQueue(q);
  const restored = deserializeQueue(raw, new Set(['a', 'b', 'd', 'e', 'f']));
  assert.equal(currentQueueId(restored), 'b');
  assert.deepEqual(restored.ids, ['a', 'b', 'e', 'd', 'f']);

  const jumped = jumpQueueToIndex(restored, 3);
  assert.equal(jumped.songId, 'd');
  assert.equal(currentQueueId(jumped.state), 'd');

  const cleared = clearUpcomingQueue(jumped.state);
  assert.deepEqual(cleared.ids, ['a', 'b', 'e', 'd']);

  const removed = removeQueueAt(cleared, 0);
  assert.equal(currentQueueId(removed), 'd');
  assert.equal(removed.index, 2);
});

test('library-store updateSong({ touchUpdatedAt: false }) preserves updatedAt and library order', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-order-stable-'));
  const prevData = process.env.LYRICSTAGE_DATA_DIR;
  const prevOwner = process.env.LYRICSTAGE_OWNER_PROFILE;
  process.env.LYRICSTAGE_DATA_DIR = tmpDir;
  process.env.LYRICSTAGE_OWNER_PROFILE = '';

  try {
    const store = await import(`../server/lib/library-store.js?t=${Date.now()}`);
    store.upsertSong({
      id: 'song_old',
      source: 'local',
      title: 'Old Track',
      durationSec: 180,
      createdAt: 1000,
    });
    // Ensure distinct timestamp for newer song
    await new Promise((r) => setTimeout(r, 15));
    store.upsertSong({
      id: 'song_new',
      source: 'local',
      title: 'New Track',
      durationSec: 200,
      createdAt: 2000,
    });

    const before = store.listSongs();
    assert.deepEqual(before.map((s) => s.id), ['song_new', 'song_old']);
    const oldUpdatedAt = before.find((s) => s.id === 'song_old').updatedAt;

    // Background housekeeping (e.g., onLoadedMetadata durationSec or local cache pointer)
    // must NOT bump updatedAt or teleport song_old to index 0!
    await new Promise((r) => setTimeout(r, 15));
    const patched = store.updateSong(
      'song_old',
      { durationSec: 184.5, audioFile: 'audio.mp3' },
      { touchUpdatedAt: false }
    );
    assert.equal(patched.durationSec, 184.5);
    assert.equal(patched.updatedAt, oldUpdatedAt);

    const after = store.listSongs();
    assert.deepEqual(
      after.map((s) => s.id),
      ['song_new', 'song_old'],
      'housekeeping update must not scramble library order'
    );
  } finally {
    if (prevData === undefined) delete process.env.LYRICSTAGE_DATA_DIR;
    else process.env.LYRICSTAGE_DATA_DIR = prevData;
    if (prevOwner === undefined) delete process.env.LYRICSTAGE_OWNER_PROFILE;
    else process.env.LYRICSTAGE_OWNER_PROFILE = prevOwner;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
