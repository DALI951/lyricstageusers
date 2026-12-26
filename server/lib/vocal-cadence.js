/**
 * Server-side Audio Vocal-Cadence Analyzer (FFmpeg PCM -> 20ms center-channel vocal prominence).
 *
 * Used automatically after multimodal line-level AI alignment (`ai-line` / `ai-youtube`) and via
 * `POST /api/songs/:id/audio-cadence` to bake smooth, real-audio vocal cadence `beats` directly
 * onto cues so BOTH PC and synced Android devices follow the singer's real tempo & pauses!
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { findFfmpegBinary } from './youtube-extractor.js';

const execFileAsync = promisify(execFile);
const HOP_MS = 20;
const TARGET_SR = 8000;

const NON_VOCAL_RE =
  /^[\s>♪♫🎵🎶\-–—]*(\[[^\]]+\]|\([^)]*(?:music|instrumental|applause|laughter|silence|cheering|موسيقى)[^)]*\))[\s>♪♫🎵🎶]*$/iu;

function estimateCueSyllables(text) {
  const clean = String(text || '')
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0300-\u036F]/g, '')
    .replace(/[\p{P}\p{S}]/gu, ' ')
    .trim();
  if (!clean) return 1;
  const words = clean.split(/\s+/).filter(Boolean);
  let total = 0;
  for (const w of words) {
    if (/[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(w)) {
      total += w.length;
    } else if (/[\u0590-\u08FF]/.test(w)) {
      const longs = (w.match(/[اويىآأإة]/g) || []).length;
      total += Math.max(1, Math.round(longs * 0.95 + Math.max(0, w.length - longs) * 0.42));
    } else {
      const v = (w.match(/[aeiouyà-öø-ÿāēīōūаеёиоуыэюяαεηιουω]+/gi) || []).length;
      total += Math.max(1, v);
    }
  }
  return Math.max(1, total);
}

/**
 * Decodes local audio file with FFmpeg into 8 kHz stereo 320–3200 Hz bandpassed PCM
 * and extracts a compact 20ms vocal prominence + onset-flux envelope.
 */
export async function extractAudioVocalEnvelope(audioPath) {
  if (!audioPath || !fs.existsSync(audioPath)) return null;
  const ffmpeg = findFfmpegBinary();
  if (!ffmpeg) return null;

  try {
    const { stdout } = await execFileAsync(
      ffmpeg,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        audioPath,
        '-af',
        'highpass=f=320,lowpass=f=3200',
        '-ar',
        String(TARGET_SR),
        '-ac',
        '2',
        '-f',
        's16le',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 96 * 1024 * 1024, timeout: 45000 }
    );
    if (!stdout || stdout.length < 1280) return null;

    const samples = new Int16Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 2));
    const hopSamples = Math.round((TARGET_SR * HOP_MS) / 1000);
    const nFrames = Math.floor(samples.length / 2 / hopSamples);
    if (nFrames < 5) return null;

    const vocal = new Float32Array(nFrames);
    const flux = new Float32Array(nFrames);
    let prevLog = 0;

    for (let f = 0; f < nFrames; f++) {
      let mSq = 0;
      let sSq = 0;
      const base = f * hopSamples * 2;
      for (let k = 0; k < hopSamples; k++) {
        const l = samples[base + k * 2] / 32768;
        const r = samples[base + k * 2 + 1] / 32768;
        const mid = 0.5 * (l + r);
        const side = 0.5 * (l - r);
        mSq += mid * mid;
        sSq += side * side;
      }
      const mRms = Math.sqrt(mSq / hopSamples);
      const sRms = Math.sqrt(sSq / hopSamples);
      const v = Math.max(mRms * 0.24, mRms - 0.52 * sRms);
      vocal[f] = v;
      const lg = Math.log1p(v * 34);
      flux[f] = f > 0 ? Math.max(0, lg - prevLog) : 0;
      prevLog = lg;
    }

    const sorted = Array.from(vocal).sort((a, b) => a - b);
    return {
      vocal,
      flux,
      hopMs: HOP_MS,
      nFrames,
      durationMs: nFrames * HOP_MS,
      globalP15: sorted[Math.floor(sorted.length * 0.15)] || 0,
      globalP50: sorted[Math.floor(sorted.length * 0.5)] || 0,
      globalP85: sorted[Math.floor(sorted.length * 0.85)] || 0.01,
    };
  } catch {
    return null;
  }
}

