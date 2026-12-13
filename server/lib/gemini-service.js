import fs from 'node:fs';
import path from 'node:path';
import { getLanguageInfo } from './config.js';
import {
  alignCuesToTranscriptWords,
  buildCuesFromTranscriptWords,
  parseDurationOffsetMs,
  repairAndScoreWordTimings,
} from './word-aligner.js';
import { refineCuesWithAudioCadence } from './vocal-cadence.js';
import { mergeAiMood } from './mood-engine.js';

const V1_INTERACTIONS = 'https://generativelanguage.googleapis.com/v1/interactions';
const V1BETA_INTERACTIONS = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const FILES_UPLOAD_URL = 'https://generativelanguage.googleapis.com/upload/v1beta/files';
const FILES_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/';

const MODEL_THINKING_LEVELS = {
  'gemini-3.5-flash-lite': 'minimal',
  'gemini-3.1-flash-lite': 'minimal',
  'gemini-4-hydrogen': 'low',
  'gemma-4-31b-it': null,
};

const TEXT_FALLBACK_ORDER = [
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
  'gemma-4-31b-it',
];

const MULTIMODAL_FALLBACK_ORDER = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
];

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
      for (const ann of content?.annotations || []) {
        if (ann?.type === 'word_info' && typeof ann.text === 'string') {
          const startMs = parseDurationOffsetMs(ann.start_offset);
          const endMs = parseDurationOffsetMs(ann.end_offset);
          if (startMs !== null) {
            words.push({
              text: ann.text.trim(),
              startMs,
              endMs: endMs !== null ? Math.max(startMs + 40, endMs) : startMs + 220,
              speaker: ann.speaker || null,
            });
          }
        }
      }
    }
  }
  return words.filter((w) => w.text.length > 0);
}

function stripJsonFences(text) {
  const s = String(text || '').trim();
  const fenced = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : s;
}

async function callInteractionWithFallback({
  apiKey,
  endpoint = V1_INTERACTIONS,
  models,
  buildBody,
  timeoutMs = 90000,
  fetchImpl = fetch,
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    const err = new Error('Missing Gemini API key. Open Settings to paste your key.');
    err.code = 'NO_KEY';
    throw err;
  }

  let lastErr = null;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const body = buildBody(model);
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': cleanKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const rawText = await res.text();
      if (!res.ok) {
        const classified = classifyApiError(res.status, rawText);
        const err = new Error(classified.message);
        err.code = classified.code;
        err.retryable = classified.retryable;
        lastErr = err;
        if (!classified.retryable || i === models.length - 1) throw err;
        continue;
      }

      const data = JSON.parse(rawText);
      return { data, modelUsed: model, text: extractOutputText(data) };
    } catch (err) {
      lastErr = err;
      if (err?.retryable === false || i === models.length - 1) throw err;
    }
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
 * Aligns structured lyric cues against a real audio file (MP3/M4A/WAV/OGG/WEBM):
 * 1. First tries `gemini-3.5-transcribe` (dedicated STT with true word-level timestamps!)
 *    + global Needleman-Wunsch fuzzy alignment so every sung word locks to exact ms.
 * 2. Falls back to multimodal `gemini-4-hydrogen` / `gemini-3.5-flash-lite` structured
 *    JSON line-level audio alignment if transcribe fails or match confidence < 0.38.
 */
