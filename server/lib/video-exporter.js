/**
 * Server-side Karaoke Lyric Video Exporter (9:16 Reels/TikTok, 16:9 YouTube, 1:1 Square).
 *
 * Uses the bundled `ffmpeg-static` (or system ffmpeg) with libass `\kf` progressive
 * karaoke wipe subtitles, mood-colored / blurred cover backdrop, centered cover card,
 * and AAC audio from either the original mix or cached AI instrumental stem.
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exportSongAss } from './subtitle-io.js';
import { findFfmpegBinary } from './youtube-extractor.js';

let _cachedHwEncoder = undefined;

/**
 * Probes FFmpeg once for available GPU hardware H.264 encoders (NVENC, AMF, QSV, MediaFoundation,
 * VideoToolbox, VAAPI) so renders use GPU first and fall back cleanly to CPU `libx264` only when needed.
 */
export function detectHardwareH264Encoder(ffmpegBin = findFfmpegBinary()) {
  if (_cachedHwEncoder !== undefined) return _cachedHwEncoder;
  if (!ffmpegBin) {
    _cachedHwEncoder = null;
    return null;
  }
  try {
    const out = execFileSync(ffmpegBin, ['-hide_banner', '-encoders'], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
    });
    const order =
      process.platform === 'win32'
        ? ['h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_mf']
        : process.platform === 'darwin'
          ? ['h264_videotoolbox']
          : ['h264_nvenc', 'h264_vaapi', 'h264_qsv'];
    for (const enc of order) {
      if (new RegExp(`\\b${enc}\\b`).test(out)) {
        _cachedHwEncoder = enc;
        return enc;
      }
    }
  } catch {
    // ignore probe failure
  }
  _cachedHwEncoder = null;
  return null;
}

export const VIDEO_ASPECTS = {
  '9:16': {
    id: '9:16',
    label: '9:16 Vertical (Reels / TikTok / Shorts)',
    width: 1080,
    height: 1920,
    coverSize: 600,
    coverY: 360,
    fontSize: 60,
    secondaryFontSize: 38,
    marginV: 380,
    secondaryMarginV: 270,
    marginH: 76,
  },
  '16:9': {
    id: '16:9',
    label: '16:9 Widescreen (YouTube)',
    width: 1920,
    height: 1080,
    coverSize: 420,
    coverY: 220,
    fontSize: 66,
    secondaryFontSize: 40,
    marginV: 138,
    secondaryMarginV: 62,
    marginH: 100,
  },
  '1:1': {
    id: '1:1',
    label: '1:1 Square (Instagram / Feed)',
    width: 1080,
    height: 1080,
    coverSize: 400,
    coverY: 225,
    fontSize: 54,
    secondaryFontSize: 34,
    marginV: 150,
    secondaryMarginV: 72,
    marginH: 72,
  },
};

export function resolveVideoAspect(aspectId) {
  return VIDEO_ASPECTS[String(aspectId || '9:16')] || VIDEO_ASPECTS['9:16'];
}

/**
 * Normalizes a hex color like `#120814` to FFmpeg `0x120814`.
 */
export function hexToFfmpegColor(hex, fallback = '0x120814') {
  const clean = String(hex || '').replace('#', '').trim();
  if (/^[0-9a-fA-F]{6}$/.test(clean)) return `0x${clean.toLowerCase()}`;
  return fallback;
}

/**
 * Escapes a filesystem path for FFmpeg's `ass=filename='...'` filtergraph argument
 * (works cleanly on Windows drive letters like `C:\Users\...` and POSIX paths).
 */
