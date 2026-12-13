import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const subtitleParser = require('./vendor/subtitle-parser.cjs');
const trackSelector = require('./vendor/track-selector.cjs');

let _cachedFfmpeg = undefined;
let _cachedYtDlp = undefined;
const _inflightAudioDownloads = new Map();

function findBinaryOnPathOrCommon(name, extraCandidates = []) {
  const envKey = name.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_PATH';
  const envPath = String(process.env[envKey] || (name === 'ffmpeg' ? process.env.FFMPEG_PATH : process.env.YTDLP_PATH || process.env.YT_DLP_PATH) || '').trim();
  if (envPath && fs.existsSync(envPath)) return envPath;
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [name], { stdio: 'ignore', timeout: 3000 });
    return name;
  } catch {
    // not on PATH
  }
  for (const c of extraCandidates) {
    try { if (c && fs.existsSync(c)) return c; } catch {}
  }
  return null;
}

export function findFfmpegBinary() {
  if (_cachedFfmpeg !== undefined) return _cachedFfmpeg;
  const envPath = String(process.env.FFMPEG_PATH || '').trim();
  if (envPath && fs.existsSync(envPath)) { _cachedFfmpeg = envPath; return _cachedFfmpeg; }
  try {
    const rawBundled = require('ffmpeg-static');
    const bundled = typeof rawBundled === 'string'
      ? rawBundled.replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1')
      : '';
    if (bundled && fs.existsSync(bundled)) {
      _cachedFfmpeg = bundled;
      return _cachedFfmpeg;
    }
  } catch {
    // ffmpeg-static optional
  }
  const candidates = [
    path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
    path.join(os.homedir(), 'Tools', 'bin', 'ffmpeg.exe'),
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
  ];
  const pyRoots = [
    path.join(os.homedir(), 'AppData', 'Roaming', 'Python'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python'),
  ];
  for (const base of pyRoots) {
    try {
      if (!fs.existsSync(base)) continue;
      for (const ent of fs.readdirSync(base)) {
        const binDir = path.join(base, ent, 'site-packages', 'imageio_ffmpeg', 'binaries');
        if (fs.existsSync(binDir)) {
          const exe = fs.readdirSync(binDir).find((f) => /^ffmpeg.*\.exe$/i.test(f));
          if (exe) candidates.push(path.join(binDir, exe));
        }
      }
    } catch {}
  }
  try {
    for (const ent of fs.readdirSync('C:\\')) {
      if (!/^Python3/i.test(ent)) continue;
      try {
        const binDir = path.join('C:\\', ent, 'Lib', 'site-packages', 'imageio_ffmpeg', 'binaries');
        if (fs.existsSync(binDir)) {
          const exe = fs.readdirSync(binDir).find((f) => /^ffmpeg.*\.exe$/i.test(f));
          if (exe) candidates.push(path.join(binDir, exe));
        }
      } catch {}
    }
  } catch {}
  // POSIX only: on Windows `python3` is usually the Microsoft Store stub, which
  // can pop the Store open and costs seconds on every lookup.
  if (process.platform !== 'win32') {
    try {
      const pyBin = execFileSync('python3', ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000 }).trim();
      if (pyBin && fs.existsSync(pyBin)) candidates.push(pyBin);
    } catch {}
  }
  _cachedFfmpeg = findBinaryOnPathOrCommon('ffmpeg', candidates);
  return _cachedFfmpeg;
}

export function findYtDlpBinary() {
  if (_cachedYtDlp) return _cachedYtDlp;
  const envPath = String(process.env.YTDLP_PATH || process.env.YT_DLP_PATH || '').trim();
  if (envPath && fs.existsSync(envPath)) { _cachedYtDlp = envPath; return _cachedYtDlp; }
  const candidates = [
    // Where the LyricStage installer puts yt-dlp (survives app upgrades).
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'LyricStage', 'bin', 'yt-dlp.exe'),
    path.join(os.homedir(), 'AppData', 'Roaming', 'Python', 'Python314', 'Scripts', 'yt-dlp.exe'),
    path.join(os.homedir(), 'AppData', 'Roaming', 'Python', 'Python313', 'Scripts', 'yt-dlp.exe'),
    path.join(os.homedir(), 'AppData', 'Roaming', 'Python', 'Python312', 'Scripts', 'yt-dlp.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', 'yt-dlp.exe'),
    path.join(os.homedir(), 'scoop', 'shims', 'yt-dlp.exe'),
    'C:\\ProgramData\\chocolatey\\bin\\yt-dlp.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'yt-dlp', 'yt-dlp.exe'),
  ];
  try {
    const pyBase = path.join(os.homedir(), 'AppData', 'Roaming', 'Python');
    if (fs.existsSync(pyBase)) {
      for (const ent of fs.readdirSync(pyBase)) candidates.push(path.join(pyBase, ent, 'Scripts', 'yt-dlp.exe'));
    }
  } catch {}
  // Only cache a hit: caching "missing" meant installing yt-dlp while the app
  // was running still reported "not installed" until a restart.
  _cachedYtDlp = findBinaryOnPathOrCommon('yt-dlp', candidates) || undefined;
  return _cachedYtDlp || null;
}

