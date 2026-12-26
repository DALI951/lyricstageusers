const { app, BrowserWindow, Menu, Tray, nativeImage, shell, ipcMain, dialog, Notification } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const APP_PORT = Number(process.env.PORT) || 4785;
const APP_URL = `http://127.0.0.1:${APP_PORT}`;
const ROOT_DIR = path.resolve(__dirname, '..');

// Allow remote-triggered playback (Phone "Send to PC", LAN Remote, Browser Extension)
// without Chromium blocking audio due to missing local mouse gesture.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow = null;
let tray = null;
let serverHandle = null;
let isQuitting = false;
let allowWindowCloseQuit = false;
let readyUpdateMeta = null;
let lowEndModeActive = false;

// Ensure single desktop instance
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    focusMainWindow();
  });
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function resolveDataDir() {
  if (process.env.LYRICSTAGE_DATA_DIR) {
    return path.resolve(process.env.LYRICSTAGE_DATA_DIR);
  }
  if (app.isPackaged) {
    return path.join(app.getPath('userData'), 'data');
  }
  return path.join(ROOT_DIR, 'data');
}

function resolveBundledFfmpeg() {
  try {
    const raw = require('ffmpeg-static');
    if (typeof raw === 'string' && raw) {
      const unpacked = raw.replace('app.asar', 'app.asar.unpacked');
      if (fs.existsSync(unpacked)) return unpacked;
      if (fs.existsSync(raw)) return raw;
    }
  } catch {
    // optional
  }
  return '';
}

function loadWindowState() {
  const statePath = path.join(app.getPath('userData'), 'window-state.json');
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (parsed && Number(parsed.width) >= 800 && Number(parsed.height) >= 560) {
        return parsed;
      }
    }
  } catch {
    // ignore
  }
  return { width: 1400, height: 880, maximized: false };
}

function saveWindowState(win) {
  if (!win || win.isDestroyed()) return;
  const statePath = path.join(app.getPath('userData'), 'window-state.json');
  try {
    const maximized = win.isMaximized();
    const bounds = maximized ? win.getNormalBounds() : win.getBounds();
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(
      statePath,
      JSON.stringify({ ...bounds, maximized }, null, 2),
      'utf8'
    );
  } catch {
    // ignore
  }
}

