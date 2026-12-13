# LyricStage Users (`lyricstageusers`) — Design Spec

_Date: 2026-12-13_

## 1. Intent & Why

Create a clean, standalone user-facing distribution of **LyricStage** in a brand-new repository (`github.com/DALI951/lyricstageusers`), leaving your personal repo completely untouched.

Every user gets the full LyricStage experience (Desktop Electron app, Android Flutter app, Browser Extension, karaoke studio, AI sync/translation/phonetics/mood/insights, Audio Studio/EQ/Vocal Remover/AI Stems, Sing & Record, Video Export, TV Cast, LRCLIB/ID3 lyrics) with:
- **Zero personal traces** of your email, personal server, personal repos, local paths, IPs, or unrelated projects.
- **No visible PHP Cloud DB server** — your personal PHP/MySQL media server is completely removed from the app.
- **User-owned cloud & AI** — each user adds their own Gemini API key and connects their own Google Drive, Private GitHub Repo, and/or PC ↔ Phone Wi-Fi LAN sync.
- **Effortless multi-device login (No Firebase)** — users create an account with Email + Password; their Drive/GitHub/Gemini links are **client-side encrypted (AES-256-GCM)** and saved to a tiny hidden multi-user PHP Account Directory (`directory-api/`). Logging in on a new PC or Android phone decrypts their links locally and pulls their library directly from their own Google Drive or GitHub.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Separate standalone repository pushed to `DALI951/lyricstageusers`.
- 100% scrub of personal strings, emails, domains, app IDs, dev tools, and personal test/doc fixtures.
- Hidden multi-user PHP Account Directory (`directory-api/index.php`) storing **only** `email`, Argon2id password verifier, per-user vault salt, and a ≤ 64 KB client-side encrypted vault blob.
- Identical zero-knowledge crypto on Desktop (Node `crypto`) and Android (Flutter `package:cryptography`) so a user can sign up on PC and immediately log in on Android (and vice versa).
- Clean, consumer-friendly **Sign In / Create Account / Use Offline** flows on both PC and Android with zero "Server URL" or "API Token" inputs.

### Non-Goals
- No Firebase (Auth, Firestore, or Storage).
- No server-side storage of user songs, lyrics, playlists, or MP3 binaries on your PHP host.
- No payment/subscription paywall yet (can be layered on top of `lsu_users` later).

### Anti-Goals (Must Never Happen)
- Never expose your personal PHP database, email, or `Server URL` box in the user UI.
- Never copy `data/`, `*.jks`, `key.properties`, or personal tokens into `lyricstageusers`.
- Never let the Account Directory server see the user's plaintext Gemini key, Drive token, GitHub PAT, or vault decryption key.
- Never break offline-only mode — users must still be able to use LyricStage locally without creating an account.

---

## 3. Approaches Considered

| Approach | Summary | Tradeoff | Decision |
| :--- | :--- | :--- | :--- |
| **1. Tiny Hidden PHP Account Directory + Client-Side Encrypted Vault** | Multi-user `directory-api/index.php` (2 tiny MySQL tables, no songs/MP3s) stores email + Argon2id verifier + client-encrypted Drive/GitHub/API-key vault. URL baked invisibly into app. | Minimal hosting footprint (~1 KB/user), works with any email, zero Google OAuth verification screens, server never sees user keys. | **Selected** |
| **2. Zero-Server Google Drive OAuth** | No PHP server; direct Google Sign-In writes encrypted profile & songs into user's own Drive. | Zero hosting, but Google accounts only and requires Google OAuth app verification (otherwise shows "Unverified app" warning). | Rejected |
| **3. Shared Firebase Project** | Firebase Auth + Firestore per-user isolation. | Fastest auth, but explicitly excluded ("don't use Firebase at all"). | Rejected |

---

## 4. Architecture & Design Details

### 4.1 Rebranding & Personal Data Scrub

| Area | Configuration (`lyricstageusers`) |
| :--- | :--- |
| Repo & Folder | `lyricstageusers` (`DALI951/lyricstageusers`) |
| Desktop `appId` | `com.lyricstage.users` |
| Android `applicationId` / `namespace` | `app.lyricstage.users` |
| Android Kotlin / Channels | `app.lyricstage.users`, `app.lyricstage.users/*` |
| Auto-Updater Repo | `DALI951/lyricstageusers` |
| LRCLIB User-Agent | `LyricStage/1.0 (https://github.com/DALI951/lyricstageusers)` |
| Personal Defaults & Legacy Sync | Completely removed (neutral placeholders only) |
| Release ZIP Hygiene | Excludes internal dev notes & `directory-api/` |

