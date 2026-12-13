import crypto from 'node:crypto';

export const AUTH_KDF_ITERATIONS = 100000;
export const VAULT_KDF_ITERATIONS = 210000;
export const VAULT_FORMAT = 'lsu-vault-v1';

export function normalizeAccountEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

/**
 * Derives a client-side authentication secret sent over HTTPS instead of the raw password.
 * Domain-separated from the vault encryption key so the directory server never learns
 * either the raw password or the key capable of decrypting the user's vault.
 */
export function deriveAuthSecret(email, password) {
  const cleanEmail = normalizeAccountEmail(email);
  const pass = String(password || '');
  if (!cleanEmail || !cleanEmail.includes('@')) {
    throw new Error('Please enter a valid email address.');
  }
  if (pass.length < 6) {
    throw new Error('Password must be at least 6 characters.');
  }
  const salt = Buffer.from(`lsu-auth-v1:${cleanEmail}`, 'utf8');
  return crypto
    .pbkdf2Sync(Buffer.from(pass, 'utf8'), salt, AUTH_KDF_ITERATIONS, 32, 'sha256')
    .toString('base64');
}

export function generateVaultSaltB64() {
  return crypto.randomBytes(16).toString('base64');
}

/**
 * Derives the 256-bit vault encryption key strictly on the user's device.
 * Never transmitted to the server.
 */
export function deriveVaultKey(password, vaultSaltB64) {
  const pass = String(password || '');
  const salt = Buffer.from(String(vaultSaltB64 || '').trim(), 'base64');
  if (pass.length < 6) {
    throw new Error('Password must be at least 6 characters.');
  }
  if (salt.length < 12) {
    throw new Error('Invalid vault salt.');
  }
  return crypto.pbkdf2Sync(Buffer.from(pass, 'utf8'), salt, VAULT_KDF_ITERATIONS, 32, 'sha256');
}

/**
 * Encrypts a JSON-serializable user links/settings object with AES-256-GCM.
 * Uses normalized email as Additional Authenticated Data (AAD) to prevent cross-account swapping.
 */
export function encryptAccountVault(payloadObj, vaultKeyBuf, email) {
  const key = Buffer.isBuffer(vaultKeyBuf)
    ? vaultKeyBuf
    : Buffer.from(String(vaultKeyBuf || ''), 'base64');
  if (key.length !== 32) {
    throw new Error('Invalid 256-bit vault key.');
  }
  const cleanEmail = normalizeAccountEmail(email);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (cleanEmail) {
    cipher.setAAD(Buffer.from(cleanEmail, 'utf8'));
  }
  const plaintext = Buffer.from(JSON.stringify(payloadObj || {}), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    app: 'LyricStage',
    format: VAULT_FORMAT,
    kdf: 'pbkdf2-sha256',
    iterations: VAULT_KDF_ITERATIONS,
    cipher: 'aes-256-gcm',
    ivB64: iv.toString('base64'),
    tagB64: tag.toString('base64'),
    dataB64: ciphertext.toString('base64'),
    updatedAt: Date.now(),
  };
}

/**
 * Decrypts a `lsu-vault-v1` AES-256-GCM envelope using the device-only vault key.
 */
export function decryptAccountVault(envelope, vaultKeyBuf, email) {
  if (!envelope || envelope.format !== VAULT_FORMAT) {
    throw new Error('Unsupported encrypted account vault format.');
  }
  const key = Buffer.isBuffer(vaultKeyBuf)
    ? vaultKeyBuf
    : Buffer.from(String(vaultKeyBuf || ''), 'base64');
  if (key.length !== 32) {
    throw new Error('Invalid 256-bit vault key.');
  }
  const cleanEmail = normalizeAccountEmail(email);
  const iv = Buffer.from(String(envelope.ivB64 || ''), 'base64');
  const tag = Buffer.from(String(envelope.tagB64 || ''), 'base64');
  const data = Buffer.from(String(envelope.dataB64 || ''), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  if (cleanEmail) {
    decipher.setAAD(Buffer.from(cleanEmail, 'utf8'));
  }
  decipher.setAuthTag(tag);
  try {
    const out = Buffer.concat([decipher.update(data), decipher.final()]);
    const parsed = JSON.parse(out.toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    const err = new Error('Could not decrypt your account links. Check your password and try again.');
    err.code = 'VAULT_DECRYPT_FAILED';
    throw err;
  }
}