async function isServerHealthy() {
  try {
    const res = await fetch(`${APP_URL}/api/health`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureEmbeddedServer() {
  // Configure persistent data dir & bundled ffmpeg BEFORE importing server/index.js
  const dataDir = resolveDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  process.env.LYRICSTAGE_DATA_DIR = dataDir;
  process.env.PORT = String(APP_PORT);

  const bundledFfmpeg = resolveBundledFfmpeg();
  if (bundledFfmpeg && !process.env.FFMPEG_PATH) {
    process.env.FFMPEG_PATH = bundledFfmpeg;
  }

  // Make bundled/shimmed tools discoverable for the embedded server (YouTube import etc.)
  try {
    const extra = [];
    const binDir = path.join(path.dirname(process.execPath), 'bin');
    if (fs.existsSync(binDir)) extra.push(binDir);
    const resDirBin = path.join(process.resourcesPath || '', 'bin');
    if (process.resourcesPath && fs.existsSync(resDirBin)) extra.push(resDirBin);
    // The installer puts yt-dlp here (survives upgrades, unlike $INSTDIR\bin).
    const userToolBin = path.join(process.env.LOCALAPPDATA || '', 'LyricStage', 'bin');
    if (process.env.LOCALAPPDATA && fs.existsSync(userToolBin)) extra.push(userToolBin);
    const wingetLinks = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links');
    if (fs.existsSync(wingetLinks)) extra.push(wingetLinks);
    const pyScripts = path.join(process.env.APPDATA || '', 'Python');
    if (fs.existsSync(pyScripts)) {
      for (const ent of fs.readdirSync(pyScripts)) {
        const sdir = path.join(pyScripts, ent, 'Scripts');
        if (fs.existsSync(sdir)) extra.push(sdir);
      }
    }
    if (extra.length) {
      const cur = process.env.PATH || '';
      const add = extra.filter((p) => !cur.toLowerCase().includes(p.toLowerCase()));
      if (add.length) process.env.PATH = add.join(path.delimiter) + path.delimiter + cur;
    }
  } catch {}

  // Bring desktop window to front as soon as Google OAuth callback finishes in system browser
  globalThis.__lyricstageOnAuthComplete = () => {
    setTimeout(() => focusMainWindow(), 250);
  };

  // Wake desktop window when Phone "Send to PC" or Browser Extension hands off a song
  globalThis.__lyricstageOnRemoteHandoff = () => {
    try {
      focusMainWindow();
    } catch {
      // ignore
    }
  };

  // Show native desktop notification & add "Install Update" to System Tray when ready
  globalThis.__lyricstageOnUpdateReady = (meta) => {
    if (!meta?.tag) return;
    const isNew = readyUpdateMeta?.tag !== meta.tag;
    readyUpdateMeta = meta;
    refreshTrayMenu();
    if (isNew && Notification && Notification.isSupported()) {
      try {
        const n = new Notification({
          title: `Install Update — LyricStage ${meta.tag}`,
          body: 'Update downloaded & verified in background. Click here to install now.',
        });
        n.on('click', () => {
          triggerInstallFromDesktop();
        });
        n.show();
      } catch {
        // ignore notification errors
      }
    }
  };

  if (await isServerHealthy()) {
    return;
  }

  const serverEntry = path.join(ROOT_DIR, 'server', 'index.js');
  const mod = await import(pathToFileURL(serverEntry).href);
  serverHandle = mod.startServer(APP_PORT, { embedded: true });

  for (let i = 0; i < 40; i++) {
    if (await isServerHealthy()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
}

function createMainWindow() {
  const state = loadWindowState();
  const iconPath = path.join(__dirname, 'assets', 'icon.png');

  mainWindow = new BrowserWindow({
    width: state.width || 1400,
    height: state.height || 880,
    x: typeof state.x === 'number' ? state.x : undefined,
    y: typeof state.y === 'number' ? state.y : undefined,
    minWidth: 960,
    minHeight: 620,
    title: 'LyricStage',
    backgroundColor: '#120814',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  if (state.maximized) {
    mainWindow.maximize();
  }

  // Open external links (Google OAuth, Suno, YouTube, GitHub) in system browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url && /^https?:\/\//i.test(url) && !url.startsWith(APP_URL)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url && /^https?:\/\//i.test(url) && !url.startsWith(APP_URL)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('close', (event) => {
    saveWindowState(mainWindow);
    // Keep playing in the background via the System Tray when the user clicks X.
    // Right-click Tray -> Quit LyricStage (or Ctrl+Q) exits completely.
    if (tray && !allowWindowCloseQuit && !isQuitting && process.platform === 'win32') {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadURL(APP_URL);
}

ipcMain.handle('desktop:open-external', (_ev, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    return shell.openExternal(url);
  }
  return false;
});

ipcMain.handle('desktop:get-info', () => ({
  isDesktop: true,
  isPackaged: app.isPackaged,
  version: app.getVersion(),
  dataDir: resolveDataDir(),
  platform: process.platform,
}));

ipcMain.handle('desktop:open-data-dir', () => {
  return shell.openPath(resolveDataDir());
});

ipcMain.handle('desktop:set-low-end-mode', (_ev, enabled) => {
  lowEndModeActive = Boolean(enabled);
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.setBackgroundThrottling(lowEndModeActive);
      mainWindow.setMinimumSize(lowEndModeActive ? 640 : 960, lowEndModeActive ? 440 : 620);
    } catch {
      // ignore
    }
  }
  refreshTrayMenu();
  return { ok: true, lowEndMode: lowEndModeActive };
});

function sendDeckCommand(command) {
  fetch(`${APP_URL}/api/remote/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command }),
  }).catch(() => {});
}

function triggerInstallFromDesktop() {
  allowWindowCloseQuit = true;
  fetch(`${APP_URL}/api/update/install`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: false }),
  }).catch(() => {
    focusMainWindow();
  });
}

function refreshTrayMenu() {
  if (!tray) return;
  const items = [];
  if (readyUpdateMeta?.tag) {
    items.push({
      label: `Install Update ${readyUpdateMeta.tag} (Ready)`,
      click: () => triggerInstallFromDesktop(),
    });
    items.push({ type: 'separator' });
  }
  items.push(
    {
      label: 'Show / Focus LyricStage',
      click: () => focusMainWindow(),
    },
    { type: 'separator' },
    {
      label: 'Play / Pause',
      click: () => sendDeckCommand('togglePlay'),
    },
    {
      label: 'Previous Track',
      click: () => sendDeckCommand('prev'),
    },
    {
      label: 'Next Track',
      click: () => sendDeckCommand('next'),
    },
    { type: 'separator' },
    {
      label: lowEndModeActive ? 'Low-End PC Mode: ON (Ultra-Light)' : 'Low-End PC Mode: OFF',
      click: () => {
        const next = !lowEndModeActive;
        lowEndModeActive = next;
        if (mainWindow && !mainWindow.isDestroyed()) {
          try {
            mainWindow.webContents.setBackgroundThrottling(next);
            mainWindow.setMinimumSize(next ? 640 : 960, next ? 440 : 620);
          } catch {}
        }
        fetch(`${APP_URL}/api/settings`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lowEndMode: next }),
        })
          .then(() => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.executeJavaScript(
                `window.dispatchEvent(new CustomEvent('lyricstage:low-end-mode', { detail: ${JSON.stringify(next)} }));`
              ).catch(() => {});
            }
          })
          .catch(() => {});
        refreshTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: 'Open Party / TV Cast Stage',
      click: () => shell.openExternal(`${APP_URL}/tv`),
    },
    {
      label: 'Open Data Folder',
      click: () => shell.openPath(resolveDataDir()),
    },
    { type: 'separator' },
    {
      label: 'Quit LyricStage',
      click: () => {
        allowWindowCloseQuit = true;
        app.quit();
      },
    }
  );
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function createSystemTray() {
  if (tray) return;
  try {
    const icoPath = path.join(__dirname, 'assets', 'icon.ico');
    const pngPath = path.join(__dirname, 'assets', 'icon.png');
    const chosen = fs.existsSync(icoPath) ? icoPath : fs.existsSync(pngPath) ? pngPath : '';
    if (!chosen) return;
    let img = nativeImage.createFromPath(chosen);
    if (process.platform === 'win32' && !img.isEmpty()) {
      img = img.resize({ width: 16, height: 16 });
    }
    tray = new Tray(img);
    tray.setToolTip('LyricStage — Karaoke & Lyric Studio');
    refreshTrayMenu();
    tray.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()) {
        mainWindow.focus();
      } else {
        focusMainWindow();
      }
    });
  } catch {
    // Tray is optional on headless environments
  }
}

app.whenReady().then(async () => {
  // Clean minimal menu (keeps Ctrl+R, F11, DevTools shortcut, Quit)
  const template = [
    {
      label: 'LyricStage',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        {
          label: 'Open Data Folder',
          click: () => shell.openPath(resolveDataDir()),
        },
        {
          label: 'Install Browser Extension (Chrome / Edge / Brave)',
          click: () => {
            fetch(`${APP_URL}/api/extension/install`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ openBrowser: true }),
            }).catch(() => {});
          },
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));

  try {
    await ensureEmbeddedServer();
    createMainWindow();
    createSystemTray();
  } catch (err) {
    dialog.showErrorBox(
      'LyricStage Startup Error',
      `Could not start the embedded LyricStage engine:\n\n${err?.message || err}`
    );
    app.quit();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    } else {
      focusMainWindow();
    }
  });
});

app.on('before-quit', async (event) => {
  allowWindowCloseQuit = true;
  if (isQuitting) return;
  if (serverHandle && typeof serverHandle.gracefulShutdown === 'function') {
    event.preventDefault();
    isQuitting = true;
    try {
      await Promise.race([
        serverHandle.gracefulShutdown(),
        new Promise((r) => setTimeout(r, 3500)),
      ]);
    } catch {
      // ignore
    }
    app.exit(0);
  }
});

app.on('will-quit', () => {
  try {
    tray?.destroy();
    tray = null;
  } catch {}
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
