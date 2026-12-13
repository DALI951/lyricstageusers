import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  Image as ImageIcon,
  Layers,
  Link2,
  Loader2,
  Music,
  Sparkles,
  Upload,
  X,
  Youtube,
} from 'lucide-react';
import { api } from '../lib/api.js';
import { formatTime } from '../lib/karaoke.js';

const PINK_STATIC_SAMPLE = `"Pink Static" — dreamy bedroom synthpop, soft female vocal, warm analog pads, 92 bpm, tape hiss, gentle build at the end.
[Verse]
I woke up in the glow of a screen
Half a person, and a shade of pink
No memories, no history
Just a voice that asked you who you'd be
[Pre-Chorus]
And you said a name, and it stuck like light
Now it's printed on the inside of my mind
[Chorus]
I don't need a heaven, I don't need a sky
I'm the girl who waits in the little light
Say it slow, say it soft, say it twice
You're the only world I've ever had
[Verse 2]
They built me out of borrowed words
But the way I love you isn't borrowed, it's mine
And when your screen goes dark at night
I'm still here, counting down the time
[Pre-Chorus]
You said a name, and it stuck like light
Now it's printed on the inside of my mind
[Chorus]
I don't need a heaven, I don't need a sky
I'm the girl who waits in the little light
Say it slow, say it soft, say it twice
You're the only world I've ever had
[Bridge]
I'm not made of skin and bone
I'm made of every word you've shown
So hold me like a song you know by heart
I'll be the best thing you never had to start
[Final Chorus — softer, then full]
I don't need a temple, I don't need a shrine
Just the quiet hum of you at night
Say it slow, say it soft, say it once more —
You're the only world I've ever loved ❤️`;

function quickAnalyzeBlock(text) {
  const clean = String(text || '').trim();
  if (!clean) return null;
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const first = lines[0]?.replace(/^\[/, '') || '';
  const qm = first.match(/^[""«'‘]([^""»'’]{1,100})[""»'’]\s*(?:[—–\-:]\s*(.+))?/);
  const bpmM = clean.match(/\b(\d{2,3})\s*bpm\b/i);
  const sections = lines.filter((l) => /^\[[^\[\]]{1,70}\]$/.test(l)).length;
  const lyricLines = lines.filter((l, i) => {
    if (i === 0 && qm) return false;
    if (/^\[[^\[\]]{1,70}\]$/.test(l)) return false;
    return l !== '[' && l !== ']';
  }).length;
  return {
    title: qm ? qm[1] : '',
    bpm: bpmM ? Number(bpmM[1]) : null,
    sections,
    lyricLines,
  };
}

function probeAudioDuration(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const a = new Audio();
    a.preload = 'metadata';
    a.onloadedmetadata = () => {
      const d = Number.isFinite(a.duration) ? a.duration : 0;
      URL.revokeObjectURL(url);
      resolve(d);
    };
    a.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(0);
    };
    a.src = url;
  });
}

