import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getLanguageInfo } from './config.js';
import {
  alignCuesToTranscriptWords,
  buildCuesFromTranscriptWords,
  parseDurationOffsetMs,
  repairAndScoreWordTimings,
} from './word-aligner.js';
import {
  detectMissedVocalGaps,
  extractAudioVocalEnvelope,
  refineCuesWithAudioCadence,
} from './vocal-cadence.js';
import { mergeAiMood } from './mood-engine.js';
import { findFfmpegBinary } from './youtube-extractor.js';

const execFileAsync = promisify(execFile);

const V1_INTERACTIONS = 'https://generativelanguage.googleapis.com/v1/interactions';
const V1BETA_INTERACTIONS = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const FILES_UPLOAD_URL = 'https://generativelanguage.googleapis.com/upload/v1beta/files';
const FILES_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/';

const MODEL_THINKING_LEVELS = {
  'gemini-helium': 'low',
  'gemini-3.5-flash-lite': 'minimal',
  'gemini-3.1-flash-lite': 'minimal',
  'gemini-4-hydrogen': 'low',
  'gemma-4-31b-it': null,
};

const TEXT_FALLBACK_ORDER = [
  'gemini-helium',
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
  'gemma-4-31b-it',
];

const MULTIMODAL_FALLBACK_ORDER = [
  'gemini-helium',
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
];

const TRANSCRIBE_FALLBACK_ORDER = [
  'gemini-transcribe-1',
  'gemini-3.5-transcribe',
];

const INTERACTIONS_API_REVISION = '2026-05-20';

function getFallbackChain(primary, multimodal = false) {
  const order = multimodal ? MULTIMODAL_FALLBACK_ORDER : TEXT_FALLBACK_ORDER;
  const pick = primary && order.includes(primary) ? primary : order[0];
  return [pick, ...order.filter((m) => m !== pick)];
}

function normalizeAudioMime(filePath, rawMime) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const m = String(rawMime || '').toLowerCase().split(';')[0].trim();
  if (ext === '.mp3' || m === 'audio/mpeg' || m === 'audio/mp3') return 'audio/mpeg';
  if (ext === '.m4a' || ext === '.mp4' || m === 'audio/mp4' || m === 'audio/x-m4a' || m === 'audio/m4a') {
    return 'audio/mp4';
  }
  if (ext === '.wav' || m === 'audio/wav' || m === 'audio/x-wav') return 'audio/wav';
  if (ext === '.ogg' || ext === '.opus' || m === 'audio/ogg') return 'audio/ogg';
  if (ext === '.webm' || m === 'audio/webm') return 'audio/webm';
  if (ext === '.flac' || m === 'audio/flac') return 'audio/flac';
  if (ext === '.aac' || m === 'audio/aac') return 'audio/aac';
  return 'audio/mp4';
}

export function classifyApiError(status, bodyText) {
  let msg = '';
  try {
    const parsed = JSON.parse(bodyText);
    msg = parsed?.error?.message || parsed?.message || '';
  } catch {
    msg = String(bodyText || '').slice(0, 220);
  }
  if (status === 401 || status === 403 || /api key/i.test(msg)) {
    return {
      code: 'AUTH_ERROR',
      retryable: false,
      message: msg || 'Invalid or unauthorized Gemini API key.',
    };
  }
  if (status === 429 || /quota|rate limit|resource exhausted/i.test(msg)) {
    return {
      code: 'RATE_LIMIT',
      retryable: true,
      message: msg || 'Gemini rate limit reached. Retrying with backup model…',
    };
  }
  if (status === 503 || status === 500 || status === 502 || status === 504) {
    return {
      code: 'SERVER_BUSY',
      retryable: true,
      message: msg || `Gemini temporarily busy (HTTP ${status}).`,
    };
  }
  return {
    code: 'API_ERROR',
    retryable: status === 404,
    message: msg || `Gemini API error (HTTP ${status}).`,
  };
}

function extractOutputText(interaction) {
  if (!interaction || typeof interaction !== 'object') return '';
  if (typeof interaction.output_text === 'string' && interaction.output_text) {
    return interaction.output_text;
  }
  const parts = [];
  if (Array.isArray(interaction.steps)) {
    for (let i = interaction.steps.length - 1; i >= 0; i--) {
      const step = interaction.steps[i];
      if (step?.type && step.type !== 'model_output') continue;
      for (const c of step?.content || []) {
        if (c?.type === 'text' && typeof c.text === 'string') {
          parts.unshift(c.text);
        }
      }
      if (parts.length > 0) break;
    }
  }
  if (parts.length === 0 && Array.isArray(interaction.outputs)) {
    for (const o of interaction.outputs) {
      if (o?.type === 'text' && typeof o.text === 'string') parts.push(o.text);
    }
  }
  return parts.join('');
}

function extractWordAnnotations(interaction) {
  const words = [];
  for (const step of interaction?.steps || []) {
    for (const content of step?.content || []) {
      const contentBytes =
        typeof content?.text === 'string' && content.text
          ? Buffer.from(content.text, 'utf8')
          : null;
      for (const ann of content?.annotations || []) {
        if (ann?.type !== 'word_info') continue;
        let wordText = typeof ann.text === 'string' ? ann.text.trim() : '';
        if (
          !wordText &&
          contentBytes &&
          typeof ann.start_index === 'number' &&
          typeof ann.end_index === 'number' &&
          ann.end_index > ann.start_index
        ) {
          wordText = contentBytes
            .subarray(
              Math.max(0, ann.start_index),
              Math.min(contentBytes.length, ann.end_index)
            )
            .toString('utf8')
            .trim();
        }
        if (!wordText) continue;
        const startMs = parseDurationOffsetMs(ann.start_offset);
        const endMs = parseDurationOffsetMs(ann.end_offset);
        if (startMs !== null) {
          words.push({
            text: wordText,
            startMs,
            endMs: endMs !== null ? Math.max(startMs + 40, endMs) : startMs + 220,
            speaker: ann.speaker || null,
            languageCode: ann.language_code || '',
          });
        }
      }
    }
  }
  return words.filter((w) => w.text.length > 0);
}

const VALID_PITCH_NOTE_RE = /^[A-Ga-g](?:#|b|♯|♭)?[0-8]?$/;

/**
 * Normalizes AI-generated timed musical note phrases (`noteCues`) so every cue has
 * clean chronological millisecond boundaries, valid pitch names, chord, instrument,
 * section, intensity, and motif.
 */
export function normalizeNoteCues(rawNotes = [], maxAudioMs = 600000, offsetMs = 0) {
  if (!Array.isArray(rawNotes) || rawNotes.length === 0) return [];
  const capMs = Math.max(5000, Math.round(Number(maxAudioMs) || 600000));
  const cleaned = [];

  for (const row of rawNotes) {
    if (!row || typeof row !== 'object') continue;
    const rawStart =
      typeof row.startMs === 'number' && Number.isFinite(row.startMs)
        ? row.startMs
        : typeof row.start === 'number' && Number.isFinite(row.start)
          ? Math.round(row.start * 1000) + offsetMs
          : null;
    if (rawStart === null) continue;
    const rawEnd =
      typeof row.endMs === 'number' && Number.isFinite(row.endMs)
        ? row.endMs
        : typeof row.end === 'number' && Number.isFinite(row.end)
          ? Math.round(row.end * 1000) + offsetMs
          : rawStart + 2800;

    const rawNoteList = Array.isArray(row.notes)
      ? row.notes
      : typeof row.notes === 'string'
        ? row.notes.split(/[\s,→>-]+/)
        : [];
    const notes = rawNoteList
      .map((n) => {
        const s = (typeof n === 'object' && n ? String(n.pitch || n.note || '') : String(n || ''))
          .trim()
          .replace(/♯/g, '#')
          .replace(/♭/g, 'b');
        if (!s || !VALID_PITCH_NOTE_RE.test(s)) return '';
        return s[0].toUpperCase() + s.slice(1);
      })
      .filter(Boolean)
      .slice(0, 16);

    const chord = String(row.chord || '').trim().slice(0, 24);
    const instrument = String(row.instrument || '').trim().slice(0, 32);
    const section = String(row.section || '').trim().slice(0, 40);
    const motif = String(row.motif || '').trim().slice(0, 80);
    const rawInt = String(row.intensity || 'normal').toLowerCase();
    const intensity = ['soft', 'normal', 'peak'].includes(rawInt) ? rawInt : 'normal';

    if (notes.length === 0 && !chord && !motif) continue;

    const startMs = Math.max(0, Math.min(capMs - 250, Math.round(rawStart)));
    const endMs = Math.max(startMs + 350, Math.min(capMs, Math.round(rawEnd)));
    cleaned.push({
      startMs,
      endMs,
      notes,
      chord,
      instrument: instrument || 'Melody',
      section,
      intensity,
      motif,
    });
  }

  cleaned.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const out = [];
  for (const item of cleaned) {
    const prev = out[out.length - 1];
    if (prev) {
      if (
        Math.abs(item.startMs - prev.startMs) < 900 &&
        prev.chord === item.chord &&
        prev.notes.join(',') === item.notes.join(',')
      ) {
        continue;
      }
      if (item.startMs < prev.endMs && item.startMs > prev.startMs + 250) {
        prev.endMs = item.startMs;
      }
    }
    out.push(item);
  }

  return out.map((c, idx) => ({ id: idx, ...c }));
}

export function mergeNoteCues(baseNotes = [], extraNotes = [], maxAudioMs = 600000) {
  return normalizeNoteCues([...(baseNotes || []), ...(extraNotes || [])], maxAudioMs, 0);
}

function stripJsonFences(text) {
  const s = String(text || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  return fenced ? fenced[1].trim() : s;
}

/**
 * Tolerant JSON parser for LLM responses:
 * - Strips markdown code fences even when surrounded by conversational prose
 * - Extracts the outermost `{...}` or `[...]` block if direct parse fails
 * - Repairs trailing commas before `}` / `]`
 */
export function safeParseModelJson(rawText) {
  const cleaned = stripJsonFences(rawText);
  if (!cleaned) {
    const err = new Error('Model returned an empty response.');
    err.code = 'EMPTY_RESPONSE';
    err.retryable = true;
    throw err;
  }

  const tryParse = (candidate) => {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      const noTrailingCommas = candidate.replace(/,\s*([}\]])/g, '$1');
      try {
        return { ok: true, value: JSON.parse(noTrailingCommas) };
      } catch {
        return { ok: false, value: null };
      }
    }
  };

  let res = tryParse(cleaned);
  if (res.ok) return res.value;

  const firstObj = cleaned.indexOf('{');
  const lastObj = cleaned.lastIndexOf('}');
  if (firstObj !== -1 && lastObj > firstObj) {
    res = tryParse(cleaned.slice(firstObj, lastObj + 1));
    if (res.ok) return res.value;
  }

  const firstArr = cleaned.indexOf('[');
  const lastArr = cleaned.lastIndexOf(']');
  if (firstArr !== -1 && lastArr > firstArr) {
    res = tryParse(cleaned.slice(firstArr, lastArr + 1));
    if (res.ok) return res.value;
  }

  const err = new Error('Model returned malformed JSON.');
  err.code = 'JSON_PARSE_ERROR';
  err.retryable = true;
  throw err;
}

const NON_LATIN_TARGET_RE = {
  ar: /[\u0600-\u06FF]/,
  he: /[\u0590-\u05FF]/,
  fa: /[\u0600-\u06FF]/,
  ur: /[\u0600-\u06FF]/,
  ru: /[\u0400-\u04FF]/,
  ja: /[\u3040-\u30FF\u4E00-\u9FFF]/,
  ko: /[\uAC00-\uD7AF\u1100-\u11FF]/,
  hi: /[\u0900-\u097F]/,
  zh: /[\u4E00-\u9FFF]/,
};

