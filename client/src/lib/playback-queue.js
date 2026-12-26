// Pure, deterministic snapshot playback queue for PC (mirrors Android PlaybackQueue).
//
// Playback order MUST NEVER be derived live from the mutable `songs` array
// (which can re-sort on sync, favorite, offset nudge, or edits). Once playback
// starts from a library view or playlist, this queue snapshots that exact ID
// order and persists across refreshes so Next/Prev never jump back to index 0
// or scramble unexpectedly.

export function createEmptyQueue() {
  return {
    ids: [],
    index: -1,
    unshuffledIds: null,
    shuffled: false,
  };
}

export function currentQueueId(state) {
  if (!state || !Array.isArray(state.ids)) return null;
  const idx = state.index;
  return idx >= 0 && idx < state.ids.length ? state.ids[idx] : null;
}

function dedupeIds(ids) {
  const out = [];
  const seen = new Set();
  for (const id of ids || []) {
    if (typeof id === 'string' && id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function fisherYatesShuffle(arr, rng = Math.random) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Replaces the queue with a new snapshot of `ids`.
 * When `shuffle` is true and `startId` is present, `startId` is pinned at
 * index 0 and the rest are shuffled after it so the entire queue plays once
 * without repeating or immediately hitting end-of-queue.
 */
export function replaceQueue(
  _state,
  ids,
  { startId = null, shuffle = false, rng = Math.random } = {}
) {
  const unique = dedupeIds(ids);
  if (unique.length === 0) {
    return {
      ids: [],
      index: -1,
      unshuffledIds: null,
      shuffled: Boolean(shuffle),
    };
  }
  if (shuffle && unique.length > 1) {
    const hasStart = startId && unique.includes(startId);
    if (hasStart) {
      const rest = fisherYatesShuffle(
        unique.filter((id) => id !== startId),
        rng
      );
      return {
        ids: [startId, ...rest],
        index: 0,
        unshuffledIds: unique,
        shuffled: true,
      };
    }
    const mixed = fisherYatesShuffle(unique, rng);
    return {
      ids: mixed,
      index: -1,
      unshuffledIds: unique,
      shuffled: true,
    };
  }
  return {
    ids: unique,
    index: startId ? unique.indexOf(startId) : -1,
    unshuffledIds: null,
    shuffled: false,
  };
}

/**
 * Anchors the cursor to `songId` WITHOUT scrambling an existing queue.
 * - If `songId` is already in `state.ids`, simply moves `index` to it.
 * - If the queue is empty, builds an initial snapshot from `fallbackIds`.
 * - If the queue already has items and `songId` is new (e.g. newly imported),
 *   inserts `songId` right after the current cursor instead of wiping the queue.
 */
export function syncQueueToSong(
  state,
  songId,
  fallbackIds = [],
  { shuffle = false, rng = Math.random } = {}
) {
  const cur = state || createEmptyQueue();
  if (!songId) return cur;

  const existingIdx = cur.ids.indexOf(songId);
  if (existingIdx >= 0) {
    if (cur.index === existingIdx) return cur;
    return { ...cur, index: existingIdx };
  }

  if (cur.ids.length === 0) {
    const seed = dedupeIds(fallbackIds);
    if (!seed.includes(songId)) seed.unshift(songId);
    return replaceQueue(cur, seed, { startId: songId, shuffle, rng });
  }

  const nextIds = [...cur.ids];
  const insertAt = Math.max(0, Math.min(nextIds.length, cur.index + 1));
  nextIds.splice(insertAt, 0, songId);
  const nextUnshuffled = cur.unshuffledIds
    ? cur.unshuffledIds.includes(songId)
      ? [...cur.unshuffledIds]
      : [...cur.unshuffledIds, songId]
    : null;
  return {
    ...cur,
    ids: nextIds,
    index: insertAt,
    unshuffledIds: nextUnshuffled,
  };
}

/**
 * Toggles shuffle cleanly without losing the currently playing track or
 * forgetting the pre-shuffle order.
 */
export function setQueueShuffle(state, enabled, { rng = Math.random } = {}) {
  const cur = state || createEmptyQueue();
  const want = Boolean(enabled);
  if (want === cur.shuffled) return cur;

  const curId = currentQueueId(cur);
  if (want) {
    const base = [...cur.ids];
    if (base.length <= 1) {
      return { ...cur, unshuffledIds: base, shuffled: true };
    }
    if (curId && base.includes(curId)) {
      const rest = fisherYatesShuffle(
        base.filter((id) => id !== curId),
        rng
      );
      return {
        ids: [curId, ...rest],
        index: 0,
        unshuffledIds: base,
        shuffled: true,
      };
    }
    return {
      ids: fisherYatesShuffle(base, rng),
      index: -1,
      unshuffledIds: base,
      shuffled: true,
    };
  }

  // Turning shuffle OFF: restore original order while keeping only live IDs
  // (plus any items queued manually while shuffled) and staying on curId.
  const liveSet = new Set(cur.ids);
  const restored = [];
  const seen = new Set();
  for (const id of cur.unshuffledIds || cur.ids) {
    if (liveSet.has(id) && !seen.has(id)) {
      seen.add(id);
      restored.push(id);
    }
  }
  for (const id of cur.ids) {
    if (!seen.has(id)) {
      seen.add(id);
      restored.push(id);
    }
  }
  return {
    ids: restored,
    index: curId ? restored.indexOf(curId) : -1,
    unshuffledIds: null,
    shuffled: false,
  };
}

export function getNextQueueId(state, { repeatAll = false } = {}) {
  if (!state || !state.ids.length) return null;
  if (state.index >= 0 && state.index < state.ids.length - 1) {
    return state.ids[state.index + 1];
  }
  if (repeatAll && state.ids.length > 0) {
    return state.ids[0];
  }
  return null;
}

export function getPrevQueueId(state, { repeatAll = false } = {}) {
  if (!state || !state.ids.length) return null;
  if (state.index > 0) {
    return state.ids[state.index - 1];
  }
  if (repeatAll && state.ids.length > 1) {
    return state.ids[state.ids.length - 1];
  }
  return null;
}

export function insertQueueNext(state, songId) {
  const cur = state || createEmptyQueue();
  if (!songId) return cur;
  const curId = currentQueueId(cur);
  if (curId === songId) return cur;

  const ids = [...cur.ids];
  let index = cur.index;
  const existing = ids.indexOf(songId);
  if (existing >= 0) {
    ids.splice(existing, 1);
    if (existing < index) index--;
  }
  const target = Math.max(0, Math.min(ids.length, index + 1));
  ids.splice(target, 0, songId);

  const unshuffledIds = cur.unshuffledIds
    ? cur.unshuffledIds.includes(songId)
      ? [...cur.unshuffledIds]
      : [...cur.unshuffledIds, songId]
    : null;
  return { ...cur, ids, index, unshuffledIds };
}

export function enqueueSong(state, songId) {
  const cur = state || createEmptyQueue();
  if (!songId) return cur;
  const curId = currentQueueId(cur);
  if (curId === songId) return cur;

  const ids = [...cur.ids];
  let index = cur.index;
  const existing = ids.indexOf(songId);
  if (existing >= 0) {
    ids.splice(existing, 1);
    if (existing < index) index--;
  }
  ids.push(songId);

  const unshuffledIds = cur.unshuffledIds
    ? cur.unshuffledIds.includes(songId)
      ? [...cur.unshuffledIds]
      : [...cur.unshuffledIds, songId]
    : null;
  return { ...cur, ids, index, unshuffledIds };
}

export function enqueueSongs(state, songIds) {
  let next = state || createEmptyQueue();
  for (const id of songIds || []) {
    next = enqueueSong(next, id);
  }
  return next;
}

export function moveQueueItem(state, fromIdx, toIdx) {
  const cur = state || createEmptyQueue();
  if (
    fromIdx < 0 ||
    fromIdx >= cur.ids.length ||
    toIdx < 0 ||
    toIdx >= cur.ids.length ||
    fromIdx === toIdx
  ) {
    return cur;
  }
  const curId = currentQueueId(cur);
  const ids = [...cur.ids];
  const [item] = ids.splice(fromIdx, 1);
  ids.splice(toIdx, 0, item);
  return {
    ...cur,
    ids,
    index: curId ? ids.indexOf(curId) : cur.index,
  };
}

export function removeQueueAt(state, idx) {
  const cur = state || createEmptyQueue();
  if (idx < 0 || idx >= cur.ids.length) return cur;
  const ids = [...cur.ids];
  const [removedId] = ids.splice(idx, 1);
  let index = cur.index;
  if (ids.length === 0) {
    index = -1;
  } else if (idx < index) {
    index--;
  } else if (index >= ids.length) {
    index = ids.length - 1;
  }
  const unshuffledIds = cur.unshuffledIds
    ? cur.unshuffledIds.filter((id) => id !== removedId)
    : null;
  return { ...cur, ids, index, unshuffledIds };
}

export function clearUpcomingQueue(state) {
  const cur = state || createEmptyQueue();
  if (cur.index < 0) return createEmptyQueue();
  const ids = cur.ids.slice(0, cur.index + 1);
  const keepSet = new Set(ids);
  const unshuffledIds = cur.unshuffledIds
    ? cur.unshuffledIds.filter((id) => keepSet.has(id))
    : null;
  return { ...cur, ids, unshuffledIds };
}

/**
 * Drops ONLY deleted song IDs from the queue without EVER re-sorting or
 * resetting the cursor back to index 0 when the library refreshes.
 */
export function pruneMissingFromQueue(state, validIdSet) {
  const cur = state || createEmptyQueue();
  if (!cur.ids.length || !validIdSet) return cur;

  const curId = currentQueueId(cur);
  const nextIds = cur.ids.filter((id) => validIdSet.has(id));
  const nextUnshuffled = cur.unshuffledIds
    ? cur.unshuffledIds.filter((id) => validIdSet.has(id))
    : null;

  if (
    nextIds.length === cur.ids.length &&
    (!cur.unshuffledIds || nextUnshuffled.length === cur.unshuffledIds.length)
  ) {
    return cur;
  }

  let nextIndex = -1;
  if (nextIds.length > 0) {
    if (curId && validIdSet.has(curId)) {
      nextIndex = nextIds.indexOf(curId);
    } else if (cur.index >= 0) {
      // Currently playing song was deleted: keep cursor pointing at the next surviving slot
      let survivorsBefore = 0;
      for (let i = 0; i < cur.index && i < cur.ids.length; i++) {
        if (validIdSet.has(cur.ids[i])) survivorsBefore++;
      }
      nextIndex = Math.min(survivorsBefore, nextIds.length - 1);
    }
  }

  return {
    ...cur,
    ids: nextIds,
    index: nextIndex,
    unshuffledIds: nextUnshuffled,
  };
}

export function jumpQueueToIndex(state, idx) {
  const cur = state || createEmptyQueue();
  if (idx < 0 || idx >= cur.ids.length) return { state: cur, songId: null };
  return {
    state: { ...cur, index: idx },
    songId: cur.ids[idx],
  };
}

export function getUpcomingQueueItems(state) {
  if (!state || !Array.isArray(state.ids) || state.ids.length === 0) return [];
  const start = state.index >= 0 ? state.index + 1 : 0;
  return state.ids.slice(start).map((id, offset) => ({
    id,
    queueIndex: start + offset,
  }));
}

export function serializeQueue(state) {
  const cur = state || createEmptyQueue();
  return JSON.stringify({
    v: 1,
    ids: cur.ids,
    index: cur.index,
    unshuffledIds: cur.unshuffledIds,
    shuffled: cur.shuffled,
  });
}

export function deserializeQueue(raw, validIdSet = null) {
  if (!raw) return createEmptyQueue();
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || !Array.isArray(parsed.ids)) return createEmptyQueue();
    const ids = dedupeIds(parsed.ids);
    const rawIdx = Number.isInteger(parsed.index) ? parsed.index : -1;
    const index = rawIdx >= 0 && rawIdx < ids.length ? rawIdx : ids.length > 0 ? 0 : -1;
    const shuffled = Boolean(parsed.shuffled);
    const unshuffledIds =
      shuffled && Array.isArray(parsed.unshuffledIds) ? dedupeIds(parsed.unshuffledIds) : null;
    const base = { ids, index, unshuffledIds, shuffled };
    return validIdSet ? pruneMissingFromQueue(base, validIdSet) : base;
  } catch {
    return createEmptyQueue();
  }
}
