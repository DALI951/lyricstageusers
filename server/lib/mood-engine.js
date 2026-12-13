/**
 * Dynamic Mood & Visual Identity Engine
 *
 * Maps a song's style tags, BPM, title, and lyric tone to one of 8 cohesive
 * visual archetypes — each with distinct palette, typography pairing,
 * Canvas 2D living stage particles, analog/digital textures, visualizer style,
 * and karaoke word highlight physics.
 */

export const MOOD_PRESETS = {
  dreamy: {
    id: 'dreamy',
    label: 'Dreamy Synth',
    tagline: 'Soft analog glow & tape haze',
    energy: 0.36,
    palette: {
      bgDeep: '#120814',
      bgMid: '#241029',
      bgOrb1: '#ff6eb4',
      bgOrb2: '#8b5cf6',
      bgOrb3: '#fda4af',
      surface: 'rgba(30, 14, 34, 0.56)',
      surfaceBorder: 'rgba(255, 182, 217, 0.18)',
      accent: '#ff8cc6',
      accentSoft: 'rgba(255, 140, 198, 0.24)',
      lit: '#ffb3db',
      litEdge: '#ffe6f3',
      unlit: 'rgba(255, 236, 246, 0.42)',
      glow: 'rgba(255, 122, 192, 0.62)',
      textPrimary: '#fff4fa',
      textMuted: 'rgba(255, 224, 240, 0.66)',
    },
    fonts: {
      display: '"Fraunces", "Georgia", serif',
      lyrics: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
      ui: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
      displayStyle: 'italic',
      lyricWeight: 700,
      lyricTracking: '-0.015em',
    },
    stage: {
      particleMode: 'bokeh',
      visualizer: 'ribbon',
      motionSpeed: 0.48,
      lyricMotion: 'silk',
      artShape: 'rounded',
      vinylSheen: false,
      tapeGrain: 0.085,
      scanlines: 0.06,
      vignette: 0.58,
      blurAmount: 78,
    },
  },

  calm: {
    id: 'calm',
    label: 'Calm & Intimate',
    tagline: 'Quiet midnight air & gentle warmth',
    energy: 0.2,
    palette: {
      bgDeep: '#091118',
      bgMid: '#12222d',
      bgOrb1: '#5eead4',
      bgOrb2: '#38bdf8',
      bgOrb3: '#a7f3d0',
      surface: 'rgba(13, 25, 34, 0.58)',
      surfaceBorder: 'rgba(167, 243, 208, 0.15)',
      accent: '#7dd3fc',
      accentSoft: 'rgba(125, 211, 252, 0.2)',
      lit: '#d8f3ff',
      litEdge: '#ffffff',
      unlit: 'rgba(224, 242, 254, 0.36)',
      glow: 'rgba(125, 211, 252, 0.45)',
      textPrimary: '#f0f9ff',
      textMuted: 'rgba(204, 232, 244, 0.62)',
    },
    fonts: {
      display: '"Fraunces", "Georgia", serif',
      lyrics: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
      ui: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
      displayStyle: 'normal',
      lyricWeight: 600,
      lyricTracking: '0.002em',
    },
    stage: {
      particleMode: 'rain',
      visualizer: 'wave',
      motionSpeed: 0.28,
      lyricMotion: 'breath',
      artShape: 'rounded',
      vinylSheen: false,
      tapeGrain: 0.035,
      scanlines: 0,
      vignette: 0.64,
      blurAmount: 96,
    },
  },

  energetic: {
    id: 'energetic',
    label: 'Kinetic Pop',
    tagline: 'Vibrant pulse & spring-loaded beats',
    energy: 0.88,
    palette: {
      bgDeep: '#0e071a',
      bgMid: '#1e1038',
      bgOrb1: '#ff4d8d',
      bgOrb2: '#facc15',
      bgOrb3: '#22d3ee',
      surface: 'rgba(22, 12, 42, 0.56)',
      surfaceBorder: 'rgba(255, 255, 255, 0.18)',
      accent: '#ff6b9d',
      accentSoft: 'rgba(255, 107, 157, 0.28)',
      lit: '#ffe45e',
      litEdge: '#ffffff',
      unlit: 'rgba(255, 255, 255, 0.38)',
      glow: 'rgba(255, 212, 59, 0.68)',
      textPrimary: '#ffffff',
      textMuted: 'rgba(241, 232, 255, 0.72)',
    },
    fonts: {
      display: '"Syne", "Space Grotesk", sans-serif',
      lyrics: '"Space Grotesk", "Plus Jakarta Sans", sans-serif',
      ui: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
      displayStyle: 'normal',
      lyricWeight: 700,
      lyricTracking: '-0.025em',
    },
    stage: {
      particleMode: 'sparks',
      visualizer: 'bars',
      motionSpeed: 1.25,
      lyricMotion: 'pop',
      artShape: 'rounded',
      vinylSheen: false,
      tapeGrain: 0.02,
      scanlines: 0,
      vignette: 0.42,
      blurAmount: 64,
    },
  },

  cyber: {
    id: 'cyber',
    label: 'Cyber Synthwave',
    tagline: 'Electric neon & retro horizon grid',
    energy: 0.78,
    palette: {
      bgDeep: '#050611',
      bgMid: '#100c2b',
      bgOrb1: '#00f5d4',
      bgOrb2: '#f72585',
      bgOrb3: '#4361ee',
      surface: 'rgba(8, 11, 28, 0.66)',
      surfaceBorder: 'rgba(0, 245, 212, 0.22)',
      accent: '#00f5d4',
      accentSoft: 'rgba(0, 245, 212, 0.2)',
      lit: '#4dfce5',
      litEdge: '#ffffff',
      unlit: 'rgba(218, 235, 255, 0.36)',
      glow: 'rgba(0, 245, 212, 0.7)',
      textPrimary: '#eefcff',
      textMuted: 'rgba(176, 216, 235, 0.68)',
    },
    fonts: {
      display: '"Syne", "Space Grotesk", sans-serif',
      lyrics: '"Space Grotesk", "Segoe UI", sans-serif',
      ui: '"JetBrains Mono", "Consolas", monospace',
      displayStyle: 'normal',
      lyricWeight: 700,
      lyricTracking: '-0.01em',
    },
    stage: {
      particleMode: 'grid',
      visualizer: 'bars',
      motionSpeed: 1.0,
      lyricMotion: 'neon',
      artShape: 'sharp',
      vinylSheen: false,
      tapeGrain: 0.04,
      scanlines: 0.11,
      vignette: 0.54,
      blurAmount: 60,
    },
  },

  intense: {
    id: 'intense',
    label: 'Ember & Impact',
    tagline: 'High-contrast stage heat & bass punch',
    energy: 0.94,
    palette: {
      bgDeep: '#0d0607',
      bgMid: '#240b0e',
      bgOrb1: '#ef4444',
      bgOrb2: '#f97316',
      bgOrb3: '#fbbf24',
      surface: 'rgba(26, 10, 12, 0.64)',
      surfaceBorder: 'rgba(249, 115, 22, 0.22)',
      accent: '#fb923c',
      accentSoft: 'rgba(249, 115, 22, 0.24)',
      lit: '#ffd166',
      litEdge: '#fff7ed',
      unlit: 'rgba(255, 237, 224, 0.36)',
      glow: 'rgba(249, 115, 22, 0.72)',
      textPrimary: '#fff7f2',
      textMuted: 'rgba(248, 212, 196, 0.66)',
    },
    fonts: {
      display: '"Syne", "Space Grotesk", sans-serif',
      lyrics: '"Space Grotesk", "Segoe UI", sans-serif',
      ui: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
      displayStyle: 'normal',
      lyricWeight: 800,
      lyricTracking: '-0.025em',
    },
    stage: {
      particleMode: 'embers',
      visualizer: 'bars',
      motionSpeed: 1.35,
      lyricMotion: 'impact',
      artShape: 'sharp',
      vinylSheen: false,
      tapeGrain: 0.05,
      scanlines: 0,
      vignette: 0.68,
      blurAmount: 58,
    },
  },

  melancholic: {
    id: 'melancholic',
    label: 'Midnight Indigo',
    tagline: 'Bittersweet glass haze & drifting blue',
    energy: 0.28,
    palette: {
      bgDeep: '#080b18',
      bgMid: '#131936',
      bgOrb1: '#6366f1',
      bgOrb2: '#3b82f6',
      bgOrb3: '#a855f7',
      surface: 'rgba(14, 18, 40, 0.6)',
      surfaceBorder: 'rgba(165, 180, 252, 0.16)',
      accent: '#93c5fd',
      accentSoft: 'rgba(147, 197, 253, 0.2)',
      lit: '#c7d2fe',
      litEdge: '#ffffff',
      unlit: 'rgba(224, 231, 255, 0.34)',
      glow: 'rgba(129, 140, 248, 0.55)',
      textPrimary: '#eef2ff',
      textMuted: 'rgba(199, 210, 254, 0.62)',
    },
    fonts: {
      display: '"Fraunces", "Georgia", serif',
      lyrics: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
      ui: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
      displayStyle: 'italic',
      lyricWeight: 600,
      lyricTracking: '-0.005em',
    },
    stage: {
      particleMode: 'rain',
      visualizer: 'ribbon',
      motionSpeed: 0.34,
      lyricMotion: 'breath',
      artShape: 'rounded',
      vinylSheen: false,
      tapeGrain: 0.055,
      scanlines: 0,
      vignette: 0.7,
      blurAmount: 88,
    },
  },

  warm: {
    id: 'warm',
    label: 'Warm Vinyl',
    tagline: 'Tube-amp amber & timeless soul groove',
    energy: 0.45,
    palette: {
      bgDeep: '#120c08',
      bgMid: '#26180f',
      bgOrb1: '#f59e0b',
      bgOrb2: '#d97706',
      bgOrb3: '#fb7185',
      surface: 'rgba(30, 19, 12, 0.6)',
      surfaceBorder: 'rgba(251, 191, 36, 0.18)',
      accent: '#fbbf24',
      accentSoft: 'rgba(251, 191, 36, 0.22)',
      lit: '#fde68a',
      litEdge: '#fffbeb',
      unlit: 'rgba(254, 243, 199, 0.38)',
      glow: 'rgba(245, 158, 11, 0.56)',
      textPrimary: '#fffbeb',
      textMuted: 'rgba(245, 222, 179, 0.66)',
    },
    fonts: {
      display: '"Fraunces", "Georgia", serif',
      lyrics: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
      ui: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
      displayStyle: 'normal',
      lyricWeight: 700,
      lyricTracking: '-0.01em',
    },
    stage: {
      particleMode: 'bokeh',
      visualizer: 'vu',
      motionSpeed: 0.5,
      lyricMotion: 'silk',
      artShape: 'vinyl',
      vinylSheen: true,
      tapeGrain: 0.07,
      scanlines: 0,
      vignette: 0.62,
      blurAmount: 82,
    },
  },

  ethereal: {
    id: 'ethereal',
    label: 'Celestial Drift',
    tagline: 'Opal stardust & luminous cosmic space',
    energy: 0.4,
    palette: {
      bgDeep: '#070914',
      bgMid: '#151230',
      bgOrb1: '#c084fc',
      bgOrb2: '#67e8f9',
      bgOrb3: '#f9a8d4',
      surface: 'rgba(17, 15, 38, 0.56)',
      surfaceBorder: 'rgba(216, 180, 254, 0.2)',
      accent: '#d8b4fe',
      accentSoft: 'rgba(216, 180, 254, 0.22)',
      lit: '#f5d0fe',
      litEdge: '#ffffff',
      unlit: 'rgba(243, 232, 255, 0.36)',
      glow: 'rgba(192, 132, 252, 0.6)',
      textPrimary: '#faf5ff',
      textMuted: 'rgba(233, 213, 255, 0.66)',
    },
    fonts: {
      display: '"Fraunces", "Georgia", serif',
      lyrics: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
      ui: '"Plus Jakarta Sans", "Segoe UI", sans-serif',
      displayStyle: 'italic',
      lyricWeight: 600,
      lyricTracking: '0.01em',
    },
    stage: {
      particleMode: 'stars',
      visualizer: 'ribbon',
      motionSpeed: 0.4,
      lyricMotion: 'halo',
      artShape: 'rounded',
      vinylSheen: false,
      tapeGrain: 0.03,
      scanlines: 0,
      vignette: 0.56,
      blurAmount: 90,
    },
  },
};

