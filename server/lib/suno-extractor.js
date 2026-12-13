import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_SUNO_PAGE_HOSTS = new Set([
  'suno.com',
  'www.suno.com',
  'suno.ai',
  'www.suno.ai',
  'app.suno.ai',
]);

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

const MEDIA_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: '*/*',
  Referer: 'https://suno.com/',
  Origin: 'https://suno.com',
};

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function isSunoUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    return (u.protocol === 'https:' || u.protocol === 'http:') && ALLOWED_SUNO_PAGE_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isAllowedMediaHost(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return (
      h === 'suno.ai' ||
      h.endsWith('.suno.ai') ||
      h === 'suno.com' ||
      h.endsWith('.suno.com') ||
      h.endsWith('.cloudfront.net') ||
      h.endsWith('.suno-cdn.com')
    );
  } catch {
    return false;
  }
}

export function extractSongUuidFromUrl(rawUrl) {
  const m = String(rawUrl || '').match(UUID_RE);
  return m ? m[0].toLowerCase() : null;
}

/**
 * Extracts and concatenates all Next.js App Router RSC flight payload strings
 * pushed via `self.__next_f.push([1, "..."])`.
 */
export function extractNextFlightStream(html) {
  if (typeof html !== 'string' || !html.includes('__next_f')) return '';
  const chunks = [];
  const marker = 'self.__next_f.push([1,"';
  let pos = 0;

  while (pos < html.length) {
    const start = html.indexOf(marker, pos);
    if (start === -1) break;
    let i = start + marker.length - 1; // points at opening "
    let j = i + 1;
    let escaped = false;
    while (j < html.length) {
      const ch = html[j];
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        break;
      }
      j++;
    }
    if (j >= html.length) break;
    const jsonStringLiteral = html.slice(i, j + 1);
    try {
      chunks.push(JSON.parse(jsonStringLiteral));
    } catch {
      // ignore malformed chunk
    }
    pos = j + 1;
  }
  return chunks.join('');
}

/**
 * Parses Next.js RSC Flight rows into a lookup map keyed by hex row ID:
 * - `<id>:T<hexByteLength>,<utf8bytes>` (long text chunks like full song lyrics!)
 * - `<id>:<jsonValue>\n` (structured data/dehydrated React Query state)
 */
export function parseRscFlightRows(flightStream) {
  const rows = new Map();
  if (!flightStream) return rows;

  const buf = Buffer.from(flightStream, 'utf8');
  let offset = 0;
  const len = buf.length;

  const isHexByte = (b) =>
    (b >= 48 && b <= 57) || (b >= 97 && b <= 102) || (b >= 65 && b <= 70);

  while (offset < len) {
    // Skip stray newlines/carriage returns
    while (offset < len && (buf[offset] === 10 || buf[offset] === 13)) offset++;
    if (offset >= len) break;

    const colonIdx = buf.indexOf(58, offset); // ':'
    if (colonIdx === -1 || colonIdx - offset > 12) {
      const nl = buf.indexOf(10, offset);
      if (nl === -1) break;
      offset = nl + 1;
      continue;
    }

    let validId = colonIdx > offset;
    for (let k = offset; k < colonIdx; k++) {
      if (!isHexByte(buf[k])) {
        validId = false;
        break;
      }
    }
    if (!validId) {
      const nl = buf.indexOf(10, offset);
      if (nl === -1) break;
      offset = nl + 1;
      continue;
    }

    const rowId = buf.subarray(offset, colonIdx).toString('utf8');
    const tagByte = buf[colonIdx + 1];

    // Binary-length text row: `<id>:T<hexByteLength>,<payload>`
    if (tagByte === 84) {
      // 'T'
      const commaIdx = buf.indexOf(44, colonIdx + 2); // ','
      if (commaIdx !== -1 && commaIdx - (colonIdx + 2) <= 12) {
        const hexLen = buf.subarray(colonIdx + 2, commaIdx).toString('utf8');
        if (/^[0-9a-fA-F]+$/.test(hexLen)) {
          const byteLen = parseInt(hexLen, 16);
          const payloadStart = commaIdx + 1;
          const payloadEnd = Math.min(len, payloadStart + byteLen);
          const textValue = buf.subarray(payloadStart, payloadEnd).toString('utf8');
          rows.set(rowId, textValue);
          offset = payloadEnd;
          continue;
        }
      }
    }

    // Standard line-delimited row
    const nl = buf.indexOf(10, colonIdx + 1);
    const lineEnd = nl === -1 ? len : nl;
    const rawVal = buf.subarray(colonIdx + 1, lineEnd).toString('utf8');

    if (rawVal.startsWith('{') || rawVal.startsWith('[') || rawVal.startsWith('"')) {
      try {
        rows.set(rowId, JSON.parse(rawVal));
      } catch {
        rows.set(rowId, rawVal);
      }
    } else {
      rows.set(rowId, rawVal);
    }
    offset = nl === -1 ? len : nl + 1;
  }

  return rows;
}

