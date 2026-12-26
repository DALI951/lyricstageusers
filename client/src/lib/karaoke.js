// Client-side 60fps adaptive karaoke word scheduling engine

const DIACRITICS_RE = /[\u064B-\u065F\u0670\u06D6-\u06ED\u0300-\u036F]/g;
const PUNCT_ONLY_RE = /^[\p{P}\p{S}\uFE0E\uFE0F\u200D]+$/u;
const SENTENCE_PAUSE_RE = /[.!?؟…]+["'”’)\]]*$/;
const CLAUSE_PAUSE_RE = /[,،;؛—–:]+["'”’)\]]*$/;
const CJK_RE = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const HANGUL_RE = /[\uAC00-\uD7AF]/;
const RTL_CHAR_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const ARABIC_LONG_VOWEL_RE = /[اويىآأإة]/g;
const LATIN_VOWEL_GROUP_RE = /[aeiouyà-öø-ÿāēīōūаеёиоуыэюяαεηιουω]+/gi;
const NON_VOCAL_TAG_RE =
  /^[\s>♪♫🎵🎶\-–—]*(\[[^\]]+\]|\([^)]*(?:music|instrumental|applause|laughter|silence|cheering|موسيقى)[^)]*\))[\s>♪♫🎵🎶]*$/iu;

export function hasRtlCharacters(text) {
  return Boolean(text && RTL_CHAR_RE.test(text));
}

export function isNonVocalCueText(text) {
  const clean = String(text || '').trim();
  if (!clean) return true;
  if (NON_VOCAL_TAG_RE.test(clean)) return true;
  const alnum = clean.replace(/[\p{P}\p{S}\s]/gu, '');
  return alnum.length === 0;
}

export function stripWordForMeasure(word) {
  return String(word || '')
    .replace(DIACRITICS_RE, '')
    .replace(/[\p{P}\p{S}]/gu, '');
}

/**
 * Estimates sung syllable / mora count across Latin (English/Portuguese/Spanish/French/etc.),
 * Arabic/Persian/Urdu, Cyrillic/Greek, and CJK/Hangul scripts so word timing matches
 * how singers actually pronounce words instead of raw letter counts.
 */
export function countSyllables(word) {
  const clean = stripWordForMeasure(word);
  if (!clean) return 1;

  if (CJK_RE.test(clean) || HANGUL_RE.test(clean)) {
    let morae = 0;
    for (const ch of clean) {
      if (CJK_RE.test(ch) || HANGUL_RE.test(ch)) morae += 1;
      else if (/[a-zA-Z0-9]/.test(ch)) morae += 0.5;
    }
    return Math.max(1, Math.round(morae));
  }

  if (RTL_CHAR_RE.test(clean)) {
    const longVowels = (clean.match(ARABIC_LONG_VOWEL_RE) || []).length;
    const otherLetters = Math.max(0, clean.length - longVowels);
    return Math.max(1, Math.round(longVowels * 0.95 + otherLetters * 0.42));
  }

  const vowelMatches = clean.match(LATIN_VOWEL_GROUP_RE);
  let count = vowelMatches ? vowelMatches.length : 1;

  // English silent trailing "e" (e.g. "time", "make", "shine") — preserve "-le" ("little") & accented endings ("vê", "café")
  if (
    count > 1 &&
    /^[a-zA-Z]+$/.test(clean) &&
    /[bcdfghjkmnprstvwxz]e$/i.test(clean) &&
    !/[bcdfghjklmnpqrstvwxz]le$/i.test(clean)
  ) {
    count -= 1;
  }

  return Math.max(1, count);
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
  const stripped = stripWordForMeasure(word);
  const baseLen = Math.max(1, stripped.length);
  const syll = countSyllables(word);
  return 0.65 + syll * 2.1 + baseLen * 0.32;
}

