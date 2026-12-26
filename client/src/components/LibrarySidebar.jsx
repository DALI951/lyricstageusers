import React, { useMemo, useState } from 'react';
import {
  ArrowUpDown,
  CheckSquare,
  FolderPlus,
  GripVertical,
  Heart,
  ListPlus,
  Music,
  Play,
  Plus,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { formatTime } from '../lib/karaoke.js';

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'suno', label: 'Suno' },
  { id: 'youtube', label: 'YT' },
  { id: 'local', label: 'Local' },
  { id: 'fav', label: '★' },
  { id: 'synced', label: 'Synced' },
  { id: 'nolyrics', label: 'No Lyrics' },
];

const SORT_OPTIONS = [
  { id: 'newest', label: 'Date Added' },
  { id: 'title', label: 'A–Z' },
  { id: 'artist', label: 'Artist' },
  { id: 'mostPlayed', label: 'Most Played' },
  { id: 'recent', label: 'Recently Edited' },
];

const SORT_STORAGE_KEY = 'lyricstage_library_sort_v1';

function loadSavedSort() {
  try {
    const saved = localStorage.getItem(SORT_STORAGE_KEY);
    if (saved && SORT_OPTIONS.some((o) => o.id === saved)) return saved;
  } catch {
    // ignore
  }
  return 'newest';
}

