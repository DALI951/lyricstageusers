/**
 * Subtitle & karaoke file parsers / exporters for LyricStage v2.0:
 *   - Parse: .lrc (standard + enhanced word-level <mm:ss.xx>), .srt, .vtt
 *   - Export: .lrc, enhanced .lrc (word-level <mm:ss.xx>), .srt, .vtt, .ass (true \kf karaoke wipe!)
 */

function parseClockToMs(raw) {
  const s = String(raw || '').trim().replace(',', '.');
  const parts = s.split(':');
  if (parts.length === 2) {
    const m = parseInt(parts[0], 10);
    const sec = parseFloat(parts[1]);
    if (Number.isFinite(m) && Number.isFinite(sec)) {
      return Math.max(0, Math.round(m * 60000 + sec * 1000));
    }
  } else if (parts.length === 3) {
    const h = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    const sec = parseFloat(parts[2]);
    if (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(sec)) {
      return Math.max(0, Math.round(h * 3600000 + m * 60000 + sec * 1000));
    }
  }
  return null;
}

export function formatLrcTime(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const mins = Math.floor(clamped / 60000);
  const secs = Math.floor((clamped % 60000) / 1000);
  const cs = Math.floor((clamped % 1000) / 10);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

export function formatSrtTime(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const hrs = Math.floor(clamped / 3600000);
  const mins = Math.floor((clamped % 3600000) / 60000);
  const secs = Math.floor((clamped % 60000) / 1000);
  const rem = clamped % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(rem).padStart(3, '0')}`;
}

export function formatVttTime(ms) {
  return formatSrtTime(ms).replace(',', '.');
}

export function formatAssTime(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const hrs = Math.floor(clamped / 3600000);
  const mins = Math.floor((clamped % 3600000) / 60000);
  const secs = Math.floor((clamped % 60000) / 1000);
  const cs = Math.floor((clamped % 1000) / 10);
  return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function hexToAssBgr(hex, alphaHex = '00') {
  const clean = String(hex || '#ffffff').replace('#', '').trim();
  if (clean.length !== 6) return `&H${alphaHex}FFFFFF`;
  const r = clean.slice(0, 2).toUpperCase();
  const g = clean.slice(2, 4).toUpperCase();
  const b = clean.slice(4, 6).toUpperCase();
  return `&H${alphaHex}${b}${g}${r}`;
}

function resolveCueText(song, cue, trackKey) {
  if (!trackKey || trackKey === 'original') return cue.text;
  const map = song.tracks?.[trackKey];
  if (map && typeof map[cue.id] === 'string' && map[cue.id].trim()) {
    return map[cue.id].trim();
  }
  return cue.text;
}

/**
 * Parses standard & enhanced word-level `.lrc` content into cues + extracted metadata.
 */
export function parseLrcContent(content) {
  const lines = String(content || '').replace(/\r\n?/g, '\n').split('\n');
  const meta = { title: '', artist: '', album: '', offsetMs: 0 };
  const rawEntries = [];

  const metaRe = /^\[(ti|ar|al|offset):([^\]]*)\]$/i;
  const timeTagRe = /\[(\d{1,3}:\d{2}(?:[.:]\d{1,3})?)\]/g;
  const wordTagRe = /<(\d{1,3}:\d{2}(?:[.:]\d{1,3})?)>\s*([^<]*)/g;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const mm = metaRe.exec(trimmed);
    if (mm) {
      const k = mm[1].toLowerCase();
      const v = mm[2].trim();
      if (k === 'ti') meta.title = v;
      else if (k === 'ar') meta.artist = v;
      else if (k === 'al') meta.album = v;
      else if (k === 'offset') {
        const n = parseInt(v, 10);
        if (Number.isFinite(n)) meta.offsetMs = n;
      }
      continue;
    }

    const timestamps = [];
    let match;
    timeTagRe.lastIndex = 0;
    while ((match = timeTagRe.exec(trimmed)) !== null) {
      const ms = parseClockToMs(match[1]);
      if (ms !== null) timestamps.push(ms);
    }
    if (timestamps.length === 0) continue;

    const body = trimmed.replace(timeTagRe, '').trim();
    if (!body) continue;

    // Detect enhanced inline word timestamps <mm:ss.xx>
    const parsedWords = [];
    wordTagRe.lastIndex = 0;
    let wm;
    while ((wm = wordTagRe.exec(body)) !== null) {
      const wMs = parseClockToMs(wm[1]);
      const wTxt = wm[2].trim();
      if (wMs !== null && wTxt) {
        parsedWords.push({ text: wTxt, startMs: wMs });
      }
    }

    const plainText = parsedWords.length > 0
      ? parsedWords.map((w) => w.text).join(' ')
      : body.replace(/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g, '').trim();

    if (!plainText) continue;

    for (const ts of timestamps) {
      rawEntries.push({
        startMs: Math.max(0, ts + meta.offsetMs),
        text: plainText,
        words: parsedWords.length > 0 && timestamps.length === 1
          ? parsedWords.map((w) => ({
              text: w.text,
              startMs: Math.max(0, w.startMs + meta.offsetMs),
            }))
          : null,
      });
    }
  }

  rawEntries.sort((a, b) => a.startMs - b.startMs);

  const cues = rawEntries.map((entry, idx) => {
    const nextStart = idx < rawEntries.length - 1 ? rawEntries[idx + 1].startMs : entry.startMs + 4200;
    const endMs = Math.max(entry.startMs + 500, Math.min(entry.startMs + 12000, nextStart - 60));
    let words = null;
    if (entry.words && entry.words.length > 0) {
      words = entry.words.map((w, wi) => {
        const wEnd = wi < entry.words.length - 1
          ? Math.max(w.startMs + 60, entry.words[wi + 1].startMs)
          : Math.max(w.startMs + 120, endMs);
        return { text: w.text, startMs: w.startMs, endMs: wEnd };
      });
    }
    return {
      id: idx,
      text: entry.text,
      section: '',
      sectionShort: '',
      sectionNote: '',
      intensity: 'normal',
      startMs: entry.startMs,
      endMs,
      vocalStartMs: entry.startMs,
      vocalEndMs: endMs,
      beats: null,
      words,
    };
  });

  const durationSec = cues.length > 0 ? Math.ceil(cues[cues.length - 1].endMs / 1000 + 2) : 0;
  return {
    meta,
    cues,
    rawLyrics: cues.map((c) => c.text).join('\n'),
    durationSec,
    hasWordTiming: cues.some((c) => Array.isArray(c.words) && c.words.length > 0),
  };
}

/**
 * Parses `.srt` or `.vtt` subtitle content into LyricStage cues.
 */
export function parseSrtOrVttContent(content) {
  const cleaned = String(content || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/^WEBVTT[^\n]*\n+/i, '');

  const blocks = cleaned.split(/\n{2,}/);
  const cues = [];
  const rangeRe = /(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})/;

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const arrowIdx = lines.findIndex((l) => rangeRe.test(l));
    if (arrowIdx === -1) continue;
    const m = rangeRe.exec(lines[arrowIdx]);
    const startMs = parseClockToMs(m[1]);
    const endMs = parseClockToMs(m[2]);
    if (startMs === null || endMs === null) continue;

    const text = lines
      .slice(arrowIdx + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .replace(/\{[^}]+\}/g, '')
      .trim();
    if (!text) continue;

    const safeEnd = Math.max(startMs + 300, endMs);
    cues.push({
      id: cues.length,
      text,
      section: '',
      sectionShort: '',
      sectionNote: '',
      intensity: 'normal',
      startMs,
      endMs: safeEnd,
      vocalStartMs: startMs,
      vocalEndMs: safeEnd,
      beats: null,
      words: null,
    });
  }

  const durationSec = cues.length > 0 ? Math.ceil(cues[cues.length - 1].endMs / 1000 + 2) : 0;
  return {
    meta: { title: '', artist: '', album: '', offsetMs: 0 },
    cues,
    rawLyrics: cues.map((c) => c.text).join('\n'),
    durationSec,
    hasWordTiming: false,
  };
}

export function parseSubtitleAuto(content, filename = '') {
  const ext = String(filename || '').toLowerCase();
  const sample = String(content || '').trim();
  if (ext.endsWith('.srt') || ext.endsWith('.vtt') || /^WEBVTT/i.test(sample) || /-->/.test(sample.slice(0, 600))) {
    return parseSrtOrVttContent(sample);
  }
  return parseLrcContent(sample);
}

/**
 * Exports Enhanced `.lrc` containing inline `<mm:ss.xx>` word-level karaoke timestamps.
 */
export function exportSongEnhancedLrc(song, trackKey = 'original') {
  const offset = song.syncOffsetMs || 0;
  const lines = [
    `[ti:${song.title || 'Untitled'}]`,
    song.artist ? `[ar:${song.artist}]` : null,
    '[re:LyricStage v2.0 Enhanced LRC]',
    '',
  ].filter((x) => x !== null);

  for (const cue of song.cues || []) {
    const startTag = `[${formatLrcTime(cue.startMs + offset)}]`;
    if (trackKey === 'original' && Array.isArray(cue.words) && cue.words.length > 0) {
      const joined = cue.words
        .map((w) => `<${formatLrcTime(w.startMs + offset)}>${w.text}`)
        .join(' ');
      lines.push(`${startTag}${joined}`);
    } else {
      const text = resolveCueText(song, cue, trackKey).replace(/\n+/g, ' / ');
      const words = text.split(/\s+/).filter(Boolean);
      const dur = Math.max(400, (cue.vocalEndMs ?? cue.endMs) - (cue.vocalStartMs ?? cue.startMs));
      const base = (cue.vocalStartMs ?? cue.startMs) + offset;
      if (words.length > 1) {
        const totalChars = Math.max(1, words.reduce((s, w) => s + w.length, 0));
        let cursor = 0;
        const parts = words.map((w) => {
          const t = base + (cursor / totalChars) * dur;
          cursor += w.length;
          return `<${formatLrcTime(t)}>${w}`;
        });
        lines.push(`${startTag}${parts.join(' ')}`);
      } else {
        lines.push(`${startTag}${text}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

/**
 * Exports standard WebVTT `.vtt` subtitles (optional dual stacked secondary track).
 */
export function exportSongVtt(song, trackKey = 'original', secondaryKey = 'none') {
  const offset = song.syncOffsetMs || 0;
  const blocks = ['WEBVTT', `NOTE Exported by LyricStage v2.0 — ${song.title || 'Untitled'}`, ''];
  (song.cues || []).forEach((cue, i) => {
    const start = formatVttTime(cue.startMs + offset);
    const end = formatVttTime(Math.max(cue.endMs, cue.startMs + 450) + offset);
    const primary = resolveCueText(song, cue, trackKey);
    const secondary =
      secondaryKey && secondaryKey !== 'none' && secondaryKey !== trackKey
        ? resolveCueText(song, cue, secondaryKey)
        : '';
    const body = secondary && secondary !== primary ? `${primary}\n${secondary}` : primary;
    blocks.push(`${i + 1}\n${start} --> ${end}\n${body}\n`);
  });
  return blocks.join('\n');
}

/**
 * Exports SubStation Alpha `.ass` with true progressive `\kf` karaoke highlight tags
 * matching the song's active mood palette — works directly in VLC, mpv & ffmpeg!
 */
export function exportSongAss(song, trackKey = 'original', secondaryKey = 'none', options = {}) {
  const offset = song.syncOffsetMs || 0;
  const playResX = Number(options.playResX) || 1920;
  const playResY = Number(options.playResY) || 1080;
  const isVertical = playResY > playResX;
  const fontSize = Number(options.fontSize) || (isVertical ? 58 : 64);
  const secondaryFontSize = Number(options.secondaryFontSize) || (isVertical ? 36 : 38);
  const marginH = Number(options.marginH) || (isVertical ? 72 : 80);
  const marginV = Number(options.marginV) || (isVertical ? 320 : 108);
  const secMarginV = Number(options.secondaryMarginV) || Math.max(40, marginV - Math.round(fontSize * 1.15));
  const trimStartMs = Math.max(0, Number(options.trimStartMs) || 0);
  const trimEndMs = Number(options.trimEndMs) > trimStartMs ? Number(options.trimEndMs) : null;
  const showHeader = Boolean(options.showHeader);
  const totalDurationMs = Math.max(
    1000,
    Number(options.totalDurationMs) ||
      (trimEndMs ? trimEndMs - trimStartMs : Math.round((song.durationSec || 240) * 1000))
  );

  const palette = song.mood?.palette || {};
  const litColor = hexToAssBgr(palette.lit || '#ffb3db', '00');
  const unlitColor = hexToAssBgr('#e5e7eb', '55');
  const outlineColor = hexToAssBgr(palette.bgDeep || '#0a0810', '18');
  const subColor = hexToAssBgr('#ffffff', '28');
  const titleColor = hexToAssBgr('#ffffff', '00');
  const artistColor = hexToAssBgr(palette.accent || '#ffb3db', '18');

  const titleFontSize = isVertical ? 48 : 42;
  const artistFontSize = isVertical ? 30 : 28;
  const headerTopMargin = isVertical ? 115 : 54;
  const artistTopMargin = headerTopMargin + titleFontSize + 14;

  const header = [
    '[Script Info]',
    `Title: ${song.title || 'LyricStage Karaoke'}`,
    'ScriptType: v4.00+',
    'WrapStyle: 0',
    `PlayResX: ${playResX}`,
    `PlayResY: ${playResY}`,
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Karaoke,Plus Jakarta Sans,${fontSize},${litColor},${unlitColor},${outlineColor},&H80000000,-1,0,0,0,100,100,0,0,1,3.2,1.8,2,${marginH},${marginH},${marginV},1`,
    `Style: Secondary,Plus Jakarta Sans,${secondaryFontSize},${subColor},${subColor},${outlineColor},&H80000000,0,0,0,0,100,100,0,0,1,2.2,1.2,2,${marginH},${marginH},${secMarginV},1`,
    ...(showHeader
      ? [
          `Style: TitleHeader,Plus Jakarta Sans,${titleFontSize},${titleColor},${titleColor},${outlineColor},&H80000000,-1,0,0,0,100,100,0,0,1,2.4,1.2,8,${marginH},${marginH},${headerTopMargin},1`,
          `Style: ArtistHeader,Plus Jakarta Sans,${artistFontSize},${artistColor},${artistColor},${outlineColor},&H80000000,0,0,0,0,100,100,0,0,1,1.8,1.0,8,${marginH},${marginH},${artistTopMargin},1`,
        ]
      : []),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const escapeAss = (t) => String(t || '').replace(/\r?\n/g, '\\N').replace(/[{}]/g, '');

  if (showHeader) {
    const endFull = formatAssTime(totalDurationMs);
    if (song.title) {
      header.push(`Dialogue: 2,0:00:00.00,${endFull},TitleHeader,,0,0,0,,${escapeAss(song.title)}`);
    }
    if (song.artist) {
      header.push(`Dialogue: 2,0:00:00.00,${endFull},ArtistHeader,,0,0,0,,${escapeAss(song.artist)}`);
    }
  }

  for (const cue of song.cues || []) {
    const rawStartMs = Math.max(0, cue.startMs + offset);
    const rawEndMs = Math.max(rawStartMs + 450, cue.endMs + offset);
    if (trimEndMs !== null && rawStartMs >= trimEndMs) continue;
    if (rawEndMs <= trimStartMs) continue;

    const startMs = Math.max(0, rawStartMs - trimStartMs);
    const endMs = Math.max(
      startMs + 300,
      (trimEndMs !== null ? Math.min(rawEndMs, trimEndMs) : rawEndMs) - trimStartMs
    );
    const start = formatAssTime(startMs);
    const end = formatAssTime(endMs);

    let karaokeText = '';
    if (trackKey === 'original' && Array.isArray(cue.words) && cue.words.length > 0) {
      let prevEnd = rawStartMs;
      const tokens = [];
      for (const w of cue.words) {
        const ws = Math.max(prevEnd, w.startMs + offset);
        const we = Math.max(ws + 40, w.endMs + offset);
        const gapCs = Math.round((ws - prevEnd) / 10);
        if (gapCs > 2) tokens.push(`{\\k${gapCs}}`);
        const durCs = Math.max(4, Math.round((we - ws) / 10));
        tokens.push(`{\\kf${durCs}}${escapeAss(w.text)} `);
        prevEnd = we;
      }
      karaokeText = tokens.join('').trim();
    } else {
      const primary = resolveCueText(song, cue, trackKey);
      const words = primary.split(/\s+/).filter(Boolean);
      const totalCs = Math.max(10, Math.round((endMs - startMs) / 10));
      const totalChars = Math.max(1, words.reduce((s, w) => s + w.length, 0));
      karaokeText = words
        .map((w) => {
          const cs = Math.max(4, Math.round((w.length / totalChars) * totalCs));
          return `{\\kf${cs}}${escapeAss(w)}`;
        })
        .join(' ');
    }

    header.push(`Dialogue: 1,${start},${end},Karaoke,,0,0,0,karaoke,${karaokeText}`);

    if (secondaryKey && secondaryKey !== 'none' && secondaryKey !== trackKey) {
      const sec = resolveCueText(song, cue, secondaryKey);
      const primary = resolveCueText(song, cue, trackKey);
      if (sec && sec !== primary) {
        header.push(`Dialogue: 0,${start},${end},Secondary,,0,0,0,,${escapeAss(sec)}`);
      }
    }
  }

  return header.join('\n') + '\n';
}
