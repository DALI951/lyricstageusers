/**
 * Client-side Sing & Record Audio Engine + Mic Latency Calibration.
 * Pure JS 16-bit PCM WAV encoding, transient-based round-trip latency detection,
 * and OfflineAudioContext mixing — 100% local, zero server upload needed.
 */

export const MIC_LATENCY_STORAGE_KEY = 'lyricstage_mic_latency_ms';
export const DEFAULT_MIC_LATENCY_MS = 120;

export function readStoredLatencyMs() {
  try {
    const raw = localStorage.getItem(MIC_LATENCY_STORAGE_KEY);
    if (raw === null) return DEFAULT_MIC_LATENCY_MS;
    const n = Number(raw);
    if (Number.isFinite(n)) return Math.max(-300, Math.min(500, Math.round(n)));
  } catch {
    // ignore storage errors
  }
  return DEFAULT_MIC_LATENCY_MS;
}

export function saveStoredLatencyMs(ms) {
  const clamped = Math.max(-300, Math.min(500, Math.round(Number(ms) || 0)));
  try {
    localStorage.setItem(MIC_LATENCY_STORAGE_KEY, String(clamped));
  } catch {
    // ignore
  }
  return clamped;
}

/**
 * Encodes planar Float32Array channels into a standard 16-bit PCM WAV ArrayBuffer.
 */
export function encodeWavArrayBuffer(channelArrays, sampleRate = 44100) {
  const numChannels = Math.max(1, Math.min(2, channelArrays.length));
  const length = channelArrays[0]?.length || 0;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = length * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < length; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = Math.max(-1, Math.min(1, channelArrays[ch][i] || 0));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }
  return buffer;
}

export function encodeWavFromAudioBuffer(audioBuffer) {
  const channels = [];
  const count = Math.min(2, audioBuffer.numberOfChannels || 1);
  for (let c = 0; c < count; c++) {
    channels.push(audioBuffer.getChannelData(c));
  }
  const ab = encodeWavArrayBuffer(channels, audioBuffer.sampleRate || 44100);
  return new Blob([ab], { type: 'audio/wav' });
}

/**
 * Measures round-trip audio latency in milliseconds by locating the strongest
 * microphone transient peak after each known click time (within [15ms..450ms]).
 */
export function detectClapLatencyMs(samples, sampleRate, clickTimesSec = [0.4, 0.9, 1.4, 1.9]) {
  if (!samples || !samples.length || !sampleRate || !clickTimesSec.length) {
    return { latencyMs: null, peaksFound: 0, measurements: [] };
  }

  // Estimate noise floor using median absolute amplitude
  let absSum = 0;
  const step = Math.max(1, Math.floor(samples.length / 4000));
  let count = 0;
  for (let i = 0; i < samples.length; i += step) {
    absSum += Math.abs(samples[i]);
    count++;
  }
  const avgFloor = count > 0 ? absSum / count : 0.005;
  const threshold = Math.max(0.025, avgFloor * 3.5);

  const minDelaySamples = Math.floor(0.015 * sampleRate);
  const maxDelaySamples = Math.floor(0.45 * sampleRate);
  const measurements = [];

  for (const clickSec of clickTimesSec) {
    const startIdx = Math.floor(clickSec * sampleRate) + minDelaySamples;
    const endIdx = Math.min(samples.length - 1, Math.floor(clickSec * sampleRate) + maxDelaySamples);
    if (startIdx >= endIdx) continue;

    let bestIdx = -1;
    let bestAmp = 0;
    for (let i = startIdx; i <= endIdx; i++) {
      const a = Math.abs(samples[i]);
      if (a > bestAmp) {
        bestAmp = a;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0 && bestAmp >= threshold) {
      // Backtrack slightly from peak to the onset (half-max) for sharper timing
      let onsetIdx = bestIdx;
      const onsetFloor = bestAmp * 0.45;
      const backtrackLimit = Math.max(startIdx, bestIdx - Math.floor(0.012 * sampleRate));
      for (let j = bestIdx; j >= backtrackLimit; j--) {
        if (Math.abs(samples[j]) >= onsetFloor) onsetIdx = j;
      }
      const delayMs = ((onsetIdx / sampleRate) - clickSec) * 1000;
      if (delayMs >= 15 && delayMs <= 450) {
        measurements.push(Math.round(delayMs));
      }
    }
  }

  if (measurements.length === 0) {
    return { latencyMs: null, peaksFound: 0, measurements: [] };
  }
  measurements.sort((a, b) => a - b);
  const mid = Math.floor(measurements.length / 2);
  const median =
    measurements.length % 2 === 1
      ? measurements[mid]
      : Math.round((measurements[mid - 1] + measurements[mid]) / 2);
  return { latencyMs: median, peaksFound: measurements.length, measurements };
}

/**
 * Plays 4 audible 1200 Hz calibration clicks while capturing the mic and
 * computes the hardware round-trip latency automatically.
 */
export async function runAutoLatencyCalibration(onStatus = null) {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) throw new Error('Web Audio API is not supported in this browser.');

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  });

  const ctx = new AC();
  await ctx.resume();

  const clickOffsets = [0.35, 0.85, 1.35, 1.85];
  const totalSec = 2.45;
  const recordedChunks = [];

  try {
    const src = ctx.createMediaStreamSource(stream);
    // ScriptProcessor is universally supported in Electron/Chromium and simplest for raw Float32 capture
    const processor = ctx.createScriptProcessor(2048, 1, 1);
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    processor.onaudioprocess = (ev) => {
      const input = ev.inputBuffer.getChannelData(0);
      recordedChunks.push(new Float32Array(input));
    };

    src.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(ctx.destination);

    onStatus?.('Playing 4 calibration clicks — keep mic near speaker…');

    const baseTime = ctx.currentTime + 0.05;
    for (const offset of clickOffsets) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1250, baseTime + offset);
      gain.gain.setValueAtTime(0.0001, baseTime + offset);
      gain.gain.exponentialRampToValueAtTime(0.75, baseTime + offset + 0.003);
      gain.gain.exponentialRampToValueAtTime(0.0001, baseTime + offset + 0.028);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(baseTime + offset);
      osc.stop(baseTime + offset + 0.032);
    }

    await new Promise((r) => setTimeout(r, Math.round(totalSec * 1000)));

    src.disconnect();
    processor.disconnect();
    silentGain.disconnect();

    const totalLen = recordedChunks.reduce((sum, c) => sum + c.length, 0);
    const merged = new Float32Array(totalLen);
    let pos = 0;
    for (const c of recordedChunks) {
      merged.set(c, pos);
      pos += c.length;
    }

    return detectClapLatencyMs(merged, ctx.sampleRate, clickOffsets);
  } finally {
    stream.getTracks().forEach((t) => t.stop());
    ctx.close().catch(() => {});
  }
}