/**
 * Transcodes any ffmpeg-readable audio container (.m4a, .webm, .opus, .wav, .ogg, .mp4)
 * into a standard high-quality VBR MP3 (ID3v2.3, LAME -q:a 2 ~190kbps).
 */
export async function convertAudioToMp3(
  inputPath,
  outputMp3Path,
  { title = '', artist = '', timeoutMs = 120000 } = {}
) {
  const ffmpegBin = findFfmpegBinary();
  if (!ffmpegBin) return null;
  if (!inputPath || !fs.existsSync(inputPath)) return null;

  const tmpOut = `${outputMp3Path}.${process.pid}.${Date.now()}.tmp.mp3`;
  const args = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inputPath,
    '-vn',
    '-c:a',
    'libmp3lame',
    '-q:a',
    '2',
    '-id3v2_version',
    '3',
  ];
  if (title) args.push('-metadata', `title=${String(title).slice(0, 180)}`);
  if (artist) args.push('-metadata', `artist=${String(artist).slice(0, 140)}`);
  args.push(tmpOut);

  try {
    await execFileAsync(ffmpegBin, args, { maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs });
    if (!fs.existsSync(tmpOut)) return null;
    const st = fs.statSync(tmpOut);
    if (st.size < 4096) {
      try { fs.unlinkSync(tmpOut); } catch {}
      return null;
    }
    if (fs.existsSync(outputMp3Path)) {
      try { fs.unlinkSync(outputMp3Path); } catch {}
    }
    fs.renameSync(tmpOut, outputMp3Path);
    return {
      filePath: outputMp3Path,
      fileName: path.basename(outputMp3Path),
      ext: '.mp3',
      mimeType: 'audio/mpeg',
      sizeBytes: st.size,
    };
  } catch {
    try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch {}
    return null;
  }
}

const YT_AUDIO_MIME = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.webm': 'audio/webm',
  '.opus': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
};

const YT_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const ALLOWED_YT_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtube-nocookie.com',
]);

export function extractYouTubeId(rawInput) {
  const s = String(rawInput || '').trim();
  if (YT_ID_RE.test(s)) return s;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    if (!ALLOWED_YT_HOSTS.has(host)) return null;
    if (host === 'youtu.be') {
      const id = u.pathname.replace(/^\/+/, '').split('/')[0];
      return YT_ID_RE.test(id) ? id : null;
    }
    const v = u.searchParams.get('v');
    if (v && YT_ID_RE.test(v)) return v;
    const pathMatch = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([a-zA-Z0-9_-]{11})/);
    if (pathMatch) return pathMatch[1];
  } catch {
    return null;
  }
  return null;
}

export function isYouTubeUrl(rawInput) {
  return Boolean(extractYouTubeId(rawInput));
}

function parseVttTimestamp(str) {
  const clean = String(str || '').trim().replace(',', '.');
  const parts = clean.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 3) {
    return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000);
  }
  if (parts.length === 2) {
    return Math.round((parts[0] * 60 + parts[1]) * 1000);
  }
  return null;
}

