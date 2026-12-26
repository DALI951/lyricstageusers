import express from 'express';
import multer from 'multer';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  CLIENT_DIST_DIR,
  DATA_DIR,
  DEFAULT_PORT,
  ROOT_DIR,
  ensureDataDirs,
  readSettings,
  resolveAccountDirectoryUrl,
  resolveApiKey,
  resolveCloudToken,
  resolveDriveBackupToken,
  sanitizeSettingsForClient,
  writeSettings,
} from './lib/config.js';
import {
  changeAccountPassword,
  deleteRemoteAccount,
  loginAccount,
  logoutLocalAccount,
  pushAccountVaultToServer,
  registerAccount,
  syncAccountVaultFromServer,
} from './lib/auth-service.js';
import {
  analyzeLibraryHealth,
  createPlaylist,
  createSongId,
  deletePlaylist,
  deleteSong,
  ensureSongMediaDir,
  exportLibraryBackup,
  exportSongAss,
  exportSongEnhancedLrc,
  exportSongLrc,
  exportSongSrt,
  exportSongVtt,
  findSongByExternalId,
  getMediaFilePath,
  getRawDb,
  getSong,
  importLibraryBackup,
  isTrackCached,
  listPlaylists,
  listSongs,
  mergeSyncState,
  normalizeTrackMapForCache,
  recordSongPlay,
  searchLibraryLyrics,
  toggleSongInPlaylist,
  updatePlaylist,
  updateSong,
  upsertSong,
} from './lib/library-store.js';
import {
  buildAudioInventory,
  buildCloudSnapshot,
  buildDeviceSyncConfig,
  createEncryptedSetupCode,
  createPairingSession,
  ensurePrivateGitHubRepo,
  flushPendingCloudSync,
  getActivePairingSession,
  hydrateMissingRemoteMedia,
  listPairedDevices,
  pullEncryptedKeyVault,
  pushEncryptedKeyVault,
  redeemPairingCode,
  revokePairedDevice,
  scheduleAutoCloudSync,
  startCloudSyncLoop,
  stripSongForPortableSync,
  syncAllCloudBackends,
  syncWithGitHubCloud,
  verifyDeviceToken,
} from './lib/sync-service.js';
import {
  ensureSongAudioAsMp3AndMirror,
  exportAllSongsToMusicFolder,
  isDriveBackupConfigured,
  linkMissingAudioFromMusicFolder,
  syncWithDriveBackup,
  tryRecoverSongAudioFromStorage,
} from './lib/cloud-media-sync.js';
import {
  buildMusicFilename,
  listAllMusicFolderFiles,
  resolveMusicFolderDir,
} from './lib/music-folder.js';
import { parseSubtitleAuto } from './lib/subtitle-io.js';
import { resolveLocalTrackLyrics } from './lib/local-lyrics.js';
import {
  CURRENT_LYRICS_ENGINE_VERSION,
  RESCAN_MODES,
  RESCAN_SCOPES,
  appendAutoAlignOrigin,
  buildLyricsMeta,
  formatLyricsOriginLabel,
  inferLyricsOrigin,
  originFromDbSource,
  selectSongsForRescan,
} from './lib/lyrics-engine.js';
import {
  evaluateCaptionQuality,
  extractAudioVocalEnvelope,
  isSparseOrNonVocalCaptions,
  refineCuesWithAudioCadence,
} from './lib/vocal-cadence.js';
import {
  computeFileSha256,
  downloadFileResumable,
  readReadyUpdate,
  saveReadyUpdate,
} from './lib/update-downloader.js';
import {
  detectStemEngine,
  getStemJob,
  removeSongStemFiles,
  resolveCachedStems,
  separateSongStems,
} from './lib/stem-separator.js';
import { renderSongLyricVideo, VIDEO_ASPECTS } from './lib/video-exporter.js';
import { extractDisplayTags, parseLyricBlock } from './lib/lyric-block-parser.js';
import { clonePreset, hexToRgba, inferMood, listMoodPresets, MOOD_PRESETS } from './lib/mood-engine.js';
import { downloadRemoteAudioUrl, downloadSunoAssets, fetchSunoSong, isSunoUrl, isValidRawAudioBuffer } from './lib/suno-extractor.js';
import {
  downloadYouTubeAudio,
  downloadYouTubeThumbnail,
  findFfmpegBinary,
  inspectYouTubeVideo,
  isYouTubeUrl,
} from './lib/youtube-extractor.js';
import {
  analyzeSongInsights,
  designMoodTheme,
  generateNotesWithAi,
  syncLyricsWithAudio,
  testApiKey,
  transcribeYouTubeAudio,
  transformLyrics,
} from './lib/gemini-service.js';

const execFileAsync = promisify(execFile);
// Single source of truth: package.json. A hardcoded string here meant the app
// reported itself as 2.3.0 forever and kept nagging "update to 2.4.1" while
// already running 2.4.1 (fixed 2026-12-08).
const APP_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    return String(pkg.version || '').trim() || '0.0.0';
  } catch {
    return process.env.LYRICSTAGE_VERSION || '0.0.0';
  }
})();
const GITHUB_REPO = 'DALI951/lyricstageusers';
const DISCOVERY_PORT = 4786;
const DISCOVERY_MAGIC = 'LYRICSTAGE_DISCOVER_V1';
let _updateCache = { at: 0, data: null };
const _sseClients = new Set();
const _activeAiSongJobs = new Set();
let _latestRemoteState = null;

function buildAiSyncSongPatch(song, result, { keepExistingTracksIfSame = true } = {}) {
  const cues = Array.isArray(result?.cues) ? result.cues : [];
  const noteCues = Array.isArray(result?.noteCues) ? result.noteCues : [];
  const isInstrumental = Boolean(result?.isInstrumental) || (cues.length === 0 && noteCues.length > 0);
  const sameTexts =
    keepExistingTracksIfSame &&
    Array.isArray(song?.cues) &&
    song.cues.length === cues.length &&
    song.cues.every((c, i) => String(c?.text || '').trim() === String(cues[i]?.text || '').trim());

  const timingSource = isInstrumental
    ? 'ai-instrumental'
    : result?.timingSource || (cues.length > 0 ? 'ai-line' : 'none');
  const origin = isInstrumental
    ? 'ai:instrumental'
    : timingSource === 'ai-word'
      ? 'ai:word'
      : timingSource === 'ai-youtube'
        ? 'ai:youtube'
        : 'ai:line';

  const patch = {
    cues,
    rawLyrics: cues.length > 0 ? cues.map((c) => c.text).join('\n') : '',
    tracks: sameTexts ? { ...(song?.tracks || {}) } : {},
    isInstrumental,
    timingSource,
    ...buildLyricsMeta({ origin }),
    syncConfidence: typeof result?.confidence === 'number' ? result.confidence : 0.88,
    syncModel: result?.modelUsed || '',
    syncOffsetMs: 0,
  };
  if (noteCues.length > 0) {
    patch.noteCues = noteCues;
    patch.notesModel = result?.modelUsed || '';
    patch.notesUpdatedAt = Date.now();
  }
  if (result?.musicalKey) patch.musicalKey = result.musicalKey;
  if (result?.bpm && Number.isFinite(Number(result.bpm))) patch.bpm = Math.round(Number(result.bpm));
  if (result?.sourceLanguage && result.sourceLanguage !== 'auto') {
    patch.sourceLanguage = result.sourceLanguage;
  }
  return patch;
}
let _lanListening = false;
let _udpDiscoverySocket = null;

function isLanModeEnabled() {
  return process.env.LYRICSTAGE_LAN !== '0';
}

function isPrivateIpv4(addr) {
  return (
    /^10\./.test(addr) ||
    /^192\.168\./.test(addr) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(addr)
  );
}

const VIRTUAL_IFACE_RE = /(?:vethernet|wsl|hyper-v|docker|vmware|virtualbox|vbox|npcap|bluetooth|loopback|isatap|teredo)/i;
const WIFI_IFACE_RE = /(?:wi-?fi|wlan|wireless|airport)/i;
const ETHERNET_IFACE_RE = /(?:ethernet|eth\d|en\d|lan|local area)/i;

export function rankLanInterfaces(ifacesMap, port = DEFAULT_PORT) {
  const items = [];
  for (const [name, list] of Object.entries(ifacesMap || {})) {
    for (const info of list || []) {
      if (!info || (info.family !== 'IPv4' && info.family !== 4) || info.internal) continue;
      const addr = String(info.address || '').trim();
      if (!addr || addr.startsWith('127.') || addr.startsWith('169.254.')) continue;
      const isVirtual = VIRTUAL_IFACE_RE.test(name);
      const isWifi = !isVirtual && WIFI_IFACE_RE.test(name);
      const isEth = !isVirtual && ETHERNET_IFACE_RE.test(name);
      const priv = isPrivateIpv4(addr);
      let rank = 40;
      let kind = 'other';
      if (isVirtual) {
        rank = 85;
        kind = 'virtual';
      } else if (isWifi && priv) {
        rank = 0;
        kind = 'wifi';
      } else if (isWifi) {
        rank = 5;
        kind = 'wifi';
      } else if (isEth && priv) {
        rank = 12;
        kind = 'ethernet';
      } else if (priv) {
        rank = 20;
        kind = 'private';
      }
      items.push({ name, address: addr, url: `http://${addr}:${port}`, kind, rank });
    }
  }
  items.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
  const nonVirtual = items.filter((i) => i.kind !== 'virtual');
  const chosen = nonVirtual.length > 0 ? nonVirtual : items;
  return chosen.map(({ name, address, url, kind }) => ({ name, address, url, kind }));
}

function getLanInterfaces(port) {
  return rankLanInterfaces(os.networkInterfaces(), port);
}

function getLanAddresses(port) {
  return getLanInterfaces(port).map((i) => i.url);
}

function startUdpDiscoveryResponder(port) {
  if (_udpDiscoverySocket) return _udpDiscoverySocket;
  try {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', () => {
      // Non-fatal if another instance holds UDP 4786
    });
    sock.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8').trim();
      if (!text.startsWith(DISCOVERY_MAGIC)) return;
      const st = readSettings();
      const interfaces = getLanInterfaces(port);
      const reply = Buffer.from(
        JSON.stringify({
          app: 'LyricStage',
          version: APP_VERSION,
          deviceName: st.syncDeviceName || os.hostname() || 'LyricStage PC',
          port,
          lanUrls: interfaces.map((i) => i.url),
          lanInterfaces: interfaces,
          pairingActive: Boolean(getActivePairingSession()),
        }),
        'utf8'
      );
      sock.send(reply, rinfo.port, rinfo.address, () => {});
    });
    sock.bind(DISCOVERY_PORT, '0.0.0.0', () => {
      try {
        sock.setBroadcast(true);
      } catch {
        // ignore
      }
    });
    _udpDiscoverySocket = sock;
    return sock;
  } catch {
    return null;
  }
}

function compareSemver(a, b) {
  const parse = (s) =>
    String(s || '0')
      .replace(/^v/i, '')
      .split(/[-+]/)[0]
      .split('.')
      .map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(3, pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function broadcastSse(event, payload) {
  const chunk = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of _sseClients) {
    try {
      res.write(chunk);
    } catch {
      _sseClients.delete(res);
    }
  }
}

ensureDataDirs();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16mb' }));

// Restricted CORS for local app, LAN devices, mobile WebViews, and the LyricStage Chrome/Edge browser extension
app.use((req, res, next) => {
  const origin = String(req.headers.origin || '');
  if (
    !origin ||
    origin === 'null' ||
    /^(?:chrome|edge|moz)-extension:\/\//i.test(origin) ||
    /^https?:\/\/(?:127\.0\.0\.1|localhost|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::\d+)?$/i.test(origin)
  ) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-LyricStage-Token, Authorization');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

function isLocalRequest(req) {
  const ip = String(req.ip || req.socket?.remoteAddress || '');
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function requireLocalOnly(req, res, next) {
  if (!isLocalRequest(req)) {
    return res.status(403).json({ error: 'This admin action is only allowed directly on the PC.' });
  }
  next();
}

function requireSyncAuth(req, res, next) {
  if (isLocalRequest(req)) return next();
  const authHeader = String(req.headers.authorization || '').trim();
  const bearerTok = /^Bearer\s+(.+)$/i.test(authHeader) ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';
  const tok = req.headers['x-lyricstage-token'] || bearerTok || req.query?.token || '';
  const device = verifyDeviceToken(tok);
  if (!device) {
    return res.status(401).json({
      code: 'SYNC_UNAUTHORIZED',
      error: 'Device not paired. Enter the 6-digit pairing code shown in PC Settings.',
    });
  }
  req.syncDevice = device;
  next();
}

function notifyLibrarySynced(info = {}) {
  broadcastSse('library_changed', { reason: info.type || 'sync', ts: Date.now(), ...info });
}

// Automatically schedule private GitHub cloud sync after every library mutation.
// Expensive AI generations, imports, and deletes push nearly immediately (300ms);
// lightweight edits (play counts, favorites, offset tweaks) coalesce over 1.5s.
app.use((req, res, next) => {
  res.on('finish', () => {
    if (res.locals?.skipAutoSync) return;
    if (
      res.statusCode >= 200 &&
      res.statusCode < 300 &&
      ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) &&
      !req.path.endsWith('/preview') &&
      (req.path.startsWith('/api/songs') ||
        req.path.startsWith('/api/playlists') ||
        req.path === '/api/library/restore' ||
        req.path === '/api/extension/send')
    ) {
      const isUrgent =
        req.method === 'DELETE' ||
        /\/(?:transform|sync|rescan-lyrics|auto-align|insights|mood\/ai|import|import-subtitles|restore|send|download-audio)(?:\/|$)/i.test(
          req.path
        );
      scheduleAutoCloudSync(notifyLibrarySynced, isUrgent ? 300 : 1500);
    }
  });
  next();
});

// Upload middleware (in-memory up to 45 MB for local audio + cover uploads)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 45 * 1024 * 1024 },
});

const MIME_BY_EXT = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.webm': 'audio/webm',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function sanitizeExt(originalName, fallbackExt, allowedSet) {
  const ext = path.extname(String(originalName || '')).toLowerCase();
  return allowedSet.has(ext) ? ext : fallbackExt;
}

const ALLOWED_AUDIO_EXTS = new Set(['.mp3', '.m4a', '.mp4', '.wav', '.ogg', '.opus', '.webm', '.flac', '.aac']);
const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

function removeMatchingPrefix(dir, prefix) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(prefix + '.')) {
      try {
        fs.unlinkSync(path.join(dir, name));
      } catch {
        // ignore
      }
    }
  }
}

function saveUploadedBuffer(mediaDir, prefix, fileObj, fallbackExt, allowedExts) {
  fs.mkdirSync(mediaDir, { recursive: true });
  removeMatchingPrefix(mediaDir, prefix);
  const ext = sanitizeExt(fileObj.originalname, fallbackExt, allowedExts);
  const fileName = `${prefix}${ext}`;
  const fullPath = path.join(mediaDir, fileName);
  fs.writeFileSync(fullPath, fileObj.buffer);
  return {
    fileName,
    filePath: fullPath,
    mimeType: MIME_BY_EXT[ext] || fileObj.mimetype || 'application/octet-stream',
    sizeBytes: fileObj.buffer.byteLength,
  };
}

function mediaUrl(songId, fileName) {
  return fileName ? `/api/media/${encodeURIComponent(songId)}/${encodeURIComponent(fileName)}` : '';
}

function safeDownloadFilename(title, ext) {
  const base = String(title || 'lyrics')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 70) || 'lyrics';
  return `${base}.${ext}`;
}

// ---------------------------------------------------------------------------
// Health & Settings
// ---------------------------------------------------------------------------

app.get('/api/health', (_req, res) => {
  const st = readSettings();
  res.json({
    ok: true,
    app: 'LyricStage',
    version: APP_VERSION,
    hasApiKey: Boolean(resolveApiKey()),
    songCount: listSongs().length,
    cloudSyncEnabled: Boolean(st.cloudSyncEnabled && st.cloudSyncRepo && resolveCloudToken()),
    cloudSyncRepo: st.cloudSyncRepo || '',
    deviceName: st.syncDeviceName || 'LyricStage PC',
  });
});

app.get('/api/network-info', (_req, res) => {
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  const lanEnabled = _lanListening || isLanModeEnabled();
  const interfaces = getLanInterfaces(port);
  res.json({
    port,
    discoveryPort: DISCOVERY_PORT,
    hostMode: lanEnabled ? '0.0.0.0' : '127.0.0.1',
    lanEnabled,
    localUrl: `http://127.0.0.1:${port}`,
    lanUrls: interfaces.map((i) => i.url),
    lanInterfaces: interfaces,
    tvLocalUrl: `http://127.0.0.1:${port}/tv`,
    tvLanUrls: interfaces.map((i) => `${i.url}/tv`),
    sseClients: _sseClients.size,
    hasFfmpeg: Boolean(findFfmpegBinary()),
  });
});

/**
 * How this copy of LyricStage is running on Windows, which decides the only
 * update asset that can actually replace it:
 * - 'installed': Electron NSIS install -> Setup exe (upgrade in place, data in %APPDATA%).
 * - 'portable' : electron-builder portable exe -> new portable exe copied over the old file.
 * - 'source'   : plain `node server/index.js` source layout -> legacy ZIP (data/ next to it).
 * Launching the Setup exe from a source-layout install used to install a
 * second, separate app whose %APPDATA% library was empty.
 */
export function detectWindowsRuntime(env = process.env, versions = process.versions) {
  if (env.PORTABLE_EXECUTABLE_FILE) return 'portable';
  if (versions?.electron) return 'installed';
  return 'source';
}

export function pickWindowsReleaseAsset(assets, runtime) {
  const list = Array.isArray(assets) ? assets : [];
  const setup = list.find((a) => /^LyricStage-Setup-.*\.exe$/i.test(a?.name || ''));
  const portableExe = list.find((a) => /^LyricStage-Portable-.*\.exe$/i.test(a?.name || ''));
  const portableZip = list.find((a) => /^lyricstage-windows-portable\.zip$/i.test(a?.name || ''));
  const anyWin = list.find((a) => /windows|lyricstage/i.test(a?.name || '') && /\.(zip|exe)$/i.test(a?.name || '') && !/extension|android|apk|source/i.test(a?.name || ''));
  const kindOf = (a) =>
    !a ? 'none' : a === setup ? 'setup-exe' : a === portableExe ? 'portable-exe' : a === portableZip ? 'zip' : 'file';
  let asset;
  if (runtime === 'source') asset = portableZip || null;
  else if (runtime === 'portable') asset = portableExe || setup || null;
  else if (runtime === 'installed') asset = setup || portableExe || null;
  // No runtime given: prefer Setup installer, then portable exe, then zip.
  else asset = setup || portableExe || portableZip || anyWin || null;
  return { asset, kind: kindOf(asset) };
}

