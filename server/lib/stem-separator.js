/**
 * Optional local AI Vocal / Instrumental Stem Separation using Demucs.
 *
 * - Never crashes or requires Demucs at startup; gracefully detects availability on demand.
 * - Produces two cached stem files directly inside the song's media directory:
 *     - stem_vocals.mp3 (or .wav if ffmpeg unavailable)
 *     - stem_instrumental.mp3 (or .wav if ffmpeg unavailable)
 * - Tracks in-flight jobs per songId and parses tqdm stderr progress so the UI
 *   can show live progress bars over SSE or polling.
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { convertAudioToMp3, findFfmpegBinary } from './youtube-extractor.js';

let _cachedEngineHit = null;
const _activeJobs = new Map();

export const DEFAULT_STEM_MODEL = 'htdemucs';
export const STEM_INSTALL_HINT = 'Install locally via Python: pip install demucs (or uv tool install demucs)';

function candidateDemucsBinaries() {
  const exe = process.platform === 'win32' ? 'demucs.exe' : 'demucs';
  const candidates = [];
  const envPath = String(process.env.DEMUCS_PATH || '').trim();
  if (envPath) candidates.push(envPath);

  const home = os.homedir();
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    candidates.push(
      path.join(localApp, 'LyricStage', 'bin', exe),
      path.join(home, '.local', 'bin', exe),
      path.join(home, 'scoop', 'shims', exe),
      path.join(localApp, 'Microsoft', 'WinGet', 'Links', exe)
    );
    const pyRoots = [
      path.join(home, 'AppData', 'Roaming', 'Python'),
      path.join(home, 'AppData', 'Local', 'Programs', 'Python'),
    ];
    for (const root of pyRoots) {
      try {
        if (!fs.existsSync(root)) continue;
        for (const ent of fs.readdirSync(root)) {
          candidates.push(path.join(root, ent, 'Scripts', exe));
        }
      } catch {
        // ignore
      }
    }
    try {
      for (const ent of fs.readdirSync('C:\\')) {
        if (/^Python3/i.test(ent)) {
          candidates.push(path.join('C:\\', ent, 'Scripts', exe));
        }
      }
    } catch {
      // ignore
    }
  } else {
    candidates.push(
      path.join(home, '.local', 'bin', exe),
      '/usr/local/bin/demucs',
      '/opt/homebrew/bin/demucs'
    );
  }
  return candidates;
}

/**
 * Detects whether local Demucs is installed.
 * Only caches a positive hit (so installing Demucs while the app runs works immediately).
 */
export function detectStemEngine({ bypassCache = false } = {}) {
  if (!bypassCache && _cachedEngineHit) {
    return {
      available: true,
      engine: _cachedEngineHit.engine,
      command: _cachedEngineHit.command,
      baseArgs: _cachedEngineHit.baseArgs,
      model: DEFAULT_STEM_MODEL,
      installHint: STEM_INSTALL_HINT,
    };
  }

  // 1. Check explicit path or common install paths
  for (const c of candidateDemucsBinaries()) {
    try {
      if (c && fs.existsSync(c)) {
        _cachedEngineHit = { engine: 'demucs', command: c, baseArgs: [] };
        return {
          available: true,
          engine: 'demucs',
          command: c,
          baseArgs: [],
          model: DEFAULT_STEM_MODEL,
          installHint: STEM_INSTALL_HINT,
        };
      }
    } catch {
      // ignore
    }
  }

  // 2. Check PATH (`where demucs` / `which demucs`)
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', ['demucs'], {
      stdio: 'ignore',
      timeout: 3000,
    });
    _cachedEngineHit = { engine: 'demucs', command: 'demucs', baseArgs: [] };
    return {
      available: true,
      engine: 'demucs',
      command: 'demucs',
      baseArgs: [],
      model: DEFAULT_STEM_MODEL,
      installHint: STEM_INSTALL_HINT,
    };
  } catch {
    // not directly on PATH
  }

  // 3. Check `python -m demucs` (avoiding Windows Store `python3` stub)
  const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
  try {
    execFileSync(pyCmd, ['-c', 'import demucs'], {
      stdio: 'ignore',
      timeout: 4500,
    });
    _cachedEngineHit = { engine: 'demucs', command: pyCmd, baseArgs: ['-m', 'demucs'] };
    return {
      available: true,
      engine: 'demucs',
      command: pyCmd,
      baseArgs: ['-m', 'demucs'],
      model: DEFAULT_STEM_MODEL,
      installHint: STEM_INSTALL_HINT,
    };
  } catch {
    // not installed
  }

  return {
    available: false,
    engine: null,
    command: null,
    baseArgs: [],
    model: DEFAULT_STEM_MODEL,
    installHint: STEM_INSTALL_HINT,
  };
}

