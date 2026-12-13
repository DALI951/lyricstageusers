import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function compareSemver(a, b) {
  const pa = String(a || '0')
    .replace(/^v/i, '')
    .split(/[-+]/)[0]
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0')
    .replace(/^v/i, '')
    .split(/[-+]/)[0]
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function parseContentRangeTotal(header) {
  if (!header) return 0;
  const idx = String(header).lastIndexOf('/');
  if (idx < 0) return 0;
  const parsed = parseInt(String(header).slice(idx + 1).trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

export function readReadyUpdate(updatesDir, currentVersion = '') {
  const metaPath = path.join(updatesDir, 'ready.json');
  try {
    if (!fs.existsSync(metaPath)) return null;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!meta?.tag || !meta?.filePath) return null;
    if (currentVersion && compareSemver(meta.tag, currentVersion) <= 0) {
      // Already installed this version (or newer) — clean up stale cached installer.
      clearReadyUpdate(updatesDir);
      return null;
    }
    if (!fs.existsSync(meta.filePath)) return null;
    const stat = fs.statSync(meta.filePath);
    if (stat.size < 10_000) return null;
    return {
      status: 'ready',
      tag: String(meta.tag),
      assetName: String(meta.assetName || path.basename(meta.filePath)),
      assetKind: String(meta.assetKind || 'setup-exe'),
      filePath: String(meta.filePath),
      verifiedSha256: Boolean(meta.verifiedSha256),
      bytesDownloaded: stat.size,
      totalBytes: stat.size,
      progress: 1,
      label: `Update ${meta.tag} ready to install`,
      releaseUrl: String(meta.releaseUrl || ''),
      downloadedAt: Number(meta.downloadedAt) || 0,
    };
  } catch {
    return null;
  }
}

export function saveReadyUpdate(updatesDir, meta) {
  fs.mkdirSync(updatesDir, { recursive: true });
  const metaPath = path.join(updatesDir, 'ready.json');
  fs.writeFileSync(
    metaPath,
    JSON.stringify({ ...meta, downloadedAt: Date.now() }, null, 2),
    'utf8'
  );
}

export function clearReadyUpdate(updatesDir) {
  try {
    const metaPath = path.join(updatesDir, 'ready.json');
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    if (fs.existsSync(updatesDir)) {
      for (const f of fs.readdirSync(updatesDir)) {
        if (/\.(exe|zip)$/i.test(f)) {
          try {
            fs.unlinkSync(path.join(updatesDir, f));
          } catch {
            // ignore locked file
          }
        }
      }
    }
  } catch {
    // ignore
  }
}

/**
 * Downloads a file with true HTTP `Range: bytes=<offset>-` resumption into `<destPath>.part`.
 * If Wi-Fi drops or switches mid-download, the partial file is preserved and retried from
 * the exact saved byte offset without restarting from 0%.
 */
export async function downloadFileResumable({
  url,
  destPath,
  expectedSize = 0,
  userAgent = 'LyricStage-Updater',
  maxAttempts = 12,
  retryBaseMs = 2500,
  fetchImpl = fetch,
  onProgress = null,
}) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;

  // Clean up unrelated stale .part files in the same updates folder only
  try {
    const keep = new Set([path.basename(destPath), path.basename(partPath), 'ready.json']);
    for (const name of fs.readdirSync(path.dirname(destPath))) {
      if (!keep.has(name) && /\.(exe|zip|part)$/i.test(name)) {
        try {
          fs.unlinkSync(path.join(path.dirname(destPath), name));
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }

  let totalExpected = Number(expectedSize) || 0;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const existingBytes = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
    if (existingBytes > 0 && totalExpected > 0 && existingBytes === totalExpected) {
      lastError = null;
      break;
    }

    try {
      const headers = { 'User-Agent': userAgent };
      if (existingBytes > 0) {
        headers.Range = `bytes=${existingBytes}-`;
      }
      onProgress?.({
        status: 'downloading',
        bytesDownloaded: existingBytes,
        totalBytes: totalExpected,
        progress: totalExpected > 0 ? Math.min(0.96, existingBytes / totalExpected) : 0.02,
        resumedFromBytes: existingBytes,
      });

      const res = await fetchImpl(url, {
        redirect: 'follow',
        headers,
        signal: AbortSignal.timeout(180_000),
      });

      if (res.status === 416) {
        if (totalExpected > 0 && existingBytes >= totalExpected) {
          lastError = null;
          break;
        }
        try {
          fs.unlinkSync(partPath);
        } catch {
          // ignore
        }
        continue;
      }

      if (res.status !== 200 && res.status !== 206) {
        throw new Error(`HTTP ${res.status}`);
      }

      const isResumed = res.status === 206 && existingBytes > 0;
      const rangeTotal = parseContentRangeTotal(res.headers.get('content-range'));
      const contentLen = parseInt(res.headers.get('content-length') || '0', 10) || 0;
      if (isResumed && rangeTotal > 0) {
        totalExpected = rangeTotal;
      } else if (isResumed && contentLen > 0) {
        totalExpected = existingBytes + contentLen;
      } else if (!isResumed && contentLen > 0) {
        totalExpected = contentLen;
      }

      let downloaded = isResumed ? existingBytes : 0;
      const ws = fs.createWriteStream(partPath, { flags: isResumed ? 'a' : 'w' });
      let lastReportAt = 0;

      try {
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            if (!ws.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
              await new Promise((r) => ws.once('drain', r));
            }
            downloaded += value.byteLength;
            const now = Date.now();
            if (now - lastReportAt >= 300) {
              lastReportAt = now;
              onProgress?.({
                status: 'downloading',
                bytesDownloaded: downloaded,
                totalBytes: totalExpected,
                progress: totalExpected > 0 ? Math.min(0.96, downloaded / totalExpected) : 0.35,
              });
            }
          }
        } else {
          const buf = Buffer.from(await res.arrayBuffer());
          ws.write(buf);
          downloaded += buf.byteLength;
        }
        await new Promise((resolve, reject) => {
          ws.on('finish', resolve);
          ws.on('error', reject);
          ws.end();
        });
      } catch (streamErr) {
        // Flush any bytes already received before the network drop so resume starts from the exact byte offset!
        try {
          await new Promise((resolve) => {
            ws.once('finish', resolve);
            ws.once('close', resolve);
            ws.once('error', resolve);
            ws.end();
          });
        } catch {
          try {
            ws.destroy();
          } catch {
            // ignore
          }
        }
        throw streamErr;
      }

      const finalPartSize = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
      if (totalExpected > 0 && finalPartSize < totalExpected) {
        throw new Error(`Connection closed early at ${finalPartSize}/${totalExpected} bytes`);
      }

      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      const saved = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
      onProgress?.({
        status: 'waiting_network',
        bytesDownloaded: saved,
        totalBytes: totalExpected,
        progress: totalExpected > 0 ? Math.min(0.96, saved / totalExpected) : 0.05,
        error: err?.message || 'Network interrupted',
      });
      if (attempt < maxAttempts) {
        const delay = Math.min(15_000, retryBaseMs * Math.min(5, attempt));
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  if (lastError) {
    throw lastError;
  }

  if (!fs.existsSync(partPath) || fs.statSync(partPath).size < 10_000) {
    throw new Error('Downloaded update file is missing or unexpectedly small.');
  }

  if (fs.existsSync(destPath)) {
    try {
      fs.unlinkSync(destPath);
    } catch {
      // ignore
    }
  }
  fs.renameSync(partPath, destPath);
  return {
    filePath: destPath,
    sizeBytes: fs.statSync(destPath).size,
  };
}