async function fetchLatestGitHubRelease() {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `LyricStage/${APP_VERSION}`,
  };
  let r = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
    headers,
    signal: AbortSignal.timeout(10000),
  });
  if (r.status === 404) {
    const lr = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=5`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (lr.ok) {
      const list = await lr.json();
      const pub = Array.isArray(list) ? list.find((x) => x && !x.draft && !x.prerelease) : null;
      if (pub) return { status: 200, release: pub };
    }
    return { status: 404, release: null };
  }
  if (!r.ok) return { status: r.status, release: null };
  return { status: 200, release: await r.json() };
}

const UPDATES_DIR = path.join(DATA_DIR, 'updates');
let _updateDownloadState = { status: 'idle' };
let _updateDownloadPromise = null;

function getEffectiveUpdateDownloadState() {
  if (
    _updateDownloadState.status === 'downloading' ||
    _updateDownloadState.status === 'waiting_network' ||
    _updateDownloadState.status === 'verifying'
  ) {
    return _updateDownloadState;
  }
  const ready = readReadyUpdate(UPDATES_DIR, APP_VERSION);
  if (ready) return ready;
  return _updateDownloadState.status === 'ready' ? { status: 'idle' } : _updateDownloadState;
}

function publishPcUpdateState(next) {
  _updateDownloadState = { ...next, ts: Date.now() };
  broadcastSse('update_progress', _updateDownloadState);
}

async function verifyAssetSha256(filePath, checksumUrl, assetName) {
  if (!checksumUrl || !assetName) return { verified: false, mismatch: false };
  try {
    const sr = await fetch(checksumUrl, {
      redirect: 'follow',
      headers: { 'User-Agent': `LyricStage-Updater/${APP_VERSION}` },
      signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    if (!sr?.ok) return { verified: false, mismatch: false };
    const txt = await sr.text();
    const line = txt
      .split(/\r?\n/)
      .find((l) => l.trim().endsWith(` ${assetName}`) || l.trim().endsWith(`*${assetName}`));
    if (!line) return { verified: false, mismatch: false };
    const expected = line.trim().split(/\s+/)[0].toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) return { verified: false, mismatch: false };
    const actual = await computeFileSha256(filePath);
    if (expected !== actual) return { verified: false, mismatch: true };
    return { verified: true, mismatch: false };
  } catch {
    return { verified: false, mismatch: false };
  }
}

function startBackgroundPcUpdateDownload(info) {
  if (
    !info?.hasUpdate ||
    !info?.canSelfInstall ||
    !info?.downloadUrl ||
    !info?.assetName
  ) {
    return null;
  }
  const existingReady = readReadyUpdate(UPDATES_DIR, APP_VERSION);
  if (existingReady && compareSemver(existingReady.tag, info.latestTag) >= 0) {
    publishPcUpdateState(existingReady);
    try {
      globalThis.__lyricstageOnUpdateReady?.(existingReady);
    } catch {
      // ignore
    }
    return Promise.resolve(existingReady);
  }
  if (_updateDownloadPromise && _updateDownloadState.tag === info.latestTag) {
    return _updateDownloadPromise;
  }

  const destPath = path.join(UPDATES_DIR, path.basename(info.assetName));
  _updateDownloadPromise = (async () => {
    try {
      publishPcUpdateState({
        status: 'downloading',
        tag: info.latestTag,
        assetName: info.assetName,
        progress: 0.02,
        bytesDownloaded: 0,
        totalBytes: info.assetSizeBytes || 0,
        label: `Downloading ${info.latestTag} in background…`,
      });
      const dl = await downloadFileResumable({
        url: info.downloadUrl,
        destPath,
        expectedSize: info.assetSizeBytes || 0,
        userAgent: `LyricStage-Updater/${APP_VERSION}`,
        maxAttempts: 18,
        onProgress: (p) => {
          const pct = Math.round((p.progress || 0) * 100);
          const mb = ((p.bytesDownloaded || 0) / (1024 * 1024)).toFixed(1);
          const label =
            p.status === 'waiting_network'
              ? `Network changed — saved ${pct}% (${mb} MB), resuming ${info.latestTag}…`
              : `Downloading ${info.latestTag} · ${pct}% (${mb} MB)`;
          publishPcUpdateState({
            status: p.status,
            tag: info.latestTag,
            assetName: info.assetName,
            progress: p.progress || 0,
            bytesDownloaded: p.bytesDownloaded || 0,
            totalBytes: p.totalBytes || info.assetSizeBytes || 0,
            label,
          });
        },
      });
      publishPcUpdateState({
        status: 'verifying',
        tag: info.latestTag,
        assetName: info.assetName,
        progress: 0.98,
        bytesDownloaded: dl.sizeBytes,
        totalBytes: dl.sizeBytes,
        label: `Verifying ${info.latestTag} checksum…`,
      });
      const chk = await verifyAssetSha256(dl.filePath, info.checksumUrl, info.assetName);
      if (chk.mismatch) {
        try {
          fs.unlinkSync(dl.filePath);
        } catch {
          // ignore
        }
        publishPcUpdateState({
          status: 'error',
          tag: info.latestTag,
          label: 'SHA-256 verification failed — aborted safely.',
          error: 'SHA-256 mismatch',
        });
        return null;
      }
      const readyMeta = {
        status: 'ready',
        tag: info.latestTag,
        assetName: info.assetName,
        assetKind: info.assetKind || 'setup-exe',
        filePath: dl.filePath,
        verifiedSha256: chk.verified,
        bytesDownloaded: dl.sizeBytes,
        totalBytes: dl.sizeBytes,
        progress: 1,
        label: `Update ${info.latestTag} downloaded & ready — click Install Update`,
        releaseUrl: info.releaseUrl || '',
      };
      saveReadyUpdate(UPDATES_DIR, readyMeta);
      publishPcUpdateState(readyMeta);
      try {
        globalThis.__lyricstageOnUpdateReady?.(readyMeta);
      } catch {
        // ignore
      }
      return readyMeta;
    } catch (err) {
      publishPcUpdateState({
        status: 'error',
        tag: info.latestTag,
        label: `Download paused (${err?.message || 'network'}) — click Install to resume`,
        error: err?.message || 'Download interrupted',
      });
      return null;
    } finally {
      _updateDownloadPromise = null;
    }
  })();

  return _updateDownloadPromise;
}

app.get('/api/update/status', (_req, res) => {
  res.json({ ok: true, state: getEffectiveUpdateDownloadState() });
});

app.get('/api/update/check', async (req, res) => {
  const force = req.query.force === '1';
  const dlState = getEffectiveUpdateDownloadState();
  if (!force && _updateCache.data && Date.now() - _updateCache.at < 30 * 60 * 1000) {
    return res.json({ ..._updateCache.data, downloadState: dlState });
  }
  try {
    const { status, release: j } = await fetchLatestGitHubRelease();
    if (status === 404 || !j) {
      if (status !== 404) {
        if (dlState.status === 'ready') {
          return res.json({
            ok: true,
            currentVersion: APP_VERSION,
            latestTag: dlState.tag,
            hasUpdate: true,
            canSelfInstall: process.platform === 'win32' && !fs.existsSync(path.join(ROOT_DIR, '.git')),
            assetName: dlState.assetName,
            releaseUrl: dlState.releaseUrl || `https://github.com/${GITHUB_REPO}/releases`,
            downloadState: dlState,
          });
        }
        return res.status(502).json({ ok: false, error: `GitHub returned HTTP ${status}`, downloadState: dlState });
      }
      const data = {
        ok: true,
        currentVersion: APP_VERSION,
        latestTag: `v${APP_VERSION}`,
        hasUpdate: false,
        releaseUrl: `https://github.com/${GITHUB_REPO}/releases`,
        downloadUrl: '',
        apkUrl: '',
        checksumUrl: '',
        notes: '',
      };
      _updateCache = { at: Date.now(), data };
      return res.json({ ...data, downloadState: dlState });
    }
    const tag = String(j.tag_name || `v${APP_VERSION}`);
    const assets = Array.isArray(j.assets) ? j.assets : [];
    const winPick = pickWindowsReleaseAsset(assets, detectWindowsRuntime());
    const winAsset = winPick.asset;
    const apkAsset =
      assets.find((a) => /^lyricstage-android\.apk$/i.test(a?.name || '')) ||
      assets.find((a) => /\.apk$/i.test(a?.name || '')) ||
      null;
    const sumAsset = assets.find((a) => /^SHA256SUMS\.txt$/i.test(a?.name || '')) || null;
    const isGitDevRepo = fs.existsSync(path.join(ROOT_DIR, '.git'));
    const data = {
      ok: true,
      currentVersion: APP_VERSION,
      latestTag: tag,
      hasUpdate: compareSemver(tag, APP_VERSION) > 0,
      releaseUrl: j.html_url || `https://github.com/${GITHUB_REPO}/releases`,
      downloadUrl: winAsset?.browser_download_url || j.html_url || '',
      assetName: winAsset?.name || '',
      assetKind: winPick.kind,
      assetSizeBytes: Number(winAsset?.size) || 0,
      apkUrl: apkAsset?.browser_download_url || '',
      checksumUrl: sumAsset?.browser_download_url || '',
      canSelfInstall: process.platform === 'win32' && Boolean(winAsset?.browser_download_url) && !isGitDevRepo,
      isGitDevRepo,
      publishedAt: j.published_at || '',
      notes: String(j.body || '').slice(0, 1500),
    };
    _updateCache = { at: Date.now(), data };
    if (data.hasUpdate && data.canSelfInstall) {
      startBackgroundPcUpdateDownload(data);
    }
    return res.json({ ...data, downloadState: getEffectiveUpdateDownloadState() });
  } catch (err) {
    if (dlState.status === 'ready') {
      return res.json({
        ok: true,
        currentVersion: APP_VERSION,
        latestTag: dlState.tag,
        hasUpdate: true,
        canSelfInstall: process.platform === 'win32' && !fs.existsSync(path.join(ROOT_DIR, '.git')),
        assetName: dlState.assetName,
        releaseUrl: dlState.releaseUrl || `https://github.com/${GITHUB_REPO}/releases`,
        downloadState: dlState,
      });
    }
    return res.json({
      ok: false,
      currentVersion: APP_VERSION,
      latestTag: `v${APP_VERSION}`,
      hasUpdate: false,
      error: err?.message || 'Could not reach GitHub.',
      downloadState: dlState,
    });
  }
});

// One-click Windows self-updater (resumable HTTP Range download, SHA-256 verify, preserves %APPDATA%\LyricStage).
// If the installer was already downloaded in the background, launches immediately!
app.post('/api/update/install', requireLocalOnly, async (req, res) => {
  res.locals.skipAutoSync = true;
  if (process.platform !== 'win32') {
    return res.status(400).json({ error: 'In-app self-update is supported on Windows only. Download the latest release from GitHub.' });
  }
  if (fs.existsSync(path.join(ROOT_DIR, '.git')) && !req.body?.allowDevRepo) {
    return res.status(400).json({
      error: 'Running inside a Git developer checkout — use git pull instead (or update your installed/portable build).',
    });
  }
  try {
    const runtime = detectWindowsRuntime();
    const force = Boolean(req.body?.force);
    const cachedReady = !force ? readReadyUpdate(UPDATES_DIR, APP_VERSION) : null;

    let tag = cachedReady?.tag || '';
    let winAsset = null;
    let winPickKind = cachedReady?.assetKind || 'setup-exe';
    let downloadPath = cachedReady?.filePath || '';
    let verifiedSha256 = Boolean(cachedReady?.verifiedSha256);
    let releaseUrl = cachedReady?.releaseUrl || `https://github.com/${GITHUB_REPO}/releases`;

    if (!cachedReady || !fs.existsSync(cachedReady.filePath)) {
      const { status, release: j } = await fetchLatestGitHubRelease();
      if (status !== 200 || !j) {
        return res.status(502).json({ error: `Could not fetch release info (HTTP ${status}).` });
      }
      tag = String(j.tag_name || `v${APP_VERSION}`);
      releaseUrl = j.html_url || releaseUrl;
      if (!force && compareSemver(tag, APP_VERSION) <= 0) {
        return res.json({ ok: true, alreadyLatest: true, message: `Already running latest release (${tag}).` });
      }
      const assets = Array.isArray(j.assets) ? j.assets : [];
      const winPick = pickWindowsReleaseAsset(assets, runtime);
      winAsset = winPick.asset;
      winPickKind = winPick.kind;
      if (!winAsset?.browser_download_url) {
        return res.status(404).json({ error: `Release ${tag} has no Windows install asset. Open the release page to download manually.`, releaseUrl });
      }

      const isExe = /\.exe$/i.test(String(winAsset.name || ''));
      downloadPath = path.join(UPDATES_DIR, isExe ? path.basename(String(winAsset.name)) : 'update.zip');

      const dl = await downloadFileResumable({
        url: winAsset.browser_download_url,
        destPath: downloadPath,
        expectedSize: Number(winAsset.size) || 0,
        userAgent: `LyricStage-Updater/${APP_VERSION}`,
        maxAttempts: 12,
        onProgress: (p) => {
          const pct = Math.round((p.progress || 0) * 100);
          publishPcUpdateState({
            status: p.status,
            tag,
            assetName: winAsset.name,
            progress: p.progress || 0,
            bytesDownloaded: p.bytesDownloaded || 0,
            totalBytes: p.totalBytes || Number(winAsset.size) || 0,
            label: p.status === 'waiting_network' ? `Network changed — resuming ${tag} (${pct}%)…` : `Downloading ${tag} · ${pct}%`,
          });
        },
      });

      const sumAsset = assets.find((a) => /^SHA256SUMS\.txt$/i.test(a?.name || ''));
      const chk = await verifyAssetSha256(dl.filePath, sumAsset?.browser_download_url || '', winAsset.name);
      if (chk.mismatch) {
        try { fs.unlinkSync(dl.filePath); } catch {}
        return res.status(502).json({ error: 'SHA-256 verification failed for update - aborted safely.' });
      }
      verifiedSha256 = chk.verified;
      saveReadyUpdate(UPDATES_DIR, {
        tag,
        assetName: winAsset.name,
        assetKind: winPickKind,
        filePath: dl.filePath,
        verifiedSha256,
        releaseUrl,
      });
    }

    const assetName = winAsset?.name || cachedReady?.assetName || path.basename(downloadPath);
    const isExe = /\.exe$/i.test(String(assetName));
    const stageDir = path.join(os.tmpdir(), `lyricstage-upd-stage-${Date.now()}`);
    fs.mkdirSync(stageDir, { recursive: true });

    if (isExe && winPickKind === 'portable-exe' && runtime === 'portable') {
      const target = String(process.env.PORTABLE_EXECUTABLE_FILE);
      const esc3 = (x) => String(x).replace(/'/g, "''");
      const psPortable = path.join(stageDir, 'apply-portable-update.ps1');
      fs.writeFileSync(
        psPortable,
        [
          "$ErrorActionPreference = 'SilentlyContinue'",
          `$targetPid = ${process.pid}`,
          "for ($i = 0; $i -lt 80; $i++) {",
          "  if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }",
          "  Start-Sleep -Milliseconds 250",
          "}",
          "for ($i = 0; $i -lt 20; $i++) {",
          `  try { Copy-Item -LiteralPath '${esc3(downloadPath)}' -Destination '${esc3(target)}' -Force -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 500 }`,
          "}",
          `Start-Process -FilePath '${esc3(target)}'`,
          "Start-Sleep -Seconds 3",
          `Remove-Item -LiteralPath '${esc3(stageDir)}' -Recurse -Force`,
        ].join('\r\n'),
        'utf8'
      );
      spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', psPortable], {
        detached: true,
        stdio: 'ignore',
      }).unref();
      res.json({
        ok: true,
        restarting: true,
        latestTag: tag,
        assetName,
        verifiedSha256,
        message: `Updating your portable LyricStage to ${tag} — it will reopen by itself in a few seconds.`,
      });
      setTimeout(() => {
        flushPendingCloudSync().catch(() => {}).finally(() => process.exit(0));
      }, 1500);
      return;
    }

    if (isExe) {
      const isSetup = /Setup/i.test(String(assetName));
      const child = spawn(downloadPath, [], { detached: true, stdio: 'ignore', cwd: path.dirname(downloadPath) });
      child.unref();
      res.json({
        ok: true,
        restarting: isSetup,
        latestTag: tag,
        assetName,
        verifiedSha256,
        message: isSetup
          ? `Launching ${tag} installer (your library & settings are preserved). Finish the installer, then reopen LyricStage.`
          : `Launched ${tag} (${assetName}) — you can close this window.`,
      });
      setTimeout(() => {
        flushPendingCloudSync().catch(() => {}).finally(() => {
          process.exit(0);
        });
      }, 1500);
      return;
    }

    // Legacy ZIP (portable source layout)
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${downloadPath.replace(/'/g, "''")}' -DestinationPath '${stageDir.replace(/'/g, "''")}' -Force`,
      ],
      { timeout: 120000 }
    );

    if (!fs.existsSync(path.join(stageDir, 'server', 'index.js'))) {
      fs.rmSync(stageDir, { recursive: true, force: true });
      return res.status(502).json({ error: 'Update archive is missing server/index.js — aborted safely. Download the installer from the release page instead.', releaseUrl });
    }

    const psScript = path.join(stageDir, 'apply-update.ps1');
    const port = Number(process.env.PORT) || DEFAULT_PORT;
    const esc2 = (x) => String(x).replace(/'/g, "''");
    const scriptBody = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$targetPid = ${process.pid}`,
      `$stage = '${esc2(stageDir)}'`,
      `$dest = '${esc2(ROOT_DIR)}'`,
      "for ($i = 0; $i -lt 40; $i++) {",
      "  if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }",
      "  Start-Sleep -Milliseconds 250",
      "}",
      "foreach ($dir in @('server','scripts','extension','cloud','node_modules')) {",
      "  $srcD = Join-Path $stage $dir",
      "  if (Test-Path $srcD) {",
      "    $dstD = Join-Path $dest $dir",
      "    New-Item -ItemType Directory -Force -Path $dstD | Out-Null",
      "    robocopy $srcD $dstD /MIR /R:3 /W:1 /NFL /NDL /NJH /NJS | Out-Null",
      "  }",
      "}",
      "$srcDist = Join-Path $stage 'client\\dist'",
      "if (Test-Path $srcDist) {",
      "  $dstDist = Join-Path $dest 'client\\dist'",
      "  New-Item -ItemType Directory -Force -Path $dstDist | Out-Null",
      "  robocopy $srcDist $dstDist /MIR /R:3 /W:1 /NFL /NDL /NJH /NJS | Out-Null",
      "}",
      "Get-ChildItem -LiteralPath $stage -File | ForEach-Object {",
      "  Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $dest $_.Name) -Force",
      "}",
      `$env:PORT = '${port}'`,
      `Start-Process -FilePath '${esc2(process.execPath)}' -ArgumentList @((Join-Path $dest 'server\\index.js')) -WorkingDirectory $dest -WindowStyle Hidden`,
      "Start-Sleep -Seconds 2",
      `Remove-Item -LiteralPath '${esc2(stageDir)}' -Recurse -Force`,
    ].join('\r\n');
    fs.writeFileSync(psScript, scriptBody, 'utf8');

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', psScript],
      { detached: true, stdio: 'ignore' }
    );
    child.unref();

    res.json({
      ok: true,
      restarting: true,
      latestTag: tag,
      assetName,
      verifiedSha256,
      message: `Installing ${tag} (your data/ folder is preserved). Reloading in a few seconds…`,
    });

    setTimeout(() => {
      flushPendingCloudSync().catch(() => {}).finally(() => process.exit(0));
    }, 650);
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Could not install update.', releaseUrl: `https://github.com/${GITHUB_REPO}/releases` });
  }
});

// Live LAN / Phone Companion Remote Sync (Server-Sent Events)
app.get('/api/remote/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  _sseClients.add(res);
  if (_latestRemoteState) {
    res.write(`event: state\ndata: ${JSON.stringify(_latestRemoteState)}\n\n`);
  }
  const keepAlive = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { clearInterval(keepAlive); }
  }, 20000);
  req.on('close', () => {
    clearInterval(keepAlive);
    _sseClients.delete(res);
  });
});

app.get('/api/remote/state', (_req, res) => {
  res.json({ ok: true, state: _latestRemoteState });
});

app.post('/api/remote/state', (req, res) => {
  _latestRemoteState = { ...(req.body || {}), ts: Date.now() };
  broadcastSse('state', _latestRemoteState);
  res.json({ ok: true });
});

app.post('/api/remote/command', (req, res) => {
  const cmd = req.body || {};
  if (!cmd.command) return res.status(400).json({ error: 'Missing command.' });
  broadcastSse('command', { ...cmd, ts: Date.now() });
  res.json({ ok: true });
});

app.get('/api/moods', (_req, res) => {
  res.json({ moods: listMoodPresets() });
});

app.get('/api/settings', (_req, res) => {
  res.json(sanitizeSettingsForClient(readSettings()));
});

app.put('/api/settings', requireLocalOnly, (req, res) => {
  const updated = writeSettings(req.body || {});
  if (updated.accountSessionToken && updated.accountVaultKeyB64) {
    pushAccountVaultToServer().catch(() => {});
  }
  res.json(sanitizeSettingsForClient(updated));
});

app.post('/api/settings/test-key', requireLocalOnly, async (req, res) => {
  const key = resolveApiKey(req.body?.apiKey);
  const model = req.body?.model || readSettings().model;
  const result = await testApiKey(key, model);
  res.json(result);
});

// ---------------------------------------------------------------------------
// Direct Browser Extension Setup (Windows Chrome / Edge / Brave / Opera / Vivaldi)
// ---------------------------------------------------------------------------

function resolveExtensionInstallerPaths() {
  const resourcesPath = process.resourcesPath || '';
  const scriptCandidates = [
    resourcesPath ? path.join(resourcesPath, 'scripts', 'install-extension.ps1') : '',
    path.join(ROOT_DIR, 'desktop', 'install-extension.ps1'),
  ].filter(Boolean);
  const scriptPath = scriptCandidates.find((p) => fs.existsSync(p)) || null;

  const sourceCandidates = [
    resourcesPath ? path.join(resourcesPath, 'extension') : '',
    path.join(ROOT_DIR, 'extension'),
  ].filter(Boolean);
  const sourceDir = sourceCandidates.find((p) => fs.existsSync(path.join(p, 'manifest.json'))) || null;

  return { scriptPath, sourceDir };
}

