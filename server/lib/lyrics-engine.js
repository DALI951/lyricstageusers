/**
 * Lyric Engine Version & Provenance Tracking + Rescan Selection
 *
 * Tracks HOW every song's lyrics and timing were created (`lyricsOrigin`),
 * WHICH engine version created or upgraded them (`lyricsEngineVersion`),
 * and WHEN (`lyricsUpdatedAt`), so users can:
 *   - See exact provenance & engine version on every song (e.g. "LRCLIB · v2.7.1" vs "YT Auto-ASR · Legacy")
 *   - Choose policy: use the new engine only for new songs (`new_only`) OR auto-upgrade outdated songs (`auto_upgrade_outdated`)
 *   - Rescan outdated songs, AI/ASR tracks, missing tracks, a single song, or ALL songs even if they already have lyrics.
 */

export const CURRENT_LYRICS_ENGINE_VERSION = '2.8.0';

export const LYRICS_ENGINE_POLICIES = ['new_only', 'auto_upgrade_outdated'];
export const RESCAN_SCOPES = ['outdated', 'all', 'ai_and_asr', 'missing', 'selected'];
export const RESCAN_MODES = ['ai_full', 'ai_notes_only', 'full_ai_upgrade', 'free_upgrade', 'realign_only'];

/**
 * Compares two semver-like version strings (e.g. '2.7.1' vs '2.7.0' vs '').
 * Empty/invalid strings are treated as legacy (0.0.0).
 * Returns -1 if a < b, 0 if equal, 1 if a > b.
 */
