/**
 * Parses structured song prompt + lyrics blocks in formats like:
 *
 * "Pink Static" — dreamy bedroom synthpop, soft female vocal, warm analog pads, 92 bpm, tape hiss, gentle build at the end.
 * [Verse]
 * I woke up in the glow of a screen
 * ...
 * [Final Chorus — softer, then full]
 * ...
 */

const SECTION_LINE_RE = /^\[([^\[\]]{1,80})\]\s*$/;
const BPM_RE = /\b(\d{2,3})\s*(?:bpm|beats?\s*(?:per|\/)\s*min(?:ute)?)\b/i;

const QUOTED_HEADER_RE =
  /^[""«'‘]([^""»'’\n]{1,120})[""»'’]\s*(?:[—–\-:|•]\s*(.+))?$/;
const UNQUOTED_HEADER_RE = /^([^:\[\]\n]{1,90}?)\s+[—–]\s+(.+)$/;

const STYLE_HINT_RE =
  /\b(bpm|synth|pop|rock|jazz|soul|r&b|hip[\s-]?hop|rap|lo[\s-]?fi|lofi|ambient|acoustic|piano|guitar|vocal|drums|bass|pads|edm|house|techno|trap|ballad|indie|folk|metal|punk|funk|disco|shoegaze|orchestral|cinematic|dreamy|calm|energetic|tape hiss|analog|soft|dark|warm|sad|chill|retro|electronic|phonk|reggae|bossa|blues|country|classical|choir|whisper|female|male|build|tempo|melancholic|ethereal|cyberpunk|synthwave)\b/i;

export function unwrapOuterBrackets(raw) {
  let text = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  // Only strip outer [...] if the user wrapped the whole pasted prompt in brackets
  // (and NOT when the first line is a genuine section header like "[Verse]")
  if (text.startsWith('[') && text.endsWith(']')) {
    const firstNewline = text.indexOf('\n');
    const firstLine = firstNewline >= 0 ? text.slice(0, firstNewline).trim() : text;
    const isFirstLineSection = SECTION_LINE_RE.test(firstLine);
    if (!isFirstLineSection && firstNewline > 0) {
      text = text.slice(1, -1).trim();
    }
  }
  return text;
}

export function extractBpm(...texts) {
  for (const t of texts) {
    if (!t || typeof t !== 'string') continue;
    const m = t.match(BPM_RE);
    if (m) {
      const val = parseInt(m[1], 10);
      if (val >= 40 && val <= 240) return val;
    }
  }
  return null;
}

export function classifySection(rawLabel) {
  const clean = String(rawLabel || '').trim();
  const lower = clean.toLowerCase();

  let shortCode = 'SEC';
  if (/intro/.test(lower)) shortCode = 'IN';
  else if (/outro|coda|fade|ending/.test(lower)) shortCode = 'OUT';
  else if (/final\s*chorus|last\s*chorus/.test(lower)) shortCode = 'FC';
  else if (/pre[\s-]*chorus|lift|ramp/.test(lower)) shortCode = 'PC';
  else if (/post[\s-]*chorus/.test(lower)) shortCode = 'PO';
  else if (/chorus|hook|refrain|drop/.test(lower)) {
    const num = lower.match(/\d+/);
    shortCode = num ? `C${num[0]}` : 'C';
  } else if (/bridge|middle/.test(lower)) shortCode = 'B';
  else if (/verse/.test(lower)) {
    const num = lower.match(/\d+/);
    shortCode = num ? `V${num[0]}` : 'V';
  } else if (/solo|instrumental|break|interlude/.test(lower)) shortCode = 'INST';
  else if (/rap/.test(lower)) shortCode = 'RAP';

  // Split "Final Chorus — softer, then full" -> name + cueNote
  const split = clean.split(/\s*[—–\-:]\s*/);
  const name = split[0]?.trim() || clean;
  const note = split.slice(1).join(' — ').trim();

  let intensity = 'normal'; // 'whisper' | 'soft' | 'normal' | 'build' | 'peak' | 'instrumental'
  if (/^(solo|instrumental|interlude|break|guitar solo|synth solo|beat drop|music)$/i.test(name)) {
    intensity = 'instrumental';
  } else if (/whisper|hush|spoken|a\s*capella/.test(lower)) {
    intensity = 'whisper';
  } else if (/pre[\s-]*chorus|build|rising|lift|crescendo|swell/.test(lower)) {
    intensity = 'build';
  } else if (/final\s*chorus|full|climax|explod|shout|anthem|drop|heavy|scream/.test(lower)) {
    intensity = 'peak';
  } else if (/chorus|hook|refrain/.test(lower)) {
    intensity = 'peak';
  } else if (/soft|gentle|quiet|intro|outro|fade|acoustic|stripped|delicate/.test(lower)) {
    intensity = 'soft';
  } else if (/bridge/.test(lower)) {
    intensity = 'build';
  }

  return {
    label: clean,
    name,
    note,
    shortCode,
    intensity,
    isDualDynamic: /softer.*full|quiet.*full|soft.*then/.test(lower),
  };
}

export function extractDisplayTags(styleTags) {
  if (!styleTags || typeof styleTags !== 'string') return [];
  const raw = styleTags
    .replace(/\.$/, '')
    .split(/[,;•|]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 42);

  // Deduplicate case-insensitively and cap at 8 neat chips
  const seen = new Set();
  const out = [];
  for (const tag of raw) {
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 8) break;
  }
  return out;
}