async function runExtensionInstallerScript(action = 'Status', { openBrowser = false } = {}) {
  if (process.platform !== 'win32') {
    return {
      ok: false,
      supported: false,
      error: 'Automatic browser extension installer is currently Windows-only.',
    };
  }
  const { scriptPath, sourceDir } = resolveExtensionInstallerPaths();
  if (!scriptPath) {
    return {
      ok: false,
      supported: false,
      error: 'Extension installer script was not found in this build.',
    };
  }

  // If running from source (dev mode) and dist-extension/ hasn't been packed yet, pack CRX3 first
  const distCrx = path.join(ROOT_DIR, 'dist-extension', 'lyricstage-extension.crx');
  const effectiveSource = sourceDir;
  let stagedDir = null;
  if (
    (action === 'Install' || action === 'Update') &&
    sourceDir === path.join(ROOT_DIR, 'extension')
  ) {
    try {
      const packerPath = path.join(ROOT_DIR, 'scripts', 'pack-extension-crx.mjs');
      if (fs.existsSync(packerPath) && !fs.existsSync(distCrx)) {
        const mod = await import(`file:///${packerPath.replace(/\\/g, '/')}`);
        mod.packExtensionToDir?.();
      }
      if (fs.existsSync(distCrx)) {
        stagedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-ext-stage-'));
        fs.cpSync(sourceDir, stagedDir, { recursive: true });
        fs.cpSync(path.join(ROOT_DIR, 'dist-extension'), stagedDir, { recursive: true });
      }
    } catch {
      // Fall back to unpacked sourceDir
    }
  }

  const args = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    '-Action',
    action,
    '-Json',
  ];
  if (stagedDir || effectiveSource) {
    args.push('-SourceDir', stagedDir || effectiveSource);
  }
  if (openBrowser) {
    args.push('-OpenBrowser');
  }

  try {
    const { stdout } = await execFileAsync('powershell.exe', args, {
      timeout: 25000,
      windowsHide: true,
    });
    const trimmed = String(stdout || '').trim().split(/\r?\n/).pop() || '{}';
    const parsed = JSON.parse(trimmed);
    return { supported: true, ...parsed };
  } catch (err) {
    return {
      ok: false,
      supported: true,
      error: err?.message || 'Could not run browser extension installer.',
    };
  } finally {
    if (stagedDir) {
      try {
        fs.rmSync(stagedDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

app.get('/api/extension/status', requireLocalOnly, async (_req, res) => {
  const result = await runExtensionInstallerScript('Status');
  res.json(result);
});

app.post('/api/extension/install', requireLocalOnly, async (req, res) => {
  const openBrowser = req.body?.openBrowser !== false;
  const result = await runExtensionInstallerScript('Install', { openBrowser });
  if (!result.ok) {
    return res.status(400).json(result);
  }
  return res.json(result);
});

// ---------------------------------------------------------------------------
// Local cached media streaming (with HTTP Range / 206 support for scrubbing!)
// ---------------------------------------------------------------------------

app.get('/api/media/:songId/:fileName', (req, res) => {
  const fullPath = getMediaFilePath(req.params.songId, req.params.fileName);
  if (!fullPath || !fs.existsSync(fullPath)) {
    return res.status(404).end();
  }
  const stat = fs.statSync(fullPath);
  const ext = path.extname(fullPath).toLowerCase();
  const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
  const total = stat.size;

  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=86400');

  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      res.setHeader('Content-Range', `bytes */${total}`);
      return res.status(416).end();
    }
    const start = match[1] ? parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(total - 1, parseInt(match[2], 10)) : total - 1;
    if (start >= total || end < start) {
      res.setHeader('Content-Range', `bytes */${total}`);
      return res.status(416).end();
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    res.setHeader('Content-Length', String(end - start + 1));
    fs.createReadStream(fullPath, { start, end }).pipe(res);
    return;
  }

  res.setHeader('Content-Length', String(total));
  fs.createReadStream(fullPath).pipe(res);
});

// ---------------------------------------------------------------------------
// Library CRUD
// ---------------------------------------------------------------------------

app.get('/api/songs', (_req, res) => {
  res.json({ songs: listSongs() });
});

app.get('/api/songs/:id', (req, res) => {
  const song = getSong(req.params.id);
  if (!song) return res.status(404).json({ error: 'Song not found.' });
  res.json({ song });
});

app.delete('/api/songs/:id', (req, res) => {
  const ok = deleteSong(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Song not found.' });
  res.json({ ok: true });
});

app.patch('/api/songs/:id', (req, res) => {
  const existing = getSong(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Song not found.' });

  const body = req.body || {};
  const patch = {};

  if (typeof body.title === 'string' && body.title.trim()) patch.title = body.title.trim();
  if (typeof body.artist === 'string') patch.artist = body.artist.trim();
  if (typeof body.styleTags === 'string') {
    patch.styleTags = body.styleTags.trim();
    patch.displayTags = extractDisplayTags(patch.styleTags);
  }
  if (Array.isArray(body.displayTags)) patch.displayTags = body.displayTags.slice(0, 10);
  if (typeof body.bpm === 'number' && Number.isFinite(body.bpm) && body.bpm >= 40 && body.bpm <= 240) {
    patch.bpm = Math.round(body.bpm);
  } else if (body.bpm === null) {
    patch.bpm = null;
  }
  if (typeof body.favorite === 'boolean') patch.favorite = body.favorite;
  if (Array.isArray(body.pinnedCueIds)) {
    patch.pinnedCueIds = [...new Set(body.pinnedCueIds.map((x) => Number(x)).filter(Number.isFinite))].slice(0, 40);
  }
  if (typeof body.syncOffsetMs === 'number' && Number.isFinite(body.syncOffsetMs)) {
    patch.syncOffsetMs = Math.max(-15000, Math.min(15000, Math.round(body.syncOffsetMs)));
  }
  if (typeof body.durationSec === 'number' && Number.isFinite(body.durationSec) && body.durationSec > 0) {
    patch.durationSec = body.durationSec;
  }
  if (typeof body.sourceLanguage === 'string') {
    patch.sourceLanguage = body.sourceLanguage.trim();
  }

  // Re-parse rawLyrics into cues when explicitly requested
  if (typeof body.rawLyrics === 'string' && body.reparseLyrics) {
    const parsed = parseLyricBlock(body.rawLyrics, {
      title: patch.title || existing.title,
      artist: patch.artist ?? existing.artist,
      styleTags: patch.styleTags ?? existing.styleTags,
      bpm: patch.bpm ?? existing.bpm,
      durationSec: patch.durationSec || existing.durationSec,
    });
    patch.rawLyrics = parsed.rawLyrics;
    patch.cues = parsed.cues;
    patch.sections = parsed.sections;
    patch.bpm = parsed.bpm;
    patch.timingSource = 'bpm';
    patch.syncConfidence = null;
    patch.tracks = {};
    Object.assign(patch, buildLyricsMeta({ origin: parsed.cues.length > 0 ? 'manual:paste' : 'none' }));
  } else if (typeof body.rawLyrics === 'string') {
    patch.rawLyrics = body.rawLyrics;
  }

  // Direct cue timing updates (e.g. Tap-to-Sync or manual line edit)
  if (Array.isArray(body.cues)) {
    patch.cues = body.cues.map((c, idx) => ({
      id: typeof c.id === 'number' ? c.id : idx,
      text: String(c.text || ''),
      section: String(c.section || ''),
      sectionShort: String(c.sectionShort || ''),
      sectionNote: String(c.sectionNote || ''),
      intensity: c.intensity || 'normal',
      startMs: Math.max(0, Math.round(Number(c.startMs) || 0)),
      endMs: Math.max(200, Math.round(Number(c.endMs) || 1000)),
      vocalStartMs: Math.max(0, Math.round(Number(c.vocalStartMs ?? c.startMs) || 0)),
      vocalEndMs: Math.max(200, Math.round(Number(c.vocalEndMs ?? c.endMs) || 1000)),
      beats: Array.isArray(c.beats) ? c.beats : null,
      words: Array.isArray(c.words) ? c.words : null,
    }));
    if (typeof body.timingSource === 'string') {
      patch.timingSource = body.timingSource;
    }
    Object.assign(
      patch,
      buildLyricsMeta({
        origin: body.timingSource === 'manual' ? 'manual:tap-sync' : 'manual:edit',
      })
    );
  }

  // Mood preset switching or custom mood update
  if (typeof body.moodPresetId === 'string' && MOOD_PRESETS[body.moodPresetId]) {
    const preset = clonePreset(body.moodPresetId);
    preset.source = 'manual';
    patch.mood = preset;
  } else if (body.mood && typeof body.mood === 'object' && body.mood.palette) {
    patch.mood = body.mood;
  } else if (body.recomputeMood) {
    patch.mood = inferMood({
      title: patch.title || existing.title,
      styleTags: patch.styleTags ?? existing.styleTags,
      lyrics: patch.rawLyrics ?? existing.rawLyrics,
      bpm: patch.bpm ?? existing.bpm,
    });
  }

  const updated = updateSong(existing.id, patch);
  res.json({ song: updated });
});

app.post(
  '/api/songs/:id/media',
  upload.fields([
    { name: 'audio', maxCount: 1 },
    { name: 'cover', maxCount: 1 },
  ]),
  async (req, res) => {
    const existing = getSong(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Song not found.' });

    const mediaDir = ensureSongMediaDir(existing.id);
    const patch = {};

    const audioFile = req.files?.audio?.[0];
    if (audioFile) {
      const saved = saveUploadedBuffer(mediaDir, 'audio', audioFile, '.mp3', ALLOWED_AUDIO_EXTS);
      patch.audioFile = saved.fileName;
      patch.audioMime = saved.mimeType;
      patch.audioUrl = mediaUrl(existing.id, saved.fileName);
      patch.audioSource = 'upload';
      patch.audioProtected = false;
    }

    const coverFile = req.files?.cover?.[0];
    if (coverFile) {
      const saved = saveUploadedBuffer(mediaDir, 'cover', coverFile, '.jpg', ALLOWED_IMAGE_EXTS);
      patch.coverFile = saved.fileName;
      patch.coverUrl = mediaUrl(existing.id, saved.fileName);
    }

    let updated = updateSong(existing.id, patch);
    let musicPath = '';
    if (audioFile) {
      const mr = await ensureSongAudioAsMp3AndMirror(existing.id, {
        convertToMp3: true,
        mirrorToMusic: true,
      }).catch(() => null);
      if (mr?.song) updated = mr.song;
      if (mr?.musicMirror?.filePath) musicPath = mr.musicMirror.filePath;
    }
    res.json({ song: updated, musicPath });
  }
);

// Download cached song audio directly as MP3 (also ensures copy in ~/Music/LyricStage/)
app.get('/api/songs/:id/audio/download', async (req, res) => {
  try {
    let song = getSong(req.params.id);
    if (!song) return res.status(404).json({ error: 'Song not found.' });

    const hasFile = () => {
      const p = song?.audioFile ? getMediaFilePath(song.id, song.audioFile) : null;
      return Boolean(p && fs.existsSync(p) && fs.statSync(p).size >= 1024);
    };

    if (!hasFile()) {
      const rec = await tryRecoverSongAudioFromStorage(song, { convertToMp3: true, mirrorToMusic: true }).catch(() => null);
      if (rec?.song) song = rec.song;
    }
    if (!hasFile() && song.source === 'youtube' && song.youtubeId) {
      const mediaDir = ensureSongMediaDir(song.id);
      const audio = await downloadYouTubeAudio(song.youtubeId, mediaDir, { preferMp3: true });
      song = updateSong(song.id, {
        audioFile: audio.fileName,
        audioMime: audio.mimeType,
        audioUrl: mediaUrl(song.id, audio.fileName),
        audioSource: 'yt-download',
        audioProtected: false,
      });
    }
    if (!hasFile()) {
      return res.status(404).json({ error: 'No audio file cached for this track yet.' });
    }

    const prep = await ensureSongAudioAsMp3AndMirror(song.id, {
      convertToMp3: true,
      mirrorToMusic: true,
    }).catch(() => ({ song, musicMirror: null }));
    if (prep?.song) song = prep.song;

    const fullPath = getMediaFilePath(song.id, song.audioFile);
    if (!fullPath || !fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'Audio file missing on disk.' });
    }
    const ext = path.extname(fullPath).toLowerCase() || '.mp3';
    const downloadName = buildMusicFilename(song, ext);
    const asciiFallback = downloadName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    res.setHeader('Content-Type', MIME_BY_EXT[ext] || 'audio/mpeg');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`
    );
    if (prep?.musicMirror?.filePath) {
      res.setHeader('X-LyricStage-Music-Path', encodeURIComponent(prep.musicMirror.filePath));
    }
    return res.sendFile(fullPath);
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Could not prepare audio download.' });
  }
});

// Save/mirror a single song's MP3 right into ~/Music/LyricStage/
app.post('/api/songs/:id/audio/save-music', async (req, res) => {
  res.locals.skipAutoSync = true;
  try {
    let song = getSong(req.params.id);
    if (!song) return res.status(404).json({ error: 'Song not found.' });
    if (!song.audioFile) {
      const rec = await tryRecoverSongAudioFromStorage(song, { convertToMp3: true, mirrorToMusic: true }).catch(() => null);
      if (rec?.song) song = rec.song;
    }
    if (!song.audioFile) {
      return res.status(404).json({ error: 'No audio file cached for this track yet.' });
    }
    const prep = await ensureSongAudioAsMp3AndMirror(song.id, {
      convertToMp3: true,
      mirrorToMusic: true,
    });
    if (!prep.musicMirror) {
      return res.status(400).json({ error: 'Could not write file into Music/LyricStage folder.' });
    }
    return res.json({
      ok: true,
      song: prep.song,
      convertedToMp3: prep.converted,
      ...prep.musicMirror,
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Could not save MP3 to Music folder.' });
  }
});

app.get('/api/music-folder/status', (_req, res) => {
  const st = readSettings();
  const info = listAllMusicFolderFiles(st.musicFolderDir || '');
  res.json({
    ok: true,
    musicFolderDir: info.primaryDir,
    rootMusicDir: info.rootDir,
    ffmpegAvailable: Boolean(findFfmpegBinary()),
    fileCount: info.files.length,
    files: info.files.slice(0, 100).map((f) => ({
      fileName: f.fileName,
      folder: f.folder,
      ext: f.ext,
      sizeBytes: f.sizeBytes,
    })),
  });
});

app.post('/api/music-folder/scan', requireLocalOnly, async (_req, res) => {
  try {
    const linked = await linkMissingAudioFromMusicFolder(
      (upd) => broadcastSse('library_changed', { reason: 'music_linked', songId: upd?.id, ts: Date.now() }),
      { convertToMp3: true }
    );
    res.locals.skipAutoSync = linked === 0;
    const st = readSettings();
    const info = listAllMusicFolderFiles(st.musicFolderDir || '');
    res.json({
      ok: true,
      linked,
      musicFolderDir: info.primaryDir,
      fileCount: info.files.length,
      songs: listSongs(),
    });
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Could not scan Music folder.' });
  }
});

app.post('/api/music-folder/export-all', requireLocalOnly, async (_req, res) => {
  try {
    const out = await exportAllSongsToMusicFolder({
      convertToMp3: true,
      onSongUpdated: (upd) =>
        broadcastSse('library_changed', { reason: 'mp3_converted', songId: upd?.id, ts: Date.now() }),
    });
    res.locals.skipAutoSync = out.converted === 0;
    res.json({ ok: true, ...out, songs: listSongs() });
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Could not export MP3s to Music folder.' });
  }
});

app.post('/api/music-folder/open', requireLocalOnly, (_req, res) => {
  res.locals.skipAutoSync = true;
  const st = readSettings();
  const dir = resolveMusicFolderDir(st.musicFolderDir || '');
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref();
  }
  res.json({ ok: true, dir });
});

app.get('/api/songs/:id/export', (req, res) => {
  const song = getSong(req.params.id);
  if (!song) return res.status(404).json({ error: 'Song not found.' });
  const fmt = String(req.query.format || 'lrc').toLowerCase();
  const track = String(req.query.track || 'original');
  const secondary = String(req.query.secondary || 'none');

  if (fmt === 'srt') {
    const content = exportSongSrt(song, track, secondary);
    res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadFilename(song.title, 'srt')}"`);
    return res.send(content);
  }
  if (fmt === 'vtt') {
    const content = exportSongVtt(song, track, secondary);
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadFilename(song.title, 'vtt')}"`);
    return res.send(content);
  }
  if (fmt === 'ass') {
    const content = exportSongAss(song, track, secondary);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadFilename(song.title, 'ass')}"`);
    return res.send(content);
  }
  if (fmt === 'elrc') {
    const content = exportSongEnhancedLrc(song, track);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadFilename(song.title, 'lrc')}"`);
    return res.send(content);
  }
  const content = exportSongLrc(song, track);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadFilename(song.title, 'lrc')}"`);
  return res.send(content);
});

// ---------------------------------------------------------------------------
// Optional Local AI Stem Separation (Demucs)
// ---------------------------------------------------------------------------

app.get('/api/stems/status', (_req, res) => {
  const status = detectStemEngine();
  res.json({
    available: status.available,
    engine: status.engine,
    model: status.model,
    installHint: status.installHint,
    hasFfmpeg: Boolean(findFfmpegBinary()),
  });
});

app.get('/api/songs/:id/stems', (req, res) => {
  const song = getSong(req.params.id);
  if (!song) return res.status(404).json({ error: 'Song not found.' });
  const mediaDir = ensureSongMediaDir(song.id);
  const cached = resolveCachedStems(song, mediaDir);
  const job = getStemJob(song.id);
  res.json({
    stems: cached
      ? {
          engine: cached.engine,
          model: cached.model,
          vocalsFile: cached.vocalsFile,
          instrumentalFile: cached.instrumentalFile,
          vocalsUrl: mediaUrl(song.id, cached.vocalsFile),
          instrumentalUrl: mediaUrl(song.id, cached.instrumentalFile),
          createdAt: cached.createdAt,
        }
      : null,
    job: job
      ? {
          songId: job.songId,
          status: job.status,
          stage: job.stage,
          progress: job.progress,
          message: job.message,
        }
      : null,
  });
});

app.post('/api/songs/:id/stems/separate', requireLocalOnly, async (req, res) => {
  const song = getSong(req.params.id);
  if (!song) return res.status(404).json({ error: 'Song not found.' });
  const force = Boolean(req.body?.force);
  const mediaDir = ensureSongMediaDir(song.id);

  if (!force) {
    const cached = resolveCachedStems(song, mediaDir);
    if (cached) {
      return res.json({
        cached: true,
        song,
        stems: song.stems,
      });
    }
  }

  const audioPath = song.audioFile ? getMediaFilePath(song.id, song.audioFile) : null;
  if (!audioPath || !fs.existsSync(audioPath)) {
    return res.status(400).json({
      error: 'This track has no local audio file yet. Attach an MP3/WAV or download YouTube audio first.',
    });
  }

  const engine = detectStemEngine();
  if (!engine.available) {
    return res.status(400).json({
      code: 'DEMUCS_NOT_INSTALLED',
      error: `Local AI stem separator (Demucs) is not installed on this PC. ${engine.installHint}`,
      installHint: engine.installHint,
    });
  }

  const existingJob = getStemJob(song.id);
  if (existingJob) {
    return res.status(202).json({
      started: true,
      alreadyRunning: true,
      job: {
        songId: existingJob.songId,
        status: existingJob.status,
        stage: existingJob.stage,
        progress: existingJob.progress,
        message: existingJob.message,
      },
    });
  }

  const model = String(req.body?.model || '').trim() || undefined;
  const onProgress = (evt) => broadcastSse('stems_progress', evt);

  separateSongStems({
    songId: song.id,
    audioPath,
    mediaDir,
    title: song.title,
    artist: song.artist,
    model,
    onProgress,
  })
    .then((result) => {
      const stems = {
        ...result,
        vocalsUrl: mediaUrl(song.id, result.vocalsFile),
        instrumentalUrl: mediaUrl(song.id, result.instrumentalFile),
      };
      const updated = updateSong(song.id, { stems });
      broadcastSse('stems_ready', { songId: song.id, song: updated, stems });
    })
    .catch((err) => {
      broadcastSse('stems_progress', {
        songId: song.id,
        status: 'error',
        stage: 'error',
        progress: 0,
        message: err?.message || 'AI stem separation failed.',
      });
    });

  return res.status(202).json({
    started: true,
    job: {
      songId: song.id,
      status: 'running',
      stage: 'separating',
      progress: 5,
      message: 'Starting Demucs AI vocal/instrumental separation…',
    },
  });
});

app.delete('/api/songs/:id/stems', requireLocalOnly, (req, res) => {
  const song = getSong(req.params.id);
  if (!song) return res.status(404).json({ error: 'Song not found.' });
  const mediaDir = ensureSongMediaDir(song.id);
  removeSongStemFiles(mediaDir);
  const updated = updateSong(song.id, { stems: null });
  res.json({ ok: true, song: updated });
});

// ---------------------------------------------------------------------------
// Karaoke Lyric Video Export (9:16 Reels/TikTok, 16:9 YouTube, 1:1 Square MP4)
// ---------------------------------------------------------------------------

app.get('/api/export-video/status', (_req, res) => {
  res.json({
    ffmpegAvailable: Boolean(findFfmpegBinary()),
    aspects: Object.values(VIDEO_ASPECTS).map(({ id, label, width, height }) => ({
      id,
      label,
      width,
      height,
    })),
  });
});

app.post('/api/songs/:id/export-video', async (req, res) => {
  const song = getSong(req.params.id);
  if (!song) return res.status(404).json({ error: 'Song not found.' });

  const aspect = String(req.body?.aspect || '9:16');
  const track = String(req.body?.track || 'original');
  const secondary = String(req.body?.secondary || 'none');
  const audioSource = String(req.body?.audioSource || 'original');
  const trimStartSec = Number(req.body?.trimStartSec) || 0;
  const trimEndSec = req.body?.trimEndSec != null ? Number(req.body.trimEndSec) : null;

  let audioPath = null;
  if (audioSource === 'instrumental' && song.stems?.instrumentalFile) {
    audioPath = getMediaFilePath(song.id, song.stems.instrumentalFile);
  }
  if (!audioPath || !fs.existsSync(audioPath)) {
    audioPath = song.audioFile ? getMediaFilePath(song.id, song.audioFile) : null;
  }
  if (!audioPath || !fs.existsSync(audioPath)) {
    return res.status(400).json({
      error: 'Local audio file is required to export a lyric video. Attach an MP3 or download YouTube audio first.',
    });
  }

  let coverPath = song.coverFile ? getMediaFilePath(song.id, song.coverFile) : null;
  if (coverPath && !fs.existsSync(coverPath)) coverPath = null;

  try {
    const rendered = await renderSongLyricVideo({
      song,
      audioPath,
      coverPath,
      aspect,
      track,
      secondary,
      trimStartSec,
      trimEndSec,
      onProgress: (evt) => broadcastSse('video_export_progress', { songId: song.id, ...evt }),
    });

    const aspectTag = rendered.spec.id.replace(':', 'x');
    const fileName = safeDownloadFilename(`${song.title || 'karaoke'}-${aspectTag}`, 'mp4');
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);

    const stream = fs.createReadStream(rendered.outputPath);
    stream.on('close', () => rendered.cleanup());
    stream.on('error', () => {
      rendered.cleanup();
      if (!res.headersSent) res.status(500).end();
    });
    res.on('close', () => rendered.cleanup());
    stream.pipe(res);
  } catch (err) {
    res.status(err?.code === 'FFMPEG_NOT_FOUND' ? 400 : 500).json({
      error: err?.message || 'Could not render lyric video.',
    });
  }
});

app.post('/api/songs/:id/played', (req, res) => {
  const summary = recordSongPlay(req.params.id);
  if (!summary) return res.status(404).json({ error: 'Song not found.' });
  return res.json({ song: summary });
});