function resolveFlightRefs(value, rows, depth = 0, seen = new Set()) {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.startsWith('$') && value.length >= 2 && value.length <= 10) {
      const refId = value.slice(1);
      if (rows.has(refId) && !seen.has(refId)) {
        const nextSeen = new Set(seen);
        nextSeen.add(refId);
        return resolveFlightRefs(rows.get(refId), rows, depth + 1, nextSeen);
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveFlightRefs(item, rows, depth + 1, seen));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveFlightRefs(v, rows, depth + 1, seen);
    }
    return out;
  }
  return value;
}

function findSongClipObject(node, expectedId, depth = 0) {
  if (depth > 22 || !node || typeof node !== 'object') return null;

  if (!Array.isArray(node)) {
    const hasMeta = node.metadata && typeof node.metadata === 'object';
    const matchesEntity = node.entity_type === 'song_schema';
    const matchesId =
      expectedId && typeof node.id === 'string' && node.id.toLowerCase() === expectedId;
    const hasMedia = Array.isArray(node.media_urls) || typeof node.audio_url === 'string';

    if ((matchesId && (hasMeta || hasMedia)) || (matchesEntity && hasMeta && hasMedia)) {
      return node;
    }

    // Score fallback: object with id (UUID), title, metadata.tags or metadata.prompt
    if (
      !expectedId &&
      typeof node.id === 'string' &&
      UUID_RE.test(node.id) &&
      typeof node.title === 'string' &&
      hasMeta &&
      hasMedia
    ) {
      return node;
    }

    for (const val of Object.values(node)) {
      const found = findSongClipObject(val, expectedId, depth + 1);
      if (found) return found;
    }
  } else {
    for (const item of node) {
      const found = findSongClipObject(item, expectedId, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function parseMetaTags(html) {
  const metas = {};
  const tagRe = /<meta\s+[^>]*>/gi;
  for (const m of html.matchAll(tagRe)) {
    const tag = m[0];
    const key = tag.match(/(?:property|name)=["']([^"']+)["']/i)?.[1]?.toLowerCase();
    const val = tag.match(/content=["']([^"']*)["']/i)?.[1];
    if (key && val !== undefined && !metas[key]) {
      metas[key] = decodeHtmlEntities(val);
    }
  }
  const titleM = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleM) metas._title = decodeHtmlEntities(titleM[1].trim());
  return metas;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)));
}

