import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..', '..');
export const DATA_DIR = process.env.LYRICSTAGE_DATA_DIR
  ? path.resolve(process.env.LYRICSTAGE_DATA_DIR)
  : path.join(ROOT_DIR, 'data');
export const MEDIA_DIR = path.join(DATA_DIR, 'media');
export const LIBRARY_PATH = path.join(DATA_DIR, 'library.json');
export const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
export const SYNC_DEVICES_PATH = path.join(DATA_DIR, 'sync-devices.json');
export const CLIENT_DIST_DIR = path.join(ROOT_DIR, 'client', 'dist');
export const DEFAULT_PORT = Number(process.env.PORT) || 4785;

// Hidden multi-user Account Directory URL (set when deploying directory-api/index.php).
// Never shown to end users; overridable via LYRICSTAGE_DIRECTORY_URL env var.
export const DEFAULT_ACCOUNT_DIRECTORY_URL = '';

export function resolveAccountDirectoryUrl(explicitUrl = '') {
  const raw = String(
    explicitUrl || process.env.LYRICSTAGE_DIRECTORY_URL || DEFAULT_ACCOUNT_DIRECTORY_URL || ''
  ).trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) return '';
  const cleaned = raw.replace(/\?.*$/, '').replace(/#.*$/, '');
  return /\/index\.php$/i.test(cleaned)
    ? cleaned
    : cleaned.endsWith('/')
      ? `${cleaned}index.php`
      : cleaned;
}

export const GEMINI_MODELS = [
  {
    id: 'gemini-helium',
    label: 'Gemini Helium (Recommended — Best AI Audio, Lyrics & Notes)',
    thinkingLevel: 'minimal',
  },
  {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash-Lite (Fastest & Low Cost)',
    thinkingLevel: 'minimal',
  },
  {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen (Previous Gen Audio & Timing)',
    thinkingLevel: 'low',
  },
  {
    id: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash-Lite (Ultra-Fast Backup)',
    thinkingLevel: 'minimal',
  },
  {
    id: 'gemma-4-31b-it',
    label: 'Gemma 4 31B (Open Text Fallback)',
    thinkingLevel: null,
  },
];

export const TARGET_LANGUAGES = [
  { code: 'en', name: 'English', nativeName: 'English', rtl: false },
  { code: 'ar', name: 'Arabic', nativeName: 'العربية', rtl: true },
  { code: 'fr', name: 'French', nativeName: 'Français', rtl: false },
  { code: 'es', name: 'Spanish', nativeName: 'Español', rtl: false },
  { code: 'de', name: 'German', nativeName: 'Deutsch', rtl: false },
  { code: 'ja', name: 'Japanese', nativeName: '日本語', rtl: false },
  { code: 'ko', name: 'Korean', nativeName: '한국어', rtl: false },
  { code: 'pt', name: 'Portuguese', nativeName: 'Português', rtl: false },
  { code: 'it', name: 'Italian', nativeName: 'Italiano', rtl: false },
  { code: 'tr', name: 'Turkish', nativeName: 'Türkçe', rtl: false },
  { code: 'ru', name: 'Russian', nativeName: 'Русский', rtl: false },
  { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी', rtl: false },
  { code: 'zh-Hans', name: 'Chinese (Simplified)', nativeName: '简体中文', rtl: false },
];

const RTL_CODES = new Set(['ar', 'he', 'iw', 'fa', 'ur', 'ps', 'sd', 'yi', 'ku', 'ug']);

export function isRtlLanguage(code) {
  if (!code || typeof code !== 'string') return false;
  return RTL_CODES.has(code.toLowerCase().split(/[-_]/)[0]);
}

export function getLanguageInfo(code) {
  const clean = String(code || 'en').toLowerCase();
  return (
    TARGET_LANGUAGES.find((l) => l.code.toLowerCase() === clean) ||
    TARGET_LANGUAGES.find((l) => l.code.toLowerCase().split('-')[0] === clean.split('-')[0]) || {
      code: clean,
      name: clean.toUpperCase(),
      nativeName: clean.toUpperCase(),
      rtl: isRtlLanguage(clean),
    }
  );
}

export const DEFAULT_SETTINGS = {
  apiKey: '',
  model: 'gemini-helium',
  autoSyncOnImport: true,
  lyricsEnginePolicy: 'new_only', // 'new_only' | 'auto_upgrade_outdated'
  protectManualLyrics: true,
  autoMoodWithAi: true,
  autoPhoneticOnForeign: true,
  defaultViewMode: 'stage', // 'stage' | 'subtitle'
  defaultStageDisplayMode: 'lyrics', // 'lyrics' | 'notes' | 'both' (auto-switches to 'notes' on instrumentals)
  defaultLyricTrack: 'original', // 'original' | 'english' | 'phonetic' | 'lang:<code>'
  secondaryLyricTrack: 'none', // 'none' | 'original' | 'english' | 'phonetic' | 'lang:<code>'
  customLang: 'ar',
  autoTranslateOnImport: false,
  autoTranslateLang: 'en',
  subtitleBackdrop: 'subtle', // 'none' | 'subtle' | 'solid'
  fontScale: 1.0,
  reducedMotion: false,
  lowEndMode: false,
  useCoverPalette: true,
  // Music folder export & auto-discovery
  musicFolderDir: '', // empty -> OS ~/Music/LyricStage
  autoMirrorMusicFolder: true,
  // User-owned Google Drive sync (local synced folder OR user's own Apps Script Web App)
  driveBackupEnabled: false,
  driveBackupDir: '',
  driveBackupUrl: '',
  driveBackupToken: '',
  driveBackupLastAt: 0,
  driveBackupLastStatus: '',
  // User-owned Private GitHub JSON cloud vault + LAN pairing
  syncDeviceId: '',
  syncDeviceName: '',
  cloudSyncEnabled: false,
  cloudSyncRepo: '',
  cloudSyncToken: '',
  cloudSyncBranch: 'main',
  cloudSyncIntervalMin: 5,
  cloudSyncLastAt: 0,
  cloudSyncLastStatus: '',
  // Zero-knowledge Account Directory session (stores encrypted link vault only; never exposed to UI)
  accountEmail: '',
  accountName: '',
  accountSessionToken: '',
  accountVaultKeyB64: '',
  accountVaultSaltB64: '',
  accountVaultVersion: 0,
  accountLoggedInAt: 0,
  accountLastSyncedAt: 0,
  lanModeEnabled: false,
};

const SECRET_KEYS = new Set([
  'apiKey',
  'cloudSyncToken',
  'driveBackupToken',
  'accountSessionToken',
  'accountVaultKeyB64',
  'accountVaultSaltB64',
]);

export function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
}

