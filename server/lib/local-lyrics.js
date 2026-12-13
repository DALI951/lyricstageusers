/**
 * Local audio lyrics resolver for LyricStage:
 *   1. Embedded audio metadata parser (zero external deps):
 *      - ID3v2.3 / ID3v2.4 frames: USLT (unsynchronized lyrics / embedded LRC),
 *        SYLT (synchronized millisecond lyrics), TIT2 (title), TPE1 (artist), TALB (album).
 *      - FLAC Vorbis comments: LYRICS / UNSYNCEDLYRICS / TITLE / ARTIST / ALBUM.
 *   2. Free LRCLIB API client (https://lrclib.net/api):
 *      - Exact match via /api/get (track_name, artist_name, duration)
 *      - Fuzzy fallback via /api/search?q=... scored by synced availability, title/artist & duration.
 */

import fs from 'node:fs';
import { parseLrcContent } from './subtitle-io.js';
import { parseLyricBlock } from './lyric-block-parser.js';

const LRCLIB_BASE = 'https://lrclib.net/api';
const LRCLIB_USER_AGENT = 'LyricStage/1.0 (https://github.com/DALI951/lyricstageusers)';

const GENERIC_ARTISTS = new Set([
  '',
  'unknown',
  'unknown artist',
  'local track',
  'custom track',
  'various artists',
  'youtube',
  'suno',
  'suno ai',
]);

function readSynchsafe32(buf, offset) {
  return (
    ((buf[offset] & 0x7f) << 21) |
    ((buf[offset + 1] & 0x7f) << 14) |
    ((buf[offset + 2] & 0x7f) << 7) |
    (buf[offset + 3] & 0x7f)
  );
}

function decodeUtf16(bytes, forceBigEndian = false) {
  if (!bytes || bytes.length === 0) return '';
  let start = 0;
  let bigEndian = forceBigEndian;
  if (!forceBigEndian && bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      bigEndian = false;
      start = 2;
    } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      bigEndian = true;
      start = 2;
    }
  }
  const len = bytes.length - start;
  const pairCount = Math.floor(len / 2);
  if (pairCount <= 0) return '';
  if (!bigEndian) {
    return Buffer.from(bytes.subarray(start, start + pairCount * 2)).toString('utf16le');
  }
  const swapped = Buffer.allocUnsafe(pairCount * 2);
  for (let i = 0; i < pairCount; i++) {
    swapped[i * 2] = bytes[start + i * 2 + 1];
    swapped[i * 2 + 1] = bytes[start + i * 2];
  }
  return swapped.toString('utf16le');
}

function decodeId3Text(encoding, bytes) {
  if (!bytes || bytes.length === 0) return '';
  if (encoding === 0) {
    return Buffer.from(bytes).toString('latin1').replace(/\0+$/g, '');
  }
  if (encoding === 1) {
    return decodeUtf16(bytes, false).replace(/\0+$/g, '');
  }
  if (encoding === 2) {
    return decodeUtf16(bytes, true).replace(/\0+$/g, '');
  }
  return Buffer.from(bytes).toString('utf8').replace(/\0+$/g, '');
}

function findNullTerminator(buf, start, encoding) {
  if (encoding === 1 || encoding === 2) {
    for (let i = start; i + 1 < buf.length; i += 2) {
      if (buf[i] === 0 && buf[i + 1] === 0) return i;
    }
    return -1;
  }
  for (let i = start; i < buf.length; i++) {
    if (buf[i] === 0) return i;
  }
  return -1;
}

function nullTermWidth(encoding) {
  return encoding === 1 || encoding === 2 ? 2 : 1;
}

