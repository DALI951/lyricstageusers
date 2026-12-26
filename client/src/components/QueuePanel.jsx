import React from 'react';
import { ArrowDown, ArrowUp, ListMusic, Play, Radio, Repeat, Repeat1, Shuffle, Trash2, X } from 'lucide-react';
import { formatTime } from '../lib/karaoke.js';

export default function QueuePanel({
  open,
  activeSong,
  songs,
  upcomingItems = [],
  shuffle,
  repeatMode, // 'off' | 'all' | 'one'
  autoDj = false,
  onClose,
  onJumpQueue,
  onMoveQueue,
  onRemoveQueue,
  onClearQueue,
  onToggleShuffle,
  onCycleRepeat,
  onToggleAutoDj = null,
  onFillQueueFromLibrary,
}) {
  if (!open) return null;

  const byId = new Map((songs || []).map((s) => [s.id, s]));
  const items = (upcomingItems || [])
    .map((entry) => {
      const song = byId.get(entry.id);
      return song ? { song, queueIndex: entry.queueIndex } : null;
    })
    .filter(Boolean);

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
            {onToggleAutoDj && (
              <button
                type="button"
                className={`chip-mini ${autoDj ? 'active' : ''}`}
                onClick={onToggleAutoDj}
                title="Automatically queues matching mood & BPM songs when the queue ends"
              >
                <Radio size={12} /> Auto-DJ {autoDj ? 'On' : 'Off'}
              </button>
            )}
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
                No upcoming songs in queue — hover any song in your Library and click <strong>+</strong> to play it next, or click <strong>Queue all library</strong>.
              </div>
            ) : (
              <div className="queue-list">
                {items.map(({ song: s, queueIndex }, idx) => (
                  <div key={`${s.id}-${queueIndex}`} className="queue-row">
                    <button
                      type="button"
                      className="qr-play"
                      onClick={() => onJumpQueue?.(queueIndex)}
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
                        onClick={() => onMoveQueue(queueIndex, items[idx - 1].queueIndex)}
                        title="Move up"
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        className="sc-act-btn"
                        disabled={idx === items.length - 1}
                        onClick={() => onMoveQueue(queueIndex, items[idx + 1].queueIndex)}
                        title="Move down"
                      >
                        <ArrowDown size={12} />
                      </button>
                      <button
                        type="button"
                        className="sc-act-btn del"
                        onClick={() => onRemoveQueue(queueIndex)}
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