export function computePostWordPauseWeight(word, endsLineBreak = false, isLastWord = false) {
  if (isLastWord) return 0;
  const s = String(word || '').trim();
  if (endsLineBreak) return 1.35;
  if (SENTENCE_PAUSE_RE.test(s)) return 1.2;
  if (CLAUSE_PAUSE_RE.test(s)) return 0.65;
  return 0;
}

/**
 * Estimates a song's natural singing tempo (ms per syllable) from its cue timeline,
 * automatically distinguishing fast rap (~110-150ms/syll) from slow ballads (~300-440ms/syll).
 * Clamps overlapping rolling cues and ignores `[Music]`/`[Applause]` tags & collapsed 100ms bursts.
 */
export function computeSongPace(cues, bpm = null) {
  const defaultMs = bpm && Number.isFinite(bpm) && bpm >= 50 && bpm <= 220
    ? Math.round(Math.max(110, Math.min(390, (60000 / bpm) * 0.42)))
    : 215;

  if (!Array.isArray(cues) || cues.length === 0) {
    return { msPerSyllable: defaultMs, p75MsPerSyllable: Math.round(defaultMs * 1.25), sampleCount: 0 };
  }

  const samples = [];
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (!c || isNonVocalCueText(c.text)) continue;
    const nextStart = i + 1 < cues.length ? cues[i + 1]?.startMs : null;
    const startMs = Number(c.startMs) || 0;
    const rawEnd = Math.max(startMs + 200, Number(c.endMs) || startMs + 2000);
    const effEnd =
      typeof nextStart === 'number' && nextStart > startMs + 160
        ? Math.min(rawEnd, nextStart)
        : rawEnd;
    const durMs = effEnd - startMs;
    if (durMs < 350 || durMs > 12000) continue;

    const lines = tokenizeLines(c.text || '');
    const words = lines.flat();
    if (words.length < 2) continue;
    const sylls = words.reduce((acc, w) => acc + countSyllables(w), 0);
    if (sylls < 2) continue;

    const msPerSyll = durMs / sylls;
    // Exclude obviously burst-collapsed lines (< 65ms/syll) or long instrumental holds (> 900ms/syll)
    if (msPerSyll >= 65 && msPerSyll <= 900) {
      samples.push(msPerSyll);
    }
  }

  if (samples.length < 3) {
    return { msPerSyllable: defaultMs, p75MsPerSyllable: Math.round(defaultMs * 1.25), sampleCount: samples.length };
  }

  samples.sort((a, b) => a - b);
  const p50 = samples[Math.floor(samples.length * 0.5)];
  const p75 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.75))];
  const clampedP50 = Math.round(Math.max(95, Math.min(460, p50)));
  const clampedP75 = Math.round(Math.max(clampedP50, Math.min(580, p75)));

  return {
    msPerSyllable: clampedP50,
    p75MsPerSyllable: clampedP75,
    sampleCount: samples.length,
  };
}

/**
 * Validates and repairs per-word timestamps (`cue.words`):
 * - Rejects severely burst-collapsed 100ms STT output (e.g. >22 chars/sec where >50% of words are <=125ms,
 *   or absurd >4.2s intra-line jumps) so the cue falls back cleanly to smooth adaptive pacing.
 * - Repairs clipped 100ms word END stubs when word START times are real, smoothly extending each word's
 *   hold toward the next word's onset with natural breath room.
 */
