import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const AUDIO_EXT_PRIORITY = ['.mp3', '.m4a', '.mp4', '.flac', '.wav', '.ogg', '.opus', '.webm', '.aac'];

export const MUSIC_MIME_BY_EXT = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.webm': 'audio/webm',
  '.aac': 'audio/aac',
};

export function getRootMusicDir() {
  return path.join(os.homedir(), 'Music');
}

export function resolveMusicFolderDir(customDir = '') {
  const explicit = String(customDir || process.env.LYRICSTAGE_MUSIC_DIR || '').trim();
  if (explicit) return path.resolve(explicit);
  return path.join(getRootMusicDir(), 'LyricStage');
}

export function sanitizeFilenameBase(raw, maxLen = 72) {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  if (!cleaned) return 'LyricStage_Track';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim().replace(/[. ]+$/, '') : cleaned;
}

export function buildMusicFilename(song, ext = '.mp3') {
  const cleanExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  const base = sanitizeFilenameBase(song?.title || 'LyricStage_Track', 68);
  const rawSuffix =
    song?.source === 'youtube'
      ? String(song.youtubeId || song.externalId || '').trim()
      : song?.source === 'suno'
        ? String(song.externalId || '').trim().slice(0, 8)
        : '';
  const suffix = rawSuffix.replace(/[^a-zA-Z0-9_-]/g, '');
  return suffix ? `${base} [${suffix}]${cleanExt}` : `${base}${cleanExt}`;
}

function normalizeMatchText(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Mirrors a cached audio file into the user's Music/LyricStage folder so every
 * downloaded/synced song is always available directly in Music as a real file.
 * When upgrading to `.mp3`, removes older `.m4a`/`.webm` mirror for the same track.
 */
export function mirrorAudioToMusicFolder(song, sourcePath, customDir = '') {
  if (!sourcePath || !fs.existsSync(sourcePath)) return null;
  const stat = fs.statSync(sourcePath);
  if (stat.size < 1024) return null;

  const targetDir = resolveMusicFolderDir(customDir);
  fs.mkdirSync(targetDir, { recursive: true });

  const ext = path.extname(sourcePath).toLowerCase() || '.mp3';
  const fileName = buildMusicFilename(song, ext);
  const destPath = path.join(targetDir, fileName);

  // If same file (already lives there), no-op
  if (path.resolve(sourcePath) === path.resolve(destPath)) {
    return { dir: targetDir, fileName, filePath: destPath, ext, sizeBytes: stat.size, copied: false };
  }

  let copied = false;
  const alreadySame =
    fs.existsSync(destPath) &&
    (() => {
      try {
        return fs.statSync(destPath).size === stat.size;
      } catch {
        return false;
      }
    })();

  if (!alreadySame) {
    const tmp = `${destPath}.${process.pid}.tmp`;
    fs.copyFileSync(sourcePath, tmp);
    fs.renameSync(tmp, destPath);
    copied = true;
  }

  // When mirroring `.mp3`, remove stale non-mp3 copies with the same track stem
  if (ext === '.mp3') {
    const stem = fileName.slice(0, -4).toLowerCase();
    try {
      for (const f of fs.readdirSync(targetDir)) {
        const fExt = path.extname(f).toLowerCase();
        if (fExt === '.mp3' || !MUSIC_MIME_BY_EXT[fExt]) continue;
        if (f.slice(0, -fExt.length).toLowerCase() === stem) {
          try {
            fs.unlinkSync(path.join(targetDir, f));
          } catch {
            // ignore locked file
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return { dir: targetDir, fileName, filePath: destPath, ext, sizeBytes: stat.size, copied };
}

function listAudioFilesInDir(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const out = [];
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!MUSIC_MIME_BY_EXT[ext]) continue;
      const fullPath = path.join(dir, ent.name);
      try {
        const st = fs.statSync(fullPath);
        if (st.size < 4096) continue;
        out.push({
          fileName: ent.name,
          fullPath,
          ext,
          sizeBytes: st.size,
          mimeType: MUSIC_MIME_BY_EXT[ext],
          mtimeMs: st.mtimeMs,
          stem: ent.name.slice(0, -ext.length),
          normStem: normalizeMatchText(ent.name.slice(0, -ext.length)),
        });
      } catch {
        // ignore unreadable file
      }
    }
  } catch {
    // ignore
  }
  return out;
}

/**
 * Looks inside Music/LyricStage/ (and Music/ root) to read an existing MP3/M4A/WAV
 * matching a song by `[youtubeId]` / `[externalId]` or exact normalized song title.
 */
export function findMatchingAudioInMusicFolder(song, customDir = '') {
  if (!song) return null;
  const primaryDir = resolveMusicFolderDir(customDir);
  const rootDir = getRootMusicDir();
  const dirs = [primaryDir];
  if (path.resolve(rootDir) !== path.resolve(primaryDir)) dirs.push(rootDir);

  const candidates = dirs.flatMap((d) => listAudioFilesInDir(d));
  if (candidates.length === 0) return null;

  const ytId = String(song.youtubeId || '').trim().toLowerCase();
  const extId = String(song.externalId || '').trim().toLowerCase();
  const extShort = extId.length >= 8 ? extId.slice(0, 8) : '';
  const normTitle = normalizeMatchText(song.title || '');

  const scored = [];
  for (const f of candidates) {
    const lowName = f.fileName.toLowerCase();
    let score = 0;
    if (ytId && lowName.includes(`[${ytId}]`)) score = 100;
    else if (extId && lowName.includes(extId)) score = 100;
    else if (extShort && lowName.includes(`[${extShort}]`)) score = 95;
    else if (normTitle && normTitle.length >= 3 && f.normStem === normTitle) score = 80;
    else if (normTitle && normTitle.length >= 6 && f.normStem.startsWith(`${normTitle} `) && !lowName.includes('heard')) {
      score = 50;
    }
    if (score <= 0) continue;
    // Prefer real MP3 and primary Music/LyricStage directory
    const extRank = AUDIO_EXT_PRIORITY.indexOf(f.ext);
    const extBonus = extRank >= 0 ? (AUDIO_EXT_PRIORITY.length - extRank) : 0;
    const dirBonus = path.resolve(path.dirname(f.fullPath)) === path.resolve(primaryDir) ? 4 : 0;
    scored.push({ file: f, total: score * 20 + extBonus * 2 + dirBonus });
  }

  if (scored.length === 0) return null;
  scored.sort((a, b) => b.total - a.total);
  return scored[0].file;
}

export function listAllMusicFolderFiles(customDir = '') {
  const primaryDir = resolveMusicFolderDir(customDir);
  const rootDir = getRootMusicDir();
  const files = [
    ...listAudioFilesInDir(primaryDir).map((f) => ({ ...f, folder: 'Music/LyricStage' })),
    ...(path.resolve(rootDir) !== path.resolve(primaryDir)
      ? listAudioFilesInDir(rootDir).map((f) => ({ ...f, folder: 'Music' }))
      : []),
  ];
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { primaryDir, rootDir, files };
}
