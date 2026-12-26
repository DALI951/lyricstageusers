async function requestJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text || `HTTP ${res.status}` };
  }
  if (!res.ok) {
    const err = new Error(data.error || data.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data.code;
    throw err;
  }
  return data;
}

export const api = {
  health: () => requestJson('/api/health'),
  checkUpdate: (force = false) =>
    requestJson(`/api/update/check${force ? '?force=1' : ''}`),
  installUpdate: (force = false) =>
    requestJson('/api/update/install', {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),
  networkInfo: () => requestJson('/api/network-info'),

  getSettings: () => requestJson('/api/settings'),
  saveSettings: (patch) =>
    requestJson('/api/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  testApiKey: (apiKey, model) =>
    requestJson('/api/settings/test-key', {
      method: 'POST',
      body: JSON.stringify({ apiKey, model }),
    }),
  getExtensionStatus: () => requestJson('/api/extension/status'),
  installBrowserExtension: (openBrowser = true) =>
    requestJson('/api/extension/install', {
      method: 'POST',
      body: JSON.stringify({ openBrowser }),
    }),

  getMoods: () => requestJson('/api/moods'),

  listSongs: () => requestJson('/api/songs'),
  getSong: (id) => requestJson(`/api/songs/${encodeURIComponent(id)}`),
  updateSong: (id, patch) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteSong: (id) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  recordPlay: (id) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}/played`, { method: 'POST' }),

  searchLibrary: (q) => requestJson(`/api/search?q=${encodeURIComponent(q || '')}`),

  // Playlists
  listPlaylists: () => requestJson('/api/playlists'),
  createPlaylist: (name, color) =>
    requestJson('/api/playlists', {
      method: 'POST',
      body: JSON.stringify({ name, color }),
    }),
  updatePlaylist: (id, patch) =>
    requestJson(`/api/playlists/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  toggleSongInPlaylist: (playlistId, songId) =>
    requestJson(
      `/api/playlists/${encodeURIComponent(playlistId)}/songs/${encodeURIComponent(songId)}`,
      { method: 'POST' }
    ),
  deletePlaylist: (id) =>
    requestJson(`/api/playlists/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Backup / Restore, Library Health & Lyric Engine Rescan Studio
  backupUrl: () => '/api/library/backup',
  getLibraryHealth: () => requestJson('/api/library/health'),
  batchFetchMissingLyrics: (limit = 15) =>
    requestJson('/api/library/batch-fetch-lyrics', {
      method: 'POST',
      body: JSON.stringify({ limit }),
    }),
  getLibraryLyricsRescanStatus: () => requestJson('/api/library/rescan-lyrics/status'),
  startLibraryLyricsRescan: (opts = {}) =>
    requestJson('/api/library/rescan-lyrics', {
      method: 'POST',
      body: JSON.stringify(opts),
    }),
  cancelLibraryLyricsRescan: () =>
    requestJson('/api/library/rescan-lyrics/cancel', {
      method: 'POST',
    }),
  rescanSongLyrics: (id, opts = {}) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}/rescan-lyrics`, {
      method: 'POST',
      body: JSON.stringify(opts),
    }),
  restoreBackup: (payload) =>
    requestJson('/api/library/restore', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Subtitle file import (.lrc / .srt / .vtt)
  importSongSubtitles: (id, { file, content, filename }) => {
    if (file) {
      const fd = new FormData();
      fd.append('subtitle', file);
      return requestJson(`/api/songs/${encodeURIComponent(id)}/import-subtitles`, {
        method: 'POST',
        body: fd,
      });
    }
    return requestJson(`/api/songs/${encodeURIComponent(id)}/import-subtitles`, {
      method: 'POST',
      body: JSON.stringify({ content, filename }),
    });
  },

  uploadSongMedia: (id, { audioFile, coverFile }) => {
    const fd = new FormData();
    if (audioFile) fd.append('audio', audioFile);
    if (coverFile) fd.append('cover', coverFile);
    return requestJson(`/api/songs/${encodeURIComponent(id)}/media`, {
      method: 'POST',
      body: fd,
    });
  },

  previewSuno: (url) =>
    requestJson('/api/songs/import/suno/preview', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  importSuno: (payload) =>
    requestJson('/api/songs/import/suno', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  previewYouTube: (url, captionLang = 'auto') =>
    requestJson('/api/songs/import/youtube/preview', {
      method: 'POST',
      body: JSON.stringify({ url, captionLang }),
    }),
  importYouTube: (payload) =>
    requestJson('/api/songs/import/youtube', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  downloadSongAudio: (id, force = false) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}/download-audio`, {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),
  audioDownloadUrl: (id) =>
    `/api/songs/${encodeURIComponent(id)}/audio/download`,
  saveSongToMusicFolder: (id) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}/audio/save-music`, {
      method: 'POST',
    }),
  getMusicFolderStatus: () => requestJson('/api/music-folder/status'),
  scanMusicFolder: () =>
    requestJson('/api/music-folder/scan', { method: 'POST' }),
  exportAllToMusicFolder: () =>
    requestJson('/api/music-folder/export-all', { method: 'POST' }),
  openMusicFolder: () =>
    requestJson('/api/music-folder/open', { method: 'POST' }),
  hydrateMedia: () =>
    requestJson('/api/songs/hydrate-media', { method: 'POST' }),

  importPaste: ({ rawLyrics, title, artist, styleTags, bpm, durationSec, audioFile, coverFile }) => {
    const fd = new FormData();
    fd.append('rawLyrics', rawLyrics || '');
    if (title) fd.append('title', title);
    if (artist) fd.append('artist', artist);
    if (styleTags) fd.append('styleTags', styleTags);
    if (bpm) fd.append('bpm', String(bpm));
    if (durationSec) fd.append('durationSec', String(durationSec));
    if (audioFile) fd.append('audio', audioFile);
    if (coverFile) fd.append('cover', coverFile);
    return requestJson('/api/songs/import/paste', {
      method: 'POST',
      body: fd,
    });
  },

  syncSong: (id, opts = {}) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}/sync`, {
      method: 'POST',
      body: JSON.stringify(opts),
    }),

  generateNotes: (id, opts = {}) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}/generate-notes`, {
      method: 'POST',
      body: JSON.stringify(opts),
    }),

  fetchSongLyrics: (id, opts = {}) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}/fetch-lyrics`, {
      method: 'POST',
      body: JSON.stringify(opts),
    }),

  autoAlignSong: (id, opts = {}) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}/auto-align`, {
      method: 'POST',
      body: JSON.stringify(opts),
    }),

  transformSong: (id, { mode, targetLang, force = false }) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}/transform`, {
      method: 'POST',
      body: JSON.stringify({ mode, targetLang, force }),
    }),

  designAiMood: (id) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}/mood/ai`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  getSongInsights: (id, force = false) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}/insights`, {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),

  // Live LAN Remote SSE helpers
  getRemoteState: () => requestJson('/api/remote/state'),
  pushRemoteState: (payload) =>
    requestJson('/api/remote/state', { method: 'POST', body: JSON.stringify(payload) }),
  sendRemoteCommand: (command, payload = {}) =>
    requestJson('/api/remote/command', {
      method: 'POST',
      body: JSON.stringify({ command, ...payload }),
    }),

  // Optional Local AI Stem Separation (Demucs)
  getStemsStatus: () => requestJson('/api/stems/status'),
  getSongStems: (id) => requestJson(`/api/songs/${encodeURIComponent(id)}/stems`),
  separateSongStems: (id, { force = false, model = '' } = {}) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}/stems/separate`, {
      method: 'POST',
      body: JSON.stringify({ force, ...(model ? { model } : {}) }),
    }),
  deleteSongStems: (id) =>
    requestJson(`/api/songs/${encodeURIComponent(id)}/stems`, { method: 'DELETE' }),

  // Karaoke Lyric Video Export (9:16 / 16:9 / 1:1 MP4)
  getVideoExportStatus: () => requestJson('/api/export-video/status'),
  exportSongVideoBlob: async (id, payload = {}) => {
    const res = await fetch(`/api/songs/${encodeURIComponent(id)}/export-video`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      let msg = `Video export failed (${res.status})`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    const cd = res.headers.get('content-disposition') || '';
    const m = /filename="([^"]+)"/i.exec(cd);
    const filename = m ? m[1] : 'lyricstage-karaoke.mp4';
    const blob = await res.blob();
    return { blob, filename };
  },

  // Bidirectional Phone LAN & Private GitHub Cloud Sync
  getSyncStatus: () => requestJson('/api/sync/status'),
  startPhonePairing: (preferredUrl = '') =>
    requestJson('/api/sync/pair/start', {
      method: 'POST',
      body: JSON.stringify(preferredUrl ? { preferredUrl } : {}),
    }),
  createSetupCode: (pin = '') =>
    requestJson('/api/sync/setup-code', {
      method: 'POST',
      body: JSON.stringify(pin ? { pin } : {}),
    }),
  revokePairedDevice: (deviceId) =>
    requestJson(`/api/sync/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' }),
  setupCloudSync: (payload) =>
    requestJson('/api/sync/cloud/setup', { method: 'POST', body: JSON.stringify(payload) }),
  syncCloudNow: () => requestJson('/api/sync/cloud/now', { method: 'POST' }),
  setupDriveBackup: (payload) =>
    requestJson('/api/sync/drive/setup', { method: 'POST', body: JSON.stringify(payload) }),
  syncDriveBackupNow: () => requestJson('/api/sync/drive/now', { method: 'POST' }),
  syncAllNow: () => requestJson('/api/sync/all', { method: 'POST' }),
  pushEncryptedKeyVault: (passphrase) =>
    requestJson('/api/sync/cloud/encrypt-key', { method: 'POST', body: JSON.stringify({ passphrase }) }),
  pullEncryptedKeyVault: (passphrase) =>
    requestJson('/api/sync/cloud/decrypt-key', { method: 'POST', body: JSON.stringify({ passphrase }) }),

  // Zero-Knowledge Multi-User Account Directory
  getAuthStatus: () => requestJson('/api/auth/status'),
  registerAccount: (payload) =>
    requestJson('/api/auth/register', { method: 'POST', body: JSON.stringify(payload) }),
  loginWithAccount: (payload) =>
    requestJson('/api/auth/login', { method: 'POST', body: JSON.stringify(payload) }),
  syncAccountVault: (direction = 'both') =>
    requestJson('/api/auth/sync-vault', { method: 'POST', body: JSON.stringify({ direction }) }),
  changeAccountPassword: (payload) =>
    requestJson('/api/auth/change-password', { method: 'POST', body: JSON.stringify(payload) }),
  logoutAccount: () => requestJson('/api/auth/logout', { method: 'POST' }),
  deleteAccount: (password) =>
    requestJson('/api/auth/delete-account', { method: 'POST', body: JSON.stringify({ password }) }),

  exportUrl: (id, { format = 'lrc', track = 'original', secondary = 'none' } = {}) =>
    `/api/songs/${encodeURIComponent(id)}/export?format=${encodeURIComponent(format)}&track=${encodeURIComponent(track)}&secondary=${encodeURIComponent(secondary)}`,
};
