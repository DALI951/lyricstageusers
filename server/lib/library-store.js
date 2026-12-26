import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { LIBRARY_PATH, MEDIA_DIR, ensureDataDirs } from './config.js';
import {
  exportSongAss,
  exportSongEnhancedLrc,
  exportSongVtt,
  formatLrcTime,
  formatSrtTime,
} from './subtitle-io.js';
import {
  CURRENT_LYRICS_ENGINE_VERSION,
  compareEngineVersions,
  computeEngineBreakdown,
  inferLyricsOrigin,
} from './lyrics-engine.js';

export { exportSongAss, exportSongEnhancedLrc, exportSongVtt };

function atomicWriteJson(filePath, data) {
  ensureDataDirs();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

const TOMBSTONE_TTL_MS = 180 * 24 * 60 * 60 * 1000;

export function toEpochMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
    const p = Date.parse(v);
    if (Number.isFinite(p)) return p;
  }
  return 0;
}

function pruneTombstones(map) {
  const out = {};
  if (!map || typeof map !== 'object') return out;
  const cutoff = Date.now() - TOMBSTONE_TTL_MS;
  for (const [k, v] of Object.entries(map)) {
    const ts = toEpochMs(v);
    if (k && ts > cutoff) out[k] = ts;
  }
  return out;
}

function readDb() {
  ensureDataDirs();
  if (!fs.existsSync(LIBRARY_PATH)) {
    return { version: 2, songs: [], playlists: [], deletedSongs: {}, deletedPlaylists: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(LIBRARY_PATH, 'utf8'));
    if (parsed && Array.isArray(parsed.songs)) {
      if (!Array.isArray(parsed.playlists)) parsed.playlists = [];
      if (!parsed.deletedSongs || typeof parsed.deletedSongs !== 'object') parsed.deletedSongs = {};
      if (!parsed.deletedPlaylists || typeof parsed.deletedPlaylists !== 'object') parsed.deletedPlaylists = {};
      return parsed;
    }
  } catch {
    try {
      fs.copyFileSync(LIBRARY_PATH, `${LIBRARY_PATH}.bak.${Date.now()}`);
    } catch {
      // ignore
    }
  }
  return { version: 2, songs: [], playlists: [], deletedSongs: {}, deletedPlaylists: {} };
}

function writeDb(db) {
  atomicWriteJson(LIBRARY_PATH, {
    version: 2,
    songs: db.songs || [],
    playlists: db.playlists || [],
    deletedSongs: pruneTombstones(db.deletedSongs),
    deletedPlaylists: pruneTombstones(db.deletedPlaylists),
  });
}

export function getRawDb() {
  return readDb();
}