export function parseVtt(vttText) {
  const lines = String(vttText || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');

  const cues = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    const arrow = line.match(
      /^((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})/
    );
    if (!arrow) {
      i++;
      continue;
    }
    const startMs = parseVttTimestamp(arrow[1]);
    const endMs = parseVttTimestamp(arrow[2]);
    i++;
    const bodyLines = [];
    while (i < lines.length && lines[i].trim() !== '') {
      bodyLines.push(lines[i].trim());
      i++;
    }
    if (startMs === null || endMs === null) continue;
    const text = bodyLines
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();
    if (!text) continue;

    // Deduplicate rolling VTT duplicates
    const prev = cues[cues.length - 1];
    if (prev && prev.text.toLowerCase() === text.toLowerCase() && startMs - prev.endMs < 350) {
      prev.endMs = Math.max(prev.endMs, endMs);
      continue;
    }

    cues.push({
      id: cues.length,
      text,
      section: '',
      sectionShort: '',
      sectionNote: '',
      intensity: 'normal',
      startMs,
      endMs: Math.max(startMs + 350, endMs),
      vocalStartMs: startMs,
      vocalEndMs: Math.max(startMs + 300, endMs),
      beats: null,
      words: null,
    });
  }
  // Clamp rolling overlapping VTT captions so lines never sweep at half-speed past nextStart!
  for (let k = 0; k < cues.length - 1; k++) {
    const nextStart = cues[k + 1].startMs;
    if (cues[k].endMs > nextStart && nextStart > cues[k].startMs + 200) {
      cues[k].endMs = nextStart;
      cues[k].vocalEndMs = nextStart;
    }
  }
  return { cues, palette: null, hasKaraokeBeats: false };
}

function pickBestFormatEntry(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const order = ['json3', 'srv3', 'srv2', 'srv1', 'vtt', 'srt', 'ttml'];
  for (const ext of order) {
    const match = entries.find((e) => e && e.ext === ext && typeof e.url === 'string');
    if (match) return match;
  }
  return entries.find((e) => e && typeof e.url === 'string') || null;
}

function orderFormatEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const order = ['json3', 'srv3', 'srv2', 'srv1', 'vtt', 'srt', 'ttml'];
  const rank = (ext) => {
    const idx = order.indexOf(String(ext || '').toLowerCase());
    return idx === -1 ? 99 : idx;
  };
  return [...entries]
    .filter((e) => e && typeof e.url === 'string')
    .sort((a, b) => rank(a.ext) - rank(b.ext));
}

function normalizeYtDlpTrackMap(map, isAsr) {
  if (!map || typeof map !== 'object') return [];
  const list = [];
  for (const [langCode, formats] of Object.entries(map)) {
    if (!langCode || langCode === 'live_chat') continue;
    if (!Array.isArray(formats) || formats.length === 0) continue;
    // Skip YouTube auto-translated tracks (`tlang=` in URL)
    const cleanFormats = formats.filter(
      (f) => f && typeof f.url === 'string' && !/[?&]tlang=/.test(f.url)
    );
    const best = pickBestFormatEntry(cleanFormats);
    if (!best) continue;
    list.push({
      languageCode: langCode,
      vssId: isAsr ? `a.${langCode}` : `.${langCode}`,
      kind: isAsr ? 'asr' : '',
      isAutoGenerated: isAsr,
      name: best.name || langCode,
      baseUrl: best.url,
      ext: best.ext,
      formats: cleanFormats,
    });
  }
  return list;
}

export function parseCaptionPayload(rawText, ext, isAsr) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return { cues: [], palette: null, hasKaraokeBeats: false };
  if (ext === 'json3' || trimmed.startsWith('{')) {
    try {
      const parsed = subtitleParser.parseJson3(trimmed, { isAsr: Boolean(isAsr) });
      if (parsed && Array.isArray(parsed.cues) && parsed.cues.length > 0) return parsed;
    } catch {
      // fall through to other parsers
    }
  }
  if (ext === 'vtt' || ext === 'srt' || trimmed.startsWith('WEBVTT') || /-->/.test(trimmed.slice(0, 260))) {
    const vtt = parseVtt(trimmed);
    if (vtt.cues.length > 0) return vtt;
  }
  if (trimmed.startsWith('<')) {
    try {
      const parsed = subtitleParser.parseXml(trimmed, { isAsr: Boolean(isAsr) });
      if (parsed && Array.isArray(parsed.cues) && parsed.cues.length > 0) return parsed;
    } catch {
      // ignore
    }
  }
  return subtitleParser.parseTimedText(trimmed, { isAsr: Boolean(isAsr) });
}

