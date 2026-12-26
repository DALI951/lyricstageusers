/**
 * Real-time client-side Audio Vocal-Cadence Analyzer (100% offline, zero API calls).
 *
 * Extracts a 50 Hz (20 ms) center-channel vocal-band (320–3200 Hz) energy & syllable-onset
 * flux envelope from any loaded song's audio URL using Web Audio `decodeAudioData`.
 *
 * For cues that lack verified word timestamps (line-only YouTube captions, LRCLIB, AI line sync,
 * or collapsed STT lines), produces smooth, bounded per-cue `beats` that:
 *   1) Trim dead instrumental intros & trailing silence inside back-to-back subtitle windows.
 *   2) Accelerate during dense syllable bursts (fast rap / double-time) and decelerate during
 *      held notes or mid-line breath pauses.
 */

import { computeSongPace, countSyllables, isNonVocalCueText, tokenizeLines } from './karaoke.js';

const HOP_MS = 20;
const TARGET_SR = 8000;
const _envelopeCache = new Map(); // cacheKey -> Promise<VocalEnvelope | null>
const MAX_CACHE_ENTRIES = 12;

function makeBiquadCoeffs(type, freq, fs, q = 0.7071) {
  const w0 = (2 * Math.PI * freq) / fs;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const alpha = sin / (2 * q);
  const a0 = 1 + alpha;
  if (type === 'highpass') {
    const b0 = (1 + cos) / 2 / a0;
    return { b0, b1: -(1 + cos) / a0, b2: b0, a1: (-2 * cos) / a0, a2: (1 - alpha) / a0 };
  }
  const b0 = (1 - cos) / 2 / a0;
  return { b0, b1: (1 - cos) / a0, b2: b0, a1: (-2 * cos) / a0, a2: (1 - alpha) / a0 };
}

function applyBiquadInPlace(arr, c) {
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < arr.length; i++) {
    const x0 = arr[i];
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    arr[i] = y0;
  }
}

/**
 * Pure DSP core: computes 20ms vocal prominence & onset-flux arrays from downsampled 8 kHz
 * mid & optional side PCM channels. Exported for unit tests and server parity!
 */
export function computeVocalEnvelopeFromChannels(mid8k, side8k = null, sampleRate = TARGET_SR) {
  const n = mid8k.length;
  if (n < 320) return null;

  const mid = new Float32Array(mid8k);
  const hp = makeBiquadCoeffs('highpass', 320, sampleRate);
  const lp = makeBiquadCoeffs('lowpass', 3200, sampleRate);
  applyBiquadInPlace(mid, hp);
  applyBiquadInPlace(mid, lp);

  let side = null;
  if (side8k && side8k.length === n) {
    side = new Float32Array(side8k);
    applyBiquadInPlace(side, hp);
    applyBiquadInPlace(side, lp);
  }

  const hopSamples = Math.max(16, Math.round((sampleRate * HOP_MS) / 1000));
  const nFrames = Math.floor(n / hopSamples);
  if (nFrames < 5) return null;

  const vocal = new Float32Array(nFrames);
  const flux = new Float32Array(nFrames);
  let prevLog = 0;

  for (let f = 0; f < nFrames; f++) {
    const base = f * hopSamples;
    let mSq = 0;
    let sSq = 0;
    for (let k = 0; k < hopSamples; k++) {
      const mv = mid[base + k];
      mSq += mv * mv;
      if (side) {
        const sv = side[base + k];
        sSq += sv * sv;
      }
    }
    const mRms = Math.sqrt(mSq / hopSamples);
    const sRms = side ? Math.sqrt(sSq / hopSamples) : 0;
    // Center-channel vocal prominence: attenuates wide stereo guitars/reverb while preserving mono vocals
    const v = side ? Math.max(mRms * 0.24, mRms - 0.52 * sRms) : mRms;
    vocal[f] = v;
    const lg = Math.log1p(v * 34);
    flux[f] = f > 0 ? Math.max(0, lg - prevLog) : 0;
    prevLog = lg;
  }

  const sorted = Array.from(vocal).sort((a, b) => a - b);
  const globalP15 = sorted[Math.floor(sorted.length * 0.15)] || 0;
  const globalP50 = sorted[Math.floor(sorted.length * 0.5)] || 0;
  const globalP85 = sorted[Math.floor(sorted.length * 0.85)] || 0.01;

  return {
    vocal,
    flux,
    hopMs: HOP_MS,
    nFrames,
    durationMs: nFrames * HOP_MS,
    globalP15,
    globalP50,
    globalP85,
  };
}

