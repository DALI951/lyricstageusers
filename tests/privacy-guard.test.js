import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'data',
  'dist',
  'dist-desktop',
  'build',
  '.dart_tool',
  '.gradle',
  '.idea',
]);

const SKIP_FILES = new Set([
  'package-lock.json',
  'pubspec.lock',
  'privacy-guard.test.js',
]);

const TEXT_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.json', '.html', '.css',
  '.php', '.dart', '.kt', '.kts', '.gradle', '.xml', '.yaml', '.yml',
  '.md', '.txt', '.sh', '.ps1', '.bat', '.gs', '.nsh', '.py', '.htaccess',
]);

// Forbidden personal strings, legacy personal server URLs, and removed single-user PHP Cloud DB UI.
// Prevents any accidental leak when cherry-picking features from an upstream personal repo.
const FORBIDDEN_PATTERNS = [
  { name: 'personal email', re: /minod9349/i },
  { name: 'personal domain', re: /powerpme|modali\./i },
  { name: 'personal desktop appId', re: /com\.dali\./i },
  { name: 'personal android appId', re: /dev\.dali951/i },
  { name: 'personal sync repo', re: /DALI951\/lyricstage-sync/i },
  { name: 'personal local path', re: /C:[\\/]Users[\\/]Dali/i },
  { name: 'personal LAN IP', re: /10\.235\.107\.40|192\.168\.1\.154/ },
  { name: 'personal sibling project', re: /yt-karaoke-translator|from-streamhub/i },
  { name: 'removed single-user PHP Cloud DB UI', re: /Primary Cloud Database &(?:amp;)? MP3 Storage|\/api\/sync\/db\/setup/i },
];

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      walk(path.join(dir, ent.name), out);
    } else if (ent.isFile()) {
      if (SKIP_FILES.has(ent.name)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (TEXT_EXTS.has(ext) || ent.name === '.htaccess' || ent.name === '.gitignore') {
        out.push(path.join(dir, ent.name));
      }
    }
  }
  return out;
}

test('privacy guard: zero personal emails, domains, legacy app IDs, or single-user PHP Cloud DB references exist', () => {
  const files = walk(root);
  const violations = [];

  for (const absPath of files) {
    const rel = path.relative(root, absPath).replace(/\\/g, '/');
    const content = fs.readFileSync(absPath, 'utf8');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.re.test(line)) {
          violations.push(`${rel}:${i + 1} [${rule.name}] -> ${line.trim().slice(0, 120)}`);
        }
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Personal/legacy data leaked into lyricstageusers:\n${violations.join('\n')}`
  );
});