/**
 * Estimates a uniform global timing offset (in ms) between `cues` and the real audio vocal envelope.
 * Useful when studio-timed database LRC (LRCLIB / NetEase) is paired with a YouTube music video
 * that has a longer/shorter intro or slight trim offset!
 *
 * Positive `offsetMs` means the audio vocals happen LATER than the cue timestamps (cues must shift forward +offsetMs).
 * Negative `offsetMs` means the audio vocals happen EARLIER than the cue timestamps (cues must shift earlier -|offsetMs|).
 */
export function estimateGlobalVocalOffsetMs(
  cues,
  env,
  { maxShiftMs = 4500, stepMs = 40, minCues = 6 } = {}
) {
  const zero = { offsetMs: 0, confidence: 0, peakRatio: 0, applied: false };
  if (!Array.isArray(cues) || !env?.vocal || env.nFrames < 100) return zero;

  const hopMs = env.hopMs || HOP_MS;
  const realCues = cues
    .filter((c) => {
      if (!c || !Number.isFinite(Number(c.startMs))) return false;
      const t = String(c.text || '').trim();
      return Boolean(t && !NON_VOCAL_RE.test(t) && /[\p{L}\p{N}]/u.test(t));
    })
    .map((c) => ({
      startMs: Math.max(0, Math.round(Number(c.startMs))),
      endMs: Math.max(Math.round(Number(c.startMs)) + 300, Math.round(Number(c.endMs) || Number(c.startMs) + 2200)),
    }))
    .sort((a, b) => a.startMs - b.startMs);

  if (realCues.length < minCues) return zero;

  // Build smoothed vocal presence + onset rise signal over the whole song
  const n = env.nFrames;
  const vSmooth = new Float32Array(n);
  const half = 4; // 180ms smoothing
  for (let i = 0; i < n; i++) {
    let s = 0;
    let c = 0;
    for (let d = -half; d <= half; d++) {
      const k = i + d;
      if (k >= 0 && k < n) {
        s += env.vocal[k];
        c++;
      }
    }
    vSmooth[i] = s / (c || 1);
  }
  const vRange = Math.max(1e-4, (env.globalP85 || 0.05) - (env.globalP15 || 0));
  const vNorm = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    vNorm[i] = Math.max(0, Math.min(1.5, (vSmooth[i] - env.globalP15) / vRange));
  }

  // Mark cues that begin after a noticeable pause (strongest onset anchors!)
  const anchors = realCues.map((c, idx) => {
    const prevEnd = idx > 0 ? realCues[idx - 1].endMs : 0;
    const gapBefore = c.startMs - prevEnd;
    return {
      startMs: c.startMs,
      midMs: Math.round(c.startMs + Math.min(1800, (c.endMs - c.startMs) * 0.45)),
      weight: idx === 0 || gapBefore >= 700 ? 1.85 : 1.0,
      hasPauseBefore: idx === 0 || gapBefore >= 500,
    };
  });

  const scoreShift = (shiftMs) => {
    let total = 0;
    let totalW = 0;
    for (const a of anchors) {
      const sMs = a.startMs + shiftMs;
      const mMs = a.midMs + shiftMs;
      const fStart = Math.round(sMs / hopMs);
      const fMid = Math.round(mMs / hopMs);
      if (fStart < 6 || fMid >= n - 6) continue;
      // Right at vocal entry: vocal rises from before (fStart - 5) to after (fStart + 5)
      const before = vNorm[fStart - 5];
      const atStart = vNorm[fStart + 2];
      const inside = vNorm[fMid];
      const rise = Math.max(-0.4, atStart - before);
      const lineScore = a.hasPauseBefore
        ? rise * 1.35 + inside * 0.65 - before * 0.45
        : rise * 0.75 + inside * 0.85;
      total += lineScore * a.weight;
      totalW += a.weight;
    }
    return totalW > 0 ? total / totalW : -999;
  };

  const scores = [];
  let bestShift = 0;
  let bestScore = -Infinity;
  const zeroScore = scoreShift(0);

  for (let sh = -maxShiftMs; sh <= maxShiftMs; sh += stepMs) {
    const sc = scoreShift(sh);
    if (sc > -900) {
      scores.push(sc);
      if (sc > bestScore) {
        bestScore = sc;
        bestShift = sh;
      }
    }
  }

  // Fine 20ms refinement around the best coarse shift
  const fineStart = Math.max(-maxShiftMs, bestShift - stepMs);
  const fineEnd = Math.min(maxShiftMs, bestShift + stepMs);
  for (let sh = fineStart; sh <= fineEnd; sh += 20) {
    const sc = scoreShift(sh);
    if (sc > bestScore) {
      bestScore = sc;
      bestShift = sh;
    }
  }

  if (scores.length < 10) return zero;
  scores.sort((a, b) => a - b);
  const median = scores[Math.floor(scores.length * 0.5)];
  const p80 = scores[Math.floor(scores.length * 0.8)];
  const spread = Math.max(0.015, p80 - median);
  const peakRatio = (bestScore - median) / spread;
  const gainOverZero = bestScore - zeroScore;
  const confidence = Number(Math.max(0, Math.min(1, peakRatio / 3.2)).toFixed(3));

  const applied =
    Math.abs(bestShift) >= 140 &&
    peakRatio >= 1.35 &&
    gainOverZero >= Math.max(0.04, spread * 0.45);

  return {
    offsetMs: applied ? Math.round(bestShift) : 0,
    rawOffsetMs: Math.round(bestShift),
    confidence,
    peakRatio: Number(peakRatio.toFixed(2)),
    applied,
  };
}