const KEYWORD_WEIGHTS = {
  dreamy: [
    ['dreamy', 4],
    ['bedroom', 4],
    ['synthpop', 3.5],
    ['synth-pop', 3.5],
    ['tape hiss', 3.5],
    ['analog pad', 3],
    ['pink', 2.5],
    ['lo-fi', 2.5],
    ['lofi', 2.5],
    ['breathy', 2.5],
    ['nostalgic', 2],
    ['hazy', 2.5],
    ['pastel', 2.5],
    ['soft female', 2],
    ['vaporwave', 2],
    ['chillwave', 3],
    ['static', 1.8],
    ['glow', 1.2],
  ],
  calm: [
    ['calm', 4],
    ['ambient', 3.5],
    ['acoustic', 3],
    ['piano', 2.2],
    ['lullaby', 4],
    ['sleep', 3.5],
    ['peaceful', 3.5],
    ['quiet', 2],
    ['meditat', 4],
    ['folk', 2.5],
    ['gentle', 1.6],
    ['whisper', 2.2],
    ['chill', 2],
    ['minimal', 2],
    ['nature', 2],
    ['serene', 3.5],
    ['soft', 1],
  ],
  energetic: [
    ['energetic', 4],
    ['upbeat', 4],
    ['dance', 3.5],
    ['edm', 4],
    ['hyperpop', 4],
    ['party', 3.5],
    ['disco', 3.5],
    ['funk', 3],
    ['house', 3],
    ['happy', 2.5],
    ['summer', 2.5],
    ['pop', 1.4],
    ['euphoric', 3],
    ['bounce', 2.5],
    ['fast', 2],
    ['club', 3],
    ['groovy', 2.5],
  ],
  cyber: [
    ['cyberpunk', 4.5],
    ['synthwave', 4],
    ['retrowave', 4],
    ['techno', 3.5],
    ['phonk', 3.5],
    ['dark electronic', 4],
    ['neon', 3],
    ['futuristic', 3],
    ['glitch', 3],
    ['electro', 2.5],
    ['cyber', 4],
    ['arcade', 3],
    ['80s', 2],
    ['industrial', 3],
    ['dnb', 3],
    ['drum and bass', 3],
  ],
  intense: [
    ['rock', 3],
    ['metal', 4.5],
    ['punk', 4],
    ['aggressive', 4],
    ['heavy', 3],
    ['epic', 3],
    ['rap', 3],
    ['hip-hop', 2.5],
    ['hip hop', 2.5],
    ['trap', 2.5],
    ['angry', 3.5],
    ['battle', 3.5],
    ['fire', 2],
    ['distort', 3],
    ['scream', 4],
    ['anthem', 2.8],
    ['drill', 3.5],
    ['power', 2],
    ['grunge', 3.5],
    ['anime', 1.8],
  ],
  melancholic: [
    ['sad', 4],
    ['melanchol', 4.5],
    ['heartbreak', 4],
    ['bittersweet', 3.5],
    ['lonely', 3],
    ['cry', 3],
    ['tears', 2.5],
    ['emo', 3.5],
    ['ballad', 2.6],
    ['rain', 2.8],
    ['grief', 4],
    ['dark pop', 3],
    ['somber', 3.5],
    ['sorrow', 3.5],
    ['blue', 1.5],
    ['midnight', 1.6],
    ['broken', 2.2],
  ],
  warm: [
    ['jazz', 4],
    ['soul', 3.8],
    ['neo-soul', 4],
    ['r&b', 3],
    ['rnb', 3],
    ['bossa', 4],
    ['vinyl', 3.5],
    ['vintage', 3],
    ['blues', 3.5],
    ['coffee', 3],
    ['warm', 1.6],
    ['golden', 2.5],
    ['brass', 2.5],
    ['sax', 3.5],
    ['rhodes', 3],
    ['motown', 4],
    ['gospel', 3],
    ['sunset', 2],
  ],
  ethereal: [
    ['ethereal', 4.5],
    ['shoegaze', 4],
    ['celestial', 4.5],
    ['cosmic', 4],
    ['space', 2.5],
    ['angelic', 3.8],
    ['choir', 3.5],
    ['fantasy', 3.5],
    ['orchestral', 3],
    ['cinematic', 2.8],
    ['heaven', 1.8],
    ['starlight', 3],
    ['galaxy', 3.5],
    ['reverb', 2],
    ['floating', 2.5],
    ['mystic', 3],
  ],
};

