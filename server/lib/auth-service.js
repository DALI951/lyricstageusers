import {
  readSettings,
  resolveAccountDirectoryUrl,
  resolveApiKey,
  resolveCloudToken,
  resolveDriveBackupToken,
  writeSettings,
} from './config.js';
import {
  decryptAccountVault,
  deriveAuthSecret,
  deriveVaultKey,
  encryptAccountVault,
  generateVaultSaltB64,
  normalizeAccountEmail,
} from './account-crypto.js';

function requireDirectoryUrl(explicitUrl = '') {
  const url = resolveAccountDirectoryUrl(explicitUrl);
  if (!url) {
    const err = new Error(
      'Account sign-in is not enabled in this build yet. You can continue offline or connect your Google Drive / GitHub directly in Settings.'
    );
    err.code = 'DIRECTORY_NOT_CONFIGURED';
    throw err;
  }
  return url;
}

async function directoryRequest(baseUrl, action, { method = 'POST', token = '', body = null, fetchImpl = fetch } = {}) {
  const headers = { 'User-Agent': 'LyricStage-Desktop/1.0.0' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== null) headers['Content-Type'] = 'application/json';

  const res = await fetchImpl(`${baseUrl}?action=${encodeURIComponent(action)}`, {
    method,
    headers,
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok || !data?.ok) {
    const err = new Error(data?.error || `Account service error (HTTP ${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * Builds the plaintext links & preferences object that gets encrypted client-side
 * before ever leaving the user's device.
 */
export function buildAccountVaultPayload(st = readSettings()) {
  return {
    v: 1,
    apiKey: resolveApiKey(st.apiKey),
    model: st.model,
    customLang: st.customLang,
    defaultLyricTrack: st.defaultLyricTrack || 'original',
    secondaryLyricTrack: st.secondaryLyricTrack || 'none',
    autoTranslateOnImport: Boolean(st.autoTranslateOnImport),
    autoTranslateLang: st.autoTranslateLang || 'en',
    driveBackupEnabled: Boolean(st.driveBackupEnabled),
    driveBackupUrl: String(st.driveBackupUrl || '').trim(),
    driveBackupToken: resolveDriveBackupToken(st.driveBackupToken),
    driveBackupDir: String(st.driveBackupDir || '').trim(),
    cloudSyncEnabled: Boolean(st.cloudSyncEnabled),
    cloudSyncRepo: String(st.cloudSyncRepo || '').trim(),
    cloudSyncBranch: String(st.cloudSyncBranch || 'main').trim() || 'main',
    cloudSyncToken: resolveCloudToken(st.cloudSyncToken),
    updatedAt: Date.now(),
  };
}

/**
 * Applies a decrypted links vault into local settings so Google Drive, GitHub,
 * and Gemini work immediately after signing in on any device.
 */
export function applyAccountVaultToSettings(user, vaultPayload, sessionPatch = {}) {
  const v = vaultPayload && typeof vaultPayload === 'object' ? vaultPayload : {};
  const u = user && typeof user === 'object' ? user : {};
  const email = normalizeAccountEmail(u.email || sessionPatch.accountEmail);
  const patch = {
    accountEmail: email,
    accountName: String(u.displayName || email).trim(),
    accountLoggedInAt: sessionPatch.accountLoggedInAt || Date.now(),
    accountLastSyncedAt: Date.now(),
    ...sessionPatch,
  };

  if (typeof v.apiKey === 'string' && v.apiKey.trim()) patch.apiKey = v.apiKey.trim();
  if (typeof v.model === 'string' && v.model.trim()) patch.model = v.model.trim();
  if (typeof v.customLang === 'string' && v.customLang.trim()) patch.customLang = v.customLang.trim();
  if (typeof v.defaultLyricTrack === 'string' && v.defaultLyricTrack.trim()) {
    patch.defaultLyricTrack = v.defaultLyricTrack.trim();
  }
  if (typeof v.secondaryLyricTrack === 'string' && v.secondaryLyricTrack.trim()) {
    patch.secondaryLyricTrack = v.secondaryLyricTrack.trim();
  }
  if (typeof v.autoTranslateOnImport === 'boolean') {
    patch.autoTranslateOnImport = v.autoTranslateOnImport;
  }
  if (typeof v.autoTranslateLang === 'string' && v.autoTranslateLang.trim()) {
    patch.autoTranslateLang = v.autoTranslateLang.trim();
  }

  if (typeof v.driveBackupEnabled === 'boolean') patch.driveBackupEnabled = v.driveBackupEnabled;
  if (typeof v.driveBackupUrl === 'string' && v.driveBackupUrl.trim()) {
    patch.driveBackupUrl = v.driveBackupUrl.trim();
    if (patch.driveBackupEnabled === undefined) patch.driveBackupEnabled = true;
  }
  if (typeof v.driveBackupToken === 'string' && v.driveBackupToken.trim()) {
    patch.driveBackupToken = v.driveBackupToken.trim();
  }
  if (typeof v.driveBackupDir === 'string' && v.driveBackupDir.trim()) {
    patch.driveBackupDir = v.driveBackupDir.trim();
  }

  if (typeof v.cloudSyncEnabled === 'boolean') patch.cloudSyncEnabled = v.cloudSyncEnabled;
  if (typeof v.cloudSyncRepo === 'string' && v.cloudSyncRepo.trim()) {
    patch.cloudSyncRepo = v.cloudSyncRepo.trim();
    if (patch.cloudSyncEnabled === undefined) patch.cloudSyncEnabled = true;
  }
  if (typeof v.cloudSyncBranch === 'string' && v.cloudSyncBranch.trim()) {
    patch.cloudSyncBranch = v.cloudSyncBranch.trim();
  }
  if (typeof v.cloudSyncToken === 'string' && v.cloudSyncToken.trim()) {
    patch.cloudSyncToken = v.cloudSyncToken.trim();
    if (patch.cloudSyncEnabled === undefined) patch.cloudSyncEnabled = true;
  }

  return writeSettings(patch);
}

export async function registerAccount(
  { email, password, displayName = '', directoryUrl = '' } = {},
  fetchImpl = fetch
) {
  const baseUrl = requireDirectoryUrl(directoryUrl);
  const cleanEmail = normalizeAccountEmail(email);
  const authSecret = deriveAuthSecret(cleanEmail, password);
  const vaultSaltB64 = generateVaultSaltB64();
  const vaultKey = deriveVaultKey(password, vaultSaltB64);

  const st = readSettings();
  const payload = buildAccountVaultPayload(st);
  const vaultEnc = encryptAccountVault(payload, vaultKey, cleanEmail);

  const data = await directoryRequest(baseUrl, 'register', {
    method: 'POST',
    body: {
      email: cleanEmail,
      displayName: String(displayName || '').trim(),
      authSecret,
      vaultSaltB64,
      vaultEnc,
      deviceName: st.syncDeviceName || 'LyricStage PC',
    },
    fetchImpl,
  });

  const settings = applyAccountVaultToSettings(data.user || { email: cleanEmail, displayName }, payload, {
    accountSessionToken: String(data.sessionToken || ''),
    accountVaultKeyB64: vaultKey.toString('base64'),
    accountVaultSaltB64: vaultSaltB64,
    accountVaultVersion: Number(data.vaultVersion) || 1,
    accountLoggedInAt: Date.now(),
  });

  return {
    ok: true,
    account: {
      email: settings.accountEmail,
      name: settings.accountName,
    },
    settings,
  };
}

export async function loginAccount(
  { email, password, directoryUrl = '' } = {},
  fetchImpl = fetch
) {
  const baseUrl = requireDirectoryUrl(directoryUrl);
  const cleanEmail = normalizeAccountEmail(email);
  const authSecret = deriveAuthSecret(cleanEmail, password);
  const st = readSettings();

  const data = await directoryRequest(baseUrl, 'login', {
    method: 'POST',
    body: {
      email: cleanEmail,
      authSecret,
      deviceName: st.syncDeviceName || 'LyricStage PC',
    },
    fetchImpl,
  });

  const vaultSaltB64 = String(data.vaultSaltB64 || '');
  const vaultKey = deriveVaultKey(password, vaultSaltB64);
  const decrypted = data.vaultEnc
    ? decryptAccountVault(data.vaultEnc, vaultKey, cleanEmail)
    : {};

  const settings = applyAccountVaultToSettings(data.user || { email: cleanEmail }, decrypted, {
    accountSessionToken: String(data.sessionToken || ''),
    accountVaultKeyB64: vaultKey.toString('base64'),
    accountVaultSaltB64: vaultSaltB64,
    accountVaultVersion: Number(data.vaultVersion) || 1,
    accountLoggedInAt: Date.now(),
  });

  return {
    ok: true,
    account: {
      email: settings.accountEmail,
      name: settings.accountName,
    },
    restoredLinks: {
      hasDrive: Boolean(decrypted.driveBackupUrl || decrypted.driveBackupDir),
      hasGitHub: Boolean(decrypted.cloudSyncRepo && decrypted.cloudSyncToken),
      hasApiKey: Boolean(decrypted.apiKey),
    },
    settings,
  };
}

export async function pushAccountVaultToServer(
  { displayName, directoryUrl = '' } = {},
  fetchImpl = fetch
) {
  const st = readSettings();
  const baseUrl = resolveAccountDirectoryUrl(directoryUrl);
  if (!baseUrl || !st.accountSessionToken || !st.accountVaultKeyB64 || !st.accountEmail) {
    return { ok: false, skipped: true };
  }
  const payload = buildAccountVaultPayload(st);
  const vaultEnc = encryptAccountVault(payload, st.accountVaultKeyB64, st.accountEmail);
  const body = { vaultEnc };
  if (typeof displayName === 'string' && displayName.trim()) {
    body.displayName = displayName.trim();
  }
  const data = await directoryRequest(baseUrl, 'vault_save', {
    method: 'POST',
    token: st.accountSessionToken,
    body,
    fetchImpl,
  });
  writeSettings({
    ...(body.displayName ? { accountName: body.displayName } : {}),
    accountVaultVersion: Number(data.vaultVersion) || st.accountVaultVersion,
    accountLastSyncedAt: Date.now(),
  });
  return { ok: true, vaultVersion: data.vaultVersion, updatedAt: data.updatedAt };
}

export async function syncAccountVaultFromServer(
  { directoryUrl = '' } = {},
  fetchImpl = fetch
) {
  const baseUrl = requireDirectoryUrl(directoryUrl);
  const st = readSettings();
  if (!st.accountSessionToken || !st.accountVaultKeyB64 || !st.accountEmail) {
    throw new Error('Sign in to your account first.');
  }
  const data = await directoryRequest(baseUrl, 'vault_get', {
    method: 'GET',
    token: st.accountSessionToken,
    fetchImpl,
  });
  const decrypted = data.vaultEnc
    ? decryptAccountVault(data.vaultEnc, st.accountVaultKeyB64, st.accountEmail)
    : {};
  const settings = applyAccountVaultToSettings(data.user || { email: st.accountEmail }, decrypted, {
    accountVaultVersion: Number(data.vaultVersion) || st.accountVaultVersion,
  });
  return {
    ok: true,
    account: { email: settings.accountEmail, name: settings.accountName },
    settings,
  };
}

export async function changeAccountPassword(
  { currentPassword, newPassword, directoryUrl = '' } = {},
  fetchImpl = fetch
) {
  const baseUrl = requireDirectoryUrl(directoryUrl);
  const st = readSettings();
  if (!st.accountSessionToken || !st.accountEmail) {
    throw new Error('Sign in to your account first.');
  }
  const currentAuthSecret = deriveAuthSecret(st.accountEmail, currentPassword);
  const newAuthSecret = deriveAuthSecret(st.accountEmail, newPassword);
  const newVaultSaltB64 = generateVaultSaltB64();
  const newVaultKey = deriveVaultKey(newPassword, newVaultSaltB64);

  const payload = buildAccountVaultPayload(st);
  const newVaultEnc = encryptAccountVault(payload, newVaultKey, st.accountEmail);

  const data = await directoryRequest(baseUrl, 'change_password', {
    method: 'POST',
    token: st.accountSessionToken,
    body: {
      currentAuthSecret,
      newAuthSecret,
      newVaultSaltB64,
      newVaultEnc,
    },
    fetchImpl,
  });

  writeSettings({
    accountVaultKeyB64: newVaultKey.toString('base64'),
    accountVaultSaltB64: newVaultSaltB64,
    accountVaultVersion: Number(data.vaultVersion) || st.accountVaultVersion + 1,
    accountLastSyncedAt: Date.now(),
  });
  return { ok: true, vaultVersion: data.vaultVersion };
}

export async function logoutLocalAccount({ directoryUrl = '' } = {}, fetchImpl = fetch) {
  const st = readSettings();
  const baseUrl = resolveAccountDirectoryUrl(directoryUrl);
  if (baseUrl && st.accountSessionToken) {
    await directoryRequest(baseUrl, 'logout', {
      method: 'POST',
      token: st.accountSessionToken,
      body: {},
      fetchImpl,
    }).catch(() => {});
  }
  return writeSettings({
    accountEmail: '',
    accountName: '',
    accountSessionToken: '',
    accountVaultKeyB64: '',
    accountVaultSaltB64: '',
    accountVaultVersion: 0,
    accountLoggedInAt: 0,
    accountLastSyncedAt: 0,
    driveBackupEnabled: false,
    driveBackupUrl: '',
    driveBackupToken: '',
    cloudSyncEnabled: false,
    cloudSyncRepo: '',
    cloudSyncToken: '',
    apiKey: '',
  });
}

export async function deleteRemoteAccount(
  { password, directoryUrl = '' } = {},
  fetchImpl = fetch
) {
  const baseUrl = requireDirectoryUrl(directoryUrl);
  const st = readSettings();
  if (!st.accountSessionToken || !st.accountEmail) {
    throw new Error('Sign in to your account first.');
  }
  const authSecret = deriveAuthSecret(st.accountEmail, password);
  await directoryRequest(baseUrl, 'delete_account', {
    method: 'POST',
    token: st.accountSessionToken,
    body: { authSecret },
    fetchImpl,
  });
  return writeSettings({
    accountEmail: '',
    accountName: '',
    accountSessionToken: '',
    accountVaultKeyB64: '',
    accountVaultSaltB64: '',
    accountVaultVersion: 0,
    accountLoggedInAt: 0,
    accountLastSyncedAt: 0,
  });
}
