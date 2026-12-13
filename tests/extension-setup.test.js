import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildCrx3Buffer,
  buildZipBuffer,
  packExtensionToDir,
} from '../scripts/pack-extension-crx.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('pack-extension-crx: generates a cryptographically valid CRX3 package & metadata JSON', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-crx-test-'));
  try {
    const res = packExtensionToDir({
      extDir: path.join(ROOT_DIR, 'extension'),
      outDir: tmp,
    });

    assert.ok(fs.existsSync(res.crxPath));
    assert.ok(fs.existsSync(res.infoPath));
    assert.match(res.info.id, /^[a-p]{32}$/);
    assert.ok(res.fileCount >= 5);

    const buf = fs.readFileSync(res.crxPath);
    assert.equal(buf.subarray(0, 4).toString('ascii'), 'Cr24');
    assert.equal(buf.readUInt32LE(4), 3); // CRX3
    const headerLen = buf.readUInt32LE(8);
    assert.ok(headerLen > 200);
    // ZIP payload starts immediately after preamble (12) + headerLen with PK\x03\x04
    assert.equal(buf.readUInt32LE(12 + headerLen), 0x04034b50);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pack-extension-crx: CRX3 RSA-SHA256 signature verifies cleanly', () => {
  const zip = buildZipBuffer([
    { name: 'manifest.json', data: Buffer.from('{"manifest_version":3,"name":"Test","version":"1.0.0"}') },
  ]);
  const { crxBuffer, extensionId, publicKeyDer, signedHeaderData, signature } = buildCrx3Buffer(zip);
  assert.match(extensionId, /^[a-p]{32}$/);
  assert.equal(crxBuffer.subarray(0, 4).toString('ascii'), 'Cr24');

  const verify = crypto.createVerify('RSA-SHA256');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(signedHeaderData.length, 0);
  verify.update(Buffer.from('CRX3 SignedData\x00', 'ascii'));
  verify.update(lenBuf);
  verify.update(signedHeaderData);
  verify.update(zip);
  const pubKey = crypto.createPublicKey({ key: publicKeyDer, format: 'der', type: 'spki' });
  assert.equal(verify.verify(pubKey, signature), true);
});

test('installer.nsh includes browser extension install, silent upgrade, and uninstall hooks', () => {
  const nsh = fs.readFileSync(path.join(ROOT_DIR, 'desktop', 'installer.nsh'), 'utf8');
  assert.match(nsh, /install-extension\.ps1".*-Action Install/);
  assert.match(nsh, /install-extension\.ps1".*-Action Update.*-Silent/);
  assert.match(nsh, /install-extension\.ps1".*-Action Uninstall.*-Silent/);
});

test('install-extension.ps1 reports valid JSON status on Windows', { skip: process.platform !== 'win32' }, () => {
  const scriptPath = path.join(ROOT_DIR, 'desktop', 'install-extension.ps1');
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Action', 'Status', '-Json'],
    { encoding: 'utf8', timeout: 15000 }
  );
  const parsed = JSON.parse(out.trim().split(/\r?\n/).pop());
  assert.equal(parsed.ok, true);
  assert.ok(typeof parsed.extensionDir === 'string' && parsed.extensionDir.length > 0);
  assert.ok(Array.isArray(parsed.browsers));
});