const BCP47_HINTS = {
  en: 'en-US',
  ar: 'ar-EG',
  es: 'es-ES',
  fr: 'fr-FR',
  de: 'de-DE',
  pt: 'pt-BR',
  it: 'it-IT',
  tr: 'tr-TR',
  ru: 'ru-RU',
  ja: 'ja-JP',
  ko: 'ko-KR',
  hi: 'hi-IN',
  zh: 'cmn-Hans-CN',
};

function resolveBcp47Hint(lang) {
  const clean = String(lang || '').trim();
  if (!clean || clean === 'auto' || clean === 'und') return '';
  if (/^[a-z]{2,3}-[A-Za-z0-9]{2,4}$/.test(clean)) return clean;
  const base = clean.toLowerCase().split(/[-_]/)[0];
  return BCP47_HINTS[base] || '';
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function extractAudioSlice(audioPath, startMs, endMs) {
  const ffmpeg = findFfmpegBinary();
  if (!ffmpeg || !audioPath || !fs.existsSync(audioPath)) return null;
  const startSec = Math.max(0, startMs / 1000);
  const durSec = Math.max(2, (endMs - startMs) / 1000);
  const tmpPath = path.join(
    os.tmpdir(),
    `lyricstage_slice_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.mp3`
  );
  try {
    await execFileAsync(
      ffmpeg,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        startSec.toFixed(3),
        '-i',
        audioPath,
        '-t',
        durSec.toFixed(3),
        '-vn',
        '-ac',
        '1',
        '-ar',
        '24000',
        '-b:a',
        '64k',
        tmpPath,
      ],
      { maxBuffer: 4 * 1024 * 1024, timeout: 45000 }
    );
    if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 1024) {
      return tmpPath;
    }
  } catch {
    // ignore slice errors
  }
  try {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  } catch {}
  return null;
}

function normalizedWordOverlap(a, b) {
  const wa = new Set(String(a || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').split(/\s+/).filter(Boolean));
  const wb = new Set(String(b || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').split(/\s+/).filter(Boolean));
  if (wa.size === 0 || wb.size === 0) return 0;
  let hit = 0;
  for (const w of wa) if (wb.has(w)) hit++;
  return hit / Math.max(wa.size, wb.size);
}

/**
 * Merges base cues with newly recovered cues (from missed vocal windows or overlapping chunks),
 * deduplicating overlapping boundary lines, sorting chronologically, clamping overlaps, and re-indexing.
 */
export function mergeRecoveredCues(baseCues, recoveredCues, maxAudioMs = 600000) {
  const combined = [...(baseCues || []), ...(recoveredCues || [])]
    .filter((c) => c && typeof c.text === 'string' && c.text.trim())
    .map((c) => ({
      ...c,
      startMs: Math.max(0, Math.min(maxAudioMs - 200, Math.round(Number(c.startMs) || 0))),
      endMs: Math.max(
        Math.round(Number(c.startMs) || 0) + 300,
        Math.min(maxAudioMs, Math.round(Number(c.endMs) || Number(c.startMs) + 2000))
      ),
    }))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  const deduped = [];
  for (const cue of combined) {
    const prev = deduped[deduped.length - 1];
    if (prev) {
      const sameText =
        prev.text.toLowerCase() === cue.text.toLowerCase() ||
        normalizedWordOverlap(prev.text, cue.text) >= 0.72;
      if (sameText && Math.abs(cue.startMs - prev.startMs) < 2800) {
        // Prefer the cue with richer word timing if one has words
        if (!prev.words && cue.words) {
          deduped[deduped.length - 1] = cue;
        }
        continue;
      }
      if (cue.startMs < prev.endMs && cue.startMs > prev.startMs + 220) {
        prev.endMs = cue.startMs;
        if (typeof prev.vocalEndMs === 'number') {
          prev.vocalEndMs = Math.min(prev.vocalEndMs, prev.endMs);
        }
      }
    }
    deduped.push(cue);
  }

  return deduped.map((c, idx) => ({
    ...c,
    id: idx,
    vocalStartMs: typeof c.vocalStartMs === 'number' ? Math.max(c.startMs, Math.min(c.endMs, c.vocalStartMs)) : c.startMs,
    vocalEndMs: typeof c.vocalEndMs === 'number' ? Math.max(c.startMs + 200, Math.min(c.endMs, c.vocalEndMs)) : c.endMs,
  }));
}

async function callInteractionWithFallback({
  apiKey,
  endpoint = V1_INTERACTIONS,
  models,
  buildBody,
  timeoutMs = 90000,
  expectJson = false,
  fetchImpl = fetch,
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    const err = new Error('Missing Gemini API key. Open Settings to paste your key.');
    err.code = 'NO_KEY';
    throw err;
  }

  let lastErr = null;
  let sawRateLimit = false;

  const attemptSequence = async (modelList, allowBackoff = true) => {
    for (let i = 0; i < modelList.length; i++) {
      const model = modelList[i];
      const body = buildBody(model);
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': cleanKey,
            'Api-Revision': INTERACTIONS_API_REVISION,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });

        const rawText = await res.text();
        if (!res.ok) {
          const classified = classifyApiError(res.status, rawText);
          if (classified.code === 'RATE_LIMIT') sawRateLimit = true;
          const err = new Error(classified.message);
          err.code = classified.code;
          err.retryable = classified.retryable;
          lastErr = err;
          if (!classified.retryable) throw err;
          if (i < modelList.length - 1 && allowBackoff && (classified.code === 'RATE_LIMIT' || classified.code === 'SERVER_BUSY')) {
            await sleep(650 + Math.floor(Math.random() * 450));
          }
          continue;
        }

        const data = JSON.parse(rawText);
        if (data?.status === 'failed' || data?.error) {
          const msg = data?.error?.message || `Gemini returned failed status (${model}).`;
          const err = new Error(msg);
          err.code = 'MODEL_FAILED';
          err.retryable = true;
          lastErr = err;
          continue;
        }

        const text = extractOutputText(data);
        if (expectJson) {
          const parsed = safeParseModelJson(text);
          return { data, modelUsed: model, text, parsed };
        }
        return { data, modelUsed: model, text, parsed: null };
      } catch (err) {
        lastErr = err;
        if (err?.retryable === false) throw err;
        if (i < modelList.length - 1 && allowBackoff) {
          await sleep(400);
        }
      }
    }
    return null;
  };

  const first = await attemptSequence(models, true);
  if (first) return first;

  // If rate-limited across models on sweep 1, cool down briefly and retry top 2 models once
  if (sawRateLimit && models.length > 0) {
    await sleep(2200);
    const second = await attemptSequence(models.slice(0, 2), false);
    if (second) return second;
  }

  throw lastErr || new Error('Gemini request failed.');
}

/**
 * Resumable / multipart upload to the Gemini Files API (`v1beta`) for reliable audio handling.
 */
async function uploadFileToGemini(apiKey, filePath, mimeType, fetchImpl = fetch) {
  const bytes = fs.readFileSync(filePath);
  const displayName = path.basename(filePath);
  const startRes = await fetchImpl(FILES_UPLOAD_URL, {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(bytes.byteLength),
      'X-Goog-Upload-Header-Content-Type': mimeType,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: displayName } }),
    signal: AbortSignal.timeout(30000),
  });

  if (!startRes.ok) {
    throw new Error(`Files upload start failed (HTTP ${startRes.status})`);
  }
  const uploadUrl = startRes.headers.get('x-goog-upload-url');
  if (!uploadUrl) {
    throw new Error('Missing x-goog-upload-url header.');
  }

  const upRes = await fetchImpl(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Length': String(bytes.byteLength),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize',
    },
    body: bytes,
    signal: AbortSignal.timeout(90000),
  });
  if (!upRes.ok) {
    throw new Error(`Files upload finalize failed (HTTP ${upRes.status})`);
  }
  const json = await upRes.json();
  const fileObj = json.file || json;

  // Poll briefly if file state is PROCESSING
  let state = fileObj.state;
  let attempts = 0;
  while (state === 'PROCESSING' && attempts < 15) {
    await new Promise((r) => setTimeout(r, 1200));
    attempts++;
    const check = await fetchImpl(`${FILES_BASE_URL}${fileObj.name}`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(15000),
    });
    if (check.ok) {
      const cj = await check.json();
      state = cj.state;
      if (state === 'ACTIVE') return cj;
      if (state === 'FAILED') throw new Error('Gemini file processing failed.');
    }
  }

  return fileObj;
}

async function deleteGeminiFile(apiKey, fileName, fetchImpl = fetch) {
  if (!fileName) return;
  try {
    await fetchImpl(`${FILES_BASE_URL}${fileName}`, {
      method: 'DELETE',
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    // best effort cleanup
  }
}

export async function testApiKey(apiKey, preferredModel = 'gemini-3.5-flash-lite') {
  try {
    const chain = getFallbackChain(preferredModel, false).slice(0, 3);
    const { modelUsed } = await callInteractionWithFallback({
      apiKey,
      endpoint: V1_INTERACTIONS,
      models: chain,
      timeoutMs: 18000,
      buildBody: (model) => {
        const body = {
          model,
          input: 'Reply OK.',
          store: false,
          generation_config: { max_output_tokens: 16 },
        };
        const t = MODEL_THINKING_LEVELS[model];
        if (t) body.generation_config.thinking_level = t;
        return body;
      },
    });
    return { ok: true, modelUsed, message: `Connected using ${modelUsed}!` };
  } catch (err) {
    return { ok: false, message: err?.message || 'Connection test failed.' };
  }
}

export function parseTimestampToMs(str) {
  if (typeof str === 'number' && Number.isFinite(str)) {
    return Math.max(0, Math.round(str * 1000));
  }
  const clean = String(str || '').trim().replace(',', '.');
  if (/^\d+(?:\.\d+)?s?$/i.test(clean)) {
    return Math.max(0, Math.round(parseFloat(clean) * 1000));
  }
  const parts = clean.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) return Math.max(0, Math.round((parts[0] * 60 + parts[1]) * 1000));
  if (parts.length === 3) {
    return Math.max(0, Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000));
  }
  return null;
}

/**
 * Pure AI Multimodal Audio Engine:
 * 1. Listens directly to the real audio file using `gemini-transcribe-1` (exact millisecond
 *    word-level timestamps) + `gemini-helium` (chunked multimodal audio listening).
 * 2. Extracts BOTH exact verbatim sung lyrics + word/line timestamps AND synced musical notes
 *    (`noteCues`, `musicalKey`, `bpm`, `isInstrumental`).
 * 3. If the song has NO lyrics at all (instrumental), cleanly sets `isInstrumental: true`,
 *    `cues: []`, `timingSource: 'ai-instrumental'`, and generates full-song synced musical notes!
 */
