import React, { useEffect, useMemo, useState } from 'react';
import { Download, Film, Loader2, Sparkles, X } from 'lucide-react';
import { api } from '../lib/api.js';
import { formatTime, resolveTrackText } from '../lib/karaoke.js';

const ASPECT_OPTIONS = [
  { id: '9:16', label: '9:16 Vertical', sub: 'Reels / TikTok / Shorts', ratio: '9 / 16' },
  { id: '16:9', label: '16:9 Widescreen', sub: 'YouTube / Desktop', ratio: '16 / 9' },
  { id: '1:1', label: '1:1 Square', sub: 'Instagram / Feed', ratio: '1 / 1' },
];

function labelForTrack(key) {
  if (key === 'original') return 'Original';
  if (key === 'english') return 'English';
  if (key === 'phonetic') return 'Sounds Like';
  if (key === 'none') return 'None';
  if (key.startsWith('lang:')) return key.slice(5).toUpperCase();
  return key;
}

export default function VideoExportModal({
  open,
  song,
  mood,
  primaryTrack = 'original',
  secondaryTrack = 'none',
  loopA = null,
  loopB = null,
  progressEvent = null,
  onClose,
  onNotify = null,
}) {
  const [aspect, setAspect] = useState('9:16');
  const [track, setTrack] = useState(primaryTrack || 'original');
  const [secondary, setSecondary] = useState(secondaryTrack || 'none');
  const [audioSource, setAudioSource] = useState('original');
  const [clipMode, setClipMode] = useState('full'); // 'full' | 'custom'
  const [startSec, setStartSec] = useState(0);
  const [endSec, setEndSec] = useState(30);
  const [ffmpegAvailable, setFfmpegAvailable] = useState(true);
  const [rendering, setRendering] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const durationSec = Math.max(1, Math.round(song?.durationSec || 60));
  const hasInstrumental = Boolean(song?.stems?.instrumentalUrl);
  const hasAudio = Boolean(song?.audioUrl);

  const availableTracks = useMemo(() => {
    const list = ['original'];
    for (const k of Object.keys(song?.tracks || {})) {
      if (song.tracks[k] && Object.keys(song.tracks[k]).length > 0 && !list.includes(k)) {
        list.push(k);
      }
    }
    return list;
  }, [song?.tracks]);

  useEffect(() => {
    if (!open) return;
    setTrack(availableTracks.includes(primaryTrack) ? primaryTrack : 'original');
    setSecondary(
      secondaryTrack && secondaryTrack !== 'none' && availableTracks.includes(secondaryTrack)
        ? secondaryTrack
        : 'none'
    );
    setAudioSource(song?.stems?.instrumentalUrl ? 'instrumental' : 'original');
    setErrorMsg('');
    if (loopA !== null && loopB !== null && loopB > loopA + 1) {
      setStartSec(Math.floor(loopA));
      setEndSec(Math.ceil(loopB));
    } else {
      setStartSec(0);
      setEndSec(Math.min(30, durationSec));
    }
    api
      .getVideoExportStatus()
      .then((res) => setFfmpegAvailable(Boolean(res?.ffmpegAvailable)))
      .catch(() => {});
  }, [open, song?.id, primaryTrack, secondaryTrack, availableTracks, loopA, loopB, durationSec, song?.stems?.instrumentalUrl]);

  if (!open || !song) return null;

  const sampleCue = song.cues?.[Math.min(2, Math.max(0, (song.cues?.length || 1) - 1))] || null;
  const samplePrimary = sampleCue ? resolveTrackText(song, sampleCue, track) : song.title || 'Karaoke Lyrics';
  const sampleSecondary =
    sampleCue && secondary !== 'none' && secondary !== track
      ? resolveTrackText(song, sampleCue, secondary)
      : '';

  const handleRender = async () => {
    setErrorMsg('');
    setRendering(true);
    try {
      const payload = {
        aspect,
        track,
        secondary,
        audioSource,
        ...(clipMode === 'custom'
          ? { trimStartSec: Math.max(0, Number(startSec) || 0), trimEndSec: Math.max(Number(startSec) + 2, Number(endSec) || 30) }
          : {}),
      };
      const { blob, filename } = await api.exportSongVideoBlob(song.id, payload);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 6000);
      onNotify?.(`Exported ${aspect} lyric video (${filename})!`, 'good', 4200);
    } catch (err) {
      setErrorMsg(err?.message || 'Could not render lyric video.');
    } finally {
      setRendering(false);
    }
  };

  const activeAspect = ASPECT_OPTIONS.find((a) => a.id === aspect) || ASPECT_OPTIONS[0];
  const progressPct =
    rendering && progressEvent?.songId === song.id ? progressEvent.progress || 8 : 0;
  const progressText =
    rendering && progressEvent?.songId === song.id && progressEvent.message
      ? progressEvent.message
      : `Rendering ${aspect} MP4 with karaoke wipe…`;

  return (
    <div className="modal-backdrop" onClick={rendering ? undefined : onClose}>
      <div className="modal-card modal-video-export" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-head">
          <div>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Film size={18} />
              Karaoke Lyric Video Studio (MP4)
            </h2>
            <p className="modal-sub">
              Export ready-to-post 9:16 Reels/TikTok or 16:9 YouTube karaoke videos with progressive word wipe
            </p>
          </div>
          <button type="button" className="icon-btn" disabled={rendering} onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        {!hasAudio && (
          <div className="studio-notice" style={{ marginBottom: 12 }}>
            Attach an MP3/WAV or download YouTube audio for this track first to export a video with sound.
          </div>
        )}
        {!ffmpegAvailable && (
          <div className="studio-err" style={{ marginBottom: 12 }}>
            FFmpeg was not detected on this system. Install FFmpeg or run the desktop installer bundle.
          </div>
        )}

        <div className="video-export-layout">
          {/* Left: Options */}
          <div className="video-export-options">
            <div className="studio-card">
              <div className="sc-row-head">
                <span className="sc-label">Aspect Ratio</span>
                <span className="mono-val">{activeAspect.label}</span>
              </div>
              <div className="studio-quick-row">
                {ASPECT_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`chip-mini ${aspect === opt.id ? 'active' : ''}`}
                    onClick={() => setAspect(opt.id)}
                    disabled={rendering}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <p className="studio-hint">{activeAspect.sub} · H.264 MP4 + AAC 192kbps</p>
            </div>

            <div className="studio-card">
              <div className="sc-row-head">
                <span className="sc-label">Lyric Tracks</span>
              </div>
              <div className="video-select-row">
                <label className="video-field">
                  <span>Primary Line</span>
                  <select
                    value={track}
                    disabled={rendering}
                    onChange={(e) => {
                      const nextTrack = e.target.value;
                      setTrack(nextTrack);
                      if (secondary === nextTrack) setSecondary('none');
                    }}
                    className="select-input"
                  >
                    {availableTracks.map((k) => (
                      <option key={k} value={k}>
                        {labelForTrack(k)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="video-field">
                  <span>Second Line (Dual)</span>
                  <select
                    value={secondary}
                    disabled={rendering}
                    onChange={(e) => setSecondary(e.target.value)}
                    className="select-input"
                  >
                    <option value="none">None</option>
                    {availableTracks
                      .filter((k) => k !== track)
                      .map((k) => (
                        <option key={k} value={k}>
                          {labelForTrack(k)}
                        </option>
                      ))}
                  </select>
                </label>
              </div>
            </div>

            <div className="studio-card">
              <div className="sc-row-head">
                <span className="sc-label">Audio &amp; Length</span>
                <span className="mono-val">
                  {clipMode === 'full'
                    ? `Full (${formatTime(durationSec)})`
                    : `${formatTime(startSec)} → ${formatTime(endSec)}`}
                </span>
              </div>
              <div className="studio-quick-row" style={{ marginBottom: 8 }}>
                <button
                  type="button"
                  className={`chip-mini ${audioSource === 'original' ? 'active' : ''}`}
                  onClick={() => setAudioSource('original')}
                  disabled={rendering}
                >
                  Original Audio
                </button>
                <button
                  type="button"
                  className={`chip-mini ${audioSource === 'instrumental' ? 'active' : ''}`}
                  disabled={rendering || !hasInstrumental}
                  onClick={() => setAudioSource('instrumental')}
                  title={hasInstrumental ? 'Use cached Demucs AI Instrumental' : 'Separate AI Stems in Audio Studio first'}
                >
                  <Sparkles size={11} /> AI Instrumental
                </button>
              </div>

              <div className="studio-quick-row">
                <button
                  type="button"
                  className={`chip-mini ${clipMode === 'full' ? 'active' : ''}`}
                  onClick={() => setClipMode('full')}
                  disabled={rendering}
                >
                  Full Song
                </button>
                <button
                  type="button"
                  className={`chip-mini ${clipMode === 'custom' ? 'active' : ''}`}
                  onClick={() => setClipMode('custom')}
                  disabled={rendering}
                >
                  Short Clip
                </button>
                {loopA !== null && loopB !== null && loopB > loopA + 1 && (
                  <button
                    type="button"
                    className="chip-mini"
                    disabled={rendering}
                    onClick={() => {
                      setClipMode('custom');
                      setStartSec(Math.floor(loopA));
                      setEndSec(Math.ceil(loopB));
                    }}
                  >
                    Use A–B Loop
                  </button>
                )}
              </div>

              {clipMode === 'custom' && (
                <div className="video-select-row" style={{ marginTop: 10 }}>
                  <label className="video-field">
                    <span>Start (sec)</span>
                    <input
                      type="number"
                      min="0"
                      max={Math.max(0, durationSec - 2)}
                      value={startSec}
                      disabled={rendering}
                      onChange={(e) => setStartSec(Math.max(0, parseInt(e.target.value, 10) || 0))}
                      className="text-input"
                    />
                  </label>
                  <label className="video-field">
                    <span>End (sec)</span>
                    <input
                      type="number"
                      min={startSec + 2}
                      max={durationSec}
                      value={endSec}
                      disabled={rendering}
                      onChange={(e) => setEndSec(Math.min(durationSec, parseInt(e.target.value, 10) || 30))}
                      className="text-input"
                    />
                  </label>
                </div>
              )}
            </div>
          </div>

          {/* Right: Live Aspect Frame Preview */}
          <div className="video-preview-col">
            <div
              className={`video-preview-frame aspect-${aspect.replace(':', '-')}`}
              style={{
                background: `radial-gradient(circle at 25% 20%, ${mood?.palette?.bgOrb1 || '#ff6eb4'}55, transparent 58%), linear-gradient(155deg, ${mood?.palette?.bgMid || '#241029'}, ${mood?.palette?.bgDeep || '#120814'})`,
              }}
            >
              {song.coverUrl && (
                <img src={song.coverUrl} alt="" className="video-preview-bg" />
              )}
              <div className="video-preview-scrim" />
              <div className="video-preview-header">
                <div className="vp-title">{song.title}</div>
                {song.artist && (
                  <div className="vp-artist" style={{ color: mood?.palette?.accent || '#ffb3db' }}>
                    {song.artist}
                  </div>
                )}
              </div>
              {song.coverUrl && (
                <img src={song.coverUrl} alt="" className="video-preview-art" />
              )}
              <div className="video-preview-lyrics">
                <div className="vp-line" style={{ color: mood?.palette?.lit || '#ffb3db' }}>
                  {samplePrimary}
                </div>
                {sampleSecondary && sampleSecondary !== samplePrimary && (
                  <div className="vp-sub">{sampleSecondary}</div>
                )}
              </div>
            </div>

            {rendering && (
              <div style={{ width: '100%' }}>
                <div className="stem-progress-track">
                  <div className="stem-progress-fill" style={{ width: `${Math.max(8, progressPct)}%` }} />
                </div>
                <p className="studio-hint" style={{ textAlign: 'center', marginTop: 6 }}>
                  {progressText}
                </p>
              </div>
            )}

            {errorMsg && <div className="studio-err">{errorMsg}</div>}

            <button
              type="button"
              className="btn-accent full-w"
              disabled={rendering || !hasAudio || !ffmpegAvailable}
              onClick={handleRender}
            >
              {rendering ? (
                <>
                  <Loader2 size={15} className="spin" />
                  Rendering MP4…
                </>
              ) : (
                <>
                  <Download size={15} />
                  Render &amp; Download {aspect} MP4
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
