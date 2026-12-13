import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const port = Number(process.env.PORT) || 4785;
const url = `http://127.0.0.1:${port}`;
const distIndex = path.join(rootDir, 'client', 'dist', 'index.html');

async function isServerUp() {
  try {
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

function findDesktopBrowser() {
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

async function runBuildIfNeeded() {
  if (fs.existsSync(distIndex)) return;
  console.log('Building LyricStage UI for first launch...');
  await new Promise((resolve, reject) => {
    const p = spawn('npm', ['run', 'build'], {
      cwd: rootDir,
      stdio: 'inherit',
      shell: true,
    });
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Build failed (${code})`))));
  });
}

async function main() {
  await runBuildIfNeeded();

  if (!(await isServerUp())) {
    const serverProc = spawn(process.execPath, [path.join(rootDir, 'server', 'index.js')], {
      cwd: rootDir,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, PORT: String(port) },
    });
    serverProc.unref();

    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (await isServerUp()) break;
    }
  }

  const browser = findDesktopBrowser();
  if (browser) {
    // Open as a clean chromeless PC desktop media player window!
    const profileDir = path.join(rootDir, 'data', 'app-window-profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const win = spawn(
      browser,
      [
        `--app=${url}`,
        '--window-size=1400,880',
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
      ],
      { detached: true, stdio: 'ignore' }
    );
    win.unref();
    console.log(`Opened LyricStage desktop window -> ${url}`);
  } else {
    // Fallback to default OS browser
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    console.log(`Opened LyricStage in default browser -> ${url}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