export async function syncLyricsWithAudio({
  apiKey,
  model = 'gemini-helium',
  audioPath,
  mimeType,
  cues = [],
  durationSec = 0,
  title = '',
  styleTags = '',
  sourceLanguage = '',
  trustGuideWindows = false,
  recoverGapsOnly = false,
  includeNotes = true,
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    const err = new Error('Missing Gemini API key. Open Settings to save your key first.');
    err.code = 'NO_KEY';
    throw err;
  }
  if (!audioPath || !fs.existsSync(audioPath)) {
    throw new Error('Local audio file not found for sync.');
  }

  const audioMime = normalizeAudioMime(audioPath, mimeType);
  const stat = fs.statSync(audioPath);

  // Offline 20ms vocal envelope used only to get accurate duration and detect skipped vocal windows
  const vocalEnv = await extractAudioVocalEnvelope(audioPath).catch(() => null);
  const effDurationSec =
    durationSec > 0 ? durationSec : vocalEnv?.durationMs ? vocalEnv.durationMs / 1000 : 0;
  const maxAudioMs = effDurationSec > 0 ? Math.round(effDurationSec * 1000) : 600000;
  const multimodalModels = getFallbackChain(model, true);

  const noteCueItemSchema = {
    type: 'object',
    properties: {
      start: { type: 'number', description: 'Phrase start time in seconds relative to start of this audio clip.' },
      end: { type: 'number', description: 'Phrase end time in seconds relative to start of this audio clip.' },
      notes: {
        type: 'array',
        items: { type: 'string' },
        description: 'Sequence of main melody/riff musical pitch notes in scientific notation (e.g. ["E4","G4","A4","B4"]).',
      },
      chord: { type: 'string', description: 'Active harmony chord symbol (e.g. "Am7", "Fmaj7", "C", "G").' },
      instrument: { type: 'string', description: 'Lead instrument for this phrase (e.g. "Piano", "Guitar", "Synth Lead", "Strings", "Bass").' },
      section: { type: 'string', description: 'Section name (e.g. "Intro", "Verse 1", "Chorus", "Guitar Solo", "Outro").' },
      intensity: { type: 'string', enum: ['soft', 'normal', 'peak'] },
      motif: { type: 'string', description: 'Short 2-5 word musical feel cue (e.g. "Warm arpeggio", "Rising synth hook").' },
    },
    required: ['start', 'end', 'notes', 'chord', 'instrument'],
  };

  const transcribeSegmentSchema = {
    type: 'object',
    properties: {
      hasLyrics: { type: 'boolean', description: 'True if there are actual sung/rapped human lyrics in this clip; false if purely instrumental.' },
      language: { type: 'string', description: 'ISO 639-1 language code of the main vocals (e.g. en, ja, ar, pt, es), or "instrumental" if none.' },
      musicalKey: { type: 'string', description: 'Detected musical key (e.g. "C minor", "G major", "F# minor").' },
      bpm: { type: 'integer', description: 'Estimated tempo in BPM (e.g. 96, 128).' },
      lines: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            start: { type: 'number', description: 'Exact vocal start time in seconds relative to 0.0s of this clip (e.g. 4.35).' },
            end: { type: 'number', description: 'Exact vocal end time in seconds relative to 0.0s of this clip (e.g. 7.80).' },
            mid: { type: 'number', description: 'Optional exact midpoint second when tempo shifts, holds a note, or pauses mid-line.' },
            text: { type: 'string', description: 'Exact verbatim sung lyric line in original language. Never invent words or output [Music].' },
            section: { type: 'string', description: 'Optional section label like Verse, Chorus, Bridge.' },
          },
          required: ['start', 'end', 'text'],
        },
      },
      notes: {
        type: 'array',
        items: noteCueItemSchema,
        description: 'Timed musical note phrases (every 2-5 seconds) covering melodies, chords, intros, breaks, and solos.',
      },
    },
    required: ['hasLyrics', 'lines', 'notes'],
  };

  const notesOnlySchema = {
    type: 'object',
    properties: {
      hasLyrics: { type: 'boolean' },
      musicalKey: { type: 'string', description: 'Detected musical key (e.g. "A minor", "D major").' },
      bpm: { type: 'integer', description: 'Estimated tempo in BPM.' },
      notes: {
        type: 'array',
        items: noteCueItemSchema,
        description: 'Continuous synced musical note & chord phrases every 2-5 seconds across the entire clip.',
      },
    },
    required: ['notes'],
  };

  const isNonLyricNoise = (txt) =>
    /^[\s♪♫🎵🎶]*(\[[^\]]{1,30}\]|\([^)]*(?:music|instrumental|applause|silence|beat|intro|outro)[^)]*\)|\.{2,}|♪+|♫+)[\s♪♫🎵🎶]*$/i.test(
      String(txt || '').trim()
    );

  // Helper: generates synced musical notes from an already-uploaded audioInputPart or sliced chunks
  const generateNotesFromAudio = async (uploadedAudioPart) => {
    try {
      if (effDurationSec > 95 && findFfmpegBinary()) {
        const chunkMs = 75000;
        const overlapMs = 4000;
        let allNotes = [];
        let musicalKey = '';
        let bpm = null;
        let modelUsed = multimodalModels[0];
        for (let s = 0; s < maxAudioMs; s += chunkMs) {
          const wStart = s === 0 ? 0 : Math.max(0, s - overlapMs);
          const wEnd = Math.min(maxAudioMs, s + chunkMs);
          if (wEnd - wStart < 3000) break;
          const slicePath = await extractAudioSlice(audioPath, wStart, wEnd);
          if (!slicePath) continue;
          try {
            const sliceB64 = fs.readFileSync(slicePath).toString('base64');
            const winDurSec = Math.max(1, (wEnd - wStart) / 1000);
            const { parsed, modelUsed: mu } = await callInteractionWithFallback({
              apiKey: cleanKey,
              endpoint: V1BETA_INTERACTIONS,
              models: multimodalModels,
              timeoutMs: 90000,
              expectJson: true,
              buildBody: (activeModel) => ({
                model: activeModel,
                system_instruction:
                  'You are a master musician and audio pitch transcriber. Listen carefully to this audio clip from 0.0s to the end and transcribe the real musical melody notes (scientific pitch like C4, D#4, G4, A4), chord progression (Am7, Fmaj7, C, G), lead instrument, and section as continuous synced phrases every 2.5–5 seconds relative to 0.0s of THIS clip. Track the actual sound accurately.',
                input: [
                  {
                    type: 'text',
                    text: `Song: "${title || 'Track'}". ${styleTags ? `Style: ${styleTags}. ` : ''}Clip is ${winDurSec.toFixed(1)}s long (from ${(wStart / 1000).toFixed(1)}s to ${(wEnd / 1000).toFixed(1)}s). Output musicalKey, bpm, and continuous synced musical notes covering this entire clip.`,
                  },
                  { type: 'audio', data: sliceB64, mime_type: 'audio/mpeg' },
                ],
                response_format: {
                  type: 'text',
                  mime_type: 'application/json',
                  schema: notesOnlySchema,
                },
                generation_config: {
                  max_output_tokens: 6144,
                  ...(MODEL_THINKING_LEVELS[activeModel] ? { thinking_level: MODEL_THINKING_LEVELS[activeModel] } : {}),
                },
                store: false,
              }),
            });
            modelUsed = mu;
            if (!musicalKey && parsed?.musicalKey) musicalKey = String(parsed.musicalKey).trim();
            if (!bpm && Number.isFinite(Number(parsed?.bpm)) && Number(parsed.bpm) >= 40 && Number(parsed.bpm) <= 240) {
              bpm = Math.round(Number(parsed.bpm));
            }
            const norm = normalizeNoteCues(parsed?.notes || [], maxAudioMs, wStart);
            allNotes = mergeNoteCues(allNotes, norm, maxAudioMs);
          } catch {
            // continue remaining chunks
          } finally {
            try {
              if (fs.existsSync(slicePath)) fs.unlinkSync(slicePath);
            } catch {}
          }
          if (wEnd >= maxAudioMs) break;
        }
        return { noteCues: allNotes, musicalKey, bpm, modelUsed };
      }

      const { parsed, modelUsed } = await callInteractionWithFallback({
        apiKey: cleanKey,
        endpoint: V1BETA_INTERACTIONS,
        models: multimodalModels,
        timeoutMs: 95000,
        expectJson: true,
        buildBody: (activeModel) => ({
          model: activeModel,
          system_instruction:
            'You are a master musician and audio pitch transcriber. Listen closely to the entire track from 0.0s to the end and extract the real synced melody notes (scientific pitch like C4, E4, G4, A4), active chord progression, lead instrument, and musical section as continuous timed phrases every 2.5–5 seconds. Track the real sound accurately.',
          input: [
            {
              type: 'text',
              text: `Song: "${title || 'Track'}". ${styleTags ? `Style: ${styleTags}. ` : ''}${effDurationSec ? `Duration: ${effDurationSec.toFixed(1)}s. ` : ''}Return musicalKey, bpm, and continuous synced musical notes across the entire song.`,
            },
            uploadedAudioPart,
          ],
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: notesOnlySchema,
          },
          generation_config: {
            max_output_tokens: 8192,
            ...(MODEL_THINKING_LEVELS[activeModel] ? { thinking_level: MODEL_THINKING_LEVELS[activeModel] } : {}),
          },
          store: false,
        }),
      });
      return {
        noteCues: normalizeNoteCues(parsed?.notes || [], maxAudioMs, 0),
        musicalKey: String(parsed?.musicalKey || '').trim(),
        bpm:
          Number.isFinite(Number(parsed?.bpm)) && Number(parsed.bpm) >= 40 && Number(parsed.bpm) <= 240
            ? Math.round(Number(parsed.bpm))
            : null,
        modelUsed,
      };
    } catch {
      return { noteCues: [], musicalKey: '', bpm: null, modelUsed: multimodalModels[0] };
    }
  };

  // Helper: transcribes BOTH lyrics AND musical notes for a local audio slice [startMs, endMs]
  const transcribeAudioWindow = async (winStartMs, winEndMs, hintContext = '') => {
    const slicePath = await extractAudioSlice(audioPath, winStartMs, winEndMs);
    if (!slicePath) {
      return { cues: [], noteCues: [], hasLyrics: false, language: '', musicalKey: '', bpm: null, modelUsed: '' };
    }
    try {
      const sliceB64 = fs.readFileSync(slicePath).toString('base64');
      const winDurSec = Math.max(1, (winEndMs - winStartMs) / 1000);
      const { parsed, modelUsed } = await callInteractionWithFallback({
        apiKey: cleanKey,
        endpoint: V1BETA_INTERACTIONS,
        models: multimodalModels,
        timeoutMs: 105000,
        expectJson: true,
        buildBody: (activeModel) => ({
          model: activeModel,
          system_instruction:
            'You are a precision AI karaoke lyricist and music transcriber. Listen carefully to EVERY second of this audio clip from 0.0s to the end.\n' +
            '1) LYRICS (`lines`): Transcribe EVERY real sung/rapped vocal line verbatim in its original language with exact `start`, `end`, and optional `mid` seconds relative to 0.0s of THIS clip. Do NOT skip verses or repeated choruses. Do NOT invent lyrics or write `[Music]` tags — if a section or the whole clip is purely instrumental with NO human singing, set `hasLyrics: false` and return an empty `lines: []` array.\n' +
            '2) MUSICAL NOTES (`notes`): ALWAYS transcribe the real synced musical melody pitch notes (e.g. ["E4","G4","A4","B4"]), active chord (e.g. "Em7"), lead instrument, and section every 2.5–5 seconds across the entire clip (especially during intros, instrumental breaks, solos, and purely instrumental tracks).',
          input: [
            {
              type: 'text',
              text: `Song: "${title || 'Unknown'}". ${styleTags ? `Style: ${styleTags}. ` : ''}This clip is ${winDurSec.toFixed(1)}s long (from ${(winStartMs / 1000).toFixed(1)}s to ${(winEndMs / 1000).toFixed(1)}s of the song). ${hintContext}Return exact sung lines (if any) AND synced musical notes with timestamps relative to 0.0s of this clip.`,
            },
            {
              type: 'audio',
              data: sliceB64,
              mime_type: 'audio/mpeg',
            },
          ],
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: transcribeSegmentSchema,
          },
          generation_config: {
            max_output_tokens: 8192,
            ...(MODEL_THINKING_LEVELS[activeModel] ? { thinking_level: MODEL_THINKING_LEVELS[activeModel] } : {}),
          },
          store: false,
        }),
      });

      const out = (parsed?.lines || [])
        .filter((l) => l && typeof l.text === 'string' && l.text.trim() && !isNonLyricNoise(l.text))
        .map((l, idx) => {
          const relS = Math.max(0, Math.min(winDurSec - 0.1, Number(l.start) || 0));
          const relE = Math.max(relS + 0.3, Math.min(winDurSec, Number(l.end) || relS + 2.2));
          const s = Math.min(maxAudioMs - 300, Math.round(winStartMs + relS * 1000));
          const e = Math.max(s + 350, Math.min(maxAudioMs, Math.round(winStartMs + relE * 1000)));
          const relM = typeof l.mid === 'number' && Number.isFinite(l.mid) ? Math.round(winStartMs + l.mid * 1000) : null;
          const hasMid = relM !== null && relM > s + 120 && relM < e - 120;
          return {
            id: idx,
            text: l.text.trim(),
            section: String(l.section || '').trim(),
            sectionShort: '',
            sectionNote: '',
            intensity: /chorus/i.test(l.section || '') ? 'peak' : 'normal',
            startMs: s,
            endMs: e,
            vocalStartMs: s,
            vocalEndMs: e,
            beats: hasMid
              ? [
                  { timeMs: s, progress: 0 },
                  { timeMs: relM, progress: 0.5 },
                  { timeMs: e, progress: 1 },
                ]
              : null,
            ...(hasMid ? { beatsOrigin: 'syllable' } : {}),
            words: null,
          };
        });
      const noteCues = normalizeNoteCues(parsed?.notes || [], maxAudioMs, winStartMs);
      return {
        cues: out,
        noteCues,
        hasLyrics: out.length > 0 && parsed?.hasLyrics !== false,
        language: parsed?.language || '',
        musicalKey: String(parsed?.musicalKey || '').trim(),
        bpm:
          Number.isFinite(Number(parsed?.bpm)) && Number(parsed.bpm) >= 40 && Number(parsed.bpm) <= 240
            ? Math.round(Number(parsed.bpm))
            : null,
        modelUsed,
      };
    } catch {
      return { cues: [], noteCues: [], hasLyrics: false, language: '', musicalKey: '', bpm: null, modelUsed: '' };
    } finally {
      try {
        if (fs.existsSync(slicePath)) fs.unlinkSync(slicePath);
      } catch {}
    }
  };

  // Helper: scans for uncovered vocal gaps (>=7.5s) and recovers any missed sung lines!
  const recoverGapsIfAny = async (initialCues) => {
    if (!vocalEnv || !findFfmpegBinary()) return { cues: initialCues, recoveredCount: 0, language: '', modelUsed: '' };
    const gaps = detectMissedVocalGaps(initialCues, vocalEnv, effDurationSec, {
      minGapMs: 7500,
      minVocalSec: 1.8,
      maxGaps: 6,
    });
    if (gaps.length === 0) return { cues: initialCues, recoveredCount: 0, language: '', modelUsed: '' };

    const recovered = [];
    let lang = '';
    let lastModel = '';
    for (const gap of gaps) {
      const seg = await transcribeAudioWindow(
        gap.startMs,
        gap.endMs,
        'Vocals were detected in this specific section that were missed earlier. '
      );
      if (seg.cues.length > 0) {
        recovered.push(...seg.cues);
        if (!lang && seg.language) lang = seg.language;
        if (seg.modelUsed) lastModel = seg.modelUsed;
      }
    }
    if (recovered.length === 0) return { cues: initialCues, recoveredCount: 0, language: '', modelUsed: lastModel };
    return {
      cues: mergeRecoveredCues(initialCues, recovered, maxAudioMs),
      recoveredCount: recovered.length,
      language: lang,
      modelUsed: lastModel,
    };
  };

  // Targeted gap-recovery mode (e.g. partial YouTube auto-ASR that missed a verse/chorus):
  // keeps valid existing lines and ONLY transcribes uncovered vocal sections!
  if (recoverGapsOnly && Array.isArray(cues) && cues.length > 0) {
    const rec = await recoverGapsIfAny(cues);
    const refined = await refineCuesWithAudioCadence(rec.cues, audioPath, {
      env: vocalEnv,
      autoCalibrateOffset: true,
      maxOffsetShiftMs: 3000,
    }).catch(() => ({ cues: rec.cues }));
    return {
      cues: refined.cues,
      sourceLanguage: rec.language || sourceLanguage || 'auto',
      timingSource: rec.recoveredCount > 0 ? 'ai-hybrid' : 'yt-asr',
      confidence: 0.88,
      modelUsed: rec.modelUsed || multimodalModels[0],
      recoveredGapLines: rec.recoveredCount,
    };
  }

  let uploadedFile = null;
  let audioInputPart = null;

  try {
    // Prefer Files API upload (works seamlessly for both gemini-3.5-transcribe and large songs)
    try {
      uploadedFile = await uploadFileToGemini(cleanKey, audioPath, audioMime);
      audioInputPart = {
        type: 'audio',
        uri: uploadedFile.uri,
        mime_type: uploadedFile.mimeType || audioMime,
      };
    } catch {
      if (stat.size > 16 * 1024 * 1024) {
        throw new Error('Audio file exceeds 16 MB and Files API upload failed.');
      }
      const b64 = fs.readFileSync(audioPath).toString('base64');
      audioInputPart = {
        type: 'audio',
        data: b64,
        mime_type: audioMime,
      };
    }

    let bestResult = null;
    let transcribeError = null;
    let transcribeWords = [];
    let transcribeModelUsed = '';

    // Pass 1: Dedicated `gemini-transcribe-1` (with `gemini-3.5-transcribe` fallback) for exact word-level ms timestamps!
    try {
      const langHint = resolveBcp47Hint(sourceLanguage);
      const transcribeConfig = {
        mode: {
          type: 'verbatim',
          timestamp_granularities: ['word'],
        },
        ...(langHint ? { language_codes: [langHint] } : {}),
      };

      for (const tModel of TRANSCRIBE_FALLBACK_ORDER) {
        const transcribeBody = {
          model: tModel,
          input: [audioInputPart],
          store: false,
          generation_config: {
            transcription_config: transcribeConfig,
          },
        };

        const tRes = await fetch(V1BETA_INTERACTIONS, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': cleanKey,
            'Api-Revision': INTERACTIONS_API_REVISION,
          },
          body: JSON.stringify(transcribeBody),
          signal: AbortSignal.timeout(120000),
        });

        if (tRes.ok) {
          const tJson = await tRes.json();
          const wordAnns = extractWordAnnotations(tJson);
          if (wordAnns.length >= 4) {
            transcribeWords = wordAnns;
            transcribeModelUsed = tModel;
            break;
          }
          transcribeError = `${tModel} returned ${wordAnns.length} words (likely instrumental or quiet vocals)`;
          break;
        } else {
          transcribeError = await tRes.text().catch(() => `HTTP ${tRes.status}`);
        }
      }

      if (transcribeWords.length >= 4 && cues.length > 0) {
        const aligned = alignCuesToTranscriptWords(cues, transcribeWords, effDurationSec, {
          trustGuideWindows,
          vocalEnvelope: vocalEnv,
        });
        if (aligned.confidence >= 0.42 && aligned.timingQuality !== 'collapsed') {
          const notePack = includeNotes
            ? await generateNotesFromAudio(audioInputPart)
            : { noteCues: [], musicalKey: '', bpm: null };
          return {
            cues: aligned.cues,
            noteCues: notePack.noteCues,
            musicalKey: notePack.musicalKey,
            bpm: notePack.bpm,
            isInstrumental: false,
            timingSource: 'ai-word',
            confidence: aligned.confidence,
            modelUsed: transcribeModelUsed || 'gemini-transcribe-1',
            transcriptWordCount: transcribeWords.length,
            matchedCount: aligned.matchedCount,
            totalCount: aligned.totalCount,
          };
        }
        if (aligned.timingQuality === 'collapsed') {
          transcribeError = `word timestamps burst-collapsed (${aligned.medianCps} cps) — switching to multimodal audio aligner`;
        } else {
          bestResult = {
            cues: aligned.cues,
            timingSource: 'ai-word',
            confidence: aligned.confidence,
            modelUsed: transcribeModelUsed || 'gemini-transcribe-1',
            transcriptWordCount: transcribeWords.length,
            matchedCount: aligned.matchedCount,
            totalCount: aligned.totalCount,
          };
        }
      }
    } catch (e) {
      transcribeError = e?.message || 'transcribe unavailable';
    }

    // Pass 2: Multimodal Gemini (`gemini-helium`) listens directly to the audio for BOTH exact lyrics AND musical notes!
    if (cues.length === 0) {
      let merged = [];
      let mergedNotes = [];
      let detectedLang = 'auto';
      let musicalKey = '';
      let bpm = null;
      let lastModelUsed = multimodalModels[0];
      let sawLyrics = false;

      if (effDurationSec > 85 && findFfmpegBinary()) {
        const chunkMs = 60000;
        const overlapMs = 5000;

        for (let s = 0; s < maxAudioMs; s += chunkMs) {
          const wStart = s === 0 ? 0 : Math.max(0, s - overlapMs);
          const wEnd = Math.min(maxAudioMs, s + chunkMs);
          if (wEnd - wStart < 3000) break;
          const seg = await transcribeAudioWindow(wStart, wEnd);
          if (seg.cues.length > 0) {
            merged = mergeRecoveredCues(merged, seg.cues, maxAudioMs);
            if (seg.hasLyrics) sawLyrics = true;
          }
          if (seg.noteCues.length > 0) {
            mergedNotes = mergeNoteCues(mergedNotes, seg.noteCues, maxAudioMs);
          }
          if (seg.language && seg.language !== 'instrumental' && detectedLang === 'auto') {
            detectedLang = seg.language;
          }
          if (!musicalKey && seg.musicalKey) musicalKey = seg.musicalKey;
          if (!bpm && seg.bpm) bpm = seg.bpm;
          if (seg.modelUsed) lastModelUsed = seg.modelUsed;
          if (wEnd >= maxAudioMs) break;
        }
      } else {
        const { parsed, modelUsed } = await callInteractionWithFallback({
          apiKey: cleanKey,
          endpoint: V1BETA_INTERACTIONS,
          models: multimodalModels,
          timeoutMs: 120000,
          expectJson: true,
          buildBody: (activeModel) => ({
            model: activeModel,
            system_instruction:
              'You are a precision AI karaoke lyricist and music transcriber. Listen to the entire song audio carefully from 0.0s to the end.\n' +
              '1) LYRICS (`lines`): Transcribe EVERY real sung/rapped line verbatim in its original language with exact `start`, `end`, and optional `mid` timestamps in seconds. Do NOT skip verses, bridges, or repeated choruses. Do NOT invent lyrics or emit `[Music]` tags — if the song has NO lyrics at all (purely instrumental), set `hasLyrics: false` and `lines: []`.\n' +
              '2) MUSICAL NOTES (`notes`): ALWAYS transcribe continuous synced musical melody notes (scientific pitch like ["E4","G4","A4","B4"]), active chord (e.g. "Em7"), lead instrument, and section every 2.5–5 seconds across the entire song.',
            input: [
              {
                type: 'text',
                text: `Song: "${title || 'Unknown'}". ${styleTags ? `Style: ${styleTags}. ` : ''}${effDurationSec ? `Total duration: ${effDurationSec.toFixed(1)} seconds. ` : ''}Return exact sung lines (if any), musicalKey, bpm, and synced musical notes across the entire song.`,
              },
              audioInputPart,
            ],
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: transcribeSegmentSchema,
            },
            generation_config: {
              max_output_tokens: 8192,
              ...(MODEL_THINKING_LEVELS[activeModel] ? { thinking_level: MODEL_THINKING_LEVELS[activeModel] } : {}),
            },
            store: false,
          }),
        });

        lastModelUsed = modelUsed;
        if (parsed?.language && parsed.language !== 'instrumental') detectedLang = parsed.language;
        if (parsed?.musicalKey) musicalKey = String(parsed.musicalKey).trim();
        if (Number.isFinite(Number(parsed?.bpm)) && Number(parsed.bpm) >= 40 && Number(parsed.bpm) <= 240) {
          bpm = Math.round(Number(parsed.bpm));
        }

        merged = (parsed?.lines || [])
          .filter((l) => l && typeof l.text === 'string' && l.text.trim() && !isNonLyricNoise(l.text))
          .map((l, idx) => {
            const s = Math.max(0, Math.min(maxAudioMs - 300, Math.round(Number(l.start) * 1000)));
            const e = Math.max(s + 350, Math.min(maxAudioMs, Math.round(Number(l.end) * 1000)));
            const m = typeof l.mid === 'number' && Number.isFinite(l.mid) ? Math.round(l.mid * 1000) : null;
            const hasMid = m !== null && m > s + 120 && m < e - 120;
            return {
              id: idx,
              text: l.text.trim(),
              section: String(l.section || '').trim(),
              sectionShort: '',
              sectionNote: '',
              intensity: /chorus/i.test(l.section || '') ? 'peak' : 'normal',
              startMs: s,
              endMs: e,
              vocalStartMs: s,
              vocalEndMs: e,
              beats: hasMid
                ? [
                    { timeMs: s, progress: 0 },
                    { timeMs: m, progress: 0.5 },
                    { timeMs: e, progress: 1 },
                  ]
                : null,
              ...(hasMid ? { beatsOrigin: 'syllable' } : {}),
              words: null,
            };
          })
          .sort((a, b) => a.startMs - b.startMs);
        sawLyrics = merged.length > 0 && parsed?.hasLyrics !== false;
        mergedNotes = normalizeNoteCues(parsed?.notes || [], maxAudioMs, 0);
      }

      // If AI detected NO lyrics at all -> pure instrumental! Ensure rich full-song notes and return Notes Only!
      if (merged.length === 0 || !sawLyrics) {
        if (transcribeWords.length >= 12) {
          const builtRaw = buildCuesFromTranscriptWords(transcribeWords);
          const builtScored = repairAndScoreWordTimings(builtRaw, effDurationSec);
          if (builtScored.cues.length >= 3 && builtScored.timingQuality !== 'collapsed') {
            if (mergedNotes.length === 0 && includeNotes) {
              const np = await generateNotesFromAudio(audioInputPart);
              mergedNotes = np.noteCues;
              musicalKey = musicalKey || np.musicalKey;
              bpm = bpm || np.bpm;
            }
            return {
              cues: builtScored.cues,
              noteCues: mergedNotes,
              musicalKey,
              bpm,
              isInstrumental: false,
              sourceLanguage: detectedLang,
              timingSource: 'ai-word',
              confidence: 0.88,
              modelUsed: transcribeModelUsed || lastModelUsed,
              transcriptWordCount: transcribeWords.length,
            };
          }
        }

        if (mergedNotes.length < 4 && includeNotes) {
          const np = await generateNotesFromAudio(audioInputPart);
          if (np.noteCues.length > mergedNotes.length) mergedNotes = np.noteCues;
          musicalKey = musicalKey || np.musicalKey;
          bpm = bpm || np.bpm;
        }
        return {
          cues: [],
          noteCues: mergedNotes,
          musicalKey,
          bpm,
          isInstrumental: true,
          sourceLanguage: 'instrumental',
          timingSource: 'ai-instrumental',
          confidence: 0.92,
          modelUsed: lastModelUsed,
        };
      }

      // Recover any uncovered vocal gaps via AI
      const rec = await recoverGapsIfAny(merged);
      let finalCues = rec.cues;
      if (detectedLang === 'auto' && rec.language) detectedLang = rec.language;

      // Lock Gemini Helium's verbatim lyric lines onto `gemini-transcribe-1`'s exact millisecond word timestamps!
      let finalTimingSource = 'ai-line';
      let finalConfidence = 0.88;
      let finalModel = lastModelUsed;
      if (transcribeWords.length >= 6) {
        const locked = alignCuesToTranscriptWords(finalCues, transcribeWords, effDurationSec, {
          trustGuideWindows: true,
          vocalEnvelope: vocalEnv,
        });
        if (locked.confidence >= 0.45 && locked.timingQuality !== 'collapsed') {
          finalCues = locked.cues;
          finalTimingSource = 'ai-word';
          finalConfidence = Math.max(0.88, locked.confidence);
          finalModel = `${lastModelUsed}+${transcribeModelUsed || 'gemini-transcribe-1'}`;
        }
      }

      if (mergedNotes.length === 0 && includeNotes) {
        const np = await generateNotesFromAudio(audioInputPart);
        mergedNotes = np.noteCues;
        musicalKey = musicalKey || np.musicalKey;
        bpm = bpm || np.bpm;
      }

      return {
        cues: finalCues,
        noteCues: mergedNotes,
        musicalKey,
        bpm,
        isInstrumental: false,
        sourceLanguage: detectedLang,
        timingSource: finalTimingSource,
        confidence: finalConfidence,
        modelUsed: finalModel,
        recoveredGapLines: rec.recoveredCount,
      };
    }

    // Align known structured lines against the audio (with optional mid-line tempo/pause anchors!)
    const numberedLines = cues
      .map((c, idx) => `${idx}|${c.section ? `[${c.section}] ` : ''}${c.text}`)
      .join('\n');

    const alignSchema = {
      type: 'object',
      properties: {
        language: { type: 'string', description: 'ISO 639-1 code of the sung lyrics.' },
        timings: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              i: { type: 'integer', description: 'Exact 0-based line index.' },
              s: { type: 'number', description: 'Exact vocal start time in seconds (e.g. 12.35).' },
              e: { type: 'number', description: 'Exact vocal end time in seconds (e.g. 15.80).' },
              m: {
                type: 'number',
                description:
                  'Optional exact second when the singer reaches roughly halfway through this line (include whenever a line speeds up, slows down, or pauses mid-line).',
              },
            },
            required: ['i', 's', 'e'],
          },
        },
      },
      required: ['timings'],
    };

    const { parsed, modelUsed } = await callInteractionWithFallback({
      apiKey: cleanKey,
      endpoint: V1BETA_INTERACTIONS,
      models: multimodalModels,
      timeoutMs: 120000,
      expectJson: true,
      buildBody: (activeModel) => {
        const body = {
          model: activeModel,
          system_instruction:
            'You are a precision karaoke forced-aligner. Listen closely to the exact vocal timing of this song from 0.0s to the end. For EVERY numbered lyric line (0 to N-1), output the exact second `s` when the singer starts the first syllable, `e` when the singer finishes the last syllable, and `m` (the exact second at the midpoint of the line when pacing shifts, speeds up, slows down, or pauses mid-line). Pay special attention to instrumental intros, pauses between verses/choruses, fast rap sections vs slow held notes, and repeated choruses. Timestamps must be strictly non-decreasing and realistic.',
          input: [
            {
              type: 'text',
              text: `Song: "${title || 'Track'}". ${styleTags ? `Style: ${styleTags}. ` : ''}${effDurationSec ? `Exact audio duration: ${effDurationSec.toFixed(2)}s. ` : ''}Align all ${cues.length} lines (return indices 0..${cues.length - 1}):\n${numberedLines}`,
            },
            audioInputPart,
          ],
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: alignSchema,
          },
          generation_config: {
            max_output_tokens: 8192,
            ...(MODEL_THINKING_LEVELS[activeModel] ? { thinking_level: MODEL_THINKING_LEVELS[activeModel] } : {}),
          },
          store: false,
        };
        return body;
      },
    });

    const timingByIdx = new Map();
    const rawRows = Array.isArray(parsed?.timings) ? parsed.timings : [];
    // Detect 1-based index drift (e.g. model returned 1..N instead of 0..N-1)
    const hasZero = rawRows.some((r) => r?.i === 0);
    const hasExactLen = rawRows.some((r) => r?.i === cues.length);
    const idxShift = !hasZero && hasExactLen ? -1 : 0;
    for (const row of rawRows) {
      const ri = typeof row?.i === 'number' ? row.i + idxShift : -1;
      if (ri >= 0 && ri < cues.length && Number.isFinite(row.s) && Number.isFinite(row.e)) {
        timingByIdx.set(ri, {
          s: Math.max(0, Math.round(row.s * 1000)),
          e: Math.max(0, Math.round(row.e * 1000)),
          m: typeof row.m === 'number' && Number.isFinite(row.m) ? Math.round(row.m * 1000) : null,
        });
      }
    }

    if (timingByIdx.size < Math.max(2, Math.floor(cues.length * 0.4))) {
      if (bestResult) return bestResult;
      throw new Error(
        `Could not align enough lines (${timingByIdx.size}/${cues.length}). ${transcribeError ? `(${transcribeError.slice(0, 100)})` : ''}`
      );
    }

    const maxMs = maxAudioMs;
    const out = cues.map((cue, idx) => {
      const hit = timingByIdx.get(idx);
      if (!hit) return { ...cue, words: null, beats: null, _missing: true };
      const s = Math.max(0, Math.min(maxMs - 400, hit.s));
      const e = Math.max(s + 400, Math.min(maxMs, hit.e));
      const hasMid = hit.m !== null && hit.m > s + 120 && hit.m < e - 120;
      return {
        ...cue,
        startMs: s,
        endMs: e,
        vocalStartMs: s,
        vocalEndMs: e,
        words: null,
        beats: hasMid
          ? [
              { timeMs: s, progress: 0 },
              { timeMs: hit.m, progress: 0.5 },
              { timeMs: e, progress: 1 },
            ]
          : null,
        ...(hasMid ? { beatsOrigin: 'syllable' } : {}),
      };
    });

    // Enforce monotonicity & fill any skipped lines smoothly
    for (let i = 0; i < out.length; i++) {
      if (out[i]._missing) {
        const prevEnd = i > 0 ? out[i - 1].endMs + 150 : 2000;
        let nextIdx = i + 1;
        while (nextIdx < out.length && out[nextIdx]._missing) nextIdx++;
        const nextStart = nextIdx < out.length ? out[nextIdx].startMs : maxMs - 1000;
        const count = nextIdx - i;
        const slot = Math.max(600, Math.floor((nextStart - prevEnd) / count));
        out[i].startMs = prevEnd;
        out[i].endMs = Math.min(maxMs, prevEnd + Math.max(500, slot - 100));
        out[i].vocalStartMs = out[i].startMs;
        out[i].vocalEndMs = out[i].endMs;
      }
      delete out[i]._missing;
      if (i > 0 && out[i].startMs < out[i - 1].startMs + 150) {
        out[i].startMs = out[i - 1].startMs + 250;
        out[i].endMs = Math.max(out[i].startMs + 450, out[i].endMs);
        out[i].vocalStartMs = out[i].startMs;
        out[i].vocalEndMs = out[i].endMs;
      }
      if (i > 0 && out[i - 1].endMs > out[i].startMs) {
        out[i - 1].endMs = Math.max(out[i - 1].startMs + 250, out[i].startMs - 30);
        out[i - 1].vocalEndMs = out[i - 1].endMs;
      }
    }

    const notePack = includeNotes
      ? await generateNotesFromAudio(audioInputPart)
      : { noteCues: [], musicalKey: '', bpm: null };
    return {
      cues: out,
      noteCues: notePack.noteCues,
      musicalKey: notePack.musicalKey,
      bpm: notePack.bpm,
      isInstrumental: false,
      sourceLanguage: parsed.language || 'auto',
      timingSource: 'ai-line',
      confidence: Number((timingByIdx.size / cues.length).toFixed(3)),
      modelUsed,
    };
  } finally {
    if (uploadedFile?.name) {
      await deleteGeminiFile(cleanKey, uploadedFile.name);
    }
  }
}