export async function syncLyricsWithAudio({
  apiKey,
  model = 'gemini-4-hydrogen',
  audioPath,
  mimeType,
  cues = [],
  durationSec = 0,
  title = '',
  styleTags = '',
  trustGuideWindows = false,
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

    // Pass 1: Dedicated `gemini-3.5-transcribe` word-level timestamp alignment
    try {
      const transcribeBody = {
        model: 'gemini-3.5-transcribe',
        input: [audioInputPart],
        store: false,
        generation_config: {
          transcription_config: {
            mode: {
              type: 'verbatim',
              timestamp_granularities: ['word'],
            },
          },
        },
      };

      const tRes = await fetch(V1BETA_INTERACTIONS, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': cleanKey,
        },
        body: JSON.stringify(transcribeBody),
        signal: AbortSignal.timeout(120000),
      });

      if (tRes.ok) {
        const tJson = await tRes.json();
        const wordAnns = extractWordAnnotations(tJson);
        if (wordAnns.length >= 4) {
          if (cues.length === 0) {
            const builtRaw = buildCuesFromTranscriptWords(wordAnns);
            const builtScored = repairAndScoreWordTimings(builtRaw, durationSec);
            if (builtScored.timingQuality !== 'collapsed') {
              return {
                cues: builtScored.cues,
                timingSource: 'ai-word',
                confidence: 0.9,
                modelUsed: 'gemini-3.5-transcribe',
                transcriptWordCount: wordAnns.length,
                matchedCount: wordAnns.length,
                totalCount: wordAnns.length,
              };
            }
            transcribeError = `word timestamps burst-collapsed (${builtScored.medianCps} cps) — switching to multimodal audio aligner`;
          } else {
            const aligned = alignCuesToTranscriptWords(cues, wordAnns, durationSec, {
              trustGuideWindows,
            });
            if (aligned.confidence >= 0.42 && aligned.timingQuality !== 'collapsed') {
              return {
                cues: aligned.cues,
                timingSource: 'ai-word',
                confidence: aligned.confidence,
                modelUsed: 'gemini-3.5-transcribe',
                transcriptWordCount: wordAnns.length,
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
                modelUsed: 'gemini-3.5-transcribe',
                transcriptWordCount: wordAnns.length,
                matchedCount: aligned.matchedCount,
                totalCount: aligned.totalCount,
              };
            }
          }
        }
      } else {
        transcribeError = await tRes.text().catch(() => `HTTP ${tRes.status}`);
      }
    } catch (e) {
      transcribeError = e?.message || 'transcribe unavailable';
    }

    // Pass 2: Multimodal Gemini audio alignment (precise line start/end seconds!)
    const multimodalModels = getFallbackChain(model, true);

    if (cues.length === 0) {
      // Pure audio transcription fallback
      const schema = {
        type: 'object',
        properties: {
          language: { type: 'string', description: 'ISO 639-1 language code of the main vocals (e.g. en, ja, ar, pt, es).' },
          lines: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                start: { type: 'number', description: 'Start time in seconds (e.g. 12.4).' },
                end: { type: 'number', description: 'End time in seconds (e.g. 16.1).' },
                text: { type: 'string', description: 'Exact sung lyric line in original language.' },
                section: { type: 'string', description: 'Optional section label like Verse, Chorus, Bridge.' },
              },
              required: ['start', 'end', 'text'],
            },
          },
        },
        required: ['lines'],
      };

      const { text, modelUsed } = await callInteractionWithFallback({
        apiKey: cleanKey,
        endpoint: V1BETA_INTERACTIONS,
        models: multimodalModels,
        timeoutMs: 120000,
        buildBody: (activeModel) => {
          const body = {
            model: activeModel,
            system_instruction:
              'You are a precision karaoke lyric aligner. Listen to the entire song audio carefully and transcribe every sung line in its original language with exact vocal start and end timestamps in seconds (decimal precision like 14.3). Skip purely instrumental intros/breaks. Never invent lyrics that are not sung.',
            input: [
              {
                type: 'text',
                text: `Song: "${title || 'Unknown'}". ${styleTags ? `Style: ${styleTags}. ` : ''}${durationSec ? `Total duration: ${durationSec.toFixed(1)} seconds. ` : ''}Return accurate sung lines with start/end seconds.`,
              },
              audioInputPart,
            ],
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

      const parsed = JSON.parse(stripJsonFences(text));
      const maxMs = durationSec > 0 ? Math.round(durationSec * 1000) : 600000;
      const outCues = (parsed.lines || [])
        .filter((l) => l && typeof l.text === 'string' && l.text.trim())
        .map((l, idx) => {
          const s = Math.max(0, Math.min(maxMs - 300, Math.round(Number(l.start) * 1000)));
          const e = Math.max(s + 350, Math.min(maxMs, Math.round(Number(l.end) * 1000)));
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
            beats: null,
            words: null,
          };
        })
        .sort((a, b) => a.startMs - b.startMs);

      const refinedEmpty = await refineCuesWithAudioCadence(outCues, audioPath).catch(() => ({
        cues: outCues,
      }));
      return {
        cues: refinedEmpty.cues,
        sourceLanguage: parsed.language || 'auto',
        timingSource: 'ai-line',
        confidence: 0.82,
        modelUsed,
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

    const { text, modelUsed } = await callInteractionWithFallback({
      apiKey: cleanKey,
      endpoint: V1BETA_INTERACTIONS,
      models: multimodalModels,
      timeoutMs: 120000,
      buildBody: (activeModel) => {
        const body = {
          model: activeModel,
          system_instruction:
            'You are a precision karaoke forced-aligner. Listen closely to the exact vocal timing of this song from 0.0s to the end. For EVERY numbered lyric line (0 to N-1), output the exact second `s` when the singer starts the first syllable, `e` when the singer finishes the last syllable, and `m` (the exact second at the midpoint of the line when pacing shifts, speeds up, slows down, or pauses mid-line). Pay special attention to instrumental intros, pauses between verses/choruses, fast rap sections vs slow held notes, and repeated choruses. Timestamps must be strictly non-decreasing and realistic.',
          input: [
            {
              type: 'text',
              text: `Song: "${title || 'Track'}". ${styleTags ? `Style: ${styleTags}. ` : ''}${durationSec ? `Exact audio duration: ${durationSec.toFixed(2)}s. ` : ''}Align all ${cues.length} lines:\n${numberedLines}`,
            },
            audioInputPart,
          ],
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: alignSchema,
          },
          store: false,
        };
        const tl = MODEL_THINKING_LEVELS[activeModel];
        if (tl) body.generation_config = { thinking_level: tl };
        return body;
      },
    });

    const parsed = JSON.parse(stripJsonFences(text));
    const timingByIdx = new Map();
    for (const row of parsed.timings || []) {
      if (typeof row?.i === 'number' && Number.isFinite(row.s) && Number.isFinite(row.e)) {
        timingByIdx.set(row.i, {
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

    const maxMs = durationSec > 0 ? Math.round(durationSec * 1000) : 600000;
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

    const refined = await refineCuesWithAudioCadence(out, audioPath).catch(() => ({ cues: out }));
    return {
      cues: refined.cues,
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
 * Tier 4 YouTube Audio Transcription (when a video has ZERO captions):
 * Passes the YouTube URL directly to Gemini Interactions API (`v1beta`) in smart clips.
 */
export async function transcribeYouTubeAudio({
  apiKey,
  model = 'gemini-3.5-flash-lite',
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
  // Tighter 105s clips with 6s overlap so Gemini NEVER skips long mid-song verses (only used when video has ZERO YouTube captions!)
  const clipLen = 105;
  const overlapSec = 6;
  const totalSec = durationSec > 0 ? Math.min(durationSec, 1200) : 0;
  const clips = [];

  if (totalSec === 0 || totalSec <= 125) {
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
      language: { type: 'string', description: 'ISO 639-1 code of the primary sung/spoken language.' },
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
    },
    required: ['lines'],
  };

  const allCues = [];
  const englishMap = {};
  const phoneticMap = {};
  let detectedLang = 'auto';
  let lastModel = models[0];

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

    const { text, modelUsed } = await callInteractionWithFallback({
      apiKey: cleanKey,
      endpoint: V1BETA_INTERACTIONS,
      models,
      timeoutMs: 120000,
      buildBody: (activeModel) => {
        const body = {
          model: activeModel,
          system_instruction:
            'Listen carefully to the vocals/speech in this YouTube video clip and return accurate timestamped 2–5 second lyric lines. For each line provide: (1) `original` in its exact native script/language, (2) `english` meaning translation, and (3) `phonetic` respelling using plain everyday English letters and hyphens so an English speaker reading aloud sounds just like the singer (NEVER use IPA symbols; keep one space per spoken word). Timestamps start at 0.0 relative to this clip. Skip purely instrumental silence.',
          input: [
            {
              type: 'text',
              text: `${videoTitle ? `Video title: "${videoTitle}". ` : ''}Transcribe the vocals with original, english, and sounds-like phonetic English lines.`,
            },
            videoPart,
          ],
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

    lastModel = modelUsed;
    const parsed = JSON.parse(stripJsonFences(text));
    if (parsed.language && detectedLang === 'auto') detectedLang = parsed.language;

    const offsetMs = clip.unclipped ? 0 : clip.startSec * 1000;
    const dedupeBeforeMs = clip.dedupeBeforeMs || 0;
    for (const row of parsed.lines || []) {
      const orig = String(row?.original || '').trim();
      if (!orig) continue;
      const startMs = offsetMs + Math.max(0, Math.round(Number(row.start) * 1000));
      const endMs = Math.max(startMs + 350, offsetMs + Math.round(Number(row.end) * 1000));
      // Skip duplicate lines captured inside the 6s clip overlap window
      const prev = allCues[allCues.length - 1];
      if (
        dedupeBeforeMs > 0 &&
        startMs < dedupeBeforeMs + 1200 &&
        prev &&
        (Math.abs(startMs - prev.startMs) < 1800 ||
          prev.text.toLowerCase() === orig.toLowerCase() ||
          startMs < prev.endMs - 250)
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
    englishMap,
    phoneticMap,
    sourceLanguage: detectedLang,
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

  const batchSize = 26;
  const batches = [];
  for (let start = 0; start < unique.length; start += batchSize) {
    batches.push(unique.slice(start, start + batchSize));
  }

  const resultMap = {};
  let detectedLanguage = sourceLang || 'auto';
  let lastModel = models[0];

  const runBatch = async (batchItems) => {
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

    const { text, modelUsed } = await callInteractionWithFallback({
      apiKey: cleanKey,
      endpoint: V1_INTERACTIONS,
      models,
      timeoutMs: 60000,
      buildBody: (activeModel) => {
        const body = {
          model: activeModel,
          system_instruction: systemInstruction,
          input: `${header ? header + '\n\n' : ''}Transform all ${batchItems.length} lines (return indices 0..${batchItems.length - 1}):\n${promptLines}`,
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

    lastModel = modelUsed;
    const parsed = JSON.parse(stripJsonFences(text));
    if (parsed.detectedLanguage && (!detectedLanguage || detectedLanguage === 'auto')) {
      detectedLanguage = parsed.detectedLanguage;
    }

    const got = new Set();
    for (const row of parsed.items || []) {
      const idx = row?.i;
      const val = typeof row?.t === 'string' ? row.t.replace(/\s*\\n\s*/g, '\n').trim() : '';
      if (typeof idx === 'number' && idx >= 0 && idx < batchItems.length && val) {
        for (const cueId of batchItems[idx].ids) {
          resultMap[cueId] = val;
        }
        got.add(idx);
      }
    }

    // Targeted single repair pass for any missing line in this batch
    const missing = batchItems.filter((_, idx) => !got.has(idx));
    if (missing.length > 0 && missing.length < batchItems.length) {
      const repairLines = missing
        .map((it, idx) => `${idx}|${it.text.replace(/\n/g, ' \\n ')}`)
        .join('\n');
      try {
        const rep = await callInteractionWithFallback({
          apiKey: cleanKey,
          endpoint: V1_INTERACTIONS,
          models,
          timeoutMs: 45000,
          buildBody: (activeModel) => {
            const body = {
              model: activeModel,
              system_instruction: systemInstruction,
              input: `Return output for ALL ${missing.length} missing lines (indices 0..${missing.length - 1}):\n${repairLines}`,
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
        const repParsed = JSON.parse(stripJsonFences(rep.text));
        for (const row of repParsed.items || []) {
          const idx = row?.i;
          const val = typeof row?.t === 'string' ? row.t.replace(/\s*\\n\s*/g, '\n').trim() : '';
          if (typeof idx === 'number' && idx >= 0 && idx < missing.length && val) {
            for (const cueId of missing[idx].ids) {
              resultMap[cueId] = val;
            }
          }
        }
      } catch {
        // leave missing lines unfilled rather than crashing entire track
      }
    }
  };

  // Run up to 3 batches concurrently
  const concurrency = 3;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, batches.length) }, async () => {
    while (cursor < batches.length) {
      const myIdx = cursor++;
      await runBatch(batches[myIdx]);
    }
  });
  await Promise.all(workers);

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
  const { text, modelUsed } = await callInteractionWithFallback({
    apiKey,
    endpoint: V1_INTERACTIONS,
    models,
    timeoutMs: 30000,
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

  const parsed = JSON.parse(stripJsonFences(text));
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
  const { text, modelUsed } = await callInteractionWithFallback({
    apiKey,
    endpoint: V1_INTERACTIONS,
    models,
    timeoutMs: 45000,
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

  const parsed = JSON.parse(stripJsonFences(text));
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