/**
 * Uniformly shifts all cue timestamps, vocal bounds, per-word timestamps, and beat curves by `offsetMs`.
 */
export function applyGlobalOffsetToCues(cues, offsetMs, maxAudioMs = 0) {
  const delta = Math.round(Number(offsetMs) || 0);
  if (!Array.isArray(cues) || cues.length === 0 || delta === 0) return cues;
  const clamp = (ms) => {
    const v = Math.max(0, Math.round(ms));
    return maxAudioMs > 0 ? Math.min(maxAudioMs, v) : v;
  };
  return cues.map((c) => {
    const startMs = clamp((Number(c.startMs) || 0) + delta);
    const endMs = Math.max(startMs + 220, clamp((Number(c.endMs) || startMs + 2000) + delta));
    const vocalStartMs =
      typeof c.vocalStartMs === 'number'
        ? Math.max(startMs, Math.min(endMs - 100, clamp(c.vocalStartMs + delta)))
        : startMs;
    const vocalEndMs =
      typeof c.vocalEndMs === 'number'
        ? Math.max(vocalStartMs + 120, Math.min(endMs, clamp(c.vocalEndMs + delta)))
        : endMs;
    const words = Array.isArray(c.words)
      ? c.words.map((w) => {
          const ws = clamp((Number(w.startMs) || 0) + delta);
          const we = Math.max(ws + 40, clamp((Number(w.endMs) || ws + 120) + delta));
          return { ...w, startMs: ws, endMs: we };
        })
      : c.words;
    const beats = Array.isArray(c.beats)
      ? c.beats.map((b) => ({ ...b, timeMs: clamp((Number(b.timeMs) || 0) + delta) }))
      : c.beats;
    return { ...c, startMs, endMs, vocalStartMs, vocalEndMs, words, beats };
  });
}

/**
 * Refines cue timing with real-audio vocal cadence `beats` (only on cues lacking verified
 * per-word timestamps, unless `overwriteExistingBeats: true`).
 * Optionally runs global vocal-onset offset calibration (`autoCalibrateOffset: true`) so studio LRC
 * lyrics line up cleanly with YouTube music video intros/trims!
 */
