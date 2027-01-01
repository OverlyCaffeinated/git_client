#!/usr/bin/env node
/**
 * GIT-108: keep the Tauri desktop icon set in sync with the VS Code extension
 * logo (`vscode-ext/icon.png`), which is the canonical source artwork.
 *
 * Pure Node (no native image tooling): decodes the 8-bit RGBA source PNG,
 * resizes it with premultiplied-alpha box averaging (downscale) or bilinear
 * interpolation (upscale), and writes the PNG, ICO and ICNS containers Tauri
 * expects.
 *
 * Usage:
 *   node scripts/sync-app-icon.mjs          # regenerate src-tauri/icons/*
 *   node scripts/sync-app-icon.mjs --check  # verify decoded pixels + container structure
 *
 * `--check` deliberately compares decoded pixels and container framing rather
 * than raw deflate bytes: compressed PNG output is not byte-identical across
 * Node/zlib builds (e.g. macOS vs. Nix / system zlib).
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

/** Decode a non-interlaced 8-bit square RGBA PNG into { width, height, pixels }. */
function decodeRgbaPng(buffer, label = 'PNG') {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`${label}: not a PNG`);
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  const idat = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (offset + 12 + length > buffer.length) {
      throw new Error(`${label}: truncated ${type} chunk`);
    }
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      if (length !== 13) throw new Error(`${label}: invalid IHDR length`);
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (
        width <= 0 ||
        height <= 0 ||
        width !== height ||
        data[8] !== 8 ||
        data[9] !== 6 ||
        data[10] !== 0 ||
        data[11] !== 0 ||
        data[12] !== 0
      ) {
        throw new Error(`${label}: expected a square, non-interlaced 8-bit RGBA PNG`);
      }
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  if (!sawIhdr || idat.length === 0 || offset + 12 > buffer.length) {
    throw new Error(`${label}: missing IHDR, IDAT or IEND chunk`);
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  if (raw.length !== height * (stride + 1)) {
    throw new Error(`${label}: unexpected decompressed scanline length`);
  }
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
          throw new Error(`${label}: unsupported PNG filter ${filter}`);
      }
      pixels[rowStart + x] = result & 0xff;
    }
  }
  return { width, height, pixels };
}

