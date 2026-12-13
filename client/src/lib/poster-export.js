// Canvas 2D HD Lyric Quote Poster renderer (Instagram Story / Portrait / Square PNG)

function wrapText(ctx, text, maxWidth) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const w of words) {
    const test = current ? `${current} ${w}` : w;
    if (ctx.measureText(test).width > maxWidth && current) {
      lines.push(current);
      current = w;
    } else {
      current = test;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function loadImage(url) {
  return new Promise((resolve) => {
    if (!url) return resolve(null);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function drawRoundedImage(ctx, img, x, y, w, h, r) {
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.clip();
  const scale = Math.max(w / img.width, h / img.height);
  const dw = img.width * scale;
  const dh = img.height * scale;
  ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  ctx.restore();
}

export const POSTER_FORMATS = {
  portrait: { label: '4:5 Portrait', w: 1080, h: 1350 },
  story: { label: '9:16 Story', w: 1080, h: 1920 },
  square: { label: '1:1 Square', w: 1080, h: 1080 },
};

export const POSTER_STYLES = {
  glow: { label: 'Neon Glass' },
  editorial: { label: 'Editorial Vinyl' },
  obsidian: { label: 'Obsidian Minimal' },
};

export async function renderLyricPoster(canvas, {
  song,
  mood,
  lines = [], // [{ primary, secondary, isRtl }]
  format = 'portrait',
  style = 'glow',
  showSecondary = true,
  showMoodBadge = true,
}) {
  const dims = POSTER_FORMATS[format] || POSTER_FORMATS.portrait;
  canvas.width = dims.w;
  canvas.height = dims.h;
  const ctx = canvas.getContext('2d');
  const { w, h } = dims;
  const pal = mood?.palette || {};
  const bgDeep = pal.bgDeep || '#0d0714';
  const bgMid = pal.bgMid || '#1f102b';
  const orb1 = pal.bgOrb1 || '#ff6eb4';
  const orb2 = pal.bgOrb2 || '#8b5cf6';
  const accent = pal.accent || '#ff8cc6';
  const lit = pal.lit || '#ffe6f3';

  // Deep base gradient (adapts to chosen card style!)
  const baseGrad = ctx.createLinearGradient(0, 0, w, h);
  if (style === 'obsidian') {
    baseGrad.addColorStop(0, '#09090d');
    baseGrad.addColorStop(0.55, '#050508');
    baseGrad.addColorStop(1, '#020204');
  } else if (style === 'editorial') {
    baseGrad.addColorStop(0, bgDeep);
    baseGrad.addColorStop(0.5, '#140c18');
    baseGrad.addColorStop(1, '#09050b');
  } else {
    baseGrad.addColorStop(0, bgMid);
    baseGrad.addColorStop(0.55, bgDeep);
    baseGrad.addColorStop(1, '#050408');
  }
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, w, h);

  // Ambient cover blur
  const cover = await loadImage(song?.coverUrl);
  if (cover && style !== 'obsidian') {
    ctx.save();
    ctx.globalAlpha = style === 'editorial' ? 0.14 : 0.22;
    ctx.filter = 'blur(54px) saturate(1.4)';
    drawRoundedImage(ctx, cover, -80, -80, w + 160, h + 160, 0);
    ctx.restore();
  }

  // Luminous mood orbs
  const drawOrb = (cx, cy, r, col, alpha) => {
    ctx.save();
    ctx.globalAlpha = alpha;
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, col);
    g.addColorStop(1, 'transparent');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };
  if (style === 'obsidian') {
    drawOrb(w * 0.5, h * 0.2, w * 0.55, accent, 0.12);
  } else if (style === 'editorial') {
    drawOrb(w * 0.82, h * 0.18, w * 0.52, orb1, 0.22);
    drawOrb(w * 0.2, h * 0.86, w * 0.52, orb2, 0.18);
  } else {
    drawOrb(w * 0.18, h * 0.16, w * 0.62, orb1, 0.34);
    drawOrb(w * 0.85, h * 0.82, w * 0.68, orb2, 0.3);
  }

  // Vignette
  const vig = ctx.createRadialGradient(w * 0.5, h * 0.45, w * 0.15, w * 0.5, h * 0.5, h * 0.82);
  vig.addColorStop(0, 'rgba(0,0,0,0)');
  vig.addColorStop(1, 'rgba(0,0,0,0.62)');
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, w, h);

  // Subtle inner frame glass border
  const pad = 76;
  ctx.save();
  ctx.fillStyle =
    style === 'obsidian'
      ? 'rgba(18, 18, 22, 0.82)'
      : style === 'editorial'
        ? 'rgba(14, 10, 20, 0.68)'
        : 'rgba(12, 10, 18, 0.44)';
  ctx.strokeStyle = style === 'editorial' ? accent : 'rgba(255,255,255,0.14)';
  ctx.lineWidth = style === 'editorial' ? 2.5 : 2;
  ctx.beginPath();
  ctx.roundRect(pad, pad, w - pad * 2, h - pad * 2, style === 'editorial' ? 24 : 48);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  // Top Header: Cover Art + Song Title + Artist
  const innerX = pad + 64;
  const innerW = w - (pad + 64) * 2;
  const headerY = pad + 64;
  const thumb = 124;

  if (cover) {
    drawRoundedImage(ctx, cover, innerX, headerY, thumb, thumb, 26);
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(innerX, headerY, thumb, thumb, 26);
    ctx.stroke();
  } else {
    const cg = ctx.createLinearGradient(innerX, headerY, innerX + thumb, headerY + thumb);
    cg.addColorStop(0, orb1);
    cg.addColorStop(1, bgDeep);
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.roundRect(innerX, headerY, thumb, thumb, 26);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = '700 54px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('♪', innerX + thumb / 2, headerY + thumb / 2);
  }

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.font = '800 40px "Plus Jakarta Sans", "Segoe UI", sans-serif';
  const titleLines = wrapText(ctx, song?.title || 'Untitled', innerW - thumb - 34).slice(0, 2);
  titleLines.forEach((tl, i) => {
    ctx.fillText(tl, innerX + thumb + 34, headerY + 52 + i * 44);
  });

  ctx.fillStyle = 'rgba(255,255,255,0.68)';
  ctx.font = '500 26px "Plus Jakarta Sans", "Segoe UI", sans-serif';
  ctx.fillText(
    song?.artist || 'LyricStage',
    innerX + thumb + 34,
    headerY + 52 + titleLines.length * 44 + 6
  );

  // Decorative accent quote bar
  const quoteBarY = headerY + thumb + 56;
  const barGrad = ctx.createLinearGradient(innerX, quoteBarY, innerX + 140, quoteBarY);
  barGrad.addColorStop(0, lit);
  barGrad.addColorStop(1, accent);
  ctx.fillStyle = barGrad;
  ctx.beginPath();
  ctx.roundRect(innerX, quoteBarY, 128, 7, 4);
  ctx.fill();

  // Lyric lines block (vertically centered in available space)
  const contentTop = quoteBarY + 54;
  const contentBottom = h - pad - 118;
  const availH = contentBottom - contentTop;

  const picked = lines.slice(0, 4);
  const primarySize = picked.length <= 1 ? 68 : picked.length === 2 ? 58 : picked.length === 3 ? 50 : 44;
  const secondarySize = Math.round(primarySize * 0.52);

  // Pre-layout blocks to center cleanly
  const laid = [];
  let totalH = 0;
  for (const item of picked) {
    ctx.font = `800 ${primarySize}px "Cairo", "Plus Jakarta Sans", "Segoe UI", sans-serif`;
    const pWrapped = wrapText(ctx, item.primary, innerW);
    let sWrapped = [];
    if (showSecondary && item.secondary && item.secondary !== item.primary) {
      ctx.font = `500 ${secondarySize}px "Cairo", "Plus Jakarta Sans", "Segoe UI", sans-serif`;
      sWrapped = wrapText(ctx, item.secondary, innerW);
    }
    const bh = pWrapped.length * (primarySize * 1.24) + sWrapped.length * (secondarySize * 1.38) + (sWrapped.length ? 12 : 0);
    laid.push({ pWrapped, sWrapped, isRtl: Boolean(item.isRtl), bh });
    totalH += bh;
  }
  const gapY = picked.length > 1 ? Math.min(48, Math.max(22, (availH - totalH) / (picked.length + 1))) : 0;
  totalH += gapY * Math.max(0, laid.length - 1);

  let y = contentTop + Math.max(0, (availH - totalH) / 2) + primarySize;

  for (let i = 0; i < laid.length; i++) {
    const blk = laid[i];
    ctx.direction = blk.isRtl ? 'rtl' : 'ltr';
    ctx.textAlign = blk.isRtl ? 'right' : 'left';
    const xPos = blk.isRtl ? innerX + innerW : innerX;

    ctx.font = `800 ${primarySize}px "Cairo", "Plus Jakarta Sans", "Segoe UI", sans-serif`;
    ctx.shadowColor = accent;
    ctx.shadowBlur = i === 0 ? 28 : 14;
    ctx.fillStyle = i === 0 ? '#ffffff' : 'rgba(255,255,255,0.92)';
    for (const pl of blk.pWrapped) {
      ctx.fillText(pl, xPos, y);
      y += primarySize * 1.24;
    }
    ctx.shadowBlur = 0;

    if (blk.sWrapped.length > 0) {
      y += 4;
      ctx.font = `500 ${secondarySize}px "Cairo", "Plus Jakarta Sans", "Segoe UI", sans-serif`;
      ctx.fillStyle = lit;
      ctx.globalAlpha = 0.85;
      for (const sl of blk.sWrapped) {
        ctx.fillText(sl, xPos, y);
        y += secondarySize * 1.38;
      }
      ctx.globalAlpha = 1;
    }
    y += gapY;
  }

  ctx.direction = 'ltr';
  // Footer watermark + mood badge
  const footY = h - pad - 52;
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.font = '700 22px "Plus Jakarta Sans", sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('LYRICSTAGE', innerX, footY);

  if (showMoodBadge && mood?.label) {
    ctx.textAlign = 'right';
    ctx.fillStyle = accent;
    ctx.font = '600 22px "Plus Jakarta Sans", sans-serif';
    ctx.fillText(`✦ ${mood.label}`, innerX + innerW, footY);
  }
}
