import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstageusers-auth-'));
process.env.LYRICSTAGE_DATA_DIR = tmpDir;
process.env.LYRICSTAGE_DIRECTORY_URL = 'https://directory.example.test/ls-accounts/index.php';

const cryptoMod = await import('../server/lib/account-crypto.js');
const cfgMod = await import('../server/lib/config.js');
const authMod = await import('../server/lib/auth-service.js');

test('account-crypto: zero-knowledge PBKDF2 + AES-256-GCM round-trip & AAD protection', () => {
  const email = 'Alice@Example.com';
  const pw = 'super-secret-pass-42';

  const authSecret = cryptoMod.deriveAuthSecret(email, pw);
  assert.equal(authSecret, cryptoMod.deriveAuthSecret('alice@example.com', pw));
  assert.notEqual(authSecret, pw);
  assert.ok(Buffer.from(authSecret, 'base64').length === 32);

  const saltB64 = cryptoMod.generateVaultSaltB64();
  const vaultKey = cryptoMod.deriveVaultKey(pw, saltB64);
  assert.notEqual(vaultKey.toString('base64'), authSecret);

  const payload = {
    apiKey: 'AIzaSyFakeTestKey00001',
    driveBackupUrl: 'https://script.google.com/macros/s/fake-user/exec',
    driveBackupToken: 'drv_user_tok_999',
    cloudSyncRepo: 'alice-demo/my-lyrics-vault',
    cloudSyncToken: 'ghp_fake_user_token_999',
  };
  const env = cryptoMod.encryptAccountVault(payload, vaultKey, email);
  assert.equal(env.format, 'lsu-vault-v1');
  const serialized = JSON.stringify(env);
  assert.equal(serialized.includes('AIzaSyFakeTestKey'), false);
  assert.equal(serialized.includes('drv_user_tok_999'), false);
  assert.equal(serialized.includes('ghp_fake_user_token_999'), false);

  const decrypted = cryptoMod.decryptAccountVault(env, vaultKey, 'alice@example.com');
  assert.deepEqual(decrypted, payload);

  // Wrong email (AAD mismatch) must fail decryption
  assert.throws(
    () => cryptoMod.decryptAccountVault(env, vaultKey, 'bob@example.com'),
    (err) => err.code === 'VAULT_DECRYPT_FAILED'
  );

  // Wrong password must fail decryption
  const wrongKey = cryptoMod.deriveVaultKey('wrong-password-99', saltB64);
  assert.throws(
    () => cryptoMod.decryptAccountVault(env, wrongKey, email),
    (err) => err.code === 'VAULT_DECRYPT_FAILED'
  );
});