### 4.2 Hidden Multi-User Account Directory (`directory-api/`)

Lives in `directory-api/` (excluded from desktop/mobile/portable builds — only deployed by you to your PHP/MySQL host):
- `directory-api/index.php` — Multi-user REST JSON API (PHP 8 + MySQL PDO, prepared statements, `PDO::ATTR_EMULATE_PREPARES => false`).
- `directory-api/config.example.php` — Clean template with placeholders only (no personal email or DB credentials).
- `directory-api/.htaccess` — Denies `config.php`, enables `HTTP_AUTHORIZATION`, enforces security headers.
- User Google Drive Apps Script stays available at `docs/gdrive-backup-apps-script.gs` so users can paste it into their own Google account.

#### MySQL Schema (Auto-created, `lsu_` prefix — zero songs or MP3s)
1. **`lsu_users`**: `id` (BIGINT PK), `email` (VARCHAR(255) UNIQUE), `display_name` (VARCHAR(120)), `password_hash` (VARCHAR(255), Argon2id), `vault_salt_b64` (VARCHAR(64)), `vault_enc_json` (MEDIUMTEXT, max 64 KB), `vault_version` (INT), `created_at` (BIGINT), `updated_at` (BIGINT).
2. **`lsu_sessions`**: `token_hash` (CHAR(64) PK, SHA-256 of opaque `lsu_` token), `user_id` (BIGINT FK → `lsu_users.id` ON DELETE CASCADE), `device_name` (VARCHAR(80)), `created_at` (BIGINT), `expires_at` (BIGINT, 90-day sliding), `last_used_at` (BIGINT).
3. **`lsu_rate_limits`**: `bucket_key` (VARCHAR(128) PK), `attempts` (INT), `window_start` (BIGINT) — limits auth attempts per IP + email (e.g. 10 attempts / 15 min).

#### Zero-Knowledge Client-Side Crypto Protocol (`lsu-vault-v1`)
Implemented identically in `server/lib/account-crypto.js` (Node) and `mobile/lib/services/crypto_vault.dart` (Dart):

```text
User enters (email, password)
  │
  ├─► authSecret = Base64( PBKDF2-SHA256(password, "lsu-auth-v1:" + lower(email), 100,000 iters, 32 B) )
  │      └─► Sent over HTTPS to directory-api → Server stores/verifies password_hash(authSecret, ARGON2ID)
  │          (Server NEVER sees raw password or vaultKey!)
  │
  └─► vaultKey   = PBKDF2-SHA256(password, vaultSalt [16 random bytes], 210,000 iters, 32 B)
         └─► Stays strictly on user's device!
         └─► Encrypts/decrypts JSON links bundle with AES-256-GCM (12 B random IV, 16 B tag, AAD = lower(email))
```

**Encrypted Vault Payload (`vault_enc_json` decrypted locally):**
```json
{
  "v": 1,
  "apiKey": "",
  "model": "gemini-3.5-flash-lite",
  "customLang": "ar",
  "defaultLyricTrack": "original",
  "secondaryLyricTrack": "none",
  "autoTranslateOnImport": false,
  "autoTranslateLang": "en",
  "driveBackupEnabled": true,
  "driveBackupUrl": "https://script.google.com/macros/s/.../exec",
  "driveBackupToken": "...",
  "driveBackupDir": "",
  "cloudSyncEnabled": true,
  "cloudSyncRepo": "alice/my-lyricstage-sync",
  "cloudSyncBranch": "main",
  "cloudSyncToken": "ghp_...",
  "updatedAt": 1765620000000
}
```

#### Directory API Endpoints (`directory-api/index.php?action=...`)
- `GET health` — status check.
- `POST register` — `{ email, displayName, authSecret, vaultSaltB64, vaultEncJson, deviceName }` → creates user, issues `sessionToken`.
- `POST login` — `{ email, authSecret, deviceName }` → verifies Argon2id hash, issues `sessionToken`, returns `{ user, vaultSaltB64, vaultEncJson }`.
- `GET vault_get` (Bearer `sessionToken`) — fetches latest `vaultSaltB64` + `vaultEncJson`.
- `POST vault_save` (Bearer `sessionToken`) — updates `vaultEncJson` (size ≤ 64 KB) + `displayName`.
- `POST change_password` (Bearer `sessionToken`) — verifies `currentAuthSecret`, atomically updates `password_hash`, `vault_salt_b64`, `vault_enc_json`, revokes other device sessions.
- `POST logout` (Bearer `sessionToken`) — deletes current session row.
- `POST delete_account` (Bearer `sessionToken`) — verifies `authSecret`, deletes user + all sessions.