/**
 * Parses Demucs / tqdm stderr text for a percentage progress (0..100).
 */
export function parseDemucsProgress(chunkText) {
  const s = String(chunkText || '');
  const matches = [...s.matchAll(/(\d{1,3})%\|/g)];
  if (matches.length > 0) {
    const pct = parseInt(matches[matches.length - 1][1], 10);
    if (Number.isFinite(pct)) return Math.max(0, Math.min(100, pct));
  }
  const alt = /(\d{1,3})%\s*(?:\[|$)/m.exec(s);
  if (alt) {
    const pct = parseInt(alt[1], 10);
    if (Number.isFinite(pct)) return Math.max(0, Math.min(100, pct));
  }
  return null;
}

/**
 * Checks whether a song's recorded stems exist on disk inside its media folder.
 */
export function resolveCachedStems(song, mediaDir) {
  if (!song?.stems || !mediaDir) return null;
  const vFile = path.basename(String(song.stems.vocalsFile || ''));
  const iFile = path.basename(String(song.stems.instrumentalFile || ''));
  if (!vFile || !iFile) return null;
  const vPath = path.join(mediaDir, vFile);
  const iPath = path.join(mediaDir, iFile);
  if (fs.existsSync(vPath) && fs.existsSync(iPath)) {
    return {
      ...song.stems,
      vocalsPath: vPath,
      instrumentalPath: iPath,
    };
  }
  return null;
}

/**
 * Removes any cached stem files from a song's media directory.
 */
export function removeSongStemFiles(mediaDir) {
  if (!mediaDir || !fs.existsSync(mediaDir)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(mediaDir)) {
    if (/^stem_(?:vocals|instrumental)\.(?:mp3|wav|flac|m4a)$/i.test(name)) {
      try {
        fs.unlinkSync(path.join(mediaDir, name));
        removed++;
      } catch {
        // ignore
      }
    }
  }
  return removed;
}

/**
 * Recursively locates vocals.* and no_vocals.* produced by Demucs inside tmpOutDir.
 */
export function findDemucsStemOutputs(rootDir) {
  let vocalsPath = null;
  let instrumentalPath = null;
  if (!rootDir || !fs.existsSync(rootDir)) return { vocalsPath, instrumentalPath };

  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (/^vocals\.(?:wav|mp3|flac)$/i.test(ent.name)) {
        vocalsPath = full;
      } else if (/^no_vocals\.(?:wav|mp3|flac)$/i.test(ent.name)) {
        instrumentalPath = full;
      }
    }
  }
  return { vocalsPath, instrumentalPath };
}

export function getStemJob(songId) {
  return _activeJobs.get(songId) || null;
}

/**
 * Runs local Demucs 2-stem vocal/instrumental separation for a song.
 */