function parseId3v2(buf) {
  if (!buf || buf.length < 10) return null;
  if (buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) return null; // "ID3"

  const versionMajor = buf[3];
  if (versionMajor !== 3 && versionMajor !== 4) return null;

  const flags = buf[5];
  const tagSize = readSynchsafe32(buf, 6);
  const tagEnd = Math.min(buf.length, 10 + tagSize);
  let pos = 10;

  // Skip optional extended header
  if ((flags & 0x40) !== 0 && pos + 4 <= tagEnd) {
    const extSize =
      versionMajor === 4 ? readSynchsafe32(buf, pos) : buf.readUInt32BE(pos);
    pos += versionMajor === 4 ? extSize : 4 + extSize;
  }

  const meta = { title: '', artist: '', album: '' };
  let unsyncedLyrics = '';
  const syltEntries = [];

  while (pos + 10 <= tagEnd) {
    // Padding starts with 0x00
    if (buf[pos] === 0) break;
    const frameId = buf.subarray(pos, pos + 4).toString('latin1');
    if (!/^[A-Z0-9]{4}$/.test(frameId)) break;

    const frameSize =
      versionMajor === 4 ? readSynchsafe32(buf, pos + 4) : buf.readUInt32BE(pos + 4);
    if (frameSize <= 0 || pos + 10 + frameSize > tagEnd) break;

    const dataStart = pos + 10;
    const frameData = buf.subarray(dataStart, dataStart + frameSize);
    pos = dataStart + frameSize;

    if (frameId === 'TIT2' || frameId === 'TPE1' || frameId === 'TALB') {
      const enc = frameData[0];
      const val = decodeId3Text(enc, frameData.subarray(1)).trim();
      if (frameId === 'TIT2' && val && !meta.title) meta.title = val;
      if (frameId === 'TPE1' && val && !meta.artist) meta.artist = val;
      if (frameId === 'TALB' && val && !meta.album) meta.album = val;
    } else if (frameId === 'USLT' && frameData.length > 5) {
      const enc = frameData[0];
      // bytes 1..3 = 3-char language, then null-terminated content descriptor
      const descEnd = findNullTerminator(frameData, 4, enc);
      const textStart = descEnd >= 0 ? descEnd + nullTermWidth(enc) : 4;
      const lyrics = decodeId3Text(enc, frameData.subarray(textStart)).trim();
      if (lyrics && lyrics.length > unsyncedLyrics.length) {
        unsyncedLyrics = lyrics;
      }
    } else if (frameId === 'SYLT' && frameData.length > 7) {
      const enc = frameData[0];
      const tsFormat = frameData[4]; // 2 = milliseconds
      if (tsFormat !== 2) continue;
      const descEnd = findNullTerminator(frameData, 6, enc);
      if (descEnd < 0) continue;
      let p = descEnd + nullTermWidth(enc);
      const termW = nullTermWidth(enc);
      while (p < frameData.length) {
        const textEnd = findNullTerminator(frameData, p, enc);
        if (textEnd < 0 || textEnd + termW + 4 > frameData.length) break;
        const text = decodeId3Text(enc, frameData.subarray(p, textEnd))
          .replace(/\r\n?/g, ' ')
          .trim();
        const tsMs = frameData.readUInt32BE(textEnd + termW);
        p = textEnd + termW + 4;
        if (text) {
          syltEntries.push({ startMs: tsMs, text });
        }
      }
    }
  }

  return { meta, unsyncedLyrics, syltEntries };
}

function parseFlacVorbisComments(buf) {
  if (!buf || buf.length < 8) return null;
  if (buf.subarray(0, 4).toString('latin1') !== 'fLaC') return null;

  let pos = 4;
  const meta = { title: '', artist: '', album: '' };
  let lyrics = '';

  while (pos + 4 <= buf.length) {
    const header = buf[pos];
    const isLast = (header & 0x80) !== 0;
    const blockType = header & 0x7f;
    const blockLen = (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3];
    pos += 4;
    if (pos + blockLen > buf.length) break;

    if (blockType === 4 && blockLen >= 8) {
      // VORBIS_COMMENT
      let p = pos;
      const vendorLen = buf.readUInt32LE(p);
      p += 4 + vendorLen;
      if (p + 4 <= pos + blockLen) {
        const count = buf.readUInt32LE(p);
        p += 4;
        for (let i = 0; i < count && p + 4 <= pos + blockLen; i++) {
          const cLen = buf.readUInt32LE(p);
          p += 4;
          if (p + cLen > pos + blockLen) break;
          const entry = buf.subarray(p, p + cLen).toString('utf8');
          p += cLen;
          const eq = entry.indexOf('=');
          if (eq <= 0) continue;
          const key = entry.slice(0, eq).toUpperCase();
          const val = entry.slice(eq + 1).trim();
          if (key === 'TITLE' && val && !meta.title) meta.title = val;
          else if (key === 'ARTIST' && val && !meta.artist) meta.artist = val;
          else if (key === 'ALBUM' && val && !meta.album) meta.album = val;
          else if ((key === 'LYRICS' || key === 'UNSYNCEDLYRICS') && val.length > lyrics.length) {
            lyrics = val;
          }
        }
      }
    }

    pos += blockLen;
    if (isLast) break;
  }

  return { meta, unsyncedLyrics: lyrics, syltEntries: [] };
}