export function escapeFfmpegFilterPath(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

/**
 * Builds the FFmpeg CLI arguments for rendering a karaoke lyric MP4.
 */
export function buildVideoExportArgs({
  audioPath,
  coverPath = null,
  assPath,
  outputPath,
  aspect = '9:16',
  bgHex = '#120814',
  durationSec = 30,
  trimStartSec = 0,
  trimEndSec = null,
  fps = 30,
  videoCodec = 'libx264',
}) {
  const spec = resolveVideoAspect(aspect);
  const safeStart = Math.max(0, Number(trimStartSec) || 0);
  const clipDur =
    trimEndSec !== null && Number(trimEndSec) > safeStart + 1
      ? Math.max(1, Number(trimEndSec) - safeStart)
      : Math.max(1, Number(durationSec) || 30);

  const hasCover = Boolean(coverPath && fs.existsSync(coverPath));
  const escapedAss = escapeFfmpegFilterPath(assPath);
  const bgColor = hexToFfmpegColor(bgHex, '0x120814');

  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1'];

  // Input 0: Visual source (cover image looped, or solid mood canvas)
  if (hasCover) {
    args.push('-loop', '1', '-framerate', String(fps), '-i', coverPath);
  } else {
    args.push(
      '-f',
      'lavfi',
      '-i',
      `color=c=${bgColor}:s=${spec.width}x${spec.height}:r=${fps}:d=${clipDur.toFixed(3)}`
    );
  }

  // Input 1: Audio track (with optional trim start/duration)
  if (safeStart > 0) {
    args.push('-ss', safeStart.toFixed(3));
  }
  args.push('-i', audioPath);

  // Filter complex: blurred full-bleed cover + centered album art card + ASS karaoke burn-in
  let filterComplex = '';
  if (hasCover) {
    const coverX = Math.round((spec.width - spec.coverSize) / 2);
    filterComplex = [
      `[0:v]scale=${spec.width}:${spec.height}:force_original_aspect_ratio=increase,crop=${spec.width}:${spec.height},gblur=sigma=30,eq=brightness=-0.24:saturation=1.22[bg]`,
      `[0:v]scale=${spec.coverSize}:${spec.coverSize}:force_original_aspect_ratio=increase,crop=${spec.coverSize}:${spec.coverSize}[art]`,
      `[bg][art]overlay=${coverX}:${spec.coverY}[comp]`,
      `[comp]ass='${escapedAss}',format=yuv420p[vout]`,
    ].join(';');
  } else {
    filterComplex = `[0:v]ass='${escapedAss}',format=yuv420p[vout]`;
  }

  const codecArgs =
    videoCodec === 'h264_nvenc'
      ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '23', '-b:v', '0']
      : videoCodec === 'h264_amf'
        ? ['-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '22', '-qp_p', '22']
        : videoCodec === 'h264_qsv'
          ? ['-c:v', 'h264_qsv', '-global_quality', '23']
          : videoCodec === 'h264_mf'
            ? ['-c:v', 'h264_mf', '-b:v', '5M']
            : videoCodec === 'h264_videotoolbox'
              ? ['-c:v', 'h264_videotoolbox', '-b:v', '5M']
              : ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'stillimage', '-crf', '22'];

  args.push(
    '-filter_complex',
    filterComplex,
    '-map',
    '[vout]',
    '-map',
    '1:a:0',
    '-t',
    clipDur.toFixed(3),
    ...codecArgs,
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-shortest',
    '-movflags',
    '+faststart',
    outputPath
  );

  return { args, spec, clipDur };
}

/**
 * Renders a karaoke MP4 video for a song to a temporary file and returns its path + cleanup fn.
 */
