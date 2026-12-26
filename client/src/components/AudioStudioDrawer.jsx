import React, { useEffect, useRef, useState } from 'react';
import {
  Disc3,
  Loader2,
  Mic,
  MicOff,
  Radio,
  RefreshCw,
  Repeat,
  RotateCcw,
  Sliders,
  Sparkles,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import { EQ_BANDS, EQ_PRESETS, MicPitchMonitor } from '../lib/audio-engine.js';
import { formatTime } from '../lib/karaoke.js';

export default function AudioStudioDrawer({
  open,
  song = null,
  hasHtmlAudio,
  stemsStatus = null,
  stemJob = null,
  stemMode = 'original', // 'original' | 'instrumental' | 'vocals'
  stemGuideLevel = 0, // 0..1 guide vocals blend during instrumental mode
  vocalRemoval,
  eqGains,
  eqPreset,
  reverbMix,
  stereoWidth = 1.0,
  loudnessNorm = false,
  crossfadeSec = 0,
  smartSilenceTrim = false,
  pitchSemitones,
  loopA,
  loopB,
  currentSec,
  onClose,
  onStemModeChange = null,
  onStemGuideLevelChange = null,
  onSeparateStems = null,
  onDeleteStems = null,
  onRefreshStemsStatus = null,
  onOpenRecordStudio = null,
  onVocalRemovalChange,
  onEqBandChange,
  onSelectEqPreset,
  onReverbChange,
  onStereoWidthChange = null,
  onLoudnessNormChange = null,
  onCrossfadeChange = null,
  onSmartSilenceTrimChange = null,
  onPitchChange,
  onSetLoopA,
  onSetLoopB,
  onClearLoop,
  onResetAll,
}) {
  const [micOn, setMicOn] = useState(false);
  const [micErr, setMicErr] = useState('');
  const [reading, setReading] = useState({ active: false, label: '—', hz: 0, cents: 0, level: 0 });
  const [practiceStats, setPracticeStats] = useState({
    samples: 0,
    inTune: 0,
    streak: 0,
    bestStreak: 0,
    minHz: 0,
    minLabel: '',
    maxHz: 0,
    maxLabel: '',
  });
  const monitorRef = useRef(null);

  useEffect(() => {
    return () => {
      monitorRef.current?.stop();
    };
  }, []);

  useEffect(() => {
    if (!open && micOn) {
      monitorRef.current?.stop();
      setMicOn(false);
    }
  }, [open, micOn]);

  const toggleMic = async () => {
    setMicErr('');
    if (micOn) {
      monitorRef.current?.stop();
      setMicOn(false);
      setReading({ active: false, label: '—', hz: 0, cents: 0, level: 0 });
      return;
    }
    try {
      if (!monitorRef.current) monitorRef.current = new MicPitchMonitor();
      await monitorRef.current.start((r) => {
        setReading(r);
        if (r?.active && r.hz >= 75 && r.hz <= 1050) {
          const hit = Math.abs(r.cents) <= 18;
          setPracticeStats((prev) => {
            const nextStreak = hit ? prev.streak + 1 : 0;
            return {
              samples: prev.samples + 1,
              inTune: prev.inTune + (hit ? 1 : 0),
              streak: nextStreak,
              bestStreak: Math.max(prev.bestStreak, nextStreak),
              minHz: prev.minHz === 0 || r.hz < prev.minHz ? r.hz : prev.minHz,
              minLabel: prev.minHz === 0 || r.hz < prev.minHz ? r.label : prev.minLabel,
              maxHz: r.hz > prev.maxHz ? r.hz : prev.maxHz,
              maxLabel: r.hz > prev.maxHz ? r.label : prev.maxLabel,
            };
          });
        }
      });
      setMicOn(true);
    } catch (err) {
      setMicErr(err?.message || 'Microphone access denied.');
      setMicOn(false);
    }
  };

  if (!open) return null;

  const centsPct = Math.max(4, Math.min(96, 50 + (reading.cents / 50) * 46));
  const inTune = reading.active && Math.abs(reading.cents) <= 12;

  return (
    <>
      <div className="popover-backdrop" onClick={onClose} />
      <aside className="studio-drawer" role="dialog" aria-label="Audio & Karaoke Studio">
        <div className="drawer-head">
          <div className="drawer-title-row">
            <Sliders size={16} />
            <h3>Karaoke Audio Studio</h3>
          </div>
          <div className="drawer-head-actions">
            <button type="button" className="btn-ghost btn-xs" onClick={onResetAll} title="Reset DSP">
              <RotateCcw size={12} />
              Reset
            </button>
            <button type="button" className="icon-btn" onClick={onClose}>
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="drawer-body">
          {!hasHtmlAudio && (
            <div className="studio-notice">
              AI Stems, Vocal Remover, EQ &amp; Reverb apply to <strong>Suno AI</strong> &amp; <strong>local audio</strong> tracks (attach or download MP3 first). A-B Loop &amp; Mic Pitch Tuner work everywhere!
            </div>
          )}

          {/* True AI Vocal / Instrumental Stems (Optional Local Demucs) */}
          <section className={`studio-card ${!hasHtmlAudio ? 'is-dim' : ''}`}>
            <div className="sc-row-head">
              <span className="sc-label">
                <Disc3 size={13} /> AI Vocal / Instrumental Stems
              </span>
              {song?.stems?.instrumentalUrl ? (
                <span className="mono-val" style={{ color: 'var(--accent)' }}>
                  {stemMode === 'instrumental' ? 'Instrumental' : stemMode === 'vocals' ? 'Vocals Only' : 'Full Mix'}
                </span>
              ) : stemJob?.status === 'running' ? (
                <span className="mono-val">{stemJob.progress || 0}%</span>
              ) : (
                <span className="mono-val">{stemsStatus?.available ? 'Demucs Ready' : 'Optional'}</span>
              )}
            </div>

            {song?.stems?.instrumentalUrl ? (
              <>
                <div className="studio-quick-row">
                  {[
                    { id: 'original', label: 'Full Mix' },
                    { id: 'instrumental', label: 'AI Instrumental' },
                    { id: 'vocals', label: 'AI Vocals' },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={!hasHtmlAudio}
                      className={`chip-mini ${stemMode === opt.id ? 'active' : ''}`}
                      onClick={() => onStemModeChange?.(opt.id)}
                    >
                      {opt.label}
                    </button>
                  ))}
                  {onDeleteStems && (
                    <button
                      type="button"
                      className="chip-mini"
                      onClick={() => onDeleteStems(song.id)}
                      title="Delete cached AI stems to free disk space"
                      style={{ marginLeft: 'auto' }}
                    >
                      <Trash2 size={11} />
                    </button>
                  )}
                </div>
                {stemMode === 'instrumental' && (
                  <div style={{ marginTop: 10 }}>
                    <div className="sc-row-head" style={{ marginBottom: 4 }}>
                      <span className="studio-hint" style={{ margin: 0 }}>Guide Vocals Blend</span>
                      <span className="mono-val">{Math.round(stemGuideLevel * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min="0"
                      max="1"
                      step="0.02"
                      value={stemGuideLevel}
                      disabled={!hasHtmlAudio}
                      onChange={(e) => onStemGuideLevelChange?.(parseFloat(e.target.value))}
                      className="studio-slider"
                    />
                  </div>
                )}
                <p className="studio-hint">
                  True AI-separated stems cached locally ({song.stems.model || 'htdemucs'}). Works with EQ, Reverb &amp; Sing/Record!
                </p>
              </>
            ) : stemJob?.status === 'running' ? (
              <div style={{ marginTop: 6 }}>
                <div className="stem-progress-track">
                  <div className="stem-progress-fill" style={{ width: `${Math.max(6, stemJob.progress || 5)}%` }} />
                </div>
                <p className="studio-hint" style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
                  <Loader2 size={12} className="spin" />
                  <span>{stemJob.message || 'Separating vocals & instrumental…'}</span>
                </p>
              </div>
            ) : stemsStatus?.available ? (
              <>
                <button
                  type="button"
                  className="btn-accent btn-sm full-w"
                  disabled={!hasHtmlAudio || !song?.id}
                  onClick={() => song?.id && onSeparateStems?.(song.id)}
                  style={{ marginTop: 6 }}
                >
                  <Sparkles size={13} />
                  Separate AI Stems (Demucs)
                </button>
                <p className="studio-hint">
                  Splits vocals &amp; clean studio backing locally on your PC and caches them for this song.
                </p>
              </>
            ) : (
              <>
                <p className="studio-hint" style={{ marginTop: 4 }}>
                  Want true studio-grade vocal removal? Install free local <strong>Demucs</strong> once:
                </p>
                <div className="stem-install-cmd">
                  <code>pip install demucs</code>
                  {onRefreshStemsStatus && (
                    <button
                      type="button"
                      className="chip-mini"
                      onClick={onRefreshStemsStatus}
                      title="Re-check if Demucs is installed"
                    >
                      <RefreshCw size={11} /> Re-check
                    </button>
                  )}
                </div>
                <p className="studio-hint">Until then, use the instant Mid/Side Vocal Remover below.</p>
              </>
            )}
          </section>

          {/* Sing & Record Studio Launcher */}
          {onOpenRecordStudio && (
            <section className={`studio-card ${!hasHtmlAudio ? 'is-dim' : ''}`}>
              <div className="sc-row-head">
                <span className="sc-label">
                  <Radio size={13} /> Sing &amp; Record Cover
                </span>
                <button
                  type="button"
                  className="chip-mini active"
                  disabled={!hasHtmlAudio || !song?.id}
                  onClick={() => {
                    onClose?.();
                    onOpenRecordStudio();
                  }}
                >
                  Open Recorder
                </button>
              </div>
              <p className="studio-hint">
                Record your voice over the backing track with automatic mic latency calibration &amp; WAV export.
              </p>
            </section>
          )}

          {/* Mid/Side Vocal Remover */}
          <section className={`studio-card ${!hasHtmlAudio || stemMode !== 'original' ? 'is-dim' : ''}`}>
            <div className="sc-row-head">
              <span className="sc-label">
                <Sparkles size={13} /> Vocal Remover (Mid/Side)
              </span>
              <span className="mono-val">{Math.round(vocalRemoval * 100)}%</span>
            </div>
            <input
              type="range"
              min="0"
              max="1"
              step="0.02"
              value={vocalRemoval}
              disabled={!hasHtmlAudio}
              onChange={(e) => onVocalRemovalChange(parseFloat(e.target.value))}
              className="studio-slider"
            />
            <div className="studio-quick-row">
              {[
                { label: 'Original', v: 0 },
                { label: 'Soft Lead', v: 0.55 },
                { label: 'Karaoke 100%', v: 1 },
              ].map((p) => (
                <button
                  key={p.label}
                  type="button"
                  disabled={!hasHtmlAudio}
                  className={`chip-mini ${Math.abs(vocalRemoval - p.v) < 0.05 ? 'active' : ''}`}
                  onClick={() => onVocalRemovalChange(p.v)}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <p className="studio-hint">Cancels center-panned lead vocals while preserving mono punch below 160Hz. Shortcut: <kbd>V</kbd></p>
          </section>

          {/* 5-Band Graphic EQ */}
          <section className={`studio-card ${!hasHtmlAudio ? 'is-dim' : ''}`}>
            <div className="sc-row-head">
              <span className="sc-label"><Volume2 size={13} /> 5-Band Equalizer</span>
              <span className="mono-val">{EQ_PRESETS[eqPreset]?.label || 'Custom'}</span>
            </div>
            <div className="studio-quick-row" style={{ marginBottom: 12 }}>
              {Object.entries(EQ_PRESETS).map(([id, preset]) => (
                <button
                  key={id}
                  type="button"
                  disabled={!hasHtmlAudio}
                  className={`chip-mini ${eqPreset === id ? 'active' : ''}`}
                  onClick={() => onSelectEqPreset(id)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <div className="eq-grid">
              {EQ_BANDS.map((band, i) => (
                <div key={band.freq} className="eq-col">
                  <span className="eq-db">
                    {eqGains[i] > 0 ? `+${eqGains[i].toFixed(0)}` : eqGains[i].toFixed(0)}
                  </span>
                  <div className="eq-track-wrap">
                    <input
                      type="range"
                      min="-12"
                      max="12"
                      step="0.5"
                      disabled={!hasHtmlAudio}
                      value={eqGains[i] || 0}
                      onChange={(e) => onEqBandChange(i, parseFloat(e.target.value))}
                      className="eq-vslider"
                      aria-label={`${band.label} EQ band`}
                    />
                  </div>
                  <span className="eq-freq">{band.label}</span>
                  <span className="eq-name">{band.name}</span>
                </div>
              ))}
            </div>
          </section>

          {/* Concert Reverb & Key / Pitch */}
          <section className={`studio-card ${!hasHtmlAudio ? 'is-dim' : ''}`}>
            <div className="sc-row-head">
              <span className="sc-label">Stage Reverb / Hall</span>
              <span className="mono-val">{Math.round((reverbMix / 0.65) * 100)}%</span>
            </div>
            <input
              type="range"
              min="0"
              max="0.65"
              step="0.02"
              disabled={!hasHtmlAudio}
              value={reverbMix}
              onChange={(e) => onReverbChange(parseFloat(e.target.value))}
              className="studio-slider"
            />

            <div className="sc-row-head" style={{ marginTop: 14 }}>
              <span className="sc-label">Key / Tape Pitch Shift</span>
              <span className="mono-val">
                {pitchSemitones > 0 ? `+${pitchSemitones}` : pitchSemitones} st
              </span>
            </div>
            <div className="studio-quick-row">
              {[-3, -2, -1, 0, 1, 2, 3].map((st) => (
                <button
                  key={st}
                  type="button"
                  disabled={!hasHtmlAudio}
                  className={`chip-mini ${pitchSemitones === st ? 'active' : ''}`}
                  onClick={() => onPitchChange(st)}
                >
                  {st > 0 ? `+${st}` : st}
                </button>
              ))}
            </div>
            <p className="studio-hint">Shifts pitch and tempo together like classic analog tape.</p>
          </section>

          {/* Mastering: Auto-Level Loudness, Stereo Width & Smooth Track Crossfade */}
          <section className="studio-card">
            <div className="sc-row-head">
              <span className="sc-label">Smart Auto-Level &amp; Spatial Stage</span>
              {onLoudnessNormChange && (
                <button
                  type="button"
                  disabled={!hasHtmlAudio}
                  className={`chip-mini ${loudnessNorm ? 'active' : ''}`}
                  onClick={() => onLoudnessNormChange(!loudnessNorm)}
                >
                  {loudnessNorm ? 'Auto-Level: ON' : 'Auto-Level: OFF'}
                </button>
              )}
            </div>
            {onStereoWidthChange && (
              <div style={{ marginTop: 8 }}>
                <div className="sc-row-head" style={{ marginBottom: 4 }}>
                  <span className="studio-hint" style={{ margin: 0 }}>Stereo Stage Width</span>
                  <span className="mono-val">{Math.round(stereoWidth * 100)}%</span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="1.6"
                  step="0.05"
                  disabled={!hasHtmlAudio}
                  value={stereoWidth}
                  onChange={(e) => onStereoWidthChange(parseFloat(e.target.value))}
                  className="studio-slider"
                />
                <div className="studio-quick-row">
                  {[
                    { label: 'Mono', v: 0 },
                    { label: 'Natural', v: 1.0 },
                    { label: 'Wide Concert', v: 1.45 },
                  ].map((opt) => (
                    <button
                      key={opt.label}
                      type="button"
                      disabled={!hasHtmlAudio}
                      className={`chip-mini ${Math.abs(stereoWidth - opt.v) < 0.06 ? 'active' : ''}`}
                      onClick={() => onStereoWidthChange(opt.v)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {onCrossfadeChange && (
              <div style={{ marginTop: 12 }}>
                <div className="sc-row-head" style={{ marginBottom: 4 }}>
                  <span className="studio-hint" style={{ margin: 0 }}>Smooth Track Transition Fade</span>
                  <span className="mono-val">{crossfadeSec > 0 ? `${crossfadeSec}s` : 'Off'}</span>
                </div>
                <div className="studio-quick-row">
                  {[0, 2, 4, 6].map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      className={`chip-mini ${crossfadeSec === sec ? 'active' : ''}`}
                      onClick={() => onCrossfadeChange(sec)}
                    >
                      {sec === 0 ? 'Off' : `${sec}s Fade`}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {onSmartSilenceTrimChange && (
              <div className="sc-row-head" style={{ marginTop: 12 }}>
                <span className="studio-hint" style={{ margin: 0 }}>
                  Smart Outro Silence Trim (skip dead outro)
                </span>
                <button
                  type="button"
                  className={`chip-mini ${smartSilenceTrim ? 'active' : ''}`}
                  onClick={() => onSmartSilenceTrimChange(!smartSilenceTrim)}
                >
                  {smartSilenceTrim ? 'On' : 'Off'}
                </button>
              </div>
            )}
            <p className="studio-hint">
              Balances loud &amp; quiet tracks cleanly, widens stereo stage, and fades track changes. Settings persist automatically.
            </p>
          </section>

          {/* A-B Loop Practice */}
          <section className="studio-card">
            <div className="sc-row-head">
              <span className="sc-label"><Repeat size={13} /> A–B Practice Loop</span>
              <span className="mono-val">
                {loopA !== null ? formatTime(loopA) : '—'} → {loopB !== null ? formatTime(loopB) : '—'}
              </span>
            </div>
            <div className="studio-quick-row">
              <button
                type="button"
                className={`chip-mini ${loopA !== null ? 'active' : ''}`}
                onClick={() => onSetLoopA(currentSec)}
              >
                Set A ({formatTime(currentSec)})
              </button>
              <button
                type="button"
                className={`chip-mini ${loopB !== null ? 'active' : ''}`}
                onClick={() => onSetLoopB(currentSec)}
                disabled={loopA === null}
              >
                Set B
              </button>
              {(loopA !== null || loopB !== null) && (
                <button type="button" className="chip-mini" onClick={onClearLoop}>
                  Clear Loop
                </button>
              )}
            </div>
            <p className="studio-hint">Shortcuts: <kbd>A</kbd> mark start · <kbd>B</kbd> mark end &amp; repeat chorus.</p>
          </section>

          {/* Local Opt-In Vocal Pitch Monitor */}
          <section className="studio-card">
            <div className="sc-row-head">
              <span className="sc-label"><Mic size={13} /> Live Vocal Pitch Tuner</span>
              <button
                type="button"
                className={`chip-mini ${micOn ? 'active' : ''}`}
                onClick={toggleMic}
              >
                {micOn ? <><MicOff size={12} /> Stop Mic</> : <><Mic size={12} /> Enable Mic</>}
              </button>
            </div>
            {micOn ? (
              <div className="tuner-box">
                <div className={`tuner-note ${inTune ? 'in-tune' : ''}`}>
                  {reading.label}
                  <span className="tuner-hz">{reading.active ? `${reading.hz} Hz` : 'Sing a note…'}</span>
                </div>
                <div className="tuner-meter">
                  <div className="tuner-center" />
                  <div
                    className={`tuner-needle ${inTune ? 'in-tune' : ''}`}
                    style={{ left: `${centsPct}%`, opacity: reading.active ? 1 : 0.25 }}
                  />
                </div>
                <div className="tuner-scale">
                  <span>−50¢</span>
                  <span>{reading.active ? `${reading.cents > 0 ? '+' : ''}${reading.cents}¢` : '100% local'}</span>
                  <span>+50¢</span>
                </div>
                {practiceStats.samples > 0 && (
                  <div className="tuner-score-strip">
                    <span>
                      Pitch Stability:{' '}
                      <strong>{Math.round((practiceStats.inTune / practiceStats.samples) * 100)}%</strong>
                    </span>
                    <span>
                      Streak: <strong>{practiceStats.streak}</strong>
                    </span>
                    {practiceStats.minLabel && practiceStats.maxLabel && (
                      <span>
                        Range: <strong>{practiceStats.minLabel}–{practiceStats.maxLabel}</strong>
                      </span>
                    )}
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      style={{ marginLeft: 'auto' }}
                      onClick={() =>
                        setPracticeStats({
                          samples: 0,
                          inTune: 0,
                          streak: 0,
                          bestStreak: 0,
                          minHz: 0,
                          minLabel: '',
                          maxHz: 0,
                          maxLabel: '',
                        })
                      }
                    >
                      Reset
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <p className="studio-hint">100% local Web Audio pitch detection — zero recording or upload.</p>
            )}
            {micErr && <p className="studio-err">{micErr}</p>}
          </section>
        </div>
      </aside>
    </>
  );
}