/**
 * Generates synced musical note phrases (`noteCues`), musical key, BPM, and instrumental detection
 * directly from the song's real audio (or YouTube video URL) using Gemini multimodal audio!
 */
export async function generateNotesWithAi({
  apiKey,
  model = 'gemini-helium',
  audioPath = '',
  mimeType = '',
  videoId = '',
  durationSec = 0,
  title = '',
  styleTags = '',
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    const err = new Error('Missing Gemini API key. Open Settings to save your key first.');
    err.code = 'NO_KEY';
    throw err;
  }

  const hasAudioFile = Boolean(audioPath && fs.existsSync(audioPath));
  if (!hasAudioFile && !videoId) {
    throw new Error('Attach or download audio first to generate musical notes with AI.');
  }

  const multimodalModels = getFallbackChain(model, true);
  const vocalEnv = hasAudioFile ? await extractAudioVocalEnvelope(audioPath).catch(() => null) : null;
  const effDurationSec =
    durationSec > 0 ? durationSec : vocalEnv?.durationMs ? vocalEnv.durationMs / 1000 : 0;
  const maxAudioMs = effDurationSec > 0 ? Math.round(effDurationSec * 1000) : 600000;

  const notesSchema = {
    type: 'object',
    properties: {
      hasLyrics: { type: 'boolean', description: 'True if human sung/rapped lyrics are present; false if purely instrumental.' },
      musicalKey: { type: 'string', description: 'Detected musical key (e.g. "C minor", "G major").' },
      bpm: { type: 'integer', description: 'Detected tempo in BPM.' },
      notes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            start: { type: 'number', description: 'Phrase start second relative to 0.0s of this clip.' },
            end: { type: 'number', description: 'Phrase end second relative to 0.0s of this clip.' },
            notes: {
              type: 'array',
              items: { type: 'string' },
              description: 'Melody/riff musical pitch notes in scientific notation (e.g. ["E4","G4","A4","B4"]).',
            },
            chord: { type: 'string', description: 'Active chord symbol (e.g. "Am7", "Fmaj7", "C", "G").' },
            instrument: { type: 'string', description: 'Lead instrument (e.g. "Piano", "Guitar", "Synth Lead", "Strings", "Bass").' },
            section: { type: 'string', description: 'Section name (e.g. "Intro", "Verse", "Chorus", "Solo", "Outro").' },
            intensity: { type: 'string', enum: ['soft', 'normal', 'peak'] },
            motif: { type: 'string', description: 'Short 2-5 word musical phrasing hint.' },
          },
          required: ['start', 'end', 'notes', 'chord', 'instrument'],
        },
      },
    },
    required: ['notes'],
  };

  if (hasAudioFile && effDurationSec > 95 && findFfmpegBinary()) {
    const chunkMs = 75000;
    const overlapMs = 4000;
    let allNotes = [];
    let musicalKey = '';
    let bpm = null;
    let anyLyrics = false;
    let lastModel = multimodalModels[0];

    for (let s = 0; s < maxAudioMs; s += chunkMs) {
      const wStart = s === 0 ? 0 : Math.max(0, s - overlapMs);
      const wEnd = Math.min(maxAudioMs, s + chunkMs);
      if (wEnd - wStart < 3000) break;
      const slicePath = await extractAudioSlice(audioPath, wStart, wEnd);
      if (!slicePath) continue;
      try {
        const sliceB64 = fs.readFileSync(slicePath).toString('base64');
        const winDurSec = Math.max(1, (wEnd - wStart) / 1000);
        const { parsed, modelUsed } = await callInteractionWithFallback({
          apiKey: cleanKey,
          endpoint: V1BETA_INTERACTIONS,
          models: multimodalModels,
          timeoutMs: 95000,
          expectJson: true,
          buildBody: (activeModel) => ({
            model: activeModel,
            system_instruction:
              'You are a master musician and audio pitch transcriber. Listen carefully to EVERY second of this audio clip and transcribe the real synced melody pitch notes (e.g. ["C4","D4","E4","G4"]), active chord progression, lead instrument, and section every 2.5–5 seconds relative to 0.0s of THIS clip. Track the actual music accurately.',
            input: [
              {
                type: 'text',
                text: `Song: "${title || 'Track'}". ${styleTags ? `Style: ${styleTags}. ` : ''}Clip is ${winDurSec.toFixed(1)}s (${(wStart / 1000).toFixed(1)}s–${(wEnd / 1000).toFixed(1)}s). Output musicalKey, bpm, hasLyrics, and synced musical notes.`,
              },
              { type: 'audio', data: sliceB64, mime_type: 'audio/mpeg' },
            ],
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: notesSchema,
            },
            generation_config: {
              max_output_tokens: 6144,
              ...(MODEL_THINKING_LEVELS[activeModel] ? { thinking_level: MODEL_THINKING_LEVELS[activeModel] } : {}),
            },
            store: false,
          }),
        });
        lastModel = modelUsed;
        if (parsed?.hasLyrics === true) anyLyrics = true;
        if (!musicalKey && parsed?.musicalKey) musicalKey = String(parsed.musicalKey).trim();
        if (!bpm && Number.isFinite(Number(parsed?.bpm)) && Number(parsed.bpm) >= 40 && Number(parsed.bpm) <= 240) {
          bpm = Math.round(Number(parsed.bpm));
        }
        allNotes = mergeNoteCues(allNotes, normalizeNoteCues(parsed?.notes || [], maxAudioMs, wStart), maxAudioMs);
      } finally {
        try {
          if (fs.existsSync(slicePath)) fs.unlinkSync(slicePath);
        } catch {}
      }
      if (wEnd >= maxAudioMs) break;
    }

    return {
      noteCues: allNotes,
      musicalKey,
      bpm,
      isInstrumental: !anyLyrics,
      modelUsed: lastModel,
    };
  }

  let uploadedFile = null;
  let mediaPart = null;
  try {
    if (hasAudioFile) {
      const audioMime = normalizeAudioMime(audioPath, mimeType);
      const stat = fs.statSync(audioPath);
      try {
        uploadedFile = await uploadFileToGemini(cleanKey, audioPath, audioMime);
        mediaPart = {
          type: 'audio',
          uri: uploadedFile.uri,
          mime_type: uploadedFile.mimeType || audioMime,
        };
      } catch {
        if (stat.size > 16 * 1024 * 1024) {
          throw new Error('Audio file exceeds 16 MB and Files API upload failed.');
        }
        mediaPart = {
          type: 'audio',
          data: fs.readFileSync(audioPath).toString('base64'),
          mime_type: audioMime,
        };
      }
    } else {
      mediaPart = {
        type: 'video',
        uri: `https://www.youtube.com/watch?v=${videoId}`,
        resolution: 'low',
      };
    }

    const { parsed, modelUsed } = await callInteractionWithFallback({
      apiKey: cleanKey,
      endpoint: V1BETA_INTERACTIONS,
      models: multimodalModels,
      timeoutMs: 110000,
      expectJson: true,
      buildBody: (activeModel) => ({
        model: activeModel,
        system_instruction:
          'You are a master musician and audio pitch transcriber. Listen carefully to the entire song from 0.0s to the end and transcribe continuous synced musical melody notes (scientific pitch like ["C4","E4","G4","A4"]), active chord symbols, lead instruments, and sections every 2.5–5 seconds. Also identify musicalKey, bpm, and whether human sung lyrics are present.',
        input: [
          {
            type: 'text',
            text: `Song: "${title || 'Track'}". ${styleTags ? `Style: ${styleTags}. ` : ''}${effDurationSec ? `Duration: ${effDurationSec.toFixed(1)}s. ` : ''}Return musicalKey, bpm, hasLyrics, and continuous synced musical notes across the entire song.`,
          },
          mediaPart,
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: notesSchema,
        },
        generation_config: {
          max_output_tokens: 8192,
          ...(MODEL_THINKING_LEVELS[activeModel] ? { thinking_level: MODEL_THINKING_LEVELS[activeModel] } : {}),
        },
        store: false,
      }),
    });

    return {
      noteCues: normalizeNoteCues(parsed?.notes || [], maxAudioMs, 0),
      musicalKey: String(parsed?.musicalKey || '').trim(),
      bpm:
        Number.isFinite(Number(parsed?.bpm)) && Number(parsed.bpm) >= 40 && Number(parsed.bpm) <= 240
          ? Math.round(Number(parsed.bpm))
          : null,
      isInstrumental: parsed?.hasLyrics === false,
      modelUsed,
    };
  } finally {
    if (uploadedFile?.name) {
      await deleteGeminiFile(cleanKey, uploadedFile.name);
    }
  }
}

