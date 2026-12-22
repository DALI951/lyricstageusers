/**
 * Dynamic-programming sequence aligner (Needleman-Wunsch with fuzzy similarity)
 * that locks structured user/Suno lyric lines to exact word-level timestamps
 * returned by `gemini-3.5-transcribe`!
 *
 * Also builds normalized `beats: [{ timeMs, progress }]` per line so translated
 * and phonetic tracks inherit the exact vocal cadence curve.
 */

const DIACRITICS_RE = /[\u064B-\u065F\u0670\u06D6-\u06ED\u0300-\u036F]/g;
const PUNCT_ONLY_RE = /^[\p{P}\p{S}\uFE0E\uFE0F\u200D]+$/u;
const CJK_RE = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

export function normalizeWordToken(word) {
  return String(word || '')
    .normalize('NFKD')
    .replace(DIACRITICS_RE, '')
    .replace(/\u0640/g, '') // Arabic tatweel elongation
    .replace(/[أإآٱ]/g, 'ا') // Arabic alef variants -> bare alef
    .replace(/ة/g, 'ه') // Arabic taa marbuta -> haa for STT matching
    .replace(/ى/g, 'ي') // Arabic alef maqsura -> yaa
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '')
    .replace(/(.)\1{2,}/gu, '$1$1'); // Collapse sung elongations ("loooove" -> "loove")
}

export function tokenizeDisplayWords(lineText) {
  const clean = String(lineText || '').trim();
  if (!clean) return [];

  if (CJK_RE.test(clean) && !/\s/.test(clean) && typeof Intl !== 'undefined' && Intl.Segmenter) {
    const seg = new Intl.Segmenter('und', { granularity: 'word' });
    const out = [];
    for (const part of seg.segment(clean)) {
      const val = part.segment.trim();
      if (!val) continue;
      if (PUNCT_ONLY_RE.test(val) && out.length > 0) {
        out[out.length - 1] += val;
      } else {
        out.push(val);
      }
    }
    return out;
  }

  const raw = clean.split(/\s+/).filter(Boolean);
  const words = [];
  for (const tok of raw) {
    if (PUNCT_ONLY_RE.test(tok) && words.length > 0) {
      words[words.length - 1] += ' ' + tok;
    } else {
      words.push(tok);
    }
  }
  return words;
}

function wordWeight(word) {
  const norm = normalizeWordToken(word);
  const pauseBonus = /[,،;؛:.!?؟…—–]$/.test(String(word || '')) ? 1.2 : 0;
  return 1.5 + Math.max(1, norm.length) + pauseBonus;
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function wordSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1.0;
  if (a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a))) {
    return 0.78;
  }
  const maxLen = Math.max(a.length, b.length);
  const dist = levenshtein(a, b);
  return Math.max(0, 1 - dist / maxLen);
}

/**
 * Parses Google protobuf duration strings like `"12.340s"` into integer milliseconds.
 */
export function parseDurationOffsetMs(offsetStr) {
  if (typeof offsetStr === 'number' && Number.isFinite(offsetStr)) {
    return Math.round(offsetStr * 1000);
  }
  const s = String(offsetStr || '').trim();
  const m = s.match(/^(\d+(?:\.\d+)?)s$/i);
  if (!m) return null;
  return Math.round(parseFloat(m[1]) * 1000);
}

function rebuildCueBeatsFromWords(words) {
  if (!Array.isArray(words) || words.length === 0) return null;
  const totalW = words.reduce((s, w) => s + wordWeight(w.text), 0) || 1;
  let cumW = 0;
  const beats = [];
  for (const w of words) {
    const pStart = cumW / totalW;
    cumW += wordWeight(w.text);
    const pEnd = cumW / totalW;
    if (beats.length === 0 || w.startMs > beats[beats.length - 1].timeMs) {
      beats.push({ timeMs: w.startMs, progress: Number(pStart.toFixed(4)) });
    }
    beats.push({ timeMs: Math.max(w.startMs + 45, w.endMs), progress: Number(pEnd.toFixed(4)) });
  }
  return beats.length >= 2 ? beats : null;
}

/**
 * Repairs stubbed 100ms word durations (preserving real word start onsets!) and
 * scores whether the STT word timestamps are physically plausible or burst-collapsed
 * (e.g. `gemini-3.5-transcribe` dumping 9 words into 900ms at 35+ chars/sec on reverb vocals).
 */
