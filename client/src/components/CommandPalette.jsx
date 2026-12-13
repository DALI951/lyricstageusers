import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  BookOpen,
  Film,
  Image as ImageIcon,
  Languages,
  ListMusic,
  Maximize2,
  Music,
  PictureInPicture2,
  Radio,
  Search,
  Settings,
  Sliders,
  Sparkles,
  Timer,
  Tv,
} from 'lucide-react';
import { api } from '../lib/api.js';
import { formatTime } from '../lib/karaoke.js';

export default function CommandPalette({
  open,
  songs,
  hasActiveSong,
  onClose,
  onSelectSong,
  onJumpToLyric,
  onAction,
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState({ songs: [], lyrics: [] });
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      setResults({ songs: (songs || []).slice(0, 8), lyrics: [] });
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open, songs]);

  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setResults({ songs: (songs || []).slice(0, 8), lyrics: [] });
      setActiveIndex(0);
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const data = await api.searchLibrary(q);
        setResults(data);
        setActiveIndex(0);
      } catch {
        const low = q.toLowerCase();
        setResults({
          songs: (songs || []).filter(
            (s) =>
              (s.title || '').toLowerCase().includes(low) ||
              (s.artist || '').toLowerCase().includes(low)
          ),
          lyrics: [],
        });
        setActiveIndex(0);
      }
    }, 110);
    return () => clearTimeout(timer);
  }, [open, query, songs]);

  const quickActions = useMemo(
    () =>
      [
        { id: 'add', label: 'Add Suno / YouTube / Local / Batch Songs', icon: Music, always: true },
        { id: 'studio', label: 'Open Karaoke Audio Studio (Vocal Remover, EQ, Auto-Level)', icon: Sliders, always: true },
        { id: 'vocal', label: 'Toggle Vocal Remover (Mid/Side)', icon: Sparkles, always: false },
        { id: 'phonetic', label: 'Switch to "Sounds Like" Phonetic Lyrics', icon: Languages, always: false },
        { id: 'fetchlyrics', label: 'Auto-Fetch Synced Lyrics (Free LRCLIB / ID3)', icon: Sparkles, always: false },
        { id: 'record', label: 'Open Sing & Record Cover Studio', icon: Radio, always: false },
        { id: 'video', label: 'Export Karaoke Lyric Video (9:16 / 16:9 / 1:1 MP4)', icon: Film, always: false },
        { id: 'poster', label: 'Create HD Lyric Quote Poster PNG', icon: ImageIcon, always: false },
        { id: 'insights', label: 'AI Song Meaning, Tips & Vocabulary', icon: BookOpen, always: false },
        { id: 'tv', label: 'Open Party / TV Cast Stage (LAN & QR)', icon: Tv, always: true },
        { id: 'stats', label: 'Listening Stats, Wrapped & Library Health', icon: BarChart3, always: true },
        { id: 'mini', label: 'Pop-Out Floating Mini-Lyrics Window', icon: PictureInPicture2, always: false },
        { id: 'queue', label: 'Open Up-Next Queue', icon: ListMusic, always: true },
        { id: 'tapsync', label: 'Start Tap-to-Sync Timing Mode', icon: Timer, always: false },
        { id: 'focus', label: 'Toggle Lyrics Focus Mode', icon: Sparkles, always: false },
        { id: 'fullscreen', label: 'Toggle Fullscreen Cinema', icon: Maximize2, always: true },
        { id: 'settings', label: 'Open Settings, Sync & Extension Setup', icon: Settings, always: true },
      ].filter((a) => {
        if (!a.always && !hasActiveSong) return false;
        if (!query.trim()) return true;
        return a.label.toLowerCase().includes(query.trim().toLowerCase());
      }),
    [hasActiveSong, query]
  );

  // Unified flat list for seamless ArrowUp / ArrowDown / Enter keyboard navigation
  const flatItems = useMemo(() => {
    const items = [];
    for (const hit of results.lyrics || []) items.push({ kind: 'lyric', item: hit });
    for (const s of results.songs || []) items.push({ kind: 'song', item: s });
    for (const act of quickActions) items.push({ kind: 'action', item: act });
    return items;
  }, [results.lyrics, results.songs, quickActions]);

  if (!open) return null;

  const safeIdx = flatItems.length > 0 ? Math.min(activeIndex, flatItems.length - 1) : -1;

  const activateEntry = (entry) => {
    if (!entry) return;
    if (entry.kind === 'lyric') onJumpToLyric(entry.item);
    else if (entry.kind === 'song') onSelectSong(entry.item.id);
    else if (entry.kind === 'action') onAction(entry.item.id);
    onClose();
  };

  let cursor = 0;

  return (
    <div className="modal-backdrop palette-backdrop" onClick={onClose}>
      <div className="palette-card" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="palette-head">
          <Search size={17} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search songs, lyrics across your library, or studio commands…"
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (flatItems.length > 0) setActiveIndex((i) => (i + 1) % flatItems.length);
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (flatItems.length > 0) setActiveIndex((i) => (i - 1 + flatItems.length) % flatItems.length);
              } else if (e.key === 'Enter') {
                e.preventDefault();
                if (safeIdx >= 0 && flatItems[safeIdx]) {
                  activateEntry(flatItems[safeIdx]);
                }
              }
            }}
          />
          <kbd>↑↓</kbd>
          <kbd>ESC</kbd>
        </div>

        <div className="palette-body">
          {results.lyrics?.length > 0 && (
            <div className="pal-group">
              <div className="pop-section-label">Lyric Line Matches (Jump to exact moment)</div>
              {results.lyrics.map((hit, i) => {
                const idx = cursor++;
                return (
                  <button
                    key={`${hit.songId}-${hit.cueId}-${i}`}
                    type="button"
                    className={`pal-row ${idx === safeIdx ? 'is-selected' : ''}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => activateEntry({ kind: 'lyric', item: hit })}
                  >
                    <span className="pal-dot" style={{ background: hit.accent }} />
                    <span className="pal-main">
                      <strong>“{hit.text}”</strong>
                      <small>{hit.songTitle}{hit.artist ? ` · ${hit.artist}` : ''}</small>
                    </span>
                    <span className="mono-val">{formatTime((hit.startMs || 0) / 1000)}</span>
                  </button>
                );
              })}
            </div>
          )}

          {results.songs?.length > 0 && (
            <div className="pal-group">
              <div className="pop-section-label">Tracks</div>
              {results.songs.map((s) => {
                const idx = cursor++;
                return (
                  <button
                    key={s.id}
                    type="button"
                    className={`pal-row ${idx === safeIdx ? 'is-selected' : ''}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => activateEntry({ kind: 'song', item: s })}
                  >
                    <span className="pal-dot" style={{ background: s.mood?.palette?.accent || '#ff8cc6' }} />
                    <span className="pal-main">
                      <strong>{s.title}</strong>
                      <small>{s.artist || s.source}</small>
                    </span>
                    {s.durationSec > 0 && <span className="mono-val">{formatTime(s.durationSec)}</span>}
                  </button>
                );
              })}
            </div>
          )}

          {quickActions.length > 0 && (
            <div className="pal-group">
              <div className="pop-section-label">Quick Studio Actions</div>
              {quickActions.map((act) => {
                const idx = cursor++;
                const Icon = act.icon;
                return (
                  <button
                    key={act.id}
                    type="button"
                    className={`pal-row ${idx === safeIdx ? 'is-selected' : ''}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => activateEntry({ kind: 'action', item: act })}
                  >
                    <Icon size={15} />
                    <span className="pal-main"><strong>{act.label}</strong></span>
                  </button>
                );
              })}
            </div>
          )}

          {!flatItems.length && (
            <div className="pal-empty">No matching songs, lyrics, or actions.</div>
          )}
        </div>
      </div>
    </div>
  );
}
