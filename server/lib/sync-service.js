import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SYNC_DEVICES_PATH,
  ensureDataDirs,
  readSettings,
  resolveApiKey,
  resolveCloudToken,
  resolveDriveBackupToken,
  writeSettings,
} from './config.js';
import {
  ensureSongMediaDir,
  getMediaFilePath,
  getRawDb,
  mergeSyncState,
  toEpochMs,
  updateSong,
} from './library-store.js';
import {
  ensureSongAudioAsMp3AndMirror,
  isDriveBackupConfigured,
  syncWithDriveBackup,
  tryRecoverSongAudioFromStorage,
} from './cloud-media-sync.js';
import { downloadRemoteAudioUrl, downloadRemoteImageUrl } from './suno-extractor.js';
import { downloadYouTubeAudio, downloadYouTubeThumbnail } from './youtube-extractor.js';

const SYNC_FILE_PATH = 'lyricstage-sync.json';
const VAULT_FILE_PATH = 'vault.enc.json';
const SETUP_CODE_PREFIX = 'ls-setup-v1:';
const PBKDF2_ITERS = 120000;
const REPO_NAME_RE = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;

// Short-lived in-memory 6-digit pairing session (PC -> Phone first-use handshake)
let _activePairing = null;
let _syncInFlight = null;
let _pendingResync = false;
let _pendingOnChanged = null;
let _debounceTimer = null;
let _debounceDueAt = 0;
let _intervalTimer = null;
let _hydratingMediaPromise = null;

// ---------------------------------------------------------------------------
// AES-256-GCM + PBKDF2-SHA256 encrypted key envelope (matches Android CryptoVault!)
// ---------------------------------------------------------------------------

export function encryptSecretEnvelope(payloadObj, passphrase) {
  const pass = String(passphrase || '');
  if (pass.length < 4) {
    throw new Error('Sync passphrase must be at least 4 characters.');
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(pass, salt, PBKDF2_ITERS, 32, 'sha256');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    app: 'LyricStage',
    format: 'ls-vault-v1',
    kdf: 'pbkdf2-sha256',
    iterations: PBKDF2_ITERS,
    cipher: 'aes-256-gcm',
    saltB64: salt.toString('base64'),
    ivB64: iv.toString('base64'),
    tagB64: tag.toString('base64'),
    dataB64: ciphertext.toString('base64'),
    updatedAt: Date.now(),
  };
}

