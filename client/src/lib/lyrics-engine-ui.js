export const CURRENT_LYRICS_ENGINE_VERSION = '2.8.0';

export function compareEngineVersions(a, b) {
  const parse = (v) => {
    const clean = String(v || '').trim().replace(/^v/i, '');
    if (!clean) return [0, 0, 0];
    return clean.split('.').slice(0, 3).map((x) => {
      const n = parseInt(x, 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    });
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  return 0;
}

export function isSongOutdatedEngine(song, currentVersion = CURRENT_LYRICS_ENGINE_VERSION) {
  if (!song) return false;
  return compareEngineVersions(song.lyricsEngineVersion || '', currentVersion) < 0;
}

export function inferClientLyricsOrigin(song) {
  if (!song) return 'none';
  if (song.lyricsOrigin && String(song.lyricsOrigin).trim()) {
    return String(song.lyricsOrigin).trim();
  }
  const cueCount = Array.isArray(song.cues) ? song.cues.length : Number(song.cueCount) || 0;
  const ts = String(song.timingSource || 'none').toLowerCase();
  if (cueCount === 0 && (ts === 'none' || ts === 'bpm' || !ts)) return 'none';
  const map = {
    lrclib: 'db:lrclib',
    netease: 'db:netease',
    'id3-synced': 'id3:lrc',
    'yt-karaoke': 'yt:karaoke',
    'yt-cc': 'yt:cc',
    'yt-asr': 'yt:asr',
    'ai-word': 'ai:word',
    'ai-line': 'ai:line',
    'ai-instrumental': 'ai:instrumental',
    'ai-hybrid': 'yt:asr+ai-gap',
    'ai-youtube': 'ai:youtube',
    manual: 'manual:tap-sync',
    bpm: song.source === 'suno' ? 'suno:prompt' : 'manual:paste',
  };
  return map[ts] || (cueCount > 0 ? `legacy:${ts}` : 'none');
}

export function isManualClientSong(song) {
  if (!song) return false;
  const origin = inferClientLyricsOrigin(song);
  if (
    origin.startsWith('manual:tap-sync') ||
    origin.startsWith('manual:edit') ||
    origin.startsWith('manual:subtitle-import')
  ) {
    return true;
  }
  return String(song.timingSource || '').toLowerCase() === 'manual';
}

export function formatOriginLabel(origin, timingSource = '') {
  const raw = String(origin || '').trim() || inferClientLyricsOrigin({ timingSource, cueCount: 1 });
  const aligned = raw.includes('+auto-align');
  const base = raw.replace(/\+auto-align$/, '');
  const labels = {
    'db:lrclib': 'LRCLIB',
    'db:netease': 'NetEase',
    'db:lrclib-plain': 'LRCLIB Plain',
    'db:lrclib-plain+ai': 'LRCLIB + AI',
    'db:lyrics-ovh': 'Lyrics.ovh',
    'db:lyrics-ovh+ai': 'Lyrics.ovh + AI',
    'id3:sylt': 'Embedded ID3',
    'id3:lrc': 'Embedded LRC',
    'id3:uslt': 'Embedded Text',
    'yt:karaoke': 'YT Karaoke',
    'yt:cc': 'YT Captions',
    'yt:asr': 'YT Auto-ASR',
    'yt:asr+ai-gap': 'YT ASR + AI Gaps',
    'ai:word': 'Gemini AI Word',
    'ai:line': 'Gemini AI Audio',
    'ai:audio': 'Gemini AI Audio',
    'ai:instrumental': 'AI Instrumental Notes',
    'ai:youtube': 'Gemini AI YT',
    'manual:tap-sync': 'Tap-Synced',
    'manual:edit': 'Manual Edit',
    'manual:subtitle-import': 'Subtitle File',
    'manual:paste': 'Pasted Text',
    'suno:prompt': 'Suno Prompt',
    none: 'No Lyrics',
  };
  const label = labels[base] || base.replace(/^db:/, '').replace(/^yt:/, 'YT ').toUpperCase();
  return aligned ? `${label} · Aligned` : label;
}

export function formatVersionBadge(version) {
  const clean = String(version || '').trim();
  return clean ? `v${clean}` : 'Legacy';
}
