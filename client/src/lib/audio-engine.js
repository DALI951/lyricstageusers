// LyricStage v2.0 Studio Web Audio Engine:
// - 60fps FFT spectrum & organic BPM fallback
// - Real-time Mid/Side Vocal Remover (with <160Hz mono bass preservation!)
// - 5-Band Graphic Equalizer + 6 curated presets
// - Synthesized stereo Concert Reverb (ConvolverNode, zero external files)
// - Opt-in local Microphone Pitch Tuner (autocorrelation)

export const EQ_BANDS = [
  { freq: 60, label: '60Hz', name: 'Sub', type: 'lowshelf' },
  { freq: 230, label: '230Hz', name: 'Warm', type: 'peaking' },
  { freq: 910, label: '910Hz', name: 'Mid', type: 'peaking' },
  { freq: 3600, label: '3.6k', name: 'Clarity', type: 'peaking' },
  { freq: 12000, label: '12k', name: 'Air', type: 'highshelf' },
];

export const EQ_PRESETS = {
  flat: { label: 'Flat', gains: [0, 0, 0, 0, 0] },
  studio: { label: 'Studio', gains: [2.5, 0.5, -0.5, 2.5, 3.0] },
  bass: { label: 'Bass Boost', gains: [6.5, 3.5, -0.5, 0.5, 1.5] },
  vocal: { label: 'Vocal Clear', gains: [-2.0, -0.5, 3.0, 4.5, 2.0] },
  latenight: { label: 'Late Night', gains: [3.5, 1.5, -1.5, -1.0, -2.5] },
  concert: { label: 'Concert', gains: [4.0, 1.5, -1.0, 3.0, 4.5] },
};

function buildImpulseResponse(ctx, seconds = 2.1, decay = 2.8) {
  const rate = ctx.sampleRate;
  const length = Math.floor(rate * seconds);
  const impulse = ctx.createBuffer(2, length, rate);
  for (let ch = 0; ch < 2; ch++) {
    const data = impulse.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      const env = Math.pow(1 - i / length, decay);
      // Gentle pre-delay fade in for clean studio tail
      const pre = i < rate * 0.015 ? i / (rate * 0.015) : 1;
      data[i] = (Math.random() * 2 - 1) * env * pre * 0.65;
    }
  }
  return impulse;
}

export class AudioReactiveEngine {
  constructor() {
    this.ctx = null;
    this.analyser = null;
    this.source = null;
    this.connectedEl = null;
    this.freqData = null;
    this.bins = new Float32Array(32);
    this.smoothBass = 0;
    this.smoothMid = 0;
    this.smoothEnergy = 0;

    // DSP graph nodes
    this.dryGain = null;
    this.karaokeGain = null;
    this.eqFilters = [];
    this.widthMidGain = null;
    this.widthSideGainL = null;
    this.widthSideGainR = null;
    this.reverbDry = null;
    this.reverbWet = null;
    this.convolver = null;
    this.convolverInput = null;
    this.convolverConnected = false;
    this.compBypassGain = null;
    this.compWetGain = null;
    this.compressor = null;
    this.fadeGain = null;

    // Stored parameters (applied immediately on attach!)
    this.vocalRemoval = 0; // 0..1
    this.eqGains = [0, 0, 0, 0, 0];
    this.stereoWidth = 1.0; // 0 (mono) .. 1 (natural) .. 1.6 (wide stage)
    this.reverbMix = 0; // 0..0.65
    this.loudnessNorm = false; // auto-level dynamics compressor
    this.fadeLevel = 1.0; // smooth crossfade / fade-in gain
  }

  attach(audioEl) {
    if (!audioEl || this.connectedEl === audioEl) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!this.ctx) this.ctx = new AC();
      const ctx = this.ctx;

      this.source = ctx.createMediaElementSource(audioEl);

      // --- Stage 1: Dry vs. Mid/Side Vocal-Removed Parallel Bus ---
      this.dryGain = ctx.createGain();
      this.karaokeGain = ctx.createGain();
      const vocalBusOut = ctx.createGain();

      // Dry path
      this.source.connect(this.dryGain);
      this.dryGain.connect(vocalBusOut);

      // Karaoke path: preserve punchy bass (<160Hz) + cancel center-panned vocals (L - R) on highs (>160Hz)
      const bassLP = ctx.createBiquadFilter();
      bassLP.type = 'lowpass';
      bassLP.frequency.value = 165;
      bassLP.Q.value = 0.7;
      this.source.connect(bassLP);
      bassLP.connect(this.karaokeGain);

      const highsHP = ctx.createBiquadFilter();
      highsHP.type = 'highpass';
      highsHP.frequency.value = 155;
      highsHP.Q.value = 0.7;
      this.source.connect(highsHP);