export function decryptSecretEnvelope(envelope, passphrase) {
  if (!envelope || envelope.format !== 'ls-vault-v1') {
    throw new Error('Unsupported encrypted vault format.');
  }
  const pass = String(passphrase || '');
  const iters = Number(envelope.iterations) || PBKDF2_ITERS;
  const salt = Buffer.from(envelope.saltB64, 'base64');
  const iv = Buffer.from(envelope.ivB64, 'base64');
  const tag = Buffer.from(envelope.tagB64, 'base64');
  const data = Buffer.from(envelope.dataB64, 'base64');
  const key = crypto.pbkdf2Sync(pass, salt, iters, 32, 'sha256');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    const out = Buffer.concat([decipher.update(data), decipher.final()]);
    return JSON.parse(out.toString('utf8'));
  } catch {
    const err = new Error('Wrong passphrase or corrupted encrypted vault.');
    err.code = 'BAD_PASSPHRASE';
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Paired device tokens & one-time 6-digit LAN pairing codes
// ---------------------------------------------------------------------------

function readPairedDevices() {
  ensureDataDirs();
  try {
    if (fs.existsSync(SYNC_DEVICES_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(SYNC_DEVICES_PATH, 'utf8'));
      if (Array.isArray(parsed?.devices)) return parsed.devices;
    }
  } catch {
    // ignore
  }
  return [];
}

function writePairedDevices(devices) {
  ensureDataDirs();
  const tmp = `${SYNC_DEVICES_PATH}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, devices }, null, 2), 'utf8');
  fs.renameSync(tmp, SYNC_DEVICES_PATH);
}

export function listPairedDevices() {
  return readPairedDevices().map((d) => ({
    deviceId: d.deviceId,
    deviceName: d.deviceName,
    pairedAt: d.pairedAt,
    lastSyncAt: d.lastSyncAt || d.pairedAt,
  }));
}

export function revokePairedDevice(deviceId) {
  const prev = readPairedDevices();
  const next = prev.filter((d) => d.deviceId !== deviceId);
  if (next.length === prev.length) return false;
  writePairedDevices(next);
  return true;
}

export function createPairingSession(lanInput = '', ttlMs = 10 * 60 * 1000) {
  const code = String(crypto.randomInt(100000, 1000000));
  const expiresAt = Date.now() + ttlMs;
  const isObj = lanInput && typeof lanInput === 'object' && !Array.isArray(lanInput);
  const rawList = isObj
    ? Array.isArray(lanInput.lanUrls)
      ? lanInput.lanUrls
      : []
    : Array.isArray(lanInput)
      ? lanInput
      : lanInput
        ? [String(lanInput)]
        : [];
  const lanUrls = [...new Set(rawList.map((u) => String(u || '').trim()).filter(Boolean))];
  const lanUrl = (isObj && lanInput.lanUrl) ? String(lanInput.lanUrl).trim() : (lanUrls[0] || '');
  if (lanUrl && !lanUrls.includes(lanUrl)) lanUrls.unshift(lanUrl);

  const params = new URLSearchParams();
  if (lanUrl) params.set('url', lanUrl);
  if (lanUrls.length > 1) params.set('urls', lanUrls.join(','));
  params.set('code', code);
  const deepLink = `lyricstage://pair?${params.toString()}`;

  _activePairing = { code, expiresAt, used: false, lanUrl, lanUrls, deepLink };
  return { code, expiresAt, ttlSec: Math.round(ttlMs / 1000), deepLink, lanUrl, lanUrls };
}

export function getActivePairingSession() {
  if (!_activePairing || _activePairing.used || Date.now() > _activePairing.expiresAt) {
    _activePairing = null;
    return null;
  }
  return {
    code: _activePairing.code,
    expiresAt: _activePairing.expiresAt,
    remainingSec: Math.max(0, Math.round((_activePairing.expiresAt - Date.now()) / 1000)),
    lanUrl: _activePairing.lanUrl || '',
    lanUrls: _activePairing.lanUrls || [],
    deepLink: _activePairing.deepLink || '',
  };
}

/**
 * Generates a firewall-proof, PIN-encrypted setup code (`ls-setup-v1:...`) reusing
 * the exact AES-256-GCM `ls-vault-v1` format supported by Android's `CryptoVault`.
 * Lets the phone configure Private GitHub Cloud Sync + Gemini API key in one paste
 * even when Windows Firewall or Wi-Fi AP isolation blocks direct LAN pairing.
 */
export function createEncryptedSetupCode({ pin = '', lanUrls = [] } = {}) {
  const cleanPin = String(pin || '').trim() || String(crypto.randomInt(100000, 1000000));
  if (cleanPin.length < 4) {
    throw new Error('Setup PIN must be at least 4 characters.');
  }
  const cfg = buildDeviceSyncConfig();
  if (!cfg.apiKey && !cfg.cloudSync?.token && !cfg.driveBackup?.token) {
    throw new Error('Configure your Gemini API key, Google Drive Backup, or GitHub Cloud Sync first before creating a setup code.');
  }
  const payload = {
    v: 2,
    createdAt: Date.now(),
    pcDeviceId: cfg.pcDeviceId,
    pcDeviceName: cfg.pcDeviceName,
    apiKey: cfg.apiKey || '',
    model: cfg.model || '',
    customLang: cfg.customLang || 'ar',
    cloudSync: cfg.cloudSync,
    driveBackup: cfg.driveBackup,
    lanUrls: Array.isArray(lanUrls) ? lanUrls.filter(Boolean).slice(0, 6) : [],
  };
  const env = encryptSecretEnvelope(payload, cleanPin);
  const encoded = Buffer.from(JSON.stringify(env), 'utf8').toString('base64url');
  return {
    setupCode: `${SETUP_CODE_PREFIX}${encoded}`,
    pin: cleanPin,
    includesApiKey: Boolean(cfg.apiKey),
    includesCloudSync: Boolean(cfg.cloudSync?.enabled && cfg.cloudSync?.token),
    includesDriveBackup: Boolean(cfg.driveBackup?.enabled && cfg.driveBackup?.token),
    repo: cfg.cloudSync?.repo || '',
  };
}

export function decodeEncryptedSetupCode(rawCode, pin) {
  const s = String(rawCode || '').trim();
  if (!s.startsWith(SETUP_CODE_PREFIX)) {
    throw new Error('Invalid setup code format (expected ls-setup-v1:...).');
  }
  const b64 = s.slice(SETUP_CODE_PREFIX.length).replace(/\s+/g, '');
  let env;
  try {
    env = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Corrupted setup code payload.');
  }
  return decryptSecretEnvelope(env, pin);
}

export function redeemPairingCode(code, { deviceId = '', deviceName = 'Android Phone' } = {}) {
  const cleanCode = String(code || '').replace(/\D/g, '');
  if (!_activePairing || _activePairing.used || Date.now() > _activePairing.expiresAt) {
    _activePairing = null;
    const err = new Error('Pairing code expired. Click "Start Phone Pairing" on your PC to generate a new 6-digit code.');
    err.code = 'PAIR_EXPIRED';
    throw err;
  }
  const a = Buffer.from(cleanCode.padEnd(6, '0'));
  const b = Buffer.from(_activePairing.code);
  if (cleanCode.length !== 6 || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    const err = new Error('Invalid 6-digit pairing code.');
    err.code = 'PAIR_INVALID';
    throw err;
  }

  _activePairing.used = true;
  _activePairing = null;

  const syncToken = `lsync_${crypto.randomBytes(24).toString('base64url')}`;
  const cleanDevId = String(deviceId || '').trim() || `phone_${crypto.randomBytes(5).toString('hex')}`;
  const cleanDevName = String(deviceName || 'Android Phone').trim().slice(0, 60);
  const now = Date.now();
  const tokenHash = crypto.createHash('sha256').update(syncToken).digest('hex');

  const devices = readPairedDevices().filter((d) => d.deviceId !== cleanDevId);
  devices.push({
    deviceId: cleanDevId,
    deviceName: cleanDevName,
    tokenHash,
    pairedAt: now,
    lastSyncAt: now,
  });
  writePairedDevices(devices);

  return {
    syncToken,
    deviceId: cleanDevId,
    config: buildDeviceSyncConfig(),
  };
}

export function verifyDeviceToken(rawToken) {
  const tok = String(rawToken || '').trim();
  if (!tok) return null;
  const hash = crypto.createHash('sha256').update(tok).digest('hex');
  const devices = readPairedDevices();
  const match = devices.find((d) => {
    if (!d.tokenHash || d.tokenHash.length !== hash.length) return false;
    return crypto.timingSafeEqual(Buffer.from(d.tokenHash), Buffer.from(hash));
  });
  if (!match) return null;
  match.lastSyncAt = Date.now();
  writePairedDevices(devices);
  return match;
}

export function buildDeviceSyncConfig() {
  const st = readSettings();
  const drvUrl = String(st.driveBackupUrl || '').trim();
  const drvToken = resolveDriveBackupToken(st.driveBackupToken);
  return {
    pcDeviceId: st.syncDeviceId,
    pcDeviceName: st.syncDeviceName,
    apiKey: resolveApiKey(),
    model: st.model,
    customLang: st.customLang,
    cloudSync: {
      enabled: Boolean(st.cloudSyncEnabled && st.cloudSyncRepo && resolveCloudToken()),
      repo: st.cloudSyncRepo || '',
      branch: st.cloudSyncBranch || 'main',
      token: resolveCloudToken(),
      intervalMin: st.cloudSyncIntervalMin || 5,
    },
    driveBackup: {
      enabled: Boolean(st.driveBackupEnabled && drvUrl && drvToken),
      url: drvUrl,
      token: drvToken,
    },
  };
}

// ---------------------------------------------------------------------------
// Portable JSON-only Snapshot & Local Audio Inventory (NEVER puts MP3s in Git!)
// ---------------------------------------------------------------------------

export function buildAudioInventory() {
  const db = getRawDb();
  const inv = {};
  for (const s of db.songs) {
    let hasAudio = false;
    let audioExt = '';
    let audioSizeBytes = 0;
    if (s.audioFile) {
      const p = getMediaFilePath(s.id, s.audioFile);
      if (p && fs.existsSync(p)) {
        try {
          const stat = fs.statSync(p);
          hasAudio = stat.size > 0;
          audioExt = path.extname(s.audioFile).toLowerCase() || '.mp3';
          audioSizeBytes = stat.size;
        } catch {
          // ignore
        }
      }
    }
    let hasCover = false;
    let coverExt = '';
    if (s.coverFile) {
      const cp = getMediaFilePath(s.id, s.coverFile);
      if (cp && fs.existsSync(cp)) {
        hasCover = true;
        coverExt = path.extname(s.coverFile).toLowerCase() || '.jpg';
      }
    }
    inv[s.id] = { hasAudio, audioExt, audioSizeBytes, hasCover, coverExt };
  }
  return inv;
}

export function stripSongForPortableSync(song) {
  const {
    audioFile: _af,
    audioUrl: _au,
    coverFile: _cf,
    coverUrl: _cu,
    avatarFile: _avf,
    avatarUrl: _avu,
    ...rest
  } = song;

  const fallbackSunoAudio =
    song.source === 'suno' && song.externalId
      ? `https://cdn1.suno.ai/${String(song.externalId).toLowerCase()}.mp3`
      : '';

  return {
    ...rest,
    remoteAudioUrl: song.remoteAudioUrl || fallbackSunoAudio,
    remoteCoverUrl:
      song.remoteCoverUrl ||
      (song.youtubeId ? `https://i.ytimg.com/vi/${song.youtubeId}/hqdefault.jpg` : ''),
    needsLanAudioTransfer: Boolean(
      (song.source === 'local' || song.source === 'paste' || song.source === 'suno') &&
        (song.audioFile || song.needsLanAudioTransfer)
    ),
    updatedAt: toEpochMs(song.updatedAt || song.createdAt),
    createdAt: toEpochMs(song.createdAt || song.updatedAt),
  };
}

export function buildCloudSnapshot() {
  const st = readSettings();
  const db = getRawDb();
  return {
    app: 'LyricStage',
    schemaVersion: 3,
    deviceId: st.syncDeviceId,
    deviceName: st.syncDeviceName,
    updatedAt: Date.now(),
    note: 'JSON metadata, treated karaoke cues & playlists only. Raw MP3 files are never committed here.',
    songs: db.songs.map(stripSongForPortableSync),
    playlists: db.playlists || [],
    deletedSongs: db.deletedSongs || {},
    deletedPlaylists: db.deletedPlaylists || {},
  };
}

function stableDigest(snapshot) {
  const core = {
    songs: (snapshot.songs || []).map((s) => ({ ...s })),
    playlists: snapshot.playlists || [],
    deletedSongs: snapshot.deletedSongs || {},
    deletedPlaylists: snapshot.deletedPlaylists || {},
  };
  return crypto.createHash('sha256').update(JSON.stringify(core)).digest('hex');
}

// ---------------------------------------------------------------------------
// Background Media Hydration (auto-downloads Suno MP3s / YT thumbs from CDN!)
// ---------------------------------------------------------------------------

export async function hydrateMissingRemoteMedia(
  onSongUpdated = null,
  { hydrateYouTubeAudio = true, preferMp3 = true } = {}
) {
  if (_hydratingMediaPromise) return _hydratingMediaPromise;

  _hydratingMediaPromise = (async () => {
    const db = getRawDb();
    let hydrated = 0;

    for (const s of db.songs) {
      const hasAudio =
        s.audioFile &&
        (() => {
          const p = getMediaFilePath(s.id, s.audioFile);
          return p && fs.existsSync(p) && fs.statSync(p).size > 0;
        })();
      const hasCover =
        s.coverFile &&
        (() => {
          const p = getMediaFilePath(s.id, s.coverFile);
          return p && fs.existsSync(p) && fs.statSync(p).size > 0;
        })();

      // Try recovering missing audio from Music folder -> Cloud DB -> Google Drive backup first!
      if (!hasAudio) {
        const recovered = await tryRecoverSongAudioFromStorage(s, {
          convertToMp3: preferMp3,
          mirrorToMusic: true,
        }).catch(() => null);
        if (recovered?.song) {
          hydrated++;
          onSongUpdated?.(recovered.song);
          continue;
        }
      }

      if (s.source === 'suno') {
        const mediaDir = ensureSongMediaDir(s.id);
        const patch = {};
        const extUuid = s.externalId ? String(s.externalId).toLowerCase() : '';

        if (!hasAudio) {
          const candidates = [];
          if (s.remoteAudioUrl) candidates.push(s.remoteAudioUrl);
          if (extUuid) {
            candidates.push(`https://cdn1.suno.ai/${extUuid}.mp3`, `https://cdn2.suno.ai/${extUuid}.mp3`);
          }
          for (const u of [...new Set(candidates)]) {
            try {
              const downloaded = await downloadRemoteAudioUrl(u, mediaDir);
              if (downloaded) {
                patch.audioFile = downloaded.fileName;
                patch.audioMime = downloaded.mimeType;
                patch.audioUrl = `/api/media/${encodeURIComponent(s.id)}/${encodeURIComponent(downloaded.fileName)}`;
                patch.audioSource = 'suno-cdn';
                patch.audioProtected = false;
                patch.remoteAudioUrl = u;
                break;
              }
            } catch {
              // try next mirror (Suno returns 403 for locked/protected tracks)
            }
          }
        }

        // Always hydrate Suno cover image even when CDN audio returns 403!
        if (!hasCover) {
          const coverCandidates = [];
          if (s.remoteCoverUrl) coverCandidates.push(s.remoteCoverUrl);
          if (extUuid) {
            coverCandidates.push(
              `https://cdn2.suno.ai/image_large_${extUuid}.jpeg`,
              `https://cdn2.suno.ai/image_${extUuid}.jpeg`
            );
          }
          for (const cu of [...new Set(coverCandidates)]) {
            const cov = await downloadRemoteImageUrl(cu, mediaDir, 'cover').catch(() => null);
            if (cov) {
              patch.coverFile = cov.fileName;
              patch.coverUrl = `/api/media/${encodeURIComponent(s.id)}/${encodeURIComponent(cov.fileName)}`;
              if (!s.remoteCoverUrl) patch.remoteCoverUrl = cu;
              break;
            }
          }
        }

        if (Object.keys(patch).length > 0) {
          let upd = updateSong(s.id, patch, { touchUpdatedAt: false });
          if (patch.audioFile) {
            const mr = await ensureSongAudioAsMp3AndMirror(s.id, {
              convertToMp3: preferMp3,
              mirrorToMusic: true,
            }).catch(() => null);
            if (mr?.song) upd = mr.song;
          }
          hydrated++;
          onSongUpdated?.(upd);
        }
      } else if (s.source === 'youtube' && s.youtubeId) {
        const mediaDir = ensureSongMediaDir(s.id);
        const patch = {};
        if (!hasCover) {
          try {
            const thumb = await downloadYouTubeThumbnail(s.youtubeId, s.remoteCoverUrl || '', mediaDir);
            if (thumb) {
              patch.coverFile = thumb.fileName;
              patch.coverUrl = `/api/media/${encodeURIComponent(s.id)}/${encodeURIComponent(thumb.fileName)}`;
            }
          } catch {
            // ignore
          }
        }
        if (hydrateYouTubeAudio && !hasAudio) {
          try {
            const audio = await downloadYouTubeAudio(s.youtubeId, mediaDir, { preferMp3 });
            if (audio) {
              patch.audioFile = audio.fileName;
              patch.audioMime = audio.mimeType;
              patch.audioUrl = `/api/media/${encodeURIComponent(s.id)}/${encodeURIComponent(audio.fileName)}`;
              patch.audioSource = 'yt-download';
              patch.audioProtected = false;
            }
          } catch {
            // keep song with thumbnail & retry on explicit user download
          }
        }
        if (Object.keys(patch).length > 0) {
          let upd = updateSong(s.id, patch, { touchUpdatedAt: false });
          if (patch.audioFile) {
            const mr = await ensureSongAudioAsMp3AndMirror(s.id, {
              convertToMp3: false,
              mirrorToMusic: true,
            }).catch(() => null);
            if (mr?.song) upd = mr.song;
          }
          hydrated++;
          onSongUpdated?.(upd);
        }
      }
    }
    return hydrated;
  })();

  try {
    return await _hydratingMediaPromise;
  } finally {
    _hydratingMediaPromise = null;
  }
}

// ---------------------------------------------------------------------------
// Private GitHub Repo Cloud Sync (works anytime with NO PC needed!)
// Hard invariant: REFUSES to read/write any non-private repository.
// ---------------------------------------------------------------------------

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'LyricStage-Sync/2.1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

export async function ensurePrivateGitHubRepo(token, repoFullName, { createIfMissing = true, fetchImpl = fetch } = {}) {
  const cleanRepo = String(repoFullName || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '');
  if (!REPO_NAME_RE.test(cleanRepo)) {
    throw new Error('Repository must be in "owner/repo" format (e.g. username/lyricstage-sync).');
  }
  if (!token) {
    throw new Error('GitHub Personal Access Token (with repo scope) is required.');
  }

  const checkRes = await fetchImpl(`https://api.github.com/repos/${cleanRepo}`, {
    headers: ghHeaders(token),
    signal: AbortSignal.timeout(15000),
  });

  if (checkRes.status === 200) {
    const repo = await checkRes.json();
    if (repo.private !== true) {
      const err = new Error(
        `Refusing to sync to PUBLIC repository "${cleanRepo}". For your privacy, LyricStage Cloud Sync only allows PRIVATE GitHub repositories.`
      );
      err.code = 'REPO_NOT_PRIVATE';
      throw err;
    }
    return {
      fullName: repo.full_name,
      defaultBranch: repo.default_branch || 'main',
      created: false,
      private: true,
    };
  }

  if (checkRes.status === 404 && createIfMissing) {
    const [, repoName] = cleanRepo.split('/');
    const createRes = await fetchImpl('https://api.github.com/user/repos', {
      method: 'POST',
      headers: { ...ghHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: repoName,
        description: 'LyricStage private library sync vault (JSON lyrics & playlists only — no MP3s)',
        private: true,
        auto_init: true,
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!createRes.ok) {
      const msg = await createRes.text().catch(() => '');
      throw new Error(`Could not create private repo "${cleanRepo}" (HTTP ${createRes.status}): ${msg.slice(0, 180)}`);
    }
    const created = await createRes.json();
    if (created.private !== true) {
      throw new Error('Created repository was not private — aborting.');
    }
    return {
      fullName: created.full_name,
      defaultBranch: created.default_branch || 'main',
      created: true,
      private: true,
    };
  }

  if (checkRes.status === 401 || checkRes.status === 403) {
    throw new Error('GitHub token unauthorized or missing "repo" scope.');
  }
  throw new Error(`GitHub returned HTTP ${checkRes.status} checking "${cleanRepo}".`);
}

async function readGitHubJsonFile(token, repo, branch, filePath, fetchImpl = fetch) {
  const url = `https://api.github.com/repos/${repo}/contents/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(branch)}`;
  const res = await fetchImpl(url, { headers: ghHeaders(token), signal: AbortSignal.timeout(20000) });
  if (res.status === 404) return { exists: false, sha: null, data: null };
  if (!res.ok) {
    throw new Error(`GitHub read failed (${res.status}) for ${filePath}.`);
  }
  const body = await res.json();
  let rawText = '';
  if (body.content) {
    rawText = Buffer.from(String(body.content).replace(/\s+/g, ''), 'base64').toString('utf8');
  } else if (body.git_url) {
    // Files > 1 MB return via Git Blob API
    const blobRes = await fetchImpl(body.git_url, { headers: ghHeaders(token), signal: AbortSignal.timeout(25000) });
    if (!blobRes.ok) throw new Error(`GitHub blob fetch failed (${blobRes.status}).`);
    const blob = await blobRes.json();
    rawText = Buffer.from(String(blob.content || '').replace(/\s+/g, ''), 'base64').toString('utf8');
  }
  return { exists: true, sha: body.sha, data: rawText ? JSON.parse(rawText) : null };
}

async function writeGitHubJsonFile(token, repo, branch, filePath, dataObj, sha, message, fetchImpl = fetch) {
  const url = `https://api.github.com/repos/${repo}/contents/${encodeURIComponent(filePath)}`;
  const contentB64 = Buffer.from(JSON.stringify(dataObj, null, 2), 'utf8').toString('base64');
  const body = { message, content: contentB64, branch };
  if (sha) body.sha = sha;
  const res = await fetchImpl(url, {
    method: 'PUT',
    headers: { ...ghHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
  });
  return res;
}

export async function syncWithGitHubCloud({ onChanged = null, hydrateMedia = true, fetchImpl = fetch } = {}) {
  if (_syncInFlight) {
    // Queue one follow-up pass so mutations arriving mid-sync are NEVER dropped!
    _pendingResync = true;
    if (onChanged) _pendingOnChanged = onChanged;
    return _syncInFlight;
  }
  _syncInFlight = (async () => {
    const st = readSettings();
    const token = resolveCloudToken();
    const repo = String(st.cloudSyncRepo || '').trim();
    const branch = String(st.cloudSyncBranch || 'main').trim() || 'main';

    if (!st.cloudSyncEnabled || !token || !repo) {
      return { ok: false, skipped: true, error: 'Cloud Sync is not configured yet.' };
    }

    try {
      await ensurePrivateGitHubRepo(token, repo, { createIfMissing: false, fetchImpl });

      let attempt = 0;
      let mergeSummary = { added: 0, updated: 0, deleted: 0, changed: false };
      let pushed = false;

      while (attempt < 2) {
        attempt++;
        const remote = await readGitHubJsonFile(token, repo, branch, SYNC_FILE_PATH, fetchImpl);
        const remoteDigest = remote.exists && remote.data ? stableDigest(remote.data) : '';

        if (remote.exists && remote.data) {
          mergeSummary = mergeSyncState(remote.data);
        }

        const localSnapshot = buildCloudSnapshot();
        const localDigest = stableDigest(localSnapshot);

        if (!remote.exists || localDigest !== remoteDigest) {
          const putRes = await writeGitHubJsonFile(
            token,
            repo,
            branch,
            SYNC_FILE_PATH,
            localSnapshot,
            remote.sha,
            `sync(${st.syncDeviceName || 'pc'}): ${localSnapshot.songs.length} tracks`,
            fetchImpl
          );
          if (putRes.status === 409 && attempt < 2) {
            continue; // concurrent update from phone — retry cleanly!
          }
          if (!putRes.ok) {
            const errTxt = await putRes.text().catch(() => '');
            throw new Error(`GitHub write failed (HTTP ${putRes.status}): ${errTxt.slice(0, 160)}`);
          }
          pushed = true;
        }
        break;
      }

      const now = Date.now();
      const summaryText = `Synced · +${mergeSummary.added} ~${mergeSummary.updated} -${mergeSummary.deleted}${pushed ? ' (pushed)' : ' (up to date)'}`;
      writeSettings({ cloudSyncLastAt: now, cloudSyncLastStatus: summaryText });

      if (mergeSummary.changed) {
        onChanged?.({ type: 'cloud', ...mergeSummary });
      }
      if (hydrateMedia) {
        hydrateMissingRemoteMedia(() => onChanged?.({ type: 'hydrated' })).catch(() => {});
      }

      return {
        ok: true,
        repo,
        branch,
        lastAt: now,
        status: summaryText,
        added: mergeSummary.added,
        updated: mergeSummary.updated,
        deleted: mergeSummary.deleted,
        pushed,
      };
    } catch (err) {
      const msg = err?.message || 'Cloud sync error.';
      writeSettings({ cloudSyncLastStatus: `Error: ${msg.slice(0, 140)}` });
      return { ok: false, error: msg, code: err?.code || 'CLOUD_SYNC_ERROR' };
    } finally {
      _syncInFlight = null;
      if (_pendingResync) {
        const nextCb = _pendingOnChanged || onChanged;
        _pendingResync = false;
        _pendingOnChanged = null;
        setTimeout(() => {
          syncWithGitHubCloud({ onChanged: nextCb, hydrateMedia, fetchImpl }).catch(() => {});
        }, 120);
      }
    }
  })();
  return _syncInFlight;
}

export async function pushEncryptedKeyVault(passphrase, fetchImpl = fetch) {
  const st = readSettings();
  const token = resolveCloudToken();
  const repo = String(st.cloudSyncRepo || '').trim();
  const branch = String(st.cloudSyncBranch || 'main').trim() || 'main';
  if (!token || !repo) throw new Error('Configure Private GitHub Cloud Sync first.');

  const apiKey = resolveApiKey();
  if (!apiKey) throw new Error('Save your Gemini API key first before backing it up.');

  await ensurePrivateGitHubRepo(token, repo, { createIfMissing: false, fetchImpl });
  const drvUrl = String(st.driveBackupUrl || '').trim();
  const drvToken = resolveDriveBackupToken(st.driveBackupToken);
  const envelope = encryptSecretEnvelope(
    {
      apiKey,
      model: st.model,
      customLang: st.customLang,
      exportedFrom: st.syncDeviceName,
      ...(drvUrl && drvToken ? { driveBackup: { enabled: Boolean(st.driveBackupEnabled), url: drvUrl, token: drvToken } } : {}),
    },
    passphrase
  );
  const existing = await readGitHubJsonFile(token, repo, branch, VAULT_FILE_PATH, fetchImpl);
  const putRes = await writeGitHubJsonFile(
    token,
    repo,
    branch,
    VAULT_FILE_PATH,
    envelope,
    existing.sha,
    `vault: update AES-256-GCM encrypted API key envelope`,
    fetchImpl
  );
  if (!putRes.ok) {
    throw new Error(`Could not write encrypted vault (HTTP ${putRes.status}).`);
  }
  return { ok: true, file: VAULT_FILE_PATH, updatedAt: envelope.updatedAt };
}

export async function pullEncryptedKeyVault(passphrase, fetchImpl = fetch) {
  const st = readSettings();
  const token = resolveCloudToken();
  const repo = String(st.cloudSyncRepo || '').trim();
  const branch = String(st.cloudSyncBranch || 'main').trim() || 'main';
  if (!token || !repo) throw new Error('Configure Private GitHub Cloud Sync first.');

  await ensurePrivateGitHubRepo(token, repo, { createIfMissing: false, fetchImpl });
  const existing = await readGitHubJsonFile(token, repo, branch, VAULT_FILE_PATH, fetchImpl);
  if (!existing.exists || !existing.data) {
    throw new Error('No encrypted key vault (vault.enc.json) exists in this private repo yet.');
  }
  const secret = decryptSecretEnvelope(existing.data, passphrase);
  const patch = {};
  if (secret.apiKey) patch.apiKey = secret.apiKey;
  if (secret.model) patch.model = secret.model;
  if (secret.customLang) patch.customLang = secret.customLang;
  if (secret.driveBackup?.url && secret.driveBackup?.token) {
    patch.driveBackupEnabled = secret.driveBackup.enabled !== false;
    patch.driveBackupUrl = secret.driveBackup.url;
    patch.driveBackupToken = secret.driveBackup.token;
  }
  if (Object.keys(patch).length > 0) {
    writeSettings(patch);
  }
  return { ok: true, hasApiKey: Boolean(secret.apiKey), model: secret.model || st.model };
}

// ---------------------------------------------------------------------------
// Auto-sync scheduler (debounced after library edits + periodic interval)
// ---------------------------------------------------------------------------

function hasAnyAutoSyncBackend(st = readSettings()) {
  const hasGh = Boolean(st.cloudSyncEnabled && st.cloudSyncRepo && resolveCloudToken());
  return hasGh || isDriveBackupConfigured(st);
}

export async function syncAllCloudBackends({ onChanged = null, hydrateMedia = true, fetchImpl = fetch } = {}) {
  const st = readSettings();
  const results = {};
  if (isDriveBackupConfigured(st)) {
    results.driveBackup = await syncWithDriveBackup({
      onChanged,
      mirrorToMusic: true,
      fetchImpl,
    }).catch((e) => ({ ok: false, error: e?.message || 'Drive backup failed' }));
  }
  if (st.cloudSyncEnabled && st.cloudSyncRepo && resolveCloudToken()) {
    results.github = await syncWithGitHubCloud({
      onChanged,
      hydrateMedia,
      fetchImpl,
    }).catch((e) => ({ ok: false, error: e?.message || 'GitHub sync failed' }));
  }
  return results;
}

export function scheduleAutoCloudSync(onChanged = null, delayMs = 1500) {
  const st = readSettings();
  if (!hasAnyAutoSyncBackend(st)) return;
  if (_syncInFlight) {
    _pendingResync = true;
    if (onChanged) _pendingOnChanged = onChanged;
    return;
  }
  const safeDelay = Math.max(100, Number(delayMs) || 1500);
  const targetDue = Date.now() + safeDelay;
  // Never push back an already-sooner pending sync!
  if (_debounceTimer && _debounceDueAt > 0 && _debounceDueAt <= targetDue) {
    if (onChanged) _pendingOnChanged = onChanged;
    return;
  }
  clearTimeout(_debounceTimer);
  _debounceDueAt = targetDue;
  if (onChanged) _pendingOnChanged = onChanged;
  _debounceTimer = setTimeout(() => {
    _debounceTimer = null;
    _debounceDueAt = 0;
    const cb = _pendingOnChanged || onChanged;
    _pendingOnChanged = null;
    syncAllCloudBackends({ onChanged: cb }).catch(() => {});
  }, safeDelay);
}

export async function flushPendingCloudSync(onChanged = null) {
  if (_debounceTimer) {
    clearTimeout(_debounceTimer);
    _debounceTimer = null;
    _debounceDueAt = 0;
    const cb = _pendingOnChanged || onChanged;
    _pendingOnChanged = null;
    return syncAllCloudBackends({ onChanged: cb, hydrateMedia: false }).catch(() => null);
  }
  if (_syncInFlight) {
    await _syncInFlight.catch(() => null);
  }
  return null;
}

export function startCloudSyncLoop(onChanged = null) {
  stopCloudSyncLoop();
  const st = readSettings();
  if (!hasAnyAutoSyncBackend(st)) return;
  // Initial sync shortly after server boot
  setTimeout(() => {
    syncAllCloudBackends({ onChanged }).catch(() => {});
  }, 2500);
  const mins = Math.max(2, Math.min(60, Number(st.cloudSyncIntervalMin) || 5));
  _intervalTimer = setInterval(() => {
    syncAllCloudBackends({ onChanged }).catch(() => {});
  }, mins * 60 * 1000);
}

export function stopCloudSyncLoop() {
  clearTimeout(_debounceTimer);
  clearInterval(_intervalTimer);
  _debounceTimer = null;
  _debounceDueAt = 0;
  _intervalTimer = null;
  _pendingResync = false;
  _pendingOnChanged = null;
}