/**
 * Tier 4 YouTube Audio Transcription (when a video has ZERO captions):
 * Passes the YouTube URL directly to Gemini Interactions API (`v1beta`) in smart clips.
 */
export async function transcribeYouTubeAudio({
  apiKey,
  model = 'gemini-helium',
  videoId,
  videoTitle = '',
  durationSec = 0,
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    const err = new Error('Missing Gemini API key.');
    err.code = 'NO_KEY';
    throw err;
  }

  const models = getFallbackChain(model, true);
  // Tight 60s clips with 5s overlap + 8192 output tokens so Gemini NEVER truncates or skips mid-song verses!
  const clipLen = 60;
  const overlapSec = 5;
  const totalSec = durationSec > 0 ? Math.min(durationSec, 1200) : 0;
  const clips = [];

  if (totalSec === 0 || totalSec <= 90) {
    clips.push({ startSec: 0, endSec: totalSec, unclipped: true });
  } else {
    for (let s = 0; s < totalSec; s += clipLen) {
      const clipStart = s === 0 ? 0 : Math.max(0, s - overlapSec);
      const clipEnd = Math.min(totalSec, s + clipLen);
      clips.push({ startSec: clipStart, endSec: clipEnd, unclipped: false, dedupeBeforeMs: s * 1000 });
      if (clipEnd >= totalSec) break;
    }
  }

  const schema = {
    type: 'object',
    properties: {
      hasLyrics: { type: 'boolean', description: 'True if human sung lyrics exist in this clip; false if purely instrumental.' },
      language: { type: 'string', description: 'ISO 639-1 code of the primary sung/spoken language, or "instrumental".' },
      musicalKey: { type: 'string', description: 'Detected musical key (e.g. "C minor", "G major").' },
      bpm: { type: 'integer', description: 'Detected tempo in BPM.' },
      lines: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            start: { type: 'number', description: 'Start time in seconds relative to start of this clip.' },
            end: { type: 'number', description: 'End time in seconds relative to start of this clip.' },
            original: { type: 'string', description: 'Exact sung/spoken line in its original language.' },
            english: { type: 'string', description: 'Natural, singable English meaning translation.' },
            phonetic: {
              type: 'string',
              description:
                'English phonetic sing-along respelling so an English reader pronounces it just like the original vocals (no IPA symbols, intuitive syllables like "nah-oh ten-yoh").',
            },
          },
          required: ['start', 'end', 'original', 'english', 'phonetic'],
        },
      },
      notes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            start: { type: 'number' },
            end: { type: 'number' },
            notes: { type: 'array', items: { type: 'string' } },
            chord: { type: 'string' },
            instrument: { type: 'string' },
            section: { type: 'string' },
            intensity: { type: 'string', enum: ['soft', 'normal', 'peak'] },
            motif: { type: 'string' },
          },
          required: ['start', 'end', 'notes', 'chord', 'instrument'],
        },
      },
    },
    required: ['lines', 'notes'],
  };

  const allCues = [];
  let allNoteCues = [];
  const englishMap = {};
  const phoneticMap = {};
  let detectedLang = 'auto';
  let musicalKey = '';
  let bpm = null;
  let lastModel = models[0];
  const maxAudioMs = totalSec > 0 ? totalSec * 1000 : 600000;

  for (const clip of clips) {
    const videoPart = {
      type: 'video',
      uri: `https://www.youtube.com/watch?v=${videoId}`,
      resolution: 'low',
    };
    if (!clip.unclipped && clip.endSec > clip.startSec) {
      videoPart.processing = {
        type: 'static',
        start_offset: `${clip.startSec}s`,
        end_offset: `${clip.endSec}s`,
        fps: 0.2,
      };
    }

    const { parsed, modelUsed } = await callInteractionWithFallback({
      apiKey: cleanKey,
      endpoint: V1BETA_INTERACTIONS,
      models,
      timeoutMs: 120000,
      expectJson: true,
      buildBody: (activeModel) => {
        const body = {
          model: activeModel,
          system_instruction:
            'Listen carefully to EVERY second of audio in this YouTube clip from 0.0s to the end.\n' +
            '1) LYRICS (`lines`): Transcribe EVERY real sung/rapped line verbatim with accurate timestamps (relative to 0.0s of this clip), `original`, `english`, and plain-English `phonetic` (no IPA). If there are NO sung lyrics (pure instrumental), set `hasLyrics: false` and `lines: []`.\n' +
            '2) MUSICAL NOTES (`notes`): ALWAYS output continuous synced musical melody notes (e.g. ["E4","G4","A4","B4"]), active chord (e.g. "Em7"), lead instrument, and section every 2.5–5 seconds across the clip.',
          input: [
            {
              type: 'text',
              text: `${videoTitle ? `Video title: "${videoTitle}". ` : ''}Transcribe EVERY sung line (if any) AND continuous synced musical notes, musicalKey, and bpm in this clip.`,
            },
            videoPart,
          ],
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema,
          },
          generation_config: {
            max_output_tokens: 8192,
            ...(MODEL_THINKING_LEVELS[activeModel] ? { thinking_level: MODEL_THINKING_LEVELS[activeModel] } : {}),
          },
          store: false,
        };
        return body;
      },
    });

    lastModel = modelUsed;
    if (parsed.language && parsed.language !== 'instrumental' && detectedLang === 'auto') {
      detectedLang = parsed.language;
    }
    if (!musicalKey && parsed.musicalKey) musicalKey = String(parsed.musicalKey).trim();
    if (!bpm && Number.isFinite(Number(parsed.bpm)) && Number(parsed.bpm) >= 40 && Number(parsed.bpm) <= 240) {
      bpm = Math.round(Number(parsed.bpm));
    }

    const offsetMs = clip.unclipped ? 0 : clip.startSec * 1000;
    if (Array.isArray(parsed.notes) && parsed.notes.length > 0) {
      allNoteCues = mergeNoteCues(
        allNoteCues,
        normalizeNoteCues(parsed.notes, maxAudioMs, offsetMs),
        maxAudioMs
      );
    }
    const dedupeBeforeMs = clip.dedupeBeforeMs || 0;
    for (const row of parsed.lines || []) {
      const orig = String(row?.original || '').trim();
      if (!orig) continue;
      const startMs = offsetMs + Math.max(0, Math.round(Number(row.start) * 1000));
      const endMs = Math.max(startMs + 350, offsetMs + Math.round(Number(row.end) * 1000));
      // Only skip genuine duplicates captured inside the 5s clip overlap window
      const prev = allCues[allCues.length - 1];
      if (
        dedupeBeforeMs > 0 &&
        startMs < dedupeBeforeMs + 1400 &&
        prev &&
        (prev.text.toLowerCase() === orig.toLowerCase() ||
          normalizedWordOverlap(prev.text, orig) >= 0.65 ||
          (startMs < prev.endMs - 300 && Math.abs(startMs - prev.startMs) < 900))
      ) {
        continue;
      }

      // Split oversized merged multi-phrase cues (>11s and >=14 words, e.g. 54s merged chorus blocks!)
      const origWords = orig.split(/\s+/).filter(Boolean);
      const durMs = endMs - startMs;
      if (durMs > 11000 && origWords.length >= 14) {
        const clauses = orig
          .split(/(?<=[.!?,،;؛])\s+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const chunks = [];
        let cur = '';
        for (const cl of clauses.length >= 2 ? clauses : origWords) {
          const candidate = cur ? `${cur} ${cl}` : cl;
          if (cur && candidate.split(/\s+/).length > 10) {
            chunks.push(cur);
            cur = cl;
          } else {
            cur = candidate;
          }
        }
        if (cur) chunks.push(cur);

        const totalLen = chunks.reduce((s, c) => s + Math.max(4, c.length), 0) || 1;
        let cursor = startMs;
        for (let ci = 0; ci < chunks.length; ci++) {
          const ch = chunks[ci];
          const share = Math.max(400, Math.round((Math.max(4, ch.length) / totalLen) * durMs));
          const cStart = cursor;
          const cEnd = ci === chunks.length - 1 ? endMs : Math.min(endMs, cStart + share);
          cursor = cEnd;
          const id = allCues.length;
          allCues.push({
            id,
            text: ch,
            section: '',
            sectionShort: '',
            sectionNote: '',
            intensity: 'normal',
            startMs: cStart,
            endMs: Math.max(cStart + 350, cEnd),
            vocalStartMs: cStart,
            vocalEndMs: Math.max(cStart + 350, cEnd),
            beats: null,
            words: null,
          });
        }
        continue;
      }

      const id = allCues.length;
      allCues.push({
        id,
        text: orig,
        section: '',
        sectionShort: '',
        sectionNote: '',
        intensity: 'normal',
        startMs,
        endMs,
        vocalStartMs: startMs,
        vocalEndMs: endMs,
        beats: null,
        words: null,
      });
      if (row.english && String(row.english).trim()) {
        englishMap[id] = String(row.english).trim();
      }
      if (row.phonetic && String(row.phonetic).trim()) {
        phoneticMap[id] = String(row.phonetic).trim();
      }
    }
  }

  // Clamp any overlapping lines cleanly
  for (let i = 0; i < allCues.length - 1; i++) {
    if (allCues[i].endMs > allCues[i + 1].startMs && allCues[i + 1].startMs > allCues[i].startMs + 220) {
      allCues[i].endMs = allCues[i + 1].startMs;
      allCues[i].vocalEndMs = allCues[i].endMs;
    }
  }

  return {
    cues: allCues,
    noteCues: allNoteCues,
    musicalKey,
    bpm,
    isInstrumental: allCues.length === 0,
    englishMap,
    phoneticMap,
    sourceLanguage: allCues.length === 0 ? 'instrumental' : detectedLang,
    modelUsed: lastModel,
  };
}