export function sanitizeWordTimings(rawWords, startMs, effectiveEndMs, songPace = null) {
  if (!Array.isArray(rawWords) || rawWords.length === 0) return null;

  const availMs = Math.max(250, effectiveEndMs - startMs);
  const words = rawWords.map((w, idx) => {
    const s = Math.max(0, Math.min(effectiveEndMs - 30, Math.round(Number(w.startMs) || startMs)));
    const rawE = Math.round(Number(w.endMs) || s + 80);
    const e = Math.min(effectiveEndMs, Math.max(s + 45, rawE));
    return { text: String(w.text || ''), index: idx, startMs: s, endMs: e };
  });

  const firstStart = words[0].startMs;
  const lastEnd = words[words.length - 1].endMs;
  const spanMs = Math.max(1, lastEnd - firstStart);

  let totalChars = 0;
  let shortCount = 0;
  let maxGap = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    totalChars += Math.max(1, stripWordForMeasure(w.text).length);
    if (w.endMs - w.startMs <= 125) shortCount++;
    if (i + 1 < words.length) {
      const gap = words[i + 1].startMs - w.endMs;
      if (gap > maxGap) maxGap = gap;
    }
  }

  const cps = totalChars / (spanMs / 1000);
  const shortFrac = shortCount / words.length;

  // Detect burst-collapsed 100ms STT quantization (e.g. 9 words shoved into 900ms at 35+ chars/sec)
  // or a corrupted huge multi-second jump inside a single short lyric line.
  const isBurstCollapsed =
    words.length >= 3 &&
    ((cps > 22 && shortFrac >= 0.5) ||
      (spanMs < availMs * 0.45 && cps > 17 && shortFrac >= 0.5) ||
      (maxGap > 4200 && words.length >= 4 && spanMs > 5500));

  if (isBurstCollapsed) {
    return null;
  }

  // Repair stubbed 100ms word durations while keeping accurate word start onsets!
  const msPerSyll = songPace?.msPerSyllable || 220;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const dur = w.endMs - w.startMs;
    const syll = countSyllables(w.text);
    const natHold = Math.min(1250, Math.max(190, Math.round(syll * msPerSyll * 1.35)));
    const hasPause = SENTENCE_PAUSE_RE.test(w.text) || CLAUSE_PAUSE_RE.test(w.text);

    if (i + 1 < words.length) {
      const nextStart = words[i + 1].startMs;
      if (dur <= 145 && nextStart - w.startMs > 180) {
        const breathGap = hasPause ? 110 : 35;
        const targetEnd = Math.min(nextStart - breathGap, w.startMs + natHold);
        if (targetEnd > w.endMs) {
          w.endMs = Math.max(w.startMs + 60, Math.min(nextStart, targetEnd));
        }
      } else if (w.endMs > nextStart && nextStart > w.startMs + 45) {
        w.endMs = nextStart;
      }
    } else if (dur <= 160 && effectiveEndMs - w.startMs > 220) {
      const targetEnd = Math.min(effectiveEndMs, w.startMs + Math.min(950, natHold));
      if (targetEnd > w.endMs) {
        w.endMs = targetEnd;
      }
    }
  }

  return words;
}

/**
 * Cleans and normalizes beat curves (`[{ timeMs, progress }]`):
 * - Clamps all timestamps strictly to `[startMs, effectiveEndMs]`.
 * - Enforces strictly non-decreasing `timeMs` and `progress`.
 * - Caps pathological YouTube ASR last-word tail stretches (e.g. 2.4s frozen tail on the final word
 *   after the rest of the line finished in 1.1s).
 */