export function compareEngineVersions(a, b) {
  const parse = (v) => {
    const clean = String(v || '').trim().replace(/^v/i, '');
    if (!clean) return [0, 0, 0];
    const parts = clean.split('.').map((p) => {
      const n = parseInt(p, 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    });
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function buildLyricsMeta({
  origin = 'none',
  version = CURRENT_LYRICS_ENGINE_VERSION,
  updatedAt = Date.now(),
} = {}) {
  return {
    lyricsEngineVersion: String(version || CURRENT_LYRICS_ENGINE_VERSION),
    lyricsOrigin: String(origin || 'none'),
    lyricsUpdatedAt: Number(updatedAt) || Date.now(),
  };
}

export function originFromDbSource(dbSource, { alignedWithAi = false, autoAligned = false } = {}) {
  const raw = String(dbSource || '').trim().toLowerCase();
  let base = 'db:lrclib';
  if (raw === 'netease') base = 'db:netease';
  else if (raw === 'lrclib-plain') base = 'db:lrclib-plain';
  else if (raw === 'lyrics-ovh' || raw === 'lyricsovh') base = 'db:lyrics-ovh';
  else if (raw === 'id3-sylt') base = 'id3:sylt';
  else if (raw === 'id3-lrc' || raw === 'id3-synced') base = 'id3:lrc';
  else if (raw === 'id3-uslt') base = 'id3:uslt';
  else if (raw === 'lrclib' || raw === '') base = 'db:lrclib';
  else base = raw.includes(':') ? raw : `db:${raw}`;

  if (alignedWithAi && !base.includes('+ai')) base += '+ai';
  if (autoAligned && !base.includes('+auto-align')) base += '+auto-align';
  return base;
}

export function appendAutoAlignOrigin(origin) {
  const clean = String(origin || '').trim() || 'none';
  if (clean === 'none') return 'none';
  if (clean.includes('+auto-align')) return clean;
  return `${clean}+auto-align`;
}

/**
 * Infers a structured lyricsOrigin for legacy songs that predate v2.7.1 provenance tracking.
 */
export function inferLyricsOrigin(song) {
  if (!song || typeof song !== 'object') return 'none';
  const explicit = String(song.lyricsOrigin || '').trim();
  if (explicit) return explicit;

  const cueCount = Array.isArray(song.cues)
    ? song.cues.length
    : Number(song.cueCount) || 0;
  const ts = String(song.timingSource || 'none').trim().toLowerCase();

  if (cueCount === 0 && (ts === 'none' || ts === 'bpm' || !ts)) {
    return 'none';
  }
  switch (ts) {
    case 'lrclib':
      return 'db:lrclib';
    case 'netease':
      return 'db:netease';
    case 'id3-synced':
      return 'id3:lrc';
    case 'yt-karaoke':
      return 'yt:karaoke';
    case 'yt-cc':
      return 'yt:cc';
    case 'yt-asr':
      return 'yt:asr';
    case 'ai-word':
      return 'ai:word';
    case 'ai-line':
      return 'ai:line';
    case 'ai-instrumental':
      return 'ai:instrumental';
    case 'ai-hybrid':
      return 'yt:asr+ai-gap';
    case 'ai-youtube':
      return 'ai:youtube';
    case 'manual':
      return 'manual:tap-sync';
    case 'bpm':
      return song.source === 'suno' ? 'suno:prompt' : 'manual:paste';
    default:
      return cueCount > 0 ? `legacy:${ts || 'unknown'}` : 'none';
  }
}

/**
 * True when lyrics were explicitly hand-timed, manually edited, or subtitle-imported by the user.
 * Note: plain unaligned BPM pasted text (`manual:paste` with `timingSource === 'bpm'`) is NOT locked
 * so rescans can still discover real synced timings or AI-align it.
 */
export function isManualLyrics(song) {
  if (!song || typeof song !== 'object') return false;
  const origin = inferLyricsOrigin(song);
  if (
    origin.startsWith('manual:tap-sync') ||
    origin.startsWith('manual:edit') ||
    origin.startsWith('manual:subtitle-import')
  ) {
    return true;
  }
  return String(song.timingSource || '').toLowerCase() === 'manual';
}

export function isSongOutdatedEngine(song, currentVersion = CURRENT_LYRICS_ENGINE_VERSION) {
  if (!song || typeof song !== 'object') return false;
  return compareEngineVersions(song.lyricsEngineVersion || '', currentVersion) < 0;
}

export function isAiOrAsrSong(song) {
  if (!song || typeof song !== 'object') return false;
  const ts = String(song.timingSource || '').toLowerCase();
  const origin = inferLyricsOrigin(song).toLowerCase();
  if (['yt-asr', 'ai-word', 'ai-line', 'ai-youtube', 'ai-hybrid'].includes(ts)) {
    return true;
  }
  return origin.startsWith('ai:') || origin.startsWith('yt:asr') || origin.includes('+ai');
}

export function isMissingOrUnsyncedSong(song) {
  if (!song || typeof song !== 'object') return true;
  const cueCount = Array.isArray(song.cues)
    ? song.cues.length
    : Number(song.cueCount) || 0;
  const ts = String(song.timingSource || 'none').toLowerCase();
  return cueCount === 0 || !ts || ts === 'none' || ts === 'bpm';
}

/**
 * Selects target songs for batch or targeted rescan.
 * Supports:
 *   - 'outdated': songs whose lyricsEngineVersion < currentVersion
 *   - 'all': ALL songs even if they already have lyrics (respects protectManual)
 *   - 'ai_and_asr': songs using AI transcription or YouTube Auto-ASR
 *   - 'missing': songs with no lyrics or unsynced BPM-only timing
 *   - 'selected': explicit songIds list
 */
export function selectSongsForRescan(
  songs = [],
  {
    scope = 'outdated',
    protectManual = true,
    songIds = null,
    currentVersion = CURRENT_LYRICS_ENGINE_VERSION,
  } = {}
) {
  const list = Array.isArray(songs) ? songs : [];
  const normScope = RESCAN_SCOPES.includes(scope) ? scope : 'outdated';

  if (normScope === 'selected' && Array.isArray(songIds) && songIds.length > 0) {
    const idSet = new Set(songIds.map((id) => String(id)));
    return list.filter((s) => s && idSet.has(String(s.id)));
  }

  return list.filter((s) => {
    if (!s) return false;
    if (protectManual && normScope !== 'missing' && isManualLyrics(s)) {
      return false;
    }
    switch (normScope) {
      case 'all':
        return true;
      case 'ai_and_asr':
        return isAiOrAsrSong(s);
      case 'missing':
        return isMissingOrUnsyncedSong(s);
      case 'outdated':
      default:
        return isSongOutdatedEngine(s, currentVersion);
    }
  });
}

/**
 * Computes library-wide engine version & lyric provenance breakdown for Library Health / Rescan Studio.
 */
export function computeEngineBreakdown(songs = [], currentVersion = CURRENT_LYRICS_ENGINE_VERSION) {
  const list = Array.isArray(songs) ? songs : [];
  let currentCount = 0;
  let outdatedCount = 0;
  let missingCount = 0;
  let manualCount = 0;
  let aiAsrCount = 0;
  let dbCount = 0;
  const byVersion = {};
  const byOrigin = {};

  for (const s of list) {
    if (!s) continue;
    const ver = String(s.lyricsEngineVersion || '').trim();
    const verKey = ver || 'legacy';
    byVersion[verKey] = (byVersion[verKey] || 0) + 1;

    const origin = inferLyricsOrigin(s);
    const baseOrigin = origin.replace(/\+auto-align$/, '');
    byOrigin[baseOrigin] = (byOrigin[baseOrigin] || 0) + 1;

    if (isSongOutdatedEngine(s, currentVersion)) outdatedCount++;
    else currentCount++;

    if (isMissingOrUnsyncedSong(s)) missingCount++;
    if (isManualLyrics(s)) manualCount++;
    if (isAiOrAsrSong(s)) aiAsrCount++;
    if (baseOrigin.startsWith('db:') || baseOrigin.startsWith('id3:')) dbCount++;
  }

  return {
    currentVersion,
    total: list.length,
    currentCount,
    outdatedCount,
    missingCount,
    manualCount,
    aiAsrCount,
    dbCount,
    byVersion,
    byOrigin,
  };
}

export function formatLyricsOriginLabel(origin, timingSource = '') {
  const raw = String(origin || '').trim() || inferLyricsOrigin({ timingSource, cueCount: 1 });
  const autoAligned = raw.includes('+auto-align');
  const base = raw.replace(/\+auto-align$/, '');
  const map = {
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
  const label = map[base] || base.replace(/^db:/, '').replace(/^yt:/, 'YT ').toUpperCase();
  return autoAligned ? `${label} · Aligned` : label;
}

export function formatEngineVersionBadge(version) {
  const clean = String(version || '').trim();
  return clean ? `v${clean}` : 'Legacy';
}