### 4.3 Hidden Directory URL Configuration
- Single constant in `server/lib/config.js` (`ACCOUNT_DIRECTORY_URL`, overridable via `LYRICSTAGE_DIRECTORY_URL` env var) and `mobile/lib/services/account_directory_service.dart` (`String.fromEnvironment('ACCOUNT_DIRECTORY_URL', defaultValue: '...')`).
- **Users never see or type a server URL.**
- If `ACCOUNT_DIRECTORY_URL` is blank (before you deploy `directory-api/index.php`), the UI degrades gracefully to Offline / Drive / GitHub / LAN mode with a friendly "Cloud account sign-in is not enabled in this build yet" notice.

### 4.4 Desktop & Mobile UX Changes
- **Removed from Desktop & Mobile UI:**
  - Entire legacy single-user Cloud DB card in `SettingsModal.jsx` and `SyncSettingsScreen`.
  - "Server URL", "Direct API Token", and legacy OAuth inputs in `LoginGate.jsx`.
  - Legacy sibling-extension key import button & endpoint.
- **New Account Experience (Desktop `LoginGate.jsx` + Settings, Mobile `OnboardingPairScreen` + Sync tab):**
  - Clean **Sign In / Create Account** form: Email + Password (+ Display Name on sign up) + **Continue Offline** button.
  - On **Sign In**: decrypts the user's vault locally → restores their Gemini API key, Google Drive Web App URL/token, Private GitHub Repo/PAT, and preferences → immediately triggers sync so their songs, lyrics, cover art, and MP3s come straight down from **their own** Google Drive / GitHub!
  - Whenever a signed-in user saves their Gemini key, Google Drive link, or GitHub repo in Settings, the app automatically re-encrypts their vault using their locally stored `vaultKey` and updates the directory silently.
  - Account controls in Settings: **Sync Account Links**, **Change Password**, **Sign Out** (clears local session & vault key), and **Delete Account**.
- **Client Secret Storage:**
  - Android: `sessionToken`, `vaultKeyB64`, Drive token, GitHub token, and Gemini key stored in `FlutterSecureStorage` (Android Keystore).
  - Desktop: `sessionToken` and `vaultKeyB64` stored via Electron `safeStorage` when running packaged in Electron, with clean fallback for `npm start` / tests.

---

## 5. Calls Made (Please Check)

1. **GitHub repo visibility:** I will create `DALI951/lyricstageusers` as **Public** if you want the built-in GitHub Releases auto-updater to work for users without a GitHub token, OR **Private** if you want the code private (note: anonymous users cannot check GitHub Releases on a private repo). *Please let me know: **Public** or **Private**?*
2. **Initial Directory URL:** Since `directory-api/index.php` hasn't been uploaded to your host yet, I will leave `ACCOUNT_DIRECTORY_URL` as an easy single constant/env var (ready for you to paste your live URL once you upload `directory-api/`), and verify the full end-to-end flow with automated tests.
3. **Version:** Start `lyricstageusers` cleanly at `1.0.0` (`1.0.0+100` on Android) across all version-checked files so it has a fresh product version history.
4. **No build yet / tests only:** I will verify with `npm test`, `npm run build`, and `flutter analyze` + `flutter test` (and won't cut a release tag or build heavy `.exe`/`.apk` binaries until you say so).

---

## 6. Verification Plan
- `npm test` — all existing tests adapted + new tests covering `account-crypto`, zero-knowledge `register` / `login` / `vault_save` / `change_password` / `delete_account`, personal-string scrub check, and version consistency.
- `npm run build` — Vite production client build succeeds with zero errors.
- `flutter analyze --no-fatal-infos` + `flutter test` — all Flutter tests pass, including cross-platform test vector proving Dart `CryptoVault` decrypts a vault encrypted by Node `account-crypto.js` (and vice versa).
- Automated grep verification across the entire `lyricstageusers` repo confirming zero personal emails, domains, paths, handles (other than the requested `DALI951/lyricstageusers` repo URL), or old PHP Cloud DB UI references remain.
