import React, { useEffect, useRef } from 'react';

export const VISUALIZER_STYLES = [
  { id: 'ribbon', label: 'Silk Ribbon' },
  { id: 'wave', label: 'Oscilloscope' },
  { id: 'bars', label: 'Neon Bars' },
  { id: 'vu', label: 'Analog VU' },
  { id: 'halo', label: 'Aurora Halo' },
  { id: 'prism', label: 'Prism Mirror' },
];

export default function VisualizerCanvas({ mood, metricsRef, height = 48, className = '', disabled = false }) {
  const canvasRef = useRef(null);
  const moodRef = useRef(mood);
  moodRef.current = mood;

  useEffect(() => {
    if (disabled) return undefined;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    let rafId = 0;
    let phase = 0;
    let last = performance.now();

    const draw = (now) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = canvas.clientWidth || 300;
      const h = canvas.clientHeight || height;
      if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
        canvas.width = Math.floor(w * dpr);
        canvas.height = Math.floor(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const m = moodRef.current;
      const style = m?.stage?.visualizer || 'ribbon';
      const accent = m?.palette?.accent || '#ff8cc6';
      const lit = m?.palette?.lit || '#ffb3db';
      const orb2 = m?.palette?.bgOrb2 || '#8b5cf6';
      const orb3 = m?.palette?.bgOrb3 || '#38bdf8';
      const metrics = metricsRef?.current || { bass: 0.08, mid: 0.08, energy: 0.08, bins: new Float32Array(32) };
      const bins = metrics.bins || new Float32Array(32);

      phase += dt * (1.8 + metrics.energy * 3.8);

      const grad = ctx.createLinearGradient(0, 0, w, 0);
      grad.addColorStop(0, orb2);
      grad.addColorStop(0.5, lit);
      grad.addColorStop(1, accent);

      if (style === 'bars') {
        const count = 28;
        const gap = 4;
        const barW = Math.max(3, (w - gap * (count - 1)) / count);
        ctx.fillStyle = grad;
        for (let i = 0; i < count; i++) {
          const v = Math.min(1, Math.max(0.06, bins[i] || 0.08));
          const bh = Math.max(4, v * (h - 4));
          const x = i * (barW + gap);
          const y = (h - bh) / 2;
          ctx.globalAlpha = 0.55 + v * 0.45;
          ctx.beginPath();
          ctx.roundRect(x, y, barW, bh, barW / 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      } else if (style === 'prism') {
        // Symmetrical center-out mirrored neon prism spectrum with glowing horizon line
        const half = 18;
        const gap = 3;
        const cx = w / 2;
        const cy = h * 0.56;
        const slot = Math.max(3, (w * 0.48 - gap * half) / half);
        for (let i = 0; i < half; i++) {
          const v = Math.min(1, Math.max(0.05, bins[Math.min(31, i)] || 0.07));
          const upH = Math.max(3, v * (h * 0.5));
          const downH = upH * 0.52;
          const dx = i * (slot + gap) + 2;
          ctx.fillStyle = i < 6 ? lit : i < 12 ? accent : orb2;
          ctx.globalAlpha = 0.72 + v * 0.28;
          ctx.beginPath();
          ctx.roundRect(cx + dx, cy - upH, slot, upH, 2);
          ctx.roundRect(cx - dx - slot, cy - upH, slot, upH, 2);
          ctx.fill();

          // Soft mirror reflection
          ctx.globalAlpha = 0.26 + v * 0.14;
          ctx.beginPath();
          ctx.roundRect(cx + dx, cy + 2, slot, downH, 2);
          ctx.roundRect(cx - dx - slot, cy + 2, slot, downH, 2);
          ctx.fill();
        }
        ctx.globalAlpha = 0.35;
        ctx.fillStyle = grad;
        ctx.fillRect(w * 0.04, cy, w * 0.92, 1.2);
        ctx.globalAlpha = 1;
      } else if (style === 'halo') {
        // Dual elliptical aurora halo ribbons + shimmering harmonic pearls
        const cx = w / 2;
        const cy = h / 2;
        const rx = w * 0.42;
        const ry = Math.max(8, h * 0.32);
        const pts = 48;
        for (let ring = 0; ring < 2; ring++) {
          ctx.beginPath();
          for (let i = 0; i <= pts; i++) {
            const a = (i / pts) * Math.PI * 2 + phase * (ring === 0 ? 0.55 : -0.4);
            const b = bins[i % 24] || 0.08;
            const pulse = 1 + (b * 0.34 + metrics.bass * 0.22) * (ring === 0 ? 1 : 0.7);
            const x = cx + Math.cos(a) * rx * pulse;
            const y = cy + Math.sin(a) * ry * (0.72 + b * 0.65);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.closePath();
          ctx.strokeStyle = ring === 0 ? grad : orb3;
          ctx.lineWidth = ring === 0 ? 2.2 : 1.2;
          ctx.globalAlpha = ring === 0 ? 0.88 : 0.45;
          ctx.stroke();
        }
        for (let k = 0; k < 12; k++) {
          const a = (k / 12) * Math.PI * 2 + phase * 0.7;
          const v = bins[k * 2] || 0.08;
          const x = cx + Math.cos(a) * rx * (0.65 + v * 0.4);
          const y = cy + Math.sin(a) * ry * (0.6 + v * 0.5);
          ctx.fillStyle = k % 2 === 0 ? lit : accent;
          ctx.globalAlpha = 0.5 + v * 0.5;
          ctx.beginPath();
          ctx.arc(x, y, 1.8 + v * 2.8, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      } else if (style === 'vu') {
        const count = 22;
        const gap = 5;
        const barW = Math.max(4, (w - gap * (count - 1)) / count);
        const segH = 4;
        const segGap = 2.5;
        const maxSegs = Math.max(3, Math.floor(h / (segH + segGap)));
        for (let i = 0; i < count; i++) {
          const v = Math.min(1, bins[i] || 0.06);
          const activeSegs = Math.max(1, Math.round(v * maxSegs));
          const x = i * (barW + gap);
          for (let s = 0; s < maxSegs; s++) {
            const y = h - (s + 1) * (segH + segGap);
            ctx.fillStyle = s < activeSegs ? (s > maxSegs * 0.72 ? lit : accent) : 'rgba(255,255,255,0.08)';
            ctx.globalAlpha = s < activeSegs ? 0.92 : 0.4;
            ctx.beginPath();
            ctx.roundRect(x, y, barW, segH, 2);
            ctx.fill();
          }
        }
        ctx.globalAlpha = 1;
      } else if (style === 'wave') {
        const cy = h / 2;
        ctx.strokeStyle = grad;
        ctx.lineWidth = 2;
        ctx.globalAlpha = 0.82;
        ctx.beginPath();
        const pts = 64;
        for (let i = 0; i <= pts; i++) {
          const t = i / pts;
          const env = Math.sin(t * Math.PI);
          const bIdx = Math.min(31, Math.floor(t * 31));
          const amp = (3 + (bins[bIdx] || 0.08) * (h * 0.44)) * env;
          const y = cy + Math.sin(t * 14 + phase) * amp;
          if (i === 0) ctx.moveTo(t * w, y);
          else ctx.lineTo(t * w, y);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      } else {
        const cy = h / 2;
        for (let layer = 0; layer < 2; layer++) {
          ctx.beginPath();
          const pts = 56;
          for (let i = 0; i <= pts; i++) {
            const t = i / pts;
            const env = Math.pow(Math.sin(t * Math.PI), 1.35);
            const bIdx = Math.min(31, Math.floor(Math.abs(t - 0.5) * 2 * 26));
            const amp = (2.5 + (bins[bIdx] || 0.08) * (h * 0.46) + metrics.bass * 6) * env;
            const freq = layer === 0 ? 10.5 : 15;
            const offset = layer === 0 ? 0 : 1.7;
            const y = cy + Math.sin(t * freq - phase * (layer === 0 ? 1 : -0.78) + offset) * amp * (layer === 0 ? 1 : 0.6);
            if (i === 0) ctx.moveTo(t * w, y);
            else ctx.lineTo(t * w, y);
          }
          ctx.strokeStyle = layer === 0 ? grad : accent;
          ctx.lineWidth = layer === 0 ? 2.4 : 1.3;
          ctx.globalAlpha = layer === 0 ? 0.92 : 0.42;
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }

      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, [metricsRef, height, disabled]);

  if (disabled) return null;

  return (
    <canvas
      ref={canvasRef}
      className={`visualizer-canvas ${className}`}
      style={{ height: `${height}px` }}
      aria-hidden="true"
    />
  );
}