export async function refineCuesWithAudioCadence(
  cues,
  audioPath,
  {
    overwriteExistingBeats = false,
    autoCalibrateOffset = false,
    maxOffsetShiftMs = 4500,
    env: precomputedEnv = null,
  } = {}
) {
  if (!Array.isArray(cues) || cues.length === 0) {
    return { cues, refinedCount: 0, offsetAppliedMs: 0, offsetConfidence: 0 };
  }
  const env = precomputedEnv || (await extractAudioVocalEnvelope(audioPath));
  if (!env) return { cues, refinedCount: 0, offsetAppliedMs: 0, offsetConfidence: 0 };

  let workingCues = cues;
  let offsetAppliedMs = 0;
  let offsetConfidence = 0;
  if (autoCalibrateOffset) {
    const cal = estimateGlobalVocalOffsetMs(workingCues, env, { maxShiftMs: maxOffsetShiftMs });
    offsetConfidence = cal.confidence;
    if (cal.applied && cal.offsetMs !== 0) {
      workingCues = applyGlobalOffsetToCues(workingCues, cal.offsetMs, env.durationMs);
      offsetAppliedMs = cal.offsetMs;
    }
  }

  // Estimate song median ms/syllable
  const paceSamples = [];
  for (let i = 0; i < workingCues.length; i++) {
    const c = workingCues[i];
    if (!c || NON_VOCAL_RE.test(String(c.text || '').trim())) continue;
    const nextStart = i + 1 < workingCues.length ? workingCues[i + 1]?.startMs : null;
    const effEnd =
      typeof nextStart === 'number' && nextStart > c.startMs + 160
        ? Math.min(c.endMs, nextStart)
        : c.endMs;
    const dur = effEnd - c.startMs;
    if (dur < 350 || dur > 12000) continue;
    const sylls = estimateCueSyllables(c.text);
    if (sylls >= 2) {
      const mps = dur / sylls;
      if (mps >= 65 && mps <= 900) paceSamples.push(mps);
    }
  }
  paceSamples.sort((a, b) => a - b);
  const msPerSyll =
    paceSamples.length >= 3
      ? Math.max(95, Math.min(460, paceSamples[Math.floor(paceSamples.length * 0.5)]))
      : 215;

  let refinedCount = 0;
  const out = workingCues.map((cue, i) => {
    const startMs = Math.max(0, Math.round(Number(cue.startMs) || 0));
    const rawEndMs = Math.max(startMs + 250, Math.round(Number(cue.endMs) || startMs + 2000));
    const nextStart = i + 1 < workingCues.length ? workingCues[i + 1]?.startMs : null;
    const effEndMs =
      typeof nextStart === 'number' && nextStart > startMs + 160
        ? Math.min(rawEndMs, Math.round(nextStart))
        : rawEndMs;

    const hasWords = Array.isArray(cue.words) && cue.words.length > 0;
    const hasBeats = Array.isArray(cue.beats) && cue.beats.length >= 2;
    if (hasWords || (hasBeats && !overwriteExistingBeats) || NON_VOCAL_RE.test(String(cue.text || '').trim())) {
      return effEndMs !== cue.endMs ? { ...cue, endMs: effEndMs } : cue;
    }

    const dur = effEndMs - startMs;
    if (dur < 650 || dur > 75000) {
      return effEndMs !== cue.endMs ? { ...cue, endMs: effEndMs } : cue;
    }

    const f0 = Math.max(0, Math.floor(startMs / env.hopMs));
    const f1 = Math.min(env.nFrames - 1, Math.ceil(effEndMs / env.hopMs));
    const len = f1 - f0 + 1;
    if (len < 10) return cue;

    // 220ms triangular moving average smooths percussion transients while preserving vocal phrases
    const vSmooth = new Float32Array(len);
    const flSmooth = new Float32Array(len);
    const halfWin = 5;
    for (let j = 0; j < len; j++) {
      let sv = 0;
      let sfl = 0;
      let sw = 0;
      for (let d = -halfWin; d <= halfWin; d++) {
        const idx = f0 + j + d;
        if (idx >= f0 && idx <= f1) {
          const w = halfWin + 1 - Math.abs(d);
          sv += env.vocal[idx] * w;
          sfl += env.flux[idx] * w;
          sw += w;
        }
      }
      vSmooth[j] = sv / (sw || 1);
      flSmooth[j] = sfl / (sw || 1);
    }

    const vSorted = Array.from(vSmooth).sort((a, b) => a - b);
    const flSorted = Array.from(flSmooth).sort((a, b) => a - b);
    const vLo = Math.min(vSorted[Math.floor(len * 0.12)] || 0, env.globalP15 * 1.35 + 1e-4);
    const vHi = Math.max(vLo + 1e-4, vSorted[Math.floor(len * 0.90)] || env.globalP85);
    const flHi = Math.max(1e-4, flSorted[Math.floor(len * 0.90)] || 0.01);
    const contrast = (vHi - vLo) / Math.max(1e-4, vHi);

    const sylls = estimateCueSyllables(cue.text);
    const minVocalFrames = Math.min(
      len - 1,
      Math.max(10, Math.round((sylls * msPerSyll * 0.58) / env.hopMs))
    );

    let activeStart = 0;
    let activeEnd = len - 1;

    if (contrast >= 0.22) {
      const tailThresh = vLo + 0.24 * (vHi - vLo);
      let endIdx = len - 1;
      while (endIdx > minVocalFrames && vSmooth[endIdx] < tailThresh) endIdx--;
      if (len - 1 - endIdx >= 10) activeEnd = Math.min(len - 1, endIdx + 6);
    }
    if (contrast >= 0.24) {
      const headThresh = vLo + 0.19 * (vHi - vLo);
      const maxHeadSkip = Math.min(Math.floor(len * 0.34), Math.max(0, activeEnd - minVocalFrames));
      let startIdx = 0;
      while (startIdx < maxHeadSkip && vSmooth[startIdx] < headThresh) startIdx++;
      if (startIdx >= 8) activeStart = Math.max(0, startIdx - 3);
    }

    // Soft syllable-rate ceiling: pull tail in if line window stretches way past singing pace
    const maxNaturalFrames = Math.round((sylls * msPerSyll * 1.55 + 450) / env.hopMs);
    if (activeEnd - activeStart > maxNaturalFrames && contrast >= 0.18) {
      const softTailThresh = vLo + 0.34 * (vHi - vLo);
      let endIdx = activeEnd;
      const minCap = Math.min(activeEnd, activeStart + maxNaturalFrames);
      while (endIdx > minCap && vSmooth[endIdx] < softTailThresh) endIdx--;
      if (activeEnd - endIdx >= 10) activeEnd = Math.min(activeEnd, endIdx + 5);
    }

    const activeLen = Math.max(4, activeEnd - activeStart + 1);
    const warpStrength = Math.max(0.18, Math.min(0.92, (contrast - 0.12) / 0.45));
    const cum = new Float32Array(activeLen);
    let acc = 0;
    for (let j = 0; j < activeLen; j++) {
      const fi = activeStart + j;
      const nv = Math.max(0, Math.min(1, (vSmooth[fi] - vLo) / (vHi - vLo)));
      const nf = Math.max(0, Math.min(1, flSmooth[fi] / flHi));
      const activity = 0.72 * nv + 0.28 * nf;
      const centered = (activity - 0.42) * 1.45;
      const rate = Math.max(0.36, Math.min(1.60, 1 + centered * warpStrength));
      acc += rate;
      cum[j] = acc;
    }

    const total = acc || 1;
    const vocalStartMs = Math.min(effEndMs - 120, startMs + activeStart * env.hopMs);
    const vocalEndMs = Math.max(vocalStartMs + 140, Math.min(effEndMs, startMs + activeEnd * env.hopMs));
    const targetPoints = Math.min(16, Math.max(6, Math.round(activeLen / 12)));
    const beats = [{ timeMs: vocalStartMs, progress: 0 }];
    for (let s = 1; s <= targetPoints; s++) {
      const idx = Math.min(activeLen - 1, Math.round((s * (activeLen - 1)) / targetPoints));
      const t = Math.min(vocalEndMs, startMs + (activeStart + idx) * env.hopMs);
      const p = s === targetPoints ? 1 : Number((cum[idx] / total).toFixed(4));
      const prev = beats[beats.length - 1];
      if (t > prev.timeMs && p > prev.progress + 0.002) {
        beats.push({ timeMs: t, progress: p });
      }
    }
    if (beats.length < 2) {
      beats.push({ timeMs: vocalEndMs, progress: 1 });
    } else {
      beats[beats.length - 1].progress = 1;
      beats[beats.length - 1].timeMs = vocalEndMs;
    }

    refinedCount++;
    return {
      ...cue,
      endMs: effEndMs,
      vocalStartMs,
      vocalEndMs,
      beats,
      beatsOrigin: 'audio-cadence',
    };
  });

  return { cues: out, refinedCount, offsetAppliedMs, offsetConfidence };
}

