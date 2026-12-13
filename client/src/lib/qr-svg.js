// Compact ISO-18004 QR Code (Byte mode, ECC Level L, Versions 1..10) SVG generator.
// Zero external dependencies — generates crisp, scannable QR SVGs for Party TV & Phone Pairing.

const VERSION_SPEC = [
  null,
  { v: 1, total: 26, ecPerBlock: 7, blocks: [19], align: [] },
  { v: 2, total: 44, ecPerBlock: 10, blocks: [34], align: [6, 18] },
  { v: 3, total: 70, ecPerBlock: 15, blocks: [55], align: [6, 22] },
  { v: 4, total: 100, ecPerBlock: 20, blocks: [80], align: [6, 26] },
  { v: 5, total: 134, ecPerBlock: 26, blocks: [108], align: [6, 30] },
  { v: 6, total: 172, ecPerBlock: 18, blocks: [68, 68], align: [6, 34] },
  { v: 7, total: 196, ecPerBlock: 20, blocks: [78, 78], align: [6, 22, 38] },
  { v: 8, total: 242, ecPerBlock: 24, blocks: [97, 97], align: [6, 24, 42] },
  { v: 9, total: 292, ecPerBlock: 30, blocks: [116, 116], align: [6, 26, 46] },
  { v: 10, total: 346, ecPerBlock: 18, blocks: [68, 68, 69, 69], align: [6, 28, 50] },
];

// GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const rem = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) {
        rem[i] ^= gfMul(gen[i + 1], factor);
      }
    }
  }
  return rem;
}

function formatBits(mask) {
  const data = (0b01 << 3) | (mask & 7); // ECC Level L = 01
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(v) {
  let rem = v << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (v << 12) | rem;
}

function maskCondition(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let spec = null;
  for (let v = 1; v < VERSION_SPEC.length; v++) {
    const s = VERSION_SPEC[v];
    const dataCap = s.blocks.reduce((a, b) => a + b, 0);
    const overhead = v <= 9 ? 2 : 3; // 4-bit mode + 8/16-bit len + 4-bit term fits within 2/3 bytes
    if (bytes.length + overhead <= dataCap) {
      spec = s;
      break;
    }
  }
  if (!spec) {
    throw new Error('Text too long for QR code');
  }

  const dataCap = spec.blocks.reduce((a, b) => a + b, 0);
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, spec.v <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = dataCap * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }
  let padIdx = 0;
  while (codewords.length < dataCap) {
    codewords.push(padIdx % 2 === 0 ? 0xec : 0x11);
    padIdx++;
  }

  // Split into RS blocks & interleave
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const bLen of spec.blocks) {
    const block = codewords.slice(offset, offset + bLen);
    offset += bLen;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, spec.ecPerBlock));
  }
  const finalBytes = [];
  const maxBlockLen = Math.max(...spec.blocks);
  for (let i = 0; i < maxBlockLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) finalBytes.push(blk[i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) finalBytes.push(ec[i]);
  }

  // Build matrix & function pattern mask
  const size = 17 + 4 * spec.v;
  const grid = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, val) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    grid[r][c] = val ? 1 : 0;
    isFunc[r][c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const on =
          dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(r, c, on);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const alignCoords = spec.align;
  for (const r of alignCoords) {
    for (const c of alignCoords) {
      if (isFunc[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const on = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(r + dr, c + dc, on);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i <= 8; i++) {
    setFunc(8, i, 0);
    setFunc(i, 8, 0);
  }
  for (let i = size - 8; i < size; i++) {
    setFunc(8, i, 0);
    setFunc(i, 8, 0);
  }
  setFunc(size - 8, 8, 1);

  // Version info for v >= 7
  if (spec.v >= 7) {
    const vb = versionBits(spec.v);
    for (let i = 0; i < 18; i++) {
      const bit = (vb >> i) & 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits in zig-zag columns
  let bitIdx = 0;
  const totalBits = finalBytes.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (finalBytes[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        grid[r][c] = bit;
      }
    }
  }

  // Pick lowest-penalty mask (0..7)
  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;

  for (let mask = 0; mask < 8; mask++) {
    const mGrid = grid.map((row, r) => {
      const copy = new Uint8Array(row);
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && maskCondition(mask, r, c)) {
          copy[c] ^= 1;
        }
      }
      return copy;
    });

    // Write format info
    const fb = formatBits(mask);
    for (let i = 0; i <= 5; i++) mGrid[8][i] = (fb >> (14 - i)) & 1;
    mGrid[8][7] = (fb >> 8) & 1;
    mGrid[8][8] = (fb >> 7) & 1;
    mGrid[7][8] = (fb >> 6) & 1;
    for (let i = 9; i < 15; i++) mGrid[14 - i][8] = (fb >> (14 - i)) & 1;
    for (let i = 0; i < 8; i++) mGrid[8][size - 1 - i] = (fb >> i) & 1;
    for (let i = 8; i < 15; i++) mGrid[size - 15 + i][8] = (fb >> i) & 1;
    mGrid[size - 8][8] = 1;

    // Lightweight penalty score (runs + 2x2 blocks + balance)
    let score = 0;
    let dark = 0;
    for (let r = 0; r < size; r++) {
      let runLen = 1;
      for (let c = 0; c < size; c++) {
        dark += mGrid[r][c];
        if (c > 0 && mGrid[r][c] === mGrid[r][c - 1]) {
          runLen++;
          if (runLen === 5) score += 3;
          else if (runLen > 5) score += 1;
        } else {
          runLen = 1;
        }
        if (r > 0 && c > 0) {
          const v = mGrid[r][c];
          if (v === mGrid[r - 1][c] && v === mGrid[r][c - 1] && v === mGrid[r - 1][c - 1]) {
            score += 3;
          }
        }
      }
    }
    const ratio = Math.abs((dark * 100) / (size * size) - 50);
    score += Math.floor(ratio / 5) * 10;
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestGrid = mGrid;
    }
  }

  return { size, version: spec.v, mask: bestMask, modules: bestGrid };
}

export function qrToSvgDataUri(text, { fg = '#120814', bg = '#ffffff', quiet = 3 } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const full = size + quiet * 2;
  const parts = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges"><rect width="${full}" height="${full}" fill="${bg}"/><path d="${parts.join('')}" fill="${fg}"/></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}