/**
 * Computes an adaptive vocal-cadence beat curve `{ vocalStartMs, vocalEndMs, beats }`
 * for one cue window `[startMs, effectiveEndMs]`.
 */
export function buildCueCadenceFromEnvelope(env, cue, nextCueStartMs = null, songPace = null) {
  if (!env || !cue || isNonVocalCueText(cue.text)) return null;

  const startMs = Math.max(0, Math.round(Number(cue.startMs) || 0));
  const rawEndMs = Math.max(startMs + 250, Math.round(Number(cue.endMs) || startMs + 2000));
  const effEndMs =
    typeof nextCueStartMs === 'number' && nextCueStartMs > startMs + 160
      ? Math.min(rawEndMs, Math.round(nextCueStartMs))
      : rawEndMs;

  const cueDurMs = effEndMs - startMs;
  if (cueDurMs < 650 || cueDurMs > 75000) return null;

  const f0 = Math.max(0, Math.floor(startMs / env.hopMs));
  const f1 = Math.min(env.nFrames - 1, Math.ceil(effEndMs / env.hopMs));
  const len = f1 - f0 + 1;
  if (len < 10) return null;

  // 220ms triangular moving average smooths out transient snare/hi-hat percussion hits while preserving vocal phrases
  const vSmooth = new Float32Array(len);
  const flSmooth = new Float32Array(len);
  const halfWin = 5;
  for (let i = 0; i < len; i++) {
    let sv = 0;
    let sfl = 0;
    let sw = 0;
    for (let d = -halfWin; d <= halfWin; d++) {
      const idx = f0 + i + d;
      if (idx >= f0 && idx <= f1) {
        const w = halfWin + 1 - Math.abs(d);
        sv += env.vocal[idx] * w;
        sfl += env.flux[idx] * w;
        sw += w;
      }
    }
    vSmooth[i] = sv / (sw || 1);
    flSmooth[i] = sfl / (sw || 1);
  }

  const vSorted = Array.from(vSmooth).sort((a, b) => a - b);
  const flSorted = Array.from(flSmooth).sort((a, b) => a - b);
  const vLo = Math.min(vSorted[Math.floor(len * 0.12)] || 0, env.globalP15 * 1.35 + 1e-4);
  const vHi = Math.max(vLo + 1e-4, vSorted[Math.floor(len * 0.90)] || env.globalP85);
  const flHi = Math.max(1e-4, flSorted[Math.floor(len * 0.90)] || 0.01);
  const contrast = (vHi - vLo) / Math.max(1e-4, vHi);

  const flatWords = tokenizeLines(cue.text || '').flat();
  const totalSylls = Math.max(
    1,
    flatWords.reduce((s, w) => s + countSyllables(w), 0)
  );
  const msPerSyll = songPace?.msPerSyllable || 215;
  const minVocalFrames = Math.min(
    len - 1,
    Math.max(10, Math.round((totalSylls * msPerSyll * 0.58) / env.hopMs))
  );

  let activeStart = 0;
  let activeEnd = len - 1;

  // Trim dead silent/instrumental tail when vocals clearly drop into the floor
  if (contrast >= 0.22) {
    const tailThresh = vLo + 0.24 * (vHi - vLo);
    let endIdx = len - 1;
    while (endIdx > minVocalFrames && vSmooth[endIdx] < tailThresh) {
      endIdx--;
    }
    const trimmedTailFrames = len - 1 - endIdx;
    if (trimmedTailFrames >= 10) {
      activeEnd = Math.min(len - 1, endIdx + 6); // +120ms natural vocal release
    }
  }

  // Trim leading instrumental silence before vocal entry (capped at 34% so intros don't start color sweep early)
  if (contrast >= 0.24) {
    const headThresh = vLo + 0.19 * (vHi - vLo);
    const maxHeadSkip = Math.min(Math.floor(len * 0.34), Math.max(0, activeEnd - minVocalFrames));
    let startIdx = 0;
    while (startIdx < maxHeadSkip && vSmooth[startIdx] < headThresh) {
      startIdx++;
    }
    if (startIdx >= 8) {
      activeStart = Math.max(0, startIdx - 3);
    }
  }

  // Soft syllable-rate ceiling: if cue window is way longer than realistic singing duration and trailing vocal dips, pull in tail
  const maxNaturalFrames = Math.round((totalSylls * msPerSyll * 1.55 + 450) / env.hopMs);
  if (activeEnd - activeStart > maxNaturalFrames && contrast >= 0.18) {
    const softTailThresh = vLo + 0.34 * (vHi - vLo);
    let endIdx = activeEnd;
    const minCap = Math.min(activeEnd, activeStart + maxNaturalFrames);
    while (endIdx > minCap && vSmooth[endIdx] < softTailThresh) {
      endIdx--;
    }
    if (activeEnd - endIdx >= 10) {
      activeEnd = Math.min(activeEnd, endIdx + 5);
    }
  }

  const activeLen = Math.max(4, activeEnd - activeStart + 1);
  // Vocal-dominant gentle warp: sustained voice guides pacing instead of transient drums racing the sweep!
  const warpStrength = Math.max(0.18, Math.min(0.92, (contrast - 0.12) / 0.45));

  const cum = new Float32Array(activeLen);
  let acc = 0;
  for (let i = 0; i < activeLen; i++) {
    const fi = activeStart + i;
    const nv = Math.max(0, Math.min(1, (vSmooth[fi] - vLo) / (vHi - vLo)));
    const nf = Math.max(0, Math.min(1, flSmooth[fi] / flHi));
    const activity = 0.72 * nv + 0.28 * nf;
    // Balanced rate [0.36x .. 1.60x]: slows genuinely during quiet breath gaps while capping fast drum spikes at 1.60x
    const centered = (activity - 0.42) * 1.45;
    const rate = Math.max(0.36, Math.min(1.60, 1 + centered * warpStrength));
    acc += rate;
    cum[i] = acc;
  }

  const total = acc || 1;
  const vocalStartMs = Math.min(effEndMs - 120, startMs + activeStart * env.hopMs);
  const vocalEndMs = Math.max(vocalStartMs + 140, Math.min(effEndMs, startMs + activeEnd * env.hopMs));

  const targetPoints = Math.min(22, Math.max(6, Math.round(activeLen / 10)));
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

  return {
    vocalStartMs,
    vocalEndMs,
    beats,
    contrast: Number(contrast.toFixed(3)),
  };
}