function collectAudioCandidates(clip, songId = '', audioUrlHint = '', includeMirrors = true) {
  const candidates = [];
  const seen = new Set();
  const push = (url, contentType = 'audio/mpeg', customEncoded = false, score = 10, synthetic = false) => {
    const clean = String(url || '').trim();
    if (!clean || !clean.startsWith('https://')) return;
    if (clean.includes('/api/forbidden')) return;
    if (!isAllowedMediaHost(clean)) return;
    if (seen.has(clean)) return;
    seen.add(clean);
    candidates.push({ url: clean, contentType: String(contentType || '').toLowerCase(), customEncoded, score, synthetic });
  };

  if (audioUrlHint) {
    push(audioUrlHint, audioUrlHint.includes('.m4a') ? 'audio/mp4' : 'audio/mpeg', false, 60, false);
  }

  if (Array.isArray(clip?.media_urls)) {
    for (const entry of clip.media_urls) {
      if (!entry || typeof entry.url !== 'string') continue;
      if (entry.url.includes('/api/forbidden')) continue;
      const ct = String(entry.content_type || '').toLowerCase();
      const delivery = String(entry.delivery || '').toLowerCase();
      const customEncoded = Boolean(entry.encoding && String(entry.encoding).trim());
      let score = 10;
      if (customEncoded) score -= 25;
      if (delivery === 'progressive') score += 20;
      if (ct.includes('mp3') || entry.url.endsWith('.mp3')) score += 12;
      else if (ct.includes('m4a') || ct.includes('mp4') || entry.url.endsWith('.m4a')) score += 10;
      else if (ct.includes('wav')) score += 5;
      else if (ct.includes('mpegurl') || entry.url.endsWith('.m3u8')) score -= 15;
      push(entry.url, ct, customEncoded, score, false);
    }
  }

  if (typeof clip?.audio_url === 'string') {
    push(clip.audio_url, 'audio/mpeg', false, 28, false);
  }

  // Standard Suno progressive CDN fallback mirrors (magic-byte validated before caching!)
  const cleanId = String(songId || '').trim().toLowerCase();
  if (includeMirrors && cleanId && UUID_RE.test(cleanId)) {
    push(`https://cdn1.suno.ai/${cleanId}.mp3`, 'audio/mpeg', false, 8, true);
    push(`https://cdn2.suno.ai/${cleanId}.mp3`, 'audio/mpeg', false, 6, true);
    push(`https://cdn1.suno.ai/${cleanId}.m4a`, 'audio/mp4', false, 4, true);
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

function pickBestAudioUrl(clip, songId = '') {
  const realList = collectAudioCandidates(clip, songId, '', false);
  if (realList.length > 0) return realList[0];
  const all = collectAudioCandidates(clip, songId, '', true);
  return all[0] || null;
}

/**
 * Validates that downloaded bytes begin with a genuine unencrypted browser-playable
 * audio container signature (MP4/M4A ftyp, MP3 ID3/frame sync, OggS, WAV RIFF, FLAC, WebM).
 * Prevents caching custom-encoded/protected CDN blobs that `<audio>` and Gemini cannot decode.
 */
export function isValidRawAudioBuffer(buf) {
  if (!buf || buf.length < 12) return false;
  // MP4 / M4A (`....ftyp`)
  if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) return true;
  // MP3 with ID3 tag (`ID3`)
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true;
  // Raw MPEG ADTS / MP3 frame sync (`0xFF 0xE0..0xFF`)
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0) return true;
  // Ogg / Opus (`OggS`)
  if (buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) return true;
  // WAV (`RIFF....WAVE`)
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x41 &&
    buf[10] === 0x56 &&
    buf[11] === 0x45
  ) {
    return true;
  }
  // FLAC (`fLaC`)
  if (buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) return true;
  // WebM / Matroska EBML (`0x1A 0x45 0xDF 0xA3`)
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
  return false;
}

/**
 * Pure HTML parser (unit-testable without network!).
 */