export function createSongId(prefix = 'song') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function ensureSongMediaDir(songId) {
  const safeId = sanitizeId(songId);
  const dir = path.join(MEDIA_DIR, safeId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function sanitizeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

export function getMediaFilePath(songId, fileName) {
  const safeId = sanitizeId(songId);
  const safeName = path.basename(String(fileName || ''));
  if (!safeId || !safeName || safeName === '.' || safeName === '..') {
    return null;
  }
  const full = path.resolve(MEDIA_DIR, safeId, safeName);
  const base = path.resolve(MEDIA_DIR, safeId);
  if (!full.startsWith(base + path.sep)) {
    return null;
  }
  return full;
}

export function summarizeSong(song) {
  return {
    id: song.id,
    source: song.source,
    sourceUrl: song.sourceUrl || '',
    externalId: song.externalId || '',
    title: song.title,
    artist: song.artist || '',
    artistHandle: song.artistHandle || '',
    avatarUrl: song.avatarUrl || '',
    coverUrl: song.coverUrl || '',
    hasAudio: Boolean(song.audioUrl || song.youtubeId),
    hasStems: Boolean(song.stems?.instrumentalUrl && song.stems?.vocalsUrl),
    audioUrl: song.audioUrl || '',
    youtubeId: song.youtubeId || '',
    durationSec: song.durationSec || 0,
    bpm: song.bpm || null,
    styleTags: song.styleTags || '',
    displayTags: song.displayTags || [],
    modelVersion: song.modelVersion || '',
    mood: song.mood || null,
    timingSource: song.timingSource || 'bpm',
    lyricsEngineVersion: song.lyricsEngineVersion || '',
    lyricsOrigin: song.lyricsOrigin || inferLyricsOrigin(song),
    lyricsUpdatedAt: song.lyricsUpdatedAt || null,
    syncConfidence: typeof song.syncConfidence === 'number' ? song.syncConfidence : null,
    cueCount: Array.isArray(song.cues) ? song.cues.length : 0,
    noteCount: Array.isArray(song.noteCues) ? song.noteCues.length : 0,
    isInstrumental: Boolean(song.isInstrumental),
    musicalKey: song.musicalKey || '',
    availableTracks: Object.keys(song.tracks || {}).filter(
      (k) => song.tracks[k] && Object.keys(song.tracks[k]).length > 0
    ),
    hasInsights: Boolean(song.insights?.summary),
    sourceLanguage: song.sourceLanguage || 'auto',
    syncOffsetMs: song.syncOffsetMs || 0,
    playCount: song.playCount || 0,
    lastPlayedAt: song.lastPlayedAt || null,
    createdAt: song.createdAt,
    updatedAt: song.updatedAt,
    favorite: Boolean(song.favorite),
  };
}

export function listSongs() {
  const db = readDb();
  return [...db.songs]
    .sort(
      (a, b) =>
        (b.updatedAt || 0) - (a.updatedAt || 0) ||
        (b.createdAt || 0) - (a.createdAt || 0) ||
        String(a.id || '').localeCompare(String(b.id || ''))
    )
    .map(summarizeSong);
}

export function getSong(songId) {
  const db = readDb();
  return db.songs.find((s) => s.id === songId) || null;
}

export function findSongByExternalId(source, externalId) {
  if (!externalId) return null;
  const db = readDb();
  return db.songs.find((s) => s.source === source && s.externalId === externalId) || null;
}

export function upsertSong(song) {
  const db = readDb();
  const now = Date.now();
  const idx = db.songs.findIndex((s) => s.id === song.id);
  const record = {
    ...song,
    playCount: idx >= 0 ? db.songs[idx].playCount || 0 : song.playCount || 0,
    lastPlayedAt: idx >= 0 ? db.songs[idx].lastPlayedAt || null : song.lastPlayedAt || null,
    createdAt: idx >= 0 ? db.songs[idx].createdAt : song.createdAt || now,
    updatedAt: now,
  };
  if (idx >= 0) {
    db.songs[idx] = record;
  } else {
    db.songs.unshift(record);
  }
  if (db.deletedSongs && record.id in db.deletedSongs) {
    delete db.deletedSongs[record.id];
  }
  writeDb(db);
  return record;
}

export function updateSong(songId, updater, { touchUpdatedAt = true } = {}) {
  const db = readDb();
  const idx = db.songs.findIndex((s) => s.id === songId);
  if (idx === -1) return null;
  const current = db.songs[idx];
  const patch = typeof updater === 'function' ? updater(current) : updater;
  const updated = {
    ...current,
    ...patch,
    id: current.id,
    createdAt: current.createdAt,
    updatedAt: touchUpdatedAt ? Date.now() : current.updatedAt || current.createdAt || Date.now(),
  };
  db.songs[idx] = updated;
  writeDb(db);
  return updated;
}

export function recordSongPlay(songId) {
  const db = readDb();
  const idx = db.songs.findIndex((s) => s.id === songId);
  if (idx === -1) return null;
  const cur = db.songs[idx];
  const updated = {
    ...cur,
    playCount: (cur.playCount || 0) + 1,
    lastPlayedAt: Date.now(),
  };
  db.songs[idx] = updated;
  writeDb(db);
  return summarizeSong(updated);
}

export function deleteSong(songId) {
  const db = readDb();
  const idx = db.songs.findIndex((s) => s.id === songId);
  if (idx === -1) return false;
  db.songs.splice(idx, 1);
  db.deletedSongs = { ...(db.deletedSongs || {}), [songId]: Date.now() };
  // Remove references from playlists
  db.playlists = (db.playlists || []).map((pl) => ({
    ...pl,
    songIds: (pl.songIds || []).filter((id) => id !== songId),
  }));
  writeDb(db);

  const safeId = sanitizeId(songId);
  if (safeId) {
    const dir = path.join(MEDIA_DIR, safeId);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Playlists / Collections
// ---------------------------------------------------------------------------

export function listPlaylists() {
  const db = readDb();
  const validIds = new Set(db.songs.map((s) => s.id));
  return (db.playlists || []).map((pl) => ({
    ...pl,
    songIds: (pl.songIds || []).filter((id) => validIds.has(id)),
  }));
}

export function createPlaylist(name, color = '#ff8cc6') {
  const cleanName = String(name || '').trim().slice(0, 60);
  if (!cleanName) throw new Error('Playlist name is required.');
  const db = readDb();
  const pl = {
    id: `pl_${crypto.randomBytes(5).toString('hex')}`,
    name: cleanName,
    color: String(color || '#ff8cc6').slice(0, 20),
    songIds: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  db.playlists = [...(db.playlists || []), pl];
  writeDb(db);
  return pl;
}

export function updatePlaylist(playlistId, patch) {
  const db = readDb();
  const idx = (db.playlists || []).findIndex((p) => p.id === playlistId);
  if (idx === -1) return null;
  const cur = db.playlists[idx];
  const next = { ...cur, updatedAt: Date.now() };
  if (typeof patch?.name === 'string' && patch.name.trim()) {
    next.name = patch.name.trim().slice(0, 60);
  }
  if (typeof patch?.color === 'string' && patch.color.trim()) {
    next.color = patch.color.trim().slice(0, 20);
  }
  if (Array.isArray(patch?.songIds)) {
    const validIds = new Set(db.songs.map((s) => s.id));
    next.songIds = Array.from(new Set(patch.songIds.filter((id) => validIds.has(id))));
  }
  db.playlists[idx] = next;
  writeDb(db);
  return next;
}

export function toggleSongInPlaylist(playlistId, songId) {
  const db = readDb();
  const idx = (db.playlists || []).findIndex((p) => p.id === playlistId);
  if (idx === -1) return null;
  const cur = db.playlists[idx];
  const exists = (cur.songIds || []).includes(songId);
  const nextIds = exists
    ? cur.songIds.filter((id) => id !== songId)
    : [...(cur.songIds || []), songId];
  db.playlists[idx] = { ...cur, songIds: nextIds, updatedAt: Date.now() };
  writeDb(db);
  return { playlist: db.playlists[idx], added: !exists };
}

export function deletePlaylist(playlistId) {
  const db = readDb();
  const prevLen = (db.playlists || []).length;
  db.playlists = (db.playlists || []).filter((p) => p.id !== playlistId);
  if (db.playlists.length === prevLen) return false;
  db.deletedPlaylists = { ...(db.deletedPlaylists || {}), [playlistId]: Date.now() };
  writeDb(db);
  return true;
}

// ---------------------------------------------------------------------------
// Full-Library Lyric & Metadata Search (powers Ctrl+K jump-to-timestamp!)
// ---------------------------------------------------------------------------

export function searchLibraryLyrics(query, limit = 24) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return { songs: listSongs().slice(0, 10), lyrics: [] };
  const db = readDb();
  const songHits = [];
  const lyricHits = [];

  for (const s of db.songs) {
    const metaMatch =
      (s.title || '').toLowerCase().includes(q) ||
      (s.artist || '').toLowerCase().includes(q) ||
      (s.styleTags || '').toLowerCase().includes(q);
    if (metaMatch) songHits.push(summarizeSong(s));

    for (const cue of s.cues || []) {
      if (lyricHits.length >= limit) break;
      const orig = String(cue.text || '');
      const en = String(s.tracks?.english?.[cue.id] || '');
      const ph = String(s.tracks?.phonetic?.[cue.id] || '');
      let matchedText = '';
      let matchedTrack = 'original';
      if (orig.toLowerCase().includes(q)) {
        matchedText = orig;
      } else if (en.toLowerCase().includes(q)) {
        matchedText = en;
        matchedTrack = 'english';
      } else if (ph.toLowerCase().includes(q)) {
        matchedText = ph;
        matchedTrack = 'phonetic';
      }
      if (matchedText) {
        lyricHits.push({
          songId: s.id,
          songTitle: s.title,
          artist: s.artist || '',
          coverUrl: s.coverUrl || '',
          accent: s.mood?.palette?.accent || '#ff8cc6',
          cueId: cue.id,
          startMs: cue.startMs || 0,
          text: matchedText,
          track: matchedTrack,
        });
      }
    }
  }

  return { songs: songHits.slice(0, 12), lyrics: lyricHits };
}

// ---------------------------------------------------------------------------
// Privacy-Safe JSON Library Backup & Restore (zero API keys!)
// ---------------------------------------------------------------------------

export function exportLibraryBackup() {
  const db = readDb();
  return {
    app: 'LyricStage',
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    songCount: db.songs.length,
    playlistCount: (db.playlists || []).length,
    songs: db.songs,
    playlists: db.playlists || [],
  };
}

export function importLibraryBackup(payload) {
  if (!payload || !Array.isArray(payload.songs)) {
    throw new Error('Invalid LyricStage backup JSON (missing songs array).');
  }
  const db = readDb();
  const existingById = new Map(db.songs.map((s) => [s.id, s]));
  let added = 0;
  let updated = 0;

  for (const incoming of payload.songs) {
    if (!incoming || typeof incoming !== 'object' || !incoming.id || !incoming.title) continue;
    const prev = existingById.get(incoming.id);
    if (prev) {
      // Preserve local audioFile / coverFile pointers if present on disk
      existingById.set(incoming.id, {
        ...incoming,
        audioFile: prev.audioFile || incoming.audioFile,
        audioUrl: prev.audioUrl || incoming.audioUrl,
        coverFile: prev.coverFile || incoming.coverFile,
        coverUrl: prev.coverUrl || incoming.coverUrl,
      });
      updated++;
    } else {
      existingById.set(incoming.id, incoming);
      added++;
    }
  }

  const plById = new Map((db.playlists || []).map((p) => [p.id, p]));
  for (const pl of Array.isArray(payload.playlists) ? payload.playlists : []) {
    if (pl && pl.id && pl.name) plById.set(pl.id, pl);
  }

  writeDb({
    songs: Array.from(existingById.values()),
    playlists: Array.from(plById.values()),
    deletedSongs: db.deletedSongs || {},
    deletedPlaylists: db.deletedPlaylists || {},
  });
  return { added, updated, total: existingById.size, playlists: plById.size };
}

// ---------------------------------------------------------------------------
// Bidirectional LWW + Tombstone Sync Merge (PC <-> Phone <-> Private GitHub Cloud)
// Preserves local disk audio/cover files AND prefers treated/synced lyric cues!
// ---------------------------------------------------------------------------

const TIMING_QUALITY_RANK = {
  'ai-word': 6,
  manual: 5,
  'yt-karaoke': 5,
  'id3-synced': 5,
  lrclib: 4,
  netease: 4,
  'yt-cc': 4,
  'ai-hybrid': 4,
  'ai-line': 3,
  'yt-asr': 3,
  'ai-youtube': 2,
  bpm: 1,
  none: 0,
};

const MEANINGFUL_CUE_RE = /[\p{L}\p{N}]/u;

/**
 * Returns true if a song's translation / phonetic track map is already populated
 * enough to serve from cache without burning Gemini tokens again.
 * Tolerates Gemini skipping pure symbol / musical-note lines (e.g. "♪", "...").
 */
const NON_LATIN_SCRIPT_CHECKS = {
  ar: /[\u0600-\u06FF]/,
  he: /[\u0590-\u05FF]/,
  fa: /[\u0600-\u06FF]/,
  ur: /[\u0600-\u06FF]/,
  ru: /[\u0400-\u04FF]/,
  ja: /[\u3040-\u30FF\u4E00-\u9FFF]/,
  ko: /[\uAC00-\uD7AF\u1100-\u11FF]/,
  hi: /[\u0900-\u097F]/,
  zh: /[\u4E00-\u9FFF]/,
};

export function isTrackCached(cues = [], trackMap = null, trackKey = '') {
  if (!Array.isArray(cues) || cues.length === 0) return false;
  if (!trackMap || typeof trackMap !== 'object') return false;
  const meaningful = cues.filter((c) => MEANINGFUL_CUE_RE.test(String(c?.text || '').trim()));
  if (meaningful.length === 0) {
    return Object.values(trackMap).some((v) => typeof v === 'string' && v.trim().length > 0);
  }
  const langBase = String(trackKey || '').startsWith('lang:')
    ? String(trackKey).slice(5).toLowerCase().split(/[-_]/)[0]
    : '';
  const scriptRe = NON_LATIN_SCRIPT_CHECKS[langBase] || null;
  let filled = 0;
  let scriptHits = 0;
  for (const c of meaningful) {
    const val = trackMap[c.id] ?? trackMap[String(c.id)];
    if (typeof val === 'string' && val.trim().length > 0) {
      filled++;
      if (scriptRe && scriptRe.test(val)) scriptHits++;
    }
  }
  const threshold = Math.max(1, Math.ceil(meaningful.length * 0.7));
  if (filled < threshold) return false;
  if (scriptRe && meaningful.length >= 3 && scriptHits < Math.max(1, Math.ceil(filled * 0.25))) {
    return false;
  }
  return true;
}

/**
 * Fills any symbol-only / instrumental cues left empty by Gemini so the saved
 * track map stays complete and consistent across PC and Android.
 */
export function normalizeTrackMapForCache(cues = [], trackMap = {}) {
  const out = {};
  if (trackMap && typeof trackMap === 'object') {
    for (const [k, v] of Object.entries(trackMap)) {
      if (typeof v === 'string' && v.trim().length > 0) out[k] = v.trim();
    }
  }
  if (Array.isArray(cues)) {
    for (const c of cues) {
      const key = String(c.id);
      const raw = String(c?.text || '').trim();
      if (!out[key] && raw && !MEANINGFUL_CUE_RE.test(raw)) {
        out[key] = raw;
      }
    }
  }
  return out;
}

function mergeTrackMaps(baseTracks = {}, otherTracks = {}) {
  const keys = new Set([...Object.keys(otherTracks || {}), ...Object.keys(baseTracks || {})]);
  const merged = {};
  for (const k of keys) {
    const a = baseTracks?.[k];
    const b = otherTracks?.[k];
    const hasA = a && typeof a === 'object' && Object.keys(a).length > 0;
    const hasB = b && typeof b === 'object' && Object.keys(b).length > 0;
    if (hasA && hasB) {
      // Combine non-empty cue entries from both devices; winner (`baseTracks`) wins per line.
      const combined = {};
      for (const [cid, txt] of Object.entries(b)) {
        if (typeof txt === 'string' && txt.trim()) combined[cid] = txt;
      }
      for (const [cid, txt] of Object.entries(a)) {
        if (typeof txt === 'string' && txt.trim()) combined[cid] = txt;
      }
      merged[k] = combined;
    } else if (hasA) {
      merged[k] = { ...a };
    } else if (hasB) {
      merged[k] = { ...b };
    }
  }
  return merged;
}

function mergeTwoSongs(local, incoming) {
  const localTs = toEpochMs(local.updatedAt || local.createdAt);
  const remoteTs = toEpochMs(incoming.updatedAt || incoming.createdAt);
  const remoteWins = remoteTs > localTs;
  const winner = remoteWins ? incoming : local;
  const loser = remoteWins ? local : incoming;

  // Never downgrade already-treated karaoke cues (e.g. ai-word or yt-cc) back to bpm/none
  // merely because favorite/playCount/offset was bumped on the other device!
  const wRank = TIMING_QUALITY_RANK[winner.timingSource] ?? 0;
  const lRank = TIMING_QUALITY_RANK[loser.timingSource] ?? 0;
  const loserHasNewerEngine =
    compareEngineVersions(loser.lyricsEngineVersion || '', winner.lyricsEngineVersion || '') > 0 &&
    Array.isArray(loser.cues) &&
    loser.cues.length > 0 &&
    lRank >= wRank &&
    toEpochMs(loser.lyricsUpdatedAt) >= toEpochMs(winner.lyricsUpdatedAt);
  const keepLoserCues =
    loserHasNewerEngine ||
    (lRank > wRank &&
      Array.isArray(loser.cues) &&
      loser.cues.length > 0 &&
      (wRank <= 1 || (Array.isArray(winner.cues) ? winner.cues.length : 0) === 0));

  const hasLocalAudioOnDisk = Boolean(
    local.audioFile && (() => {
      const p = getMediaFilePath(local.id, local.audioFile);
      return p && fs.existsSync(p);
    })()
  );
  const hasLocalCoverOnDisk = Boolean(
    local.coverFile && (() => {
      const p = getMediaFilePath(local.id, local.coverFile);
      return p && fs.existsSync(p);
    })()
  );
  const hasLocalStemsOnDisk = Boolean(
    local.stems?.instrumentalFile && local.stems?.vocalsFile && (() => {
      const pi = getMediaFilePath(local.id, local.stems.instrumentalFile);
      const pv = getMediaFilePath(local.id, local.stems.vocalsFile);
      return pi && pv && fs.existsSync(pi) && fs.existsSync(pv);
    })()
  );

  const mergedCues = keepLoserCues ? loser.cues : winner.cues || loser.cues || [];
  const mergedTracks = mergeTrackMaps(
    keepLoserCues ? loser.tracks : winner.tracks,
    keepLoserCues ? winner.tracks : loser.tracks
  );

  // Preserve synced AI musical notes cleanly across merges (never drop generated noteCues!)
  const winnerNotes = Array.isArray(winner.noteCues) ? winner.noteCues : [];
  const loserNotes = Array.isArray(loser.noteCues) ? loser.noteCues : [];
  const winnerNotesTs = toEpochMs(winner.notesUpdatedAt);
  const loserNotesTs = toEpochMs(loser.notesUpdatedAt);
  const keepLoserNotes =
    loserNotes.length > 0 &&
    (winnerNotes.length === 0 || loserNotesTs > winnerNotesTs);
  const mergedNoteCues = keepLoserNotes ? loserNotes : winnerNotes.length > 0 ? winnerNotes : loserNotes;

  return {
    ...loser,
    ...winner,
    id: local.id, // preserve canonical local ID on externalId dedupe
    createdAt: Math.min(toEpochMs(local.createdAt) || Date.now(), toEpochMs(incoming.createdAt) || Date.now()),
    updatedAt: Math.max(localTs, remoteTs),
    playCount: Math.max(Number(local.playCount) || 0, Number(incoming.playCount) || 0),
    lastPlayedAt: Math.max(toEpochMs(local.lastPlayedAt), toEpochMs(incoming.lastPlayedAt)) || null,
    cues: mergedCues,
    noteCues: mergedNoteCues,
    musicalKey: (keepLoserNotes ? loser.musicalKey : winner.musicalKey) || loser.musicalKey || winner.musicalKey || '',
    isInstrumental:
      mergedCues.length === 0 && (Boolean(winner.isInstrumental) || Boolean(loser.isInstrumental)),
    notesModel: (keepLoserNotes ? loser.notesModel : winner.notesModel) || loser.notesModel || winner.notesModel || '',
    notesUpdatedAt: Math.max(winnerNotesTs, loserNotesTs) || null,
    rawLyrics: keepLoserCues ? loser.rawLyrics || winner.rawLyrics || '' : winner.rawLyrics || loser.rawLyrics || '',
    timingSource: keepLoserCues ? loser.timingSource : winner.timingSource || loser.timingSource || 'none',
    lyricsEngineVersion: keepLoserCues
      ? loser.lyricsEngineVersion || ''
      : winner.lyricsEngineVersion || loser.lyricsEngineVersion || '',
    lyricsOrigin: keepLoserCues
      ? loser.lyricsOrigin || ''
      : winner.lyricsOrigin || loser.lyricsOrigin || '',
    lyricsUpdatedAt: keepLoserCues
      ? loser.lyricsUpdatedAt || null
      : winner.lyricsUpdatedAt || loser.lyricsUpdatedAt || null,
    syncConfidence: keepLoserCues ? loser.syncConfidence : winner.syncConfidence ?? loser.syncConfidence ?? null,
    syncModel: keepLoserCues ? loser.syncModel || '' : winner.syncModel || loser.syncModel || '',
    tracks: mergedTracks,
    insights: winner.insights?.summary ? winner.insights : loser.insights || undefined,
    remoteAudioUrl: winner.remoteAudioUrl || loser.remoteAudioUrl || '',
    remoteCoverUrl: winner.remoteCoverUrl || loser.remoteCoverUrl || '',
    // Keep strictly local disk file bindings intact
    audioFile: hasLocalAudioOnDisk ? local.audioFile : '',
    audioMime: hasLocalAudioOnDisk ? local.audioMime : incoming.audioMime || local.audioMime || '',
    audioUrl: hasLocalAudioOnDisk ? local.audioUrl : '',
    coverFile: hasLocalCoverOnDisk ? local.coverFile : '',
    coverUrl: hasLocalCoverOnDisk
      ? local.coverUrl
      : winner.remoteCoverUrl ||
        loser.remoteCoverUrl ||
        (winner.youtubeId ? `https://i.ytimg.com/vi/${winner.youtubeId}/hqdefault.jpg` : ''),
    avatarFile: local.avatarFile || '',
    avatarUrl: local.avatarUrl || '',
    stems: hasLocalStemsOnDisk ? local.stems : undefined,
  };
}

export function mergeSyncState(remoteState = {}) {
  const db = readDb();
  const remoteSongs = Array.isArray(remoteState.songs) ? remoteState.songs : [];
  const remotePlaylists = Array.isArray(remoteState.playlists) ? remoteState.playlists : [];
  const remoteDeletedSongs = remoteState.deletedSongs && typeof remoteState.deletedSongs === 'object'
    ? remoteState.deletedSongs
    : {};
  const remoteDeletedPlaylists = remoteState.deletedPlaylists && typeof remoteState.deletedPlaylists === 'object'
    ? remoteState.deletedPlaylists
    : {};

  // Merge deletion tombstones (max timestamp wins)
  const deletedSongs = pruneTombstones(db.deletedSongs);
  for (const [id, rawTs] of Object.entries(remoteDeletedSongs)) {
    const ts = toEpochMs(rawTs);
    if (ts > (deletedSongs[id] || 0)) deletedSongs[id] = ts;
  }
  const deletedPlaylists = pruneTombstones(db.deletedPlaylists);
  for (const [id, rawTs] of Object.entries(remoteDeletedPlaylists)) {
    const ts = toEpochMs(rawTs);
    if (ts > (deletedPlaylists[id] || 0)) deletedPlaylists[id] = ts;
  }

  let added = 0;
  let updated = 0;
  let deleted = 0;
  let changed = false;

  const songMap = new Map();
  const extKeyToId = new Map();
  const extKeyOf = (s) =>
    s && (s.source === 'youtube' || s.source === 'suno') && (s.externalId || s.youtubeId)
      ? `${s.source}:${String(s.externalId || s.youtubeId).toLowerCase()}`
      : '';

  // Seed with local songs, applying any newer remote tombstone deletion
  for (const s of db.songs) {
    const delTs = deletedSongs[s.id] || 0;
    const sTs = toEpochMs(s.updatedAt || s.createdAt);
    if (delTs > sTs) {
      deleted++;
      changed = true;
      const safeId = sanitizeId(s.id);
      if (safeId) {
        try {
          fs.rmSync(path.join(MEDIA_DIR, safeId), { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
      continue;
    }
    songMap.set(s.id, s);
    const ek = extKeyOf(s);
    if (ek) extKeyToId.set(ek, s.id);
  }

  // Merge incoming remote songs
  const idRemap = new Map();
  for (const inc of remoteSongs) {
    if (!inc || typeof inc !== 'object' || !inc.id || !inc.title) continue;
    const incTs = toEpochMs(inc.updatedAt || inc.createdAt);
    const delTs = deletedSongs[inc.id] || 0;
    if (delTs > incTs) continue; // deleted locally (or remotely) more recently

    const ek = extKeyOf(inc);
    const existingId = songMap.has(inc.id) ? inc.id : ek && extKeyToId.has(ek) ? extKeyToId.get(ek) : null;

    if (existingId) {
      if (existingId !== inc.id) idRemap.set(inc.id, existingId);
      const prev = songMap.get(existingId);
      const merged = mergeTwoSongs(prev, inc);
      if (JSON.stringify(prev) !== JSON.stringify(merged)) {
        songMap.set(existingId, merged);
        updated++;
        changed = true;
      }
    } else {
      const cleanNew = {
        ...inc,
        id: sanitizeId(inc.id) || createSongId(inc.source || 'song'),
        audioFile: '',
        audioUrl: '',
        coverFile: '',
        coverUrl:
          inc.remoteCoverUrl ||
          (inc.youtubeId ? `https://i.ytimg.com/vi/${inc.youtubeId}/hqdefault.jpg` : ''),
        avatarFile: '',
        avatarUrl: '',
        createdAt: toEpochMs(inc.createdAt) || Date.now(),
        updatedAt: incTs || Date.now(),
      };
      songMap.set(cleanNew.id, cleanNew);
      if (ek) extKeyToId.set(ek, cleanNew.id);
      added++;
      changed = true;
    }
  }

  // Merge playlists with LWW + tombstones + ID remap
  const validSongIds = new Set(songMap.keys());
  const plMap = new Map();
  for (const pl of db.playlists || []) {
    const delTs = deletedPlaylists[pl.id] || 0;
    const plTs = toEpochMs(pl.updatedAt || pl.createdAt);
    if (delTs > plTs) {
      changed = true;
      continue;
    }
    plMap.set(pl.id, pl);
  }
  for (const incPl of remotePlaylists) {
    if (!incPl || !incPl.id || !incPl.name) continue;
    const incTs = toEpochMs(incPl.updatedAt || incPl.createdAt);
    if ((deletedPlaylists[incPl.id] || 0) > incTs) continue;
    const mappedIds = Array.from(
      new Set((incPl.songIds || []).map((sid) => idRemap.get(sid) || sid).filter((sid) => validSongIds.has(sid)))
    );
    const prev = plMap.get(incPl.id);
    if (!prev || incTs > toEpochMs(prev.updatedAt || prev.createdAt)) {
      plMap.set(incPl.id, { ...incPl, songIds: mappedIds, updatedAt: incTs || Date.now() });
      changed = true;
    }
  }

  const nextSongs = Array.from(songMap.values()).sort(
    (a, b) => toEpochMs(b.updatedAt) - toEpochMs(a.updatedAt)
  );
  const nextPlaylists = Array.from(plMap.values()).map((pl) => ({
    ...pl,
    songIds: (pl.songIds || []).filter((sid) => validSongIds.has(sid)),
  }));

  if (
    changed ||
    Object.keys(deletedSongs).length !== Object.keys(db.deletedSongs || {}).length ||
    Object.keys(deletedPlaylists).length !== Object.keys(db.deletedPlaylists || {}).length
  ) {
    writeDb({
      songs: nextSongs,
      playlists: nextPlaylists,
      deletedSongs,
      deletedPlaylists,
    });
  }

  return {
    changed,
    added,
    updated,
    deleted,
    totalSongs: nextSongs.length,
    totalPlaylists: nextPlaylists.length,
    songs: nextSongs,
    playlists: nextPlaylists,
    deletedSongs,
    deletedPlaylists,
  };
}

// ---------------------------------------------------------------------------
// Library Health, Duplicate Detection & Listening Insights Analytics
// ---------------------------------------------------------------------------

function normalizeMatchKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/\([^)]*(?:official|lyric|video|audio|hd|4k|remaster|feat|ft\.)[^)]*\)/gi, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function analyzeLibraryHealth() {
  const db = readDb();
  const songs = db.songs || [];
  const playlists = db.playlists || [];

  let totalPlays = 0;
  let totalDurationSec = 0;
  let estimatedListeningSec = 0;
  let syncedCount = 0;
  let translatedCount = 0;
  let stemsCount = 0;
  let favoriteCount = 0;
  let withAudioCount = 0;

  const missingLyricsIds = [];
  const missingAudioIds = [];
  const artistMap = new Map();
  const moodMap = new Map();
  const sourceMap = { suno: 0, youtube: 0, local: 0, paste: 0 };
  const extKeyGroups = new Map();
  const nameKeyGroups = new Map();

  for (const s of songs) {
    const plays = Math.max(0, Number(s.playCount) || 0);
    const dur = Math.max(0, Number(s.durationSec) || 0);
    totalPlays += plays;
    totalDurationSec += dur;
    estimatedListeningSec += plays * (dur > 0 ? dur : 180);

    if (s.favorite) favoriteCount++;
    if (s.audioUrl || s.audioFile) withAudioCount++;
    else missingAudioIds.push(s.id);

    const hasCues = Array.isArray(s.cues) && s.cues.length > 0;
    const isSynced = hasCues && s.timingSource && s.timingSource !== 'none' && s.timingSource !== 'bpm';
    if (isSynced) syncedCount++;
    if (!hasCues || s.timingSource === 'bpm' || s.timingSource === 'none') {
      missingLyricsIds.push(s.id);
    }

    const trackKeys = Object.keys(s.tracks || {}).filter(
      (k) => s.tracks[k] && Object.keys(s.tracks[k]).length > 0
    );
    if (trackKeys.length > 0) translatedCount++;
    if (s.stems?.instrumentalUrl && s.stems?.vocalsUrl) stemsCount++;

    const src = s.source in sourceMap ? s.source : 'local';
    sourceMap[src]++;

    const artist = String(s.artist || '').trim() || 'Unknown Artist';
    const curArt = artistMap.get(artist) || { artist, songs: 0, plays: 0 };
    curArt.songs++;
    curArt.plays += plays;
    artistMap.set(artist, curArt);

    const moodLabel = s.mood?.label || 'Dreamy Synth';
    const moodAccent = s.mood?.palette?.accent || '#ff8cc6';
    const curMood = moodMap.get(moodLabel) || { label: moodLabel, accent: moodAccent, count: 0, plays: 0 };
    curMood.count++;
    curMood.plays += plays;
    moodMap.set(moodLabel, curMood);

    if (s.externalId) {
      const ek = `${s.source}:${s.externalId}`;
      if (!extKeyGroups.has(ek)) extKeyGroups.set(ek, []);
      extKeyGroups.get(ek).push(summarizeSong(s));
    }
    const nk = `${normalizeMatchKey(s.title)}|${normalizeMatchKey(s.artist)}`;
    if (nk.length > 3) {
      if (!nameKeyGroups.has(nk)) nameKeyGroups.set(nk, []);
      nameKeyGroups.get(nk).push(summarizeSong(s));
    }
  }

  const seenDupPairs = new Set();
  const duplicates = [];
  for (const [reason, map] of [
    ['Same source ID', extKeyGroups],
    ['Same title & artist', nameKeyGroups],
  ]) {
    for (const group of map.values()) {
      if (group.length < 2) continue;
      const sig = group.map((x) => x.id).sort().join(',');
      if (seenDupPairs.has(sig)) continue;
      seenDupPairs.add(sig);
      duplicates.push({ reason, songs: group });
    }
  }

  const topSongs = [...songs]
    .filter((s) => (s.playCount || 0) > 0)
    .sort((a, b) => (b.playCount || 0) - (a.playCount || 0) || (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0))
    .slice(0, 10)
    .map(summarizeSong);

  const topArtists = [...artistMap.values()]
    .sort((a, b) => b.plays - a.plays || b.songs - a.songs)
    .slice(0, 8);

  const moodBreakdown = [...moodMap.values()].sort((a, b) => b.count - a.count || b.plays - a.plays);
  const engineBreakdown = computeEngineBreakdown(songs, CURRENT_LYRICS_ENGINE_VERSION);

  return {
    totalSongs: songs.length,
    totalPlaylists: playlists.length,
    totalPlays,
    totalDurationSec: Math.round(totalDurationSec),
    estimatedListeningSec: Math.round(estimatedListeningSec),
    syncedCount,
    withAudioCount,
    translatedCount,
    stemsCount,
    favoriteCount,
    missingLyricsIds,
    missingAudioIds,
    sources: sourceMap,
    topSongs,
    topArtists,
    moodBreakdown,
    duplicates,
    currentLyricsEngineVersion: CURRENT_LYRICS_ENGINE_VERSION,
    engineBreakdown,
  };
}

// ---------------------------------------------------------------------------
// Classic LRC / SRT exports
// ---------------------------------------------------------------------------

function resolveCueText(song, cue, trackKey) {
  if (!trackKey || trackKey === 'original') return cue.text;
  const map = song.tracks?.[trackKey];
  if (map && typeof map[cue.id] === 'string' && map[cue.id].trim()) {
    return map[cue.id].trim();
  }
  return cue.text;
}

export function exportSongLrc(song, trackKey = 'original') {
  const offset = song.syncOffsetMs || 0;
  const lines = [
    `[ti:${song.title || 'Untitled'}]`,
    song.artist ? `[ar:${song.artist}]` : null,
    song.styleTags ? `[re:LyricStage | ${song.styleTags.slice(0, 80)}]` : '[re:LyricStage]',
    '',
  ].filter((x) => x !== null);

  for (const cue of song.cues || []) {
    const text = resolveCueText(song, cue, trackKey).replace(/\n+/g, ' / ');
    lines.push(`[${formatLrcTime(cue.startMs + offset)}]${text}`);
  }
  return lines.join('\n') + '\n';
}

export function exportSongSrt(song, trackKey = 'original', secondaryKey = 'none') {
  const offset = song.syncOffsetMs || 0;
  const blocks = [];
  (song.cues || []).forEach((cue, i) => {
    const start = formatSrtTime(cue.startMs + offset);
    const end = formatSrtTime(Math.max(cue.endMs, cue.startMs + 500) + offset);
    const primary = resolveCueText(song, cue, trackKey);
    const secondary =
      secondaryKey && secondaryKey !== 'none' && secondaryKey !== trackKey
        ? resolveCueText(song, cue, secondaryKey)
        : '';
    const body = secondary && secondary !== primary ? `${primary}\n${secondary}` : primary;
    blocks.push(`${i + 1}\n${start} --> ${end}\n${body}`);
  });
  return blocks.join('\n\n') + '\n';
}
