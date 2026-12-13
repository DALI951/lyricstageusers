const statusPill = document.getElementById('status-pill');
const trackKind = document.getElementById('track-kind');
const trackTitle = document.getElementById('track-title');
const trackUrl = document.getElementById('track-url');
const sendBtn = document.getElementById('send-btn');
const feedback = document.getElementById('feedback');
const optAutoSync = document.getElementById('opt-autosync');
const optOpen = document.getElementById('opt-open');
const optSkipCc = document.getElementById('opt-skipcc');
const serverInput = document.getElementById('server-url');
const openBtn = document.getElementById('open-btn');
const npBox = document.getElementById('now-playing');
const npTitle = document.getElementById('np-title');
const npPrev = document.getElementById('np-prev');
const npPlay = document.getElementById('np-play');
const npNext = document.getElementById('np-next');

let currentTrack = null;
let serverOnline = false;

async function refreshNowPlaying(urlOverride) {
  const res = await chrome.runtime.sendMessage({ type: 'GET_REMOTE_STATE', serverUrl: urlOverride });
  const st = res?.state;
  if (res?.ok && st && st.title) {
    npBox.hidden = false;
    npTitle.textContent = st.artist ? `${st.title} · ${st.artist}` : st.title;
    npPlay.textContent = st.isPlaying ? '⏸' : '▶';
  } else {
    npBox.hidden = true;
  }
}

function showFeedback(text, ok) {
  feedback.hidden = false;
  feedback.textContent = text;
  feedback.className = `feedback ${ok ? 'ok' : 'err'}`;
}

function detectFromTabUrl(tab) {
  const url = tab?.url || '';
  if (/^https?:\/\/(?:www\.|music\.)?youtube\.com\/(?:watch\?.*v=|shorts\/)/i.test(url)) {
    return {
      kind: 'youtube',
      url,
      titleHint: (tab.title || '').replace(/\s*-\s*YouTube(?:\s+Music)?\s*$/i, '').trim(),
    };
  }
  if (/^https?:\/\/(?:www\.|app\.)?suno\.(?:com|ai)\/(?:song|s)\//i.test(url)) {
    return {
      kind: 'suno',
      url,
      titleHint: (tab.title || '').replace(/\s*\|\s*Suno\s*$/i, '').trim(),
    };
  }
  return null;
}

async function refreshHealth(urlOverride) {
  const res = await chrome.runtime.sendMessage({ type: 'CHECK_SERVER', serverUrl: urlOverride });
  serverOnline = Boolean(res?.ok);
  if (serverOnline) {
    statusPill.textContent = `PC Online · v${res.version || '2.6'}`;
    statusPill.className = 'pill online';
    refreshNowPlaying(urlOverride);
  } else {
    statusPill.textContent = 'PC Offline';
    statusPill.className = 'pill offline';
    npBox.hidden = true;
  }
  sendBtn.disabled = !currentTrack || !serverOnline;
}

async function init() {
  const prefs = await chrome.storage.local.get({
    serverUrl: 'http://127.0.0.1:4785',
    autoSync: true,
    autoOpenTab: true,
    skipYtCaptions: false,
  });
  serverInput.value = prefs.serverUrl;
  optAutoSync.checked = Boolean(prefs.autoSync);
  optOpen.checked = Boolean(prefs.autoOpenTab);
  optSkipCc.checked = Boolean(prefs.skipYtCaptions);

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) {
    try {
      const resp = await chrome.tabs.sendMessage(tab.id, { type: 'GET_PAGE_TRACK' });
      if (resp?.track) currentTrack = resp.track;
    } catch {
      currentTrack = detectFromTabUrl(tab);
    }
  }
  if (!currentTrack && tab) currentTrack = detectFromTabUrl(tab);

  if (currentTrack) {
    trackKind.textContent = currentTrack.kind === 'suno' ? 'Suno AI Track Detected' : 'YouTube Video Detected';
    trackTitle.textContent = currentTrack.titleHint || currentTrack.url;
    trackUrl.textContent = currentTrack.url;
    sendBtn.textContent =
      currentTrack.kind === 'suno'
        ? 'Download MP3, AI-Sync & Send'
        : 'Send Clean Video + Real Subtitles';
  } else {
    trackKind.textContent = 'No Supported Page';
    trackTitle.textContent = 'Open a YouTube video or Suno song page to send it directly.';
    trackUrl.textContent = tab?.url || '';
  }

  await refreshHealth(prefs.serverUrl);
}

optAutoSync.addEventListener('change', () => chrome.storage.local.set({ autoSync: optAutoSync.checked }));
optOpen.addEventListener('change', () => chrome.storage.local.set({ autoOpenTab: optOpen.checked }));
optSkipCc.addEventListener('change', () => chrome.storage.local.set({ skipYtCaptions: optSkipCc.checked }));

let urlTimer;
serverInput.addEventListener('input', () => {
  clearTimeout(urlTimer);
  urlTimer = setTimeout(async () => {
    const clean = serverInput.value.trim().replace(/\/+$/, '') || 'http://127.0.0.1:4785';
    await chrome.storage.local.set({ serverUrl: clean });
    await refreshHealth(clean);
  }, 450);
});

openBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_LYRICSTAGE' });
});

async function sendRemote(command) {
  await chrome.runtime.sendMessage({ type: 'SEND_REMOTE_CMD', command, serverUrl: serverInput.value.trim() });
  setTimeout(() => refreshNowPlaying(serverInput.value.trim()), 260);
}
npPrev?.addEventListener('click', () => sendRemote('prev'));
npPlay?.addEventListener('click', () => sendRemote('togglePlay'));
npNext?.addEventListener('click', () => sendRemote('next'));

sendBtn.addEventListener('click', async () => {
  if (!currentTrack) return;
  sendBtn.disabled = true;
  const orig = sendBtn.textContent;
  sendBtn.textContent =
    currentTrack.kind === 'suno' ? 'Downloading MP3 & Syncing…' : 'Extracting Subtitles…';
  feedback.hidden = true;

  const res = await chrome.runtime.sendMessage({
    type: 'SEND_TO_LYRICSTAGE',
    payload: {
      ...currentTrack,
      autoSync: optAutoSync.checked,
      openTab: optOpen.checked,
      skipCaptions: optSkipCc.checked,
    },
  });

  if (res?.ok) {
    showFeedback(res.message || 'Sent to LyricStage!', true);
    sendBtn.textContent = '✓ Sent!';
  } else {
    showFeedback(res?.error || 'Failed to send track.', false);
    sendBtn.textContent = orig;
    sendBtn.disabled = !serverOnline;
  }
});

init();
