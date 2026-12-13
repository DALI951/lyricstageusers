import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Download,
  Loader2,
  Mic,
  Play,
  Radio,
  RotateCcw,
  Square,
  Volume2,
  X,
} from 'lucide-react';
import { findActiveCueIndex, formatTime, resolveTrackText } from '../lib/karaoke.js';
import {
  readStoredLatencyMs,
  renderMixedCoverWav,
  runAutoLatencyCalibration,
  saveStoredLatencyMs,
} from '../lib/recorder.js';

export default function RecordStudioModal({
  open,
  song,
  primaryTrack = 'original',
  secondaryTrack = 'none',
  initialStartSec = 0,
  onClose,
  onNotify = null,
}) {
  const hasInstrumentalStem = Boolean(song?.stems?.instrumentalUrl);
  const [backingMode, setBackingMode] = useState(hasInstrumentalStem ? 'instrumental' : 'original');
  const [latencyMs, setLatencyMs] = useState(() => readStoredLatencyMs());
  const [calibrating, setCalibrating] = useState(false);
  const [calibMsg, setCalibMsg] = useState('');
  const [useCountdown, setUseCountdown] = useState(true);
  const [countdownNum, setCountdownNum] = useState(0);
  const [startFromBeginning, setStartFromBeginning] = useState(true);

  const [status, setStatus] = useState('idle'); // 'idle' | 'loading' | 'countdown' | 'recording' | 'review'
  const [errorMsg, setErrorMsg] = useState('');
  const [micLevel, setMicLevel] = useState(0);
  const [recordElapsedSec, setRecordElapsedSec] = useState(0);
  const [backingPosSec, setBackingPosSec] = useState(0);

  // Review & Mix state + Multi-Take History (keep up to 5 takes to compare!)
  const [takes, setTakes] = useState([]);
  const [activeTakeIdx, setActiveTakeIdx] = useState(0);
  const [vocalGain, setVocalGain] = useState(1.0);
  const [backingGain, setBackingGain] = useState(0.8);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [previewSec, setPreviewSec] = useState(0);
  const [exporting, setExporting] = useState(false);

  const backingBufferRef = useRef(null);
  const vocalBufferRef = useRef(null);
  const recordStartOffsetRef = useRef(0);
  const takeCounterRef = useRef(0);

  // Active recording / preview Web Audio handles
  const recCtxRef = useRef(null);
  const recStreamRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const recChunksRef = useRef([]);
  const recBackingSrcRef = useRef(null);
  const recRafRef = useRef(0);
  const recStartPerfRef = useRef(0);

  const previewCtxRef = useRef(null);
  const previewRafRef = useRef(0);

  useEffect(() => {
    setBackingMode(song?.stems?.instrumentalUrl ? 'instrumental' : 'original');
  }, [song?.id, song?.stems?.instrumentalUrl]);

  const stopPreview = () => {
    cancelAnimationFrame(previewRafRef.current);
    previewRafRef.current = 0;
    if (previewCtxRef.current) {
      previewCtxRef.current.close().catch(() => {});
      previewCtxRef.current = null;
    }
    setPreviewPlaying(false);
  };

  const cleanupRecordingHandles = () => {
    cancelAnimationFrame(recRafRef.current);
    recRafRef.current = 0;
    try {
      recBackingSrcRef.current?.stop();
    } catch {
      // ignore
    }
    recBackingSrcRef.current = null;
    if (recStreamRef.current) {
      recStreamRef.current.getTracks().forEach((t) => t.stop());
      recStreamRef.current = null;
    }
    if (recCtxRef.current) {
      recCtxRef.current.close().catch(() => {});
      recCtxRef.current = null;
    }
    setMicLevel(0);
  };

  useEffect(() => {
    if (!open) {
      stopPreview();
      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      cleanupRecordingHandles();
      setStatus('idle');
      setCountdownNum(0);
      setErrorMsg('');
      setTakes([]);
      setActiveTakeIdx(0);
      takeCounterRef.current = 0;
    }
    return () => {
      stopPreview();
      cleanupRecordingHandles();
    };
  }, [open]);

  const handleLatencyChange = (val) => {
    const saved = saveStoredLatencyMs(val);
    setLatencyMs(saved);
  };

  const handleAutoCalibrate = async () => {
    setErrorMsg('');
    setCalibMsg('');
    setCalibrating(true);
    try {
      const res = await runAutoLatencyCalibration((msg) => setCalibMsg(msg));
      if (res.latencyMs !== null) {
        const saved = saveStoredLatencyMs(res.latencyMs);
        setLatencyMs(saved);
        setCalibMsg(`Detected ${saved} ms (${res.peaksFound}/4 clicks matched).`);
        onNotify?.(`Mic latency calibrated to ${saved} ms`, 'good');
      } else {
        setCalibMsg('Could not hear calibration clicks clearly. Raise speaker volume or adjust slider manually.');
      }
    } catch (err) {
      setErrorMsg(err?.message || 'Microphone permission denied.');
    } finally {
      setCalibrating(false);
    }
  };

  const loadBackingAudioBuffer = async (ctx) => {
    const url =
      backingMode === 'instrumental' && song?.stems?.instrumentalUrl
        ? song.stems.instrumentalUrl
        : song?.audioUrl;
    if (!url) throw new Error('No local audio file attached to this song.');
    const res = await fetch(url);
    if (!res.ok) throw new Error('Could not fetch backing audio.');
    const ab = await res.arrayBuffer();
    return ctx.decodeAudioData(ab);
  };

  const startRecording = async () => {
    setErrorMsg('');
    stopPreview();
    setStatus('loading');
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      await ctx.resume();
      recCtxRef.current = ctx;

      const backingBuffer = await loadBackingAudioBuffer(ctx);
      backingBufferRef.current = backingBuffer;

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      recStreamRef.current = stream;

      const startOffset = startFromBeginning
        ? 0
        : Math.max(0, Math.min(backingBuffer.duration - 1, initialStartSec || 0));
      recordStartOffsetRef.current = startOffset;
      setBackingPosSec(startOffset);

      if (useCountdown) {
        setStatus('countdown');
        for (let n = 3; n >= 1; n--) {
          setCountdownNum(n);
          // Soft countdown beep
          const osc = ctx.createOscillator();
          const g = ctx.createGain();
          osc.frequency.value = n === 1 ? 880 : 660;
          g.gain.setValueAtTime(0.18, ctx.currentTime);
          g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.12);
          osc.connect(g);
          g.connect(ctx.destination);
          osc.start();
          osc.stop(ctx.currentTime + 0.13);
          await new Promise((r) => setTimeout(r, 700));
          if (!recCtxRef.current) return; // modal closed during countdown
        }
        setCountdownNum(0);
      }

      // Live mic level analyser
      const micSrc = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      micSrc.connect(analyser);
      const levelBuf = new Uint8Array(analyser.fftSize);

      // Start MediaRecorder for crisp vocal capture
      recChunksRef.current = [];
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : '';
      const mr = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      mediaRecorderRef.current = mr;

      mr.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recChunksRef.current.push(ev.data);
      };

      mr.onstop = async () => {
        cleanupRecordingHandles();
        try {
          const blob = new Blob(recChunksRef.current, { type: mr.mimeType || 'audio/webm' });
          const ab = await blob.arrayBuffer();
          const decodeCtx = new (window.AudioContext || window.webkitAudioContext)();
          const decoded = await decodeCtx.decodeAudioData(ab);
          decodeCtx.close().catch(() => {});
          vocalBufferRef.current = decoded;
          takeCounterRef.current += 1;
          const takeNum = takeCounterRef.current;
          setTakes((prev) => {
            const next = [
              ...prev.slice(-4),
              {
                id: Date.now(),
                label: `Take ${takeNum}`,
                durationSec: decoded.duration,
                startOffset: recordStartOffsetRef.current,
                buffer: decoded,
              },
            ];
            setActiveTakeIdx(next.length - 1);
            return next;
          });
          setStatus('review');
          setPreviewSec(0);
        } catch (err) {
          setErrorMsg(err?.message || 'Could not decode recorded vocals.');
          setStatus('idle');
        }
      };

      // Play backing track synchronized with recorder start
      const bSrc = ctx.createBufferSource();
      bSrc.buffer = backingBuffer;
      const bGain = ctx.createGain();
      bGain.gain.value = 0.85;
      bSrc.connect(bGain);
      bGain.connect(ctx.destination);
      recBackingSrcRef.current = bSrc;
      bSrc.onended = () => {
        if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
          mediaRecorderRef.current.stop();
        }
      };

      mr.start(150);
      bSrc.start(0, startOffset);
      recStartPerfRef.current = performance.now();
      setStatus('recording');

      const tick = () => {
        if (!recCtxRef.current) return;
        const elapsed = (performance.now() - recStartPerfRef.current) / 1000;
        setRecordElapsedSec(elapsed);
        setBackingPosSec(startOffset + elapsed);

        analyser.getByteTimeDomainData(levelBuf);
        let maxDev = 0;
        for (let i = 0; i < levelBuf.length; i++) {
          const d = Math.abs(levelBuf[i] - 128) / 128;
          if (d > maxDev) maxDev = d;
        }
        setMicLevel(Math.min(1, maxDev * 2.2));
        recRafRef.current = requestAnimationFrame(tick);
      };
      recRafRef.current = requestAnimationFrame(tick);
    } catch (err) {
      cleanupRecordingHandles();
      setErrorMsg(err?.message || 'Could not start recording.');
      setStatus('idle');
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      mediaRecorderRef.current.stop();
    } else {
      cleanupRecordingHandles();
      setStatus('idle');
    }
  };

  const togglePreview = async () => {
    if (previewPlaying) {
      stopPreview();
      return;
    }
    const backingBuffer = backingBufferRef.current;
    const vocalBuffer = vocalBufferRef.current;
    if (!backingBuffer || !vocalBuffer) return;

    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      await ctx.resume();
      previewCtxRef.current = ctx;

      const shiftSec = latencyMs / 1000;
      const takeDur = Math.max(0.2, vocalBuffer.duration - Math.max(0, shiftSec));

      const bSrc = ctx.createBufferSource();
      bSrc.buffer = backingBuffer;
      const bGain = ctx.createGain();
      bGain.gain.value = backingGain;
      bSrc.connect(bGain);
      bGain.connect(ctx.destination);
      bSrc.start(0, recordStartOffsetRef.current, takeDur);

      const vSrc = ctx.createBufferSource();
      vSrc.buffer = vocalBuffer;
      const vGain = ctx.createGain();
      vGain.gain.value = vocalGain;
      vSrc.connect(vGain);
      vGain.connect(ctx.destination);
      if (shiftSec >= 0) {
        vSrc.start(0, Math.min(vocalBuffer.duration, shiftSec));
      } else {
        vSrc.start(Math.abs(shiftSec), 0);
      }

      const startPerf = performance.now();
      setPreviewPlaying(true);
      vSrc.onended = () => stopPreview();

      const tick = () => {
        if (!previewCtxRef.current) return;
        const el = (performance.now() - startPerf) / 1000;
        setPreviewSec(el);
        setBackingPosSec(recordStartOffsetRef.current + el);
        if (el >= takeDur + 0.15) {
          stopPreview();
          return;
        }
        previewRafRef.current = requestAnimationFrame(tick);
      };
      previewRafRef.current = requestAnimationFrame(tick);
    } catch (err) {
      setErrorMsg(err?.message || 'Could not play preview.');
      stopPreview();
    }
  };

  const handleDownloadWav = async (vocalsOnly = false) => {
    if (!backingBufferRef.current || !vocalBufferRef.current) return;
    setExporting(true);
    setErrorMsg('');
    try {
      const blob = await renderMixedCoverWav({
        backingBuffer: backingBufferRef.current,
        vocalBuffer: vocalBufferRef.current,
        startOffsetSec: recordStartOffsetRef.current,
        latencyMs,
        backingGain,
        vocalGain,
        vocalsOnly,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const clean = (song?.title || 'cover').replace(/[<>:"/\\|?*]/g, '').trim();
      a.href = url;
      a.download = `${clean} - ${vocalsOnly ? 'Vocals' : 'LyricStage Cover'}.wav`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      onNotify?.(vocalsOnly ? 'Vocals WAV downloaded!' : 'Mixed Cover WAV downloaded!', 'good');
    } catch (err) {
      setErrorMsg(err?.message || 'Could not export WAV.');
    } finally {
      setExporting(false);
    }
  };

  // Synchronized live karaoke teleprompter during recording & review
  const nowMs = Math.max(0, backingPosSec * 1000 - (song?.syncOffsetMs || 0));
  const { activeIdx, nextIdx } = useMemo(
    () => findActiveCueIndex(song?.cues || [], nowMs),
    [song?.cues, nowMs]
  );
  const cues = song?.cues || [];
  const activeCue = activeIdx >= 0 ? cues[activeIdx] : null;
  const nextCue = nextIdx >= 0 ? cues[nextIdx] : null;
  const activeLineText = activeCue ? resolveTrackText(song, activeCue, primaryTrack) : '';
  const activeSecText =
    activeCue && secondaryTrack && secondaryTrack !== 'none' && secondaryTrack !== primaryTrack
      ? resolveTrackText(song, activeCue, secondaryTrack)
      : '';
  const nextLineText = nextCue ? resolveTrackText(song, nextCue, primaryTrack) : '';

  if (!open || !song) return null;

  return (
    <div className="modal-backdrop" onClick={status === 'recording' ? undefined : onClose}>
      <div className="modal-card modal-record" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-head">
          <div>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Radio size={18} style={{ color: status === 'recording' ? '#fb7185' : 'var(--accent)' }} />
              Sing &amp; Record Studio
            </h2>
            <p className="modal-sub">
              {song.title} {song.artist ? `· ${song.artist}` : ''} — 100% local recording &amp; WAV mixdown
            </p>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={() => {
              stopRecording();
              stopPreview();
              onClose();
            }}
          >
            <X size={18} />
          </button>
        </div>

        {/* Live Synced Teleprompter */}
        <div className={`rec-prompter ${status === 'recording' ? 'is-live' : ''}`}>
          <div className="rec-prompter-meta">
            <span>
              {status === 'recording'
                ? `● REC ${formatTime(recordElapsedSec)}`
                : status === 'countdown'
                  ? `Starting in ${countdownNum}…`
                  : status === 'review'
                    ? `Take ready · ${formatTime(vocalBufferRef.current?.duration || 0)}`
                    : 'Synced Lyrics Teleprompter'}
            </span>
            <span className="mono-val">{formatTime(backingPosSec)}</span>
          </div>

          {status === 'countdown' ? (
            <div className="rec-countdown-big">{countdownNum}</div>
          ) : (
            <div className="rec-prompter-lines">
              <div className="rec-line-active">
                {activeLineText || (status === 'recording' ? '♪ Listen for your cue…' : 'Press Record to sing along with synced lyrics')}
              </div>
              {activeSecText && activeSecText !== activeLineText && (
                <div className="rec-line-sub">{activeSecText}</div>
              )}
              {nextLineText && <div className="rec-line-next">Next: {nextLineText}</div>}
            </div>
          )}

          {status === 'recording' && (
            <div className="rec-level-wrap" aria-label="Microphone level">
              <Mic size={13} />
              <div className="rec-level-track">
                <div className="rec-level-fill" style={{ width: `${Math.round(micLevel * 100)}%` }} />
              </div>
            </div>
          )}
        </div>

        {/* Recording Setup (Idle / Loading) */}
        {(status === 'idle' || status === 'loading') && (
          <div className="rec-controls-grid">
            <div className="studio-card">
              <div className="sc-row-head">
                <span className="sc-label">Backing Track</span>
                <span className="mono-val">
                  {hasInstrumentalStem ? 'AI Stems Available' : 'Full Mix'}
                </span>
              </div>
              <div className="studio-quick-row">
                <button
                  type="button"
                  className={`chip-mini ${backingMode === 'instrumental' ? 'active' : ''}`}
                  disabled={!hasInstrumentalStem}
                  onClick={() => setBackingMode('instrumental')}
                  title={hasInstrumentalStem ? 'Clean Demucs AI Instrumental' : 'Separate AI Stems in Audio Studio first'}
                >
                  AI Instrumental
                </button>
                <button
                  type="button"
                  className={`chip-mini ${backingMode === 'original' ? 'active' : ''}`}
                  onClick={() => setBackingMode('original')}
                >
                  Original Audio
                </button>
              </div>
              <div className="poster-toggles" style={{ marginTop: 10 }}>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={useCountdown}
                    onChange={(e) => setUseCountdown(e.target.checked)}
                  />
                  <span>3-2-1 countdown</span>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={startFromBeginning}
                    onChange={(e) => setStartFromBeginning(e.target.checked)}
                  />
                  <span>
                    {startFromBeginning
                      ? 'Start from 0:00'
                      : `Start from current position (${formatTime(initialStartSec)})`}
                  </span>
                </label>
              </div>
              <p className="studio-hint">Tip: Wear headphones while recording so the backing track doesn&apos;t bleed into your mic.</p>
            </div>

            {/* Mic Latency Calibration */}
            <div className="studio-card">
              <div className="sc-row-head">
                <span className="sc-label">
                  <Activity size={13} /> Mic Latency Calibration
                </span>
                <span className="mono-val">{latencyMs > 0 ? `+${latencyMs}` : latencyMs} ms</span>
              </div>
              <input
                type="range"
                min="-300"
                max="500"
                step="5"
                value={latencyMs}
                onChange={(e) => handleLatencyChange(parseInt(e.target.value, 10))}
                className="studio-slider"
              />
              <div className="studio-quick-row" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="chip-mini"
                  disabled={calibrating}
                  onClick={handleAutoCalibrate}
                >
                  {calibrating ? <><Loader2 size={11} className="spin" /> Calibrating…</> : 'Auto-Calibrate (4 Clicks)'}
                </button>
                <button
                  type="button"
                  className="chip-mini"
                  onClick={() => handleLatencyChange(120)}
                >
                  Default (120 ms)
                </button>
              </div>
              <p className="studio-hint">
                {calibMsg || 'Compensates for speaker + mic round-trip delay. Hold mic near speaker during Auto-Calibrate.'}
              </p>
            </div>
          </div>
        )}

        {/* Review & Mix Controls */}
        {status === 'review' && (
          <div className="studio-card" style={{ marginTop: 12 }}>
            <div className="sc-row-head">
              <span className="sc-label"><Volume2 size={13} /> Mix &amp; Fine-Tune Sync</span>
              <span className="mono-val">
                {previewPlaying ? `${formatTime(previewSec)} playing` : 'Ready to export'}
              </span>
            </div>

            {takes.length > 1 && (
              <div className="studio-quick-row" style={{ marginBottom: 10 }}>
                {takes.map((tk, idx) => (
                  <button
                    key={tk.id}
                    type="button"
                    className={`chip-mini ${activeTakeIdx === idx ? 'active' : ''}`}
                    onClick={() => {
                      stopPreview();
                      setActiveTakeIdx(idx);
                      vocalBufferRef.current = tk.buffer;
                      recordStartOffsetRef.current = tk.startOffset;
                    }}
                  >
                    {tk.label} ({formatTime(tk.durationSec)})
                  </button>
                ))}
              </div>
            )}

            <div className="rec-mix-sliders">
              <div>
                <div className="sc-row-head">
                  <span className="studio-hint" style={{ margin: 0 }}>Your Vocals</span>
                  <span className="mono-val">{Math.round(vocalGain * 100)}%</span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="1.8"
                  step="0.05"
                  value={vocalGain}
                  onChange={(e) => setVocalGain(parseFloat(e.target.value))}
                  className="studio-slider"
                />
              </div>
              <div>
                <div className="sc-row-head">
                  <span className="studio-hint" style={{ margin: 0 }}>Backing Track</span>
                  <span className="mono-val">{Math.round(backingGain * 100)}%</span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="1.3"
                  step="0.05"
                  value={backingGain}
                  onChange={(e) => setBackingGain(parseFloat(e.target.value))}
                  className="studio-slider"
                />
              </div>
              <div>
                <div className="sc-row-head">
                  <span className="studio-hint" style={{ margin: 0 }}>Vocal Sync Alignment (Latency Offset)</span>
                  <span className="mono-val">{latencyMs > 0 ? `+${latencyMs}` : latencyMs} ms</span>
                </div>
                <input
                  type="range"
                  min="-300"
                  max="500"
                  step="5"
                  value={latencyMs}
                  onChange={(e) => handleLatencyChange(parseInt(e.target.value, 10))}
                  className="studio-slider"
                />
              </div>
            </div>
          </div>
        )}

        {errorMsg && <div className="studio-err" style={{ marginTop: 10 }}>{errorMsg}</div>}

        {/* Footer Actions */}
        <div className="modal-actions" style={{ marginTop: 16 }}>
          {status === 'idle' && (
            <button type="button" className="btn-accent full-w" onClick={startRecording}>
              <Mic size={16} />
              Start Recording
            </button>
          )}
          {status === 'loading' && (
            <button type="button" className="btn-accent full-w" disabled>
              <Loader2 size={15} className="spin" />
              Preparing Audio &amp; Microphone…
            </button>
          )}
          {(status === 'recording' || status === 'countdown') && (
            <button
              type="button"
              className="btn-danger full-w"
              onClick={stopRecording}
            >
              <Square size={15} fill="currentColor" />
              Stop Recording
            </button>
          )}
          {status === 'review' && (
            <div className="rec-review-actions">
              <button type="button" className="btn-ghost" onClick={togglePreview}>
                {previewPlaying ? <><Square size={14} /> Stop Preview</> : <><Play size={14} /> Preview Mix</>}
              </button>
              <button
                type="button"
                className="btn-accent"
                disabled={exporting}
                onClick={() => handleDownloadWav(false)}
              >
                {exporting ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                Download Mix (.WAV)
              </button>
              <button
                type="button"
                className="btn-ghost"
                disabled={exporting}
                onClick={() => handleDownloadWav(true)}
              >
                <Download size={14} />
                Vocals Only (.WAV)
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  stopPreview();
                  vocalBufferRef.current = null;
                  setStatus('idle');
                }}
              >
                <RotateCcw size={14} />
                Re-take
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