      const splitter = ctx.createChannelSplitter(2);
      const invR = ctx.createGain();
      invR.gain.value = -1;
      const sideSum = ctx.createGain();
      sideSum.gain.value = 0.92;
      const merger = ctx.createChannelMerger(2);

      highsHP.connect(splitter);
      splitter.connect(sideSum, 0); // +L
      splitter.connect(invR, 1);    // R -> -R
      invR.connect(sideSum);        // L - R (cancels center vocals!)
      sideSum.connect(merger, 0, 0);
      sideSum.connect(merger, 0, 1);
      merger.connect(this.karaokeGain);

      this.karaokeGain.connect(vocalBusOut);

      // --- Stage 2: 5-Band Graphic EQ ---
      let node = vocalBusOut;
      this.eqFilters = EQ_BANDS.map((band, i) => {
        const f = ctx.createBiquadFilter();
        f.type = band.type;
        f.frequency.value = band.freq;
        f.Q.value = band.type === 'peaking' ? 1.15 : 0.7;
        f.gain.value = this.eqGains[i] || 0;
        node.connect(f);
        node = f;
        return f;
      });

      // --- Stage 2b: Stereo Width / Spatial Stage (Mid/Side Matrix — exact bypass at 1.0) ---
      const wSplit = ctx.createChannelSplitter(2);
      const wMerge = ctx.createChannelMerger(2);
      const halfL = ctx.createGain();
      halfL.gain.value = 0.5;
      const halfR = ctx.createGain();
      halfR.gain.value = 0.5;
      const midBus = ctx.createGain();
      const invHalfR = ctx.createGain();
      invHalfR.gain.value = -0.5;
      const sideBus = ctx.createGain();

      node.connect(wSplit);
      wSplit.connect(halfL, 0);
      wSplit.connect(halfR, 1);
      wSplit.connect(invHalfR, 1);
      halfL.connect(midBus);
      halfR.connect(midBus);
      halfL.connect(sideBus);
      invHalfR.connect(sideBus);

      this.widthMidGain = ctx.createGain();
      this.widthSideGainL = ctx.createGain();
      this.widthSideGainR = ctx.createGain();
      midBus.connect(this.widthMidGain);
      sideBus.connect(this.widthSideGainL);
      sideBus.connect(this.widthSideGainR);

      this.widthMidGain.connect(wMerge, 0, 0);
      this.widthMidGain.connect(wMerge, 0, 1);
      this.widthSideGainL.connect(wMerge, 0, 0);
      this.widthSideGainR.connect(wMerge, 0, 1);
      node = wMerge;

      // --- Stage 3: Procedural Stereo Reverb (lazy-connected only when reverbMix > 0 to save CPU!) ---
      this.reverbDry = ctx.createGain();
      this.reverbWet = ctx.createGain();
      this.convolverInput = node;
      this.convolver = null;
      this.convolverConnected = false;

      const postMix = ctx.createGain();
      node.connect(this.reverbDry);
      this.reverbDry.connect(postMix);
      this.reverbWet.connect(postMix);

      // --- Stage 3b: Optional Smart Auto-Level / Loudness Normalizer ---
      this.compressor = ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -20;
      this.compressor.knee.value = 18;
      this.compressor.ratio.value = 4.5;
      this.compressor.attack.value = 0.008;
      this.compressor.release.value = 0.22;

      const compMakeup = ctx.createGain();
      compMakeup.gain.value = 1.45;
      this.compBypassGain = ctx.createGain();
      this.compWetGain = ctx.createGain();
      const normOut = ctx.createGain();

      postMix.connect(this.compBypassGain);
      this.compBypassGain.connect(normOut);
      postMix.connect(this.compressor);
      this.compressor.connect(compMakeup);
      compMakeup.connect(this.compWetGain);
      this.compWetGain.connect(normOut);

      // --- Stage 4: Smooth Fade Gain -> Analyser -> Speakers ---
      this.fadeGain = ctx.createGain();
      this.fadeGain.gain.value = this.fadeLevel;
      normOut.connect(this.fadeGain);

      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.8;
      this.fadeGain.connect(this.analyser);
      this.analyser.connect(ctx.destination);

      this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
      this.connectedEl = audioEl;