/**
 * Evaluates YouTube/caption quality against both text structure and optional audio vocal envelope.
 * Classifies captions as `'good'`, `'partial'` (some verses skipped -> fill missed vocal gaps!),
 * or `'poor'` (mostly `[Music]`, severely sparse, hallucinated loop, or <40% vocal coverage -> reject!).
 */
export function evaluateCaptionQuality(cues, env = null, durationSec = 0) {
  if (!Array.isArray(cues) || cues.length === 0) {
    return { quality: 'poor', reason: 'empty', realCount: 0, vocalCoverage: 0, missedGaps: [] };
  }
  const real = cues.filter((c) => {
    const t = String(c?.text || '').trim();
    if (!t || NON_VOCAL_RE.test(t)) return false;
    return /[\p{L}\p{N}]/u.test(t);
  });
  if (real.length === 0) {
    return { quality: 'poor', reason: 'non-vocal-only', realCount: 0, vocalCoverage: 0, missedGaps: [] };
  }
  // Reject captions where more than half of lines are [Music] / [Applause] tags
  if (cues.length >= 4 && real.length / cues.length < 0.45) {
    return { quality: 'poor', reason: 'mostly-music-tags', realCount: real.length, vocalCoverage: 0, missedGaps: [] };
  }
  if (durationSec >= 55 && real.length < 4) {
    return { quality: 'poor', reason: 'too-few-lines', realCount: real.length, vocalCoverage: 0, missedGaps: [] };
  }

  // Detect broken ASR phrase-loop hallucinations (same exact phrase repeated >65% of cues when >=8 lines)
  if (real.length >= 8) {
    const freq = new Map();
    let maxFreq = 0;
    for (const c of real) {
      const k = String(c.text || '').toLowerCase().replace(/\s+/g, ' ').trim();
      const cnt = (freq.get(k) || 0) + 1;
      freq.set(k, cnt);
      if (cnt > maxFreq) maxFreq = cnt;
    }
    if (maxFreq / real.length > 0.65) {
      return { quality: 'poor', reason: 'hallucinated-loop', realCount: real.length, vocalCoverage: 0, missedGaps: [] };
    }
  }

  const effDurSec = Math.max(durationSec || 0, env?.durationMs ? env.durationMs / 1000 : 0);
  if (effDurSec >= 90) {
    const firstStart = Number(real[0].startMs) || 0;
    const lastEnd = Number(real[real.length - 1].endMs) || firstStart;
    const coveredSpanSec = Math.max(0, (lastEnd - firstStart) / 1000);
    if (coveredSpanSec < effDurSec * 0.28 && real.length < 12) {
      return { quality: 'poor', reason: 'sparse-span', realCount: real.length, vocalCoverage: 0.2, missedGaps: [] };
    }
  }

  // When audio vocal envelope is available, measure true vocal coverage & find skipped verses!
  if (env && env.vocal && env.nFrames >= 50) {
    const missedGaps = detectMissedVocalGaps(real, env, effDurSec, {
      minGapMs: 7500,
      minVocalSec: 1.8,
      maxGaps: 6,
    });
    const missedVocalSec = missedGaps.reduce((s, g) => s + (g.vocalSec || 0), 0);
    const coveredSec = real.reduce(
      (s, c) => s + Math.max(0.3, ((Number(c.endMs) || Number(c.startMs) + 2000) - Number(c.startMs)) / 1000),
      0
    );
    const totalEstVocalSec = Math.max(1, coveredSec + missedVocalSec);
    const vocalCoverage = Number((coveredSec / totalEstVocalSec).toFixed(3));
    if (vocalCoverage < 0.42 || (missedGaps.length >= 3 && vocalCoverage < 0.55)) {
      return { quality: 'poor', reason: 'low-vocal-coverage', realCount: real.length, vocalCoverage, missedGaps };
    }
    if (missedGaps.length > 0 && (vocalCoverage < 0.80 || missedVocalSec >= 6)) {
      return { quality: 'partial', reason: 'missed-vocal-gaps', realCount: real.length, vocalCoverage, missedGaps };
    }
    return { quality: 'good', reason: 'verified-audio-coverage', realCount: real.length, vocalCoverage, missedGaps: [] };
  }

  return { quality: 'good', reason: 'structure-ok', realCount: real.length, vocalCoverage: 1, missedGaps: [] };
}

