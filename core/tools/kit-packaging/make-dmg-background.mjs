// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// make-dmg-background.mjs - generate the .dmg install-window background (a soft
// branded canvas with a right-pointing arrow from the app icon toward the
// Applications shortcut). Pure Node (no image deps): it draws an RGBA buffer
// and encodes a PNG with zlib. Run once to (re)generate
// assets/dmg-background.png; make-mac-dmg.mjs lays it into the image's
// .background/ and osascript sets it as the Finder background.
//
// The window content area is 660x400 with the app icon centered at x=160 and
// Applications at x=500 (see make-mac-dmg.mjs), so the arrow sits in the gap
// between them. Regenerate with:
//   node tools/kit-packaging/make-dmg-background.mjs
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..', '..', 'assets', 'dmg-background.png');

const W = 660;
const H = 400;
const buf = Buffer.alloc(W * H * 4);

function px(x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 4;
  // simple source-over alpha blend onto whatever is already there
  const ia = a / 255;
  buf[i] = Math.round(r * ia + buf[i] * (1 - ia));
  buf[i + 1] = Math.round(g * ia + buf[i + 1] * (1 - ia));
  buf[i + 2] = Math.round(b * ia + buf[i + 2] * (1 - ia));
  buf[i + 3] = 255;
}

// 1. Background: a soft vertical gradient, warm near-white top -> faint warm
//    grey bottom (complements the orange brand mark without competing with it).
for (let y = 0; y < H; y++) {
  const t = y / (H - 1);
  const r = Math.round(0xfb + (0xef - 0xfb) * t);
  const g = Math.round(0xf8 + (0xe8 - 0xf8) * t);
  const b = Math.round(0xf6 + (0xe2 - 0xf6) * t);
  for (let x = 0; x < W; x++) px(x, y, r, g, b);
}

/**
 * 2. A small right-pointing arrow in a dark neutral grey ("blackish"), centered
 *    vertically on the icon row (y=190) and horizontally in the gap between the
 *    two icons. Anti-aliased edges via coverage sampling so it does not look
 *    jagged.
 */
const CY = 190;
/**
 * dark neutral grey (#333), reads as blackish on the warm canvas
 */
const ARROW = [0x33, 0x33, 0x33];
/**
 * horizontal bar
 */
const shaft = { x0: 290, x1: 338, halfH: 5 };
/**
 * triangle, apex at x1
 */
const head = { x0: 338, x1: 372, halfBase: 15 };

function coverage(x, y) {
  // signed "inside-ness" sampled at the pixel center; returns 0..1 alpha for a
  // 1px soft edge.
  if (x >= shaft.x0 && x <= shaft.x1) {
    const d = shaft.halfH - Math.abs(y - CY);
    return Math.max(0, Math.min(1, d + 0.5));
  }
  if (x > head.x0 && x <= head.x1) {
    const halfAt = head.halfBase * ((head.x1 - x) / (head.x1 - head.x0));
    const d = halfAt - Math.abs(y - CY);
    return Math.max(0, Math.min(1, d + 0.5));
  }
  return 0;
}
for (let y = CY - head.halfBase - 2; y <= CY + head.halfBase + 2; y++) {
  for (let x = shaft.x0 - 2; x <= head.x1 + 2; x++) {
    const c = coverage(x, y);
    if (c > 0) px(x, y, ARROW[0], ARROW[1], ARROW[2], Math.round(c * 255));
  }
}

/**
 * --- Minimal PNG encoder (RGBA, no interlace). ---
 */
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(b) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // color type RGBA
/**
 * filter byte 0 per scanline
 */
const raw = Buffer.alloc(H * (W * 4 + 1));
for (let y = 0; y < H; y++) {
  raw[y * (W * 4 + 1)] = 0;
  buf.copy(raw, y * (W * 4 + 1) + 1, y * W * 4, (y + 1) * W * 4);
}
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
fs.writeFileSync(OUT, png);
console.log(`[dmg-bg] wrote ${OUT} (${W}x${H}, ${png.length} bytes)`);