export async function separateSongStems({
  songId,
  audioPath,
  mediaDir,
  title = '',
  artist = '',
  model = DEFAULT_STEM_MODEL,
  onProgress = null,
}) {
  if (!audioPath || !fs.existsSync(audioPath)) {
    throw new Error('Local audio file not found. Attach or download audio first.');
  }
  const engine = detectStemEngine();
  if (!engine.available) {
    const err = new Error(`Local AI stem engine (Demucs) is not installed. ${STEM_INSTALL_HINT}`);
    err.code = 'DEMUCS_NOT_INSTALLED';
    throw err;
  }

  const existingJob = _activeJobs.get(songId);
  if (existingJob && existingJob.promise) {
    return existingJob.promise;
  }

  const jobState = {
    songId,
    status: 'running',
    stage: 'separating',
    progress: 0,
    message: 'Starting Demucs AI vocal/instrumental separation…',
    startedAt: Date.now(),
    promise: null,
  };

  const emit = (patch) => {
    Object.assign(jobState, patch);
    try {
      onProgress?.({
        songId,
        status: jobState.status,
        stage: jobState.stage,
        progress: jobState.progress,
        message: jobState.message,
      });
    } catch {
      // ignore listener errors
    }
  };

  const runPromise = (async () => {
    const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-stems-'));
    try {
      fs.mkdirSync(mediaDir, { recursive: true });
      const args = [
        ...engine.baseArgs,
        '--two-stems=vocals',
        '-n',
        model || DEFAULT_STEM_MODEL,
        '-o',
        tmpOutDir,
        audioPath,
      ];

      emit({ progress: 5, stage: 'separating', message: `Separating vocals & instrumental (${model || DEFAULT_STEM_MODEL})…` });

      // Ensure bundled ffmpeg directory is on PATH so torchaudio/demucs can decode MP3/M4A cleanly
      const env = { ...process.env };
      const ff = findFfmpegBinary();
      if (ff && path.isAbsolute(ff)) {
        const ffDir = path.dirname(ff);
        env.PATH = `${ffDir}${path.delimiter}${env.PATH || ''}`;
      }

      await new Promise((resolve, reject) => {
        const child = spawn(engine.command, args, {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });

        let stderrTail = '';
        const handleData = (buf) => {
          const text = buf.toString('utf8');
          stderrTail = (stderrTail + text).slice(-2000);
          const pct = parseDemucsProgress(text);
          if (pct !== null) {
            const mapped = Math.min(86, Math.max(8, Math.round(8 + pct * 0.78)));
            emit({
              progress: mapped,
              stage: 'separating',
              message: `Separating AI stems… ${pct}%`,
            });
          } else if (/downloading/i.test(text)) {
            emit({
              progress: 10,
              stage: 'downloading-model',
              message: 'Downloading Demucs AI model weights (first run only)…',
            });
          }
        };

        child.stdout?.on('data', handleData);
        child.stderr?.on('data', handleData);
        child.on('error', (err) => reject(err));
        child.on('close', (code) => {
          if (code === 0) {
            resolve();
          } else {
            const detail = stderrTail.trim().split('\n').slice(-4).join(' ').slice(0, 260);
            reject(new Error(`Demucs failed (exit ${code})${detail ? `: ${detail}` : ''}`));
          }
        });
      });

      const { vocalsPath, instrumentalPath } = findDemucsStemOutputs(tmpOutDir);
      if (!vocalsPath || !instrumentalPath) {
        throw new Error('Demucs finished but expected vocals/no_vocals stem files were not found.');
      }

      // Remove old cached stems before writing new ones
      removeSongStemFiles(mediaDir);

      emit({ progress: 90, stage: 'encoding', message: 'Encoding stems for smooth playback…' });

      const saveStem = async (srcPath, baseName, suffixLabel) => {
        const mp3Dest = path.join(mediaDir, `${baseName}.mp3`);
        const converted = await convertAudioToMp3(srcPath, mp3Dest, {
          title: title ? `${title} (${suffixLabel})` : suffixLabel,
          artist,
          timeoutMs: 120000,
        });
        if (converted) {
          return { fileName: converted.fileName, mimeType: 'audio/mpeg', sizeBytes: converted.sizeBytes };
        }
        const ext = path.extname(srcPath).toLowerCase() || '.wav';
        const fallbackDest = path.join(mediaDir, `${baseName}${ext}`);
        fs.copyFileSync(srcPath, fallbackDest);
        const st = fs.statSync(fallbackDest);
        return {
          fileName: path.basename(fallbackDest),
          mimeType: ext === '.wav' ? 'audio/wav' : 'audio/mpeg',
          sizeBytes: st.size,
        };
      };

      const vocalsSaved = await saveStem(vocalsPath, 'stem_vocals', 'AI Vocals');
      emit({ progress: 95, stage: 'encoding', message: 'Finalizing AI instrumental stem…' });
      const instSaved = await saveStem(instrumentalPath, 'stem_instrumental', 'AI Instrumental');

      emit({ progress: 100, status: 'done', stage: 'ready', message: 'AI vocal & instrumental stems ready!' });

      return {
        engine: engine.engine,
        model: model || DEFAULT_STEM_MODEL,
        vocalsFile: vocalsSaved.fileName,
        instrumentalFile: instSaved.fileName,
        vocalsBytes: vocalsSaved.sizeBytes,
        instrumentalBytes: instSaved.sizeBytes,
        createdAt: Date.now(),
      };
    } catch (err) {
      emit({ status: 'error', stage: 'error', message: err?.message || 'Stem separation failed.' });
      throw err;
    } finally {
      _activeJobs.delete(songId);
      try {
        fs.rmSync(tmpOutDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  })();

  jobState.promise = runPromise;
  _activeJobs.set(songId, jobState);
  return runPromise;
}