      this._syncParams();
    } catch {
      // Fallback to synthetic BPM wave if Web Audio cannot attach
    }
  }

  _syncParams() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const vr = Math.max(0, Math.min(1, this.vocalRemoval));
    if (this.dryGain && this.karaokeGain) {
      this.dryGain.gain.setTargetAtTime(1 - vr * 0.92, now, 0.03);
      this.karaokeGain.gain.setTargetAtTime(vr * 1.08, now, 0.03);
    }
    for (let i = 0; i < this.eqFilters.length; i++) {
      const g = Math.max(-12, Math.min(12, this.eqGains[i] || 0));
      this.eqFilters[i].gain.setTargetAtTime(g, now, 0.03);
    }
    const sw = Math.max(0, Math.min(1.6, Number(this.stereoWidth) ?? 1.0));
    if (this.widthMidGain && this.widthSideGainL && this.widthSideGainR) {
      // Slight gentle mid compensation when widening so perceived level stays consistent
      const midScale = sw > 1 ? 1 / (1 + (sw - 1) * 0.12) : 1;
      this.widthMidGain.gain.setTargetAtTime(midScale, now, 0.03);
      this.widthSideGainL.gain.setTargetAtTime(sw, now, 0.03);
      this.widthSideGainR.gain.setTargetAtTime(-sw, now, 0.03);
    }
    const rm = Math.max(0, Math.min(0.65, this.reverbMix));
    if (this.reverbDry && this.reverbWet) {
      if (rm > 0.005 && !this.convolverConnected && this.convolverInput) {
        try {
          if (!this.convolver) {
            this.convolver = this.ctx.createConvolver();
            this.convolver.buffer = buildImpulseResponse(this.ctx, 2.0, 2.9);
          }
          this.convolverInput.connect(this.convolver);
          this.convolver.connect(this.reverbWet);
          this.convolverConnected = true;
        } catch {
          // ignore
        }
      } else if (rm <= 0.005 && this.convolverConnected && this.convolver) {
        try {
          this.convolverInput?.disconnect(this.convolver);
          this.convolver.disconnect();
          this.convolverConnected = false;
        } catch {
          // ignore
        }
      }
      this.reverbDry.gain.setTargetAtTime(1 - rm * 0.32, now, 0.03);
      this.reverbWet.gain.setTargetAtTime(rm, now, 0.03);
    }
    if (this.compBypassGain && this.compWetGain) {
      this.compBypassGain.gain.setTargetAtTime(this.loudnessNorm ? 0 : 1, now, 0.04);
      this.compWetGain.gain.setTargetAtTime(this.loudnessNorm ? 1 : 0, now, 0.04);
    }
  }

  setVocalRemoval(amount) {
    this.vocalRemoval = Math.max(0, Math.min(1, Number(amount) || 0));
    this._syncParams();
  }

  setEqGains(gains) {
    if (!Array.isArray(gains) || gains.length !== EQ_BANDS.length) return;
    this.eqGains = gains.map((g) => Math.max(-12, Math.min(12, Number(g) || 0)));
    this._syncParams();
  }

  setStereoWidth(width) {
    this.stereoWidth = Math.max(0, Math.min(1.6, Number.isFinite(Number(width)) ? Number(width) : 1.0));
    this._syncParams();
  }

  setReverbMix(mix) {
    this.reverbMix = Math.max(0, Math.min(0.65, Number(mix) || 0));
    this._syncParams();
  }

  setLoudnessNorm(enabled) {
    this.loudnessNorm = Boolean(enabled);
    this._syncParams();
  }

  setFadeGain(level, rampSec = 0) {
    this.fadeLevel = Math.max(0, Math.min(1, Number.isFinite(Number(level)) ? Number(level) : 1));
    if (!this.ctx || !this.fadeGain) return;
    const now = this.ctx.currentTime;
    this.fadeGain.gain.cancelScheduledValues(now);
    if (rampSec > 0.01) {
      this.fadeGain.gain.setValueAtTime(this.fadeGain.gain.value, now);
      this.fadeGain.gain.linearRampToValueAtTime(this.fadeLevel, now + rampSec);
    } else {
      this.fadeGain.gain.setTargetAtTime(this.fadeLevel, now, 0.02);
    }
  }

  hasActiveDsp() {
    return (
      this.vocalRemoval > 0.01 ||
      this.reverbMix > 0.005 ||
      Math.abs(this.stereoWidth - 1.0) > 0.02 ||
      this.loudnessNorm ||
      this.eqGains.some((g) => Math.abs(g) > 0.05)
    );
  }

  resume() {
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  sample({ isPlaying, hasLiveAudio, bpm = 96, timeSec = 0, sectionBoost = 1.0 }) {
    if (isPlaying && hasLiveAudio && this.analyser && this.freqData) {
      this.analyser.getByteFrequencyData(this.freqData);
      let bassSum = 0;
      for (let i = 1; i < 9; i++) bassSum += this.freqData[i];
      const bass = bassSum / (8 * 255);

      let midSum = 0;
      for (let i = 9; i < 38; i++) midSum += this.freqData[i];
      const mid = midSum / (29 * 255);

      let allSum = 0;
      for (let i = 1; i < 64; i++) allSum += this.freqData[i];
      const energy = allSum / (63 * 255);

      this.smoothBass += (bass - this.smoothBass) * 0.26;
      this.smoothMid += (mid - this.smoothMid) * 0.22;
      this.smoothEnergy += (energy - this.smoothEnergy) * 0.2;

      for (let b = 0; b < 32; b++) {
        const idx = Math.min(this.freqData.length - 1, Math.floor(1 + Math.pow(b / 31, 1.45) * 72));
        const target = this.freqData[idx] / 255;
        this.bins[b] += (target - this.bins[b]) * 0.34;
      }

      return {
        bass: this.smoothBass * sectionBoost,
        mid: this.smoothMid * sectionBoost,
        energy: this.smoothEnergy * sectionBoost,
        bins: this.bins,
      };
    }

    const beatHz = (bpm || 96) / 60;
    const t = isPlaying ? timeSec : performance.now() / 1000;
    const activeGain = isPlaying ? 0.44 * sectionBoost : 0.08;
    const beat = Math.pow(0.5 + 0.5 * Math.sin(t * beatHz * Math.PI * 2), 2.2);
    const wave = 0.5 + 0.5 * Math.sin(t * beatHz * Math.PI * 0.5 + 1.1);

    const targetBass = activeGain * (0.35 + 0.65 * beat);
    const targetMid = activeGain * (0.4 + 0.6 * wave);
    this.smoothBass += (targetBass - this.smoothBass) * 0.14;
    this.smoothMid += (targetMid - this.smoothMid) * 0.12;
    this.smoothEnergy += ((targetBass * 0.55 + targetMid * 0.45) - this.smoothEnergy) * 0.12;

    for (let b = 0; b < 32; b++) {
      const center = 1 - Math.abs(b - 15.5) / 16.5;
      const harmonic =
        0.5 +
        0.5 * Math.sin(t * beatHz * 3.1 + b * 0.52) * Math.cos(t * 1.4 - b * 0.23);
      const target = Math.max(0.03, activeGain * (0.28 + 0.72 * center) * (0.42 + 0.58 * harmonic));
      this.bins[b] += (target - this.bins[b]) * 0.18;
    }

    return {
      bass: this.smoothBass,
      mid: this.smoothMid,
      energy: this.smoothEnergy,
      bins: this.bins,
    };
  }
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function autoCorrelate(buf, sampleRate) {
  let rms = 0;
  for (let i = 0; i < buf.length; i++) rms += buf[i] * buf[i];
  rms = Math.sqrt(rms / buf.length);
  if (rms < 0.015) return { hz: -1, rms };

  const minLag = Math.floor(sampleRate / 1000); // ~B5
  const maxLag = Math.min(buf.length >> 1, Math.floor(sampleRate / 70)); // ~C#2
  let bestLag = -1;
  let bestCorr = 0;

  for (let lag = minLag; lag < maxLag; lag++) {
    let sum = 0;
    for (let i = 0; i < maxLag; i++) {
      sum += buf[i] * buf[i + lag];
    }
    if (sum > bestCorr) {
      bestCorr = sum;
      bestLag = lag;
    }
  }
  if (bestLag <= 0) return { hz: -1, rms };
  return { hz: sampleRate / bestLag, rms };
}

/**
 * 100% local opt-in microphone vocal pitch monitor — never uploads or records audio.
 */
export class MicPitchMonitor {
  constructor() {
    this.stream = null;
    this.ctx = null;
    this.analyser = null;
    this.buf = null;
    this.raf = 0;
  }

  async start(onReading) {
    this.stop();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
    });
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    src.connect(analyser);

    this.stream = stream;
    this.ctx = ctx;
    this.analyser = analyser;
    this.buf = new Float32Array(analyser.fftSize);

    let lastEmit = 0;
    const tick = (now) => {
      if (!this.analyser) return;
      if (now - lastEmit >= 75) {
        lastEmit = now;
        this.analyser.getFloatTimeDomainData(this.buf);
        const { hz, rms } = autoCorrelate(this.buf, this.ctx.sampleRate);
        if (hz > 65 && hz < 1100) {
          const midiFloat = 69 + 12 * Math.log2(hz / 440);
          const midi = Math.round(midiFloat);
          const cents = Math.round((midiFloat - midi) * 100);
          const note = NOTE_NAMES[((midi % 12) + 12) % 12];
          const octave = Math.floor(midi / 12) - 1;
          onReading({ active: true, hz: Math.round(hz), note, octave, label: `${note}${octave}`, cents, level: Math.min(1, rms * 6) });
        } else {
          onReading({ active: false, hz: 0, note: '—', octave: '', label: '—', cents: 0, level: Math.min(1, rms * 6) });
        }
      }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  stop() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.analyser = null;
  }
}