export default function LibrarySidebar({
  open,
  songs,
  playlists = [],
  activePlaylistId = null,
  activeSongId,
  playingSongId = null,
  isPlaying,
  onClose,
  onSelectSong,
  onPlaySong,
  onDeleteSong,
  onToggleFavorite,
  onEnqueueSong,
  onSelectPlaylist,
  onCreatePlaylist,
  onDeletePlaylist,
  onToggleSongPlaylist,
  onReorderPlaylist,
  onBatchAddToPlaylist,
  onBatchDeleteSongs,
  onBatchEnqueue,
  onOpenAdd,
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [moodFilter, setMoodFilter] = useState('all');
  const [sortBy, setSortBy] = useState(loadSavedSort);
  const handleSortChange = (nextSort) => {
    setSortBy(nextSort);
    try {
      localStorage.setItem(SORT_STORAGE_KEY, nextSort);
    } catch {
      // ignore
    }
  };
  const [creatingPl, setCreatingPl] = useState(false);
  const [plName, setPlName] = useState('');
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [batchPlId, setBatchPlId] = useState('');
  const [dragSongId, setDragSongId] = useState(null);
  const [dragOverId, setDragOverId] = useState(null);

  const activePlaylist = useMemo(
    () => playlists.find((p) => p.id === activePlaylistId) || null,
    [playlists, activePlaylistId]
  );

  const availableMoods = useMemo(() => {
    const map = new Map();
    for (const s of songs || []) {
      const label = s.mood?.label;
      if (label && !map.has(label)) {
        map.set(label, s.mood?.palette?.accent || '#ff8cc6');
      }
    }
    return [...map.entries()].map(([label, accent]) => ({ label, accent }));
  }, [songs]);

  const canDragReorder = Boolean(
    activePlaylist && onReorderPlaylist && !query.trim() && filter === 'all' && moodFilter === 'all' && !selectMode
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list;
    if (activePlaylist) {
      const byId = new Map((songs || []).map((s) => [s.id, s]));
      list = (activePlaylist.songIds || []).map((id) => byId.get(id)).filter(Boolean);
    } else {
      list = [...(songs || [])];
    }

    list = list.filter((s) => {
      if (filter === 'suno' && s.source !== 'suno') return false;
      if (filter === 'youtube' && s.source !== 'youtube') return false;
      if (filter === 'local' && s.source !== 'local' && s.source !== 'paste') return false;
      if (filter === 'fav' && !s.favorite) return false;
      if (filter === 'synced' && (!s.cueCount || s.timingSource === 'bpm' || s.timingSource === 'none')) return false;
      if (filter === 'nolyrics' && s.cueCount > 0 && s.timingSource !== 'bpm' && s.timingSource !== 'none') return false;
      if (moodFilter !== 'all' && (s.mood?.label || '') !== moodFilter) return false;
      if (!q) return true;
      return (
        (s.title || '').toLowerCase().includes(q) ||
        (s.artist || '').toLowerCase().includes(q) ||
        (s.styleTags || '').toLowerCase().includes(q)
      );
    });

    if (!activePlaylist) {
      if (sortBy === 'title') {
        list.sort(
          (a, b) =>
            (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' }) ||
            String(a.id || '').localeCompare(String(b.id || ''))
        );
      } else if (sortBy === 'artist') {
        list.sort((a, b) => {
          const aa = (a.artist || '').trim();
          const bb = (b.artist || '').trim();
          if (!aa && bb) return 1;
          if (aa && !bb) return -1;
          return (
            aa.localeCompare(bb, undefined, { sensitivity: 'base' }) ||
            (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' }) ||
            String(a.id || '').localeCompare(String(b.id || ''))
          );
        });
      } else if (sortBy === 'mostPlayed') {
        list.sort(
          (a, b) =>
            (b.playCount || 0) - (a.playCount || 0) ||
            (b.createdAt || 0) - (a.createdAt || 0) ||
            String(a.id || '').localeCompare(String(b.id || ''))
        );
      } else if (sortBy === 'recent') {
        list.sort(
          (a, b) =>
            (b.updatedAt || 0) - (a.updatedAt || 0) ||
            (b.createdAt || 0) - (a.createdAt || 0) ||
            String(a.id || '').localeCompare(String(b.id || ''))
        );
      } else {
        // Default stable order: Date Added (createdAt DESC) — never jumps on sync/favorite/offset edit!
        list.sort(
          (a, b) =>
            (b.createdAt || 0) - (a.createdAt || 0) ||
            String(a.id || '').localeCompare(String(b.id || ''))
        );
      }
    }
    return list;
  }, [songs, query, filter, moodFilter, sortBy, activePlaylist]);

  const toggleSelectMode = () => {
    setSelectMode((v) => {
      if (v) setSelectedIds(new Set());
      return !v;
    });
  };

  const toggleSelectId = (id) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleDropOnSong = (targetId) => {
    if (!canDragReorder || !dragSongId || dragSongId === targetId || !activePlaylist) {
      setDragSongId(null);
      setDragOverId(null);
      return;
    }
    const curIds = [...(activePlaylist.songIds || [])];
    const fromIdx = curIds.indexOf(dragSongId);
    const toIdx = curIds.indexOf(targetId);
    if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
      const [moved] = curIds.splice(fromIdx, 1);
      curIds.splice(toIdx, 0, moved);
      onReorderPlaylist?.(activePlaylist.id, curIds);
    }
    setDragSongId(null);
    setDragOverId(null);
  };

  const submitPlaylist = async (e) => {
    e.preventDefault();
    const clean = plName.trim();
    if (!clean) return;
    await onCreatePlaylist?.(clean);
    setPlName('');
    setCreatingPl(false);
  };

  return (
    <aside className={`library-sidebar ${open ? 'is-open' : ''}`} aria-label="Song Library">
      <div className="sidebar-head">
        <div className="sidebar-title-row">
          <h2>Library</h2>
          <span className="sidebar-count">{filtered.length}</span>
        </div>
        <div className="sidebar-head-actions">
          <button
            type="button"
            className={`icon-btn ${selectMode ? 'is-active' : ''}`}
            onClick={toggleSelectMode}
            title={selectMode ? 'Exit multi-select' : 'Select multiple songs'}
          >
            <CheckSquare size={15} />
          </button>
          {onCreatePlaylist && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => setCreatingPl((v) => !v)}
              title="New playlist"
            >
              <FolderPlus size={15} />
            </button>
          )}
          <button type="button" className="icon-btn" onClick={onOpenAdd} title="Add new song">
            <Plus size={16} />
          </button>
          <button type="button" className="icon-btn" onClick={onClose} title="Hide library">
            <X size={16} />
          </button>
        </div>
      </div>

      {creatingPl && (
        <form className="pl-create-form" onSubmit={submitPlaylist}>
          <input
            type="text"
            value={plName}
            onChange={(e) => setPlName(e.target.value)}
            placeholder="Playlist name…"
            autoFocus
            maxLength={40}
          />
          <button type="submit" className="btn-accent btn-xs">Add</button>
        </form>
      )}

      {playlists.length > 0 && (
        <div className="sidebar-playlists">
          <button
            type="button"
            className={`pl-chip ${!activePlaylistId ? 'active' : ''}`}
            onClick={() => onSelectPlaylist?.(null)}
          >
            All Songs
          </button>
          {playlists.map((pl) => (
            <div key={pl.id} className={`pl-chip ${activePlaylistId === pl.id ? 'active' : ''}`}>
              <button type="button" className="pl-chip-btn" onClick={() => onSelectPlaylist?.(pl.id)}>
                {pl.name} <small>({(pl.songIds || []).length})</small>
              </button>
              {activePlaylistId === pl.id && onDeletePlaylist && (
                <button
                  type="button"
                  className="pl-chip-del"
                  onClick={() => onDeletePlaylist(pl.id, pl.name)}
                  title="Delete playlist"
                >
                  ×
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="sidebar-search">
        <Search size={14} />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search title, artist, vibe…"
        />
        {query && (
          <button type="button" className="clear-x" onClick={() => setQuery('')}>
            <X size={12} />
          </button>
        )}
      </div>

      <div className="sidebar-filters">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            className={`filter-pill ${filter === f.id ? 'active' : ''}`}
            onClick={() => setFilter(f.id)}
          >
            {f.label}
          </button>
        ))}
      </div>

      {!activePlaylist ? (
        <div className="sidebar-sort-row">
          <ArrowUpDown size={12} />
          <select
            className="sidebar-sort-select"
            value={sortBy}
            onChange={(e) => handleSortChange(e.target.value)}
            aria-label="Sort library"
          >
            {SORT_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
          {availableMoods.length > 1 && (
            <select
              className="sidebar-sort-select"
              value={moodFilter}
              onChange={(e) => setMoodFilter(e.target.value)}
              aria-label="Filter by mood"
              style={{ marginLeft: 'auto' }}
            >
              <option value="all">All Moods</option>
              {availableMoods.map((m) => (
                <option key={m.label} value={m.label}>
                  {m.label}
                </option>
              ))}
            </select>
          )}
        </div>
      ) : (
        <div className="sidebar-sort-row">
          {canDragReorder && filtered.length > 1 ? (
            <>
              <GripVertical size={12} />
              <span>Drag to reorder</span>
            </>
          ) : (
            <span>{filtered.length} tracks in playlist</span>
          )}
          {filtered.length > 0 && onPlaySong && (
            <button
              type="button"
              className="btn-accent btn-xs"
              style={{ marginLeft: 'auto' }}
              onClick={() => onPlaySong(filtered[0].id, filtered.map((x) => x.id))}
            >
              <Play size={11} fill="currentColor" /> Play All
            </button>
          )}
        </div>
      )}

      {selectMode && (
        <div className="sidebar-batch-bar">
          <div className="sidebar-batch-top">
            <span>{selectedIds.size} selected</span>
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => {
                if (selectedIds.size === filtered.length && filtered.length > 0) {
                  setSelectedIds(new Set());
                } else {
                  setSelectedIds(new Set(filtered.map((s) => s.id)));
                }
              }}
            >
              {selectedIds.size === filtered.length && filtered.length > 0 ? 'None' : 'All'}
            </button>
            <button type="button" className="btn-ghost btn-xs" onClick={toggleSelectMode}>
              Done
            </button>
          </div>
          {selectedIds.size > 0 && (
            <div className="sidebar-batch-actions">
              {playlists.length > 0 && onBatchAddToPlaylist && (
                <select
                  className="sidebar-sort-select"
                  value={batchPlId}
                  onChange={async (e) => {
                    const pid = e.target.value;
                    setBatchPlId('');
                    if (!pid) return;
                    await onBatchAddToPlaylist(pid, Array.from(selectedIds));
                    setSelectedIds(new Set());
                    setSelectMode(false);
                  }}
                >
                  <option value="">+ Add to playlist…</option>
                  {playlists.map((pl) => (
                    <option key={pl.id} value={pl.id}>
                      {pl.name}
                    </option>
                  ))}
                </select>
              )}
              {onBatchEnqueue && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => {
                    onBatchEnqueue(Array.from(selectedIds));
                    setSelectedIds(new Set());
                    setSelectMode(false);
                  }}
                >
                  Queue
                </button>
              )}
              {onBatchDeleteSongs && (
                <button
                  type="button"
                  className="btn-ghost btn-xs danger"
                  onClick={async () => {
                    await onBatchDeleteSongs(Array.from(selectedIds));
                    setSelectedIds(new Set());
                    setSelectMode(false);
                  }}
                >
                  Delete
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <div className="sidebar-list">
        {filtered.length === 0 ? (
          <div className="sidebar-empty">
            <Music size={22} />
            <p>
              {activePlaylist
                ? `No songs in "${activePlaylist.name}" yet`
                : songs.length === 0
                  ? 'Your library is empty'
                  : 'No matching tracks'}
            </p>
            {songs.length === 0 && (
              <button type="button" className="btn-accent btn-xs" onClick={onOpenAdd}>
                Add First Song
              </button>
            )}
          </div>
        ) : (
          filtered.map((s) => {
            const active = s.id === activeSongId;
            const isNowPlayingTrack = s.id === playingSongId;
            const isSelected = selectedIds.has(s.id);
            const dotColor = s.mood?.palette?.accent || '#ff8cc6';
            const badge =
              s.source === 'suno' ? 'SUNO' : s.source === 'youtube' ? 'YT' : s.source === 'local' ? 'FILE' : 'TEXT';
            return (
              <div
                key={s.id}
                draggable={canDragReorder}
                onDragStart={() => {
                  if (canDragReorder) setDragSongId(s.id);
                }}
                onDragOver={(e) => {
                  if (!canDragReorder || !dragSongId) return;
                  e.preventDefault();
                  if (dragOverId !== s.id) setDragOverId(s.id);
                }}
                onDragLeave={() => {
                  if (dragOverId === s.id) setDragOverId(null);
                }}
                onDrop={(e) => {
                  if (!canDragReorder) return;
                  e.preventDefault();
                  handleDropOnSong(s.id);
                }}
                onDragEnd={() => {
                  setDragSongId(null);
                  setDragOverId(null);
                }}
                className={`song-card ${active ? 'is-active' : ''} ${isNowPlayingTrack && isPlaying ? 'is-playing-now' : ''} ${isSelected ? 'is-selected' : ''} ${dragOverId === s.id ? 'is-drag-over' : ''}`}
                onClick={() => (selectMode ? toggleSelectId(s.id) : onSelectSong(s.id))}
                onDoubleClick={() => {
                  if (!selectMode) onPlaySong?.(s.id, filtered.map((x) => x.id));
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    if (selectMode) toggleSelectId(s.id);
                    else onSelectSong(s.id);
                  }
                }}
                title={
                  selectMode
                    ? 'Click to select or deselect'
                    : isPlaying && !isNowPlayingTrack
                      ? 'Click to view without stopping current track · Double-click to play'
                      : s.title
                }
              >
                {selectMode ? (
                  <span className="sc-select-box" aria-hidden="true">
                    {isSelected ? <CheckSquare size={16} /> : <Square size={16} />}
                  </span>
                ) : canDragReorder ? (
                  <span className="sc-drag-grip" title="Drag to reorder" aria-hidden="true">
                    <GripVertical size={14} />
                  </span>
                ) : null}
                <div className="sc-cover">
                  {s.coverUrl ? (
                    <img src={s.coverUrl} alt="" loading="lazy" />
                  ) : (
                    <div
                      className="sc-cover-gen"
                      style={{
                        background: `linear-gradient(135deg, ${s.mood?.palette?.bgOrb1 || '#ff6eb4'}, ${s.mood?.palette?.bgDeep || '#120814'})`,
                      }}
                    >
                      ♪
                    </div>
                  )}
                  {isNowPlayingTrack && isPlaying ? (
                    <div className="sc-eq" aria-hidden="true">
                      <span />
                      <span />
                      <span />
                    </div>
                  ) : onPlaySong ? (
                    <button
                      type="button"
                      className="sc-play-hover"
                      onClick={(e) => {
                        e.stopPropagation();
                        onPlaySong(s.id, filtered.map((x) => x.id));
                      }}
                      title={`Start playing “${s.title}”`}
                      aria-label={`Play ${s.title}`}
                    >
                      <Play size={15} fill="currentColor" style={{ marginLeft: 1 }} />
                    </button>
                  ) : null}
                </div>

                <div className="sc-info">
                  <div className="sc-title">{s.title}</div>
                  <div className="sc-meta">
                    <span className="sc-mood-dot" style={{ background: dotColor }} title={s.mood?.label} />
                    <span className="sc-artist">{s.artist || 'Custom'}</span>
                  </div>
                  <div className="sc-tags">
                    <span className={`sc-src src-${s.source}`}>{badge}</span>
                    {s.timingSource === 'ai-word' && <span className="sc-sync-ok">SYNC</span>}
                    {s.timingSource === 'yt-karaoke' && <span className="sc-sync-ok">KARAOKE</span>}
                    {s.durationSec > 0 && (
                      <span className="sc-dur">{formatTime(s.durationSec)}</span>
                    )}
                    {s.playCount > 0 && (
                      <span className="sc-dur" title={`Played ${s.playCount} times`}>▶{s.playCount}</span>
                    )}
                  </div>
                </div>

                <div className="sc-actions" onClick={(e) => e.stopPropagation()}>
                  {onEnqueueSong && (
                    <button
                      type="button"
                      className="sc-act-btn"
                      onClick={() => onEnqueueSong(s)}
                      title="Add to Up-Next queue"
                    >
                      <ListPlus size={13} />
                    </button>
                  )}
                  {activePlaylist && onToggleSongPlaylist ? (
                    <button
                      type="button"
                      className="sc-act-btn"
                      onClick={() => onToggleSongPlaylist(activePlaylist.id, s.id)}
                      title="Remove from playlist"
                    >
                      <X size={13} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={`sc-act-btn ${s.favorite ? 'fav' : ''}`}
                    onClick={() => onToggleFavorite(s.id, !s.favorite)}
                    title="Favorite"
                  >
                    <Heart size={13} fill={s.favorite ? 'currentColor' : 'none'} />
                  </button>
                  <button
                    type="button"
                    className="sc-act-btn del"
                    onClick={() => onDeleteSong(s.id, s.title)}
                    title="Delete song"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