export function sanitizeBeatCurve(rawBeats, startMs, effectiveEndMs) {
  if (!Array.isArray(rawBeats) || rawBeats.length < 2) return null;

  const clean = [];
  for (const b of rawBeats) {
    if (!b || !Number.isFinite(Number(b.timeMs)) || !Number.isFinite(Number(b.progress))) continue;
    const t = Math.max(startMs, Math.min(effectiveEndMs, Math.round(Number(b.timeMs))));
    const p = Math.max(0, Math.min(1, Number(b.progress)));
    if (clean.length === 0) {
      clean.push({ timeMs: t, progress: p });
    } else {
      const prev = clean[clean.length - 1];
      if (t > prev.timeMs && p >= prev.progress) {
        clean.push({ timeMs: t, progress: p });
      } else if (t === prev.timeMs && p > prev.progress) {
        prev.progress = p;
      }
    }
  }

  if (clean.length < 2) return null;
  if (clean[0].progress > 0.001) {
    clean.unshift({ timeMs: startMs, progress: 0 });
  } else {
    clean[0].progress = 0;
  }

  // Cap pathological final-segment tail stretch (common on YouTube rolling ASR inline offsets!)
  if (clean.length >= 4) {
    const segRates = [];
    for (let i = 0; i < clean.length - 2; i++) {
      const dt = clean[i + 1].timeMs - clean[i].timeMs;
      const dp = clean[i + 1].progress - clean[i].progress;
      if (dt >= 25 && dp >= 0.015) {
        segRates.push(dt / dp);
      }
    }
    if (segRates.length >= 2) {
      segRates.sort((a, b) => a - b);
      const medRate = segRates[Math.floor(segRates.length * 0.5)];
      const prev = clean[clean.length - 2];
      const last = clean[clean.length - 1];
      const lastDt = last.timeMs - prev.timeMs;
      const lastDp = last.progress - prev.progress;
      const expectedLast = medRate * Math.max(0.05, lastDp);
      if (lastDt > 1050 && lastDp > 0.02 && lastDt > expectedLast * 2.15) {
        const capped = Math.max(380, Math.min(lastDt, Math.round(expectedLast * 1.5)));
        last.timeMs = Math.min(effectiveEndMs, prev.timeMs + capped);
      }
    }
  }

  if (clean[clean.length - 1].progress < 0.999) {
    clean[clean.length - 1].progress = 1;
  }

  return clean;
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

/**
 * Builds the 60fps per-word timeline for a lyric cue.
 *
 * Options (all optional, fully backwards-compatible):
 * - `nextCueStartMs`: start timestamp of the immediately following cue (clamps overlapping rolling captions!)
 * - `songPace`: output of `computeSongPace(song.cues, song.bpm)` (adapts slow ballads vs fast raps!)
 * - `audioCadence`: real-audio vocal-cadence curve `{ vocalStartMs, vocalEndMs, beats }` from `audio-cadence.js`
 */
export function buildWordSchedule(
  cue,
  displayText,
  isOriginalTrack = true,
  langCode = '',
  options = {}
) {
  if (!cue) return { lines: [], totalWords: 0 };

  const startMs = Math.max(0, Math.round(Number(cue.startMs) || 0));
  const rawEndMs = Math.max(startMs + 250, Math.round(Number(cue.endMs) || startMs + 2000));
  const nextCueStartMs =
    typeof options?.nextCueStartMs === 'number' && Number.isFinite(options.nextCueStartMs)
      ? Math.round(options.nextCueStartMs)
      : null;
  const effectiveEndMs =
    nextCueStartMs !== null && nextCueStartMs > startMs + 160
      ? Math.min(rawEndMs, nextCueStartMs)
      : rawEndMs;

  const songPace = options?.songPace || null;
  const audioCadence = options?.audioCadence || null;

  // 1) True word-level timestamps from Gemini / Enhanced LRC (only valid for original track, after quality sanitization!)
  let wordsWereCollapsed = false;
  if (
    isOriginalTrack &&
    Array.isArray(cue?.words) &&
    cue.words.length > 0 &&
    !String(displayText || '').includes('\n')
  ) {
    const sanitized = sanitizeWordTimings(cue.words, startMs, effectiveEndMs, songPace);
    if (sanitized && sanitized.length > 0) {
      return {
        lines: [sanitized],
        totalWords: sanitized.length,
      };
    }
    wordsWereCollapsed = true;
  }

  const tokenizedLines = tokenizeLines(displayText, langCode);
  const flatWords = tokenizedLines.flat();
  if (flatWords.length === 0) return { lines: [], totalWords: 0 };

  const rawVocalStart =
    typeof cue.vocalStartMs === 'number' && cue.vocalStartMs >= startMs && cue.vocalStartMs < effectiveEndMs
      ? cue.vocalStartMs
      : startMs;
  const rawVocalEnd =
    typeof cue.vocalEndMs === 'number' && cue.vocalEndMs > rawVocalStart && cue.vocalEndMs <= effectiveEndMs
      ? cue.vocalEndMs
      : effectiveEndMs;

  // Determine beat curve source:
  // A) Verified cue.beats (YouTube karaoke/ASR inline offsets or aligned beats), unless derived from collapsed words
  // B) Real-audio vocal cadence curve (trims dead silent tails & tracks vocal surges/pauses!)
  // C) Song-adaptive syllable-paced smooth curve
  let curve = null;
  let useCharIndexedBeats = false;

  if (!wordsWereCollapsed && Array.isArray(cue.beats) && cue.beats.length >= 2) {
    const sanitizedBeats = sanitizeBeatCurve(cue.beats, startMs, effectiveEndMs);
    if (sanitizedBeats) {
      curve = sanitizedBeats;
      // YouTube subtitle-parser builds `beats` in pure non-space character progress (`charPos / totalChars`).
      // Aligning original-track words in the same character coordinate system eliminates 200-500ms short-word skew!
      const isYouTubeCharBeats =
        isOriginalTrack &&
        (!Array.isArray(cue.words) || cue.words.length === 0) &&
        cue.beatsOrigin !== 'audio-cadence' &&
        cue.beatsOrigin !== 'syllable';
      if (isYouTubeCharBeats) {
        useCharIndexedBeats = true;
      }
    }
  }

  if (!curve && audioCadence && Array.isArray(audioCadence.beats) && audioCadence.beats.length >= 2) {
    curve = sanitizeBeatCurve(audioCadence.beats, startMs, effectiveEndMs);
  }

  if (!curve) {
    const vocalStartMs = wordsWereCollapsed ? startMs : rawVocalStart;
    const vocalEndMs = wordsWereCollapsed ? effectiveEndMs : rawVocalEnd;
    const vocalDur = Math.max(180, vocalEndMs - vocalStartMs);
    const totalSylls = flatWords.reduce((s, w) => s + countSyllables(w), 0);

    // Song-adaptive ceiling: fast rap lines won't crawl across 4s instrumental tails,
    // and slow ballad / punctuated lines preserve full natural breath pauses!
    const msPerSyll = songPace?.p75MsPerSyllable || songPace?.msPerSyllable || 260;
    const pauseCount = (String(displayText || '').match(/[,.;:!?\u060C\u061B\n]/g) || []).length;
    const maxNatural = Math.max(1500, Math.round(totalSylls * msPerSyll * 1.55 + pauseCount * 220 + 400));
    const effDur = isNonVocalCueText(displayText)
      ? vocalDur * 0.94
      : Math.min(vocalDur * 0.95, maxNatural);
    const effEnd = Math.min(effectiveEndMs, vocalStartMs + Math.max(160, Math.round(effDur)));
    curve = [
      { timeMs: vocalStartMs, progress: 0 },
      { timeMs: effEnd, progress: 1 },
    ];
  }

  // Schedule each word along `curve`:
  // - Char-indexed mode (YouTube char-based beats): maps exact non-space character bounds onto `curve`
  // - Syllable + breath-pause mode (everything else): allocates syllable weight to the word and
  //   post-word pause weight as a genuine breath gap AFTER `word.endMs`!
  const scheduledLines = [];
  let globalIdx = 0;

  if (useCharIndexedBeats) {
    const charLens = flatWords.map((w) => Math.max(1, String(w).replace(/\s+/g, '').length));
    const totalChars = charLens.reduce((a, b) => a + b, 0) || 1;
    let cumChars = 0;

    for (const lw of tokenizedLines) {
      const outLine = [];
      for (const wordText of lw) {
        const cl = charLens[globalIdx];
        const pStart = cumChars / totalChars;
        cumChars += cl;
        const pEnd = cumChars / totalChars;
        const wStart = Math.min(effectiveEndMs, Math.round(interpolateBeatTime(curve, pStart)));
        const rawEnd = Math.round(interpolateBeatTime(curve, pEnd));
        const wEnd = Math.min(effectiveEndMs, Math.max(wStart + 35, rawEnd));
        outLine.push({ text: wordText, index: globalIdx, startMs: wStart, endMs: wEnd });
        globalIdx++;
      }
      scheduledLines.push(outLine);
    }
  } else {
    const wordMeta = [];
    let totalWeight = 0;
    let idx = 0;
    for (let li = 0; li < tokenizedLines.length; li++) {
      const lw = tokenizedLines[li];
      for (let wi = 0; wi < lw.length; wi++) {
        const wText = lw[wi];
        const isLastOverall = idx === flatWords.length - 1;
        const endsLineBreak = wi === lw.length - 1 && li < tokenizedLines.length - 1;
        const ww = computeWordWeight(wText);
        const pw = computePostWordPauseWeight(wText, endsLineBreak, isLastOverall);
        wordMeta.push({ ww, pw });
        totalWeight += ww + pw;
        idx++;
      }
    }
    totalWeight = totalWeight || 1;

    let cumWeight = 0;
    for (const lw of tokenizedLines) {
      const outLine = [];
      for (const wordText of lw) {
        const { ww, pw } = wordMeta[globalIdx];
        const pStart = cumWeight / totalWeight;
        const pWordEnd = (cumWeight + ww) / totalWeight;
        cumWeight += ww + pw;
        const wStart = Math.min(effectiveEndMs, Math.round(interpolateBeatTime(curve, pStart)));
        const rawEnd = Math.round(interpolateBeatTime(curve, pWordEnd));
        const wEnd = Math.min(effectiveEndMs, Math.max(wStart + 35, rawEnd));
        outLine.push({ text: wordText, index: globalIdx, startMs: wStart, endMs: wEnd });
        globalIdx++;
      }
      scheduledLines.push(outLine);
    }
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

  // Smooth handoff & micro-breath bridge between consecutive lines:
  // - 65ms lookahead right before next line starts so the first syllable lights up right on beat
  // - Hold previous line across tiny <= 420ms breath gaps so karaoke doesn't flicker dim between lines
  const nextIdx = candidate + 1 < cues.length ? candidate + 1 : -1;
  if (nextIdx >= 0) {
    const nextStart = cues[nextIdx].startMs;
    if (nextStart - nowMs <= 65 && nextStart - nowMs >= 0) {
      return {
        activeIdx: nextIdx,
        nextIdx: nextIdx + 1 < cues.length ? nextIdx + 1 : -1,
      };
    }
    if (candidate >= 0) {
      const gapMs = nextStart - cues[candidate].endMs;
      if (gapMs > 0 && gapMs <= 420) {
        return { activeIdx: candidate, nextIdx };
      }
    }
  }

  // Between cues (intro or genuine instrumental interlude)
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
const NON_LATIN_SCRIPT_CHECKS = {
  ar: /[\u0600-\u06FF]/,
  he: /[\u0590-\u05FF]/,
  fa: /[\u0600-\u06FF]/,
  ur: /[\u0600-\u06FF]/,
  ru: /[\u0400-\u04FF]/,
  ja: /[\u3040-\u30FF\u4E00-\u9FFF]/,
  ko: /[\uAC00-\uD7AF\u1100-\u11FF]/,
  hi: /[\u0900-\u097F]/,
  zh: /[\u4E00-\u9FFF]/,
};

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
  let scriptHits = 0;
  const langBase = trackKey.startsWith('lang:')
    ? trackKey.slice(5).toLowerCase().split(/[-_]/)[0]
    : '';
  const scriptRe = NON_LATIN_SCRIPT_CHECKS[langBase] || null;

  for (const c of meaningful) {
    const val = map[c.id] ?? map[String(c.id)];
    if (typeof val === 'string' && val.trim().length > 0) {
      filled++;
      if (scriptRe && scriptRe.test(val)) scriptHits++;
    }
  }
  if (filled < Math.max(1, Math.ceil(meaningful.length * 0.7))) return false;
  if (scriptRe && meaningful.length >= 3 && scriptHits < Math.max(1, Math.ceil(filled * 0.25))) {
    return false;
  }
  return true;
}

export function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
