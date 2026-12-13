import React from 'react';
import { ArrowDown, ArrowUp, ListMusic, Play, Repeat, Repeat1, Shuffle, Trash2, X } from 'lucide-react';
import { formatTime } from '../lib/karaoke.js';

export default function QueuePanel({
  open,
  activeSong,
  songs,
  queueIds,
  shuffle,
  repeatMode, // 'off' | 'all' | 'one'
  onClose,
  onSelectSong,
  onMoveQueue,
  onRemoveQueue,
  onClearQueue,
  onToggleShuffle,
  onCycleRepeat,
  onFillQueueFromLibrary,
}) {
  if (!open) return null;

  const byId = new Map((songs || []).map((s) => [s.id, s]));
  const items = (queueIds || []).map((id) => byId.get(id)).filter(Boolean);

  return (
    <>
      <div className="popover-backdrop" onClick={onClose} />
      <aside className="studio-drawer" role="dialog" aria-label="Up Next Queue">
        <div className="drawer-head">
          <div className="drawer-title-row">
            <ListMusic size={16} />
            <h3>Up Next Queue</h3>
            <span className="sidebar-count">{items.length}</span>
          </div>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="drawer-body">
          <div className="queue-controls-bar">
            <button
              type="button"
              className={`chip-mini ${shuffle ? 'active' : ''}`}
              onClick={onToggleShuffle}
            >
              <Shuffle size={12} /> Shuffle {shuffle ? 'On' : 'Off'}
            </button>
            <button
              type="button"
              className={`chip-mini ${repeatMode !== 'off' ? 'active' : ''}`}
              onClick={onCycleRepeat}
            >
              {repeatMode === 'one' ? <Repeat1 size={12} /> : <Repeat size={12} />}
              {repeatMode === 'one' ? 'Repeat 1' : repeatMode === 'all' ? 'Repeat All' : 'Repeat Off'}
            </button>
            {items.length > 0 && (
              <button type="button" className="chip-mini" onClick={onClearQueue} style={{ marginLeft: 'auto' }}>
                Clear
              </button>
            )}
          </div>

          {activeSong && (
            <div className="queue-section">
              <div className="pop-section-label">Now Playing</div>
              <div className="queue-row is-now">
                <div className="qr-thumb">
                  {activeSong.coverUrl ? <img src={activeSong.coverUrl} alt="" /> : <span>♪</span>}
                </div>
                <div className="qr-info">
                  <div className="qr-title">{activeSong.title}</div>
                  <div className="qr-sub">{activeSong.artist || 'Custom'}</div>
                </div>
                <span className="mono-val">{formatTime(activeSong.durationSec || 0)}</span>
              </div>
            </div>
          )}

          <div className="queue-section">
            <div className="sc-row-head" style={{ marginBottom: 8 }}>
              <span className="pop-section-label" style={{ margin: 0 }}>Up Next ({items.length})</span>
              {songs.length > 1 && (
                <button type="button" className="inline-link" onClick={onFillQueueFromLibrary}>
                  Queue all library
                </button>
              )}
            </div>

            {items.length === 0 ? (
              <div className="studio-notice" style={{ textAlign: 'center' }}>
                Queue is empty — hover any song in your Library and click <strong>+</strong> to queue it next, or LyricStage will auto-advance through your library.
              </div>
            ) : (
              <div className="queue-list">
                {items.map((s, idx) => (
                  <div key={`${s.id}-${idx}`} className="queue-row">
                    <button
                      type="button"
                      className="qr-play"
                      onClick={() => {
                        onRemoveQueue(idx);
                        onSelectSong(s.id);
                      }}
                      title="Play now"
                    >
                      <Play size={12} fill="currentColor" />
                    </button>
                    <div className="qr-info">
                      <div className="qr-title">{s.title}</div>
                      <div className="qr-sub">
                        {s.artist || 'Custom'} · {formatTime(s.durationSec || 0)}
                      </div>
                    </div>
                    <div className="qr-actions">
                      <button
                        type="button"
                        className="sc-act-btn"
                        disabled={idx === 0}
                        onClick={() => onMoveQueue(idx, idx - 1)}
                        title="Move up"
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        className="sc-act-btn"
                        disabled={idx === items.length - 1}
                        onClick={() => onMoveQueue(idx, idx + 1)}
                        title="Move down"
                      >
                        <ArrowDown size={12} />
                      </button>
                      <button
                        type="button"
                        className="sc-act-btn del"
                        onClick={() => onRemoveQueue(idx)}
                        title="Remove"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}