export function parseSunoSongHtml(html, finalUrl = '') {
  const expectedId = extractSongUuidFromUrl(finalUrl);
  const metas = parseMetaTags(html);

  // Detect obvious anti-bot/login wall HTML before reporting fields
  const lowerTitle = (metas._title || '').toLowerCase();
  const isChallenge =
    /just a moment|attention required|verify you are human/i.test(lowerTitle) ||
    html.includes('cf-turnstile') && !html.includes('__next_f');
  if (isChallenge) {
    const err = new Error(
      'Suno returned a browser verification challenge. Please use local audio upload + paste lyrics instead.'
    );
    err.code = 'SUNO_CHALLENGE';
    throw err;
  }

  const flight = extractNextFlightStream(html);
  const rows = parseRscFlightRows(flight);

  let rawClip = null;
  for (const val of rows.values()) {
    if (val && typeof val === 'object') {
      const found = findSongClipObject(val, expectedId);
      if (found) {
        rawClip = found;
        break;
      }
    }
  }

  const clip = rawClip ? resolveFlightRefs(rawClip, rows) : null;
  const meta = clip?.metadata && typeof clip.metadata === 'object' ? clip.metadata : {};

  const songId = (clip?.id || expectedId || '').toLowerCase();
  const title =
    (typeof clip?.title === 'string' && clip.title.trim()) ||
    metas['og:title'] ||
    (metas._title ? metas._title.replace(/\s*\|\s*Suno\s*$/i, '').replace(/\s+by\s+.+$/i, '').trim() : '') ||
    'Untitled Suno Track';

  const artistFromTitle = metas._title?.match(/\bby\s+(.+?)\s*\|\s*Suno\s*$/i)?.[1]?.trim() || '';
  const artist =
    (typeof clip?.display_name === 'string' && clip.display_name.trim()) ||
    artistFromTitle ||
    'Suno Creator';
  const artistHandle = typeof clip?.handle === 'string' ? clip.handle.trim() : '';

  const coverUrl =
    (typeof clip?.image_large_url === 'string' && clip.image_large_url) ||
    (typeof clip?.image_url === 'string' && clip.image_url) ||
    metas['og:image'] ||
    metas['twitter:image'] ||
    '';

  const coverThumbUrl =
    (typeof clip?.image_url === 'string' && clip.image_url) || coverUrl;

  const avatarUrl =
    typeof clip?.avatar_image_url === 'string' ? clip.avatar_image_url : '';

  const audioCandidates = collectAudioCandidates(clip, songId, '', true);
  const bestAudio = pickBestAudioUrl(clip, songId);
  const audioProtected = Boolean(bestAudio?.customEncoded);
  let shareParam = '';
  try {
    const parsedUrl = new URL(finalUrl);
    const sh = parsedUrl.searchParams.get('sh');
    if (sh && /^[a-zA-Z0-9_-]{4,64}$/.test(sh)) {
      shareParam = `?sh=${encodeURIComponent(sh)}`;
    }
  } catch {
    // ignore
  }
  const embedUrl = songId ? `https://suno.com/embed/${songId}${shareParam}` : '';
  const rawLyrics = typeof meta.prompt === 'string' && !meta.prompt.startsWith('$') ? meta.prompt.trim() : '';
  const styleTags = typeof meta.tags === 'string' ? meta.tags.trim() : '';
  const displayTags =
    typeof clip?.display_tags === 'string'
      ? clip.display_tags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : [];

  const durationSec =
    typeof meta.duration === 'number' && Number.isFinite(meta.duration) ? meta.duration : 0;

  const modelVersion =
    (typeof clip?.major_model_version === 'string' && clip.major_model_version) ||
    (typeof clip?.model_name === 'string' && clip.model_name) ||
    '';

  const badgeHex = meta?.model_badges?.songcard?.dark?.text_color;
  const accentHint =
    typeof badgeHex === 'string' && /^[0-9a-fA-F]{6}$/.test(badgeHex) ? `#${badgeHex}` : null;

  const missingFields = [];
  if (!bestAudio?.url && !embedUrl) missingFields.push('audio');
  if (!rawLyrics && !meta.make_instrumental) missingFields.push('lyrics');
  if (!coverUrl) missingFields.push('cover');
  if (!styleTags) missingFields.push('styleTags');

  return {
    externalId: songId,
    sourceUrl: finalUrl,
    embedUrl,
    title,
    artist,
    artistHandle,
    coverUrl,
    coverThumbUrl,
    avatarUrl,
    remoteAudioUrl: bestAudio?.url || '',
    remoteAudioContentType: bestAudio?.contentType || '',
    remoteAudioCandidates: audioCandidates.filter((c) => !c.customEncoded && !c.url.endsWith('.m3u8')).map((c) => c.url),
    audioProtected,
    durationSec,
    styleTags,
    displayTags,
    rawLyrics,
    isInstrumental: Boolean(meta.make_instrumental),
    isPublic: clip ? Boolean(clip.is_public) : true,
    modelVersion,
    createdAtIso: typeof clip?.created_at === 'string' ? clip.created_at : null,
    accentHint,
    partial: missingFields.length > 0,
    missingFields,
    hasRscClip: Boolean(clip),
  };
}