function buildCuesFromSylt(entries) {
  const sorted = [...entries].sort((a, b) => a.startMs - b.startMs);
  return sorted.map((entry, idx) => {
    const nextStart = idx < sorted.length - 1 ? sorted[idx + 1].startMs : entry.startMs + 4200;
    const endMs = Math.max(entry.startMs + 400, Math.min(entry.startMs + 12000, nextStart - 60));
    return {
      id: idx,
      text: entry.text,
      section: '',
      sectionShort: '',
      sectionNote: '',
      intensity: 'normal',
      startMs: entry.startMs,
      endMs,
      vocalStartMs: entry.startMs,
      vocalEndMs: endMs,
      beats: null,
      words: null,
    };
  });
}

function looksLikeLrc(text) {
  return /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/.test(String(text || ''));
}

/**
 * Extracts embedded metadata and lyrics from an MP3 (ID3v2) or FLAC file/buffer.
 */
export function extractEmbeddedAudioLyrics(filePathOrBuffer) {
  let buf = null;
  if (Buffer.isBuffer(filePathOrBuffer)) {
    buf = filePathOrBuffer;
  } else if (typeof filePathOrBuffer === 'string' && filePathOrBuffer && fs.existsSync(filePathOrBuffer)) {
    try {
      const fd = fs.openSync(filePathOrBuffer, 'r');
      try {
        const stat = fs.fstatSync(fd);
        const toRead = Math.min(stat.size, 4 * 1024 * 1024);
        buf = Buffer.allocUnsafe(toRead);
        fs.readSync(fd, buf, 0, toRead, 0);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
  }
  if (!buf || buf.length < 10) return null;

  const parsed = parseId3v2(buf) || parseFlacVorbisComments(buf);
  if (!parsed) return null;

  const { meta, unsyncedLyrics, syltEntries } = parsed;

  // 1. Prefer synchronized SYLT cues
  if (syltEntries.length > 0) {
    const cues = buildCuesFromSylt(syltEntries);
    const rawLyrics = cues.map((c) => c.text).join('\n');
    return {
      found: true,
      synced: true,
      source: 'id3-sylt',
      timingSource: 'id3-synced',
      title: meta.title,
      artist: meta.artist,
      album: meta.album,
      rawLyrics,
      cues,
      durationSec: cues.length > 0 ? Math.ceil(cues[cues.length - 1].endMs / 1000 + 2) : 0,
    };
  }

  // 2. Embedded LRC inside USLT / Vorbis LYRICS
  if (unsyncedLyrics && looksLikeLrc(unsyncedLyrics)) {
    const lrc = parseLrcContent(unsyncedLyrics);
    if (lrc.cues.length > 0) {
      return {
        found: true,
        synced: true,
        source: 'id3-lrc',
        timingSource: 'id3-synced',
        title: meta.title || lrc.meta.title || '',
        artist: meta.artist || lrc.meta.artist || '',
        album: meta.album || lrc.meta.album || '',
        rawLyrics: lrc.rawLyrics,
        cues: lrc.cues,
        durationSec: lrc.durationSec,
      };
    }
  }

  // 3. Plain unsynchronized lyrics
  if (unsyncedLyrics) {
    return {
      found: true,
      synced: false,
      source: 'id3-uslt',
      timingSource: 'bpm',
      title: meta.title,
      artist: meta.artist,
      album: meta.album,
      rawLyrics: unsyncedLyrics,
      cues: [],
      durationSec: 0,
    };
  }

  // 4. Metadata only (still useful to improve LRCLIB query!)
  if (meta.title || meta.artist || meta.album) {
    return {
      found: false,
      synced: false,
      source: 'id3-meta',
      timingSource: 'none',
      title: meta.title,
      artist: meta.artist,
      album: meta.album,
      rawLyrics: '',
      cues: [],
      durationSec: 0,
    };
  }

  return null;
}

function normalizeCompare(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strips common filename/YouTube decorations and splits "Artist - Title" when
 * artist is empty or generic.
 */
export function cleanTrackMetadataForLookup(rawTitle = '', rawArtist = '') {
  let title = String(rawTitle || '').trim();
  let artist = String(rawArtist || '').trim();

  // Strip extension if someone passed a filename
  title = title.replace(/\.(mp3|m4a|wav|flac|ogg|opus|webm|aac)$/i, '').trim();
  // Strip leading track numbers like "01. ", "03 - "
  title = title.replace(/^\d{1,3}\s*[.\-_]\s+/, '').trim();
  // Strip YouTube/Suno ID brackets like " [dQw4w9WgXcQ]"
  title = title.replace(/\s*\[[A-Za-z0-9_-]{8,16}\]\s*$/g, '').trim();
  // Strip common parenthetical / bracket video noise
  title = title
    .replace(
      /\s*[\(\[](?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|lyrics?|audio|hd|4k|hq|mv|remastered(?:\s*\d{4})?|320\s*kbps|explicit|clean)[\)\]]/gi,
      ''
    )
    .replace(/\s+/g, ' ')
    .trim();

  if (GENERIC_ARTISTS.has(artist.toLowerCase())) {
    artist = '';
  }

  // Split "Artist - Title" if artist is missing
  if (!artist) {
    const dashMatch = title.match(/^(.{2,60}?)\s+[-\u2013\u2014]\s+(.{2,})$/);
    if (dashMatch) {
      artist = dashMatch[1].trim();
      title = dashMatch[2].trim();
    }
  }

  // Strip trailing "ft. / feat." from title for cleaner matching
  const titleNoFeat = title
    .replace(/\s*[\(\[]?(?:feat\.?|ft\.?)\s+[^\)\]]+[\)\]]?/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    title: titleNoFeat || title,
    artist,
  };
}

function scoreLrclibCandidate(item, targetTitle, targetArtist, durationSec) {
  if (!item || item.instrumental) return -1000;
  const hasSynced = Boolean(item.syncedLyrics && String(item.syncedLyrics).trim());
  const hasPlain = Boolean(item.plainLyrics && String(item.plainLyrics).trim());
  if (!hasSynced && !hasPlain) return -1000;

  let score = hasSynced ? 100 : 25;

  const normTargetTitle = normalizeCompare(targetTitle);
  const normItemTitle = normalizeCompare(item.trackName || item.name || '');
  if (normTargetTitle && normItemTitle) {
    if (normItemTitle === normTargetTitle) score += 60;
    else if (normItemTitle.includes(normTargetTitle) || normTargetTitle.includes(normItemTitle)) {
      score += 30;
    } else {
      score -= 30;
    }
  }

  const normTargetArtist = normalizeCompare(targetArtist);
  const normItemArtist = normalizeCompare(item.artistName || '');
  if (normTargetArtist && normItemArtist) {
    if (normItemArtist === normTargetArtist) score += 45;
    else if (normItemArtist.includes(normTargetArtist) || normTargetArtist.includes(normItemArtist)) {
      score += 22;
    } else {
      score -= 15;
    }
  }

  if (durationSec > 10 && Number(item.duration) > 10) {
    const diff = Math.abs(Number(item.duration) - durationSec);
    if (diff <= 3) score += 30;
    else if (diff <= 8) score += 15;
    else if (diff <= 20) score += 0;
    else score -= 25;
  }

  return score;
}

function formatLrclibMatch(item, fallbackDurationSec = 0) {
  const syncedRaw = String(item?.syncedLyrics || '').trim();
  const plainRaw = String(item?.plainLyrics || '').trim();
  const dur = Number(item?.duration) > 0 ? Number(item.duration) : fallbackDurationSec;

  if (syncedRaw) {
    const lrc = parseLrcContent(syncedRaw);
    if (lrc.cues.length > 0) {
      return {
        found: true,
        synced: true,
        source: 'lrclib',
        timingSource: 'lrclib',
        syncConfidence: 0.92,
        trackName: String(item.trackName || '').trim(),
        artistName: String(item.artistName || '').trim(),
        albumName: String(item.albumName || '').trim(),
        durationSec: dur || lrc.durationSec,
        rawLyrics: lrc.rawLyrics,
        cues: lrc.cues,
      };
    }
  }

  if (plainRaw) {
    const parsed = parseLyricBlock(plainRaw, {
      title: String(item.trackName || '').trim() || undefined,
      artist: String(item.artistName || '').trim() || '',
      durationSec: dur || 180,
    });
    if (parsed.cues.length > 0 || parsed.rawLyrics) {
      return {
        found: true,
        synced: false,
        source: 'lrclib-plain',
        timingSource: parsed.cues.length > 0 ? 'bpm' : 'none',
        syncConfidence: null,
        trackName: String(item.trackName || '').trim(),
        artistName: String(item.artistName || '').trim(),
        albumName: String(item.albumName || '').trim(),
        durationSec: dur || parsed.durationSec,
        rawLyrics: parsed.rawLyrics || plainRaw,
        cues: parsed.cues,
      };
    }
  }

  return null;
}

/**
 * Queries the free LRCLIB API for synced (or plain) lyrics.
 */
export async function fetchLyricsFromLrclib(
  { title = '', artist = '', album = '', durationSec = 0 } = {},
  fetchImpl = fetch
) {
  const cleaned = cleanTrackMetadataForLookup(title, artist);
  if (!cleaned.title) return null;

  const headers = {
    'User-Agent': LRCLIB_USER_AGENT,
    Accept: 'application/json',
  };

  // 1. Exact /api/get when we have both track_name and artist_name
  if (cleaned.artist) {
    try {
      const qs = new URLSearchParams({
        track_name: cleaned.title,
        artist_name: cleaned.artist,
      });
      if (album) qs.set('album_name', String(album).trim());
      if (durationSec > 10) qs.set('duration', String(Math.round(durationSec)));

      const res = await fetchImpl(`${LRCLIB_BASE}/get?${qs.toString()}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(7000),
      });
      if (res.ok) {
        const data = await res.json();
        const formatted = formatLrclibMatch(data, durationSec);
        if (formatted && formatted.synced) return formatted;
        // If /get only had plain lyrics, keep it as fallback while checking /search for synced
        if (formatted) {
          const searchBetter = await searchLrclibBest(cleaned, durationSec, headers, fetchImpl);
          return searchBetter?.synced ? searchBetter : formatted;
        }
      }
    } catch {
      // fall through to /api/search
    }
  }

  // 2. Fuzzy /api/search fallback
  return searchLrclibBest(cleaned, durationSec, headers, fetchImpl);
}

async function searchLrclibBest(cleaned, durationSec, headers, fetchImpl) {
  try {
    const query = cleaned.artist ? `${cleaned.artist} ${cleaned.title}` : cleaned.title;
    const qs = new URLSearchParams({ q: query });
    const res = await fetchImpl(`${LRCLIB_BASE}/search?${qs.toString()}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return null;
    const list = await res.json();
    if (!Array.isArray(list) || list.length === 0) return null;

    let bestItem = null;
    let bestScore = -999;
    for (const item of list) {
      const sc = scoreLrclibCandidate(item, cleaned.title, cleaned.artist, durationSec);
      if (sc > bestScore) {
        bestScore = sc;
        bestItem = item;
      }
    }
    if (!bestItem || bestScore < 10) return null;
    return formatLrclibMatch(bestItem, durationSec);
  } catch {
    return null;
  }
}

/**
 * Full local-track lyric lookup pipeline:
 *   1. Read embedded ID3v2 / FLAC tags (instant, offline).
 *   2. If embedded synced lyrics exist, return immediately.
 *   3. Otherwise query LRCLIB using best available title/artist/album/duration.
 *   4. Prefer LRCLIB synced > embedded plain USLT > LRCLIB plain.
 */
export async function resolveLocalTrackLyrics(
  { filePath = '', title = '', artist = '', album = '', durationSec = 0, skipNetwork = false } = {},
  fetchImpl = fetch
) {
  const embedded = filePath ? extractEmbeddedAudioLyrics(filePath) : null;
  const bestTitle = String(title || '').trim() || embedded?.title || '';
  const bestArtist =
    !GENERIC_ARTISTS.has(String(artist || '').trim().toLowerCase())
      ? String(artist || '').trim()
      : embedded?.artist || '';
  const bestAlbum = String(album || '').trim() || embedded?.album || '';

  if (embedded?.found && embedded.synced) {
    return {
      ...embedded,
      title: bestTitle || embedded.title,
      artist: bestArtist || embedded.artist,
    };
  }

  let lrcResult = null;
  if (!skipNetwork && bestTitle) {
    lrcResult = await fetchLyricsFromLrclib(
      {
        title: bestTitle,
        artist: bestArtist,
        album: bestAlbum,
        durationSec,
      },
      fetchImpl
    );
  }

  if (lrcResult?.found && lrcResult.synced) {
    return {
      ...lrcResult,
      title: bestTitle || lrcResult.trackName,
      artist: bestArtist || lrcResult.artistName,
    };
  }

  if (embedded?.found && embedded.rawLyrics) {
    const parsed = parseLyricBlock(embedded.rawLyrics, {
      title: bestTitle || undefined,
      artist: bestArtist,
      durationSec: durationSec || 180,
    });
    return {
      found: true,
      synced: false,
      source: embedded.source,
      timingSource: parsed.cues.length > 0 ? 'bpm' : 'none',
      syncConfidence: null,
      title: bestTitle || embedded.title,
      artist: bestArtist || embedded.artist,
      rawLyrics: parsed.rawLyrics || embedded.rawLyrics,
      cues: parsed.cues,
      durationSec: durationSec || parsed.durationSec,
    };
  }

  if (lrcResult?.found) {
    return {
      ...lrcResult,
      title: bestTitle || lrcResult.trackName,
      artist: bestArtist || lrcResult.artistName,
    };
  }

  return embedded
    ? {
        found: false,
        synced: false,
        source: 'id3-meta',
        timingSource: 'none',
        title: bestTitle,
        artist: bestArtist,
        rawLyrics: '',
        cues: [],
        durationSec,
      }
    : null;
}