async function fetchCaptionTrack(track, fetchImpl = fetch) {
  if (!track) return null;
  const candidates = orderFormatEntries(
    Array.isArray(track.formats) && track.formats.length > 0
      ? track.formats
      : track.baseUrl
        ? [{ ext: track.ext, url: track.baseUrl }]
        : []
  );

  for (const fmt of candidates) {
    try {
      const res = await fetchImpl(fmt.url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) continue;
      const text = await res.text();
      if (!text || !text.trim()) continue;
      const parsed = parseCaptionPayload(text, fmt.ext, Boolean(track.isAutoGenerated));
      if (parsed && Array.isArray(parsed.cues) && parsed.cues.length > 0) {
        return parsed;
      }
    } catch {
      // try next available subtitle format (json3 -> srv3 -> srv2 -> srv1 -> vtt -> srt)
    }
  }
  return null;
}

function selectOriginalLanguageTrack(manualTracks, asrTracks, videoLanguage) {
  const baseLang = String(videoLanguage || '')
    .toLowerCase()
    .split(/[-_]/)[0];

  if (baseLang) {
    const manualMatch = manualTracks.find(
      (t) => t.languageCode.toLowerCase().split(/[-_]/)[0] === baseLang
    );
    if (manualMatch) return manualMatch;
  }

  // In yt-dlp, automatic_captions includes the video's native `-orig` track or single non-tlang track!
  const origAsr = asrTracks.find((t) => /-orig$/i.test(t.languageCode));
  if (origAsr) {
    const origBase = origAsr.languageCode.replace(/-orig$/i, '').toLowerCase().split(/[-_]/)[0];
    const manualOrig = manualTracks.find(
      (t) => t.languageCode.toLowerCase().split(/[-_]/)[0] === origBase
    );
    if (manualOrig) return manualOrig;
  }

  // Otherwise prefer a non-English manual track if video also has English + one native language
  if (manualTracks.length === 2) {
    const nonEn = manualTracks.find((t) => !t.languageCode.toLowerCase().startsWith('en'));
    if (nonEn) return nonEn;
  }

  // Fall back to vendored trackSelector (Manual English -> Manual Any -> ASR English -> ASR Any)
  const picked = trackSelector.selectSourceTrack([...manualTracks, ...asrTracks]);
  if (!picked) return null;
  return (
    [...manualTracks, ...asrTracks].find(
      (t) => t.languageCode === picked.languageCode && Boolean(t.isAutoGenerated) === picked.isAsr
    ) || picked.raw
  );
}

function pickManualEnglishTrack(manualTracks) {
  const exact = manualTracks.find(
    (t) => t.languageCode.toLowerCase() === 'en' && !/\b(cc|sdh)\b/i.test(t.name)
  );
  if (exact) return exact;
  return (
    manualTracks.find((t) => t.languageCode.toLowerCase() === 'en') ||
    manualTracks.find((t) => t.languageCode.toLowerCase().startsWith('en-')) ||
    null
  );
}

function alignSecondaryCuesToPrimary(primaryCues, secondaryCues) {
  const map = {};
  if (!Array.isArray(primaryCues) || !Array.isArray(secondaryCues) || secondaryCues.length === 0) {
    return map;
  }
  for (const p of primaryCues) {
    const pMid = (p.startMs + p.endMs) / 2;
    let best = null;
    let bestScore = -Infinity;
    for (const s of secondaryCues) {
      const overlap = Math.min(p.endMs, s.endMs) - Math.max(p.startMs, s.startMs);
      const sMid = (s.startMs + s.endMs) / 2;
      const dist = Math.abs(pMid - sMid);
      if (overlap > 120 || dist < 1200) {
        const score = overlap * 2 - dist;
        if (score > bestScore) {
          bestScore = score;
          best = s;
        }
      }
    }
    if (best && best.text) {
      map[p.id] = best.text;
    }
  }
  return map;
}