function atomicWriteJson(filePath, data) {
  ensureDataDirs();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function readSettings() {
  ensureDataDirs();
  let stored = {};
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      stored = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')) || {};
    }
  } catch {
    stored = {};
  }
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  if (!merged.syncDeviceId) {
    merged.syncDeviceId = `pc_${crypto.randomBytes(6).toString('hex')}`;
  }
  if (!merged.syncDeviceName) {
    try {
      merged.syncDeviceName = os.hostname() || 'LyricStage PC';
    } catch {
      merged.syncDeviceName = 'LyricStage PC';
    }
  }
  if (!GEMINI_MODELS.some((m) => m.id === merged.model)) {
    merged.model = DEFAULT_SETTINGS.model;
  }
  return merged;
}

export function writeSettings(patch) {
  const current = readSettings();
  const next = { ...current };
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in DEFAULT_SETTINGS)) continue;
    if (SECRET_KEYS.has(k)) {
      if (typeof v === 'string' && v !== '__KEEP__') {
        next[k] = v.trim();
      }
      continue;
    }
    next[k] = v;
  }
  if (!GEMINI_MODELS.some((m) => m.id === next.model)) {
    next.model = DEFAULT_SETTINGS.model;
  }
  atomicWriteJson(SETTINGS_PATH, next);
  return next;
}

export function resolveApiKey(explicitKey) {
  if (explicitKey && String(explicitKey).trim() && explicitKey !== '__KEEP__') {
    return String(explicitKey).trim();
  }
  const settings = readSettings();
  if (settings.apiKey && settings.apiKey.trim()) {
    return settings.apiKey.trim();
  }
  return (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
}

export function resolveCloudToken(explicitToken) {
  if (explicitToken && String(explicitToken).trim() && explicitToken !== '__KEEP__') {
    return String(explicitToken).trim();
  }
  const settings = readSettings();
  return (settings.cloudSyncToken || process.env.LYRICSTAGE_SYNC_TOKEN || '').trim();
}

export function resolveDriveBackupToken(explicitToken) {
  if (explicitToken && String(explicitToken).trim() && explicitToken !== '__KEEP__') {
    return String(explicitToken).trim();
  }
  const settings = readSettings();
  return (settings.driveBackupToken || process.env.LYRICSTAGE_DRIVE_BACKUP_TOKEN || '').trim();
}

function maskSecret(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}••••••••${s.slice(-4)}`;
}

export function sanitizeSettingsForClient(settings) {
  const effectiveKey = resolveApiKey(settings?.apiKey);
  const keySource = settings?.apiKey
    ? 'saved'
    : process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY
      ? 'env'
      : 'none';
  const masked = maskSecret(effectiveKey);

  const effectiveCloudToken = resolveCloudToken(settings?.cloudSyncToken);
  const cloudTokenMasked = maskSecret(effectiveCloudToken);

  const effectiveDriveToken = resolveDriveBackupToken(settings?.driveBackupToken);
  const driveBackupTokenMasked = maskSecret(effectiveDriveToken);

  const defaultMusicDir = path.join(os.homedir(), 'Music', 'LyricStage');
  const resolvedMusicFolderDir = String(
    settings?.musicFolderDir || process.env.LYRICSTAGE_MUSIC_DIR || defaultMusicDir
  ).trim();

  return {
    ...settings,
    apiKey: undefined,
    cloudSyncToken: undefined,
    driveBackupToken: undefined,
    accountSessionToken: undefined,
    accountVaultKeyB64: undefined,
    accountVaultSaltB64: undefined,
    hasApiKey: Boolean(effectiveKey),
    apiKeyMasked: masked,
    apiKeySource: keySource,
    hasCloudToken: Boolean(effectiveCloudToken),
    cloudTokenMasked,
    hasDriveBackupToken: Boolean(effectiveDriveToken),
    driveBackupTokenMasked,
    hasAccountSession: Boolean(settings?.accountSessionToken && settings?.accountEmail),
    accountDirectoryConfigured: Boolean(resolveAccountDirectoryUrl()),
    resolvedMusicFolderDir,
    models: GEMINI_MODELS,
    languages: TARGET_LANGUAGES,
  };
}