/**
 * Deduplicates repeated lines (e.g. choruses) so translations & phonetics stay
 * 100% consistent and execute much faster!
 */
function deduplicateCues(cues) {
  const byText = new Map();
  const unique = [];
  for (const c of cues) {
    const key = String(c?.text || '').trim();
    if (!key) continue;
    if (byText.has(key)) {
      byText.get(key).ids.push(c.id);
    } else {
      const entry = { text: key, ids: [c.id] };
      byText.set(key, entry);
      unique.push(entry);
    }
  }
  return unique;
}

/**
 * Generates lyric tracks:
 * - `mode: 'english'` -> Natural, singable English meaning translation
 * - `mode: 'phonetic'` -> Plain-English "sounds-like-the-song" phonetic sing-along respelling for ANY language!
 * - `mode: 'translate'` -> Translation into any target language (`targetLangCode`, e.g. 'ar', 'fr', 'es')
 */
export async function transformLyrics({
  apiKey,
  model = 'gemini-3.5-flash-lite',
  cues = [],
  mode = 'english',
  targetLangCode = 'en',
  sourceLang = 'auto',
  title = '',
  styleTags = '',
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    const err = new Error('Missing Gemini API key. Open Settings to paste your key.');
    err.code = 'NO_KEY';
    throw err;
  }

  const unique = deduplicateCues(cues);
  if (unique.length === 0) return { map: {}, modelUsed: model };

  const models = getFallbackChain(model, false);
  const langInfo = getLanguageInfo(mode === 'english' ? 'en' : targetLangCode);

  let systemInstruction;
  if (mode === 'phonetic') {
    systemInstruction = [
      'You are an expert karaoke phonetic coach who makes ANY language effortlessly singable for an English reader.',
      'For every numbered lyric line, write HOW IT ACTUALLY SOUNDS when sung, spelled strictly with plain everyday English letters (A-Z), hyphens connecting syllables inside a word, and spaces between words — DO NOT translate the meaning!',
      'Rules:',
      '- NEVER use IPA symbols (no ə, ʃ, ŋ, ɾ, θ, etc.) and NEVER leave non-Latin script characters (no Arabic, Japanese, Korean, Cyrillic, Chinese, Hindi, Greek, etc.).',
      '- Use intuitive American/international English spelling rules so reading it out loud naturally reproduces the real sung pronunciation:',
      '  * Portuguese "Não tenho inimigos" -> "Nowng ten-yoh ee-nee-mee-gohs"',
      '  * Japanese "夜に駆ける君の名は" -> "Yoh-roo nee kah-keh-roo kee-mee noh nah wah"',
      '  * Arabic "حبيبي تعالا هنا" -> "Ha-bee-bee ta-aa-la heh-na"',
      '  * Korean "사랑해 정말" -> "Sah-rahng-heh jung-mahl"',
      '  * Spanish "Corazón sin miedo" -> "Koh-rah-sohn seen myeh-doh"',
      '  * French "Je t\'aime encore" -> "Zhuh tem ahn-kor"',
      '  * Double-check EVERY single syllable strictly against true native pronunciation — never append English suffixes like "-ing" or mash words together.',
      '  * If a line is ALREADY English, write clean sing-along syllable-friendly phonetic English highlighting sung vowel flow (e.g. "I woke up in the glow" -> "Eye wohk up in thuh gloh").',
      '- Keep the EXACT same word count / rhythm feel (join syllables of each spoken word with hyphens like "koh-rah-sohn" and separate spoken words with single spaces) so word-by-word karaoke highlighting locks tightly to the vocals!',
      '- Preserve trailing emojis or line breaks (`\\n`) if present.',
    ].join('\n');
  } else if (mode === 'english') {
    systemInstruction = [
      'You are a gifted lyric translator for a karaoke media player.',
      'Translate every numbered lyric line into natural, emotional, concise English that matches the song’s tone and phrasing length so it fits smoothly on karaoke timing beats.',
      'If a line is already completely in English, return it cleanly in natural English (preserving its exact meaning, poetry, and emojis).',
      'Never add explanations, footnotes, or extra numbering inside the text. Preserve line breaks (`\\n`) when present.',
    ].join('\n');
  } else {
    const rtlHint = langInfo.rtl
      ? ` Write strictly in natural fluent ${langInfo.name} script (${langInfo.nativeName}). Never echo untranslated English or source-language lines.`
      : ` Write strictly in natural fluent ${langInfo.name} (${langInfo.nativeName}).`;
    systemInstruction =
      `You are a gifted karaoke lyric translator. Translate every numbered lyric line into natural, poetic, concise ${langInfo.name} preserving emotion and spoken pacing.` +
      rtlHint +
      ' Never add notes or explanations. Preserve line breaks (`\\n`) if present.';
  }

  const schema = {
    type: 'object',
    properties: {
      detectedLanguage: {
        type: 'string',
        description: 'Detected ISO 639-1 language code of the input lyrics (e.g. en, pt, ja, ar, ko, es, fr).',
      },
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            i: { type: 'integer', description: 'Exact 0-based index from the input list.' },
            t: { type: 'string', description: 'Transformed output line.' },
          },
          required: ['i', 't'],
        },
      },
    },
    required: ['items'],
  };

  const batchSize = 20;
  const batches = [];
  for (let start = 0; start < unique.length; start += batchSize) {
    batches.push(unique.slice(start, start + batchSize));
  }

  const resultMap = {};
  let detectedLanguage = sourceLang || 'auto';
  let lastModel = models[0];
  let lastBatchError = null;
  const targetLangBase = (mode === 'english' ? 'en' : String(targetLangCode || 'en')).toLowerCase().split(/[-_]/)[0];
  const expectedScriptRe = mode === 'translate' ? NON_LATIN_TARGET_RE[targetLangBase] || null : null;

  const applyParsedItems = (items, targetList) => {
    const got = new Set();
    if (!Array.isArray(items) || items.length === 0) return got;

    // Auto-detect 1-based index drift (e.g., 1..N instead of 0..N-1)
    const numericIndices = items.map((r) => r?.i).filter((n) => typeof n === 'number' && Number.isInteger(n));
    const hasZero = numericIndices.includes(0);
    const hasExactLen = numericIndices.includes(targetList.length);
    const shift = !hasZero && hasExactLen ? -1 : 0;

    let mappedByIndex = 0;
    for (const row of items) {
      const idx = typeof row?.i === 'number' ? row.i + shift : -1;
      const val = typeof row?.t === 'string' ? row.t.replace(/\s*\\n\s*/g, '\n').trim() : '';
      if (idx >= 0 && idx < targetList.length && val) {
        for (const cueId of targetList[idx].ids) {
          resultMap[cueId] = val;
        }
        got.add(idx);
        mappedByIndex++;
      }
    }

    // Positional fallback if model omitted valid `i` fields but returned exact line count
    if (mappedByIndex === 0 && items.length === targetList.length) {
      for (let idx = 0; idx < items.length; idx++) {
        const val = typeof items[idx]?.t === 'string' ? items[idx].t.replace(/\s*\\n\s*/g, '\n').trim() : '';
        if (val) {
          for (const cueId of targetList[idx].ids) {
            resultMap[cueId] = val;
          }
          got.add(idx);
        }
      }
    }

    return got;
  };

  const requestBatch = async (batchItems, modelList, extraInstruction = '') => {
    const promptLines = batchItems
      .map((item, idx) => `${idx}|${item.text.replace(/\n/g, ' \\n ')}`)
      .join('\n');

    const header = [
      title ? `Song: "${title}"` : '',
      styleTags ? `Mood/Style: ${styleTags}` : '',
      sourceLang && sourceLang !== 'auto' ? `Source language hint: ${sourceLang}` : '',
    ]
      .filter(Boolean)
      .join(' | ');

    const { parsed, modelUsed } = await callInteractionWithFallback({
      apiKey: cleanKey,
      endpoint: V1_INTERACTIONS,
      models: modelList,
      timeoutMs: 65000,
      expectJson: true,
      buildBody: (activeModel) => {
        const body = {
          model: activeModel,
          system_instruction: extraInstruction
            ? `${systemInstruction}\n${extraInstruction}`
            : systemInstruction,
          input: `${header ? header + '\n\n' : ''}Transform all ${batchItems.length} lines (return indices 0..${batchItems.length - 1}):\n${promptLines}`,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema,
          },
          generation_config: {
            max_output_tokens: 4096,
            ...(MODEL_THINKING_LEVELS[activeModel] ? { thinking_level: MODEL_THINKING_LEVELS[activeModel] } : {}),
          },
          store: false,
        };
        return body;
      },
    });

    lastModel = modelUsed;
    if (parsed?.detectedLanguage && (!detectedLanguage || detectedLanguage === 'auto')) {
      detectedLanguage = parsed.detectedLanguage;
    }
    return parsed?.items || [];
  };

  const runBatch = async (batchItems) => {
    let got = new Set();
    try {
      const items = await requestBatch(batchItems, models);
      got = applyParsedItems(items, batchItems);
    } catch (err) {
      if (err?.code === 'AUTH_ERROR' || err?.code === 'NO_KEY') throw err;
      lastBatchError = err;
    }

    // Script validation: if translating into a non-Latin script (e.g. Arabic) and model lazily echoed Latin text,
    // retry once with stronger model (`gemini-4-hydrogen` first) and explicit script reminder!
    if (expectedScriptRe && got.size >= 3) {
      let scriptHits = 0;
      for (const idx of got) {
        const sampleId = batchItems[idx]?.ids?.[0];
        if (sampleId !== undefined && expectedScriptRe.test(resultMap[sampleId] || '')) {
          scriptHits++;
        }
      }
      if (scriptHits < Math.ceil(got.size * 0.35)) {
        try {
          const strongerModels = ['gemini-4-hydrogen', ...models.filter((m) => m !== 'gemini-4-hydrogen')];
          const retryItems = await requestBatch(
            batchItems,
            strongerModels,
            `CRITICAL: Every single output line MUST be translated into native ${langInfo.name} (${langInfo.nativeName}) script. Do NOT echo English or untranslated text!`
          );
          const retryGot = applyParsedItems(retryItems, batchItems);
          if (retryGot.size > 0) got = retryGot;
        } catch {
          // keep best effort
        }
      }
    }

    // Targeted repair pass for ANY missing lines (even if all lines in batch were missed!)
    const missing = batchItems.filter((_, idx) => !got.has(idx));
    if (missing.length > 0) {
      const repairChunks =
        missing.length > 10
          ? [missing.slice(0, Math.ceil(missing.length / 2)), missing.slice(Math.ceil(missing.length / 2))]
          : [missing];
      const repairModels = models.length > 1 ? [...models.slice(1), models[0]] : models;
      for (const chunk of repairChunks) {
        try {
          const repItems = await requestBatch(
            chunk,
            repairModels,
            `Return output for ALL ${chunk.length} lines (indices 0..${chunk.length - 1}). Do not skip any line.`
          );
          applyParsedItems(repItems, chunk);
        } catch (err) {
          if (err?.code === 'AUTH_ERROR' || err?.code === 'NO_KEY') throw err;
          lastBatchError = err;
        }
      }
    }
  };

  // Run up to 2 batches concurrently (avoids free-tier 429 burst spikes while staying fast)
  const concurrency = 2;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, batches.length) }, async () => {
    while (cursor < batches.length) {
      const myIdx = cursor++;
      await runBatch(batches[myIdx]);
    }
  });
  await Promise.all(workers);

  if (Object.keys(resultMap).length === 0 && lastBatchError) {
    throw lastBatchError;
  }

  return {
    map: resultMap,
    detectedLanguage,
    modelUsed: lastModel,
    filledCount: Object.keys(resultMap).length,
    totalCount: cues.length,
  };
}