/**
 * Offline mixes the backing track + latency-aligned recorded vocal buffer into a downloadable WAV Blob.
 */
export async function renderMixedCoverWav({
  backingBuffer,
  vocalBuffer,
  startOffsetSec = 0,
  latencyMs = DEFAULT_MIC_LATENCY_MS,
  backingGain = 0.85,
  vocalGain = 1.0,
  vocalsOnly = false,
}) {
  const sampleRate = backingBuffer?.sampleRate || vocalBuffer?.sampleRate || 44100;
  const shiftSec = (Number(latencyMs) || 0) / 1000;
  const vocalDuration = Math.max(0.1, (vocalBuffer?.duration || 0) - Math.max(0, shiftSec));
  const backingAvail = backingBuffer ? Math.max(0, backingBuffer.duration - startOffsetSec) : 0;
  const outDuration = vocalsOnly
    ? vocalDuration
    : Math.max(vocalDuration, Math.min(backingAvail, vocalDuration + 0.5));

  const frameCount = Math.max(1, Math.ceil(outDuration * sampleRate));
  const offline = new OfflineAudioContext(2, frameCount, sampleRate);

  if (!vocalsOnly && backingBuffer) {
    const bSrc = offline.createBufferSource();
    bSrc.buffer = backingBuffer;
    const bGain = offline.createGain();
    bGain.gain.value = Math.max(0, Math.min(1.5, Number(backingGain) || 0));
    bSrc.connect(bGain);
    bGain.connect(offline.destination);
    bSrc.start(0, Math.max(0, startOffsetSec), outDuration);
  }

  if (vocalBuffer) {
    const vSrc = offline.createBufferSource();
    vSrc.buffer = vocalBuffer;
    const vGain = offline.createGain();
    vGain.gain.value = Math.max(0, Math.min(2.0, Number(vocalGain) || 0));
    vSrc.connect(vGain);
    vGain.connect(offline.destination);
    if (shiftSec >= 0) {
      // Trim the leading round-trip delay from the recorded mic track
      vSrc.start(0, Math.min(vocalBuffer.duration, shiftSec));
    } else {
      // Negative offset delays the vocal track slightly
      vSrc.start(Math.abs(shiftSec), 0);
    }
  }

  const rendered = await offline.startRendering();

  // Gentle peak normalization if mix exceeds 0.98 to avoid harsh digital clipping
  let peak = 0;
  for (let ch = 0; ch < rendered.numberOfChannels; ch++) {
    const data = rendered.getChannelData(ch);
    for (let i = 0; i < data.length; i++) {
      const a = Math.abs(data[i]);
      if (a > peak) peak = a;
    }
  }
  if (peak > 0.98) {
    const scale = 0.95 / peak;
    for (let ch = 0; ch < rendered.numberOfChannels; ch++) {
      const data = rendered.getChannelData(ch);
      for (let i = 0; i < data.length; i++) data[i] *= scale;
    }
  }

  return encodeWavFromAudioBuffer(rendered);
}