/**
 * Builds a `Map<cueId, cadence>` for all eligible cues in `song`.
 */
export function buildSongCadenceMap(env, cues, bpm = null) {
  const out = new Map();
  if (!env || !Array.isArray(cues) || cues.length === 0) return out;
  const songPace = computeSongPace(cues, bpm);
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const nextStart = i + 1 < cues.length ? cues[i + 1]?.startMs : null;
    const cad = buildCueCadenceFromEnvelope(env, c, nextStart, songPace);
    if (cad) out.set(c.id, cad);
  }
  return out;
}

/**
 * Fetches & decodes a song's audio URL in the browser and returns its cached 20ms VocalEnvelope.
 * Never throws (returns `null` gracefully if Web Audio is unavailable or fetch is aborted).
 */
export async function analyzeAudioUrlCadence(audioUrl, cacheKey = '') {
  if (!audioUrl || typeof window === 'undefined') return null;
  const key = cacheKey || audioUrl;
  if (_envelopeCache.has(key)) {
    return _envelopeCache.get(key);
  }

  const job = (async () => {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    let ctx = null;
    try {
      const res = await fetch(audioUrl);
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      if (!buf || buf.byteLength < 2048) return null;

      ctx = new AudioCtx();
      const decoded = await ctx.decodeAudioData(buf);
      const sr = decoded.sampleRate || 44100;
      const step = Math.max(1, Math.round(sr / TARGET_SR));
      const effSr = sr / step;
      const outLen = Math.floor(decoded.length / step);
      if (outLen < 320) return null;

      const ch0 = decoded.getChannelData(0);
      const ch1 = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : null;
      const mid = new Float32Array(outLen);
      const side = ch1 ? new Float32Array(outLen) : null;

      for (let i = 0; i < outLen; i++) {
        const base = i * step;
        let mSum = 0;
        let sSum = 0;
        for (let k = 0; k < step; k++) {
          const l = ch0[base + k];
          if (ch1) {
            const r = ch1[base + k];
            mSum += 0.5 * (l + r);
            sSum += 0.5 * (l - r);
          } else {
            mSum += l;
          }
        }
        mid[i] = mSum / step;
        if (side) side[i] = sSum / step;
      }

      return computeVocalEnvelopeFromChannels(mid, side, effSr);
    } catch {
      return null;
    } finally {
      if (ctx) {
        try {
          await ctx.close();
        } catch {
          // ignore
        }
      }
    }
  })();

  if (_envelopeCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = _envelopeCache.keys().next().value;
    if (oldest !== undefined) _envelopeCache.delete(oldest);
  }
  _envelopeCache.set(key, job);
  return job;
}
