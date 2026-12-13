import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, Image as ImageIcon, Languages, ListMusic, Music, Search, Sliders, Sparkles, Timer } from 'lucide-react';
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
  const inputRef = useRef(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setResults({ songs: (songs || []).slice(0, 8), lyrics: [] });
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open, songs]);

  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setResults({ songs: (songs || []).slice(0, 8), lyrics: [] });
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const data = await api.searchLibrary(q);
        setResults(data);
      } catch {
        // Fallback local filter
        const low = q.toLowerCase();
        setResults({
          songs: (songs || []).filter(
            (s) =>
              (s.title || '').toLowerCase().includes(low) ||
              (s.artist || '').toLowerCase().includes(low)
          ),
          lyrics: [],
        });
      }
    }, 110);
    return () => clearTimeout(timer);
  }, [open, query, songs]);

  if (!open) return null;

  const quickActions = [
    { id: 'add', label: 'Add Suno / YouTube / Local Song', icon: Music, always: true },
    { id: 'studio', label: 'Open Karaoke Audio Studio (Vocal Remover / EQ)', icon: Sliders, always: true },
    { id: 'vocal', label: 'Toggle Vocal Remover (Mid/Side)', icon: Sparkles, always: false },
    { id: 'phonetic', label: 'Switch to "Sounds Like" Phonetic Lyrics', icon: Languages, always: false },
    { id: 'insights', label: 'AI Song Meaning & Vocabulary', icon: BookOpen, always: false },
    { id: 'poster', label: 'Create HD Lyric Quote Poster PNG', icon: ImageIcon, always: false },
    { id: 'queue', label: 'Open Up-Next Queue', icon: ListMusic, always: true },
    { id: 'tapsync', label: 'Start Tap-to-Sync Timing Mode', icon: Timer, always: false },
  ].filter((a) => {
    if (!a.always && !hasActiveSong) return false;
    if (!query.trim()) return true;
    return a.label.toLowerCase().includes(query.trim().toLowerCase());
  });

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
            placeholder="Search songs, lyrics across your library, or commands…"
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              if (e.key === 'Enter') {
                if (results.lyrics?.[0] && query.trim()) {
                  onJumpToLyric(results.lyrics[0]);
                  onClose();
                } else if (results.songs?.[0]) {
                  onSelectSong(results.songs[0].id);
                  onClose();
                } else if (quickActions[0]) {
                  onAction(quickActions[0].id);
                  onClose();
                }
              }
            }}
          />
          <kbd>ESC</kbd>
        </div>

        <div className="palette-body">
          {results.lyrics?.length > 0 && (
            <div className="pal-group">
              <div className="pop-section-label">Lyric Line Matches (Jump to exact moment)</div>
              {results.lyrics.map((hit, i) => (
                <button
                  key={`${hit.songId}-${hit.cueId}-${i}`}
                  type="button"
                  className="pal-row"
                  onClick={() => {
                    onJumpToLyric(hit);
                    onClose();
                  }}
                >
                  <span className="pal-dot" style={{ background: hit.accent }} />
                  <span className="pal-main">
                    <strong>“{hit.text}”</strong>
                    <small>{hit.songTitle}{hit.artist ? ` · ${hit.artist}` : ''}</small>
                  </span>
                  <span className="mono-val">{formatTime((hit.startMs || 0) / 1000)}</span>
                </button>
              ))}
            </div>
          )}

          {results.songs?.length > 0 && (
            <div className="pal-group">
              <div className="pop-section-label">Tracks</div>
              {results.songs.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="pal-row"
                  onClick={() => {
                    onSelectSong(s.id);
                    onClose();
                  }}
                >
                  <span className="pal-dot" style={{ background: s.mood?.palette?.accent || '#ff8cc6' }} />
                  <span className="pal-main">
                    <strong>{s.title}</strong>
                    <small>{s.artist || s.source}</small>
                  </span>
                  {s.durationSec > 0 && <span className="mono-val">{formatTime(s.durationSec)}</span>}
                </button>
              ))}
            </div>
          )}

          {quickActions.length > 0 && (
            <div className="pal-group">
              <div className="pop-section-label">Quick Studio Actions</div>
              {quickActions.map((act) => {
                const Icon = act.icon;
                return (
                  <button
                    key={act.id}
                    type="button"
                    className="pal-row"
                    onClick={() => {
                      onAction(act.id);
                      onClose();
                    }}
                  >
                    <Icon size={15} />
                    <span className="pal-main"><strong>{act.label}</strong></span>
                  </button>
                );
              })}
            </div>
          )}

          {!results.songs?.length && !results.lyrics?.length && !quickActions.length && (
            <div className="pal-empty">No matching songs, lyrics, or actions.</div>
          )}
        </div>
      </div>
    </div>
  );
}