export function repairAndScoreWordTimings(alignedCues, durationSec = 0) {
  if (!Array.isArray(alignedCues) || alignedCues.length === 0) {
    return { cues: [], timingQuality: 'empty', medianCps: 0, burstCueRatio: 0, hugeJumpCount: 0 };
  }

  const maxAudioMs = durationSec > 0 ? Math.round(durationSec * 1000) : 600000;
  const cpsList = [];
  let multiWordCues = 0;
  let burstCues = 0;
  let hugeJumpCount = 0;

  const repaired = alignedCues.map((cue, cIdx) => {
    const words = Array.isArray(cue.words) ? cue.words.map((w) => ({ ...w })) : [];
    if (words.length === 0) return cue;

    const nextCueStart = cIdx + 1 < alignedCues.length ? alignedCues[cIdx + 1]?.startMs : null;
    const hardEnd =
      typeof nextCueStart === 'number' && nextCueStart > words[0].startMs + 200
        ? nextCueStart - 30
        : maxAudioMs;

    // Measure raw STT timing quality BEFORE stub-repair so burst-collapsed transcripts are caught!
    const rawSpan = Math.max(1, words[words.length - 1].endMs - words[0].startMs);
    let rawChars = 0;
    let rawShort = 0;
    let maxGap = 0;
    for (let k = 0; k < words.length; k++) {
      rawChars += Math.max(1, normalizeWordToken(words[k].text).length);
      if (words[k].endMs - words[k].startMs <= 125) rawShort++;
      if (k + 1 < words.length) {
        const g = words[k + 1].startMs - words[k].endMs;
        if (g > maxGap) maxGap = g;
      }
    }
    const rawCps = rawChars / (rawSpan / 1000);
    if (words.length >= 3) {
      multiWordCues++;
      cpsList.push(rawCps);
      if (rawCps > 22 && rawShort / words.length >= 0.5) burstCues++;
      if (maxGap > 4200 && words.length >= 4 && rawSpan > 5500) hugeJumpCount++;
    }

    // Repair clipped 100ms word END stubs when the singer actually holds the word before the next onset
    for (let k = 0; k < words.length; k++) {
      const w = words[k];
      const dur = w.endMs - w.startMs;
      const chars = Math.max(1, normalizeWordToken(w.text).length);
      const natHold = Math.min(1150, Math.max(200, Math.round((1.5 + chars) * 58)));
      const hasPause = /[,،;؛:.!?؟…—–]+["'”’)\]]*$/.test(String(w.text || ''));
      if (k + 1 < words.length) {
        const nxt = words[k + 1].startMs;
        if (dur <= 145 && nxt - w.startMs > 180) {
          const gap = hasPause ? 110 : 35;
          const targetEnd = Math.min(nxt - gap, w.startMs + natHold);
          if (targetEnd > w.endMs) w.endMs = Math.max(w.startMs + 60, Math.min(nxt, targetEnd));
        } else if (w.endMs > nxt && nxt > w.startMs + 45) {
          w.endMs = nxt;
        }
      } else if (dur <= 160 && hardEnd - w.startMs > 220) {
        const targetEnd = Math.min(hardEnd, w.startMs + Math.min(900, natHold));
        if (targetEnd > w.endMs) w.endMs = targetEnd;
      }
    }

    const lineStart = words[0].startMs;
    const vocalEnd = Math.max(lineStart + 350, words[words.length - 1].endMs);
    const endMs =
      typeof nextCueStart === 'number' && nextCueStart > lineStart + 200
        ? Math.min(Math.max(vocalEnd, nextCueStart - 40), vocalEnd + 280)
        : Math.min(maxAudioMs, vocalEnd + 450);

    return {
      ...cue,
      startMs: lineStart,
      endMs,
      vocalStartMs: lineStart,
      vocalEndMs: vocalEnd,
      words,
      beats: rebuildCueBeatsFromWords(words),
      beatsOrigin: 'syllable',
    };
  });

  cpsList.sort((a, b) => a - b);
  const medianCps = cpsList.length ? Number(cpsList[Math.floor(cpsList.length * 0.5)].toFixed(1)) : 0;
  const burstCueRatio = multiWordCues > 0 ? Number((burstCues / multiWordCues).toFixed(3)) : 0;
  const isCollapsed =
    multiWordCues >= 3 &&
    (burstCueRatio >= 0.35 || medianCps > 24 || (multiWordCues >= 6 && hugeJumpCount / multiWordCues > 0.25));

  return {
    cues: repaired,
    timingQuality: isCollapsed ? 'collapsed' : 'good',
    medianCps,
    burstCueRatio,
    hugeJumpCount,
  };
}

/**
 * Aligns structured cues against `transcriptWords: [{ text, startMs, endMs }]`.
 * Optional `options.trustGuideWindows`: softly biases matches toward existing human-timed
 * line boundaries (`yt-cc` / `lrclib`) so repeated choruses never jump to the wrong chorus!
 * Returns `{ cues, confidence, matchedCount, totalCount, timingQuality, medianCps, burstCueRatio }`.
 */
export function alignCuesToTranscriptWords(cues, transcriptWords, durationSec = 0, options = {}) {
  if (!Array.isArray(cues) || cues.length === 0) {
    return { cues: [], confidence: 0, matchedCount: 0, totalCount: 0, timingQuality: 'empty', medianCps: 0, burstCueRatio: 0 };
  }

  const trustGuideWindows = Boolean(options?.trustGuideWindows);
  const vocalEnvelope = options?.vocalEnvelope || null;
  const refWords = [];
  const cueTokenRanges = [];
  for (let cIdx = 0; cIdx < cues.length; cIdx++) {
    const tokens = tokenizeDisplayWords(cues[cIdx].text);
    const startRef = refWords.length;
    const gStart = Number(cues[cIdx].startMs) || 0;
    const gEnd = Math.max(gStart + 300, Number(cues[cIdx].endMs) || gStart + 2500);
    tokens.forEach((tok, wIdx) => {
      refWords.push({
        cueIdx: cIdx,
        wordIdx: wIdx,
        display: tok,
        norm: normalizeWordToken(tok),
        weight: wordWeight(tok),
        guideStartMs: gStart,
        guideEndMs: gEnd,
      });
    });
    cueTokenRanges.push({ startRef, endRef: refWords.length });
  }

  const hypWords = (transcriptWords || [])
    .map((w) => ({
      text: String(w.text || '').trim(),
      norm: normalizeWordToken(w.text),
      startMs: Math.max(0, Math.round(w.startMs)),
      endMs: Math.max(Math.round(w.startMs) + 40, Math.round(w.endMs)),
    }))
    .filter((w) => w.norm.length > 0 && Number.isFinite(w.startMs));

  const M = refWords.length;
  const N = hypWords.length;

  if (M === 0 || N === 0) {
    return { cues, confidence: 0, matchedCount: 0, totalCount: M, timingQuality: 'empty', medianCps: 0, burstCueRatio: 0 };
  }

  // Global Needleman-Wunsch DP table (flat Float32Array + Uint8Array traceback for speed!)
  const GAP_REF = -1.1; // reference word skipped (missed vocal / ad-lib)
  const GAP_HYP = -0.75; // extra hypothesis word (background vocal / chorus repeat)
  const cols = N + 1;
  const dp = new Float32Array((M + 1) * cols);
  const trace = new Uint8Array((M + 1) * cols); // 1 = diag, 2 = up (skip ref), 3 = left (skip hyp)

  for (let i = 1; i <= M; i++) {
    dp[i * cols] = i * GAP_REF;
    trace[i * cols] = 2;
  }
  for (let j = 1; j <= N; j++) {
    dp[j] = j * GAP_HYP;
    trace[j] = 3;
  }

  for (let i = 1; i <= M; i++) {
    const rw = refWords[i - 1];
    const rn = rw.norm;
    const rowOff = i * cols;
    const prevOff = (i - 1) * cols;
    for (let j = 1; j <= N; j++) {
      const hw = hypWords[j - 1];
      const sim = wordSimilarity(rn, hw.norm);
      let matchScore = sim >= 0.99 ? 3.2 : sim >= 0.72 ? 2.2 * sim : sim >= 0.5 ? 0.45 : -2.2;
      if (trustGuideWindows && sim >= 0.55) {
        const dist =
          hw.startMs < rw.guideStartMs
            ? rw.guideStartMs - hw.startMs
            : hw.startMs > rw.guideEndMs
              ? hw.startMs - rw.guideEndMs
              : 0;
        if (dist <= 3500) matchScore += 0.7;
        else if (dist > 14000) matchScore -= 0.85;
      }

      const diag = dp[prevOff + j - 1] + matchScore;
      const up = dp[prevOff + j] + GAP_REF;
      const left = dp[rowOff + j - 1] + GAP_HYP;

      if (diag >= up && diag >= left) {
        dp[rowOff + j] = diag;
        trace[rowOff + j] = 1;
      } else if (up >= left) {
        dp[rowOff + j] = up;
        trace[rowOff + j] = 2;
      } else {
        dp[rowOff + j] = left;
        trace[rowOff + j] = 3;
      }
    }
  }

  // Traceback
  const matchedHypIdx = new Int32Array(M).fill(-1);
  let i = M;
  let j = N;
  let matchedCount = 0;

  while (i > 0 || j > 0) {
    const dir = trace[i * cols + j];
    if (i > 0 && j > 0 && dir === 1) {
      const sim = wordSimilarity(refWords[i - 1].norm, hypWords[j - 1].norm);
      if (sim >= 0.55) {
        matchedHypIdx[i - 1] = j - 1;
        matchedCount++;
      }
      i--;
      j--;
    } else if (i > 0 && (j === 0 || dir === 2)) {
      i--;
    } else {
      j--;
    }
  }

  const confidence = M > 0 ? Number((matchedCount / M).toFixed(3)) : 0;
  const maxAudioMs = Math.max(
    durationSec > 0 ? Math.round(durationSec * 1000) : 0,
    hypWords[N - 1].endMs + 1000
  );

  // Fill word timings by copying matched anchors and smoothly interpolating unmatched gaps
  const timedWords = new Array(M);
  for (let k = 0; k < M; k++) {
    const hj = matchedHypIdx[k];
    if (hj >= 0) {
      timedWords[k] = {
        startMs: hypWords[hj].startMs,
        endMs: hypWords[hj].endMs,
        matched: true,
      };
    }
  }

  // Collect matched anchor indices
  const anchors = [];
  for (let k = 0; k < M; k++) {
    if (timedWords[k]) anchors.push(k);
  }

  if (anchors.length === 0) {
    return { cues, confidence: 0, matchedCount: 0, totalCount: M };
  }

  // Average ms per weight unit from matched spans for leading/trailing extrapolation
  let msPerWeight = 62;
  if (anchors.length >= 2) {
    const first = anchors[0];
    const last = anchors[anchors.length - 1];
    const spanMs = Math.max(500, timedWords[last].endMs - timedWords[first].startMs);
    let spanW = 0;
    for (let k = first; k <= last; k++) spanW += refWords[k].weight;
    if (spanW > 0) {
      msPerWeight = Math.max(32, Math.min(130, spanMs / spanW));
    }
  }

  // Leading unmatched words before first anchor
  const firstAnchor = anchors[0];
  if (firstAnchor > 0) {
    let totalW = 0;
    for (let k = 0; k < firstAnchor; k++) totalW += refWords[k].weight;
    const needed = Math.min(timedWords[firstAnchor].startMs, Math.round(totalW * msPerWeight));
    let cursor = Math.max(0, timedWords[firstAnchor].startMs - needed);
    for (let k = 0; k < firstAnchor; k++) {
      const dur = Math.max(80, Math.round((refWords[k].weight / totalW) * needed));
      timedWords[k] = {
        startMs: cursor,
        endMs: Math.min(timedWords[firstAnchor].startMs, cursor + dur),
        matched: false,
      };
      cursor = timedWords[k].endMs;
    }
  }

  // Interior unmatched runs between consecutive anchors
  for (let a = 0; a < anchors.length - 1; a++) {
    const leftIdx = anchors[a];
    const rightIdx = anchors[a + 1];
    if (rightIdx - leftIdx <= 1) continue;

    const gapStart = timedWords[leftIdx].endMs;
    const gapEnd = Math.max(gapStart + (rightIdx - leftIdx) * 45, timedWords[rightIdx].startMs);
    const gapMs = gapEnd - gapStart;

    let totalW = 0;
    for (let k = leftIdx + 1; k < rightIdx; k++) totalW += refWords[k].weight;

    // If there is a big instrumental gap (> 5s) with unmatched words,
    // use the real-audio vocal envelope (when available) to anchor them to the active vocal window
    // instead of stretching words across a 20-second silent instrumental solo!
    const naturalMs = totalW * msPerWeight * 1.15;
    let cursor = gapStart;
    let allocMs = gapMs;
    if (gapMs > 5000 && gapMs > naturalMs * 1.8) {
      let anchoredByAudio = false;
      if (vocalEnvelope && vocalEnvelope.vocal && vocalEnvelope.hopMs > 0) {
        const innerStartMs = gapStart + 260;
        const innerEndMs = gapEnd - 260;
        const f0 = Math.max(0, Math.ceil(innerStartMs / vocalEnvelope.hopMs));
        const f1 = Math.min(vocalEnvelope.nFrames - 1, Math.floor(innerEndMs / vocalEnvelope.hopMs));
        if (f1 - f0 >= 25) {
          const thresh = Math.max(
            0.008,
            vocalEnvelope.globalP15 + 0.3 * Math.max(1e-4, vocalEnvelope.globalP85 - vocalEnvelope.globalP15)
          );
          let firstVocal = -1;
          let lastVocal = -1;
          for (let f = f0; f <= f1; f++) {
            if (vocalEnvelope.vocal[f] >= thresh) {
              if (firstVocal === -1) firstVocal = f;
              lastVocal = f;
            }
          }
          if (firstVocal >= 0 && lastVocal > firstVocal + 10) {
            const vStart = Math.max(gapStart, firstVocal * vocalEnvelope.hopMs);
            const vEnd = Math.min(gapEnd, (lastVocal + 1) * vocalEnvelope.hopMs);
            if (vEnd - vStart >= Math.min(naturalMs * 0.45, 900)) {
              cursor = vStart;
              allocMs = vEnd - vStart;
              anchoredByAudio = true;
            }
          }
        }
      }
      if (!anchoredByAudio && gapMs > 6000 && gapMs > naturalMs * 2.4) {
        const sameCueAsLeft = refWords[leftIdx + 1].cueIdx === refWords[leftIdx].cueIdx;
        allocMs = Math.round(naturalMs);
        cursor = sameCueAsLeft ? gapStart : Math.max(gapStart, gapEnd - allocMs);
      }
    }

    for (let k = leftIdx + 1; k < rightIdx; k++) {
      const share = (refWords[k].weight / totalW) * allocMs;
      const wStart = Math.round(cursor);
      const wEnd = Math.min(gapEnd, Math.max(wStart + 45, Math.round(cursor + share)));
      timedWords[k] = { startMs: wStart, endMs: wEnd, matched: false };
      cursor += share;
    }
  }

  // Trailing unmatched words after last anchor
  const lastAnchor = anchors[anchors.length - 1];
  if (lastAnchor < M - 1) {
    let totalW = 0;
    for (let k = lastAnchor + 1; k < M; k++) totalW += refWords[k].weight;
    const avail = Math.max(400, maxAudioMs - timedWords[lastAnchor].endMs);
    const needed = Math.min(avail, Math.round(totalW * msPerWeight));
    let cursor = timedWords[lastAnchor].endMs;
    for (let k = lastAnchor + 1; k < M; k++) {
      const dur = Math.max(80, Math.round((refWords[k].weight / totalW) * needed));
      timedWords[k] = {
        startMs: cursor,
        endMs: Math.min(maxAudioMs, cursor + dur),
        matched: false,
      };
      cursor = timedWords[k].endMs;
    }
  }

  // Reassemble cue objects with exact per-word arrays AND normalized vocal beat curves
  const alignedCues = cues.map((cue, cIdx) => {
    const { startRef, endRef } = cueTokenRanges[cIdx];
    if (endRef <= startRef) return { ...cue };

    const words = [];
    let totalW = 0;
    for (let k = startRef; k < endRef; k++) totalW += refWords[k].weight;
    totalW = totalW || 1;

    const beats = [];
    let cumW = 0;
    for (let k = startRef; k < endRef; k++) {
      const tw = timedWords[k];
      const wStart = tw.startMs;
      const wEnd = Math.max(wStart + 45, tw.endMs);
      words.push({
        text: refWords[k].display,
        index: k - startRef,
        startMs: wStart,
        endMs: wEnd,
        matched: tw.matched,
      });

      const pStart = cumW / totalW;
      cumW += refWords[k].weight;
      const pEnd = cumW / totalW;

      if (beats.length === 0 || wStart > beats[beats.length - 1].timeMs) {
        beats.push({ timeMs: wStart, progress: Number(pStart.toFixed(4)) });
      }
      beats.push({ timeMs: wEnd, progress: Number(pEnd.toFixed(4)) });
    }

    const lineStart = words[0].startMs;
    const lineEnd = Math.max(lineStart + 350, words[words.length - 1].endMs);

    return {
      ...cue,
      startMs: lineStart,
      endMs: lineEnd,
      vocalStartMs: lineStart,
      vocalEndMs: lineEnd,
      words,
      beats,
    };
  });

  // Gently extend cue endMs by up to 280ms breath room without overlapping the next cue
  for (let c = 0; c < alignedCues.length; c++) {
    const cur = alignedCues[c];
    const next = alignedCues[c + 1];
    if (next) {
      const maxEnd = Math.max(cur.vocalEndMs, next.startMs - 40);
      cur.endMs = Math.min(maxEnd, cur.vocalEndMs + 280);
    } else {
      cur.endMs = Math.min(maxAudioMs, cur.vocalEndMs + 450);
    }
  }

  const scored = repairAndScoreWordTimings(alignedCues, durationSec);

  return {
    cues: scored.cues,
    confidence,
    matchedCount,
    totalCount: M,
    timingQuality: scored.timingQuality,
    medianCps: scored.medianCps,
    burstCueRatio: scored.burstCueRatio,
  };
}

/**
 * When a user imports raw audio with NO lyrics pasted, groups word timestamps
 * into clean, singable 2–5 second lyric lines split on vocal pauses.
 */
export function buildCuesFromTranscriptWords(transcriptWords) {
  const clean = (transcriptWords || [])
    .map((w) => ({
      text: String(w.text || '').trim(),
      startMs: Math.max(0, Math.round(w.startMs)),
      endMs: Math.max(Math.round(w.startMs) + 40, Math.round(w.endMs)),
    }))
    .filter((w) => w.text.length > 0);

  if (clean.length === 0) return [];

  const groups = [];
  let bucket = [];

  const flush = () => {
    if (bucket.length === 0) return;
    groups.push(bucket);
    bucket = [];
  };

  for (let i = 0; i < clean.length; i++) {
    const w = clean[i];
    if (bucket.length > 0) {
      const prev = bucket[bucket.length - 1];
      const gap = w.startMs - prev.endMs;
      const lineDur = w.endMs - bucket[0].startMs;
      const endsSentence = /[.!?؟…]$/.test(prev.text);
      const endsClause = /[,،;؛—–]$/.test(prev.text);
      if (
        gap >= 680 ||
        (endsSentence && bucket.length >= 3) ||
        (endsClause && bucket.length >= 6) ||
        bucket.length >= 11 ||
        lineDur >= 5200
      ) {
        flush();
      }
    }
    bucket.push(w);
  }
  flush();

  return groups.map((g, idx) => {
    const words = g.map((w, wi) => ({
      text: w.text,
      index: wi,
      startMs: w.startMs,
      endMs: w.endMs,
      matched: true,
    }));
    const startMs = words[0].startMs;
    const endMs = Math.max(startMs + 350, words[words.length - 1].endMs);
    const totalW = words.reduce((s, w) => s + wordWeight(w.text), 0) || 1;
    let cumW = 0;
    const beats = [];
    for (const w of words) {
      const pStart = cumW / totalW;
      cumW += wordWeight(w.text);
      const pEnd = cumW / totalW;
      if (beats.length === 0 || w.startMs > beats[beats.length - 1].timeMs) {
        beats.push({ timeMs: w.startMs, progress: Number(pStart.toFixed(4)) });
      }
      beats.push({ timeMs: w.endMs, progress: Number(pEnd.toFixed(4)) });
    }
    return {
      id: idx,
      text: words.map((w) => w.text).join(' '),
      section: '',
      sectionShort: '',
      sectionNote: '',
      intensity: 'normal',
      startMs,
      endMs,
      vocalStartMs: startMs,
      vocalEndMs: endMs,
      words,
      beats,
    };
  });
}