app.post('/api/songs/:id/import-subtitles', upload.single('subtitle'), (req, res) => {
  const existing = getSong(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Song not found.' });
  const raw = req.file
    ? req.file.buffer.toString('utf8')
    : String(req.body?.content || '');
  const filename = req.file?.originalname || String(req.body?.filename || '');
  if (!raw.trim()) {
    return res.status(400).json({ error: 'Please upload or paste a .lrc, .srt, or .vtt file.' });
  }
  const parsed = parseSubtitleAuto(raw, filename);
  if (!parsed.cues.length) {
    return res.status(400).json({ error: 'No valid timestamped subtitle lines were found.' });
  }
  const updated = updateSong(existing.id, {
    cues: parsed.cues,
    rawLyrics: parsed.rawLyrics,
    durationSec: existing.durationSec || parsed.durationSec,
    timingSource: parsed.hasWordTiming ? 'ai-word' : 'manual',
    ...buildLyricsMeta({ origin: 'manual:subtitle-import' }),
    syncOffsetMs: 0,
    tracks: {},
  });
  return res.json({ song: updated, cueCount: parsed.cues.length, hasWordTiming: parsed.hasWordTiming });
});

// Full-library metadata + lyric search (Ctrl+K)
app.get('/api/search', (req, res) => {
  const q = String(req.query.q || '');
  res.json(searchLibraryLyrics(q, 24));
});

// Playlists / Collections CRUD
app.get('/api/playlists', (_req, res) => {
  res.json({ playlists: listPlaylists() });
});

app.post('/api/playlists', (req, res) => {
  try {
    const playlist = createPlaylist(req.body?.name, req.body?.color);
    res.json({ playlist, playlists: listPlaylists() });
  } catch (err) {
    res.status(400).json({ error: err?.message || 'Could not create playlist.' });
  }
});

app.patch('/api/playlists/:pid', (req, res) => {
  const updated = updatePlaylist(req.params.pid, req.body || {});
  if (!updated) return res.status(404).json({ error: 'Playlist not found.' });
  res.json({ playlist: updated, playlists: listPlaylists() });
});

app.post('/api/playlists/:pid/songs/:songId', (req, res) => {
  const result = toggleSongInPlaylist(req.params.pid, req.params.songId);
  if (!result) return res.status(404).json({ error: 'Playlist not found.' });
  res.json({ ...result, playlists: listPlaylists() });
});

app.delete('/api/playlists/:pid', (req, res) => {
  const ok = deletePlaylist(req.params.pid);
  if (!ok) return res.status(404).json({ error: 'Playlist not found.' });
  res.json({ ok: true, playlists: listPlaylists() });
});

// Privacy-safe JSON Library Backup & Restore (zero API keys!)
app.get('/api/library/backup', (_req, res) => {
  const backup = exportLibraryBackup();
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="lyricstage-backup-${stamp}.json"`);
  res.send(JSON.stringify(backup, null, 2));
});

app.get('/api/library/health', (_req, res) => {
  res.json({ ok: true, ...analyzeLibraryHealth() });
});

app.post('/api/library/batch-fetch-lyrics', requireLocalOnly, async (req, res) => {
  const limit = Math.max(1, Math.min(25, Number(req.body?.limit) || 15));
  const health = analyzeLibraryHealth();
  const targetIds = health.missingLyricsIds.slice(0, limit);
  let checked = 0;
  let matched = 0;
  let synced = 0;
  const updatedIds = [];

  for (const id of targetIds) {
    const song = getSong(id);
    if (!song) continue;
    checked++;
    try {
      const audioPath = song.audioFile ? getMediaFilePath(song.id, song.audioFile) : '';
      const result = await resolveLocalTrackLyrics({
        filePath: audioPath && fs.existsSync(audioPath) ? audioPath : '',
        title: song.title || '',
        artist: song.artist || '',
        durationSec: song.durationSec || 0,
      });
      if (!result?.found || (!result.cues?.length && !result.rawLyrics)) continue;
      const betterArtist =
        result.artist && (!song.artist || /^local track$|^unknown$/i.test(song.artist))
          ? result.artist
          : song.artist;
      updateSong(song.id, {
        artist: betterArtist,
        rawLyrics: result.rawLyrics || song.rawLyrics,
        cues: result.cues?.length ? result.cues : song.cues,
        timingSource: result.timingSource || song.timingSource,
        ...buildLyricsMeta({ origin: originFromDbSource(result.source) }),
        syncConfidence: result.synced ? 0.92 : song.syncConfidence,
        durationSec: song.durationSec || result.durationSec || 0,
      });
      matched++;
      if (result.synced) synced++;
      updatedIds.push(song.id);
    } catch {
      // continue to next song
    }
  }

  if (updatedIds.length > 0) {
    broadcastSse('library_changed', { reason: 'batch_lyrics', updated: updatedIds.length, ts: Date.now() });
    scheduleAutoCloudSync(notifyLibrarySynced);
  }
  res.json({ ok: true, checked, matched, synced, updatedIds });
});

// ---------------------------------------------------------------------------
// Lyric Engine Rescan Studio (Single Song + Full/Filtered Library Rescan)
// Re-evaluates existing songs with the latest v2.7.1 engine even if they already
// have lyrics, with in-process job lock, immediate cancel, and live SSE progress.
// ---------------------------------------------------------------------------

function sameCueTexts(a = [], b = []) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (String(a[i]?.text || '').trim() !== String(b[i]?.text || '').trim()) return false;
  }
  return true;
}

async function rescanSongWithLatestEngine(
  songId,
  {
    mode = 'free_upgrade',
    apiKey = '',
    model = '',
    markAuditedAsCurrent = true,
  } = {}
) {
  const song = getSong(songId);
  if (!song) {
    return {
      ok: false,
      songId,
      title: '',
      status: 'failed',
      detail: 'Song not found.',
    };
  }

  const normMode = RESCAN_MODES.includes(mode) ? mode : 'ai_full';
  const beforeOrigin = inferLyricsOrigin(song);
  const beforeVersion = String(song.lyricsEngineVersion || '').trim();
  const before = {
    timingSource: song.timingSource || 'none',
    lyricsOrigin: beforeOrigin,
    lyricsEngineVersion: beforeVersion,
    cueCount: Array.isArray(song.cues) ? song.cues.length : 0,
    noteCount: Array.isArray(song.noteCues) ? song.noteCues.length : 0,
  };

  const audioPath = song.audioFile ? getMediaFilePath(song.id, song.audioFile) : null;
  const hasAudio = Boolean(audioPath && fs.existsSync(audioPath));
  const settings = readSettings();
  const effApiKey = apiKey || resolveApiKey();
  const effModel = model || settings.model;

  try {
    if (!effApiKey) {
      return {
        ok: false,
        songId: song.id,
        title: song.title,
        status: 'failed',
        before,
        after: before,
        detail: 'Add your Gemini API key in Settings to scan audio with AI.',
        song,
      };
    }

    // Notes-only AI mode: generates synced musical notes without replacing existing lyrics
    if (normMode === 'ai_notes_only') {
      if (!hasAudio && !(song.source === 'youtube' && song.youtubeId)) {
        return {
          ok: true,
          songId: song.id,
          title: song.title,
          status: 'skipped',
          before,
          after: before,
          detail: 'Attach or download audio first to generate musical notes.',
          song,
        };
      }
      const nRes = await generateNotesWithAi({
        apiKey: effApiKey,
        model: effModel,
        audioPath: hasAudio ? audioPath : '',
        mimeType: song.audioMime,
        videoId: !hasAudio && song.source === 'youtube' ? song.youtubeId : '',
        durationSec: song.durationSec || 0,
        title: song.title,
        styleTags: song.styleTags,
      });
      const patch = {
        noteCues: nRes.noteCues,
        notesModel: nRes.modelUsed,
        notesUpdatedAt: Date.now(),
        ...(nRes.musicalKey ? { musicalKey: nRes.musicalKey } : {}),
        ...(nRes.bpm ? { bpm: nRes.bpm } : {}),
        ...((!Array.isArray(song.cues) || song.cues.length === 0) && nRes.isInstrumental
          ? {
              isInstrumental: true,
              timingSource: 'ai-instrumental',
              ...buildLyricsMeta({ origin: 'ai:instrumental' }),
            }
          : {}),
      };
      const updated = updateSong(song.id, patch);
      return {
        ok: true,
        songId: song.id,
        title: song.title,
        status: 'upgraded',
        before,
        after: {
          timingSource: updated.timingSource,
          lyricsOrigin: inferLyricsOrigin(updated),
          lyricsEngineVersion: updated.lyricsEngineVersion || CURRENT_LYRICS_ENGINE_VERSION,
          cueCount: updated.cues?.length || 0,
          noteCount: updated.noteCues?.length || 0,
        },
        detail: `AI Notes (${nRes.noteCues.length} phrases${nRes.musicalKey ? ` · ${nRes.musicalKey}` : ''})`,
        song: updated,
      };
    }

    // Pure AI Full Audio Rescan: listens directly to the real audio (never scrapes LRCLIB / NetEase / YT auto-captions!)
    if (hasAudio) {
      const isUserAuthored =
        song.source === 'paste' ||
        (song.source === 'suno' && Array.isArray(song.cues) && song.cues.length > 0 && song.timingSource === 'bpm');
      const inputCues = isUserAuthored ? song.cues : [];

      const syncRes = await syncLyricsWithAudio({
        apiKey: effApiKey,
        model: effModel,
        audioPath,
        mimeType: song.audioMime,
        cues: inputCues,
        durationSec: song.durationSec || 0,
        title: song.title,
        styleTags: song.styleTags,
        sourceLanguage: song.sourceLanguage,
        trustGuideWindows: false,
        includeNotes: true,
      });
      const patch = buildAiSyncSongPatch(song, syncRes);
      const updated = updateSong(song.id, patch);
      return {
        ok: true,
        songId: song.id,
        title: song.title,
        status: 'upgraded',
        before,
        after: {
          timingSource: updated.timingSource,
          lyricsOrigin: updated.lyricsOrigin,
          lyricsEngineVersion: CURRENT_LYRICS_ENGINE_VERSION,
          cueCount: updated.cues?.length || 0,
          noteCount: updated.noteCues?.length || 0,
        },
        detail: updated.isInstrumental
          ? `Instrumental · AI Notes (${updated.noteCues?.length || 0} phrases)`
          : `${formatLyricsOriginLabel(updated.lyricsOrigin)} (${updated.cues?.length || 0} lines · ${updated.noteCues?.length || 0} notes)`,
        song: updated,
      };
    }

    if (song.source === 'youtube' && song.youtubeId) {
      const tr = await transcribeYouTubeAudio({
        apiKey: effApiKey,
        model: effModel,
        videoId: song.youtubeId,
        videoTitle: song.title,
        durationSec: song.durationSec || 0,
      });
      const patch = buildAiSyncSongPatch(song, {
        ...tr,
        timingSource: tr.isInstrumental ? 'ai-instrumental' : 'ai-youtube',
        confidence: 0.85,
      });
      if (Object.keys(tr.englishMap || {}).length > 0) patch.tracks.english = tr.englishMap;
      if (Object.keys(tr.phoneticMap || {}).length > 0) patch.tracks.phonetic = tr.phoneticMap;
      const updated = updateSong(song.id, patch);
      return {
        ok: true,
        songId: song.id,
        title: song.title,
        status: 'upgraded',
        before,
        after: {
          timingSource: updated.timingSource,
          lyricsOrigin: updated.lyricsOrigin,
          lyricsEngineVersion: CURRENT_LYRICS_ENGINE_VERSION,
          cueCount: updated.cues?.length || 0,
          noteCount: updated.noteCues?.length || 0,
        },
        detail: updated.isInstrumental
          ? `Instrumental · AI Notes (${updated.noteCues?.length || 0} phrases)`
          : `Gemini AI YT (${updated.cues?.length || 0} lines · ${updated.noteCues?.length || 0} notes)`,
        song: updated,
      };
    }

    return {
      ok: true,
      songId: song.id,
      title: song.title,
      status: 'skipped',
      before,
      after: before,
      detail: 'No audio attached yet — attach or download audio to analyze with AI.',
      song,
    };
  } catch (err) {
    return {
      ok: false,
      songId: song.id,
      title: song.title,
      status: 'failed',
      before,
      after: before,
      detail: err?.message || 'AI rescan failed',
      song,
    };
  }
}

let _rescanJob = {
  running: false,
  cancelRequested: false,
  id: '',
  scope: 'outdated',
  mode: 'ai_full',
  protectManual: true,
  startedAt: 0,
  finishedAt: 0,
  cancelled: false,
  total: 0,
  processed: 0,
  upgraded: 0,
  realigned: 0,
  unchanged: 0,
  skipped: 0,
  failed: 0,
  currentSongId: '',
  currentTitle: '',
  results: [],
};

function publicRescanStatus() {
  return {
    ok: true,
    currentEngineVersion: CURRENT_LYRICS_ENGINE_VERSION,
    running: _rescanJob.running,
    cancelRequested: _rescanJob.cancelRequested,
    id: _rescanJob.id,
    scope: _rescanJob.scope,
    mode: _rescanJob.mode,
    protectManual: _rescanJob.protectManual,
    startedAt: _rescanJob.startedAt,
    finishedAt: _rescanJob.finishedAt,
    cancelled: _rescanJob.cancelled,
    total: _rescanJob.total,
    processed: _rescanJob.processed,
    upgraded: _rescanJob.upgraded,
    realigned: _rescanJob.realigned,
    unchanged: _rescanJob.unchanged,
    skipped: _rescanJob.skipped,
    failed: _rescanJob.failed,
    currentSongId: _rescanJob.currentSongId,
    currentTitle: _rescanJob.currentTitle,
    results: _rescanJob.results.slice(0, 80),
  };
}

app.get('/api/library/rescan-lyrics/status', (_req, res) => {
  res.json(publicRescanStatus());
});

app.post('/api/library/rescan-lyrics/cancel', requireLocalOnly, (_req, res) => {
  if (!_rescanJob.running) {
    return res.json({ ...publicRescanStatus(), message: 'No rescan is currently running.' });
  }
  _rescanJob.cancelRequested = true;
  broadcastSse('lyrics_rescan_progress', { ...publicRescanStatus(), ts: Date.now() });
  res.json({ ...publicRescanStatus(), message: 'Stopping rescan after current song…' });
});

app.post('/api/library/rescan-lyrics', requireLocalOnly, async (req, res) => {
  // Single-job in-process lock: never run overlapping rescans
  if (_rescanJob.running) {
    return res.status(409).json({
      error: 'A lyric engine rescan is already running. Wait for it to finish or click Stop.',
      status: publicRescanStatus(),
    });
  }

  const scope = RESCAN_SCOPES.includes(String(req.body?.scope || ''))
    ? String(req.body.scope)
    : 'outdated';
  const mode = RESCAN_MODES.includes(String(req.body?.mode || ''))
    ? String(req.body.mode)
    : 'ai_full';
  const protectManual = req.body?.protectManual !== false;
  const songIds = Array.isArray(req.body?.songIds) ? req.body.songIds.map(String) : null;

  const db = getRawDb();
  const targets = selectSongsForRescan(db.songs || [], {
    scope,
    protectManual,
    songIds,
    currentVersion: CURRENT_LYRICS_ENGINE_VERSION,
  });

  if (targets.length === 0) {
    return res.json({
      ...publicRescanStatus(),
      started: false,
      total: 0,
      message: 'No songs matched the selected rescan filter.',
    });
  }

  const settings = readSettings();
  const apiKey = resolveApiKey(req.body?.apiKey);
  const model = req.body?.model || settings.model;

  _rescanJob = {
    running: true,
    cancelRequested: false,
    id: `rescan_${crypto.randomBytes(4).toString('hex')}`,
    scope,
    mode,
    protectManual,
    startedAt: Date.now(),
    finishedAt: 0,
    cancelled: false,
    total: targets.length,
    processed: 0,
    upgraded: 0,
    realigned: 0,
    unchanged: 0,
    skipped: 0,
    failed: 0,
    currentSongId: targets[0].id,
    currentTitle: targets[0].title,
    results: [],
  };

  broadcastSse('lyrics_rescan_progress', { ...publicRescanStatus(), ts: Date.now() });
  res.json({ ...publicRescanStatus(), started: true });

  // Run sequentially in background so cancellation stops immediately & already-upgraded songs persist safely
  (async () => {
    let anyMutated = false;
    try {
      for (const t of targets) {
        if (_rescanJob.cancelRequested) {
          _rescanJob.cancelled = true;
          break;
        }
        _rescanJob.currentSongId = t.id;
        _rescanJob.currentTitle = t.title;
        broadcastSse('lyrics_rescan_progress', { ...publicRescanStatus(), ts: Date.now() });

        const outcome = await rescanSongWithLatestEngine(t.id, {
          mode,
          apiKey,
          model,
          markAuditedAsCurrent: true,
        });

        _rescanJob.processed++;
        if (outcome.status === 'upgraded') {
          _rescanJob.upgraded++;
          anyMutated = true;
        } else if (outcome.status === 'realigned') {
          _rescanJob.realigned++;
          anyMutated = true;
        } else if (outcome.status === 'skipped') {
          _rescanJob.skipped++;
        } else if (outcome.status === 'failed') {
          _rescanJob.failed++;
        } else {
          _rescanJob.unchanged++;
          if (outcome.after?.lyricsEngineVersion !== outcome.before?.lyricsEngineVersion) {
            anyMutated = true;
          }
        }

        _rescanJob.results.unshift({
          songId: outcome.songId,
          title: outcome.title,
          status: outcome.status,
          beforeOrigin: outcome.before?.lyricsOrigin || 'none',
          beforeVersion: outcome.before?.lyricsEngineVersion || '',
          afterOrigin: outcome.after?.lyricsOrigin || 'none',
          afterVersion: outcome.after?.lyricsEngineVersion || '',
          detail: outcome.detail || '',
          ts: Date.now(),
        });
        if (_rescanJob.results.length > 80) _rescanJob.results.length = 80;

        broadcastSse('lyrics_rescan_progress', { ...publicRescanStatus(), ts: Date.now() });
        if (outcome.status === 'upgraded' || outcome.status === 'realigned') {
          broadcastSse('library_changed', {
            reason: 'lyrics_rescan',
            songId: outcome.songId,
            ts: Date.now(),
          });
        }
      }
    } finally {
      _rescanJob.running = false;
      _rescanJob.currentSongId = '';
      _rescanJob.currentTitle = '';
      _rescanJob.finishedAt = Date.now();
      broadcastSse('lyrics_rescan_progress', { ...publicRescanStatus(), ts: Date.now() });
      if (anyMutated) {
        broadcastSse('library_changed', {
          reason: 'lyrics_rescan_complete',
          upgraded: _rescanJob.upgraded,
          realigned: _rescanJob.realigned,
          ts: Date.now(),
        });
        scheduleAutoCloudSync(notifyLibrarySynced, 500);
      }
    }
  })();
});

app.post('/api/songs/:id/rescan-lyrics', async (req, res) => {
  const mode = RESCAN_MODES.includes(String(req.body?.mode || ''))
    ? String(req.body.mode)
    : 'ai_full';
  const apiKey = resolveApiKey(req.body?.apiKey);
  const model = req.body?.model || readSettings().model;
  const outcome = await rescanSongWithLatestEngine(req.params.id, {
    mode,
    apiKey,
    model,
    markAuditedAsCurrent: true,
  });
  if (!outcome.ok && outcome.detail === 'Song not found.') {
    return res.status(404).json({ error: 'Song not found.' });
  }
  if (outcome.status === 'upgraded' || outcome.status === 'realigned') {
    broadcastSse('library_changed', {
      reason: 'song_rescan',
      songId: req.params.id,
      ts: Date.now(),
    });
    scheduleAutoCloudSync(notifyLibrarySynced, 400);
  }
  res.json(outcome);
});

app.post('/api/library/restore', requireLocalOnly, (req, res) => {
  try {
    const summary = importLibraryBackup(req.body);
    res.json({ ok: true, ...summary, songs: listSongs(), playlists: listPlaylists() });
  } catch (err) {
    res.status(400).json({ error: err?.message || 'Backup import failed.' });
  }
});

// ---------------------------------------------------------------------------
// Importers: Suno AI, YouTube, Paste Lyric Block (+ Local Audio)
// ---------------------------------------------------------------------------

app.post('/api/songs/import/suno/preview', async (req, res) => {
  try {
    const url = String(req.body?.url || '').trim();
    if (!isSunoUrl(url)) {
      return res.status(400).json({ error: 'Please paste a valid suno.com song link.' });
    }
    const extracted = await fetchSunoSong(url);
    const parsed = parseLyricBlock(extracted.rawLyrics, {
      title: extracted.title,
      artist: extracted.artist,
      styleTags: extracted.styleTags,
      displayTags: extracted.displayTags,
      durationSec: extracted.durationSec,
    });
    const mood = inferMood({
      title: parsed.title,
      styleTags: parsed.styleTags,
      lyrics: parsed.rawLyrics,
      bpm: parsed.bpm,
    });
    res.json({
      preview: {
        ...extracted,
        bpm: parsed.bpm,
        lineCount: parsed.cues.length,
        sectionCount: parsed.sections.length,
        combinedStyleTags: parsed.styleTags,
        moodSummary: { id: mood.id, label: mood.label, accent: mood.palette.accent },
      },
    });
  } catch (err) {
    res.status(err?.code === 'SUNO_NOT_FOUND' ? 404 : err?.code === 'SUNO_PRIVATE' ? 403 : 400).json({
      error: err?.message || 'Could not extract Suno link.',
      code: err?.code || 'SUNO_ERROR',
    });
  }
});

// ---------------------------------------------------------------------------
// Optional auto-translate helper: ONLY runs when enabled in settings (or explicit override)
// and an API key is configured. Never forces translation when disabled.
export function resolveAutoTranslateSpec(langCode) {
  const clean = String(langCode || 'en').trim();
  const lower = clean.toLowerCase();
  if (!lower || lower === 'en' || lower === 'english') {
    return { trackKey: 'english', mode: 'english', targetLang: 'en' };
  }
  if (lower === 'phonetic') {
    return { trackKey: 'phonetic', mode: 'phonetic', targetLang: 'en' };
  }
  const code = clean.startsWith('lang:') ? clean.slice(5) : clean;
  return { trackKey: `lang:${code}`, mode: 'translate', targetLang: code };
}

async function maybeAutoTranslateSong(songId, { overrideEnabled, overrideLang } = {}) {
  try {
    const settings = readSettings();
    const enabled =
      overrideEnabled !== undefined ? Boolean(overrideEnabled) : Boolean(settings.autoTranslateOnImport);
    if (!enabled) return null;

    const apiKey = resolveApiKey();
    if (!apiKey) return null;

    const song = getSong(songId);
    if (!song || !Array.isArray(song.cues) || song.cues.length === 0) return song;

    const chosenLang = overrideLang || settings.autoTranslateLang || 'en';
    const { trackKey, mode, targetLang } = resolveAutoTranslateSpec(chosenLang);

    // Skip if already validly cached (including target-script check)
    const existingTrack = song.tracks?.[trackKey];
    if (isTrackCached(song.cues, existingTrack, trackKey)) {
      return song;
    }

    const result = await transformLyrics({
      apiKey,
      model: settings.model,
      cues: song.cues,
      mode,
      targetLangCode: targetLang,
      sourceLang: song.sourceLanguage,
      title: song.title,
      styleTags: song.styleTags,
    });
    if (!result?.map || Object.keys(result.map).length === 0) return song;

    const normalizedMap = normalizeTrackMapForCache(song.cues, result.map);
    const nextTracks = { ...(song.tracks || {}), [trackKey]: normalizedMap };
    const patch = { tracks: nextTracks };
    if (result.detectedLanguage && (!song.sourceLanguage || song.sourceLanguage === 'auto')) {
      patch.sourceLanguage = result.detectedLanguage;
    }
    const updated = updateSong(song.id, patch);
    broadcastSse('library_changed', {
      reason: 'auto_translated',
      songId: song.id,
      trackKey,
      ts: Date.now(),
    });
    scheduleAutoCloudSync(notifyLibrarySynced);
    return updated || song;
  } catch (err) {
    console.warn('[LyricStage] Auto-translate failed:', err?.message || err);
    return null;
  }
}

// Unified Suno Auto-Download + Direct AI Treat Pipeline + Browser Extension API
// ---------------------------------------------------------------------------

async function runSunoImportPipeline({
  url,
  overrideLyrics = '',
  titleOverride = '',
  artistOverride = '',
  styleTagsOverride = '',
  audioUrlHint = '',
  uploadedAudioFile = null,
  forceNew = false,
  autoSync = true,
  waitForSync = false,
  broadcastLive = false,
  sourceTag = 'app',
}) {
  const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const emit = (stage, message, extra = {}) => {
    if (broadcastLive) {
      broadcastSse('import_progress', { jobId, source: sourceTag, kind: 'suno', stage, message, ts: Date.now(), ...extra });
    }
  };

  emit('extracting', 'Reading Suno song metadata & lyrics…');
  const extracted = await fetchSunoSong(url);

  const existing = !forceNew ? findSongByExternalId('suno', extracted.externalId) : null;
  const songId = existing ? existing.id : createSongId('suno');
  const mediaDir = ensureSongMediaDir(songId);

  emit('downloading', `Downloading MP3 & cover for “${titleOverride || extracted.title}”…`);

  // Prefer validated audio buffer sent directly from the user's open Suno browser tab when available
  let tabAudio = null;
  if (uploadedAudioFile?.buffer && uploadedAudioFile.buffer.byteLength > 1024 && isValidRawAudioBuffer(uploadedAudioFile.buffer)) {
    tabAudio = saveUploadedBuffer(mediaDir, 'audio', uploadedAudioFile, '.mp3', ALLOWED_AUDIO_EXTS);
  }

  const assets = await downloadSunoAssets(extracted, mediaDir, fetch, {
    audioUrlHint: tabAudio ? '' : audioUrlHint,
  });
  const finalAudio = tabAudio || assets.audio;

  const lyricsSource = overrideLyrics || extracted.rawLyrics;
  const parsed = parseLyricBlock(lyricsSource, {
    title: titleOverride || extracted.title,
    artist: artistOverride || extracted.artist,
    styleTags: styleTagsOverride || extracted.styleTags,
    displayTags: extracted.displayTags.length > 0 ? extracted.displayTags : undefined,
    durationSec: extracted.durationSec,
  });

  const mood = inferMood({
    title: parsed.title,
    styleTags: parsed.styleTags,
    lyrics: parsed.rawLyrics,
    bpm: parsed.bpm,
  });

  const keepUploadedAudio = !finalAudio && existing?.audioSource === 'upload' && existing?.audioFile;
  if (!finalAudio && !keepUploadedAudio) {
    removeMatchingPrefix(mediaDir, 'audio');
  }

  const alreadyWordSynced = Boolean(
    existing &&
      !overrideLyrics &&
      (existing.timingSource === 'ai-word' || existing.timingSource === 'manual') &&
      Array.isArray(existing.cues) &&
      existing.cues.length > 0
  );

  const audioSourceKind = tabAudio
    ? 'extension-capture'
    : assets.audio
      ? 'suno-cdn'
      : keepUploadedAudio
        ? 'upload'
        : 'none';

  const remoteAudioUrl =
    assets.audioSourceUrl ||
    extracted.remoteAudioUrl ||
    (extracted.externalId ? `https://cdn1.suno.ai/${String(extracted.externalId).toLowerCase()}.mp3` : '');

  let song = upsertSong({
    id: songId,
    source: 'suno',
    sourceUrl: extracted.sourceUrl,
    embedUrl: extracted.embedUrl || '',
    externalId: extracted.externalId,
    remoteAudioUrl,
    remoteCoverUrl: extracted.coverUrl || existing?.remoteCoverUrl || '',
    title: parsed.title,
    artist: parsed.artist,
    artistHandle: extracted.artistHandle,
    modelVersion: extracted.modelVersion,
    isPublic: extracted.isPublic,
    isInstrumental: extracted.isInstrumental,
    audioFile: finalAudio?.fileName || (keepUploadedAudio ? existing.audioFile : ''),
    audioMime: finalAudio?.mimeType || (keepUploadedAudio ? existing.audioMime : ''),
    audioUrl: finalAudio
      ? mediaUrl(songId, finalAudio.fileName)
      : keepUploadedAudio
        ? existing.audioUrl
        : '',
    audioSource: audioSourceKind,
    audioProtected: Boolean(assets.audioProtected && !finalAudio && !keepUploadedAudio),
    coverFile: assets.cover?.fileName || existing?.coverFile || '',
    coverUrl: assets.cover
      ? mediaUrl(songId, assets.cover.fileName)
      : existing?.coverUrl || extracted.coverUrl || '',
    avatarFile: assets.avatar?.fileName || existing?.avatarFile || '',
    avatarUrl: assets.avatar
      ? mediaUrl(songId, assets.avatar.fileName)
      : existing?.avatarUrl || '',
    durationSec: parsed.durationSec || extracted.durationSec || 0,
    bpm: parsed.bpm,
    styleTags: parsed.styleTags,
    displayTags: parsed.displayTags,
    rawLyrics: alreadyWordSynced ? existing.rawLyrics : parsed.rawLyrics,
    sections: alreadyWordSynced ? existing.sections : parsed.sections,
    cues: alreadyWordSynced ? existing.cues : parsed.cues,
    tracks: alreadyWordSynced ? existing.tracks || {} : existing?.tracks || {},
    sourceLanguage: alreadyWordSynced ? existing.sourceLanguage || 'auto' : 'auto',
    timingSource: alreadyWordSynced ? existing.timingSource : parsed.cues.length > 0 ? 'bpm' : 'none',
    ...(alreadyWordSynced
      ? {
          lyricsEngineVersion: existing.lyricsEngineVersion || '',
          lyricsOrigin: existing.lyricsOrigin || inferLyricsOrigin(existing),
          lyricsUpdatedAt: existing.lyricsUpdatedAt || null,
        }
      : buildLyricsMeta({ origin: parsed.cues.length > 0 ? 'suno:prompt' : 'none' })),
    syncConfidence: alreadyWordSynced ? existing.syncConfidence : null,
    syncModel: alreadyWordSynced ? existing.syncModel || '' : '',
    syncOffsetMs: existing?.syncOffsetMs || 0,
    mood: existing?.mood || mood,
    partial: extracted.partial && !finalAudio,
    missingFields: [
      ...new Set([
        ...(finalAudio || keepUploadedAudio ? extracted.missingFields.filter((f) => f !== 'audio') : extracted.missingFields),
        ...(parsed.cues.length === 0 && !extracted.isInstrumental ? ['lyrics'] : []),
      ]),
    ],
    favorite: existing?.favorite || false,
  });

  // Mirror newly saved Suno audio to Music/LyricStage/, or recover if already saved in Music / Cloud DB / Drive!
  if (song.audioFile) {
    const mr = await ensureSongAudioAsMp3AndMirror(song.id, {
      convertToMp3: true,
      mirrorToMusic: true,
    }).catch(() => null);
    if (mr?.song) Object.assign(song, mr.song);
  } else {
    const rec = await tryRecoverSongAudioFromStorage(song, {
      convertToMp3: true,
      mirrorToMusic: true,
    }).catch(() => null);
    if (rec?.song) Object.assign(song, rec.song);
  }

  const hasSavedAudio = Boolean(song.audioFile);
  const apiKey = resolveApiKey();
  const shouldAutoTreat = Boolean(
    autoSync && hasSavedAudio && apiKey && !alreadyWordSynced
  );

  if (broadcastLive) {
    emit(
      shouldAutoTreat ? 'syncing' : 'ready',
      shouldAutoTreat
        ? `Downloaded “${song.title}” — analyzing vocals & musical notes with Gemini AI…`
        : hasSavedAudio
          ? `“${song.title}” is ready to play!`
          : `Imported “${song.title}” (Suno protected this audio — attach an MP3 if needed).`,
      { songId: song.id, song, focus: true, autoSyncing: shouldAutoTreat }
    );
    broadcastSse('library_changed', { reason: 'suno_import', songId: song.id, ts: Date.now() });
  }

  const doTreat = async () => {
    const audioPath = getMediaFilePath(song.id, song.audioFile);
    if (!audioPath || !fs.existsSync(audioPath)) return song;
    try {
      const settings = readSettings();
      const result = await syncLyricsWithAudio({
        apiKey,
        model: settings.model,
        audioPath,
        mimeType: song.audioMime,
        cues: song.cues || [],
        durationSec: song.durationSec,
        title: song.title,
        styleTags: song.styleTags,
        includeNotes: true,
      });
      const patch = buildAiSyncSongPatch(song, result);
      const treated = updateSong(song.id, patch);
      if (treated) song = treated;
      const autoTr = await maybeAutoTranslateSong(song.id);
      if (autoTr) song = autoTr;
      emit(
        'ready',
        song.isInstrumental
          ? `“${song.title}” analyzed — Instrumental Notes (${song.noteCues?.length || 0} phrases) ready!`
          : `“${song.title}” AI-synced (${song.cues?.length || 0} lines · ${song.noteCues?.length || 0} notes) — ready!`,
        { songId: song.id, song, synced: true, modelUsed: result.modelUsed }
      );
      broadcastSse('library_changed', { reason: 'suno_synced', songId: song.id, ts: Date.now() });
      scheduleAutoCloudSync(notifyLibrarySynced);
      return song;
    } catch (syncErr) {
      const autoTr = await maybeAutoTranslateSong(song.id);
      if (autoTr) song = autoTr;
      emit('ready', `“${song.title}” downloaded (AI sync skipped: ${syncErr?.message || 'error'}).`, {
        songId: song.id,
        song,
        synced: false,
      });
      return song;
    }
  };

  if (shouldAutoTreat) {
    if (waitForSync) {
      await doTreat();
    } else {
      doTreat().catch(() => {});
    }
  } else {
    const autoTr = await maybeAutoTranslateSong(song.id);
    if (autoTr) song = autoTr;
  }

  return { song, reused: Boolean(existing), audioDownloaded: hasSavedAudio, autoSyncing: shouldAutoTreat };
}

app.post('/api/songs/import/suno', upload.single('audio'), async (req, res) => {
  try {
    const url = String(req.body?.url || '').trim();
    const autoSync =
      req.body?.autoSync === undefined
        ? false // UI AddSongModal handles its own autoSync toast unless explicitly requested
        : String(req.body.autoSync) !== 'false' && req.body.autoSync !== false;
    const waitForSync = String(req.body?.waitForSync) === 'true' || req.body?.waitForSync === true;
    const result = await runSunoImportPipeline({
      url,
      overrideLyrics: typeof req.body?.rawLyrics === 'string' ? req.body.rawLyrics.trim() : '',
      titleOverride: typeof req.body?.title === 'string' ? req.body.title.trim() : '',
      artistOverride: typeof req.body?.artist === 'string' ? req.body.artist.trim() : '',
      styleTagsOverride: typeof req.body?.styleTags === 'string' ? req.body.styleTags.trim() : '',
      audioUrlHint: typeof req.body?.audioUrlHint === 'string' ? req.body.audioUrlHint.trim() : '',
      uploadedAudioFile: req.file || null,
      forceNew: String(req.body?.forceNew) === 'true' || req.body?.forceNew === true,
      autoSync,
      waitForSync,
      broadcastLive: autoSync,
      sourceTag: 'app',
    });
    res.json(result);
  } catch (err) {
    res.status(err?.code === 'SUNO_NOT_FOUND' ? 404 : err?.code === 'SUNO_PRIVATE' ? 403 : 400).json({
      error: err?.message || 'Failed to import Suno link.',
      code: err?.code || 'SUNO_ERROR',
    });
  }
});

// One-click endpoint for the Chrome/Edge/Brave Browser Extension (auto-detects Suno vs YouTube!)
app.post('/api/extension/send', upload.single('audio'), async (req, res) => {
  try {
    const url = String(req.body?.url || '').trim();
    const autoSync = String(req.body?.autoSync ?? 'true') !== 'false';
    const skipCaptions = String(req.body?.skipCaptions ?? 'false') === 'true';
    globalThis.__lyricstageOnRemoteHandoff?.();

    if (isSunoUrl(url)) {
      const result = await runSunoImportPipeline({
        url,
        overrideLyrics: typeof req.body?.rawLyricsHint === 'string' ? req.body.rawLyricsHint.trim() : '',
        titleOverride: typeof req.body?.titleHint === 'string' ? req.body.titleHint.trim() : '',
        artistOverride: typeof req.body?.artistHint === 'string' ? req.body.artistHint.trim() : '',
        audioUrlHint: typeof req.body?.audioUrlHint === 'string' ? req.body.audioUrlHint.trim() : '',
        uploadedAudioFile: req.file || null,
        autoSync,
        waitForSync: false, // opens immediately in PC app & streams AI sync progress over SSE!
        broadcastLive: true,
        sourceTag: 'extension',
      });
      return res.json({ ok: true, kind: 'suno', ...result });
    }

    if (isYouTubeUrl(url)) {
      broadcastSse('import_progress', {
        source: 'extension',
        kind: 'youtube',
        stage: 'extracting',
        message: 'Importing YouTube track for Gemini AI audio analysis…',
        ts: Date.now(),
      });

      const info = await inspectYouTubeVideo(url, String(req.body?.captionLang || 'auto'));
      const existing = findSongByExternalId('youtube', info.youtubeId);
      const songId = existing ? existing.id : createSongId('yt');
      const mediaDir = ensureSongMediaDir(songId);
      const thumb = await downloadYouTubeThumbnail(info.youtubeId, info.thumbnailUrl, mediaDir);

      const existingAudioPath = existing?.audioFile ? getMediaFilePath(songId, existing.audioFile) : null;
      const hasExistingAudio = Boolean(existingAudioPath && fs.existsSync(existingAudioPath) && fs.statSync(existingAudioPath).size > 4096);
      let dlAudio = null;
      let audioError = '';
      if (!hasExistingAudio) {
        broadcastSse('import_progress', {
          source: 'extension',
          kind: 'youtube',
          stage: 'downloading',
          message: `Downloading audio-only & cover photo for “${info.title}”…`,
          ts: Date.now(),
        });
        try {
          dlAudio = await downloadYouTubeAudio(info.youtubeId, mediaDir, { preferMp3: true });
        } catch (dlErr) {
          audioError = dlErr?.message || 'Could not download YouTube audio.';
        }
      }

      const finalAudioFile = dlAudio?.fileName || (hasExistingAudio ? existing.audioFile : '');
      const finalAudioMime = dlAudio?.mimeType || (hasExistingAudio ? existing.audioMime : '');
      const finalAudioSource = dlAudio ? 'yt-download' : (hasExistingAudio ? (existing.audioSource || 'yt-download') : '');

      const mood = inferMood({ title: info.title, styleTags: info.styleTags, lyrics: '' });
      const keepExistingAi =
        existing &&
        ['ai-word', 'ai-line', 'ai-youtube', 'ai-instrumental', 'manual'].includes(existing.timingSource) &&
        ((existing.cues?.length || 0) > 0 || (existing.noteCues?.length || 0) > 0);

      let song = upsertSong({
        id: songId,
        source: 'youtube',
        sourceUrl: info.sourceUrl,
        externalId: info.youtubeId,
        youtubeId: info.youtubeId,
        remoteCoverUrl: info.thumbnailUrl || `https://i.ytimg.com/vi/${info.youtubeId}/hqdefault.jpg`,
        title: info.title,
        artist: info.artist,
        artistHandle: '',
        coverFile: thumb?.fileName || existing?.coverFile || '',
        coverUrl: thumb ? mediaUrl(songId, thumb.fileName) : info.thumbnailUrl,
        avatarUrl: '',
        audioFile: finalAudioFile,
        audioMime: finalAudioMime,
        audioUrl: finalAudioFile ? mediaUrl(songId, finalAudioFile) : '',
        audioSource: finalAudioSource,
        audioProtected: false,
        durationSec: info.durationSec,
        bpm: existing?.bpm || null,
        styleTags: info.styleTags,
        displayTags: info.displayTags,
        rawLyrics: keepExistingAi ? existing.rawLyrics || '' : '',
        sections: [],
        cues: keepExistingAi ? existing.cues || [] : [],
        noteCues: keepExistingAi ? existing.noteCues || [] : [],
        musicalKey: keepExistingAi ? existing.musicalKey || '' : '',
        isInstrumental: keepExistingAi ? Boolean(existing.isInstrumental) : false,
        tracks: keepExistingAi ? existing.tracks || {} : {},
        sourceLanguage: keepExistingAi ? existing.sourceLanguage || 'auto' : 'auto',
        timingSource: keepExistingAi ? existing.timingSource : 'none',
        ...buildLyricsMeta({ origin: keepExistingAi ? existing.lyricsOrigin || 'ai:word' : 'none' }),
        syncConfidence: keepExistingAi ? existing.syncConfidence : null,
        syncOffsetMs: existing?.syncOffsetMs || 0,
        mood,
        favorite: existing?.favorite || false,
      });

      const apiKey = resolveApiKey();
      const needsAiAnalysis = Boolean(autoSync && !skipCaptions && !keepExistingAi && apiKey);

      broadcastSse('import_progress', {
        source: 'extension',
        kind: 'youtube',
        stage: needsAiAnalysis ? 'syncing' : 'ready',
        message: needsAiAnalysis
          ? `Saved audio for “${song.title}” — AI is tracking lyrics, timing & musical notes…`
          : finalAudioFile
            ? `Saved audio & cover for “${song.title}”!`
            : `Imported “${song.title}” (cover saved; audio download pending${audioError ? `: ${audioError}` : ''}).`,
        songId: song.id,
        song,
        focus: true,
        preferStageMode: true,
        ts: Date.now(),
      });
      broadcastSse('library_changed', { reason: 'yt_import', songId: song.id, ts: Date.now() });

      if (needsAiAnalysis) {
        (async () => {
          try {
            const st = readSettings();
            const localYtAudio = song.audioFile ? getMediaFilePath(song.id, song.audioFile) : null;
            if (localYtAudio && fs.existsSync(localYtAudio)) {
              const syncRes = await syncLyricsWithAudio({
                apiKey,
                model: st.model,
                audioPath: localYtAudio,
                mimeType: song.audioMime,
                cues: [],
                durationSec: song.durationSec,
                title: song.title,
                styleTags: song.styleTags,
                includeNotes: true,
              });
              song = updateSong(song.id, buildAiSyncSongPatch(song, syncRes));
            } else {
              const tr = await transcribeYouTubeAudio({
                apiKey,
                model: st.model,
                videoId: song.youtubeId,
                videoTitle: song.title,
                durationSec: song.durationSec,
              });
              const patch = buildAiSyncSongPatch(song, {
                ...tr,
                timingSource: tr.isInstrumental ? 'ai-instrumental' : 'ai-youtube',
                confidence: 0.85,
              });
              if (Object.keys(tr.englishMap || {}).length > 0) patch.tracks.english = tr.englishMap;
              if (Object.keys(tr.phoneticMap || {}).length > 0) patch.tracks.phonetic = tr.phoneticMap;
              song = updateSong(song.id, patch);
            }
            await maybeAutoTranslateSong(song.id).catch(() => null);
            broadcastSse('import_progress', {
              source: 'extension',
              kind: 'youtube',
              stage: 'ready',
              message: song.isInstrumental
                ? `AI detected instrumental & generated ${song.noteCues?.length || 0} note phrases for “${song.title}”!`
                : `AI synced ${song.cues?.length || 0} lyric lines & ${song.noteCues?.length || 0} note phrases for “${song.title}”!`,
              songId: song.id,
              song,
              ts: Date.now(),
            });
            broadcastSse('library_changed', { reason: 'yt_ai_synced', songId: song.id, ts: Date.now() });
            scheduleAutoCloudSync(notifyLibrarySynced);
          } catch (err) {
            console.warn('[LyricStage] YouTube background AI transcription failed:', err?.message || err);
          }
        })();
      }

      return res.json({
        ok: true,
        kind: 'youtube',
        song,
        reused: Boolean(existing),
        cueCount: song.cues?.length || 0,
        noteCount: song.noteCues?.length || 0,
        fromYouTubeCaptions: false,
        autoSyncing: needsAiAnalysis,
      });
    }

    return res.status(400).json({ error: 'Unsupported URL. Send a suno.com song link or youtube.com video link.' });
  } catch (err) {
    broadcastSse('import_progress', {
      source: 'extension',
      stage: 'error',
      message: err?.message || 'Import failed.',
      ts: Date.now(),
    });
    return res.status(400).json({ error: err?.message || 'Failed to import link from extension.' });
  }
});

/**
 * Smart Database-First YouTube Lyric Cascade:
 *   1) Gold-standard YouTube manual karaoke beats (`yt-karaoke`)
 *   2) Real lyric databases (LRCLIB + NetEase synced LRC) auto-calibrated to the actual audio intro/offset!
 *   3) Manual YouTube CC (verified against audio vocal envelope)
 *   4) YouTube auto-ASR audited by `evaluateCaptionQuality`:
 *      - `'good'` -> refine cadence beats and use directly
 *      - `'partial'` -> if DB had verified plain lyrics, align DB lyrics; else keep good ASR + fill missed vocal gaps
 *      - `'poor'` -> reject ASR! Use DB verified plain lyrics for forced alignment, or chunked AI transcription
 *   5) Plain verified DB lyrics (LRCLIB plain / Lyrics.ovh) -> guide cues for AI forced alignment (never guesses words!)
 */
async function resolveSmartYouTubeLyrics({
  title = '',
  artist = '',
  durationSec = 0,
  ytInfo = null,
  audioPath = null,
  skipCaptions = false,
} = {}) {
  if (skipCaptions) {
    return {
      cues: [],
      rawLyrics: '',
      timingSource: 'none',
      lyricsOrigin: 'none',
      syncConfidence: null,
      sourceLanguage: ytInfo?.sourceLanguage || 'auto',
      dbSource: '',
      aiMode: 'none',
      offsetAppliedMs: 0,
      qualityReport: null,
    };
  }

  const hasAudio = Boolean(audioPath && fs.existsSync(audioPath));
  const vocalEnv = hasAudio ? await extractAudioVocalEnvelope(audioPath).catch(() => null) : null;
  const effDur = durationSec || ytInfo?.durationSec || (vocalEnv?.durationMs ? vocalEnv.durationMs / 1000 : 0);

  // 1) Gold-standard manual YouTube karaoke captions (already carry per-syllable beats)
  if (ytInfo?.hasKaraokeBeats && Array.isArray(ytInfo.cues) && ytInfo.cues.length >= 4) {
    return {
      cues: ytInfo.cues,
      rawLyrics: ytInfo.cues.map((c) => c.text).join('\n'),
      timingSource: 'yt-karaoke',
      lyricsOrigin: 'yt:karaoke',
      syncConfidence: 1,
      sourceLanguage: ytInfo.sourceLanguage || 'auto',
      dbSource: '',
      aiMode: 'none',
      offsetAppliedMs: 0,
      qualityReport: { quality: 'good', reason: 'yt-karaoke' },
    };
  }

  // 2) Query real lyric databases FIRST (LRCLIB + NetEase synced LRC, Lyrics.ovh plain) so we don't guess!
  const dbRes = await resolveLocalTrackLyrics({
    title: title || ytInfo?.title || '',
    artist: artist || ytInfo?.artist || '',
    durationSec: effDur,
  }).catch(() => null);

  if (dbRes?.found && dbRes.synced && Array.isArray(dbRes.cues) && dbRes.cues.length >= 3) {
    let finalCues = dbRes.cues;
    let offsetAppliedMs = 0;
    if (hasAudio && vocalEnv) {
      const ref = await refineCuesWithAudioCadence(finalCues, audioPath, {
        env: vocalEnv,
        autoCalibrateOffset: true,
        maxOffsetShiftMs: 12000,
      }).catch(() => null);
      if (ref?.cues) {
        finalCues = ref.cues;
        offsetAppliedMs = ref.offsetAppliedMs || 0;
      }
    }
    return {
      cues: finalCues,
      rawLyrics: finalCues.map((c) => c.text).join('\n'),
      timingSource: dbRes.timingSource || 'lrclib',
      lyricsOrigin: originFromDbSource(dbRes.source || 'lrclib', { autoAligned: Boolean(offsetAppliedMs) }),
      syncConfidence: 0.94,
      sourceLanguage: ytInfo?.sourceLanguage || 'auto',
      dbSource: dbRes.source || 'lrclib',
      aiMode: 'none',
      offsetAppliedMs,
      qualityReport: { quality: 'good', reason: `db-${dbRes.source || 'lrclib'}` },
    };
  }

  // 3) Evaluate YouTube manual or auto-ASR captions against real vocal envelope
  const ytCues = Array.isArray(ytInfo?.cues) ? ytInfo.cues : [];
  const isManualYt = ytInfo?.captionTier === 'manual';
  const qualityReport = evaluateCaptionQuality(ytCues, vocalEnv, effDur);

  if (ytCues.length > 0 && qualityReport.quality === 'good') {
    let finalCues = ytCues;
    let offsetAppliedMs = 0;
    if (hasAudio && vocalEnv) {
      const ref = await refineCuesWithAudioCadence(finalCues, audioPath, {
        env: vocalEnv,
        autoCalibrateOffset: true,
        maxOffsetShiftMs: 3000,
      }).catch(() => null);
      if (ref?.cues) {
        finalCues = ref.cues;
        offsetAppliedMs = ref.offsetAppliedMs || 0;
      }
    }
    return {
      cues: finalCues,
      rawLyrics: finalCues.map((c) => c.text).join('\n'),
      timingSource: isManualYt ? 'yt-cc' : 'yt-asr',
      lyricsOrigin: offsetAppliedMs
        ? appendAutoAlignOrigin(isManualYt ? 'yt:cc' : 'yt:asr')
        : isManualYt
          ? 'yt:cc'
          : 'yt:asr',
      syncConfidence: isManualYt ? 0.93 : 0.88,
      sourceLanguage: ytInfo?.sourceLanguage || 'auto',
      dbSource: '',
      aiMode: 'none',
      offsetAppliedMs,
      qualityReport,
    };
  }

  // 4) Verified plain lyrics from DB beat broken/partial auto-ASR — align real words with AI instead of guessing!
  if (dbRes?.found && dbRes.rawLyrics && Array.isArray(dbRes.cues) && dbRes.cues.length >= 3) {
    return {
      cues: dbRes.cues,
      rawLyrics: dbRes.rawLyrics,
      timingSource: 'bpm',
      lyricsOrigin: originFromDbSource(dbRes.source || 'lrclib-plain'),
      syncConfidence: null,
      sourceLanguage: ytInfo?.sourceLanguage || 'auto',
      dbSource: dbRes.source || 'lrclib-plain',
      aiMode: 'align',
      offsetAppliedMs: 0,
      qualityReport,
    };
  }

  // 5) Partial YouTube captions (e.g. ASR got 60% right, skipped a chorus): keep valid lines + recover ONLY missed gaps!
  if (ytCues.length > 0 && qualityReport.quality === 'partial') {
    let finalCues = ytCues;
    if (hasAudio && vocalEnv) {
      const ref = await refineCuesWithAudioCadence(finalCues, audioPath, {
        env: vocalEnv,
        autoCalibrateOffset: false,
      }).catch(() => null);
      if (ref?.cues) finalCues = ref.cues;
    }
    return {
      cues: finalCues,
      rawLyrics: finalCues.map((c) => c.text).join('\n'),
      timingSource: isManualYt ? 'yt-cc' : 'yt-asr',
      lyricsOrigin: isManualYt ? 'yt:cc' : 'yt:asr',
      syncConfidence: 0.72,
      sourceLanguage: ytInfo?.sourceLanguage || 'auto',
      dbSource: '',
      aiMode: 'gap-recover',
      offsetAppliedMs: 0,
      qualityReport,
    };
  }

  // 6) Captions missing or poor (mostly [Music], sparse, or hallucinated loop): full chunked AI transcription
  return {
    cues: [],
    rawLyrics: '',
    timingSource: 'none',
    lyricsOrigin: 'none',
    syncConfidence: null,
    sourceLanguage: ytInfo?.sourceLanguage || 'auto',
    dbSource: '',
    aiMode: 'transcribe',
    offsetAppliedMs: 0,
    qualityReport,
  };
}

app.post('/api/songs/import/youtube/preview', async (req, res) => {
  try {
    const url = String(req.body?.url || '').trim();
    if (!isYouTubeUrl(url)) {
      return res.status(400).json({ error: 'Please paste a valid YouTube URL.' });
    }
    const info = await inspectYouTubeVideo(url, req.body?.captionLang || 'auto');
    const mood = inferMood({
      title: info.title,
      styleTags: info.styleTags,
      lyrics: info.cues.slice(0, 12).map((c) => c.text).join('\n'),
    });
    res.json({
      preview: {
        youtubeId: info.youtubeId,
        title: info.title,
        artist: info.artist,
        durationSec: info.durationSec,
        thumbnailUrl: info.thumbnailUrl,
        styleTags: info.styleTags,
        sourceLanguage: info.sourceLanguage,
        captionTier: info.captionTier,
        selectedTrackLang: info.selectedTrackLang,
        availableCaptions: info.availableCaptions,
        cueCount: info.cues.length,
        hasKaraokeBeats: info.hasKaraokeBeats,
        hasManualEnglish: Boolean(info.englishTrackMap),
        moodSummary: { id: mood.id, label: mood.label, accent: mood.palette.accent },
      },
    });
  } catch (err) {
    res.status(err?.code === 'YOUTUBE_PRIVATE' ? 403 : 400).json({
      error: err?.message || 'Could not inspect YouTube video.',
      code: err?.code || 'YOUTUBE_ERROR',
    });
  }
});

app.post('/api/songs/import/youtube', async (req, res) => {
  try {
    const url = String(req.body?.url || '').trim();
    const captionLang = String(req.body?.captionLang || 'auto');
    const skipCaptions = Boolean(req.body?.skipCaptions);
    const overrideLyrics = typeof req.body?.rawLyrics === 'string' ? req.body.rawLyrics.trim() : '';
    const forceNew = Boolean(req.body?.forceNew);

    const info = await inspectYouTubeVideo(url, captionLang);
    const existing = !forceNew ? findSongByExternalId('youtube', info.youtubeId) : null;
    const songId = existing ? existing.id : createSongId('yt');
    const mediaDir = ensureSongMediaDir(songId);

    const thumb = await downloadYouTubeThumbnail(info.youtubeId, info.thumbnailUrl, mediaDir);
    const shouldDownloadAudio = req.body?.downloadAudio !== false;
    const existingAudioPath = existing?.audioFile ? getMediaFilePath(songId, existing.audioFile) : null;
    const hasExistingAudio = Boolean(
      existingAudioPath && fs.existsSync(existingAudioPath) && fs.statSync(existingAudioPath).size > 4096
    );
    let dlAudio = null;
    let audioError = '';
    if (shouldDownloadAudio && !hasExistingAudio) {
      try {
        dlAudio = await downloadYouTubeAudio(info.youtubeId, mediaDir, { preferMp3: true });
      } catch (dlErr) {
        audioError = dlErr?.message || 'Could not download YouTube audio.';
      }
    }

    const finalAudioFile = dlAudio?.fileName || (hasExistingAudio ? existing.audioFile : '');
    const finalAudioMime = dlAudio?.mimeType || (hasExistingAudio ? existing.audioMime : '');
    const finalAudioSource = dlAudio ? 'yt-download' : (hasExistingAudio ? (existing.audioSource || 'yt-download') : '');
    const resolvedYtAudioPath = finalAudioFile ? getMediaFilePath(songId, finalAudioFile) : null;

    let cues = [];
    let sections = [];
    let rawLyrics = '';
    let timingSource = 'none';
    let styleTags = req.body?.styleTags?.trim() || info.styleTags;
    let bpm = existing?.bpm || null;
    const keepExistingAi =
      !overrideLyrics &&
      existing &&
      ['ai-word', 'ai-line', 'ai-youtube', 'ai-instrumental', 'manual'].includes(existing.timingSource) &&
      ((existing.cues?.length || 0) > 0 || (existing.noteCues?.length || 0) > 0);

    if (overrideLyrics) {
      const parsed = parseLyricBlock(overrideLyrics, {
        title: info.title,
        artist: info.artist,
        styleTags,
        durationSec: info.durationSec,
      });
      cues = parsed.cues;
      sections = parsed.sections;
      rawLyrics = parsed.rawLyrics;
      styleTags = parsed.styleTags;
      bpm = parsed.bpm;
      timingSource = 'bpm';
    } else if (keepExistingAi) {
      cues = existing.cues || [];
      rawLyrics = existing.rawLyrics || '';
      timingSource = existing.timingSource;
    }

    const mood = inferMood({
      title: info.title,
      styleTags,
      lyrics: rawLyrics.slice(0, 600),
      bpm,
    });

    const tracks = keepExistingAi ? { ...(existing?.tracks || {}) } : {};

    let song = upsertSong({
      id: songId,
      source: 'youtube',
      sourceUrl: info.sourceUrl,
      externalId: info.youtubeId,
      youtubeId: info.youtubeId,
      remoteCoverUrl: info.thumbnailUrl || `https://i.ytimg.com/vi/${info.youtubeId}/hqdefault.jpg`,
      title: req.body?.title?.trim() || info.title,
      artist: req.body?.artist?.trim() || info.artist,
      artistHandle: '',
      coverFile: thumb?.fileName || existing?.coverFile || '',
      coverUrl: thumb ? mediaUrl(songId, thumb.fileName) : info.thumbnailUrl,
      avatarUrl: '',
      audioFile: finalAudioFile,
      audioMime: finalAudioMime,
      audioUrl: finalAudioFile ? mediaUrl(songId, finalAudioFile) : '',
      audioSource: finalAudioSource,
      audioProtected: false,
      durationSec: info.durationSec,
      bpm,
      styleTags,
      displayTags: info.displayTags,
      rawLyrics,
      sections,
      cues,
      noteCues: keepExistingAi ? existing.noteCues || [] : [],
      musicalKey: keepExistingAi ? existing.musicalKey || '' : '',
      isInstrumental: keepExistingAi ? Boolean(existing.isInstrumental) : false,
      tracks,
      sourceLanguage: keepExistingAi ? existing.sourceLanguage || 'auto' : 'auto',
      timingSource,
      ...buildLyricsMeta({
        origin: overrideLyrics
          ? 'manual:paste'
          : keepExistingAi
            ? existing.lyricsOrigin || 'ai:word'
            : 'none',
      }),
      syncConfidence: keepExistingAi ? existing.syncConfidence : null,
      syncOffsetMs: existing?.syncOffsetMs || 0,
      mood,
      favorite: existing?.favorite || false,
    });

    let musicPath = '';
    if (song.audioFile) {
      const mr = await ensureSongAudioAsMp3AndMirror(song.id, {
        convertToMp3: true,
        mirrorToMusic: true,
      }).catch(() => null);
      if (mr?.song) song = mr.song;
      if (mr?.musicMirror?.filePath) musicPath = mr.musicMirror.filePath;
    }

    // Pure AI-first analysis on import (when API key is available & not already AI-analyzed)
    const shouldAutoAi =
      req.body?.autoSync !== false &&
      req.body?.autoSync !== 'false' &&
      !skipCaptions &&
      !keepExistingAi &&
      Boolean(resolveApiKey());

    if (shouldAutoAi) {
      const apiKey = resolveApiKey();
      const st = readSettings();
      const resolvedAudio = song.audioFile ? getMediaFilePath(song.id, song.audioFile) : null;
      try {
        if (resolvedAudio && fs.existsSync(resolvedAudio)) {
          const syncRes = await syncLyricsWithAudio({
            apiKey,
            model: st.model,
            audioPath: resolvedAudio,
            mimeType: song.audioMime,
            cues: overrideLyrics ? song.cues : [],
            durationSec: song.durationSec,
            title: song.title,
            styleTags: song.styleTags,
            includeNotes: true,
          });
          song = updateSong(song.id, buildAiSyncSongPatch(song, syncRes)) || song;
        } else {
          const tr = await transcribeYouTubeAudio({
            apiKey,
            model: st.model,
            videoId: song.youtubeId,
            videoTitle: song.title,
            durationSec: song.durationSec,
          });
          const patch = buildAiSyncSongPatch(song, {
            ...tr,
            timingSource: tr.isInstrumental ? 'ai-instrumental' : 'ai-youtube',
            confidence: 0.85,
          });
          if (Object.keys(tr.englishMap || {}).length > 0) patch.tracks.english = tr.englishMap;
          if (Object.keys(tr.phoneticMap || {}).length > 0) patch.tracks.phonetic = tr.phoneticMap;
          song = updateSong(song.id, patch) || song;
        }
      } catch (aiErr) {
        console.warn('[LyricStage] YouTube import AI analysis skipped:', aiErr?.message || aiErr);
      }
    }

    if (Array.isArray(song.cues) && song.cues.length > 0) {
      const autoTr = await maybeAutoTranslateSong(song.id, {
        overrideEnabled: req.body?.autoTranslate,
        overrideLang: req.body?.autoTranslateLang,
      });
      if (autoTr) song = autoTr;
    }

    res.json({
      song,
      reused: Boolean(existing),
      audioDownloaded: Boolean(song.audioFile),
      audioFormat: song.audioFile ? path.extname(song.audioFile).slice(1).toLowerCase() : '',
      musicPath: musicPath || undefined,
      audioError: audioError || undefined,
    });
  } catch (err) {
    res.status(err?.code === 'YOUTUBE_PRIVATE' ? 403 : 400).json({
      error: err?.message || 'Failed to import YouTube video.',
      code: err?.code || 'YOUTUBE_ERROR',
    });
  }
});

// Download audio-only MP3 + cover photo (supports YouTube, Suno, Cloud DB, Drive backup & Music folder!)
app.post('/api/songs/:id/download-audio', async (req, res) => {
  try {
    let song = getSong(req.params.id);
    if (!song) return res.status(404).json({ error: 'Song not found.' });

    const mediaDir = ensureSongMediaDir(song.id);
    const patch = {};
    const force = Boolean(req.body?.force);

    // 1) Ensure thumbnail/cover photo for YouTube tracks
    if (song.source === 'youtube' && song.youtubeId) {
      const hasCover =
        song.coverFile &&
        (() => {
          const cp = getMediaFilePath(song.id, song.coverFile);
          return cp && fs.existsSync(cp) && fs.statSync(cp).size > 512;
        })();
      if (!hasCover) {
        const thumb = await downloadYouTubeThumbnail(song.youtubeId, song.remoteCoverUrl || '', mediaDir);
        if (thumb) {
          patch.coverFile = thumb.fileName;
          patch.coverUrl = mediaUrl(song.id, thumb.fileName);
        }
      }
    }

    // 2) Already cached locally? Ensure MP3 + mirror to Music/LyricStage/!
    const existingPath = song.audioFile ? getMediaFilePath(song.id, song.audioFile) : null;
    if (!force && existingPath && fs.existsSync(existingPath) && fs.statSync(existingPath).size > 4096) {
      if (Object.keys(patch).length > 0) song = updateSong(song.id, patch);
      const prep = await ensureSongAudioAsMp3AndMirror(song.id, { convertToMp3: true, mirrorToMusic: true });
      if (prep.song) song = prep.song;
      res.locals.skipAutoSync = Object.keys(patch).length === 0 && !prep.converted;
      return res.json({
        ok: true,
        fromCache: true,
        song,
        audioFormat: path.extname(song.audioFile || '.mp3').slice(1).toLowerCase(),
        convertedToMp3: prep.converted,
        musicPath: prep.musicMirror?.filePath || '',
      });
    }

    // 3) Check Music/LyricStage -> Primary Cloud DB -> Google Drive Backup first!
    if (!force) {
      const rec = await tryRecoverSongAudioFromStorage(song, { convertToMp3: true, mirrorToMusic: true }).catch(() => null);
      if (rec?.song) {
        if (Object.keys(patch).length > 0) rec.song = updateSong(song.id, patch);
        broadcastSse('library_changed', { reason: 'audio_recovered', songId: song.id, ts: Date.now() });
        return res.json({
          ok: true,
          fromCache: false,
          recoveredFrom: rec.source,
          song: rec.song,
          audioFormat: path.extname(rec.song.audioFile || '.mp3').slice(1).toLowerCase(),
          musicPath: rec.musicMirror?.filePath || '',
        });
      }
    }

    // 4) Suno track: try unencoded Suno CDN URLs (never bypass custom encoding/DRM!)
    if (song.source === 'suno') {
      const extUuid = String(song.externalId || '').trim().toLowerCase();
      const candidates = [];
      if (song.remoteAudioUrl && !song.audioProtected) candidates.push(song.remoteAudioUrl);
      if (extUuid) {
        candidates.push(
          `https://cdn1.suno.ai/${extUuid}.mp3`,
          `https://cdn2.suno.ai/${extUuid}.mp3`,
          `https://cdn1.suno.ai/${extUuid}.m4a`
        );
      }
      for (const u of [...new Set(candidates)]) {
        const dl = await downloadRemoteAudioUrl(u, mediaDir).catch(() => null);
        if (dl) {
          patch.audioFile = dl.fileName;
          patch.audioMime = dl.mimeType;
          patch.audioUrl = mediaUrl(song.id, dl.fileName);
          patch.audioSource = 'suno-cdn';
          patch.audioProtected = false;
          let updated = updateSong(song.id, patch);
          const prep = await ensureSongAudioAsMp3AndMirror(song.id, { convertToMp3: true, mirrorToMusic: true });
          if (prep.song) updated = prep.song;
          broadcastSse('library_changed', { reason: 'suno_audio_downloaded', songId: song.id, ts: Date.now() });
          return res.json({
            ok: true,
            fromCache: false,
            song: updated,
            audioFormat: path.extname(updated.audioFile || '.mp3').slice(1).toLowerCase(),
            musicPath: prep.musicMirror?.filePath || '',
          });
        }
      }
      return res.status(400).json({
        error:
          'Suno blocks direct unauthenticated MP3 downloads (HTTP 403 / encoded stream). Download your MP3 from Suno once and drop it into Music\\LyricStage or click Attach MP3 — it will sync to your Cloud DB & phone automatically.',
        code: 'SUNO_PROTECTED',
      });
    }

    if (song.source !== 'youtube' || !song.youtubeId) {
      return res.status(400).json({ error: 'No audio found in Music folder, Cloud DB, or Drive backup. Attach an MP3 manually.' });
    }

    // 5) YouTube download via yt-dlp + direct ffmpeg MP3 conversion + mirror to Music/LyricStage/
    const audio = await downloadYouTubeAudio(song.youtubeId, mediaDir, { preferMp3: true });
    patch.audioFile = audio.fileName;
    patch.audioMime = audio.mimeType;
    patch.audioUrl = mediaUrl(song.id, audio.fileName);
    patch.audioSource = 'yt-download';
    patch.audioProtected = false;

    let updated = updateSong(song.id, patch);
    const prep = await ensureSongAudioAsMp3AndMirror(song.id, { convertToMp3: false, mirrorToMusic: true });
    if (prep.song) updated = prep.song;
    broadcastSse('library_changed', { reason: 'yt_audio_downloaded', songId: song.id, ts: Date.now() });
    return res.json({
      ok: true,
      fromCache: false,
      song: updated,
      audioFormat: audio.ext.slice(1),
      convertedToMp3: audio.convertedToMp3,
      sizeBytes: audio.sizeBytes,
      musicPath: prep.musicMirror?.filePath || '',
    });
  } catch (err) {
    return res.status(400).json({
      error: err?.message || 'Could not download audio.',
      code: err?.code || 'YOUTUBE_AUDIO_ERROR',
    });
  }
});

// Hydrate missing YouTube audio-only files + thumbnails & Suno cover images across the library
app.post('/api/songs/hydrate-media', requireLocalOnly, async (_req, res) => {
  try {
    const count = await hydrateMissingRemoteMedia(
      (upd) => broadcastSse('library_changed', { reason: 'hydrated', songId: upd?.id, ts: Date.now() }),
      { hydrateYouTubeAudio: true, preferMp3: true }
    );
    res.locals.skipAutoSync = count === 0;
    return res.json({ ok: true, hydrated: count, songs: listSongs() });
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Media hydration failed.' });
  }
});

app.post(
  '/api/songs/import/paste',
  upload.fields([
    { name: 'audio', maxCount: 1 },
    { name: 'cover', maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      const rawLyrics = String(req.body?.rawLyrics || '').trim();
      const audioFile = req.files?.audio?.[0] || null;
      const coverFile = req.files?.cover?.[0] || null;
      const durationSec = Number(req.body?.durationSec) || 0;
      const bpmOverride = Number(req.body?.bpm) || null;

      if (!rawLyrics && !audioFile) {
        return res
          .status(400)
          .json({ error: 'Please paste lyrics or attach an audio file (MP3/M4A/WAV).' });
      }

      const songId = createSongId('local');
      const mediaDir = ensureSongMediaDir(songId);

      const savedAudio = audioFile
        ? saveUploadedBuffer(mediaDir, 'audio', audioFile, '.mp3', ALLOWED_AUDIO_EXTS)
        : null;
      const savedCover = coverFile
        ? saveUploadedBuffer(mediaDir, 'cover', coverFile, '.jpg', ALLOWED_IMAGE_EXTS)
        : null;

      const defaultTitleFromFile = audioFile
        ? path.basename(audioFile.originalname, path.extname(audioFile.originalname))
        : '';

      const resolvedTitle = req.body?.title?.trim() || defaultTitleFromFile || undefined;
      const resolvedArtist = req.body?.artist?.trim() || '';
      const resolvedRawLyrics = rawLyrics;

      const parsed = parseLyricBlock(resolvedRawLyrics, {
        title: resolvedTitle,
        artist: resolvedArtist,
        styleTags: req.body?.styleTags?.trim() || '',
        bpm: bpmOverride,
        durationSec,
      });

      const finalCues = parsed.cues;
      const finalTimingSource = parsed.cues.length > 0 ? 'bpm' : 'none';

      const mood = inferMood({
        title: parsed.title,
        styleTags: parsed.styleTags,
        lyrics: parsed.rawLyrics,
        bpm: parsed.bpm,
      });

      const song = upsertSong({
        id: songId,
        source: savedAudio ? 'local' : 'paste',
        sourceUrl: '',
        externalId: '',
        title: parsed.title,
        artist: parsed.artist || 'Custom Track',
        artistHandle: '',
        audioFile: savedAudio?.fileName || '',
        audioMime: savedAudio?.mimeType || '',
        audioUrl: savedAudio ? mediaUrl(songId, savedAudio.fileName) : '',
        coverFile: savedCover?.fileName || '',
        coverUrl: savedCover ? mediaUrl(songId, savedCover.fileName) : '',
        avatarUrl: '',
        durationSec: parsed.durationSec || 0,
        bpm: parsed.bpm,
        styleTags: parsed.styleTags,
        displayTags: parsed.displayTags,
        rawLyrics: parsed.rawLyrics,
        sections: parsed.sections,
        cues: finalCues,
        noteCues: [],
        musicalKey: '',
        isInstrumental: false,
        tracks: {},
        sourceLanguage: 'auto',
        timingSource: finalTimingSource,
        ...buildLyricsMeta({
          origin: parsed.cues.length > 0 ? 'manual:paste' : 'none',
        }),
        syncConfidence: null,
        syncOffsetMs: 0,
        mood,
        favorite: false,
      });

      let finalSong = song;
      if (savedAudio) {
        const mr = await ensureSongAudioAsMp3AndMirror(song.id, {
          convertToMp3: true,
          mirrorToMusic: true,
        }).catch(() => null);
        if (mr?.song) finalSong = mr.song;
      }

      const autoTr = await maybeAutoTranslateSong(finalSong.id, {
        overrideEnabled:
          req.body?.autoTranslate !== undefined
            ? req.body.autoTranslate === true || req.body.autoTranslate === 'true'
            : undefined,
        overrideLang: req.body?.autoTranslateLang,
      });
      res.json({ song: autoTr || finalSong });
    } catch (err) {
      res.status(400).json({ error: err?.message || 'Failed to save pasted song.' });
    }
  }
);

// ---------------------------------------------------------------------------
// Gemini AI Endpoints: Audio Lyrics + Sound Tracking + Musical Notes, Translation & Mood
// ---------------------------------------------------------------------------

app.post('/api/songs/:id/sync', async (req, res) => {
  const songId = req.params.id;
  if (_activeAiSongJobs.has(songId)) {
    return res.status(409).json({ error: 'AI analysis is already running for this song.' });
  }
  _activeAiSongJobs.add(songId);
  try {
    const song = getSong(songId);
    if (!song) return res.status(404).json({ error: 'Song not found.' });

    const settings = readSettings();
    const apiKey = resolveApiKey(req.body?.apiKey);
    const model = req.body?.model || settings.model;

    if (!apiKey) {
      return res.status(400).json({
        code: 'NO_KEY',
        error: 'Add your Gemini API key in Settings to analyze audio, lyrics, and musical notes with AI.',
      });
    }

    const audioPath = song.audioFile ? getMediaFilePath(song.id, song.audioFile) : null;
    const hasLocalAudio = Boolean(audioPath && fs.existsSync(audioPath));

    // YouTube song without local audio yet -> Gemini listens directly to the YouTube video!
    if (!hasLocalAudio && song.source === 'youtube' && song.youtubeId) {
      const tr = await transcribeYouTubeAudio({
        apiKey,
        model,
        videoId: song.youtubeId,
        videoTitle: song.title,
        durationSec: song.durationSec,
      });
      const patch = buildAiSyncSongPatch(song, {
        ...tr,
        timingSource: tr.isInstrumental ? 'ai-instrumental' : 'ai-youtube',
        confidence: 0.85,
      });
      if (Object.keys(tr.englishMap || {}).length > 0) patch.tracks.english = tr.englishMap;
      if (Object.keys(tr.phoneticMap || {}).length > 0) patch.tracks.phonetic = tr.phoneticMap;
      const updated = updateSong(song.id, patch);
      return res.json({
        song: updated,
        meta: {
          modelUsed: tr.modelUsed,
          timingSource: updated.timingSource,
          isInstrumental: updated.isInstrumental,
          cueCount: updated.cues?.length || 0,
          noteCount: updated.noteCues?.length || 0,
          musicalKey: updated.musicalKey || '',
        },
      });
    }

    if (!hasLocalAudio) {
      return res.status(400).json({
        error: 'Attach or download audio first (MP3/M4A/WAV) so Gemini AI can listen and track lyrics & notes.',
      });
    }

    // Pure AI listening directly on the actual audio file!
    // Only use existing lyrics as guide when the user explicitly pasted/edited them (`preserveUserLyrics: true` or pasted/Suno BPM sheet);
    // on force re-sync or YouTube/Local tracks, transcribe fresh directly from audio so wrong lyrics are completely fixed!
    const useExistingAsGuide =
      req.body?.preserveUserLyrics === true ||
      (!req.body?.ignoreExistingLyrics &&
        (song.source === 'paste' ||
          (song.source === 'suno' && Array.isArray(song.cues) && song.cues.length > 0 && song.timingSource === 'bpm')));
    const inputCues = useExistingAsGuide && Array.isArray(song.cues) ? song.cues : [];

    const result = await syncLyricsWithAudio({
      apiKey,
      model,
      audioPath,
      mimeType: song.audioMime,
      cues: inputCues,
      durationSec: song.durationSec,
      title: song.title,
      styleTags: song.styleTags,
      sourceLanguage: song.sourceLanguage,
      trustGuideWindows: false,
      includeNotes: req.body?.includeNotes !== false,
    });

    const patch = buildAiSyncSongPatch(song, result);
    const updated = updateSong(song.id, patch);
    res.json({
      song: updated,
      meta: {
        modelUsed: result.modelUsed,
        timingSource: updated.timingSource,
        confidence: result.confidence,
        isInstrumental: updated.isInstrumental,
        cueCount: updated.cues?.length || 0,
        noteCount: updated.noteCues?.length || 0,
        musicalKey: updated.musicalKey || '',
        recoveredGapLines: result.recoveredGapLines || 0,
      },
    });
  } catch (err) {
    res.status(err?.code === 'NO_KEY' ? 400 : 500).json({
      error: err?.message || 'AI audio sync failed.',
      code: err?.code || 'SYNC_ERROR',
    });
  } finally {
    _activeAiSongJobs.delete(songId);
  }
});

// Pure AI Musical Notes Generation (generates synced melody notes, chords, instruments & key from audio!)
app.post('/api/songs/:id/generate-notes', async (req, res) => {
  const songId = req.params.id;
  if (_activeAiSongJobs.has(songId)) {
    return res.status(409).json({ error: 'AI analysis is already running for this song.' });
  }
  _activeAiSongJobs.add(songId);
  try {
    const song = getSong(songId);
    if (!song) return res.status(404).json({ error: 'Song not found.' });

    const settings = readSettings();
    const apiKey = resolveApiKey(req.body?.apiKey);
    const model = req.body?.model || settings.model;
    if (!apiKey) {
      return res.status(400).json({
        code: 'NO_KEY',
        error: 'Add your Gemini API key in Settings to generate musical notes with AI.',
      });
    }

    const audioPath = song.audioFile ? getMediaFilePath(song.id, song.audioFile) : '';
    const hasLocalAudio = Boolean(audioPath && fs.existsSync(audioPath));
    const videoId = !hasLocalAudio && song.source === 'youtube' ? song.youtubeId : '';

    if (!hasLocalAudio && !videoId) {
      return res.status(400).json({
        error: 'Attach or download audio first to generate musical notes with AI.',
      });
    }

    const result = await generateNotesWithAi({
      apiKey,
      model,
      audioPath: hasLocalAudio ? audioPath : '',
      mimeType: song.audioMime,
      videoId,
      durationSec: song.durationSec || 0,
      title: song.title,
      styleTags: song.styleTags,
    });

    const hasLyrics = Array.isArray(song.cues) && song.cues.length > 0;
    const patch = {
      noteCues: result.noteCues,
      notesModel: result.modelUsed,
      notesUpdatedAt: Date.now(),
      ...(result.musicalKey ? { musicalKey: result.musicalKey } : {}),
      ...(result.bpm ? { bpm: result.bpm } : {}),
      ...(!hasLyrics && result.isInstrumental
        ? {
            isInstrumental: true,
            timingSource: 'ai-instrumental',
            ...buildLyricsMeta({ origin: 'ai:instrumental' }),
          }
        : {}),
    };
    const updated = updateSong(song.id, patch);
    res.json({
      ok: true,
      song: updated,
      meta: {
        modelUsed: result.modelUsed,
        noteCount: updated.noteCues?.length || 0,
        musicalKey: updated.musicalKey || '',
        bpm: updated.bpm || null,
        isInstrumental: Boolean(updated.isInstrumental),
      },
    });
  } catch (err) {
    res.status(err?.code === 'NO_KEY' ? 400 : 500).json({
      error: err?.message || 'AI musical note generation failed.',
      code: err?.code || 'NOTES_ERROR',
    });
  } finally {
    _activeAiSongJobs.delete(songId);
  }
});

// Offline Audio Vocal-Cadence Refinement & Auto Global Offset Calibration (FFmpeg, zero API cost — persists for PC & synced Android!)
app.post('/api/songs/:id/audio-cadence', async (req, res) => {
  try {
    const song = getSong(req.params.id);
    if (!song) return res.status(404).json({ error: 'Song not found.' });
    const audioPath = song.audioFile ? getMediaFilePath(song.id, song.audioFile) : null;
    if (!audioPath || !fs.existsSync(audioPath)) {
      return res.status(400).json({ error: 'Attach or download audio first to analyze vocal cadence.' });
    }
    if (!Array.isArray(song.cues) || song.cues.length === 0) {
      return res.status(400).json({ error: 'This song has no lyric cues yet.' });
    }
    const { cues, refinedCount, offsetAppliedMs, offsetConfidence } = await refineCuesWithAudioCadence(
      song.cues,
      audioPath,
      {
        overwriteExistingBeats: Boolean(req.body?.force),
        autoCalibrateOffset: Boolean(req.body?.autoCalibrateOffset),
        maxOffsetShiftMs: Number(req.body?.maxOffsetShiftMs) || 8000,
      }
    );
    const updated = updateSong(song.id, { cues }, { touchUpdatedAt: false });
    res.json({ ok: true, refinedCount, offsetAppliedMs, offsetConfidence, song: updated });
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Audio cadence analysis failed.' });
  }
});

// 1-Click Free Auto-Align: automatically detects global timing lag/lead AND refines color sweep pace against vocals!
app.post('/api/songs/:id/auto-align', async (req, res) => {
  try {
    const song = getSong(req.params.id);
    if (!song) return res.status(404).json({ error: 'Song not found.' });
    const audioPath = song.audioFile ? getMediaFilePath(song.id, song.audioFile) : null;
    if (!audioPath || !fs.existsSync(audioPath)) {
      return res.status(400).json({ error: 'Attach or download audio first to auto-align lyric timing.' });
    }
    if (!Array.isArray(song.cues) || song.cues.length === 0) {
      return res.status(400).json({ error: 'This song has no lyric cues yet.' });
    }
    const maxShift = Math.max(2000, Math.min(15000, Number(req.body?.maxShiftMs) || 10000));
    const { cues, refinedCount, offsetAppliedMs, offsetConfidence } = await refineCuesWithAudioCadence(
      song.cues,
      audioPath,
      {
        overwriteExistingBeats: true,
        autoCalibrateOffset: true,
        maxOffsetShiftMs: maxShift,
      }
    );
    const updated = updateSong(song.id, {
      cues,
      syncOffsetMs: 0,
      ...buildLyricsMeta({ origin: appendAutoAlignOrigin(inferLyricsOrigin(song)) }),
    });
    res.json({ ok: true, refinedCount, offsetAppliedMs, offsetConfidence, song: updated });
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Auto-align failed.' });
  }
});

app.post('/api/songs/:id/fetch-lyrics', async (req, res) => {
  try {
    const song = getSong(req.params.id);
    if (!song) return res.status(404).json({ error: 'Song not found.' });

    const audioPath = song.audioFile ? getMediaFilePath(song.id, song.audioFile) : '';
    const titleOverride = String(req.body?.title || '').trim();
    const artistOverride = String(req.body?.artist || '').trim();
    const result = await resolveLocalTrackLyrics({
      filePath: audioPath && fs.existsSync(audioPath) ? audioPath : '',
      title: titleOverride || song.title,
      artist: artistOverride || song.artist,
      durationSec: song.durationSec || 0,
    });

    if (!result || !result.found || (!result.cues?.length && !result.rawLyrics)) {
      return res.status(404).json({
        error: 'No embedded ID3 lyrics or database match (LRCLIB / NetEase / Lyrics.ovh) found for this track.',
      });
    }

    let finalCues = result.cues;
    let offsetAppliedMs = 0;
    if (result.synced && audioPath && fs.existsSync(audioPath)) {
      const ref = await refineCuesWithAudioCadence(finalCues, audioPath, {
        overwriteExistingBeats: true,
        autoCalibrateOffset: true,
        maxOffsetShiftMs: 12000,
      }).catch(() => null);
      if (ref?.cues) {
        finalCues = ref.cues;
        offsetAppliedMs = ref.offsetAppliedMs || 0;
      }
    }

    const patch = {
      rawLyrics: result.rawLyrics,
      cues: finalCues,
      timingSource: result.timingSource,
      ...buildLyricsMeta({
        origin: originFromDbSource(result.source, { autoAligned: Boolean(offsetAppliedMs) }),
      }),
      syncConfidence: result.synced ? 0.94 : null,
      syncOffsetMs: 0,
      tracks: {},
    };
    if (result.durationSec > 0 && !(song.durationSec > 0)) {
      patch.durationSec = result.durationSec;
    }
    if (
      result.artist &&
      (!song.artist || /^(local track|custom track|unknown|youtube)$/i.test(song.artist.trim()))
    ) {
      patch.artist = result.artist;
    }

    let updated = updateSong(song.id, patch);
    const autoTr = await maybeAutoTranslateSong(updated.id).catch(() => null);
    if (autoTr) updated = autoTr;

    res.json({
      ok: true,
      source: result.source,
      synced: result.synced,
      offsetAppliedMs,
      song: updated,
    });
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Failed to fetch lyrics.' });
  }
});

app.post('/api/songs/:id/transform', async (req, res) => {
  try {
    const song = getSong(req.params.id);
    if (!song) return res.status(404).json({ error: 'Song not found.' });
    if (!song.cues || song.cues.length === 0) {
      return res.status(400).json({ error: 'This song has no lyric lines yet. Run AI sync or paste lyrics first.' });
    }

    const mode = String(req.body?.mode || 'english').toLowerCase(); // 'english' | 'phonetic' | 'translate'
    const targetLangCode = String(req.body?.targetLang || (mode === 'english' ? 'en' : 'ar')).trim();
    const force = Boolean(req.body?.force);
    const trackKey =
      mode === 'phonetic' ? 'phonetic' : mode === 'english' ? 'english' : `lang:${targetLangCode}`;

    const existingTrack = song.tracks?.[trackKey];
    if (!force && isTrackCached(song.cues, existingTrack, trackKey)) {
      res.locals.skipAutoSync = true;
      return res.json({ song, trackKey, fromCache: true });
    }

    const settings = readSettings();
    const apiKey = resolveApiKey(req.body?.apiKey);
    const model = req.body?.model || settings.model;

    if (!apiKey) {
      return res.status(400).json({
        code: 'NO_KEY',
        error: 'Add your Gemini API key in Settings to generate translations and phonetic lyrics.',
      });
    }

    const result = await transformLyrics({
      apiKey,
      model,
      cues: song.cues,
      mode,
      targetLangCode,
      sourceLang: song.sourceLanguage,
      title: song.title,
      styleTags: song.styleTags,
    });

    const normalizedMap = normalizeTrackMapForCache(song.cues, result.map);
    const nextTracks = {
      ...(song.tracks || {}),
      [trackKey]: normalizedMap,
    };

    const patch = { tracks: nextTracks };
    if (result.detectedLanguage && (!song.sourceLanguage || song.sourceLanguage === 'auto')) {
      patch.sourceLanguage = result.detectedLanguage;
    }

    const updated = updateSong(song.id, patch);
    res.json({
      song: updated,
      trackKey,
      fromCache: false,
      meta: {
        modelUsed: result.modelUsed,
        filledCount: result.filledCount,
        totalCount: result.totalCount,
        detectedLanguage: result.detectedLanguage,
      },
    });
  } catch (err) {
    res.status(err?.code === 'NO_KEY' ? 400 : 500).json({
      error: err?.message || 'Lyric transformation failed.',
      code: err?.code || 'TRANSFORM_ERROR',
    });
  }
});

app.post('/api/songs/:id/mood/ai', async (req, res) => {
  try {
    const song = getSong(req.params.id);
    if (!song) return res.status(404).json({ error: 'Song not found.' });

    const settings = readSettings();
    const apiKey = resolveApiKey(req.body?.apiKey);
    const model = req.body?.model || settings.model;

    if (!apiKey) {
      return res.status(400).json({
        code: 'NO_KEY',
        error: 'Add your Gemini API key in Settings to generate an AI bespoke theme.',
      });
    }

    const { mood, modelUsed } = await designMoodTheme({
      apiKey,
      model,
      title: song.title,
      artist: song.artist,
      styleTags: song.styleTags,
      lyrics: song.rawLyrics,
      bpm: song.bpm,
      baseMood: song.mood,
    });

    const updated = updateSong(song.id, { mood });
    res.json({ song: updated, modelUsed });
  } catch (err) {
    res.status(err?.code === 'NO_KEY' ? 400 : 500).json({
      error: err?.message || 'Could not generate AI mood theme.',
      code: err?.code || 'MOOD_ERROR',
    });
  }
});

app.post('/api/songs/:id/insights', async (req, res) => {
  try {
    const song = getSong(req.params.id);
    if (!song) return res.status(404).json({ error: 'Song not found.' });
    const force = Boolean(req.body?.force);
    if (!force && song.insights?.summary) {
      res.locals.skipAutoSync = true;
      return res.json({ song, insights: song.insights, fromCache: true });
    }
    const lyrics =
      song.rawLyrics?.trim() || (song.cues || []).map((c) => c.text).join('\n').trim();
    if (!lyrics) {
      return res.status(400).json({ error: 'Add or sync lyrics first to analyze song meaning.' });
    }
    const settings = readSettings();
    const apiKey = resolveApiKey(req.body?.apiKey);
    const model = req.body?.model || settings.model;
    if (!apiKey) {
      return res.status(400).json({
        code: 'NO_KEY',
        error: 'Add your Gemini API key in Settings to unlock AI Song Insights.',
      });
    }
    const { insights, modelUsed } = await analyzeSongInsights({
      apiKey,
      model,
      title: song.title,
      artist: song.artist,
      styleTags: song.styleTags,
      lyrics,
      sourceLanguage: song.sourceLanguage,
    });
    const updated = updateSong(song.id, { insights });
    return res.json({ song: updated, insights, modelUsed, fromCache: false });
  } catch (err) {
    res.status(err?.code === 'NO_KEY' ? 400 : 500).json({
      error: err?.message || 'Could not analyze song insights.',
      code: err?.code || 'INSIGHTS_ERROR',
    });
  }
});

// ---------------------------------------------------------------------------
// Bidirectional Phone LAN Sync + Private GitHub Cloud Sync Endpoints
// ---------------------------------------------------------------------------

app.get('/api/sync/status', (_req, res) => {
  const st = readSettings();
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  const interfaces = getLanInterfaces(port);
  res.json({
    ok: true,
    deviceId: st.syncDeviceId,
    deviceName: st.syncDeviceName,
    lanEnabled: _lanListening || isLanModeEnabled(),
    discoveryPort: DISCOVERY_PORT,
    lanUrls: interfaces.map((i) => i.url),
    lanInterfaces: interfaces,
    pairing: getActivePairingSession(),
    pairedDevices: listPairedDevices(),
    cloudSync: {
      enabled: Boolean(st.cloudSyncEnabled),
      repo: st.cloudSyncRepo || '',
      branch: st.cloudSyncBranch || 'main',
      hasToken: Boolean(resolveCloudToken()),
      intervalMin: st.cloudSyncIntervalMin || 5,
      lastAt: st.cloudSyncLastAt || 0,
      lastStatus: st.cloudSyncLastStatus || '',
    },
    driveBackup: {
      enabled: Boolean(st.driveBackupEnabled),
      configured: isDriveBackupConfigured(st),
      dir: st.driveBackupDir || '',
      url: st.driveBackupUrl || '',
      hasToken: Boolean(resolveDriveBackupToken(st.driveBackupToken)),
      lastAt: st.driveBackupLastAt || 0,
      lastStatus: st.driveBackupLastStatus || '',
    },
    musicFolder: {
      dir: resolveMusicFolderDir(st.musicFolderDir || ''),
      autoMirror: st.autoMirrorMusicFolder !== false,
      ffmpegAvailable: Boolean(findFfmpegBinary()),
    },
  });
});

app.post('/api/sync/pair/start', requireLocalOnly, (req, res) => {
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  const interfaces = getLanInterfaces(port);
  const lans = interfaces.map((i) => i.url);
  const requestedUrl = typeof req.body?.preferredUrl === 'string' ? req.body.preferredUrl.trim() : '';
  const primaryLan = (requestedUrl && lans.includes(requestedUrl))
    ? requestedUrl
    : (lans[0] || `http://127.0.0.1:${port}`);
  const orderedLans = [primaryLan, ...lans.filter((u) => u !== primaryLan)];
  const session = createPairingSession({ lanUrl: primaryLan, lanUrls: orderedLans });
  res.json({
    ok: true,
    ...session,
    lanUrls: orderedLans,
    lanInterfaces: interfaces,
    lanEnabled: _lanListening || isLanModeEnabled(),
    discoveryPort: DISCOVERY_PORT,
  });
});

app.post('/api/sync/setup-code', requireLocalOnly, (req, res) => {
  try {
    const port = Number(process.env.PORT) || DEFAULT_PORT;
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    const lanUrls = getLanAddresses(port);
    const result = createEncryptedSetupCode({ pin, lanUrls });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err?.message || 'Could not generate encrypted setup code.' });
  }
});

app.post('/api/sync/pair/redeem', (req, res) => {
  try {
    const { code, deviceId, deviceName } = req.body || {};
    const result = redeemPairingCode(code, { deviceId, deviceName });
    broadcastSse('library_changed', { reason: 'device_paired', deviceName: deviceName || 'Phone', ts: Date.now() });
    res.json({ ok: true, version: APP_VERSION, ...result });
  } catch (err) {
    res.status(401).json({ error: err?.message || 'Pairing failed.', code: err?.code || 'PAIR_ERROR' });
  }
});

app.delete('/api/sync/devices/:deviceId', requireLocalOnly, (req, res) => {
  const ok = revokePairedDevice(req.params.deviceId);
  res.json({ ok, pairedDevices: listPairedDevices() });
});

// Authenticated Paired-Phone Remote Control, 1-Tap Handoff & LAN Turbo Video Clip Render
app.get('/api/sync/remote/state', requireSyncAuth, (_req, res) => {
  const st = readSettings();
  res.json({
    ok: true,
    deviceName: st.syncDeviceName || os.hostname() || 'LyricStage PC',
    hasFfmpeg: Boolean(findFfmpegBinary()),
    sseClients: _sseClients.size,
    state: _latestRemoteState,
  });
});

app.post('/api/sync/remote/command', requireSyncAuth, (req, res) => {
  const cmd = req.body || {};
  if (!cmd.command) return res.status(400).json({ error: 'Missing command.' });
  if (['handoffLoad', 'playSong', 'play', 'togglePlay'].includes(String(cmd.command))) {
    globalThis.__lyricstageOnRemoteHandoff?.();
  }
  broadcastSse('command', { ...cmd, fromPhone: true, ts: Date.now() });
  res.json({ ok: true, sseClients: _sseClients.size });
});

// Bulletproof "Send Phone -> PC" handoff:
// Accepts the full portable song metadata (so PC NEVER 404s on a phone-only song!),
// merges it immediately, checks whether audio needs uploading from phone, wakes Electron,
// and dispatches `handoffLoad` to the active PC UI!
app.post('/api/sync/remote/handoff', requireSyncAuth, (req, res) => {
  try {
    const body = req.body || {};
    const incomingSong = body.song && typeof body.song === 'object' ? body.song : null;
    let resolvedId = String(body.songId || incomingSong?.id || '').trim();
    if (!resolvedId) {
      return res.status(400).json({ error: 'Missing songId for handoff.' });
    }

    let existing = getSong(resolvedId);
    if (!existing && incomingSong?.externalId && (incomingSong.source === 'youtube' || incomingSong.source === 'suno')) {
      existing = findSongByExternalId(incomingSong.source, incomingSong.externalId);
      if (existing) resolvedId = existing.id;
    }

    let mergedNow = false;
    if (incomingSong && incomingSong.title) {
      const mRes = mergeSyncState({
        songs: [{ ...incomingSong, id: existing ? existing.id : resolvedId }],
        playlists: [],
        deletedSongs: {},
        deletedPlaylists: {},
      });
      mergedNow = Boolean(mRes.changed);
      existing =
        getSong(resolvedId) ||
        (incomingSong.externalId
          ? findSongByExternalId(incomingSong.source, incomingSong.externalId)
          : null);
      if (existing) resolvedId = existing.id;
    }

    if (!existing) {
      return res.status(404).json({
        error: 'Song not found on PC yet. Include song payload or sync once.',
      });
    }

    const audioPath = existing.audioFile ? getMediaFilePath(existing.id, existing.audioFile) : null;
    const hasAudioOnPc = Boolean(audioPath && fs.existsSync(audioPath) && fs.statSync(audioPath).size > 1024);
    const deferPlay = Boolean(body.deferPlay);

    if (mergedNow) {
      broadcastSse('library_changed', { reason: 'phone_handoff', songId: resolvedId, ts: Date.now() });
    }

    globalThis.__lyricstageOnRemoteHandoff?.();

    if (!deferPlay) {
      broadcastSse('command', {
        command: 'handoffLoad',
        songId: resolvedId,
        startSec: Math.max(0, Number(body.startSec) || 0),
        queueIds: Array.isArray(body.queueIds) ? body.queueIds : [],
        queueIndex: Number(body.queueIndex) || 0,
        shuffle: typeof body.shuffle === 'boolean' ? body.shuffle : undefined,
        repeatMode: typeof body.repeatMode === 'string' ? body.repeatMode : undefined,
        autoPlay: body.autoPlay !== false,
        fromPhone: true,
        ts: Date.now(),
      });
    }

    res.json({
      ok: true,
      resolvedSongId: resolvedId,
      hasAudioOnPc,
      needsAudioUpload: !hasAudioOnPc,
      sseClients: _sseClients.size,
      mergedNow,
    });
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Handoff to PC failed.' });
  }
});

app.post('/api/sync/songs/:id/rescan-lyrics', requireSyncAuth, async (req, res) => {
  const mode = RESCAN_MODES.includes(String(req.body?.mode || ''))
    ? String(req.body.mode)
    : 'ai_full';
  const outcome = await rescanSongWithLatestEngine(req.params.id, {
    mode,
    markAuditedAsCurrent: true,
  });
  if (!outcome.ok && outcome.detail === 'Song not found.') {
    return res.status(404).json({ error: 'Song not found on PC.' });
  }
  if (outcome.status === 'upgraded' || outcome.status === 'realigned') {
    broadcastSse('library_changed', {
      reason: 'phone_pc_rescan',
      songId: req.params.id,
      ts: Date.now(),
    });
    scheduleAutoCloudSync(notifyLibrarySynced, 400);
  }
  res.json({
    ...outcome,
    song: outcome.song ? stripSongForPortableSync(outcome.song) : null,
  });
});

app.post('/api/sync/songs/:id/export-video', requireSyncAuth, async (req, res) => {
  const song = getSong(req.params.id);
  if (!song) return res.status(404).json({ error: 'Song not found on PC.' });

  const aspect = String(req.body?.aspect || '9:16');
  const track = String(req.body?.track || 'original');
  const secondary = String(req.body?.secondary || 'none');
  const audioSource = String(req.body?.audioSource || 'original');
  const trimStartSec = Number(req.body?.trimStartSec) || 0;
  const trimEndSec = req.body?.trimEndSec != null ? Number(req.body.trimEndSec) : null;

  let audioPath = null;
  if (audioSource === 'instrumental' && song.stems?.instrumentalFile) {
    audioPath = getMediaFilePath(song.id, song.stems.instrumentalFile);
  }
  if (!audioPath || !fs.existsSync(audioPath)) {
    audioPath = song.audioFile ? getMediaFilePath(song.id, song.audioFile) : null;
  }
  if (!audioPath || !fs.existsSync(audioPath)) {
    return res.status(400).json({ error: 'PC does not have the audio file for this song yet.' });
  }
  let coverPath = song.coverFile ? getMediaFilePath(song.id, song.coverFile) : null;
  if (coverPath && !fs.existsSync(coverPath)) coverPath = null;

  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) ac.abort();
  });

  try {
    const rendered = await renderSongLyricVideo({
      song,
      audioPath,
      coverPath,
      aspect,
      track,
      secondary,
      trimStartSec,
      trimEndSec,
      signal: ac.signal,
      onProgress: (evt) => broadcastSse('video_export_progress', { songId: song.id, fromPhone: true, ...evt }),
    });
    const aspectTag = rendered.spec.id.replace(':', 'x');
    const fileName = safeDownloadFilename(`${song.title || 'karaoke'}-${aspectTag}`, 'mp4');
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    const stream = fs.createReadStream(rendered.outputPath);
    stream.on('close', () => rendered.cleanup());
    stream.on('error', () => {
      rendered.cleanup();
      if (!res.headersSent) res.status(500).end();
    });
    res.on('close', () => rendered.cleanup());
    stream.pipe(res);
  } catch (err) {
    if (err?.code === 'ABORTED') return;
    res.status(err?.code === 'FFMPEG_NOT_FOUND' ? 400 : 500).json({
      error: err?.message || 'Could not render lyric video on PC.',
    });
  }
});

