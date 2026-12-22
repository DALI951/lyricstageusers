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
 * Refines cue timing with real-audio vocal cadence `beats` (only on cues lacking verified
 * per-word timestamps, unless `overwriteExistingBeats: true`). Also clamps overlapping cues!
 */
export async function refineCuesWithAudioCadence(cues, audioPath, { overwriteExistingBeats = false } = {}) {
  if (!Array.isArray(cues) || cues.length === 0) return { cues, refinedCount: 0 };
  const env = await extractAudioVocalEnvelope(audioPath);
  if (!env) return { cues, refinedCount: 0 };

  // Estimate song median ms/syllable
  const paceSamples = [];
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (!c || NON_VOCAL_RE.test(String(c.text || '').trim())) continue;
    const nextStart = i + 1 < cues.length ? cues[i + 1]?.startMs : null;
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
  const out = cues.map((cue, i) => {
    const startMs = Math.max(0, Math.round(Number(cue.startMs) || 0));
    const rawEndMs = Math.max(startMs + 250, Math.round(Number(cue.endMs) || startMs + 2000));
    const nextStart = i + 1 < cues.length ? cues[i + 1]?.startMs : null;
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

    const vSmooth = new Float32Array(len);
    const flSmooth = new Float32Array(len);
    const halfWin = 3;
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
      if (len - 1 - endIdx >= 12) activeEnd = Math.min(len - 1, endIdx + 6);
    }
    if (contrast >= 0.28) {
      const headThresh = vLo + 0.19 * (vHi - vLo);
      const maxHeadSkip = Math.min(Math.floor(len * 0.28), Math.max(0, activeEnd - minVocalFrames));
      let startIdx = 0;
      while (startIdx < maxHeadSkip && vSmooth[startIdx] < headThresh) startIdx++;
      if (startIdx >= 10) activeStart = Math.max(0, startIdx - 3);
    }

    const activeLen = Math.max(4, activeEnd - activeStart + 1);
    const warpStrength = Math.max(0.22, Math.min(1.0, (contrast - 0.12) / 0.42));
    const cum = new Float32Array(activeLen);
    let acc = 0;
    for (let j = 0; j < activeLen; j++) {
      const fi = activeStart + j;
      const nv = Math.max(0, Math.min(1, (vSmooth[fi] - vLo) / (vHi - vLo)));
      const nf = Math.max(0, Math.min(1, flSmooth[fi] / flHi));
      const activity = 0.42 * nv + 0.58 * nf;
      const centered = (activity - 0.38) * 1.55;
      const rate = Math.max(0.35, Math.min(2.05, 1 + centered * warpStrength));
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

  return { cues: out, refinedCount };
}

/**
 * Checks whether a caption/lyric cue list is empty, pure `[Music]`/`[Applause]` noise,
 * or severely sparse relative to the song's duration (common with YouTube auto-ASR on music).
 */
export function isSparseOrNonVocalCaptions(cues, durationSec = 0) {
  if (!Array.isArray(cues) || cues.length === 0) return true;
  const real = cues.filter((c) => {
    const t = String(c?.text || '').trim();
    if (!t || NON_VOCAL_RE.test(t)) return false;
    return /[\p{L}\p{N}]/u.test(t);
  });
  if (real.length === 0) return true;
  if (durationSec >= 55 && real.length < 4) return true;
  if (durationSec >= 90) {
    const firstStart = Number(real[0].startMs) || 0;
    const lastEnd = Number(real[real.length - 1].endMs) || firstStart;
    const coveredSec = Math.max(0, (lastEnd - firstStart) / 1000);
    if (coveredSec < durationSec * 0.25 && real.length < 10) return true;
  }
  return false;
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
    minGapMs = 10000,
    minVocalSec = 2.2,
    padMs = 1500,
    maxWindowMs = 65000,
    maxGaps = 5,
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