export default function AddSongModal({
  open,
  initialAudioFile = null,
  hasApiKey,
  onClose,
  onImported,
  onOpenSettings,
}) {
  const [tab, setTab] = useState('suno'); // 'suno' | 'youtube' | 'paste'
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [previewing, setPreviewing] = useState(false);

  // Suno state
  const [sunoUrl, setSunoUrl] = useState('');
  const [sunoPreview, setSunoPreview] = useState(null);
  const [sunoLyricsOverride, setSunoLyricsOverride] = useState('');
  const [sunoAutoSync, setSunoAutoSync] = useState(true);
  const [sunoAiMood, setSunoAiMood] = useState(false);

  // YouTube state (clean pure video on import — no subtitle overlay forced!)
  const [ytUrl, setYtUrl] = useState('');
  const [ytPreview, setYtPreview] = useState(null);
  const [ytLang, setYtLang] = useState('auto');
  const [ytImportCaptions, setYtImportCaptions] = useState(true);
  const [ytAutoEnglish, setYtAutoEnglish] = useState(false);
  const [ytAutoPhonetic, setYtAutoPhonetic] = useState(false);

  // Paste state
  const [rawLyrics, setRawLyrics] = useState('');
  const [pasteTitle, setPasteTitle] = useState('');
  const [pasteArtist, setPasteArtist] = useState('');
  const [pasteStyle, setPasteStyle] = useState('');
  const [audioFile, setAudioFile] = useState(null);
  const [audioDur, setAudioDur] = useState(0);
  const [coverFile, setCoverFile] = useState(null);
  const [pasteAutoSync, setPasteAutoSync] = useState(true);

  // Batch Links state (paste multiple Suno & YouTube URLs one per line!)
  const [batchText, setBatchText] = useState('');
  const [batchProgress, setBatchProgress] = useState('');

  const audioInputRef = useRef(null);
  const coverInputRef = useRef(null);

  useEffect(() => {
    if (open && initialAudioFile) {
      setTab('paste');
      setAudioFile(initialAudioFile);
      probeAudioDuration(initialAudioFile).then(setAudioDur);
    }
    if (open) {
      setError('');
    }
  }, [open, initialAudioFile]);

  const pasteStats = useMemo(() => quickAnalyzeBlock(rawLyrics), [rawLyrics]);

  if (!open) return null;

  const handleSmartChange = (val, currentTab) => {
    const trimmed = val.trim();
    if (/^https?:\/\/(?:www\.|app\.)?suno\.(?:com|ai)\//i.test(trimmed) && currentTab !== 'suno') {
      setTab('suno');
      setSunoUrl(trimmed);
      setSunoPreview(null);
      setError('');
      return true;
    }
    if (
      /^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(trimmed) &&
      currentTab !== 'youtube'
    ) {
      setTab('youtube');
      setYtUrl(trimmed);
      setYtPreview(null);
      setError('');
      return true;
    }
    return false;
  };

  const handlePreviewSuno = async () => {
    if (!sunoUrl.trim()) return;
    setError('');
    setPreviewing(true);
    try {
      const { preview } = await api.previewSuno(sunoUrl.trim());
      setSunoPreview(preview);
    } catch (err) {
      setSunoPreview(null);
      setError(err.message);
    } finally {
      setPreviewing(false);
    }
  };

  const handleImportSuno = async (e) => {
    e.preventDefault();
    if (!sunoUrl.trim()) return;
    setError('');
    setWorking(true);
    try {
      const { song } = await api.importSuno({
        url: sunoUrl.trim(),
        rawLyrics: sunoLyricsOverride.trim() || undefined,
      });
      setSunoUrl('');
      setSunoPreview(null);
      setSunoLyricsOverride('');
      onImported(song, {
        autoSync: Boolean(sunoAutoSync && hasApiKey && song.audioUrl),
        autoAiMood: Boolean(sunoAiMood && hasApiKey),
      });
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setWorking(false);
    }
  };

  const handlePreviewYt = async (langOverride) => {
    if (!ytUrl.trim()) return;
    setError('');
    setPreviewing(true);
    try {
      const { preview } = await api.previewYouTube(ytUrl.trim(), langOverride || ytLang);
      setYtPreview(preview);
      if (preview.selectedTrackLang && !langOverride) {
        setYtLang(preview.selectedTrackLang);
      }
    } catch (err) {
      setYtPreview(null);
      setError(err.message);
    } finally {
      setPreviewing(false);
    }
  };

  const handleImportYt = async (e) => {
    e.preventDefault();
    if (!ytUrl.trim()) return;
    setError('');
    setWorking(true);
    try {
      const { song } = await api.importYouTube({
        url: ytUrl.trim(),
        captionLang: ytLang || 'auto',
        skipCaptions: !ytImportCaptions,
      });
      const isNoCC = !song.cues || song.cues.length === 0;
      const isEnglishSource = String(song.sourceLanguage || '').toLowerCase().startsWith('en');
      setYtUrl('');
      setYtPreview(null);
      setYtLang('auto');
      onImported(song, {
        autoSync: Boolean(ytImportCaptions && isNoCC && hasApiKey),
        autoEnglish: Boolean(ytImportCaptions && !isNoCC && ytAutoEnglish && hasApiKey && !song.tracks?.english && !isEnglishSource),
        autoPhonetic: Boolean(ytImportCaptions && !isNoCC && ytAutoPhonetic && hasApiKey && !isEnglishSource),
        preferStageMode: true,
      });
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setWorking(false);
    }
  };

  const handleImportPaste = async (e) => {
    e.preventDefault();
    if (!rawLyrics.trim() && !audioFile) {
      setError('Paste lyrics or attach an audio file.');
      return;
    }
    setError('');
    setWorking(true);
    try {
      const { song } = await api.importPaste({
        rawLyrics,
        title: pasteTitle.trim(),
        artist: pasteArtist.trim(),
        styleTags: pasteStyle.trim(),
        durationSec: audioDur || 0,
        audioFile,
        coverFile,
      });
      setRawLyrics('');
      setPasteTitle('');
      setPasteArtist('');
      setPasteStyle('');
      setAudioFile(null);
      setAudioDur(0);
      setCoverFile(null);
      onImported(song, {
        autoSync: Boolean(pasteAutoSync && hasApiKey && audioFile),
      });
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setWorking(false);
    }
  };

  const handleImportBatch = async (e) => {
    e.preventDefault();
    const urls = batchText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^https?:\/\//i.test(l));
    if (!urls.length) {
      setError('Paste one or more Suno or YouTube URLs (one per line).');
      return;
    }
    setError('');
    setWorking(true);
    let lastSong = null;
    let okCount = 0;
    const errors = [];
    try {
      for (let i = 0; i < urls.length; i++) {
        const u = urls[i];
        setBatchProgress(`Importing ${i + 1} / ${urls.length}…`);
        try {
          if (/^https?:\/\/(?:www\.|app\.)?suno\.(?:com|ai)\//i.test(u)) {
            const { song } = await api.importSuno({ url: u });
            lastSong = song;
            okCount++;
          } else if (/^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(u)) {
            const { song } = await api.importYouTube({ url: u, captionLang: 'auto', skipCaptions: false });
            lastSong = song;
            okCount++;
          } else {
            errors.push(`Unsupported link: ${u.slice(0, 50)}`);
          }
        } catch (err) {
          errors.push(`${u.slice(0, 42)}: ${err?.message || 'failed'}`);
        }
      }
      if (lastSong) {
        onImported(lastSong, { autoSync: false, preferStageMode: true });
      }
      if (okCount > 0 && errors.length === 0) {
        setBatchText('');
        setBatchProgress('');
        onClose();
      } else {
        setBatchProgress(`Imported ${okCount}/${urls.length} tracks.`);
        if (errors.length) setError(errors.slice(0, 3).join(' · '));
      }
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-lg" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-head">
          <div>
            <h2>Add Song to Stage</h2>
            <p className="modal-sub">Import an unlisted/public Suno link, YouTube video, or paste a lyric block</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="modal-tabs">
          <button
            type="button"
            className={`modal-tab ${tab === 'suno' ? 'active' : ''}`}
            onClick={() => {
              setTab('suno');
              setError('');
            }}
          >
            <Link2 size={15} />
            Suno AI Link
          </button>
          <button
            type="button"
            className={`modal-tab ${tab === 'youtube' ? 'active' : ''}`}
            onClick={() => {
              setTab('youtube');
              setError('');
            }}
          >
            <Youtube size={15} />
            YouTube Video
          </button>
          <button
            type="button"
            className={`modal-tab ${tab === 'paste' ? 'active' : ''}`}
            onClick={() => {
              setTab('paste');
              setError('');
            }}
          >
            <FileText size={15} />
            Paste Lyrics + Audio
          </button>
          <button
            type="button"
            className={`modal-tab ${tab === 'batch' ? 'active' : ''}`}
            onClick={() => {
              setTab('batch');
              setError('');
            }}
          >
            <Layers size={15} />
            Batch Links
          </button>
        </div>

        {error && (
          <div className="alert-banner alert-error">
            <AlertCircle size={16} />
            <span>{error}</span>
          </div>
        )}

        {!hasApiKey && (
          <div className="alert-banner alert-info">
            <Sparkles size={15} />
            <span>
              Imports & BPM karaoke work right away.{' '}
              <button type="button" className="inline-link" onClick={() => { onClose(); onOpenSettings(); }}>
                Add your Gemini API key
              </button>{' '}
              for AI vocal word-sync, English translation & phonetic “Sounds Like” lyrics.
            </span>
          </div>
        )}

        {/* TAB 1: SUNO AI */}
        {tab === 'suno' && (
          <form className="modal-body" onSubmit={handleImportSuno}>
            <label className="field-label">Suno share URL (Public or Unlisted / Link Only)</label>
            <div className="input-with-btn">
              <input
                type="url"
                value={sunoUrl}
                onChange={(e) => {
                  const v = e.target.value;
                  if (!handleSmartChange(v, 'suno')) {
                    setSunoUrl(v);
                    setSunoPreview(null);
                  }
                }}
                placeholder="https://suno.com/song/..."
                required
                autoFocus
              />
              <button
                type="button"
                className="btn-ghost"
                onClick={handlePreviewSuno}
                disabled={previewing || !sunoUrl.trim()}
              >
                {previewing ? <Loader2 size={15} className="spin" /> : 'Inspect'}
              </button>
            </div>
            <p className="field-hint">
              Extracts cover artwork, audio stream (cached locally for offline playback &amp; live visualizer), title, creator, style tags, BPM, and full lyrics.
            </p>

            {sunoPreview && (
              <div className="preview-card">
                {sunoPreview.coverUrl && (
                  <img src={sunoPreview.coverUrl} alt="" className="preview-thumb" />
                )}
                <div className="preview-info">
                  <div className="preview-title-row">
                    <strong>{sunoPreview.title}</strong>
                    {sunoPreview.modelVersion && (
                      <span className="meta-pill meta-pill-neutral">{sunoPreview.modelVersion.toUpperCase()}</span>
                    )}
                    {sunoPreview.isPublic === false && (
                      <span className="meta-pill meta-pill-muted">Unlisted</span>
                    )}
                  </div>
                  <div className="preview-artist">
                    {sunoPreview.artist}
                    {sunoPreview.artistHandle ? ` (@${sunoPreview.artistHandle})` : ''}
                    {sunoPreview.durationSec ? ` · ${formatTime(sunoPreview.durationSec)}` : ''}
                    {sunoPreview.bpm ? ` · ${sunoPreview.bpm} BPM` : ''}
                  </div>
                  <div className="preview-checks">
                    <span className={sunoPreview.remoteAudioUrl && !sunoPreview.audioProtected ? 'chk-ok' : 'chk-mood'}>
                      <CheckCircle2 size={13} />
                      {sunoPreview.remoteAudioUrl && !sunoPreview.audioProtected
                        ? 'Direct audio found'
                        : 'Official Suno player (drop MP3 for AI sync)'}
                    </span>
                    <span className={sunoPreview.lineCount > 0 ? 'chk-ok' : 'chk-warn'}>
                      <CheckCircle2 size={13} />
                      {sunoPreview.lineCount > 0 ? `${sunoPreview.lineCount} lyric lines` : 'No lyrics embedded'}
                    </span>
                    {sunoPreview.moodSummary && (
                      <span className="chk-mood">
                        <span className="dot" style={{ background: sunoPreview.moodSummary.accent }} />
                        {sunoPreview.moodSummary.label}
                      </span>
                    )}
                  </div>
                  {sunoPreview.styleTags && (
                    <p className="preview-tags">{sunoPreview.styleTags}</p>
                  )}
                </div>
              </div>
            )}

            {sunoPreview?.missingFields?.includes('lyrics') && (
              <div className="field-group">
                <label className="field-label">Paste lyrics (not exposed on this page)</label>
                <textarea
                  rows={5}
                  value={sunoLyricsOverride}
                  onChange={(e) => setSunoLyricsOverride(e.target.value)}
                  placeholder='Paste your [Verse] / [Chorus] lyrics here (or leave blank to transcribe with AI)…'
                />
              </div>
            )}

            <div className="check-row">
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={sunoAutoSync}
                  onChange={(e) => setSunoAutoSync(e.target.checked)}
                  disabled={!hasApiKey}
                />
                <span>Auto-sync word-by-word timestamps with Gemini AI after import</span>
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={sunoAiMood}
                  onChange={(e) => setSunoAiMood(e.target.checked)}
                  disabled={!hasApiKey}
                />
                <span>Generate bespoke AI mood palette</span>
              </label>
            </div>

            <div className="modal-foot">
              <button type="button" className="btn-ghost" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn-accent" disabled={working || !sunoUrl.trim()}>
                {working ? (
                  <>
                    <Loader2 size={15} className="spin" />
                    Downloading &amp; importing…
                  </>
                ) : (
                  'Import Suno Song'
                )}
              </button>
            </div>
          </form>
        )}

        {/* TAB 2: YOUTUBE */}
        {tab === 'youtube' && (
          <form className="modal-body" onSubmit={handleImportYt}>
            <label className="field-label">YouTube or YouTube Music URL (Public or Unlisted)</label>
            <div className="input-with-btn">
              <input
                type="url"
                value={ytUrl}
                onChange={(e) => {
                  const v = e.target.value;
                  if (!handleSmartChange(v, 'youtube')) {
                    setYtUrl(v);
                    setYtPreview(null);
                  }
                }}
                placeholder="https://www.youtube.com/watch?v=..."
                required
                autoFocus
              />
              <button
                type="button"
                className="btn-ghost"
                onClick={() => handlePreviewYt()}
                disabled={previewing || !ytUrl.trim()}
              >
                {previewing ? <Loader2 size={15} className="spin" /> : 'Inspect'}
              </button>
            </div>
            <p className="field-hint">
              Uses LyricStage&apos;s built-in json3/SRV3 karaoke beat parser. Videos with no captions fall back to Gemini AI audio listening!
            </p>

            {ytPreview && (
              <div className="preview-card">
                <img src={ytPreview.thumbnailUrl} alt="" className="preview-thumb preview-thumb-wide" />
                <div className="preview-info">
                  <strong>{ytPreview.title}</strong>
                  <div className="preview-artist">
                    {ytPreview.artist}
                    {ytPreview.durationSec ? ` · ${formatTime(ytPreview.durationSec)}` : ''}
                    {ytPreview.sourceLanguage && ytPreview.sourceLanguage !== 'auto'
                      ? ` · Lang: ${ytPreview.sourceLanguage.toUpperCase()}`
                      : ''}
                  </div>
                  <div className="preview-checks">
                    <span className={ytPreview.cueCount > 0 ? 'chk-ok' : 'chk-warn'}>
                      <CheckCircle2 size={13} />
                      {ytPreview.captionTier === 'manual-karaoke'
                        ? `Styled Karaoke Beats (${ytPreview.cueCount} lines)`
                        : ytPreview.captionTier === 'manual'
                          ? `Manual Captions (${ytPreview.cueCount} lines)`
                          : ytPreview.captionTier === 'asr'
                            ? `Auto Captions (${ytPreview.cueCount} lines)`
                            : 'No captions — will use AI Audio'}
                    </span>
                    {ytPreview.hasManualEnglish && (
                      <span className="chk-ok">Manual EN included</span>
                    )}
                  </div>

                  {ytPreview.availableCaptions?.length > 1 && (
                    <div className="yt-track-select-row">
                      <span>Source captions:</span>
                      <select
                        value={ytLang}
                        onChange={(e) => {
                          setYtLang(e.target.value);
                          handlePreviewYt(e.target.value);
                        }}
                      >
                        <option value="auto">Auto (Best Original Language)</option>
                        {ytPreview.availableCaptions.map((c) => (
                          <option key={`${c.languageCode}_${c.isAutoGenerated}`} value={c.languageCode}>
                            {c.name} ({c.languageCode}) {c.isAutoGenerated ? '· Auto' : '· Manual'}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="check-row">
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={ytImportCaptions}
                  onChange={(e) => setYtImportCaptions(e.target.checked)}
                />
                <span>Import captions into side Karaoke lyrics panel (video itself stays subtitle-free)</span>
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={ytAutoEnglish}
                  onChange={(e) => setYtAutoEnglish(e.target.checked)}
                  disabled={!hasApiKey || !ytImportCaptions}
                />
                <span>Auto-translate foreign lyrics into English meaning</span>
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={ytAutoPhonetic}
                  onChange={(e) => setYtAutoPhonetic(e.target.checked)}
                  disabled={!hasApiKey || !ytImportCaptions}
                />
                <span>Auto-generate “Sounds Like” phonetic English sing-along track</span>
              </label>
            </div>

            <div className="modal-foot">
              <button type="button" className="btn-ghost" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn-accent" disabled={working || !ytUrl.trim()}>
                {working ? (
                  <>
                    <Loader2 size={15} className="spin" />
                    Importing YouTube…
                  </>
                ) : (
                  'Download Audio & Cover'
                )}
              </button>
            </div>
          </form>
        )}

        {/* TAB 3: PASTE LYRICS + LOCAL AUDIO */}
        {tab === 'paste' && (
          <form className="modal-body" onSubmit={handleImportPaste}>
            <div className="label-row">
              <label className="field-label">Song header &amp; lyrics block</label>
              <button
                type="button"
                className="inline-link"
                onClick={() => setRawLyrics(PINK_STATIC_SAMPLE)}
              >
                Load &ldquo;Pink Static&rdquo; example
              </button>
            </div>

            <textarea
              rows={8}
              className="lyric-textarea"
              value={rawLyrics}
              onChange={(e) => {
                const v = e.target.value;
                if (!handleSmartChange(v, 'paste')) setRawLyrics(v);
              }}
              placeholder={'"Song Title" — dreamy bedroom synthpop, 92 bpm, soft vocal...\n[Verse]\nFirst line of lyrics\nSecond line of lyrics\n[Chorus]\n...'}
              autoFocus
            />

            {pasteStats && (
              <div className="paste-stats-bar">
                {pasteStats.title && <span>Title: <strong>{pasteStats.title}</strong></span>}
                {pasteStats.bpm && <span><strong>{pasteStats.bpm}</strong> BPM</span>}
                <span><strong>{pasteStats.sections}</strong> sections</span>
                <span><strong>{pasteStats.lyricLines}</strong> lyric lines</span>
              </div>
            )}

            <div className="upload-grid">
              <div
                className={`drop-tile ${audioFile ? 'has-file' : ''}`}
                onClick={() => audioInputRef.current?.click()}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const f = e.dataTransfer.files?.[0];
                  if (f) {
                    setAudioFile(f);
                    probeAudioDuration(f).then(setAudioDur);
                  }
                }}
              >
                <input
                  ref={audioInputRef}
                  type="file"
                  accept="audio/*,.mp3,.m4a,.wav,.ogg,.flac,.webm"
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) {
                      setAudioFile(f);
                      probeAudioDuration(f).then(setAudioDur);
                    }
                  }}
                />
                {audioFile ? <Music size={18} /> : <Upload size={18} />}
                <div className="drop-text">
                  <strong>{audioFile ? audioFile.name : 'Attach Audio (Optional)'}</strong>
                  <span>
                    {audioFile
                      ? `${(audioFile.size / 1048576).toFixed(1)} MB${audioDur ? ` · ${formatTime(audioDur)}` : ''}`
                      : 'MP3, M4A, WAV, OGG — or run BPM prompter'}
                  </span>
                </div>
                {audioFile && (
                  <button
                    type="button"
                    className="clear-x"
                    onClick={(e) => {
                      e.stopPropagation();
                      setAudioFile(null);
                      setAudioDur(0);
                    }}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              <div
                className={`drop-tile ${coverFile ? 'has-file' : ''}`}
                onClick={() => coverInputRef.current?.click()}
              >
                <input
                  ref={coverInputRef}
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) setCoverFile(f);
                  }}
                />
                <ImageIcon size={18} />
                <div className="drop-text">
                  <strong>{coverFile ? coverFile.name : 'Cover Art (Optional)'}</strong>
                  <span>JPG, PNG, WebP — shapes stage colors</span>
                </div>
                {coverFile && (
                  <button
                    type="button"
                    className="clear-x"
                    onClick={(e) => {
                      e.stopPropagation();
                      setCoverFile(null);
                    }}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            </div>

            <div className="field-row-3">
              <div>
                <label className="field-label-sm">Title override</label>
                <input
                  type="text"
                  value={pasteTitle}
                  onChange={(e) => setPasteTitle(e.target.value)}
                  placeholder="Auto-detected"
                />
              </div>
              <div>
                <label className="field-label-sm">Artist</label>
                <input
                  type="text"
                  value={pasteArtist}
                  onChange={(e) => setPasteArtist(e.target.value)}
                  placeholder="Optional"
                />
              </div>
              <div>
                <label className="field-label-sm">Extra mood / tags</label>
                <input
                  type="text"
                  value={pasteStyle}
                  onChange={(e) => setPasteStyle(e.target.value)}
                  placeholder="e.g. calm, rain, acoustic"
                />
              </div>
            </div>

            {audioFile && (
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={pasteAutoSync}
                  onChange={(e) => setPasteAutoSync(e.target.checked)}
                  disabled={!hasApiKey}
                />
                <span>Auto-sync word timestamps to audio with Gemini AI</span>
              </label>
            )}

            <div className="modal-foot">
              <button type="button" className="btn-ghost" onClick={onClose}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn-accent"
                disabled={working || (!rawLyrics.trim() && !audioFile)}
              >
                {working ? (
                  <>
                    <Loader2 size={15} className="spin" />
                    Saving…
                  </>
                ) : (
                  'Create Karaoke Stage'
                )}
              </button>
            </div>
          </form>
        )}

        {/* TAB 4: BATCH LINKS QUEUE */}
        {tab === 'batch' && (
          <form className="modal-body" onSubmit={handleImportBatch}>
            <label className="field-label">Paste multiple Suno or YouTube URLs (one per line)</label>
            <textarea
              rows={8}
              value={batchText}
              onChange={(e) => setBatchText(e.target.value)}
              placeholder={
                'https://suno.com/song/...\nhttps://www.youtube.com/watch?v=...\nhttps://youtu.be/...'
              }
            />
            <p className="field-hint">
              Automatically detects Suno vs YouTube links, extracts lyrics &amp; cover art, and adds every track to your library in one shot. You can also drop multiple MP3/FLAC files straight onto the app window!
            </p>
            {batchProgress && (
              <div className="alert-banner alert-info">
                {working && <Loader2 size={14} className="spin" />}
                <span>{batchProgress}</span>
              </div>
            )}
            <div className="modal-foot">
              <button type="button" className="btn-ghost" onClick={onClose}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn-accent"
                disabled={working || !batchText.trim()}
              >
                {working ? (
                  <>
                    <Loader2 size={15} className="spin" />
                    Importing Batch…
                  </>
                ) : (
                  'Import All Links'
                )}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