app.get('/api/sync/config', requireSyncAuth, (_req, res) => {
  res.json({ ok: true, version: APP_VERSION, config: buildDeviceSyncConfig() });
});

// Bidirectional LAN delta exchange (PC <-> Phone, including missing MP3 detection both ways!)
app.post('/api/sync/exchange', requireSyncAuth, (req, res) => {
  try {
    const body = req.body || {};
    const clientAudioInv = body.audioInventory && typeof body.audioInventory === 'object' ? body.audioInventory : {};

    const merged = mergeSyncState({
      songs: body.songs || [],
      playlists: body.playlists || [],
      deletedSongs: body.deletedSongs || {},
      deletedPlaylists: body.deletedPlaylists || {},
    });

    const serverInv = buildAudioInventory();
    const snapshot = buildCloudSnapshot();

    const missingAudioOnServer = [];
    const availableAudioOnServer = [];
    const missingCoversOnServer = [];
    const availableCoversOnServer = [];

    for (const s of merged.songs) {
      const srv = serverInv[s.id] || { hasAudio: false, hasCover: false };
      const cli = clientAudioInv[s.id] || { hasAudio: false, hasCover: false };
      if (srv.hasAudio && !cli.hasAudio) {
        availableAudioOnServer.push({ id: s.id, ext: srv.audioExt, sizeBytes: srv.audioSizeBytes, source: s.source });
      } else if (!srv.hasAudio && cli.hasAudio) {
        missingAudioOnServer.push(s.id);
      }
      if (srv.hasCover && !cli.hasCover) {
        availableCoversOnServer.push({ id: s.id, ext: srv.coverExt });
      } else if (!srv.hasCover && cli.hasCover) {
        missingCoversOnServer.push(s.id);
      }
    }

    if (merged.changed) {
      broadcastSse('library_changed', { reason: 'lan_sync', added: merged.added, updated: merged.updated, deleted: merged.deleted, ts: Date.now() });
      scheduleAutoCloudSync(notifyLibrarySynced);
      hydrateMissingRemoteMedia(() => notifyLibrarySynced({ type: 'hydrated' })).catch(() => {});
    }

    res.json({
      ok: true,
      version: APP_VERSION,
      summary: { added: merged.added, updated: merged.updated, deleted: merged.deleted },
      snapshot,
      missingAudioOnServer,
      availableAudioOnServer,
      missingCoversOnServer,
      availableCoversOnServer,
    });
  } catch (err) {
    res.status(400).json({ error: err?.message || 'LAN sync exchange failed.' });
  }
});

