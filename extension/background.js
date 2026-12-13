const DEFAULT_SERVER = 'http://127.0.0.1:4785';
const MAX_CAPTURE_BYTES = 44 * 1024 * 1024;

async function getPrefs() {
  const data = await chrome.storage.local.get({
    serverUrl: DEFAULT_SERVER,
    autoSync: true,
    autoOpenTab: true,
    skipYtCaptions: false,
  });
  data.serverUrl = String(data.serverUrl || DEFAULT_SERVER).trim().replace(/\/+$/, '');
  return data;
}

function isValidAudioMagic(bytes) {
  if (!bytes || bytes.length < 12) return false;
  // MP4 / M4A (....ftyp)
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
  // MP3 ID3
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true;
  // MPEG frame sync
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0) return true;
  // OggS
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return true;
  // RIFF WAVE
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return true;
  // fLaC
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return true;
  return false;
}

function setBadge(text, color, clearAfterMs = 0) {
  chrome.action.setBadgeText({ text }).catch(() => {});
  if (color) chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  if (clearAfterMs > 0) {
    setTimeout(() => {
      chrome.action.setBadgeText({ text: '' }).catch(() => {});
    }, clearAfterMs);
  }
}

async function focusOrOpenLyricStage(serverUrl) {
  try {
    const tabs = await chrome.tabs.query({});
    const prefix = serverUrl.toLowerCase();
    const existing = tabs.find(
      (t) =>
        t.url &&
        (t.url.toLowerCase().startsWith(prefix) ||
          t.url.toLowerCase().startsWith('http://localhost:4785') ||
          t.url.toLowerCase().startsWith('http://127.0.0.1:4785'))
    );
    if (existing?.id) {
      await chrome.tabs.update(existing.id, { active: true });
      if (existing.windowId) await chrome.windows.update(existing.windowId, { focused: true });
      return;
    }
    await chrome.tabs.create({ url: serverUrl });
  } catch {
    // ignore tab errors
  }
}

async function tryFetchSunoAudioBlob(audioUrlHint) {
  if (!audioUrlHint || !audioUrlHint.startsWith('https://')) return null;
  if (audioUrlHint.includes('/api/forbidden') || audioUrlHint.includes('.m3u8')) return null;
  try {
    const res = await fetch(audioUrlHint, { credentials: 'include' });
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_CAPTURE_BYTES) return null;
    const buf = await res.arrayBuffer();
    if (buf.byteLength < 2048 || buf.byteLength > MAX_CAPTURE_BYTES) return null;
    const head = new Uint8Array(buf, 0, Math.min(16, buf.byteLength));
    if (!isValidAudioMagic(head)) return null;
    const ct = (res.headers.get('content-type') || 'audio/mpeg').toLowerCase();
    const ext = ct.includes('mp4') || audioUrlHint.includes('.m4a') ? 'm4a' : ct.includes('wav') ? 'wav' : 'mp3';
    return { blob: new Blob([buf], { type: ct }), fileName: `suno.${ext}` };
  } catch {
    return null;
  }
}

async function checkServer(overrideUrl) {
  const prefs = await getPrefs();
  const base = (overrideUrl || prefs.serverUrl).replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(3500) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, serverUrl: base };
    const data = await res.json();
    return { ok: Boolean(data?.ok), ...data, serverUrl: base };
  } catch {
    return {
      ok: false,
      serverUrl: base,
      error: 'LyricStage is not running on PC. Open LyricStage first.',
    };
  }
}

