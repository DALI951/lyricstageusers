// Client-side 60fps karaoke word scheduling engine

const DIACRITICS_RE = /[\u064B-\u065F\u0670\u06D6-\u06ED\u0300-\u036F]/g;
const PUNCT_ONLY_RE = /^[\p{P}\p{S}\uFE0E\uFE0F\u200D]+$/u;
const PAUSE_END_RE = /[,،;؛:.!?؟…—–]$/;
const CJK_RE = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const RTL_CHAR_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

export function hasRtlCharacters(text) {
  return Boolean(text && RTL_CHAR_RE.test(text));
}

export function tokenizeLines(text, langCode) {
  if (!text || typeof text !== 'string') return [];
  const rawLines = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const lines = [];
  for (const line of rawLines) {
    let words;
    if (CJK_RE.test(line) && !/\s/.test(line) && typeof Intl !== 'undefined' && Intl.Segmenter) {
      const seg = new Intl.Segmenter(langCode || 'ja', { granularity: 'word' });
      const parts = [];
      for (const s of seg.segment(line)) {
        const val = s.segment.trim();
        if (!val) continue;
        if (PUNCT_ONLY_RE.test(val) && parts.length > 0) {
          parts[parts.length - 1] += val;
        } else {
          parts.push(val);
        }
      }
      words = parts;
    } else {
      const split = line.split(/\s+/).filter(Boolean);
      words = [];
      for (const tok of split) {
        if (PUNCT_ONLY_RE.test(tok) && words.length > 0) {
          words[words.length - 1] += ' ' + tok;
        } else {
          words.push(tok);
        }
      }
    }
    if (words.length > 0) lines.push(words);
  }
  return lines;
}

export function computeWordWeight(word) {
  const stripped = String(word || '')
    .replace(DIACRITICS_RE, '')
    .replace(/[\p{P}\p{S}]/gu, '');
  const baseLen = Math.max(1, stripped.length);
  const pauseBonus = PAUSE_END_RE.test(word) ? 1.25 : 0;
  return 1.6 + baseLen + pauseBonus;
}

export function interpolateBeatTime(beats, progress) {
  const p = Math.min(1, Math.max(0, progress));
  if (!Array.isArray(beats) || beats.length === 0) return 0;
  if (beats.length === 1 || p <= beats[0].progress) return beats[0].timeMs;
  const last = beats[beats.length - 1];
  if (p >= last.progress) return last.timeMs;

  for (let i = 0; i < beats.length - 1; i++) {
    const a = beats[i];
    const b = beats[i + 1];
    if (p >= a.progress && p <= b.progress) {
      const span = b.progress - a.progress;
      if (span <= 1e-6) return a.timeMs;
      return a.timeMs + ((p - a.progress) / span) * (b.timeMs - a.timeMs);
    }
  }
  return last.timeMs;
}