app.get('/api/sync/songs/:id/audio', requireSyncAuth, (req, res) => {
  const song = getSong(req.params.id);
  if (!song || !song.audioFile) return res.status(404).json({ error: 'Audio not found on PC.' });
  const fullPath = getMediaFilePath(song.id, song.audioFile);
  if (!fullPath || !fs.existsSync(fullPath)) return res.status(404).json({ error: 'Audio file missing on disk.' });
  res.sendFile(fullPath);
});

app.post('/api/sync/songs/:id/audio', requireSyncAuth, upload.single('audio'), async (req, res) => {
  try {
    const song = getSong(req.params.id);
    if (!song) return res.status(404).json({ error: 'Song not found.' });
    if (!req.file) return res.status(400).json({ error: 'Missing audio file.' });
    const mediaDir = ensureSongMediaDir(song.id);
    const saved = saveUploadedBuffer(mediaDir, 'audio', req.file, '.mp3', ALLOWED_AUDIO_EXTS);
    let updated = updateSong(song.id, {
      audioFile: saved.fileName,
      audioMime: saved.mimeType,
      audioUrl: mediaUrl(song.id, saved.fileName),
      audioSource: song.audioSource || 'upload',
      audioProtected: false,
    });
    const prep = await ensureSongAudioAsMp3AndMirror(song.id, {
      convertToMp3: true,
      mirrorToMusic: true,
    }).catch(() => null);
    if (prep?.song) updated = prep.song;
    broadcastSse('library_changed', { reason: 'lan_audio_received', songId: song.id, ts: Date.now() });
    scheduleAutoCloudSync(notifyLibrarySynced, 800);
    res.json({ ok: true, fileName: updated.audioFile, sizeBytes: saved.sizeBytes, song: updated });
  } catch (err) {
    res.status(400).json({ error: err?.message || 'Audio upload failed.' });
  }
});

