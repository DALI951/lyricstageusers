import React, { useEffect, useMemo, useState } from 'react';
import { Check, Copy, ExternalLink, QrCode, RefreshCw, Tv, Wifi, X } from 'lucide-react';
import { api } from '../lib/api.js';
import { qrToSvgDataUri } from '../lib/qr-svg.js';

export default function TvCastModal({ open, onClose, onNotify = null }) {
  const [info, setInfo] = useState(null);
  const [loading, setLoading] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState('');

  const loadInfo = async () => {
    setLoading(true);
    try {
      const data = await api.networkInfo();
      setInfo(data);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) loadInfo();
  }, [open]);

  const primaryTvUrl =
    info?.tvLanUrls?.[0] ||
    info?.tvLocalUrl ||
    (typeof window !== 'undefined' ? `${window.location.origin}/tv` : '');
  const localTvUrl =
    info?.tvLocalUrl ||
    (typeof window !== 'undefined' ? `${window.location.origin}/tv` : '');
  const allLanTvUrls = info?.tvLanUrls || [];
  const qrSrc = useMemo(() => {
    if (!open || !primaryTvUrl) return '';
    try {
      return qrToSvgDataUri(primaryTvUrl);
    } catch {
      return '';
    }
  }, [open, primaryTvUrl]);

  if (!open) return null;

  const copyUrl = async (url) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(url);
      onNotify?.('TV Stage URL copied!', 'good', 2000);
      setTimeout(() => setCopiedUrl(''), 2200);
    } catch {
      onNotify?.('Copy failed — select the URL manually.', 'error');
    }
  };

  const openTvWindow = () => {
    const win = window.open(localTvUrl, 'LyricStagePartyTV', 'width=1280,height=720');
    if (!win) {
      onNotify?.('Popup blocked — open the URL in a new browser tab.', 'error');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-tv-cast" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="modal-head">
          <div>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Tv size={18} />
              Party / TV Cast Mode
            </h2>
            <p className="modal-sub">
              Full-screen live-synced karaoke display for Smart TVs, projectors, tablets &amp; Chromecast
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="studio-card" style={{ marginBottom: 12 }}>
          <div className="sc-row-head">
            <span className="sc-label">
              <Wifi size={13} /> Open on any Smart TV, Tablet, or Phone (Same Wi-Fi)
            </span>
            <button type="button" className="chip-mini" onClick={loadInfo} disabled={loading}>
              <RefreshCw size={11} className={loading ? 'spin' : ''} /> Refresh
            </button>
          </div>

          <div className="tv-url-qr-layout">
            {qrSrc && (
              <div className="qr-badge-box" title="Scan with your phone, tablet, or Smart TV camera">
                <img src={qrSrc} alt="Scan to open Party TV Stage" width={112} height={112} />
                <span><QrCode size={11} /> Scan to Open</span>
              </div>
            )}
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="tv-url-hero">
                <code className="tv-url-code">{primaryTvUrl}</code>
                <button type="button" className="btn-accent btn-sm" onClick={() => copyUrl(primaryTvUrl)}>
                  {copiedUrl === primaryTvUrl ? <Check size={14} /> : <Copy size={14} />}
                  {copiedUrl === primaryTvUrl ? 'Copied' : 'Copy'}
                </button>
              </div>
              <p className="studio-hint" style={{ marginTop: 8 }}>
                Point any phone or tablet camera on the same Wi-Fi at the QR code to launch the live-synced Party Karaoke screen instantly!
              </p>
            </div>
          </div>

          {allLanTvUrls.length > 1 && (
            <div style={{ marginTop: 10 }}>
              <div className="studio-hint" style={{ marginBottom: 6 }}>Other local network addresses:</div>
              <div className="tv-alt-urls">
                {allLanTvUrls.slice(1).map((u) => (
                  <button
                    key={u}
                    type="button"
                    className="chip-mini"
                    onClick={() => copyUrl(u)}
                    title="Copy URL"
                  >
                    {u}
                  </button>
                ))}
              </div>
            </div>
          )}

          {!info?.lanEnabled && (
            <p className="studio-err" style={{ marginTop: 8 }}>
              Local Wi-Fi sharing is currently disabled in this session. Restart LyricStage normally to allow TVs and phones on your Wi-Fi to connect.
            </p>
          )}
        </div>

        <div className="studio-card" style={{ marginBottom: 14 }}>
          <div className="sc-row-head">
            <span className="sc-label">Second Monitor / Chromecast / AirPlay</span>
            <span className="mono-val">
              {Math.max(0, (info?.sseClients || 1) - 1)} external screen{((info?.sseClients || 1) - 1) === 1 ? '' : 's'} connected
            </span>
          </div>
          <p className="studio-hint" style={{ marginBottom: 10 }}>
            Open a clean full-screen lyric stage window on this PC, drag it to your HDMI TV / projector, or use Chrome/Edge <strong>Cast Tab</strong> to beam it to Chromecast.
          </p>
          <div className="studio-quick-row">
            <button type="button" className="btn-accent btn-sm" onClick={openTvWindow}>
              <ExternalLink size={14} />
              Open TV Stage Window
            </button>
            <button type="button" className="btn-ghost btn-sm" onClick={() => copyUrl(localTvUrl)}>
              <Copy size={13} />
              Copy Localhost URL
            </button>
          </div>
        </div>

        <div className="tv-tips-row">
          <span>• Stays live-synced at 60fps with PC playback</span>
          <span>• Works with dual-track translations &amp; mood backgrounds</span>
          <span>• Hover bottom bar on TV for Fullscreen, Font Size &amp; Pause/Next</span>
        </div>
      </div>
    </div>
  );
}