export function buildWordSchedule(cue, displayText, isOriginalTrack = true, langCode = '') {
  // If displaying the original track AND we have true word-level timestamps from gemini-3.5-transcribe, use them directly!
  if (
    isOriginalTrack &&
    Array.isArray(cue?.words) &&
    cue.words.length > 0 &&
    !displayText.includes('\n')
  ) {
    return {
      lines: [
        cue.words.map((w, idx) => ({
          text: w.text,
          index: idx,
          startMs: w.startMs,
          endMs: Math.max(w.startMs + 45, w.endMs),
        })),
      ],
      totalWords: cue.words.length,
    };
  }

  const tokenizedLines = tokenizeLines(displayText, langCode);
  const flatWords = tokenizedLines.flat();
  if (flatWords.length === 0) return { lines: [], totalWords: 0 };

  const startMs = cue.startMs;
  const endMs = Math.max(cue.endMs, startMs + 250);
  const vocalStartMs =
    typeof cue.vocalStartMs === 'number' && cue.vocalStartMs >= startMs && cue.vocalStartMs < endMs
      ? cue.vocalStartMs
      : startMs;
  const vocalEndMs =
    typeof cue.vocalEndMs === 'number' && cue.vocalEndMs > vocalStartMs && cue.vocalEndMs <= endMs
      ? cue.vocalEndMs
      : endMs;

  const weights = flatWords.map(computeWordWeight);
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;

  let curve;
  if (Array.isArray(cue.beats) && cue.beats.length >= 2) {
    curve = cue.beats;
  } else {
    const vocalDur = Math.max(180, vocalEndMs - vocalStartMs);
    const totalChars = flatWords.reduce(
      (s, w) => s + Math.max(1, w.replace(DIACRITICS_RE, '').replace(/[\p{P}\p{S}]/gu, '').length),
      0
    );
    const maxNatural = Math.max(2400, flatWords.length * 760 + totalChars * 55);
    const effDur = Math.min(vocalDur * 0.94, maxNatural);
    const effEnd = Math.min(endMs, vocalStartMs + Math.max(140, effDur));
    curve = [
      { timeMs: vocalStartMs, progress: 0 },
      { timeMs: effEnd, progress: 1 },
    ];
  }

  let cumWeight = 0;
  let globalIdx = 0;
  const scheduledLines = [];

  for (const lw of tokenizedLines) {
    const outLine = [];
    for (const wordText of lw) {
      const w = weights[globalIdx];
      const pStart = cumWeight / totalWeight;
      cumWeight += w;
      const pEnd = cumWeight / totalWeight;
      const wStart = Math.min(endMs, Math.round(interpolateBeatTime(curve, pStart)));
      const rawEnd = Math.round(interpolateBeatTime(curve, pEnd));
      const wEnd = Math.min(endMs, Math.max(wStart + 35, rawEnd));
      outLine.push({ text: wordText, index: globalIdx, startMs: wStart, endMs: wEnd });
      globalIdx++;
    }
    scheduledLines.push(outLine);
  }

  return { lines: scheduledLines, totalWords: globalIdx };
}

export function getWordState(word, nowMs) {
  if (nowMs < word.startMs) return { state: 'upcoming', progress: 0 };
  if (nowMs >= word.endMs) return { state: 'lit', progress: 1 };
  const span = Math.max(1, word.endMs - word.startMs);
  return {
    state: 'active',
    progress: Math.min(1, Math.max(0, (nowMs - word.startMs) / span)),
  };
}

export function findActiveCueIndex(cues, nowMs) {
  if (!Array.isArray(cues) || cues.length === 0) return { activeIdx: -1, nextIdx: -1 };

  let lo = 0;
  let hi = cues.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].startMs <= nowMs) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (candidate >= 0 && nowMs <= cues[candidate].endMs) {
    return { activeIdx: candidate, nextIdx: candidate + 1 < cues.length ? candidate + 1 : -1 };
  }

  // Between cues (intro or instrumental interlude)
  const nextIdx = candidate + 1 < cues.length ? candidate + 1 : -1;
  return { activeIdx: -1, nextIdx, prevIdx: candidate };
}

export function resolveTrackText(song, cue, trackKey) {
  if (!cue) return '';
  if (!trackKey || trackKey === 'original') return cue.text;
  const map = song?.tracks?.[trackKey];
  if (map && typeof map[cue.id] === 'string' && map[cue.id].trim()) {
    return map[cue.id].trim();
  }
  return cue.text;
}

const MEANINGFUL_CUE_RE = /[\p{L}\p{N}]/u;

export function isTrackCached(song, trackKey) {
  if (!song || !trackKey || trackKey === 'original' || trackKey === 'none') return true;
  const cues = song.cues;
  const map = song.tracks?.[trackKey];
  if (!Array.isArray(cues) || cues.length === 0 || !map || typeof map !== 'object') return false;
  const meaningful = cues.filter((c) => MEANINGFUL_CUE_RE.test(String(c?.text || '').trim()));
  if (meaningful.length === 0) {
    return Object.values(map).some((v) => typeof v === 'string' && v.trim().length > 0);
  }
  let filled = 0;
  for (const c of meaningful) {
    const val = map[c.id] ?? map[String(c.id)];
    if (typeof val === 'string' && val.trim().length > 0) filled++;
  }
  return filled >= Math.max(1, Math.ceil(meaningful.length * 0.7));
}

export function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
