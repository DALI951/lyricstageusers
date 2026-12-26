/**
 * Auto-DJ Mood/BPM Radio & Smart Silence-Trimmed Outro Detection.
 * Pure functions shared across PC playback & unit tests.
 */

function normalizeTagSet(song) {
  const raw = [
    ...(Array.isArray(song?.displayTags) ? song.displayTags : []),
    ...String(song?.styleTags || '')
      .split(/[,;/|]+/)
      .map((t) => t.trim()),
  ];
  return new Set(
    raw
      .map((t) => String(t || '').toLowerCase().trim())
      .filter((t) => t.length >= 2)
  );
}

/**
 * Picks the next wave of curated tracks matching the current song's mood, energy,
 * BPM, language, and style tags while avoiding recently played songs.
 */
export function pickAutoDjTracks({
  currentSong,
  library = [],
  recentIds = [],
  excludeIds = [],
  count = 5,
} = {}) {
  const pool = Array.isArray(library) ? library : [];
  if (pool.length === 0 || count <= 0) return [];

  const curId = currentSong?.id || '';
  const exclude = new Set([curId, ...(excludeIds || [])].filter(Boolean));
  const recent = new Set((recentIds || []).filter(Boolean));

  const curMoodId = String(currentSong?.mood?.id || '').toLowerCase();
  const curEnergy =
    typeof currentSong?.mood?.energy === 'number' ? currentSong.mood.energy : null;
  const curBpm = Number(currentSong?.bpm) > 30 ? Number(currentSong.bpm) : 0;
  const curLang = String(currentSong?.sourceLanguage || '').toLowerCase().split(/[-_]/)[0];
  const curArtist = String(currentSong?.artist || '').toLowerCase().trim();
  const curTags = normalizeTagSet(currentSong);

  const candidates = pool.filter((s) => s && s.id && !exclude.has(s.id));
  if (candidates.length === 0) return [];

  const scored = candidates.map((song, idx) => {
    let score = 0;

    // 1) Mood & Energy affinity
    const sMoodId = String(song.mood?.id || '').toLowerCase();
    if (curMoodId && sMoodId && curMoodId === sMoodId) {
      score += 38;
    }
    const sEnergy = typeof song.mood?.energy === 'number' ? song.mood.energy : null;
    if (curEnergy !== null && sEnergy !== null) {
      const diff = Math.abs(curEnergy - sEnergy);
      if (diff <= 0.15) score += 20;
      else if (diff <= 0.30) score += 10;
      else score -= 8;
    }

    // 2) BPM proximity (including double-time / half-time harmonic mixes)
    const sBpm = Number(song.bpm) > 30 ? Number(song.bpm) : 0;
    if (curBpm > 0 && sBpm > 0) {
      const directDiff = Math.abs(curBpm - sBpm);
      const halfDiff = Math.abs(curBpm - sBpm * 2);
      const dblDiff = Math.abs(curBpm * 2 - sBpm);
      const bestDiff = Math.min(directDiff, halfDiff, dblDiff);
      if (bestDiff <= 10) score += 24;
      else if (bestDiff <= 20) score += 14;
      else if (bestDiff <= 32) score += 5;
      else score -= 6;
    }

    // 3) Language coherence
    const sLang = String(song.sourceLanguage || '').toLowerCase().split(/[-_]/)[0];
    if (curLang && curLang !== 'auto' && sLang && sLang !== 'auto') {
      if (sLang === curLang) score += 16;
    }

    // 4) Style tag overlap
    if (curTags.size > 0) {
      const sTags = normalizeTagSet(song);
      let shared = 0;
      for (const t of sTags) {
        if (curTags.has(t)) shared++;
      }
      score += Math.min(20, shared * 8);
    }

    // 5) Playability & preference bonuses
    if (song.audioUrl || song.audioFile || song.localAudioFile) score += 12;
    if (song.favorite) score += 6;

    // 6) Variety guards: penalize recently played tracks and back-to-back same artist
    if (recent.has(song.id)) score -= 48;
    const sArtist = String(song.artist || '').toLowerCase().trim();
    if (curArtist && sArtist && curArtist === sArtist && candidates.length > 3) {
      score -= 18;
    }

    // Small deterministic tie-breaker based on track ID so ordering stays crisp
    const tie = ((idx * 2654435761) >>> 0) % 7;
    return { song, score: score + tie * 0.1 };
  });

  scored.sort((a, b) => b.score - a.score);

  // Pick top `count` while avoiding selecting >2 tracks by the exact same artist in one wave
  const picked = [];
  const artistCounts = new Map();
  for (const item of scored) {
    if (picked.length >= count) break;
    const aKey = String(item.song.artist || '').toLowerCase().trim();
    const seenCnt = aKey ? artistCounts.get(aKey) || 0 : 0;
    if (aKey && seenCnt >= 2 && scored.length > count + 2) continue;
    picked.push(item.song.id);
    if (aKey) artistCounts.set(aKey, seenCnt + 1);
  }
  // Top up if artist diversity filter skipped too many
  if (picked.length < count) {
    const pickedSet = new Set(picked);
    for (const item of scored) {
      if (picked.length >= count) break;
      if (!pickedSet.has(item.song.id)) {
        picked.push(item.song.id);
        pickedSet.add(item.song.id);
      }
    }
  }
  return picked;
}

const NON_VOCAL_OUTRO_RE =
  /^[\s>♪♫🎵🎶\-–—]*(\[[^\]]+\]|\([^)]*(?:music|instrumental|applause|outro|silence)[^)]*\))[\s>♪♫🎵🎶]*$/iu;

/**
 * Computes the timestamp (in seconds) where a track enters long trailing dead outro silence
 * past its final sung lyric line, enabling smooth early transitions / silence-trimmed crossfade.
 *
 * Returns `null` when vocals run close to the end of the track (so singing is NEVER cut off!).
 */
export function computeSmartOutroStartSec(song, durationSec = 0) {
  const dur = Number(durationSec) > 0 ? Number(durationSec) : Number(song?.durationSec) || 0;
  if (dur < 25) return null;
  const cues = Array.isArray(song?.cues) ? song.cues : [];
  if (cues.length < 3) return null;

  let lastVocalEndMs = 0;
  for (let i = cues.length - 1; i >= 0; i--) {
    const c = cues[i];
    const txt = String(c?.text || '').trim();
    if (!txt || NON_VOCAL_OUTRO_RE.test(txt)) continue;
    const endMs = Number(c.vocalEndMs) || Number(c.endMs) || 0;
    if (endMs > 0) {
      lastVocalEndMs = endMs;
      break;
    }
  }
  if (lastVocalEndMs <= 10000) return null;

  const offsetMs = Number(song?.syncOffsetMs) || 0;
  const lastVocalEndSec = (lastVocalEndMs + offsetMs) / 1000;
  const trailingSec = dur - lastVocalEndSec;

  // Only trim when there is >= 6.5s of dead tail after the final lyric line
  // and keep a generous 2.6s reverb/musical decay buffer!
  if (trailingSec < 6.5) return null;
  const triggerSec = lastVocalEndSec + 2.6;
  if (triggerSec >= dur - 2.0) return null;
  return Number(triggerSec.toFixed(2));
}