app.get('/api/sync/songs/:id/cover', requireSyncAuth, (req, res) => {
  const song = getSong(req.params.id);
  if (!song || !song.coverFile) return res.status(404).json({ error: 'Cover not found on PC.' });
  const fullPath = getMediaFilePath(song.id, song.coverFile);
  if (!fullPath || !fs.existsSync(fullPath)) return res.status(404).json({ error: 'Cover missing on disk.' });
  res.sendFile(fullPath);
});

app.post('/api/sync/songs/:id/cover', requireSyncAuth, upload.single('cover'), (req, res) => {
  try {
    const song = getSong(req.params.id);
    if (!song) return res.status(404).json({ error: 'Song not found.' });
    if (!req.file) return res.status(400).json({ error: 'Missing cover image.' });
    const mediaDir = ensureSongMediaDir(song.id);
    const saved = saveUploadedBuffer(mediaDir, 'cover', req.file, '.jpg', ALLOWED_IMAGE_EXTS);
    const updated = updateSong(song.id, {
      coverFile: saved.fileName,
      coverUrl: mediaUrl(song.id, saved.fileName),
    });
    res.json({ ok: true, fileName: saved.fileName, song: updated });
  } catch (err) {
    res.status(400).json({ error: err?.message || 'Cover upload failed.' });
  }
});