function estimateLineWeight(text) {
  const stripped = String(text || '')
    .replace(/[\p{P}\p{S}]/gu, ' ')
    .trim();
  const words = stripped.split(/\s+/).filter(Boolean);
  const chars = stripped.replace(/\s+/g, '').length;
  // Approximate sung syllables / phrasing weight
  return Math.max(3.5, words.length * 1.15 + chars * 0.16);
}

/**
 * Generates musical BPM-aware default cue timestamps.
 * If `durationSec` is known (e.g. from Suno or local audio), stretches smoothly across
 * the song with realistic intro / inter-section / outro breathing room!
 */
export function buildBpmTimedCues(rawLines, options = {}) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) return [];

  const bpm = options.bpm && options.bpm >= 40 && options.bpm <= 240 ? options.bpm : 96;
  const durationMs =
    options.durationSec && options.durationSec > 5 ? Math.round(options.durationSec * 1000) : null;

  const beatMs = 60000 / bpm;
  const barMs = beatMs * 4;

  // Calculate relative unscaled durations + gaps
  const items = [];
  let prevSection = null;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const sectionChanged = prevSection !== null && line.section !== prevSection;
    prevSection = line.section;

    const weight = estimateLineWeight(line.text);
    // ~1.4 to 2.6 bars per lyric line depending on weight & BPM
    const bars = Math.max(1.0, Math.min(3.2, weight / 6.2));
    const durMs = Math.round(bars * barMs * 0.92);
    const gapBeforeMs = sectionChanged
      ? Math.round(barMs * (line.intensity === 'peak' ? 0.55 : 0.9))
      : Math.round(beatMs * 0.35);

    items.push({
      ...line,
      rawDurMs: durMs,
      rawGapBeforeMs: i === 0 ? 0 : gapBeforeMs,
    });
  }

  let introMs = Math.round(barMs * 2); // ~5s at 96 bpm
  let scale = 1.0;

  if (durationMs) {
    const totalRaw = items.reduce((sum, it) => sum + it.rawGapBeforeMs + it.rawDurMs, 0);
    // Leave realistic intro (~7%) and outro (~7%) padding
    introMs = Math.min(18000, Math.max(2500, Math.round(durationMs * 0.065)));
    const outroMs = Math.min(18000, Math.max(2000, Math.round(durationMs * 0.065)));
    const usableMs = Math.max(4000, durationMs - introMs - outroMs);
    scale = totalRaw > 0 ? usableMs / totalRaw : 1;
  }

  const cues = [];
  let cursor = introMs;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    cursor += Math.round(it.rawGapBeforeMs * scale);
    const dur = Math.max(700, Math.round(it.rawDurMs * scale));
    const startMs = cursor;
    const endMs = durationMs ? Math.min(durationMs - 200, startMs + dur) : startMs + dur;
    cursor = endMs;

    // For a dual-dynamic final chorus like "softer, then full", start soft for first half then peak!
    let lineIntensity = it.intensity || 'normal';
    if (it.isDualDynamic && it.sectionLineTotal >= 2) {
      lineIntensity = it.sectionLineIndex < Math.floor(it.sectionLineTotal / 2) ? 'soft' : 'peak';
    }

    cues.push({
      id: i,
      text: it.text,
      section: it.section || '',
      sectionShort: it.sectionShort || '',
      sectionNote: it.sectionNote || '',
      intensity: lineIntensity,
      startMs,
      endMs: Math.max(startMs + 500, endMs),
      vocalStartMs: startMs,
      vocalEndMs: Math.max(startMs + 450, endMs - 120),
      beats: null,
      words: null,
    });
  }

  return cues;
}

/**
 * Full parser for user-pasted lyric blocks OR Suno `metadata.prompt` text.
 */