/**
 * Generates a bespoke dark-mode karaoke visual mood theme using Gemini.
 */
export async function designMoodTheme({
  apiKey,
  model = 'gemini-3.5-flash-lite',
  title = '',
  artist = '',
  styleTags = '',
  lyrics = '',
  bpm = null,
  baseMood,
}) {
  const schema = {
    type: 'object',
    properties: {
      archetype: {
        type: 'string',
        enum: ['dreamy', 'calm', 'energetic', 'cyber', 'intense', 'melancholic', 'warm', 'ethereal'],
      },
      label: { type: 'string', description: 'Short evocative 2-3 word mood name (e.g. "Velvet Static", "Neon Rush").' },
      tagline: { type: 'string', description: 'Poetic 4-7 word atmosphere phrase (e.g. "2 AM pink CRT glow & tape haze").' },
      energy: { type: 'number', description: 'Energy level from 0.1 (very calm) to 1.0 (explosive).' },
      particleMode: { type: 'string', enum: ['bokeh', 'rain', 'sparks', 'embers', 'stars', 'grid'] },
      visualizer: { type: 'string', enum: ['ribbon', 'wave', 'bars', 'vu'] },
      tapeGrain: { type: 'boolean' },
      scanlines: { type: 'boolean' },
      vinylSheen: { type: 'boolean' },
      palette: {
        type: 'object',
        properties: {
          bgDeep: { type: 'string', description: 'Very dark rich base hex (#050508..#1a0d1c) for high contrast.' },
          bgMid: { type: 'string', description: 'Deep moody secondary background hex.' },
          bgOrb1: { type: 'string', description: 'Primary ambient light orb hex.' },
          bgOrb2: { type: 'string', description: 'Secondary harmonizing ambient orb hex.' },
          bgOrb3: { type: 'string', description: 'Subtle third accent orb hex.' },
          accent: { type: 'string', description: 'Vibrant UI accent hex (readable on dark bg).' },
          lit: { type: 'string', description: 'Bright luminous karaoke lit-word hex (high contrast on dark bg!).' },
        },
        required: ['bgDeep', 'bgMid', 'bgOrb1', 'bgOrb2', 'bgOrb3', 'accent', 'lit'],
      },
    },
    required: ['archetype', 'label', 'tagline', 'energy', 'particleMode', 'visualizer', 'palette'],
  };

  const models = getFallbackChain(model, false);
  const { parsed, modelUsed } = await callInteractionWithFallback({
    apiKey,
    endpoint: V1_INTERACTIONS,
    models,
    timeoutMs: 30000,
    expectJson: true,
    buildBody: (activeModel) => {
      const body = {
        model: activeModel,
        system_instruction:
          'You are an art director designing a bespoke dark-mode PC karaoke stage theme tailored specifically to one song. Ensure `bgDeep` and `bgMid` are very dark (luminance < 14%) and `lit` is bright and luminous (luminance > 68%) so sung lyrics always have effortless high contrast.',
        input: [
          `Title: "${title}"`,
          artist ? `Artist: ${artist}` : '',
          styleTags ? `Style/Instrumentation: ${styleTags}` : '',
          bpm ? `BPM: ${bpm}` : '',
          lyrics ? `Lyrics excerpt:\n${String(lyrics).slice(0, 500)}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema,
        },
        store: false,
      };
      const tl = MODEL_THINKING_LEVELS[activeModel];
      if (tl) body.generation_config = { thinking_level: tl };
      return body;
    },
  });

  return { mood: mergeAiMood(baseMood, parsed), modelUsed };
}

/**
 * Generates concise AI Song Meaning, Emotional Arc, Vocal Tips & Foreign Vocabulary cards.
 */
export async function analyzeSongInsights({
  apiKey,
  model = 'gemini-3.5-flash-lite',
  title = '',
  artist = '',
  styleTags = '',
  lyrics = '',
  sourceLanguage = 'auto',
}) {
  const schema = {
    type: 'object',
    properties: {
      detectedLanguage: { type: 'string' },
      summary: {
        type: 'string',
        description: 'Evocative 2-3 sentence summary of what the song is about and its story.',
      },
      emotionalArc: {
        type: 'string',
        description: '1-2 sentences describing how the mood shifts from verse to chorus to outro.',
      },
      themes: {
        type: 'array',
        items: { type: 'string' },
        description: '3 to 5 crisp thematic tags (e.g. "Nostalgia", "Resilience").',
      },
      vocalTips: {
        type: 'array',
        items: { type: 'string' },
        description: '3 practical singing/karaoke delivery tips tailored to this song.',
      },
      vocabulary: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            term: { type: 'string', description: 'Original word, phrase, metaphor, or idiom.' },
            phonetic: {
              type: 'string',
              description: 'Plain-English sing-along pronunciation (zero IPA symbols!).',
            },
            meaning: { type: 'string', description: 'Clear English meaning.' },
            note: { type: 'string', description: 'Short cultural or poetic nuance (optional).' },
          },
          required: ['term', 'phonetic', 'meaning'],
        },
        description: 'Up to 8 memorable idioms, metaphors, or foreign words from the lyrics.',
      },
    },
    required: ['summary', 'emotionalArc', 'themes', 'vocalTips', 'vocabulary'],
  };

  const models = getFallbackChain(model, false);
  const { parsed, modelUsed } = await callInteractionWithFallback({
    apiKey,
    endpoint: V1_INTERACTIONS,
    models,
    timeoutMs: 45000,
    expectJson: true,
    buildBody: (activeModel) => {
      const body = {
        model: activeModel,
        system_instruction:
          'You are a sharp musicologist and vocal coach writing insightful, spoiler-rich, human-sounding liner notes for a karaoke player. Never use IPA symbols in phonetic spellings—write intuitive English syllables a singer can pronounce instantly.',
        input: [
          `Title: "${title}"`,
          artist ? `Artist: ${artist}` : '',
          styleTags ? `Style: ${styleTags}` : '',
          sourceLanguage && sourceLanguage !== 'auto' ? `Language hint: ${sourceLanguage}` : '',
          `\nLyrics:\n${String(lyrics || '').slice(0, 4200)}`,
        ]
          .filter(Boolean)
          .join('\n'),
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema,
        },
        store: false,
      };
      const tl = MODEL_THINKING_LEVELS[activeModel];
      if (tl) body.generation_config = { thinking_level: tl };
      return body;
    },
  });

  return {
    insights: {
      detectedLanguage: parsed.detectedLanguage || sourceLanguage || 'auto',
      summary: String(parsed.summary || '').trim(),
      emotionalArc: String(parsed.emotionalArc || '').trim(),
      themes: Array.isArray(parsed.themes) ? parsed.themes.slice(0, 6) : [],
      vocalTips: Array.isArray(parsed.vocalTips) ? parsed.vocalTips.slice(0, 5) : [],
      vocabulary: Array.isArray(parsed.vocabulary) ? parsed.vocabulary.slice(0, 10) : [],
      generatedAt: Date.now(),
      modelUsed,
    },
    modelUsed,
  };
}