async function sendTrackToLyricStage(payload) {
  const prefs = await getPrefs();
  const base = prefs.serverUrl;
  const url = String(payload?.url || '').trim();
  if (!url) return { ok: false, error: 'No YouTube or Suno URL detected on this tab.' };

  setBadge('...', '#ff6eb4');

  try {
    const health = await checkServer(base);
    if (!health.ok) {
      setBadge('OFF', '#ef4444', 4500);
      return { ok: false, error: health.error };
    }

    const isSuno = /^https?:\/\/(?:www\.|app\.)?suno\.(?:com|ai)\//i.test(url);
    const autoSync = payload.autoSync ?? prefs.autoSync;
    const skipCaptions = payload.skipCaptions ?? prefs.skipYtCaptions;

    let res;
    const captured = isSuno && payload.audioUrlHint ? await tryFetchSunoAudioBlob(payload.audioUrlHint) : null;

    if (captured) {
      const fd = new FormData();
      fd.append('url', url);
      fd.append('autoSync', String(Boolean(autoSync)));
      if (payload.titleHint) fd.append('titleHint', payload.titleHint);
      if (payload.artistHint) fd.append('artistHint', payload.artistHint);
      if (payload.rawLyricsHint) fd.append('rawLyricsHint', payload.rawLyricsHint);
      if (payload.audioUrlHint) fd.append('audioUrlHint', payload.audioUrlHint);
      fd.append('audio', captured.blob, captured.fileName);
      res = await fetch(`${base}/api/extension/send`, {
        method: 'POST',
        body: fd,
        signal: AbortSignal.timeout(65000),
      });
    } else {
      res = await fetch(`${base}/api/extension/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url,
          autoSync: Boolean(autoSync),
          skipCaptions: Boolean(skipCaptions),
          titleHint: payload.titleHint || '',
          artistHint: payload.artistHint || '',
          audioUrlHint: payload.audioUrlHint || '',
          rawLyricsHint: payload.rawLyricsHint || '',
        }),
        signal: AbortSignal.timeout(65000),
      });
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      setBadge('ERR', '#ef4444', 5000);
      return { ok: false, error: data.error || `Server returned HTTP ${res.status}` };
    }

    setBadge('OK', '#10b981', 4500);
    const title = data.song?.title || payload.titleHint || 'Track';
    const summary =
      data.kind === 'suno'
        ? data.autoSyncing
          ? `Downloaded MP3 & syncing “${title}” with Gemini AI…`
          : data.audioDownloaded
            ? `“${title}” downloaded and ready in LyricStage!`
            : `Imported “${title}” (attach MP3 if audio was protected).`
        : data.fromYouTubeCaptions
          ? `“${title}” imported with ${data.cueCount} real YouTube subtitle lines!`
          : data.autoSyncing
            ? `“${title}” imported — scanning vocals with AI…`
            : `“${title}” imported into LyricStage!`;

    chrome.notifications
      .create({
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: 'Sent to LyricStage',
        message: summary,
      })
      .catch(() => {});

    if (payload.openTab ?? prefs.autoOpenTab) {
      await focusOrOpenLyricStage(base);
    }

    return { ok: true, message: summary, serverUrl: base, ...data };
  } catch (err) {
    setBadge('ERR', '#ef4444', 5000);
    return { ok: false, error: err?.message || 'Could not reach LyricStage server.' };
  }
}

async function getRemoteState(overrideUrl) {
  const prefs = await getPrefs();
  const base = (overrideUrl || prefs.serverUrl).replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/api/remote/state`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { ok: false };
    const data = await res.json();
    return { ok: true, ...data };
  } catch {
    return { ok: false };
  }
}

async function sendRemoteCommand(command, overrideUrl) {
  const prefs = await getPrefs();
  const base = (overrideUrl || prefs.serverUrl).replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/api/remote/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command }),
      signal: AbortSignal.timeout(2500),
    });
    return { ok: res.ok };
  } catch {
    return { ok: false };
  }
}

chrome.commands?.onCommand?.addListener(async (command) => {
  if (command !== 'send-current-tab') return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url) return;
    let track = null;
    try {
      const resp = await chrome.tabs.sendMessage(tab.id, { type: 'GET_PAGE_TRACK' });
      track = resp?.track || null;
    } catch {
      // Fallback from tab URL
      if (/^https?:\/\/(?:www\.|music\.)?youtube\.com\/(?:watch\?.*v=|shorts\/)/i.test(tab.url)) {
        track = { kind: 'youtube', url: tab.url, titleHint: tab.title || '' };
      } else if (/^https?:\/\/(?:www\.|app\.)?suno\.(?:com|ai)\/(?:song|s)\//i.test(tab.url)) {
        track = { kind: 'suno', url: tab.url, titleHint: tab.title || '' };
      }
    }
    if (track) await sendTrackToLyricStage(track);
  } catch {
    // ignore
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'CHECK_SERVER') {
    checkServer(msg.serverUrl).then(sendResponse);
    return true;
  }
  if (msg?.type === 'GET_REMOTE_STATE') {
    getRemoteState(msg.serverUrl).then(sendResponse);
    return true;
  }
  if (msg?.type === 'SEND_REMOTE_CMD') {
    sendRemoteCommand(msg.command, msg.serverUrl).then(sendResponse);
    return true;
  }
  if (msg?.type === 'SEND_TO_LYRICSTAGE') {
    sendTrackToLyricStage(msg.payload || {}).then(sendResponse);
    return true;
  }
  if (msg?.type === 'OPEN_LYRICSTAGE') {
    getPrefs()
      .then((p) => focusOrOpenLyricStage(p.serverUrl))
      .then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});