export function parseLyricBlock(rawInput, overrides = {}) {
  const cleaned = unwrapOuterBrackets(rawInput);
  const allLines = cleaned.split('\n').map((l) => l.trim());

  let detectedTitle = '';
  let detectedStyle = '';
  let startIdx = 0;

  // Skip leading empty lines
  while (startIdx < allLines.length && !allLines[startIdx]) startIdx++;

  if (startIdx < allLines.length) {
    const first = allLines[startIdx];
    if (!SECTION_LINE_RE.test(first)) {
      const qm = first.match(QUOTED_HEADER_RE);
      if (qm) {
        detectedTitle = qm[1].trim();
        detectedStyle = (qm[2] || '').trim();
        startIdx++;
      } else {
        const um = first.match(UNQUOTED_HEADER_RE);
        if (um && (STYLE_HINT_RE.test(um[2]) || allLines.slice(startIdx + 1, startIdx + 4).some((l) => SECTION_LINE_RE.test(l)))) {
          detectedTitle = um[1].trim();
          detectedStyle = um[2].trim();
          startIdx++;
        } else if (
          /^title\s*:/i.test(first)
        ) {
          detectedTitle = first.replace(/^title\s*:\s*/i, '').replace(/^[""]|[""]$/g, '').trim();
          startIdx++;
        }
      }
    }
  }

  // Optional second line like "Style: dreamy synthpop..." or "Artist: ..."
  let detectedArtist = '';
  for (let probe = 0; probe < 2 && startIdx < allLines.length; probe++) {
    const line = allLines[startIdx];
    if (!line) {
      startIdx++;
      continue;
    }
    if (/^(?:style|tags|mood|genre|vibe)\s*:/i.test(line)) {
      const extra = line.replace(/^(?:style|tags|mood|genre|vibe)\s*:\s*/i, '').trim();
      detectedStyle = detectedStyle ? `${detectedStyle}, ${extra}` : extra;
      startIdx++;
    } else if (/^(?:artist|by|singer)\s*:/i.test(line)) {
      detectedArtist = line.replace(/^(?:artist|by|singer)\s*:\s*/i, '').trim();
      startIdx++;
    } else {
      break;
    }
  }

  // Collect sections & lyric lines
  const sections = [];
  let currentSection = {
    label: '',
    name: '',
    note: '',
    shortCode: '',
    intensity: 'normal',
    isDualDynamic: false,
    lines: [],
  };

  const pushCurrentIfPopulated = () => {
    if (currentSection.lines.length > 0) {
      sections.push(currentSection);
    }
  };

  for (let i = startIdx; i < allLines.length; i++) {
    const line = allLines[i];
    if (!line) continue;

    // Standalone bracketed section tag: [Verse], [Chorus], [Final Chorus — softer, then full]
    const secMatch = line.match(SECTION_LINE_RE);
    if (secMatch) {
      const info = classifySection(secMatch[1]);
      if (info.intensity === 'instrumental') {
        // Skip empty instrumental cue as sung line; could still close previous section
        continue;
      }
      pushCurrentIfPopulated();
      currentSection = { ...info, lines: [] };
      continue;
    }

    // Inline leading bracket directive e.g. "[Whisper] Say it slow"
    const inlineMatch = line.match(/^\[([^\[\]]{1,40})\]\s+(.+)$/);
    if (inlineMatch) {
      const dirInfo = classifySection(inlineMatch[1]);
      const lyricText = inlineMatch[2].trim();
      if (lyricText) {
        currentSection.lines.push({
          text: lyricText,
          intensityOverride: dirInfo.intensity !== 'normal' ? dirInfo.intensity : null,
        });
      }
      continue;
    }

    // Remove pure trailing Suno inline production tags if wrapped like "(soft guitar fade)"? No — keep sung ad-libs!
    currentSection.lines.push({ text: line, intensityOverride: null });
  }
  pushCurrentIfPopulated();

  const flatLines = [];
  for (const sec of sections) {
    sec.lines.forEach((entry, idx) => {
      flatLines.push({
        text: entry.text,
        section: sec.label,
        sectionName: sec.name,
        sectionShort: sec.shortCode,
        sectionNote: sec.note,
        intensity: entry.intensityOverride || sec.intensity,
        isDualDynamic: sec.isDualDynamic,
        sectionLineIndex: idx,
        sectionLineTotal: sec.lines.length,
      });
    });
  }

  const title = (overrides.title || detectedTitle || 'Untitled Track').trim();
  const artist = (overrides.artist || detectedArtist || '').trim();
  const styleTags = [overrides.styleTags, detectedStyle]
    .filter((s) => s && s.trim())
    .reduce((acc, cur) => {
      const clean = cur.trim();
      if (!acc) return clean;
      if (acc.toLowerCase().includes(clean.toLowerCase())) return acc;
      if (clean.toLowerCase().includes(acc.toLowerCase())) return clean;
      return `${acc} · ${clean}`;
    }, '');

  const bpm = overrides.bpm || extractBpm(detectedStyle, overrides.styleTags, cleaned);
  const cues = buildBpmTimedCues(flatLines, {
    bpm,
    durationSec: overrides.durationSec,
  });

  const estimatedDurationSec =
    overrides.durationSec && overrides.durationSec > 0
      ? Number(overrides.durationSec)
      : cues.length > 0
        ? Math.ceil((cues[cues.length - 1].endMs + 4000) / 1000)
        : 0;

  return {
    title,
    artist,
    styleTags,
    detectedPromptStyle: detectedStyle,
    displayTags:
      Array.isArray(overrides.displayTags) && overrides.displayTags.length > 0
        ? overrides.displayTags
        : extractDisplayTags(styleTags),
    bpm,
    sections: sections.map((s) => ({
      label: s.label,
      name: s.name,
      note: s.note,
      shortCode: s.shortCode,
      intensity: s.intensity,
      lineCount: s.lines.length,
    })),
    cues,
    durationSec: estimatedDurationSec,
    rawLyrics: cleaned,
  };
}
