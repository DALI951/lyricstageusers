import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, Check, Copy, Download, Image as ImageIcon, X } from 'lucide-react';
import { resolveTrackText } from '../lib/karaoke.js';
import { POSTER_FORMATS, POSTER_STYLES, renderLyricPoster } from '../lib/poster-export.js';

const RTL_RE = /[\u0591-\u07FF\uFB1D-\uFDFD\uFE70-\uFEFC]/;

export default function PosterModal({
  open,
  song,
  mood,
  activeIdx,
  primaryTrack,
  secondaryTrack,
  initialSelectedIds = null,
  onClose,
}) {
  const cues = useMemo(() => song?.cues || [], [song?.cues]);
  const [selectedIds, setSelectedIds] = useState([]);
  const [format, setFormat] = useState('portrait');
  const [cardStyle, setCardStyle] = useState('glow');
  const [showSecondary, setShowSecondary] = useState(true);
  const [showMoodBadge, setShowMoodBadge] = useState(true);
  const [copiedImg, setCopiedImg] = useState(false);
  const [copyErr, setCopyErr] = useState(false);
  const canvasRef = useRef(null);

  useEffect(() => {
    if (!open || !cues.length) return;
    if (Array.isArray(initialSelectedIds) && initialSelectedIds.length > 0) {
      setSelectedIds(initialSelectedIds.slice(0, 4));
      return;
    }
    const start = Math.max(0, Math.min(cues.length - 1, activeIdx >= 0 ? activeIdx : 0));
    const init = cues.slice(start, start + Math.min(2, cues.length - start)).map((c) => c.id);
    setSelectedIds(init);
  }, [open, song?.id, activeIdx, cues, initialSelectedIds]);

  const selectedLines = useMemo(() => {
    const idSet = new Set(selectedIds);
    const chosen = cues.filter((c) => idSet.has(c.id)).slice(0, 4);
    const fallbackSec = secondaryTrack && secondaryTrack !== 'none'
      ? secondaryTrack
      : primaryTrack === 'original'
        ? (song?.tracks?.english ? 'english' : song?.tracks?.phonetic ? 'phonetic' : 'none')
        : 'original';

    return chosen.map((c) => {
      const primary = resolveTrackText(song, c, primaryTrack);
      const secondary = fallbackSec !== 'none' && fallbackSec !== primaryTrack
        ? resolveTrackText(song, c, fallbackSec)
        : '';
      return { primary, secondary, isRtl: RTL_RE.test(primary) };
    });
  }, [selectedIds, cues, song, primaryTrack, secondaryTrack]);

  useEffect(() => {
    if (!open || !canvasRef.current || !song) return;
    renderLyricPoster(canvasRef.current, {
      song,
      mood,
      lines: selectedLines.length
        ? selectedLines
        : [{ primary: song.title || 'LyricStage', secondary: song.artist || '', isRtl: false }],
      format,
      style: cardStyle,
      showSecondary,
      showMoodBadge,
    });
  }, [open, song, mood, selectedLines, format, cardStyle, showSecondary, showMoodBadge]);

  if (!open || !song) return null;

  const toggleLine = (id) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 4) return [...prev.slice(1), id];
      return [...prev, id];
    });
  };

  const handleDownload = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const url = canvas.toDataURL('image/png');
    const a = document.createElement('a');
    const clean = (song.title || 'lyric-poster').replace(/[<>:"/\\|?*]/g, '').trim();
    a.href = url;
    a.download = `${clean} - LyricStage (${format}).png`;
    a.click();
  };

  const handleCopyImage = async () => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      setCopyErr(true);
      setTimeout(() => setCopyErr(false), 2400);
      return;
    }
    try {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) return;
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      setCopiedImg(true);
      setCopyErr(false);
      setTimeout(() => setCopiedImg(false), 2200);
    } catch {
      setCopyErr(true);
      setTimeout(() => setCopyErr(false), 2400);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-poster" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-head">
          <div>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <ImageIcon size={18} />
              Lyric Quote Poster Studio
            </h2>
            <p className="modal-sub">Pick up to 4 lyric lines to export an HD PNG card</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="poster-layout">
          <div className="poster-picker">
            <div className="studio-quick-row" style={{ marginBottom: 8 }}>
              {Object.entries(POSTER_FORMATS).map(([id, f]) => (
                <button
                  key={id}
                  type="button"
                  className={`chip-mini ${format === id ? 'active' : ''}`}
                  onClick={() => setFormat(id)}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <div className="studio-quick-row" style={{ marginBottom: 10 }}>
              {Object.entries(POSTER_STYLES).map(([id, st]) => (
                <button
                  key={id}
                  type="button"
                  className={`chip-mini ${cardStyle === id ? 'active' : ''}`}
                  onClick={() => setCardStyle(id)}
                >
                  {st.label}
                </button>
              ))}
              {song?.pinnedCueIds?.length > 0 && (
                <button
                  type="button"
                  className="chip-mini"
                  onClick={() => setSelectedIds(song.pinnedCueIds.slice(0, 4))}
                  title="Use your pinned favorite lyric lines"
                >
                  <Bookmark size={11} /> Use Pinned
                </button>
              )}
            </div>
            <div className="poster-toggles">
              <label className="checkbox-label">
                <input type="checkbox" checked={showSecondary} onChange={(e) => setShowSecondary(e.target.checked)} />
                <span>Dual translation / phonetic</span>
              </label>
              <label className="checkbox-label">
                <input type="checkbox" checked={showMoodBadge} onChange={(e) => setShowMoodBadge(e.target.checked)} />
                <span>Mood badge</span>
              </label>
            </div>

            <div className="pop-section-label" style={{ marginTop: 12 }}>
              Select Lines ({selectedIds.length}/4)
            </div>
            <div className="poster-lines-list">
              {cues.map((c) => {
                const picked = selectedIds.includes(c.id);
                const text = resolveTrackText(song, c, primaryTrack);
                return (
                  <button
                    key={c.id}
                    type="button"
                    className={`poster-line-btn ${picked ? 'active' : ''}`}
                    onClick={() => toggleLine(c.id)}
                  >
                    {text}
                  </button>
                );
              })}
            </div>
          </div>

            <div className="poster-preview-col">
            <div className="poster-canvas-frame">
              <canvas ref={canvasRef} className="poster-canvas" />
            </div>
            <div style={{ display: 'flex', gap: 8, width: '100%' }}>
              <button type="button" className="btn-accent" style={{ flex: 1, justifyContent: 'center' }} onClick={handleDownload}>
                <Download size={15} />
                Download PNG ({POSTER_FORMATS[format].w}×{POSTER_FORMATS[format].h})
              </button>
              <button type="button" className="btn-ghost" onClick={handleCopyImage} title="Copy PNG image straight to clipboard">
                {copiedImg ? <Check size={15} /> : <Copy size={15} />}
                {copiedImg ? 'Copied!' : copyErr ? 'Use Download' : 'Copy'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
