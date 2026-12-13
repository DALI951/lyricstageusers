# LyricStage Hidden Account Directory (`directory-api`)

Lightweight multi-user PHP 8 + MySQL API that maps a user's **email** to their **client-side AES-256-GCM encrypted links vault** (their own Google Drive URL/token, Private GitHub repo/token, and Gemini API key).

- Stores **zero** songs, **zero** lyrics, and **zero** MP3 binaries (~1 KB per user).
- Never sees raw passwords, Gemini keys, Drive tokens, or GitHub tokens.
- Hidden from end users — users simply see **Sign In / Create Account**.

## Deploy in 3 Steps

1. Upload `index.php` and `.htaccess` to any HTTPS PHP 8 + MySQL directory (for example `https://yourdomain.com/ls-accounts/index.php`).
2. Copy `config.example.php` → `config.php` on the server and fill in your MySQL `host`, `name`, `user`, `pass`. Tables (`lsu_users`, `lsu_sessions`, `lsu_rate_limits`) are created automatically on first request.
3. Set your live HTTPS URL in two places (or via GitHub Actions secret `ACCOUNT_DIRECTORY_URL`):
   - Desktop: `DEFAULT_ACCOUNT_DIRECTORY_URL` in `server/lib/config.js`
   - Mobile: `defaultDirectoryUrl` in `mobile/lib/services/account_directory_service.dart`
