(() => {
  const PILL_ID = 'ls-ext-pill';
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  let lastUrl = '';
  let dismissedForUrl = '';
  let pillState = 'idle'; // 'idle' | 'busy' | 'ok' | 'err'

  function detectTrack() {
    const href = window.location.href;
    const host = window.location.hostname.toLowerCase();

    if (host.includes('youtube.com')) {
      try {
        const u = new URL(href);
        const isWatch = u.pathname === '/watch' && u.searchParams.get('v');
        const isShort = /^\/shorts\/[a-zA-Z0-9_-]{11}/.test(u.pathname);
        if (!isWatch && !isShort) return null;
        const vid = isWatch ? u.searchParams.get('v') : u.pathname.split('/')[2];
        const titleEl =
          document.querySelector('h1.ytd-watch-metadata yt-formatted-string') ||
          document.querySelector('ytmusic-player-bar .title') ||
          document.querySelector('meta[property="og:title"]');
        const title =
          (titleEl?.textContent || titleEl?.getAttribute?.('content') || document.title || '')
            .replace(/\s*-\s*YouTube(?:\s+Music)?\s*$/i, '')
            .trim();
        return {
          kind: 'youtube',
          url: `https://www.youtube.com/watch?v=${vid}`,
          titleHint: title,
          artistHint: '',
          audioUrlHint: '',
          rawLyricsHint: '',
        };
      } catch {
        return null;
      }
    }

    if (host.includes('suno.com') || host.includes('suno.ai')) {
      try {
        const u = new URL(href);
        const isSongPath = /^\/(?:song|s)\/[^/]+/i.test(u.pathname);
        const uuidMatch = u.pathname.match(UUID_RE);
        if (!isSongPath && !uuidMatch) return null;

        // Inspect live <audio> tags on user's own authenticated tab to grab direct progressive URL if present
        let audioUrlHint = '';
        const audios = Array.from(document.querySelectorAll('audio'));
        for (const a of audios) {
          const src = a.currentSrc || a.src || '';
          if (
            src.startsWith('https://') &&
            (src.includes('suno.ai') || src.includes('suno.com') || src.includes('cloudfront.net') || src.includes('suno-cdn.com')) &&
            !src.includes('.m3u8') &&
            !src.includes('/api/forbidden')
          ) {
            if (!uuidMatch || src.toLowerCase().includes(uuidMatch[0].toLowerCase())) {
              audioUrlHint = src;
              break;
            }
            if (!audioUrlHint) audioUrlHint = src;
          }
        }

        const titleEl =
          document.querySelector('h1') ||
          document.querySelector('meta[property="og:title"]');
        const title =
          (titleEl?.textContent || titleEl?.getAttribute?.('content') || document.title || '')
            .replace(/\s*\|\s*Suno\s*$/i, '')
            .trim();

        return {
          kind: 'suno',
          url: href,
          titleHint: title,
          artistHint: '',
          audioUrlHint,
          rawLyricsHint: '',
        };
      } catch {
        return null;
      }
    }

    return null;
  }

  function removePill() {
    const existing = document.getElementById(PILL_ID);
    if (existing) existing.remove();
  }

  function renderPill(track) {
    if (!track || dismissedForUrl === window.location.href) {
      removePill();
      return;
    }

    let pill = document.getElementById(PILL_ID);
    if (!pill) {
      pill = document.createElement('div');
      pill.id = PILL_ID;
      pill.setAttribute('role', 'button');
      pill.setAttribute('tabindex', '0');

      const dot = document.createElement('span');
      dot.className = 'ls-dot';

      const label = document.createElement('span');
      label.className = 'ls-label';

      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'ls-close';
      close.textContent = '×';
      close.title = 'Hide button on this page';
      close.addEventListener('click', (e) => {
        e.stopPropagation();
        dismissedForUrl = window.location.href;
        removePill();
      });

      pill.append(dot, label, close);
      pill.addEventListener('click', () => handleSendClick());
      pill.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleSendClick();
        }
      });
      document.body.appendChild(pill);
    }

    pill.classList.toggle('ls-on-suno', track.kind === 'suno');
    pill.classList.toggle('ls-busy', pillState === 'busy');
    pill.classList.toggle('ls-ok', pillState === 'ok');
    pill.classList.toggle('ls-err', pillState === 'err');

    const labelEl = pill.querySelector('.ls-label');
    if (pillState === 'idle') {
      labelEl.textContent =
        track.kind === 'suno' ? 'Send & Sync to LyricStage' : 'Send to LyricStage';
    }
  }

  async function handleSendClick() {
    const pill = document.getElementById(PILL_ID);
    const labelEl = pill?.querySelector('.ls-label');
    if (pillState === 'busy') return;

    if (pillState === 'ok') {
      chrome.runtime.sendMessage({ type: 'OPEN_LYRICSTAGE' });
      return;
    }

    const track = detectTrack();
    if (!track) return;

    pillState = 'busy';
    renderPill(track);
    if (labelEl) {
      labelEl.textContent =
        track.kind === 'suno' ? 'Downloading MP3 & Syncing…' : 'Importing Video & Captions…';
    }

    try {
      const res = await chrome.runtime.sendMessage({
        type: 'SEND_TO_LYRICSTAGE',
        payload: track,
      });
      if (res?.ok) {
        pillState = 'ok';
        renderPill(track);
        if (labelEl) labelEl.textContent = '✓ Sent · Open LyricStage';
        setTimeout(() => {
          if (pillState === 'ok') {
            pillState = 'idle';
            renderPill(detectTrack());
          }
        }, 9000);
      } else {
        pillState = 'err';
        renderPill(track);
        if (labelEl) labelEl.textContent = res?.error?.slice(0, 48) || 'LyricStage offline';
        setTimeout(() => {
          pillState = 'idle';
          renderPill(detectTrack());
        }, 5500);
      }
    } catch {
      pillState = 'err';
      renderPill(track);
      if (labelEl) labelEl.textContent = 'Reload page to reconnect';
    }
  }

  function refresh() {
    const href = window.location.href;
    if (href !== lastUrl) {
      lastUrl = href;
      pillState = 'idle';
    }
    const track = detectTrack();
    renderPill(track);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'GET_PAGE_TRACK') {
      sendResponse({ track: detectTrack() });
    }
  });

  window.addEventListener('yt-navigate-finish', refresh);
  window.addEventListener('popstate', refresh);
  setInterval(refresh, 1200);
  refresh();
})();