export async function fetchSunoSong(rawUrl, fetchImpl = fetch) {
  const cleanUrl = String(rawUrl || '').trim();
  if (!isSunoUrl(cleanUrl)) {
    const err = new Error('Please paste a valid suno.com or suno.ai song link.');
    err.code = 'INVALID_SUNO_URL';
    throw err;
  }

  const res = await fetchImpl(cleanUrl, {
    redirect: 'follow',
    headers: BROWSER_HEADERS,
    signal: AbortSignal.timeout(20000),
  });

  if (res.status === 401 || res.status === 403) {
    const err = new Error(
      'This Suno song appears to be strictly private or restricted. Set it to Link Only (unlisted) or upload the downloaded MP3 with your lyrics.'
    );
    err.code = 'SUNO_PRIVATE';
    throw err;
  }
  if (res.status === 404) {
    const err = new Error('Suno song not found (404). Double-check the share link.');
    err.code = 'SUNO_NOT_FOUND';
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`Suno returned HTTP ${res.status}.`);
    err.code = 'SUNO_HTTP_ERROR';
    throw err;
  }

  const finalUrl = res.url || cleanUrl;
  if (!isSunoUrl(finalUrl)) {
    const err = new Error('Suno link redirected to an unexpected domain.');
    err.code = 'SUNO_BAD_REDIRECT';
    throw err;
  }

  const html = await res.text();
  const parsed = parseSunoSongHtml(html, finalUrl);

  // Enrich with Suno's public clip metadata endpoint if HTML lacked lyrics, duration, or unencoded media_urls
  if (parsed.externalId && (!parsed.hasRscClip || !parsed.rawLyrics || !parsed.durationSec)) {
    try {
      const apiRes = await fetchImpl(
        `https://studio-api.prod.suno.com/api/clip/${encodeURIComponent(parsed.externalId)}`,
        { headers: MEDIA_HEADERS, signal: AbortSignal.timeout(10000) }
      );
      if (apiRes.ok) {
        const clip = await apiRes.json();
        const meta = clip?.metadata && typeof clip.metadata === 'object' ? clip.metadata : {};
        if (!parsed.rawLyrics && typeof meta.prompt === 'string' && meta.prompt.trim()) {
          parsed.rawLyrics = meta.prompt.trim();
        }
        if ((!parsed.title || parsed.title === 'Untitled Suno Track') && typeof clip?.title === 'string' && clip.title.trim()) {
          parsed.title = clip.title.trim();
        }
        if ((!parsed.artist || parsed.artist === 'Suno Creator') && typeof clip?.display_name === 'string' && clip.display_name.trim()) {
          parsed.artist = clip.display_name.trim();
        }
        if (!parsed.durationSec && typeof meta.duration === 'number' && Number.isFinite(meta.duration)) {
          parsed.durationSec = meta.duration;
        }
        if (!parsed.styleTags && typeof meta.tags === 'string' && meta.tags.trim()) {
          parsed.styleTags = meta.tags.trim();
        }
        if (!parsed.coverUrl && typeof clip?.image_large_url === 'string' && clip.image_large_url) {
          parsed.coverUrl = clip.image_large_url;
        }
        const apiCands = collectAudioCandidates(clip, parsed.externalId, '', true);
        const unencoded = apiCands
          .filter((c) => !c.customEncoded && !c.url.endsWith('.m3u8'))
          .map((c) => c.url);
        if (unencoded.length > 0) {
          parsed.remoteAudioCandidates = [...new Set([...unencoded, ...(parsed.remoteAudioCandidates || [])])];
        }
        const bestApi = pickBestAudioUrl(clip, parsed.externalId);
        if (bestApi?.customEncoded) {
          parsed.audioProtected = true;
        }
        parsed.hasRscClip = true;
      }
    } catch {
      // ignore fallback enrichment errors
    }
  }
  return parsed;
}

function guessAudioExt(url, contentType) {
  const ct = String(contentType || '').toLowerCase();
  const clean = String(url || '').split('?')[0].toLowerCase();
  if (clean.endsWith('.mp3') || ct.includes('mpeg')) return '.mp3';
  if (clean.endsWith('.wav') || ct.includes('wav')) return '.wav';
  if (clean.endsWith('.ogg') || ct.includes('ogg')) return '.ogg';
  if (clean.endsWith('.webm') || ct.includes('webm')) return '.webm';
  return '.m4a';
}

function guessImageExt(url, contentType) {
  const ct = String(contentType || '').toLowerCase();
  const clean = String(url || '').split('?')[0].toLowerCase();
  if (clean.endsWith('.webp') || ct.includes('webp')) return '.webp';
  if (clean.endsWith('.png') || ct.includes('png')) return '.png';
  return '.jpeg';
}

