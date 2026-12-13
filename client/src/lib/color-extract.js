// Extracts rich, high-contrast ambient colors from a local cached album cover
// and harmonizes them into the active mood preset while guaranteeing lyric legibility.

function rgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = (g - b) / d + (g < b ? 6 : 0);
        break;
      case g:
        h = (b - r) / d + 2;
        break;
      default:
        h = (r - g) / d + 4;
    }
    h /= 6;
  }
  return [h * 360, s, l];
}

function hslToHex(h, s, l) {
  h = ((h % 360) + 360) % 360;
  s = Math.max(0, Math.min(1, s));
  l = Math.max(0, Math.min(1, l));
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const toHex = (v) =>
    Math.round((v + m) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function hexToRgba(hex, alpha) {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

const cache = new Map();

export function extractCoverColors(imageUrl) {
  if (!imageUrl) return Promise.resolve(null);
  if (cache.has(imageUrl)) return Promise.resolve(cache.get(imageUrl));

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const size = 36;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);

        // 18 hue buckets (20 deg each) weighted by saturation & mid-luminance vibrancy
        const buckets = Array.from({ length: 18 }, () => ({
          weight: 0,
          hSin: 0,
          hCos: 0,
          sSum: 0,
          lSum: 0,
        }));

        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3];
          if (a < 120) continue;
          const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
          if (l < 0.08 || l > 0.94) continue;
          const vibrancy = Math.pow(s, 1.35) * (1 - Math.abs(l - 0.52) * 1.1) + 0.04;
          const bIdx = Math.floor(h / 20) % 18;
          const rad = (h * Math.PI) / 180;
          buckets[bIdx].weight += vibrancy;
          buckets[bIdx].hSin += Math.sin(rad) * vibrancy;
          buckets[bIdx].hCos += Math.cos(rad) * vibrancy;
          buckets[bIdx].sSum += s * vibrancy;
          buckets[bIdx].lSum += l * vibrancy;
        }

        const ranked = buckets
          .filter((b) => b.weight > 0.6)
          .map((b) => {
            const h = ((Math.atan2(b.hSin, b.hCos) * 180) / Math.PI + 360) % 360;
            return {
              weight: b.weight,
              h,
              s: b.sSum / b.weight,
              l: b.lSum / b.weight,
            };
          })
          .sort((a, b) => b.weight - a.weight);

        if (ranked.length === 0 || ranked[0].s < 0.14) {
          cache.set(imageUrl, null);
          resolve(null);
          return;
        }

        const primary = ranked[0];
        const secondary =
          ranked.find((c) => {
            const diff = Math.abs(c.h - primary.h);
            return Math.min(diff, 360 - diff) >= 34;
          }) || { h: (primary.h + 42) % 360, s: Math.max(0.45, primary.s * 0.85), l: 0.55 };

        const tertiary =
          ranked.find((c) => {
            const d1 = Math.min(Math.abs(c.h - primary.h), 360 - Math.abs(c.h - primary.h));
            const d2 = Math.min(Math.abs(c.h - secondary.h), 360 - Math.abs(c.h - secondary.h));
            return d1 >= 42 && d2 >= 32;
          }) || { h: (primary.h - 28 + 360) % 360, s: Math.max(0.42, primary.s * 0.8), l: 0.66 };

        const result = {
          bgDeep: hslToHex(primary.h, Math.min(0.48, primary.s * 0.68), 0.055),
          bgMid: hslToHex(primary.h, Math.min(0.5, primary.s * 0.65), 0.115),
          bgOrb1: hslToHex(primary.h, Math.min(0.88, Math.max(0.52, primary.s * 1.1)), 0.56),
          bgOrb2: hslToHex(secondary.h, Math.min(0.82, Math.max(0.45, secondary.s * 1.05)), 0.5),
          bgOrb3: hslToHex(tertiary.h, Math.min(0.78, Math.max(0.45, tertiary.s)), 0.62),
          accent: hslToHex(primary.h, Math.min(0.92, Math.max(0.58, primary.s * 1.15)), 0.69),
          lit: hslToHex(primary.h, Math.min(0.92, Math.max(0.55, primary.s * 1.05)), 0.81),
        };
        cache.set(imageUrl, result);
        resolve(result);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = imageUrl;
  });
}

export function buildEffectiveMood(baseMood, coverColors, useCoverPalette = true) {
  if (!baseMood) return null;
  if (!useCoverPalette || !coverColors || baseMood.source === 'manual') {
    return baseMood;
  }
  const p = baseMood.palette;
  const accent = coverColors.accent || p.accent;
  const lit = coverColors.lit || p.lit;
  return {
    ...baseMood,
    palette: {
      ...p,
      bgDeep: coverColors.bgDeep || p.bgDeep,
      bgMid: coverColors.bgMid || p.bgMid,
      bgOrb1: coverColors.bgOrb1 || p.bgOrb1,
      bgOrb2: coverColors.bgOrb2 || p.bgOrb2,
      bgOrb3: coverColors.bgOrb3 || p.bgOrb3,
      accent,
      accentSoft: hexToRgba(accent, 0.24),
      surfaceBorder: hexToRgba(accent, 0.21),
      lit,
      glow: hexToRgba(lit, 0.6),
    },
  };
}
