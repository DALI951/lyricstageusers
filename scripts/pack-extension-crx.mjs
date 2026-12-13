/**
 * Zero-dependency Chromium CRX3 Packer for LyricStage Browser Extension.
 *
 * Packages `extension/` into:
 *   - `dist-extension/lyricstage-extension.crx` (valid CRX3 with RSA-2048 signature)
 *   - `dist-extension/extension-info.json`      (extension ID, version, optional store IDs)
 *
 * Also exports pure functions so `tests/extension-setup.test.js` can verify
 * ZIP assembly, CRX3 header magic/protobufs, and cryptographic RSA-SHA256 signatures.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

// Standard CRC32 table for ZIP archive creation
const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Recursively collects relative POSIX paths and file buffers from a directory.
 */
export function collectExtensionFiles(extDir) {
  const entries = [];
  const walk = (dir, relBase) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || ent.name === 'store-ids.json') continue;
      const full = path.join(dir, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        entries.push({ name: rel, data: fs.readFileSync(full) });
      }
    }
  };
  walk(extDir, '');
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries;
}

/**
 * Builds a standard ZIP archive buffer (DEFLATE compression, compatible with Chrome/Edge/Explorer).
 */
export function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(raw);

    // Local file header (30 bytes + name)
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); // version needed
    lh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10); // mod time
    lh.writeUInt16LE(0x5421, 12); // mod date
    lh.writeUInt32LE(checksum, 14);
    lh.writeUInt32LE(payload.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);

    localParts.push(lh, nameBuf, payload);

    // Central directory header (46 bytes + name)
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0x5421, 14);
    cd.writeUInt32LE(checksum, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);

    centralParts.push(cd, nameBuf);
    offset += lh.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function encodeVarint(n) {
  const bytes = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodePbBytes(fieldNumber, buf) {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(buf.length);
  return Buffer.concat([tag, len, buf]);
}

/**
 * Computes the official 32-character Chromium extension ID (`a`..`p`) from a DER SPKI public key.
 */
export function computeExtensionIdFromPublicKeyDer(publicKeyDer) {
  const crxIdBytes = crypto.createHash('sha256').update(publicKeyDer).digest().subarray(0, 16);
  let id = '';
  for (const byte of crxIdBytes) {
    id += String.fromCharCode(97 + ((byte >>> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return { extensionId: id, crxIdBytes };
}

/**
 * Packs a ZIP buffer + RSA-2048 keypair into a standards-compliant CRX3 buffer.
 */
export function buildCrx3Buffer(zipBuffer, privateKeyPem = null) {
  let privateKey;
  let publicKey;
  if (privateKeyPem) {
    privateKey = crypto.createPrivateKey(privateKeyPem);
    publicKey = crypto.createPublicKey(privateKey);
  } else {
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    privateKey = pair.privateKey;
    publicKey = pair.publicKey;
  }

  const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' });
  const { extensionId, crxIdBytes } = computeExtensionIdFromPublicKeyDer(publicKeyDer);

  // SignedData { bytes crx_id = 1; }
  const signedHeaderData = encodePbBytes(1, crxIdBytes);

  // Signature payload: "CRX3 SignedData\x00" + uint32LE(signedHeaderData.length) + signedHeaderData + zipBuffer
  const prefix = Buffer.from('CRX3 SignedData\x00', 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(signedHeaderData.length, 0);

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(prefix);
  signer.update(lenBuf);
  signer.update(signedHeaderData);
  signer.update(zipBuffer);
  const signature = signer.sign(privateKey);

  // AsymmetricKeyProof { bytes public_key = 1; bytes signature = 2; }
  const proof = Buffer.concat([encodePbBytes(1, publicKeyDer), encodePbBytes(2, signature)]);

  // CrxFileHeader { repeated AsymmetricKeyProof sha256_with_rsa = 2; bytes signed_header_data = 10000; }
  const header = Buffer.concat([encodePbBytes(2, proof), encodePbBytes(10000, signedHeaderData)]);

  const preamble = Buffer.alloc(12);
  preamble.write('Cr24', 0, 'ascii');
  preamble.writeUInt32LE(3, 4);
  preamble.writeUInt32LE(header.length, 8);

  return {
    crxBuffer: Buffer.concat([preamble, header, zipBuffer]),
    extensionId,
    publicKeyDer,
    signedHeaderData,
    signature,
  };
}

export function packExtensionToDir({
  extDir = path.join(ROOT_DIR, 'extension'),
  outDir = path.join(ROOT_DIR, 'dist-extension'),
  privateKeyPem = process.env.EXTENSION_PEM_KEY || null,
} = {}) {
  const manifestPath = path.join(extDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const storeIdsPath = path.join(extDir, 'store-ids.json');
  let storeIds = { chromeWebStoreId: '', edgeStoreId: '' };
  try {
    if (fs.existsSync(storeIdsPath)) {
      storeIds = { ...storeIds, ...JSON.parse(fs.readFileSync(storeIdsPath, 'utf8')) };
    }
  } catch {
    // ignore malformed optional store-ids.json
  }

  const entries = collectExtensionFiles(extDir);
  const zipBuffer = buildZipBuffer(entries);
  const { crxBuffer, extensionId } = buildCrx3Buffer(zipBuffer, privateKeyPem);

  fs.mkdirSync(outDir, { recursive: true });
  const crxPath = path.join(outDir, 'lyricstage-extension.crx');
  fs.writeFileSync(crxPath, crxBuffer);

  const info = {
    id: extensionId,
    version: String(manifest.version || '0.0.0'),
    name: String(manifest.name || 'LyricStage Sender'),
    crxFile: 'lyricstage-extension.crx',
    chromeWebStoreId: String(storeIds.chromeWebStoreId || '').trim(),
    edgeStoreId: String(storeIds.edgeStoreId || '').trim(),
    packedAt: new Date().toISOString(),
  };
  const infoPath = path.join(outDir, 'extension-info.json');
  fs.writeFileSync(infoPath, JSON.stringify(info, null, 2), 'utf8');

  return { crxPath, infoPath, info, fileCount: entries.length, sizeBytes: crxBuffer.length };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const result = packExtensionToDir();
  console.log(
    `Packed LyricStage extension v${result.info.version} (${result.fileCount} files, ${(result.sizeBytes / 1024).toFixed(1)} KB) -> ${result.crxPath} [ID: ${result.info.id}]`
  );
}
