# RULES — LyricStage Users Edition

Monorepo: React/Vite client + Node server (`server/`), Hidden Multi-User Account Directory (`directory-api/`), Electron desktop (`desktop/`), Flutter Android app (`mobile/`), browser extension (`extension/`).

## Commands

- Install / test / build (repo root): `npm ci` → `npm test` → `npm run build`
- Desktop installer + portable: `npm run build:desktop` (output `dist-desktop/`, `--publish never`)
- Mobile: `cd mobile` → `flutter pub get` → `flutter analyze --no-fatal-infos` → `flutter test` → `flutter build apk --release`
- Release: push tag `vX.Y.Z` → `.github/workflows/release.yml` publishes Setup `.exe`, Portable `.exe`, Portable `.zip`, Extension `.zip`, Android `.apk`, and `SHA256SUMS.txt`.

## Conventions

- Version lives in `package.json` (`package-lock.json`), `mobile/pubspec.yaml` (`version: X.Y.Z+CODE`), `extension/manifest.json`, `directory-api/index.php` (`LSU_DIRECTORY_VERSION`), `client/index.html`, and `mobile/lib/services/updater_service.dart` (`defaultValue`). **Always bump all of these together.**
- `tests/version-consistency.test.js` enforces version parity; `tests/privacy-guard.test.js` blocks personal emails, domains, legacy app IDs, or single-user PHP DB UI from ever entering this repo.
- Never commit `mobile/android/key.properties`, `mobile/android/app/*.jks`, `directory-api/config.php`, `data/`, `dist/`, or `dist-desktop/`.
- Use Node or editor tools for file edits (never PowerShell `Set-Content`, which adds a UTF-8 BOM).

## Porting Features from Personal Repo

A local-only `upstream` git remote points to the personal repo (`../lyricstage`). To port a new feature commit without leaking personal data:

```powershell
git fetch upstream
git cherry-pick <commit-hash>
npm test    # Privacy Guard fails immediately if any personal data slips in
```
