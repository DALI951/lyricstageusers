import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const readJson = (p) => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));
const readText = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const pkgVersion = readJson('package.json').version;
const parseSemver = (s) =>
  String(s || '0')
    .replace(/^v/i, '')
    .split(/[-+]/)[0]
    .split('.')
    .map((n) => parseInt(n, 10) || 0);

test('every surface reports the same version', () => {
  const pubspec = readText('mobile/pubspec.yaml');
  const pubVersion = /^version:\s*([0-9]+\.[0-9]+\.[0-9]+)/m.exec(pubspec)?.[1];
  assert.equal(pubVersion, pkgVersion, 'mobile/pubspec.yaml version must match package.json');

  const manifest = readJson('extension/manifest.json').version;
  assert.equal(manifest, pkgVersion, 'extension/manifest.json version must match package.json');

  const php = readText('directory-api/index.php');
  const phpVersion = /LSU_DIRECTORY_VERSION\s*=\s*'([0-9]+\.[0-9]+\.[0-9]+)'/.exec(php)?.[1];
  assert.equal(phpVersion, pkgVersion, 'directory-api/index.php LSU_DIRECTORY_VERSION must match package.json');

  const html = readText('client/index.html');
  assert.match(html, new RegExp(`LyricStage v${pkgVersion.replace(/\./g, '\\.')}`));
});

test('server derives APP_VERSION instead of hardcoding it', () => {
  const src = readText('server/index.js');
  assert.doesNotMatch(
    src,
    /const APP_VERSION\s*=\s*['"][0-9]+\.[0-9]+\.[0-9]+['"]/,
    'APP_VERSION must be read from package.json (hardcoding caused a permanent "update available" nag)'
  );
  assert.match(src, /readFileSync\(path\.join\(ROOT_DIR, 'package\.json'\)/);
});

test('mobile updater reads the real installed version', () => {
  const src = readText('mobile/lib/services/updater_service.dart');
  assert.doesNotMatch(src, /currentVersion\s*=\s*'[0-9]+\.[0-9]+\.[0-9]+'/);
  assert.match(src, /String\.fromEnvironment\(\s*'APP_VERSION'/);
  assert.match(readText('.github/workflows/release.yml'), /--dart-define=APP_VERSION=/);
  // The fallback (local `flutter run` / builds without --dart-define) drifted
  // to 2.4.6 while the app was 2.4.7, so pin it to package.json too.
  const fallback = /APP_VERSION',\s*defaultValue:\s*'([0-9]+\.[0-9]+\.[0-9]+)'/.exec(src)?.[1];
  assert.equal(fallback, pkgVersion, 'updater_service.dart APP_VERSION defaultValue must match package.json');
});
