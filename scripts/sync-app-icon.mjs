#!/usr/bin/env node
/**
 * GIT-108: keep the Tauri desktop icon set in sync with the VS Code extension
 * logo (`vscode-ext/icon.png`), which is the canonical source artwork.
 *
 * Pure Node (no native image tooling): decodes the 8-bit RGBA source PNG,
 * resizes it with box averaging (downscale) or bilinear interpolation
 * (upscale), and writes the PNG, ICO and ICNS containers Tauri expects.
 *
 * Usage:
 *   node scripts/sync-app-icon.mjs          # regenerate src-tauri/icons/*
 *   node scripts/sync-app-icon.mjs --check  # fail if icons are out of sync
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(ROOT, 'vscode-ext/icon.png');
const ICON_DIR = join(ROOT, 'src-tauri/icons');
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])), 0);
  return Buffer.concat([header, data, crc]);
}

/** Decode a non-interlaced 8-bit RGBA PNG into { width, height, pixels }. */
function decodeRgbaPng(buffer) {
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Source icon is not a PNG');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const bitDepth = data[8];
      const colorType = data[9];
      const interlace = data[12];
      if (bitDepth !== 8 || colorType !== 6 || interlace !== 0) {
        throw new Error('Source icon must be a non-interlaced 8-bit RGBA PNG');
      }
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const pixels = Buffer.alloc(stride * height);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const rowStart = y * stride;
    const rawStart = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[rawStart + x];
      const left = x >= 4 ? pixels[rowStart + x - 4] : 0;
      const up = y > 0 ? pixels[rowStart - stride + x] : 0;
      const upLeft = y > 0 && x >= 4 ? pixels[rowStart - stride + x - 4] : 0;
      let result;
      switch (filter) {
        case 0:
          result = value;
          break;
        case 1:
          result = value + left;
          break;
        case 2:
          result = value + up;
          break;
        case 3:
          result = value + ((left + up) >> 1);
          break;
        case 4:
          result = value + paeth(left, up, upLeft);
          break;
        default:
          throw new Error(`Unsupported PNG filter ${filter}`);
      }
      pixels[rowStart + x] = result & 0xff;
    }
  }
  return { width, height, pixels };
}

/** Resize RGBA pixels with area averaging for downscales, bilinear for upscales. */
function resizeRgba(source, targetSize) {
  const { width, height, pixels } = source;
  const out = Buffer.alloc(targetSize * targetSize * 4);
  const scale = width / targetSize;
  for (let y = 0; y < targetSize; y += 1) {
    for (let x = 0; x < targetSize; x += 1) {
      const dst = (y * targetSize + x) * 4;
      if (scale >= 1) {
        const x0 = Math.floor(x * scale);
        const y0 = Math.floor(y * scale);
        const x1 = Math.min(width, Math.ceil((x + 1) * scale));
        const y1 = Math.min(height, Math.ceil((y + 1) * scale));
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        const count = (x1 - x0) * (y1 - y0);
        for (let sy = y0; sy < y1; sy += 1) {
          for (let sx = x0; sx < x1; sx += 1) {
            const src = (sy * width + sx) * 4;
            r += pixels[src];
            g += pixels[src + 1];
            b += pixels[src + 2];
            a += pixels[src + 3];
          }
        }
        out[dst] = Math.round(r / count);
        out[dst + 1] = Math.round(g / count);
        out[dst + 2] = Math.round(b / count);
        out[dst + 3] = Math.round(a / count);
      } else {
        const fx = (x + 0.5) * scale - 0.5;
        const fy = (y + 0.5) * scale - 0.5;
        const x0 = Math.max(0, Math.min(width - 1, Math.floor(fx)));
        const y0 = Math.max(0, Math.min(height - 1, Math.floor(fy)));
        const x1 = Math.min(width - 1, x0 + 1);
        const y1 = Math.min(height - 1, y0 + 1);
        const dx = Math.max(0, Math.min(1, fx - x0));
        const dy = Math.max(0, Math.min(1, fy - y0));
        for (let c = 0; c < 4; c += 1) {
          const top = pixels[(y0 * width + x0) * 4 + c] * (1 - dx) +
            pixels[(y0 * width + x1) * 4 + c] * dx;
          const bottom = pixels[(y1 * width + x0) * 4 + c] * (1 - dx) +
            pixels[(y1 * width + x1) * 4 + c] * dx;
          out[dst + c] = Math.round(top * (1 - dy) + bottom * dy);
        }
      }
    }
  }
  return out;
}

function encodeRgbaPng(size, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = size * 4;
  const raw = Buffer.alloc(size * (stride + 1));
  for (let y = 0; y < size; y += 1) {
    // Filter type 0 (None) for every row.
    raw[y * (stride + 1)] = 0;
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** PNG-compressed ICO containing the 32px and 256px icon entries. */
function buildIco(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6 + count * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(count, 4);
  let offset = header.length;
  for (let i = 0; i < count; i += 1) {
    const { size, png } = entries[i];
    const base = 6 + i * 16;
    header[base] = size >= 256 ? 0 : size;
    header[base + 1] = size >= 256 ? 0 : size;
    header.writeUInt16LE(1, base + 4); // color planes
    header.writeUInt16LE(32, base + 6); // bits per pixel
    header.writeUInt32LE(png.length, base + 8);
    header.writeUInt32LE(offset, base + 12);
    offset += png.length;
  }
  return Buffer.concat([header, ...entries.map((entry) => entry.png)]);
}

/** ICNS container with standard 16..1024px PNG chunks. */
function buildIcns(entries) {
  const chunks = entries.map(([type, png]) => {
    const header = Buffer.alloc(8);
    header.write(type, 0, 4, 'ascii');
    header.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([header, png]);
  });
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 4, 'ascii');
  header.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([header, body]);
}

const source = decodeRgbaPng(readFileSync(SOURCE));
const cache = new Map();
function pngAt(size) {
  if (!cache.has(size)) cache.set(size, encodeRgbaPng(size, resizeRgba(source, size)));
  return cache.get(size);
}

const outputs = new Map([
  ['32x32.png', pngAt(32)],
  ['128x128.png', pngAt(128)],
  ['128x128@2x.png', pngAt(256)],
  ['icon.ico', buildIco([
    { size: 32, png: pngAt(32) },
    { size: 256, png: pngAt(256) },
  ])],
  ['icon.icns', buildIcns([
    ['icp4', pngAt(16)],
    ['ic11', pngAt(32)],
    ['icp5', pngAt(32)],
    ['ic12', pngAt(64)],
    ['icp6', pngAt(64)],
    ['ic07', pngAt(128)],
    ['ic08', pngAt(256)],
    ['ic13', pngAt(256)],
    ['ic09', pngAt(512)],
    ['ic14', pngAt(512)],
    ['ic10', pngAt(1024)],
  ])],
]);

const check = process.argv.includes('--check');
let outOfSync = false;
for (const [name, expected] of outputs) {
  const target = join(ICON_DIR, name);
  if (check) {
    const actual = readFileSync(target);
    if (!actual.equals(expected)) {
      console.error(`out of sync: src-tauri/icons/${name}`);
      outOfSync = true;
    }
  } else {
    writeFileSync(target, expected);
    console.log(`wrote src-tauri/icons/${name} (${expected.length} bytes)`);
  }
}
if (check) {
  if (outOfSync) {
    console.error('Run "node scripts/sync-app-icon.mjs" to regenerate desktop icons from vscode-ext/icon.png.');
    process.exitCode = 1;
  } else {
    console.log('desktop icons match vscode-ext/icon.png');
  }
}