/** Resize premultiplied RGBA with box averaging (down) or bilinear (up). */
function resizeRgba(source, targetSize) {
  const { width, height, pixels } = source;
  const out = Buffer.alloc(targetSize * targetSize * 4);
  const scale = width / targetSize;
  const premulAt = (x, y, channel) => {
    const src = (y * width + x) * 4;
    // Alpha is not premultiplied; only RGB channels are scaled by alpha.
    return channel === 3 ? pixels[src + 3] : pixels[src + channel] * pixels[src + 3];
  };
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
            const alpha = pixels[src + 3];
            r += pixels[src] * alpha;
            g += pixels[src + 1] * alpha;
            b += pixels[src + 2] * alpha;
            a += alpha;
          }
        }
        out[dst + 3] = Math.round(a / count);
        if (a > 0) {
          out[dst] = Math.min(255, Math.round(r / a));
          out[dst + 1] = Math.min(255, Math.round(g / a));
          out[dst + 2] = Math.min(255, Math.round(b / a));
        }
      } else {
        const fx = (x + 0.5) * scale - 0.5;
        const fy = (y + 0.5) * scale - 0.5;
        const x0 = Math.max(0, Math.min(width - 1, Math.floor(fx)));
        const y0 = Math.max(0, Math.min(height - 1, Math.floor(fy)));
        const x1 = Math.min(width - 1, x0 + 1);
        const y1 = Math.min(height - 1, y0 + 1);
        const dx = Math.max(0, Math.min(1, fx - x0));
        const dy = Math.max(0, Math.min(1, fy - y0));
        const channels = [0, 1, 2, 3].map((c) => {
          const top = premulAt(x0, y0, c) * (1 - dx) + premulAt(x1, y0, c) * dx;
          const bottom = premulAt(x0, y1, c) * (1 - dx) + premulAt(x1, y1, c) * dx;
          return top * (1 - dy) + bottom * dy;
        });
        const alpha = Math.round(channels[3]);
        out[dst + 3] = alpha;
        for (let c = 0; c < 3; c += 1) {
          out[dst + c] = alpha > 0 ? Math.min(255, Math.round(channels[c] / channels[3])) : 0;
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

function assertSamePixels(actual, size, expectedPixels, label) {
  const decoded = decodeRgbaPng(actual, label);
  if (
    decoded.width !== size ||
    decoded.height !== size ||
    !decoded.pixels.equals(expectedPixels)
  ) {
    throw new Error(`${label}: decoded pixels differ from vscode-ext/icon.png`);
  }
}

function checkIco(buffer, entries, label) {
  if (buffer.length < 6 || buffer.readUInt16LE(0) !== 0 || buffer.readUInt16LE(2) !== 1) {
    throw new Error(`${label}: invalid ICONDIR header`);
  }
  const count = buffer.readUInt16LE(4);
  if (count !== entries.length) {
    throw new Error(`${label}: expected ${entries.length} ICO entries, found ${count}`);
  }
  let offset = 6 + count * 16;
  for (let i = 0; i < count; i += 1) {
    const base = 6 + i * 16;
    const dim = entries[i].size >= 256 ? 0 : entries[i].size;
    if (
      buffer[base] !== dim ||
      buffer[base + 1] !== dim ||
      buffer[base + 2] !== 0 ||
      buffer[base + 3] !== 0 ||
      buffer.readUInt16LE(base + 4) !== 1 ||
      buffer.readUInt16LE(base + 6) !== 32
    ) {
      throw new Error(`${label}: invalid ICONDIRENTRY ${i}`);
    }
    const length = buffer.readUInt32LE(base + 8);
    const imageOffset = buffer.readUInt32LE(base + 12);
    if (imageOffset !== offset || imageOffset + length > buffer.length) {
      throw new Error(`${label}: invalid ICO entry offset/length ${i}`);
    }
    assertSamePixels(
      buffer.subarray(imageOffset, imageOffset + length),
      entries[i].size,
      entries[i].pixels,
      `${label} entry ${i}`,
    );
    offset += length;
  }
  if (offset !== buffer.length) throw new Error(`${label}: trailing ICO bytes`);
}

function checkIcns(buffer, entries, label) {
  if (
    buffer.length < 8 ||
    buffer.toString('ascii', 0, 4) !== 'icns' ||
    buffer.readUInt32BE(4) !== buffer.length
  ) {
    throw new Error(`${label}: invalid icns header`);
  }
  let offset = 8;
  for (const entry of entries) {
    if (offset + 8 > buffer.length) throw new Error(`${label}: truncated chunk list`);
    const type = buffer.toString('ascii', offset, offset + 4);
    const length = buffer.readUInt32BE(offset + 4);
    if (type !== entry.type || length < 8 || offset + length > buffer.length) {
      throw new Error(`${label}: unexpected chunk ${type} or invalid length`);
    }
    assertSamePixels(
      buffer.subarray(offset + 8, offset + length),
      entry.size,
      entry.pixels,
      `${label}/${type}`,
    );
    offset += length;
  }
  if (offset !== buffer.length) throw new Error(`${label}: trailing ICNS bytes`);
}

const source = decodeRgbaPng(readFileSync(SOURCE), SOURCE);
const pixelCache = new Map();
const pngCache = new Map();
function pixelsAt(size) {
  if (!pixelCache.has(size)) pixelCache.set(size, resizeRgba(source, size));
  return pixelCache.get(size);
}
function pngAt(size) {
  if (!pngCache.has(size)) pngCache.set(size, encodeRgbaPng(size, pixelsAt(size)));
  return pngCache.get(size);
}

const icoEntries = [
  { size: 32, pixels: pixelsAt(32) },
  { size: 256, pixels: pixelsAt(256) },
];
const icnsEntries = [
  ['icp4', 16],
  ['ic11', 32],
  ['icp5', 32],
  ['ic12', 64],
  ['icp6', 64],
  ['ic07', 128],
  ['ic08', 256],
  ['ic13', 256],
  ['ic09', 512],
  ['ic14', 512],
  ['ic10', 1024],
].map(([type, size]) => ({ type, size, pixels: pixelsAt(size) }));

const outputs = new Map([
  ['32x32.png', { bytes: pngAt(32), verify: (buf) => assertSamePixels(buf, 32, pixelsAt(32), '32x32.png') }],
  ['128x128.png', { bytes: pngAt(128), verify: (buf) => assertSamePixels(buf, 128, pixelsAt(128), '128x128.png') }],
  ['128x128@2x.png', { bytes: pngAt(256), verify: (buf) => assertSamePixels(buf, 256, pixelsAt(256), '128x128@2x.png') }],
  ['icon.ico', {
    bytes: buildIco(icoEntries.map((entry, i) => ({ size: entry.size, png: pngAt(entry.size) }))),
    verify: (buf) => checkIco(buf, icoEntries, 'icon.ico'),
  }],
  ['icon.icns', {
    bytes: buildIcns(icnsEntries.map((entry) => [entry.type, pngAt(entry.size)])),
    verify: (buf) => checkIcns(buf, icnsEntries, 'icon.icns'),
  }],
]);

const check = process.argv.includes('--check');
let outOfSync = false;
for (const [name, entry] of outputs) {
  const target = join(ICON_DIR, name);
  if (check) {
    let actual;
    try {
      actual = readFileSync(target);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        console.error(`missing: src-tauri/icons/${name}`);
        outOfSync = true;
        continue;
      }
      throw error;
    }
    try {
      entry.verify(actual);
    } catch (error) {
      console.error(`out of sync: src-tauri/icons/${name} (${error.message})`);
      outOfSync = true;
    }
  } else {
    writeFileSync(target, entry.bytes);
    console.log(`wrote src-tauri/icons/${name} (${entry.bytes.length} bytes)`);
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