export async function renderSongLyricVideo({
  song,
  audioPath,
  coverPath = null,
  aspect = '9:16',
  track = 'original',
  secondary = 'none',
  trimStartSec = 0,
  trimEndSec = null,
  onProgress = null,
  signal = null,
}) {
  const ffmpegBin = findFfmpegBinary();
  if (!ffmpegBin) {
    const err = new Error('FFmpeg binary not found on this machine.');
    err.code = 'FFMPEG_NOT_FOUND';
    throw err;
  }
  if (!audioPath || !fs.existsSync(audioPath)) {
    throw new Error('Local audio file not found for this song.');
  }

  const spec = resolveVideoAspect(aspect);
  const safeStart = Math.max(0, Number(trimStartSec) || 0);
  const fullDur = Math.max(
    1,
    Number(song.durationSec) ||
      (song.cues?.length ? Math.ceil((song.cues[song.cues.length - 1].endMs || 30000) / 1000) + 2 : 30)
  );
  const safeEnd =
    trimEndSec !== null && Number(trimEndSec) > safeStart + 1
      ? Math.min(fullDur, Number(trimEndSec))
      : null;
  const targetDurSec = safeEnd !== null ? safeEnd - safeStart : Math.max(1, fullDur - safeStart);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-video-'));
  const assPath = path.join(tmpDir, 'lyrics.ass');
  const outputPath = path.join(tmpDir, 'karaoke.mp4');

  const cleanup = () => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  try {
    const assContent = exportSongAss(song, track, secondary, {
      playResX: spec.width,
      playResY: spec.height,
      fontSize: spec.fontSize,
      secondaryFontSize: spec.secondaryFontSize,
      marginV: spec.marginV,
      secondaryMarginV: spec.secondaryMarginV,
      marginH: spec.marginH,
      showHeader: true,
      trimStartMs: Math.round(safeStart * 1000),
      trimEndMs: safeEnd !== null ? Math.round(safeEnd * 1000) : null,
      totalDurationMs: Math.round(targetDurSec * 1000),
    });
    fs.writeFileSync(assPath, assContent, 'utf8');

    const hwCodec = detectHardwareH264Encoder(ffmpegBin);
    const codecsToTry = hwCodec ? [hwCodec, 'libx264'] : ['libx264'];

    const runFfmpegOnce = (videoCodec) => {
      const { args } = buildVideoExportArgs({
        audioPath,
        coverPath,
        assPath,
        outputPath,
        aspect: spec.id,
        bgHex: song.mood?.palette?.bgDeep || '#120814',
        durationSec: targetDurSec,
        trimStartSec: safeStart,
        trimEndSec: safeEnd,
        videoCodec,
      });

      onProgress?.({
        progress: 5,
        message: `Rendering ${spec.id} karaoke video${videoCodec !== 'libx264' ? ` (${videoCodec} GPU)` : ''}…`,
      });

      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          const err = new Error('Video export cancelled.');
          err.code = 'ABORTED';
          return reject(err);
        }
        const child = spawn(ffmpegBin, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });

        const onAbort = () => {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        let stderrTail = '';
        let lastPct = 5;
        child.stdout?.on('data', (buf) => {
          const text = buf.toString('utf8');
          const m = /out_time_us=(\d+)/.exec(text) || /out_time_ms=(\d+)/.exec(text);
          if (m) {
            const us = parseInt(m[1], 10);
            if (Number.isFinite(us) && targetDurSec > 0) {
              const pct = Math.min(98, Math.max(5, Math.round((us / 1_000_000 / targetDurSec) * 95)));
              if (pct > lastPct) {
                lastPct = pct;
                onProgress?.({ progress: pct, message: `Rendering ${spec.id} video… ${pct}%` });
              }
            }
          }
        });
        child.stderr?.on('data', (buf) => {
          stderrTail = (stderrTail + buf.toString('utf8')).slice(-1500);
        });
        child.on('error', (e) => {
          signal?.removeEventListener('abort', onAbort);
          reject(e);
        });
        child.on('close', (code) => {
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted) {
            const err = new Error('Video export cancelled.');
            err.code = 'ABORTED';
            return reject(err);
          }
          if (code === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 2048) {
            resolve(videoCodec);
          } else {
            const detail = stderrTail.trim().split('\n').slice(-3).join(' ').slice(0, 240);
            reject(new Error(`FFmpeg render failed (${videoCodec}, exit ${code})${detail ? `: ${detail}` : ''}`));
          }
        });
      });
    };

    let lastErr = null;
    for (const codec of codecsToTry) {
      try {
        if (fs.existsSync(outputPath)) {
          try { fs.unlinkSync(outputPath); } catch {}
        }
        await runFfmpegOnce(codec);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err?.code === 'ABORTED') throw err;
        // If GPU codec failed (e.g. driver absent), fall back cleanly to libx264
        if (codec !== 'libx264') {
          _cachedHwEncoder = null;
          continue;
        }
      }
    }
    if (lastErr) throw lastErr;

    onProgress?.({ progress: 100, message: 'Video ready!' });
    return { outputPath, spec, durationSec: targetDurSec, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}