test('auth-service: multi-user register -> logout -> login restores Drive/GitHub/API key without server seeing plaintext', async () => {
  const usersDb = new Map();
  let nextSess = 1;

  const mockFetch = async (url, opts = {}) => {
    const u = new URL(url);
    const action = u.searchParams.get('action');
    const body = opts.body ? JSON.parse(opts.body) : {};
    const authHeader = opts.headers?.Authorization || '';
    const bearer = authHeader.replace(/^Bearer\s+/i, '');

    if (action === 'register') {
      // Server must NEVER receive raw password or plaintext user tokens
      assert.equal(JSON.stringify(body).includes('MyStrongPassword!'), false);
      assert.equal(JSON.stringify(body).includes('AIzaSyUserKey123'), false);
      assert.equal(JSON.stringify(body).includes('drv_secret_alice'), false);
      const sess = `lsu_sess_${nextSess++}_${'a'.repeat(32)}`;
      usersDb.set(body.email, {
        email: body.email,
        displayName: body.displayName || 'Alice',
        authSecret: body.authSecret,
        vaultSaltB64: body.vaultSaltB64,
        vaultEnc: body.vaultEnc,
        vaultVersion: 1,
        sessions: new Set([sess]),
      });
      return new Response(
        JSON.stringify({
          ok: true,
          sessionToken: sess,
          user: { email: body.email, displayName: body.displayName || 'Alice' },
          vaultSaltB64: body.vaultSaltB64,
          vaultEnc: body.vaultEnc,
          vaultVersion: 1,
        }),
        { status: 201 }
      );
    }

    if (action === 'login') {
      const row = usersDb.get(body.email);
      if (!row || row.authSecret !== body.authSecret) {
        return new Response(JSON.stringify({ ok: false, error: 'Invalid email or password.' }), { status: 401 });
      }
      const sess = `lsu_sess_${nextSess++}_${'b'.repeat(32)}`;
      row.sessions.add(sess);
      return new Response(
        JSON.stringify({
          ok: true,
          sessionToken: sess,
          user: { email: row.email, displayName: row.displayName },
          vaultSaltB64: row.vaultSaltB64,
          vaultEnc: row.vaultEnc,
          vaultVersion: row.vaultVersion,
        }),
        { status: 200 }
      );
    }

    const activeUser = [...usersDb.values()].find((r) => r.sessions.has(bearer));
    if (!activeUser) {
      return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), { status: 401 });
    }

    if (action === 'vault_save') {
      activeUser.vaultEnc = body.vaultEnc;
      activeUser.vaultVersion += 1;
      return new Response(
        JSON.stringify({ ok: true, vaultVersion: activeUser.vaultVersion, updatedAt: Date.now() }),
        { status: 200 }
      );
    }

    if (action === 'change_password') {
      if (activeUser.authSecret !== body.currentAuthSecret) {
        return new Response(JSON.stringify({ ok: false, error: 'Wrong password' }), { status: 401 });
      }
      activeUser.authSecret = body.newAuthSecret;
      activeUser.vaultSaltB64 = body.newVaultSaltB64;
      activeUser.vaultEnc = body.newVaultEnc;
      activeUser.vaultVersion += 1;
      return new Response(JSON.stringify({ ok: true, vaultVersion: activeUser.vaultVersion }), { status: 200 });
    }

    if (action === 'logout') {
      activeUser.sessions.delete(bearer);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (action === 'delete_account') {
      if (activeUser.authSecret !== body.authSecret) {
        return new Response(JSON.stringify({ ok: false, error: 'Wrong password' }), { status: 401 });
      }
      usersDb.delete(activeUser.email);
      return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
    }

    return new Response(JSON.stringify({ ok: false, error: 'Not found' }), { status: 404 });
  };

  // User already configured their own Drive, GitHub & Gemini key locally
  cfgMod.writeSettings({
    apiKey: 'AIzaSyUserKey123',
    driveBackupEnabled: true,
    driveBackupUrl: 'https://script.google.com/macros/s/alice-drive/exec',
    driveBackupToken: 'drv_secret_alice',
    cloudSyncEnabled: true,
    cloudSyncRepo: 'alice-demo/lyricstage-sync',
    cloudSyncToken: 'ghp_alice_pat_123456',
  });

  // 1. Register encrypts & uploads links
  const reg = await authMod.registerAccount(
    { email: 'alice@example.com', password: 'MyStrongPassword!', displayName: 'Alice' },
    mockFetch
  );
  assert.equal(reg.ok, true);
  assert.equal(reg.account.email, 'alice@example.com');

  // Sanitized settings must NEVER leak session token or vault key to browser
  const sanitized = cfgMod.sanitizeSettingsForClient(cfgMod.readSettings());
  assert.equal(sanitized.hasAccountSession, true);
  assert.equal(sanitized.accountSessionToken, undefined);
  assert.equal(sanitized.accountVaultKeyB64, undefined);

  // 2. Logout wipes local keys & links
  await authMod.logoutLocalAccount({}, mockFetch);
  let st = cfgMod.readSettings();
  assert.equal(st.accountEmail, '');
  assert.equal(st.apiKey, '');
  assert.equal(st.driveBackupUrl, '');
  assert.equal(st.cloudSyncRepo, '');

  // 3. Login on a fresh device restores all user-owned links & API key
  const login = await authMod.loginAccount(
    { email: 'alice@example.com', password: 'MyStrongPassword!' },
    mockFetch
  );
  assert.equal(login.ok, true);
  assert.equal(login.restoredLinks.hasDrive, true);
  assert.equal(login.restoredLinks.hasGitHub, true);
  assert.equal(login.restoredLinks.hasApiKey, true);
  st = cfgMod.readSettings();
  assert.equal(st.apiKey, 'AIzaSyUserKey123');
  assert.equal(st.driveBackupUrl, 'https://script.google.com/macros/s/alice-drive/exec');
  assert.equal(st.driveBackupToken, 'drv_secret_alice');
  assert.equal(st.cloudSyncRepo, 'alice-demo/lyricstage-sync');
  assert.equal(st.cloudSyncToken, 'ghp_alice_pat_123456');

  // 4. Change password re-encrypts vault cleanly
  await authMod.changeAccountPassword(
    { currentPassword: 'MyStrongPassword!', newPassword: 'BrandNewPassword!2' },
    mockFetch
  );
  await authMod.logoutLocalAccount({}, mockFetch);
  await assert.rejects(() =>
    authMod.loginAccount({ email: 'alice@example.com', password: 'MyStrongPassword!' }, mockFetch)
  );
  const login2 = await authMod.loginAccount(
    { email: 'alice@example.com', password: 'BrandNewPassword!2' },
    mockFetch
  );
  assert.equal(login2.settings.driveBackupToken, 'drv_secret_alice');

  // 5. Delete account wipes user cleanly
  await authMod.deleteRemoteAccount({ password: 'BrandNewPassword!2' }, mockFetch);
  assert.equal(usersDb.has('alice@example.com'), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
