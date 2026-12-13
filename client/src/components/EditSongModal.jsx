import React, { useEffect, useRef, useState } from 'react';
import { Image as ImageIcon, Loader2, Music, Sparkles, Upload, X } from 'lucide-react';
import { api } from '../lib/api.js';

export default function EditSongModal({ open, song, onClose, onUpdated }) {
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [bpm, setBpm] = useState('');
  const [styleTags, setStyleTags] = useState('');
  const [rawLyrics, setRawLyrics] = useState('');
  const [reparseLyrics, setReparseLyrics] = useState(false);
  const [recomputeMood, setRecomputeMood] = useState(false);
  const [audioFile, setAudioFile] = useState(null);
  const [coverFile, setCoverFile] = useState(null);
  const [saving, setSaving] = useState(false);
  const [fetchingLyrics, setFetchingLyrics] = useState(false);
  const [fetchInfo, setFetchInfo] = useState('');
  const [error, setError] = useState('');

  const audioRef = useRef(null);
  const coverRef = useRef(null);

  useEffect(() => {
    if (open && song) {
      setTitle(song.title || '');
      setArtist(song.artist || '');
      setBpm(song.bpm ? String(song.bpm) : '');
      setStyleTags(song.styleTags || '');
      setRawLyrics(song.rawLyrics || '');
      setReparseLyrics(false);
      setRecomputeMood(false);
      setAudioFile(null);
      setCoverFile(null);
      setFetchInfo('');
      setError('');
    }
  }, [open, song]);

  if (!open || !song) return null;

  const lyricsChanged = rawLyrics !== (song.rawLyrics || '');

  const handleFetchLyrics = async () => {
    setFetchingLyrics(true);
    setError('');
    setFetchInfo('');
    try {
      const res = await api.fetchSongLyrics(song.id, {
        title: title.trim() || song.title,
        artist: artist.trim(),
      });
      if (res?.song) {
        setRawLyrics(res.song.rawLyrics || '');
        if (res.song.artist && !artist.trim()) setArtist(res.song.artist);
        setReparseLyrics(false);
        onUpdated(res.song);
        setFetchInfo(
          res.synced
            ? `Fetched ${res.song.cues?.length || 0} synced lines (${res.source})!`
            : `Fetched plain lyrics (${res.source}).`
        );
      }
    } catch (err) {
      setError(err.message || 'No matching lyrics found.');
    } finally {
      setFetchingLyrics(false);
    }
  };

  const handleCleanMetadata = () => {
    let rawT = title.trim();
    let rawA = artist.trim();
    // Strip common YouTube/download tags like (Official Music Video), [4K], [Lyrics]
    rawT = rawT
      .replace(/\s*[\(\[](?:official\s*(?:music\s*)?video|official\s*audio|lyric(?:s)?\s*video|lyrics?|mv|hd|4k|hq|audio|remastered|visualizer|explicit)[\)\]]/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    // Split "Artist - Title" when artist is empty or generic
    if ((!rawA || /^local track$|^unknown$/i.test(rawA)) && /\s[-–—]\s/.test(rawT)) {
      const parts = rawT.split(/\s[-–—]\s/);
      if (parts.length >= 2 && parts[0].trim() && parts.slice(1).join(' - ').trim()) {
        rawA = parts[0].trim();
        rawT = parts.slice(1).join(' - ').trim();
      }
    }
    setTitle(rawT);
    setArtist(rawA);
    setFetchInfo('Cleaned title & artist metadata — click Save Changes to apply.');
  };

  const handleSave = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      let latest = song;
      if (audioFile || coverFile) {
        const mediaRes = await api.uploadSongMedia(song.id, { audioFile, coverFile });
        latest = mediaRes.song;
      }

      const patch = {
        title: title.trim() || song.title,
        artist: artist.trim(),
        styleTags: styleTags.trim(),
        bpm: bpm.trim() ? Number(bpm.trim()) : null,
        rawLyrics,
        reparseLyrics: Boolean(reparseLyrics || (lyricsChanged && (!song.cues || song.cues.length === 0))),
        recomputeMood,
      };
      const res = await api.updateSong(song.id, patch);
      latest = res.song;
      onUpdated(latest);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-lg" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-head">
          <div>
            <h2>Edit Track &amp; Media</h2>
            <p className="modal-sub">Update metadata, lyrics, mood tags, audio file, or cover art</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <form className="modal-body" onSubmit={handleSave}>
          {error && <div className="alert-banner alert-error">{error}</div>}

          <div className="field-row-3">
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                <label className="field-label" style={{ marginBottom: 0 }}>Title</label>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={handleCleanMetadata}
                  title="Strip (Official Video) tags and split Artist - Title"
                >
                  <Sparkles size={11} /> Clean
                </button>
              </div>
              <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} required />
            </div>
            <div>
              <label className="field-label">Artist</label>
              <input type="text" value={artist} onChange={(e) => setArtist(e.target.value)} />
            </div>
            <div>
              <label className="field-label">BPM</label>
              <input
                type="number"
                min="40"
                max="240"
                value={bpm}
                onChange={(e) => setBpm(e.target.value)}
                placeholder="e.g. 92"
              />
            </div>
          </div>

          <div>
            <label className="field-label">Style / Mood Tags</label>
            <input
              type="text"
              value={styleTags}
              onChange={(e) => setStyleTags(e.target.value)}
              placeholder="dreamy bedroom synthpop, warm analog pads, tape hiss..."
            />
          </div>

          <div className="upload-grid">
            <div
              className={`drop-tile ${audioFile ? 'has-file' : ''}`}
              onClick={() => audioRef.current?.click()}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const f = e.dataTransfer.files?.[0];
                if (f) setAudioFile(f);
              }}
            >
              <input
                ref={audioRef}
                type="file"
                accept="audio/*,.mp3,.m4a,.wav,.ogg,.flac,.webm"
                hidden
                onChange={(e) => setAudioFile(e.target.files?.[0] || null)}
              />
              {audioFile ? <Music size={17} /> : <Upload size={17} />}
              <div className="drop-text">
                <strong>
                  {audioFile ? audioFile.name : song.audioUrl ? 'Replace Audio File' : 'Attach Audio File'}
                </strong>
                <span>{song.audioUrl ? 'Cached audio already attached' : 'MP3, M4A, WAV, OGG'}</span>
              </div>
            </div>

            <div
              className={`drop-tile ${coverFile ? 'has-file' : ''}`}
              onClick={() => coverRef.current?.click()}
            >
              <input
                ref={coverRef}
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => setCoverFile(e.target.files?.[0] || null)}
              />
              <ImageIcon size={17} />
              <div className="drop-text">
                <strong>
                  {coverFile ? coverFile.name : song.coverUrl ? 'Replace Cover Image' : 'Upload Cover Art'}
                </strong>
                <span>JPG, PNG, WebP</span>
              </div>
            </div>
          </div>

          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, gap: 8 }}>
              <label className="field-label" style={{ marginBottom: 0 }}>Lyrics Block</label>
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={handleFetchLyrics}
                disabled={fetchingLyrics || saving}
                title="Check embedded ID3 tags and free LRCLIB synced lyrics"
              >
                {fetchingLyrics ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                {fetchingLyrics ? 'Searching LRCLIB…' : 'Fetch Synced Lyrics (LRCLIB / ID3)'}
              </button>
            </div>
            {fetchInfo && <div className="alert-banner alert-good" style={{ marginBottom: 8 }}>{fetchInfo}</div>}
            <textarea
              rows={9}
              className="lyric-textarea"
              value={rawLyrics}
              onChange={(e) => {
                setRawLyrics(e.target.value);
                if (e.target.value !== (song.rawLyrics || '')) setReparseLyrics(true);
              }}
            />
          </div>

          <div className="check-row">
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={reparseLyrics}
                onChange={(e) => setReparseLyrics(e.target.checked)}
              />
              <span>Rebuild karaoke lines from edited lyrics (resets timestamps &amp; cached translations)</span>
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={recomputeMood}
                onChange={(e) => setRecomputeMood(e.target.checked)}
              />
              <span>Re-detect mood theme from updated tags &amp; BPM</span>
            </label>
          </div>

          <div className="modal-foot">
            <button type="button" className="btn-ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn-accent" disabled={saving}>
              {saving ? <Loader2 size={14} className="spin" /> : null}
              Save Changes
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
