import React from 'react';
import { Sparkles, Wand2 } from 'lucide-react';
import { VISUALIZER_STYLES } from './VisualizerCanvas.jsx';

const PARTICLE_MODES = [
  { id: 'bokeh', label: 'Bokeh' },
  { id: 'stars', label: 'Stars' },
  { id: 'rain', label: 'Rain' },
  { id: 'sparks', label: 'Sparks' },
  { id: 'embers', label: 'Embers' },
  { id: 'grid', label: 'Grid' },
  { id: 'none', label: 'Off' },
];

export default function MoodPopover({
  open,
  moods,
  currentMood,
  useCoverPalette,
  busy,
  onClose,
  onSelectPreset,
  onUpdateStage,
  onDesignAiMood,
  onToggleCoverPalette,
}) {
  if (!open) return null;
  const activeViz = currentMood?.stage?.visualizer || 'ribbon';
  const activeParticles = currentMood?.stage?.particleMode || 'bokeh';

  return (
    <>
      <div className="popover-backdrop" onClick={onClose} />
      <div className="floating-popover mood-popover mood-popover-v2">
        <div className="pop-head">
          <span>
            <Sparkles size={13} style={{ marginRight: 6, verticalAlign: '-2px' }} />
            Song Atmosphere
          </span>
          <span className="pop-sub-badge">{currentMood?.source === 'ai' ? 'AI Bespoke' : currentMood?.label}</span>
        </div>

        <div className="mood-grid">
          {(moods || []).map((m) => {
            const active = currentMood?.id === m.id && currentMood?.source !== 'ai';
            return (
              <button
                key={m.id}
                type="button"
                className={`mood-tile ${active ? 'active' : ''}`}
                onClick={() => onSelectPreset(m.id)}
              >
                <span
                  className="mood-swatch"
                  style={{
                    background: `radial-gradient(circle at 28% 28%, ${m.bgOrb1}, ${m.bgOrb2} 58%, ${m.bgDeep})`,
                  }}
                />
                <span className="mood-tile-name">{m.label}</span>
                <span className="mood-tile-meta">{m.particleMode}</span>
              </button>
            );
          })}
        </div>

        {onUpdateStage && (
          <>
            <div className="pop-divider" />
            <div className="pop-section-label">Visualizer Style</div>
            <div className="studio-quick-row">
              {VISUALIZER_STYLES.map((v) => (
                <button
                  key={v.id}
                  type="button"
                  className={`chip-mini ${activeViz === v.id ? 'active' : ''}`}
                  onClick={() => onUpdateStage({ visualizer: v.id })}
                >
                  {v.label}
                </button>
              ))}
            </div>

            <div className="pop-section-label" style={{ marginTop: 10 }}>Ambient Particles</div>
            <div className="studio-quick-row">
              {PARTICLE_MODES.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`chip-mini ${activeParticles === p.id ? 'active' : ''}`}
                  onClick={() => onUpdateStage({ particleMode: p.id })}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </>
        )}

        <div className="pop-divider" />

        <label className="pop-toggle-row">
          <span>Blend cover artwork colors</span>
          <input
            type="checkbox"
            checked={useCoverPalette}
            onChange={(e) => onToggleCoverPalette(e.target.checked)}
          />
        </label>

        <button
          type="button"
          className="btn-accent btn-sm full-w"
          style={{ marginTop: 10 }}
          onClick={onDesignAiMood}
          disabled={busy}
        >
          <Wand2 size={14} />
          {busy ? 'Designing theme…' : 'Design Bespoke Theme with AI'}
        </button>
      </div>
    </>
  );
}