export async function inspectYouTubeVideo(rawUrl, preferredLang = 'auto') {
  const videoId = extractYouTubeId(rawUrl);
  if (!videoId) {
    const err = new Error('Please paste a valid YouTube video URL.');
    err.code = 'INVALID_YOUTUBE_URL';
    throw err;
  }

  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  let info;
  try {
    const ytDlp = findYtDlpBinary();
    if (!ytDlp) {
      const e = new Error('yt-dlp is not installed. Install it (pip install -U yt-dlp) or place yt-dlp.exe on PATH.');
      e.code = 'YTDLP_MISSING';
      throw e;
    }
    const { stdout } = await execFileAsync(
      ytDlp,
      [
        '--dump-single-json',
        '--skip-download',
        '--no-warnings',
        '--no-playlist',
        '--socket-timeout',
        '15',
        canonicalUrl,
      ],
      { maxBuffer: 25 * 1024 * 1024, timeout: 35000 }
    );
    info = JSON.parse(stdout);
  } catch (err) {
    const stderr = String(err?.stderr || err?.message || '');
    if (/private video/i.test(stderr)) {
      const e = new Error(
        'This YouTube video is set to Private (account-locked). Change it to Unlisted or Public to import.'
      );
      e.code = 'YOUTUBE_PRIVATE';
      throw e;
    }
    if (/ENOENT/i.test(stderr) || err?.code === 'YTDLP_MISSING') {
      const e = new Error('yt-dlp is not installed. Install it (pip install -U yt-dlp) or place yt-dlp.exe on PATH.');
      e.code = 'YTDLP_MISSING';
      throw e;
    }
    const e = new Error(`Could not inspect YouTube video: ${stderr.split('\n')[0] || 'unknown error'}`);
    e.code = 'YOUTUBE_FETCH_ERROR';
    throw e;
  }

  const manualTracks = normalizeYtDlpTrackMap(info.subtitles, false);
  const asrTracks = normalizeYtDlpTrackMap(info.automatic_captions, true);
  const allTracks = [...manualTracks, ...asrTracks];

  let primaryTrack = null;
  if (preferredLang && preferredLang !== 'auto') {
    primaryTrack =
      manualTracks.find((t) => t.languageCode.toLowerCase() === preferredLang.toLowerCase()) ||
      asrTracks.find((t) => t.languageCode.toLowerCase() === preferredLang.toLowerCase()) ||
      null;
  }
  if (!primaryTrack) {
    primaryTrack = selectOriginalLanguageTrack(manualTracks, asrTracks, info.language);
  }

  const englishManualTrack = pickManualEnglishTrack(manualTracks);

  let primaryParsed = null;
  if (primaryTrack) {
    primaryParsed = await fetchCaptionTrack(primaryTrack).catch(() => null);
  }
  // If chosen track failed to fetch/parse, try remaining manual tracks first, then auto tracks
  if (!primaryParsed || primaryParsed.cues.length === 0) {
    const fallbacks = [...manualTracks, ...asrTracks].filter(
      (t) => !primaryTrack || t.languageCode !== primaryTrack.languageCode || t.isAutoGenerated !== primaryTrack.isAutoGenerated
    );
    for (const fb of fallbacks.slice(0, 4)) {
      const attempt = await fetchCaptionTrack(fb).catch(() => null);
      if (attempt && attempt.cues.length > 0) {
        primaryTrack = fb;
        primaryParsed = attempt;
        break;
      }
    }
  }

  let englishTrackMap = null;
  if (
    primaryParsed &&
    englishManualTrack &&
    primaryTrack &&
    englishManualTrack.languageCode !== primaryTrack.languageCode
  ) {
    const enParsed = await fetchCaptionTrack(englishManualTrack).catch(() => null);
    if (enParsed && enParsed.cues.length > 0) {
      const mapped = alignSecondaryCuesToPrimary(primaryParsed.cues, enParsed.cues);
      if (Object.keys(mapped).length >= Math.floor(primaryParsed.cues.length * 0.65)) {
        englishTrackMap = mapped;
      }
    }
  }

  const normalizedCues = (primaryParsed?.cues || []).map((c, idx) => ({
    id: idx,
    text: c.text,
    section: '',
    sectionShort: '',
    sectionNote: '',
    intensity: 'normal',
    startMs: c.startMs,
    endMs: c.endMs,
    vocalStartMs: c.vocalStartMs ?? c.startMs,
    vocalEndMs: c.vocalEndMs ?? c.endMs,
    beats: Array.isArray(c.beats) && c.beats.length >= 2 ? c.beats : null,
    words: null,
  }));

  // Extract a crisp style tag string from YouTube tags/categories/music metadata
  const tagParts = [
    ...(Array.isArray(info.categories) ? info.categories : []),
    info.album || '',
    ...(Array.isArray(info.tags) ? info.tags.slice(0, 6) : []),
  ]
    .map((x) => String(x || '').trim())
    .filter((x) => x.length >= 2 && x.length <= 32);

  const uniqueTags = [];
  const seen = new Set();
  for (const t of tagParts) {
    const k = t.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      uniqueTags.push(t);
    }
  }

  const thumbUrl =
    info.thumbnail || `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;

  const cleanPrimaryLang = (primaryTrack?.languageCode || info.language || 'auto').replace(
    /-orig$/i,
    ''
  );

  return {
    youtubeId: videoId,
    sourceUrl: canonicalUrl,
    title: info.track || info.title || 'Untitled YouTube Video',
    artist: info.artist || info.uploader || info.channel || 'YouTube',
    durationSec: Number(info.duration) || 0,
    thumbnailUrl: thumbUrl,
    styleTags: uniqueTags.join(', '),
    displayTags: uniqueTags.slice(0, 6),
    sourceLanguage: cleanPrimaryLang,
    captionTier: !primaryTrack
      ? 'none'
      : primaryTrack.isAutoGenerated
        ? 'asr'
        : primaryParsed?.hasKaraokeBeats
          ? 'manual-karaoke'
          : 'manual',
    selectedTrackLang: primaryTrack?.languageCode || null,
    availableCaptions: allTracks.map((t) => ({
      languageCode: t.languageCode,
      name: t.name,
      isAutoGenerated: Boolean(t.isAutoGenerated),
      ext: t.ext,
    })),
    cues: normalizedCues,
    englishTrackMap,
    hasKaraokeBeats: Boolean(primaryParsed?.hasKaraokeBeats),
    nativePalette: primaryParsed?.palette || null,
  };
}

export async function downloadYouTubeThumbnail(videoId, preferredUrl, mediaDir, fetchImpl = fetch) {
  fs.mkdirSync(mediaDir, { recursive: true });
  const candidates = [
    preferredUrl,
    `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
    `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
  ].filter(Boolean);

  for (const url of candidates) {
    try {
      const u = new URL(url);
      if (!/(ytimg\.com|ggpht\.com|googleusercontent\.com)$/i.test(u.hostname)) continue;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(12000) });
      if (!res.ok) continue;
      const ct = res.headers.get('content-type') || 'image/jpeg';
      const ext = ct.includes('webp') ? '.webp' : ct.includes('png') ? '.png' : '.jpg';
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength < 1024) continue;
      const fileName = `cover${ext}`;
      fs.writeFileSync(path.join(mediaDir, fileName), buf);
      return { fileName, mimeType: ct, sizeBytes: buf.byteLength };
    } catch {
      // try next
    }
  }
  return null;
}

/**
 * Downloads audio-only stream from a YouTube video via `yt-dlp`.
 * Converts to `.mp3` when `ffmpeg` is available (and `preferMp3` is true);
 * otherwise downloads the cleanest native `.m4a` (AAC) or `.webm` (Opus) audio stream.
 * Uses a temporary filename prefix so an interrupted download never clobbers existing audio.
 */
export async function downloadYouTubeAudio(
  rawUrlOrId,
  mediaDir,
  { preferMp3 = true, timeoutMs = 180000 } = {}
) {
  const videoId = extractYouTubeId(rawUrlOrId);
  if (!videoId) {
    const err = new Error('Invalid YouTube video ID or URL.');
    err.code = 'INVALID_YOUTUBE_URL';
    throw err;
  }

  const key = `${videoId}::${path.resolve(mediaDir)}`;
  if (_inflightAudioDownloads.has(key)) {
    return _inflightAudioDownloads.get(key);
  }

  const job = (async () => {
    fs.mkdirSync(mediaDir, { recursive: true });
    const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const stamp = `audio_dl_${Date.now()}`;
    const outTemplate = path.join(mediaDir, `${stamp}.%(ext)s`);

    const cleanupTemps = () => {
      try {
        for (const f of fs.readdirSync(mediaDir)) {
          if (f.startsWith(`${stamp}.`) || f.endsWith('.part') || f.endsWith('.ytdl')) {
            try {
              fs.unlinkSync(path.join(mediaDir, f));
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // ignore
      }
    };

    const ffmpegBin = preferMp3 ? findFfmpegBinary() : null;
    const args = [
      '--no-warnings',
      '--no-playlist',
      '--socket-timeout',
      '20',
      '--retries',
      '3',
      '-o',
      outTemplate,
      '-f',
      'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best',
      canonicalUrl,
    ];

    try {
      const ytDlp = findYtDlpBinary();
      if (!ytDlp) {
        const e = new Error('yt-dlp is not installed. Install it (pip install -U yt-dlp) or place yt-dlp.exe on PATH.');
        e.code = 'YTDLP_MISSING';
        throw e;
      }
      await execFileAsync(ytDlp, args, {
        maxBuffer: 10 * 1024 * 1024,
        timeout: timeoutMs,
      });

      const produced = fs
        .readdirSync(mediaDir)
        .filter((f) => f.startsWith(`${stamp}.`) && !f.endsWith('.part') && !f.endsWith('.ytdl'));

      // Prefer .mp3 / .m4a / .webm if multiple intermediates exist
      produced.sort((a, b) => {
        const score = (n) => (n.endsWith('.mp3') ? 0 : n.endsWith('.m4a') ? 1 : n.endsWith('.webm') ? 2 : 9);
        return score(a) - score(b);
      });

      const picked = produced[0];
      if (!picked) {
        const e = new Error('yt-dlp finished but produced no audio file.');
        e.code = 'YOUTUBE_AUDIO_EMPTY';
        throw e;
      }

      let tempFull = path.join(mediaDir, picked);
      let stat = fs.statSync(tempFull);
      if (stat.size < 4096) {
        const e = new Error('Downloaded YouTube audio file was unexpectedly small.');
        e.code = 'YOUTUBE_AUDIO_EMPTY';
        throw e;
      }

      let rawExt = path.extname(picked).toLowerCase();
      // Directly transcode to genuine MP3 using ffmpeg (works even with imageio_ffmpeg's versioned filename!)
      if (preferMp3 && ffmpegBin && rawExt !== '.mp3') {
        const convertedPath = path.join(mediaDir, `${stamp}_conv.mp3`);
        const conv = await convertAudioToMp3(tempFull, convertedPath, { timeoutMs });
        if (conv && conv.sizeBytes >= 4096) {
          try { fs.unlinkSync(tempFull); } catch {}
          tempFull = convertedPath;
          rawExt = '.mp3';
          stat = fs.statSync(tempFull);
        }
      }

      const ext = YT_AUDIO_MIME[rawExt] ? rawExt : '.m4a';
      const fileName = `audio${ext}`;
      const finalFull = path.join(mediaDir, fileName);

      // Remove any previous audio.* with a different extension once download is verified
      for (const f of fs.readdirSync(mediaDir)) {
        if (/^audio\.[a-z0-9]+$/i.test(f) && f !== fileName) {
          try {
            fs.unlinkSync(path.join(mediaDir, f));
          } catch {
            // ignore
          }
        }
      }
      if (fs.existsSync(finalFull)) {
        try {
          fs.unlinkSync(finalFull);
        } catch {
          // ignore
        }
      }
      fs.renameSync(tempFull, finalFull);

      return {
        fileName,
        ext,
        mimeType: YT_AUDIO_MIME[ext] || 'audio/mp4',
        sizeBytes: stat.size,
        convertedToMp3: ext === '.mp3',
      };
    } catch (err) {
      const stderr = String(err?.stderr || err?.message || '');
      if (/ENOENT/i.test(stderr) || err?.code === 'YTDLP_MISSING') {
        const e = new Error('yt-dlp is not installed. Install it (pip install -U yt-dlp) or place yt-dlp.exe on PATH.');
        e.code = 'YTDLP_MISSING';
        throw e;
      }
      if (/private video/i.test(stderr)) {
        const e = new Error('This YouTube video is Private.');
        e.code = 'YOUTUBE_PRIVATE';
        throw e;
      }
      if (err?.code && String(err.code).startsWith('YOUTUBE_')) throw err;
      const e = new Error(`Could not download YouTube audio: ${stderr.split('\n')[0] || 'unknown error'}`);
      e.code = 'YOUTUBE_AUDIO_ERROR';
      throw e;
    } finally {
      cleanupTemps();
    }
  })();

  _inflightAudioDownloads.set(key, job);
  try {
    return await job;
  } finally {
    _inflightAudioDownloads.delete(key);
  }
}