/**
 * Checks whether a caption/lyric cue list is empty, pure `[Music]`/`[Applause]` noise,
 * or severely sparse relative to the song's duration (common with YouTube auto-ASR on music).
 */
export function isSparseOrNonVocalCaptions(cues, durationSec = 0, env = null) {
  const report = evaluateCaptionQuality(cues, env, durationSec);
  return report.quality === 'poor';
}

/**
 * Scans an extracted 20ms vocal prominence envelope against transcribed `cues` to locate
 * uncovered time windows (>= `minGapMs`) where real singing vocals are present in the audio
 * (big skips where lyrics are heard in the song but were missed by transcription!).
 *
 * Returns sorted `[{ startMs, endMs, vocalSec, activeFrac }]` windows ready for targeted
 * segment recovery transcription.
 */
export function detectMissedVocalGaps(
  cues,
  env,
  durationSec = 0,
  {
    minGapMs = 7500,
    minVocalSec = 1.8,
    padMs = 1500,
    maxWindowMs = 60000,
    maxGaps = 6,
  } = {}
) {
  if (!env || !env.vocal || env.nFrames < 50) return [];

  const totalMs = Math.max(
    env.durationMs || 0,
    durationSec > 0 ? Math.round(durationSec * 1000) : 0
  );
  if (totalMs < minGapMs) return [];

  const realCues = (Array.isArray(cues) ? cues : [])
    .filter((c) => c && Number.isFinite(Number(c.startMs)) && !NON_VOCAL_RE.test(String(c.text || '').trim()))
    .map((c) => ({
      startMs: Math.max(0, Math.round(Number(c.startMs))),
      endMs: Math.max(Math.round(Number(c.startMs)) + 300, Math.round(Number(c.endMs) || Number(c.startMs) + 2000)),
    }))
    .sort((a, b) => a.startMs - b.startMs);

  // Merge overlapping/adjacent covered intervals (treat <= 1.2s between lines as covered)
  const covered = [];
  for (const c of realCues) {
    const prev = covered[covered.length - 1];
    if (prev && c.startMs <= prev.endMs + 1200) {
      prev.endMs = Math.max(prev.endMs, c.endMs);
    } else {
      covered.push({ startMs: c.startMs, endMs: c.endMs });
    }
  }

  // Calibrate vocal threshold from existing sung cues when available, blended with global floor
  const sungSamples = [];
  for (const seg of covered) {
    const f0 = Math.max(0, Math.floor(seg.startMs / env.hopMs));
    const f1 = Math.min(env.nFrames - 1, Math.ceil(seg.endMs / env.hopMs));
    for (let f = f0; f <= f1; f += 2) sungSamples.push(env.vocal[f]);
  }
  let vocalThresh = Math.max(
    env.globalP15 + 0.34 * Math.max(1e-4, env.globalP85 - env.globalP15),
    env.globalP50 * 0.92
  );
  if (sungSamples.length >= 40) {
    sungSamples.sort((a, b) => a - b);
    const cueP35 = sungSamples[Math.floor(sungSamples.length * 0.35)] || 0;
    const cueP65 = sungSamples[Math.floor(sungSamples.length * 0.65)] || 0;
    if (cueP65 > env.globalP15 * 1.4) {
      vocalThresh = Math.max(env.globalP15 * 1.35, Math.min(vocalThresh, cueP35 * 0.92));
    }
  }
  vocalThresh = Math.max(0.008, vocalThresh);

  // Build candidate uncovered intervals across [0, totalMs]
  const rawGaps = [];
  let cursor = 0;
  for (const seg of covered) {
    if (seg.startMs - cursor >= minGapMs) {
      rawGaps.push({ startMs: cursor, endMs: seg.startMs });
    }
    cursor = Math.max(cursor, seg.endMs);
  }
  if (totalMs - cursor >= minGapMs) {
    rawGaps.push({ startMs: cursor, endMs: totalMs });
  }

  const missed = [];
  for (const gap of rawGaps) {
    const f0 = Math.max(0, Math.floor(gap.startMs / env.hopMs));
    const f1 = Math.min(env.nFrames - 1, Math.ceil(gap.endMs / env.hopMs));
    const len = f1 - f0 + 1;
    if (len < 30) continue;

    // 180ms moving average to ignore isolated drum hits / snare transients
    let activeFrames = 0;
    let firstActive = -1;
    let lastActive = -1;
    const half = 4;
    for (let f = f0; f <= f1; f++) {
      let sum = 0;
      let cnt = 0;
      for (let d = -half; d <= half; d++) {
        const k = f + d;
        if (k >= f0 && k <= f1) {
          sum += env.vocal[k];
          cnt++;
        }
      }
      if (sum / (cnt || 1) >= vocalThresh) {
        activeFrames++;
        if (firstActive === -1) firstActive = f;
        lastActive = f;
      }
    }

    const vocalSec = (activeFrames * env.hopMs) / 1000;
    const activeFrac = activeFrames / len;
    if (vocalSec < minVocalSec || (activeFrac < 0.16 && vocalSec < 3.6)) continue;

    const spanStart = Math.max(gap.startMs, Math.max(0, firstActive * env.hopMs - padMs));
    const spanEnd = Math.min(gap.endMs, Math.min(totalMs, lastActive * env.hopMs + padMs));
    if (spanEnd - spanStart < 4000) continue;

    // Split huge uncovered vocal spans (> maxWindowMs) into clean overlapping chunks
    if (spanEnd - spanStart > maxWindowMs) {
      const step = maxWindowMs - 4000;
      for (let s = spanStart; s < spanEnd; s += step) {
        const e = Math.min(spanEnd, s + maxWindowMs);
        missed.push({
          startMs: s,
          endMs: e,
          vocalSec: Number(vocalSec.toFixed(1)),
          activeFrac: Number(activeFrac.toFixed(2)),
        });
        if (e >= spanEnd) break;
      }
    } else {
      missed.push({
        startMs: spanStart,
        endMs: spanEnd,
        vocalSec: Number(vocalSec.toFixed(1)),
        activeFrac: Number(activeFrac.toFixed(2)),
      });
    }
  }

  // Prioritize the largest vocal gaps if more than maxGaps
  if (missed.length > maxGaps) {
    missed.sort((a, b) => b.vocalSec - a.vocalSec);
    return missed.slice(0, maxGaps).sort((a, b) => a.startMs - b.startMs);
  }
  return missed.sort((a, b) => a.startMs - b.startMs);
}
