import { copyFileSync, cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { build as viteBuild } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const vendorDir = resolve(root, 'extension/vendor');
const iconsDir = resolve(root, 'extension/icons');

mkdirSync(vendorDir, { recursive: true });
mkdirSync(iconsDir, { recursive: true });

for (const file of ['pdf.min.mjs', 'pdf.worker.min.mjs']) {
  const src = resolve(root, 'node_modules/pdfjs-dist/legacy/build', file);
  const dst = resolve(vendorDir, file);
  copyFileSync(src, dst);
}

for (const assetDir of ['wasm', 'cmaps', 'standard_fonts', 'iccs']) {
  const src = resolve(root, 'node_modules/pdfjs-dist', assetDir);
  const dst = resolve(vendorDir, assetDir);
  mkdirSync(dst, { recursive: true });
  cpSync(src, dst, { recursive: true });
}

// Generate crisp PNG icons (document + highlight mark) without external image dependencies.
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const cx = size / 2;
  const cy = size / 2;
  const r = size * 0.46;
  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;

      // Rounded square background (#2563eb -> #1d4ed8)
      const pad = 0.08;
      const rad = 0.22;
      const dx = Math.max(0, Math.abs(nx - 0.5) - (0.5 - pad - rad));
      const dy = Math.max(0, Math.abs(ny - 0.5) - (0.5 - pad - rad));
      const inBg = dx * dx + dy * dy <= rad * rad;

      if (!inBg) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      // White page silhouette in center
      const inDoc = nx >= 0.27 && nx <= 0.73 && ny >= 0.20 && ny <= 0.80 && !(nx > 0.60 && ny < 0.33 && nx - 0.60 > ny - 0.20);
      // Yellow highlight bar inside document
      const inHighlight = nx >= 0.33 && nx <= 0.65 && ny >= 0.44 && ny <= 0.54;
      // Text lines
      const inLine1 = nx >= 0.33 && nx <= 0.56 && ny >= 0.33 && ny <= 0.37;
      const inLine2 = nx >= 0.33 && nx <= 0.65 && ny >= 0.61 && ny <= 0.65;
      const inLine3 = nx >= 0.33 && nx <= 0.55 && ny >= 0.69 && ny <= 0.73;

      if (inHighlight) {
        raw[px] = 250;
        raw[px + 1] = 204;
        raw[px + 2] = 21;
        raw[px + 3] = 255;
      } else if (inLine1 || inLine2 || inLine3) {
        raw[px] = 30;
        raw[px + 1] = 64;
        raw[px + 2] = 175;
        raw[px + 3] = 255;
      } else if (inDoc) {
        raw[px] = 255;
        raw[px + 1] = 255;
        raw[px + 2] = 255;
        raw[px + 3] = 255;
      } else {
        const t = Math.min(1, Math.max(0, (nx + ny) / 2));
        raw[px] = Math.round(37 - 8 * t);
        raw[px + 1] = Math.round(99 - 21 * t);
        raw[px + 2] = Math.round(235 - 19 * t);
        raw[px + 3] = 255;
      }
      void cx;
      void cy;
      void r;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

for (const size of [16, 48, 128]) {
  writeFileSync(resolve(iconsDir, `icon${size}.png`), makePng(size));
}

await viteBuild({ configFile: resolve(root, 'vite.extension.config.ts') });

console.log('Extension assets built into extension/vendor and extension/icons.');