async function downloadToFile(url, destBaseNoExt, extGuesser, validateFn = null, fetchImpl = fetch) {
  if (!url || !isAllowedMediaHost(url)) return null;
  const res = await fetchImpl(url, {
    headers: MEDIA_HEADERS,
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) return null;
  const ct = res.headers.get('content-type') || '';
  const ext = extGuesser(url, ct);
  const destPath = `${destBaseNoExt}${ext}`;
  const arrayBuf = await res.arrayBuffer();
  if (arrayBuf.byteLength === 0) return null;
  const nodeBuf = Buffer.from(arrayBuf);
  if (typeof validateFn === 'function' && !validateFn(nodeBuf)) {
    return { rejectedProtected: true };
  }
  fs.writeFileSync(destPath, nodeBuf);
  return {
    fileName: path.basename(destPath),
    filePath: destPath,
    mimeType: ct || (ext === '.mp3' ? 'audio/mpeg' : ext === '.m4a' ? 'audio/mp4' : 'application/octet-stream'),
    sizeBytes: arrayBuf.byteLength,
  };
}

/**
 * Caches standard unencoded audio (trying all Suno CDN / hint candidates in priority order
 * and verifying audio magic bytes!), cover art, and creator avatar locally under `mediaDir`.
 */
export async function downloadSunoAssets(extracted, mediaDir, fetchImpl = fetch, opts = {}) {
  fs.mkdirSync(mediaDir, { recursive: true });

  const candidateUrls = [];
  const seen = new Set();
  const addUrl = (u) => {
    const clean = String(u || '').trim();
    if (!clean || seen.has(clean) || !isAllowedMediaHost(clean)) return;
    if (clean.includes('/api/forbidden') || clean.endsWith('.m3u8')) return;
    seen.add(clean);
    candidateUrls.push(clean);
  };

  if (opts?.audioUrlHint) addUrl(opts.audioUrlHint);
  if (Array.isArray(extracted.remoteAudioCandidates)) {
    for (const u of extracted.remoteAudioCandidates) addUrl(u);
  }
  if (extracted.remoteAudioUrl && !extracted.audioProtected) addUrl(extracted.remoteAudioUrl);
  if (extracted.externalId && UUID_RE.test(extracted.externalId)) {
    const id = extracted.externalId.toLowerCase();
    addUrl(`https://cdn1.suno.ai/${id}.mp3`);
    addUrl(`https://cdn2.suno.ai/${id}.mp3`);
    addUrl(`https://cdn1.suno.ai/${id}.m4a`);
  }

  const downloadFirstValidAudio = async () => {
    let sawProtected = Boolean(extracted.audioProtected);
    for (const url of candidateUrls) {
      try {
        const res = await downloadToFile(
          url,
          path.join(mediaDir, 'audio'),
          guessAudioExt,
          isValidRawAudioBuffer,
          fetchImpl
        );
        if (res && !res.rejectedProtected) {
          return { audio: res, audioSourceUrl: url, sawProtected: false };
        }
        if (res?.rejectedProtected) sawProtected = true;
      } catch {
        // try next CDN mirror
      }
    }
    return { audio: null, audioSourceUrl: '', sawProtected };
  };

  const [audioResult, cover, avatar] = await Promise.all([
    downloadFirstValidAudio(),
    extracted.coverUrl
      ? downloadToFile(
          extracted.coverUrl,
          path.join(mediaDir, 'cover'),
          guessImageExt,
          null,
          fetchImpl
        )
          .then((res) =>
            res ||
            (extracted.coverThumbUrl && extracted.coverThumbUrl !== extracted.coverUrl
              ? downloadToFile(
                  extracted.coverThumbUrl,
                  path.join(mediaDir, 'cover'),
                  guessImageExt,
                  null,
                  fetchImpl
                )
              : null)
          )
          .catch(() => null)
      : Promise.resolve(null),
    extracted.avatarUrl
      ? downloadToFile(
          extracted.avatarUrl,
          path.join(mediaDir, 'avatar'),
          guessImageExt,
          null,
          fetchImpl
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  return {
    audio: audioResult.audio,
    audioSourceUrl: audioResult.audioSourceUrl,
    audioProtected: Boolean(audioResult.sawProtected && !audioResult.audio),
    cover,
    avatar,
  };
}

export async function downloadRemoteAudioUrl(url, mediaDir, fetchImpl = fetch) {
  fs.mkdirSync(mediaDir, { recursive: true });
  const res = await downloadToFile(
    url,
    path.join(mediaDir, 'audio'),
    guessAudioExt,
    isValidRawAudioBuffer,
    fetchImpl
  );
  if (!res || res.rejectedProtected) return null;
  return res;
}

export async function downloadRemoteImageUrl(url, mediaDir, prefix = 'cover', fetchImpl = fetch) {
  fs.mkdirSync(mediaDir, { recursive: true });
  return downloadToFile(url, path.join(mediaDir, prefix), guessImageExt, null, fetchImpl);
}
