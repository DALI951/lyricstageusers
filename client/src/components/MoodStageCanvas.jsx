import React, { useEffect, useRef } from 'react';

function hexToRgb(hex) {
  if (!hex || typeof hex !== 'string' || !hex.startsWith('#') || hex.length !== 7) {
    return [255, 140, 198];
  }
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function createParticles(mode, width, height) {
  const count =
    mode === 'stars'
      ? 90
      : mode === 'rain'
        ? 62
        : mode === 'embers'
          ? 48
          : mode === 'sparks'
            ? 42
            : mode === 'bokeh'
              ? 28
              : 0;

  return Array.from({ length: count }, () => ({
    x: Math.random() * width,
    y: Math.random() * height,
    r:
      mode === 'bokeh'
        ? 10 + Math.random() * 44
        : mode === 'stars'
          ? 0.7 + Math.random() * 1.9
          : mode === 'embers'
            ? 1.2 + Math.random() * 2.8
            : mode === 'sparks'
              ? 1.5 + Math.random() * 3.2
              : 1 + Math.random() * 1.4,
    vx:
      mode === 'rain'
        ? -18 - Math.random() * 14
        : mode === 'bokeh'
          ? (Math.random() - 0.5) * 14
          : (Math.random() - 0.5) * 26,
    vy:
      mode === 'rain'
        ? 160 + Math.random() * 180
        : mode === 'embers'
          ? -(22 + Math.random() * 48)
          : mode === 'sparks'
            ? -(16 + Math.random() * 36)
            : mode === 'bokeh'
              ? -(6 + Math.random() * 12)
              : (Math.random() - 0.5) * 6,
    alpha: 0.12 + Math.random() * 0.55,
    phase: Math.random() * Math.PI * 2,
    len: mode === 'rain' ? 24 + Math.random() * 48 : 0,
    colorSlot: Math.floor(Math.random() * 3),
  }));
}

export default function MoodStageCanvas({
  mood,
  coverUrl,
  metricsRef,
  sectionIntensity = 'normal',
  reducedMotion = false,
  lowEndMode = false,
}) {
  const canvasRef = useRef(null);
  const moodRef = useRef(mood);
  const intensityRef = useRef(sectionIntensity);

  moodRef.current = mood;
  intensityRef.current = sectionIntensity;

  useEffect(() => {
    if (lowEndMode) return undefined;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    let rafId = 0;
    let width = 0;
    let height = 0;
    let lastTime = performance.now();
    let clock = 0;
    let smoothBoost = 1;
    let currentMode = moodRef.current?.stage?.particleMode || 'bokeh';
    let particles = [];

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      width = Math.max(320, window.innerWidth);
      height = Math.max(240, window.innerHeight);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      particles = createParticles(currentMode, width, height);
    };

    resize();
    window.addEventListener('resize', resize);

    const drawFrame = (now) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      const m = moodRef.current;
      if (!m) {
        rafId = requestAnimationFrame(drawFrame);
        return;
      }

      const mode = m.stage?.particleMode || 'bokeh';
      if (mode !== currentMode) {
        currentMode = mode;
        particles = createParticles(currentMode, width, height);
      }

      const metrics = metricsRef?.current || { bass: 0.08, mid: 0.08, energy: 0.08 };
      const sec = intensityRef.current;
      const targetBoost =
        sec === 'peak'
          ? 1.32
          : sec === 'build'
            ? 1.14
            : sec === 'soft'
              ? 0.78
              : sec === 'whisper'
                ? 0.62
                : 1.0;
      smoothBoost += (targetBoost - smoothBoost) * 0.04;

      const speed = reducedMotion ? 0.08 : (m.stage?.motionSpeed || 0.5) * (0.85 + metrics.energy * 0.9);
      clock += dt * speed;

      const pal = m.palette;
      const orb1 = hexToRgb(pal.bgOrb1);
      const orb2 = hexToRgb(pal.bgOrb2);
      const orb3 = hexToRgb(pal.bgOrb3);
      const orbPalette = [orb1, orb2, orb3];

      // 1. Rich base gradient
      const bgGrad = ctx.createLinearGradient(0, 0, width * 0.6, height);
      bgGrad.addColorStop(0, pal.bgDeep);
      bgGrad.addColorStop(0.55, pal.bgMid);
      bgGrad.addColorStop(1, pal.bgDeep);
      ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, width, height);

      // 2. Soft breathing ambient mesh orbs
      ctx.globalCompositeOperation = 'screen';
      const bassLift = reducedMotion ? 0 : metrics.bass * 0.24 * smoothBoost;
      const midLift = reducedMotion ? 0 : metrics.mid * 0.18 * smoothBoost;

      const orbs = [
        {
          rgb: orb1,
          x: width * (0.24 + 0.13 * Math.sin(clock * 0.42)),
          y: height * (0.34 + 0.12 * Math.cos(clock * 0.35)),
          r: Math.max(width, height) * (0.42 + bassLift * 0.45),
          a: Math.min(0.46, (0.2 + bassLift * 0.7) * smoothBoost),
        },
        {
          rgb: orb2,
          x: width * (0.76 + 0.12 * Math.cos(clock * 0.31 + 1.2)),
          y: height * (0.28 + 0.16 * Math.sin(clock * 0.39 + 0.8)),
          r: Math.max(width, height) * (0.46 + midLift * 0.4),
          a: Math.min(0.42, (0.17 + midLift * 0.65) * smoothBoost),
        },
        {
          rgb: orb3,
          x: width * (0.52 + 0.16 * Math.sin(clock * 0.27 + 2.4)),
          y: height * (0.8 + 0.1 * Math.cos(clock * 0.34 + 1.9)),
          r: Math.max(width, height) * (0.38 + bassLift * 0.35),
          a: Math.min(0.35, (0.14 + metrics.energy * 0.24) * smoothBoost),
        },
      ];

      for (const o of orbs) {
        const g = ctx.createRadialGradient(o.x, o.y, 0, o.x, o.y, o.r);
        g.addColorStop(0, `rgba(${o.rgb[0]}, ${o.rgb[1]}, ${o.rgb[2]}, ${o.a.toFixed(3)})`);
        g.addColorStop(0.5, `rgba(${o.rgb[0]}, ${o.rgb[1]}, ${o.rgb[2]}, ${(o.a * 0.36).toFixed(3)})`);
        g.addColorStop(1, `rgba(${o.rgb[0]}, ${o.rgb[1]}, ${o.rgb[2]}, 0)`);
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, width, height);
      }

      // 3. Mood-specific atmosphere layer
      if (!reducedMotion) {
        if (currentMode === 'grid') {
          // Subtle glowing synthwave perspective horizon grid
          const horizonY = height * 0.62;
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, horizonY, width, height - horizonY);
          ctx.clip();

          const hGlow = ctx.createLinearGradient(0, horizonY, 0, height);
          hGlow.addColorStop(0, `rgba(${orb1[0]}, ${orb1[1]}, ${orb1[2]}, ${(0.22 + metrics.bass * 0.25).toFixed(3)})`);
          hGlow.addColorStop(0.35, `rgba(${orb2[0]}, ${orb2[1]}, ${orb2[2]}, 0.08)`);
          hGlow.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = hGlow;
          ctx.fillRect(0, horizonY, width, height - horizonY);

          ctx.strokeStyle = `rgba(${orb1[0]}, ${orb1[1]}, ${orb1[2]}, ${(0.14 + metrics.bass * 0.22).toFixed(3)})`;
          ctx.lineWidth = 1;
          const scroll = (clock * 0.65) % 1;
          for (let i = 0; i < 14; i++) {
            const p = Math.pow((i + scroll) / 14, 2.15);
            const y = horizonY + p * (height - horizonY);
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(width, y);
            ctx.stroke();
          }
          const cx = width * 0.5;
          for (let k = -10; k <= 10; k++) {
            ctx.beginPath();
            ctx.moveTo(cx + k * 28, horizonY);
            ctx.lineTo(cx + k * (width * 0.16), height);
            ctx.stroke();
          }
          ctx.restore();
        } else {
          const pSpeed = 0.65 + metrics.energy * 1.15;
          for (const p of particles) {
            p.x += p.vx * dt * pSpeed;
            p.y += p.vy * dt * pSpeed;
            p.phase += dt * (1.2 + metrics.energy * 1.6);

            if (p.x < -80) p.x = width + 60;
            if (p.x > width + 80) p.x = -60;
            if (p.y < -80) p.y = height + 60;
            if (p.y > height + 80) p.y = -60;

            const rgb = orbPalette[p.colorSlot];

            if (currentMode === 'bokeh') {
              const pulse = 0.72 + 0.28 * Math.sin(p.phase);
              const rad = p.r * (0.95 + metrics.bass * 0.28);
              const a = p.alpha * 0.26 * pulse * smoothBoost;
              const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, rad);
              g.addColorStop(0, `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a.toFixed(3)})`);
              g.addColorStop(0.65, `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${(a * 0.25).toFixed(3)})`);
              g.addColorStop(1, `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0)`);
              ctx.fillStyle = g;
              ctx.beginPath();
              ctx.arc(p.x, p.y, rad, 0, Math.PI * 2);
              ctx.fill();
            } else if (currentMode === 'rain') {
              ctx.strokeStyle = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${(p.alpha * 0.22).toFixed(3)})`;
              ctx.lineWidth = p.r * 0.75;
              ctx.beginPath();
              ctx.moveTo(p.x, p.y);
              ctx.lineTo(p.x + p.vx * 0.14, p.y + p.len);
              ctx.stroke();
            } else if (currentMode === 'embers') {
              const flicker = 0.55 + 0.45 * Math.sin(p.phase * 2.4);
              const a = Math.min(0.85, p.alpha * 0.7 * flicker * (0.8 + metrics.bass * 0.9));
              const rad = p.r * (1 + metrics.bass * 0.55);
              ctx.fillStyle = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a.toFixed(3)})`;
              ctx.beginPath();
              ctx.arc(p.x + Math.sin(p.phase) * 8, p.y, rad, 0, Math.PI * 2);
              ctx.fill();
            } else if (currentMode === 'sparks') {
              const pop = 0.65 + 0.35 * Math.cos(p.phase * 2.1);
              const s = p.r * (1 + metrics.bass * 0.9) * pop;
              const a = Math.min(0.75, p.alpha * 0.55 * (0.7 + metrics.energy * 1.1));
              ctx.fillStyle = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a.toFixed(3)})`;
              ctx.beginPath();
              ctx.moveTo(p.x, p.y - s * 1.6);
              ctx.lineTo(p.x + s, p.y);
              ctx.lineTo(p.x, p.y + s * 1.6);
              ctx.lineTo(p.x - s, p.y);
              ctx.closePath();
              ctx.fill();
            } else if (currentMode === 'stars') {
              const twinkle = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(p.phase * 1.7));
              const a = p.alpha * 0.72 * twinkle * smoothBoost;
              ctx.fillStyle = `rgba(255, 250, 255, ${a.toFixed(3)})`;
              ctx.beginPath();
              ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
              ctx.fill();
            }
          }
        }
      }

      rafId = requestAnimationFrame(drawFrame);
    };

    rafId = requestAnimationFrame(drawFrame);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
    };
  }, [metricsRef, reducedMotion, lowEndMode]);

  if (lowEndMode) {
    const pal = mood?.palette || {};
    return (
      <div
        className="stage-bg stage-bg-lite"
        aria-hidden="true"
        style={{
          background: `linear-gradient(160deg, ${pal.bgMid || '#1c1024'} 0%, ${pal.bgDeep || '#0d0710'} 100%)`,
        }}
      />
    );
  }

  const grainOpacity = mood?.stage?.tapeGrain ?? 0.04;
  const scanlineOpacity = mood?.stage?.scanlines ?? 0;
  const vignetteStrength = mood?.stage?.vignette ?? 0.56;

  return (
    <div className="stage-bg" aria-hidden="true">
      <canvas ref={canvasRef} className="stage-bg-canvas" />
      {coverUrl && (
        <div
          className="stage-bg-cover-wash"
          style={{
            backgroundImage: `url("${coverUrl}")`,
            filter: `blur(${mood?.stage?.blurAmount || 78}px) saturate(1.45) brightness(0.45)`,
          }}
        />
      )}
      {grainOpacity > 0.005 && (
        <div className="stage-texture-grain" style={{ opacity: grainOpacity }} />
      )}
      {scanlineOpacity > 0.005 && (
        <div className="stage-texture-scanlines" style={{ opacity: scanlineOpacity }} />
      )}
      <div
        className="stage-vignette"
        style={{
          background: `radial-gradient(ellipse at 50% 45%, transparent 28%, rgba(4, 3, 8, ${vignetteStrength}) 100%)`,
        }}
      />
    </div>
  );
}