function isValidHex(str) {
  return typeof str === 'string' && /^#[0-9a-fA-F]{6}$/.test(str.trim());
}

export function hexToRgba(hex, alpha) {
  if (!isValidHex(hex)) return `rgba(255,255,255,${alpha})`;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function clonePreset(id) {
  const base = MOOD_PRESETS[id] || MOOD_PRESETS.dreamy;
  return {
    ...base,
    palette: { ...base.palette },
    fonts: { ...base.fonts },
    stage: { ...base.stage },
  };
}

/**
 * Deterministic instant mood classification (works offline without any API call).
 */
export function inferMood({ title = '', styleTags = '', lyrics = '', bpm = null } = {}) {
  const haystack = `${title} ${title} ${styleTags} ${styleTags} ${styleTags}`.toLowerCase();
  const lyricSample = String(lyrics || '').slice(0, 600).toLowerCase();

  const scores = {};
  for (const [moodId, pairs] of Object.entries(KEYWORD_WEIGHTS)) {
    let score = 0;
    for (const [kw, w] of pairs) {
      if (haystack.includes(kw)) score += w;
      else if (lyricSample.includes(kw)) score += w * 0.35;
    }
    scores[moodId] = score;
  }

  // BPM nudge
  if (typeof bpm === 'number' && bpm > 0) {
    if (bpm <= 76) {
      scores.calm += 1.6;
      scores.melancholic += 1.2;
    } else if (bpm <= 98) {
      scores.dreamy += 1.3;
      scores.warm += 1.0;
    } else if (bpm >= 122 && bpm < 145) {
      scores.energetic += 1.8;
      scores.cyber += 1.2;
    } else if (bpm >= 145) {
      scores.intense += 2.0;
      scores.energetic += 1.4;
    }
  }

  let bestId = 'dreamy';
  let bestScore = -1;
  for (const [moodId, sc] of Object.entries(scores)) {
    if (sc > bestScore) {
      bestScore = sc;
      bestId = moodId;
    }
  }

  const mood = clonePreset(bestId);

  // Subtle color-word tailoring inside style/title (e.g. "Pink Static", "Crimson", "Emerald")
  if (/\b(tape\s*hiss|cassette|analog|vhs|static)\b/i.test(haystack)) {
    mood.stage.tapeGrain = Math.max(mood.stage.tapeGrain, 0.085);
  }
  if (/\b(screen|crt|static|pixel|glitch|digital)\b/i.test(haystack)) {
    mood.stage.scanlines = Math.max(mood.stage.scanlines, 0.065);
  }
  if (/\b(vinyl|record|turntable)\b/i.test(haystack)) {
    mood.stage.vinylSheen = true;
    mood.stage.artShape = 'vinyl';
  }
  if (/\b(rain|storm|drizzle)\b/i.test(haystack)) {
    mood.stage.particleMode = 'rain';
  }
  if (typeof bpm === 'number' && bpm > 0) {
    const tempoFactor = Math.max(0.3, Math.min(1.5, bpm / 110));
    mood.stage.motionSpeed = Number(((mood.stage.motionSpeed + tempoFactor) / 2).toFixed(2));
  }

  mood.source = 'rules';
  return mood;
}

/**
 * Merges Gemini's semantic mood design on top of the validated preset schema
 * so contrast, legibility, and required visual keys are always guaranteed.
 */
export function mergeAiMood(baseMood, aiResult) {
  const archetypeId =
    aiResult && MOOD_PRESETS[aiResult.archetype] ? aiResult.archetype : baseMood?.id || 'dreamy';
  const merged = clonePreset(archetypeId);

  if (typeof aiResult?.label === 'string' && aiResult.label.trim()) {
    merged.label = aiResult.label.trim().slice(0, 32);
  }
  if (typeof aiResult?.tagline === 'string' && aiResult.tagline.trim()) {
    merged.tagline = aiResult.tagline.trim().slice(0, 64);
  }
  if (typeof aiResult?.energy === 'number' && Number.isFinite(aiResult.energy)) {
    merged.energy = Math.max(0.08, Math.min(1, Number(aiResult.energy.toFixed(2))));
  }

  const p = aiResult?.palette || {};
  if (isValidHex(p.bgDeep)) merged.palette.bgDeep = p.bgDeep;
  if (isValidHex(p.bgMid)) merged.palette.bgMid = p.bgMid;
  if (isValidHex(p.bgOrb1)) merged.palette.bgOrb1 = p.bgOrb1;
  if (isValidHex(p.bgOrb2)) merged.palette.bgOrb2 = p.bgOrb2;
  if (isValidHex(p.bgOrb3)) merged.palette.bgOrb3 = p.bgOrb3;
  if (isValidHex(p.accent)) {
    merged.palette.accent = p.accent;
    merged.palette.accentSoft = hexToRgba(p.accent, 0.24);
    merged.palette.surfaceBorder = hexToRgba(p.accent, 0.22);
  }
  if (isValidHex(p.lit)) {
    merged.palette.lit = p.lit;
    merged.palette.glow = hexToRgba(p.lit, 0.62);
  }

  const validParticles = new Set(['bokeh', 'rain', 'sparks', 'embers', 'stars', 'grid']);
  if (validParticles.has(aiResult?.particleMode)) {
    merged.stage.particleMode = aiResult.particleMode;
  }
  const validVisualizers = new Set(['ribbon', 'wave', 'bars', 'vu']);
  if (validVisualizers.has(aiResult?.visualizer)) {
    merged.stage.visualizer = aiResult.visualizer;
  }
  if (typeof aiResult?.tapeGrain === 'boolean') {
    merged.stage.tapeGrain = aiResult.tapeGrain ? Math.max(0.075, merged.stage.tapeGrain) : 0.02;
  }
  if (typeof aiResult?.scanlines === 'boolean') {
    merged.stage.scanlines = aiResult.scanlines ? Math.max(0.065, merged.stage.scanlines) : 0;
  }
  if (typeof aiResult?.vinylSheen === 'boolean') {
    merged.stage.vinylSheen = aiResult.vinylSheen;
    if (aiResult.vinylSheen) merged.stage.artShape = 'vinyl';
  }

  merged.source = 'ai';
  return merged;
}

export function listMoodPresets() {
  return Object.values(MOOD_PRESETS).map((m) => ({
    id: m.id,
    label: m.label,
    tagline: m.tagline,
    energy: m.energy,
    accent: m.palette.accent,
    lit: m.palette.lit,
    bgDeep: m.palette.bgDeep,
    bgOrb1: m.palette.bgOrb1,
    bgOrb2: m.palette.bgOrb2,
    particleMode: m.stage.particleMode,
    visualizer: m.stage.visualizer,
  }));
}
