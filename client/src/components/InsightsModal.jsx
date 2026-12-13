import React, { useEffect, useState } from 'react';
import { BookOpen, Loader2, RefreshCw, Sparkles, X } from 'lucide-react';
import { api } from '../lib/api.js';

export default function InsightsModal({ open, song, hasApiKey, onClose, onSongUpdated, onOpenSettings }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const insights = song?.insights || null;

  const generate = async (force = false) => {
    if (!song) return;
    setLoading(true);
    setError('');
    try {
      const res = await api.getSongInsights(song.id, force);
      if (res.song) onSongUpdated(res.song);
    } catch (err) {
      setError(err?.message || 'Could not generate AI song insights.');
      if (err?.code === 'NO_KEY') onOpenSettings?.();
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open && song && !song.insights?.summary && hasApiKey && !loading) {
      generate(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, song?.id]);

  if (!open || !song) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-wide" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-head">
          <div>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <BookOpen size={18} />
              Song Meaning &amp; Vocab
            </h2>
            <p className="modal-sub">{song.title}{song.artist ? ` · ${song.artist}` : ''}</p>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            {insights && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                disabled={loading}
                onClick={() => generate(true)}
                title="Regenerate analysis"
              >
                <RefreshCw size={12} className={loading ? 'spin' : ''} />
                Refresh
              </button>
            )}
            <button type="button" className="icon-btn" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="modal-body">
          {loading ? (
            <div className="insights-loading">
              <Loader2 size={24} className="spin" />
              <p>Analyzing lyrics, emotional arc &amp; pronunciation nuances with Gemini…</p>
            </div>
          ) : error ? (
            <div className="alert-banner alert-error">
              <span>{error}</span>
            </div>
          ) : insights ? (
            <div className="insights-content">
              <div className="insights-block">
                <div className="pop-section-label">Story &amp; Meaning</div>
                <p className="insights-lead">{insights.summary}</p>
                {insights.themes?.length > 0 && (
                  <div className="insights-tags">
                    {insights.themes.map((t, i) => (
                      <span key={i} className="meta-pill meta-pill-good">{t}</span>
                    ))}
                  </div>
                )}
              </div>

              {insights.emotionalArc && (
                <div className="insights-block">
                  <div className="pop-section-label">Emotional Arc</div>
                  <p className="insights-copy">{insights.emotionalArc}</p>
                </div>
              )}

              {insights.vocalTips?.length > 0 && (
                <div className="insights-block">
                  <div className="pop-section-label">Vocal &amp; Karaoke Delivery Tips</div>
                  <ul className="insights-tips">
                    {insights.vocalTips.map((tip, i) => (
                      <li key={i}>{tip}</li>
                    ))}
                  </ul>
                </div>
              )}

              {insights.vocabulary?.length > 0 && (
                <div className="insights-block">
                  <div className="pop-section-label">Key Phrases, Idioms &amp; Pronunciation</div>
                  <div className="vocab-grid">
                    {insights.vocabulary.map((v, i) => (
                      <div key={i} className="vocab-card">
                        <div className="vocab-term">{v.term}</div>
                        <div className="vocab-phonetic">“{v.phonetic}”</div>
                        <div className="vocab-meaning">{v.meaning}</div>
                        {v.note && <div className="vocab-note">{v.note}</div>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="insights-loading">
              <Sparkles size={26} />
              <p>Generate cached liner notes, themes, vocal delivery tips, and plain-English pronunciation cards for this song.</p>
              <button type="button" className="btn-accent" onClick={() => generate(false)}>
                Analyze Song with Gemini
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