// On-demand audio proxy for paired Android devices: if a song is already cached on PC
// stream it immediately; otherwise download via PC's yt-dlp / Suno extractor and stream back.
app.post('/api/sync/fetch-audio', requireSyncAuth, async (req, res) => {
  let tmpDir = null;
  try {
    const body = req.body || {};
    const songId = String(body.songId || '').trim();
    const source = String(body.source || '').trim().toLowerCase();
    const youtubeId = String(body.youtubeId || '').trim();
    const rawUrl = String(body.url || '').trim();

    // 1) Serve already-cached PC audio for this song (or matching externalId)
    let existing = songId ? getSong(songId) : null;
    if (!existing && source === 'youtube' && youtubeId) {
      existing = findSongByExternalId('youtube', youtubeId);
    } else if (!existing && source === 'suno' && rawUrl) {
      const m = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(rawUrl);
      if (m) existing = findSongByExternalId('suno', m[0].toLowerCase());
    }
    if (existing?.audioFile) {
      const fullPath = getMediaFilePath(existing.id, existing.audioFile);
      if (fullPath && fs.existsSync(fullPath) && fs.statSync(fullPath).size >= 4096) {
        const ext = path.extname(fullPath).toLowerCase() || '.mp3';
        res.setHeader('X-LyricStage-Ext', ext);
        res.setHeader('Content-Type', existing.audioMime || (ext === '.m4a' ? 'audio/mp4' : 'audio/mpeg'));
        return res.sendFile(fullPath);
      }
    }

    const targetDir = existing
      ? ensureSongMediaDir(existing.id)
      : (tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-fetch-audio-')));

    let downloaded = null;
    if (source === 'youtube' || youtubeId || isYouTubeUrl(rawUrl)) {
      const vid = youtubeId || extractYouTubeId(rawUrl);
      if (!vid) return res.status(400).json({ error: 'Missing valid YouTube video ID.' });
      downloaded = await downloadYouTubeAudio(vid, targetDir, { preferMp3: true });
      if (existing && downloaded?.fileName) {
        updateSong(existing.id, {
          audioFile: downloaded.fileName,
          audioMime: downloaded.mimeType || 'audio/mpeg',
          audioUrl: mediaUrl(existing.id, downloaded.fileName),
          audioSource: 'yt-dlp',
        });
      }
    } else if (source === 'suno' || isSunoUrl(rawUrl)) {
      if (!isSunoUrl(rawUrl)) return res.status(400).json({ error: 'Missing valid Suno link.' });
      const extracted = await fetchSunoSong(rawUrl);
      const assets = await downloadSunoAssets(extracted, targetDir);
      if (assets?.audio?.filePath) {
        downloaded = assets.audio;
        if (existing && downloaded.fileName) {
          updateSong(existing.id, {
            audioFile: downloaded.fileName,
            audioMime: downloaded.mimeType || 'audio/mpeg',
            audioUrl: mediaUrl(existing.id, downloaded.fileName),
            audioSource: 'suno-cdn',
            audioProtected: false,
          });
        }
      }
    } else {
      return res.status(400).json({ error: 'Unsupported audio fetch source.' });
    }

    if (!downloaded?.filePath || !fs.existsSync(downloaded.filePath)) {
      return res.status(404).json({ error: 'PC could not download audio for this track.' });
    }

    const ext = path.extname(downloaded.filePath).toLowerCase() || '.mp3';
    res.setHeader('X-LyricStage-Ext', ext);
    res.setHeader('Content-Type', downloaded.mimeType || (ext === '.m4a' ? 'audio/mp4' : 'audio/mpeg'));
    res.sendFile(downloaded.filePath, () => {
      if (tmpDir) {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      }
    });
  } catch (err) {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
    res.status(502).json({ error: err?.message || 'PC audio fetch failed.' });
  }
});

// Private GitHub Cloud Sync admin routes (always enforces repo.private === true; JSON only, zero MP3s!)
app.post('/api/sync/cloud/setup', requireLocalOnly, async (req, res) => {
  try {
    const repo = String(req.body?.repo || '').trim();
    const token = resolveCloudToken(req.body?.token);
    const enabled = req.body?.enabled !== false;
    const createIfMissing = req.body?.createIfMissing !== false;
    const intervalMin = Math.max(2, Math.min(60, Number(req.body?.intervalMin) || 5));

    if (!enabled) {
      const updated = writeSettings({ cloudSyncEnabled: false, cloudSyncLastStatus: 'Paused' });
      return res.json({ ok: true, settings: sanitizeSettingsForClient(updated) });
    }

    const repoInfo = await ensurePrivateGitHubRepo(token, repo, { createIfMissing });
    const updated = writeSettings({
      cloudSyncEnabled: true,
      cloudSyncRepo: repoInfo.fullName,
      cloudSyncBranch: req.body?.branch?.trim() || repoInfo.defaultBranch || 'main',
      cloudSyncToken: req.body?.token && req.body.token !== '__KEEP__' ? req.body.token.trim() : '__KEEP__',
      cloudSyncIntervalMin: intervalMin,
    });
    startCloudSyncLoop(notifyLibrarySynced);
    pushAccountVaultToServer().catch(() => {});
    const syncRes = await syncWithGitHubCloud({ onChanged: notifyLibrarySynced });
    res.json({
      ok: syncRes.ok,
      created: repoInfo.created,
      repo: repoInfo.fullName,
      sync: syncRes,
      settings: sanitizeSettingsForClient(readSettings()),
      error: syncRes.error,
    });
  } catch (err) {
    res.status(400).json({ error: err?.message || 'Could not configure Cloud Sync.', code: err?.code });
  }
});

app.post('/api/sync/cloud/now', requireLocalOnly, async (_req, res) => {
  const result = await syncWithGitHubCloud({ onChanged: notifyLibrarySynced });
  res.status(result.ok ? 200 : 400).json({ ...result, settings: sanitizeSettingsForClient(readSettings()) });
});

app.post('/api/sync/cloud/encrypt-key', requireLocalOnly, async (req, res) => {
  try {
    const passphrase = String(req.body?.passphrase || '');
    const result = await pushEncryptedKeyVault(passphrase);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err?.message || 'Could not save encrypted key vault.' });
  }
});

app.post('/api/sync/cloud/decrypt-key', requireLocalOnly, async (req, res) => {
  try {
    const passphrase = String(req.body?.passphrase || '');
    const result = await pullEncryptedKeyVault(passphrase);
    res.json({ ...result, settings: sanitizeSettingsForClient(readSettings()) });
  } catch (err) {
    res.status(400).json({ error: err?.message || 'Could not unlock encrypted key vault.' });
  }
});

// User-owned Google Drive folder & Apps Script Web App sync / backup
app.post('/api/sync/drive/setup', requireLocalOnly, async (req, res) => {
  res.locals.skipAutoSync = true;
  try {
    const enabled = req.body?.enabled !== false;
    const patch = { driveBackupEnabled: enabled };
    if (typeof req.body?.dir === 'string') patch.driveBackupDir = req.body.dir.trim();
    if (typeof req.body?.url === 'string') patch.driveBackupUrl = req.body.url.trim();
    if (typeof req.body?.token === 'string' && req.body.token !== '__KEEP__') {
      patch.driveBackupToken = req.body.token.trim();
    }
    if (!enabled) {
      patch.driveBackupLastStatus = 'Paused';
      const upd = writeSettings(patch);
      return res.json({ ok: true, settings: sanitizeSettingsForClient(upd) });
    }
    const next = writeSettings(patch);
    if (!isDriveBackupConfigured(next)) {
      return res.status(400).json({
        error: 'Provide a local synced Google Drive folder path OR a Google Apps Script Web App URL + token.',
      });
    }
    startCloudSyncLoop(notifyLibrarySynced);
    pushAccountVaultToServer().catch(() => {});
    const syncRes = await syncWithDriveBackup({ onChanged: notifyLibrarySynced });
    return res.status(syncRes.ok ? 200 : 400).json({
      ok: Boolean(syncRes.ok),
      sync: syncRes,
      songs: listSongs(),
      settings: sanitizeSettingsForClient(readSettings()),
      error: syncRes.error,
    });
  } catch (err) {
    return res.status(400).json({ error: err?.message || 'Could not configure Google Drive backup.' });
  }
});

app.post('/api/sync/drive/now', requireLocalOnly, async (_req, res) => {
  res.locals.skipAutoSync = true;
  const result = await syncWithDriveBackup({ onChanged: notifyLibrarySynced });
  return res.status(result.ok ? 200 : 400).json({
    ...result,
    songs: listSongs(),
    playlists: listPlaylists(),
    settings: sanitizeSettingsForClient(readSettings()),
  });
});

app.post('/api/sync/all', requireLocalOnly, async (_req, res) => {
  res.locals.skipAutoSync = true;
  const results = await syncAllCloudBackends({ onChanged: notifyLibrarySynced });
  return res.json({
    ok: true,
    results,
    songs: listSongs(),
    playlists: listPlaylists(),
    settings: sanitizeSettingsForClient(readSettings()),
  });
});

// ---------------------------------------------------------------------------
// Zero-Knowledge Multi-User Account Directory (Email + Password -> Encrypted Links Vault)
// ---------------------------------------------------------------------------

let _activeListenPort = DEFAULT_PORT;

function triggerPostLoginFullSync(account) {
  startCloudSyncLoop(notifyLibrarySynced);
  broadcastSse('auth-status', {
    phase: 'syncing',
    account,
    message: 'Signed in! Pulling your library from your Google Drive / GitHub...',
  });
  return syncAllCloudBackends({
    onChanged: (info) => {
      notifyLibrarySynced(info);
      broadcastSse('auth-status', {
        phase: 'syncing',
        account,
        message: 'Syncing your songs, lyrics & cover art...',
        songsCount: listSongs().length,
      });
    },
    hydrateMedia: true,
  })
    .then((results) => {
      const songs = listSongs();
      const playlists = listPlaylists();
      broadcastSse('auth-status', {
        phase: 'ready',
        account,
        results,
        songsCount: songs.length,
        playlistsCount: playlists.length,
        message: `All synced! ${songs.length} songs ready.`,
      });
      notifyLibrarySynced({ type: 'auth-sync-complete', songsCount: songs.length });
      return results;
    })
    .catch((err) => {
      broadcastSse('auth-status', {
        phase: 'error',
        account,
        error: err?.message || 'Initial sync failed',
      });
      return null;
    });
}

app.get('/api/auth/status', requireLocalOnly, (_req, res) => {
  const st = readSettings();
  const songsCount = listSongs().length;
  const signedIn = Boolean(st.accountEmail && st.accountSessionToken);
  const directoryConfigured = Boolean(resolveAccountDirectoryUrl());

  return res.json({
    ok: true,
    signedIn,
    directoryConfigured,
    songsCount,
    account: signedIn
      ? {
          email: st.accountEmail,
          name: st.accountName || st.accountEmail,
          loggedInAt: st.accountLoggedInAt || 0,
          lastSyncedAt: st.accountLastSyncedAt || 0,
          vaultVersion: st.accountVaultVersion || 1,
        }
      : null,
  });
});

app.post('/api/auth/register', requireLocalOnly, async (req, res) => {
  res.locals.skipAutoSync = true;
  try {
    const { email, password, displayName } = req.body || {};
    const out = await registerAccount({ email, password, displayName });
    return res.status(201).json({
      ok: true,
      account: out.account,
      settings: sanitizeSettingsForClient(readSettings()),
      songs: listSongs(),
      playlists: listPlaylists(),
    });
  } catch (err) {
    return res.status(err?.status || 400).json({
      ok: false,
      code: err?.code,
      error: err?.message || 'Could not create account.',
    });
  }
});

app.post('/api/auth/login', requireLocalOnly, async (req, res) => {
  res.locals.skipAutoSync = true;
  try {
    const { email, password } = req.body || {};
    const out = await loginAccount({ email, password });

    const syncPromise = triggerPostLoginFullSync(out.account);
    if (req.body?.waitForSync) {
      await syncPromise;
    }
    return res.json({
      ok: true,
      account: out.account,
      restoredLinks: out.restoredLinks,
      settings: sanitizeSettingsForClient(readSettings()),
      songs: listSongs(),
      playlists: listPlaylists(),
    });
  } catch (err) {
    return res.status(err?.status || 401).json({
      ok: false,
      code: err?.code,
      error: err?.message || 'Login failed.',
    });
  }
});

app.post('/api/auth/sync-vault', requireLocalOnly, async (req, res) => {
  res.locals.skipAutoSync = true;
  try {
    const direction = String(req.body?.direction || 'both').toLowerCase();
    if (direction === 'push') {
      const pushed = await pushAccountVaultToServer({ displayName: req.body?.displayName });
      if (pushed.skipped) {
        return res.status(400).json({ ok: false, error: 'Sign in to your account first.' });
      }
      return res.json({
        ok: true,
        result: pushed,
        settings: sanitizeSettingsForClient(readSettings()),
      });
    }
    const pulled = await syncAccountVaultFromServer();
    if (direction === 'both') {
      await pushAccountVaultToServer().catch(() => {});
    }
    triggerPostLoginFullSync(pulled.account);
    return res.json({
      ok: true,
      account: pulled.account,
      settings: sanitizeSettingsForClient(readSettings()),
    });
  } catch (err) {
    return res.status(err?.status || 400).json({
      ok: false,
      error: err?.message || 'Could not sync account links.',
    });
  }
});

app.post('/api/auth/change-password', requireLocalOnly, async (req, res) => {
  res.locals.skipAutoSync = true;
  try {
    const { currentPassword, newPassword } = req.body || {};
    const result = await changeAccountPassword({ currentPassword, newPassword });
    return res.json({
      ok: true,
      result,
      settings: sanitizeSettingsForClient(readSettings()),
    });
  } catch (err) {
    return res.status(err?.status || 400).json({
      ok: false,
      error: err?.message || 'Could not change password.',
    });
  }
});

app.post('/api/auth/logout', requireLocalOnly, async (_req, res) => {
  res.locals.skipAutoSync = true;
  await logoutLocalAccount();
  return res.json({
    ok: true,
    settings: sanitizeSettingsForClient(readSettings()),
  });
});

app.post('/api/auth/delete-account', requireLocalOnly, async (req, res) => {
  res.locals.skipAutoSync = true;
  try {
    const { password } = req.body || {};
    await deleteRemoteAccount({ password });
    return res.json({
      ok: true,
      deleted: true,
      settings: sanitizeSettingsForClient(readSettings()),
    });
  } catch (err) {
    return res.status(err?.status || 400).json({
      ok: false,
      error: err?.message || 'Could not delete account.',
    });
  }
});

// ---------------------------------------------------------------------------
// Production SPA static assets
// ---------------------------------------------------------------------------

if (fs.existsSync(CLIENT_DIST_DIR)) {
  app.use(express.static(CLIENT_DIST_DIR));
  app.get(/^\/(?!api\/).*/, (_req, res) => {
    res.sendFile(path.join(CLIENT_DIST_DIR, 'index.html'));
  });
}

// Global error handler (including multer file-size errors)
app.use((err, _req, res, _next) => {
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'Uploaded file is too large (max 45 MB).' });
  }
  res.status(500).json({ error: err?.message || 'Unexpected server error.' });
});

export function startServer(port = DEFAULT_PORT, options = {}) {
  _activeListenPort = Number(port) || DEFAULT_PORT;
  const embedded = Boolean(options?.embedded);
  const lanEnabled = isLanModeEnabled();
  const host = lanEnabled ? '0.0.0.0' : '127.0.0.1';
  _lanListening = lanEnabled;
  startCloudSyncLoop(notifyLibrarySynced);
  // Kick off gentle background media hydration on boot (missing YT audio/covers & Suno covers)
  setTimeout(() => {
    hydrateMissingRemoteMedia(
      (upd) => notifyLibrarySynced({ type: 'hydrated', songId: upd?.id }),
      { hydrateYouTubeAudio: true, preferMp3: true }
    ).catch(() => {});
  }, 5000);

  // Auto-detect & resumably download Windows updates in the background (packaged/portable builds)
  if (process.platform === 'win32' && !fs.existsSync(path.join(ROOT_DIR, '.git'))) {
    const existingReady = readReadyUpdate(UPDATES_DIR, APP_VERSION);
    if (existingReady) {
      setTimeout(() => {
        try {
          globalThis.__lyricstageOnUpdateReady?.(existingReady);
        } catch {
          // ignore
        }
      }, 2500);
    } else {
      setTimeout(async () => {
        try {
          const { status, release: j } = await fetchLatestGitHubRelease();
          if (status !== 200 || !j) return;
          const tag = String(j.tag_name || `v${APP_VERSION}`);
          if (compareSemver(tag, APP_VERSION) <= 0) return;
          const assets = Array.isArray(j.assets) ? j.assets : [];
          const winPick = pickWindowsReleaseAsset(assets, detectWindowsRuntime());
          const winAsset = winPick.asset;
          if (!winAsset?.browser_download_url) return;
          const sumAsset = assets.find((a) => /^SHA256SUMS\.txt$/i.test(a?.name || '')) || null;
          startBackgroundPcUpdateDownload({
            hasUpdate: true,
            canSelfInstall: true,
            latestTag: tag,
            downloadUrl: winAsset.browser_download_url,
            assetName: winAsset.name || '',
            assetKind: winPick.kind,
            assetSizeBytes: Number(winAsset.size) || 0,
            checksumUrl: sumAsset?.browser_download_url || '',
            releaseUrl: j.html_url || `https://github.com/${GITHUB_REPO}/releases`,
          });
        } catch {
          // silent offline boot
        }
      }, 10000);
    }
  }

  if (lanEnabled) {
    startUdpDiscoveryResponder(_activeListenPort);
  }

  const srv = app.listen(_activeListenPort, host, () => {
    console.log(`LyricStage v${APP_VERSION} listening at http://127.0.0.1:${_activeListenPort}`);
    if (host === '0.0.0.0') {
      const ifaces = getLanInterfaces(_activeListenPort);
      if (ifaces.length) {
        console.log(
          `Phone / LAN Sync enabled (UDP discovery :${DISCOVERY_PORT}): ${ifaces
            .map((i) => `${i.name} -> ${i.url}`)
            .join(' | ')}`
        );
      }
    }
  });

  const gracefulShutdown = async () => {
    try {
      await Promise.race([
        flushPendingCloudSync(notifyLibrarySynced),
        new Promise((r) => setTimeout(r, 4000)),
      ]);
    } catch {
      // ignore
    }
    try {
      _udpDiscoverySocket?.close?.();
    } catch {
      // ignore
    }
    if (!embedded) {
      srv.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1000).unref();
    } else {
      srv.close();
    }
  };

  if (!embedded) {
    process.once('SIGINT', gracefulShutdown);
    process.once('SIGTERM', gracefulShutdown);
  }
  srv.gracefulShutdown = gracefulShutdown;
  return srv;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  startServer(DEFAULT_PORT);
}

export default app;
