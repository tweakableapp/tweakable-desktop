// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// make-win-installer-sidebar.mjs - generate the Windows installer's sidebar:
// the image on the left of the NSIS Welcome + Finish pages (installer and
// uninstaller), electron-builder's `nsis.installerSidebar`. Without it the
// wizard shows NSIS's stock blue picture (a laptop + a download arrow), the one
// unbranded part of the install.
//
// The look: the .dmg window's warm near-white gradient
// (make-dmg-background.mjs) with the Tweakable mark drawn LARGE as a faint
// thin ink outline (like the website's Quick Start hero icon): the face in
// view, the back of the head and the neck running off the right and bottom
// edges. The head + gear polygons and the hub circle come from
// assets/tweakable-icon.svg (the splash takes its paths from there too). Pure
// Node (no image deps): it measures each pixel's distance to the outline for
// an anti-aliased line, and encodes the 24-bit BMP NSIS needs, at MUI2's
// sidebar size (164x314). The output is deterministic:
// test/win-installer-sidebar.test.ts redraws it and fails when the committed
// assets/win-installer-sidebar.bmp is stale (e.g. a new icon). Regenerate with:
//   node tools/kit-packaging/make-win-installer-sidebar.mjs
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE_ROOT = path.resolve(HERE, '..', '..');

/**
 * The icon whose mark is drawn on the sidebar.
 */
export const SIDEBAR_ICON = path.join(CORE_ROOT, 'assets', 'tweakable-icon.svg');

/**
 * The generated sidebar, referenced by templates/electron-builder.win.yml.tmpl.
 */
export const SIDEBAR_BMP = path.join(CORE_ROOT, 'assets', 'win-installer-sidebar.bmp');

/**
 * MUI2's Welcome / Finish page bitmap size.
 */
export const SIDEBAR_WIDTH = 164;

/**
 * MUI2's Welcome / Finish page bitmap height.
 */
export const SIDEBAR_HEIGHT = 314;

/**
 * Where the mark sits: px per icon unit, and the px position of the mark's
 * bounding box top-left (the face 10 px from the left edge, the head running
 * off the right and bottom edges).
 */
const MARK = { scale: 10, left: 10, top: 96 };

/**
 * The outline: ink at 9 % opacity, 1.8 px wide.
 */
const LINE = { color: [0x22, 0x1f, 0x1a], opacity: 0.09, width: 1.8 };

/**
 * The gradient, top to bottom: make-dmg-background.mjs's colors.
 */
const TOP = [0xfb, 0xf8, 0xf6];
const BOTTOM = [0xef, 0xe8, 0xe2];

/**
 * Reads the mark from the icon SVG: its <path> polygons (straight segments
 * only, M / L / Z - the icon's paths are generated that way) and its hub
 * <circle>, in the icon's own units.
 * @param {string} svg
 */
export function readMark(svg) {
  const polygons = [];
  for (const [, d] of svg.matchAll(/<path d="([^"]+)"/g)) {
    if (/[^MLZ\d.\s-]/.test(d)) throw new Error('the icon paths must use M / L / Z only');
    for (const sub of d.split('M').filter((s) => s.trim())) {
      const points = [...sub.matchAll(/(-?[\d.]+)[ ,](-?[\d.]+)/g)].map((m) => [+m[1], +m[2]]);
      if (points.length > 1) polygons.push(points);
    }
  }
  const hub = svg.match(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/);
  if (!polygons.length || !hub) throw new Error('no mark paths + hub circle in the icon SVG');
  return { polygons, hub: { x: +hub[1], y: +hub[2], r: +hub[3] } };
}

/**
 * The distance from (px, py) to the segment (ax, ay) - (bx, by).
 */
function segmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

/**
 * Draws the sidebar from the icon SVG's text and returns the 24-bit BMP.
 * @param {string} iconSvg
 */
export function renderSidebarBmp(iconSvg) {
  const W = SIDEBAR_WIDTH;
  const H = SIDEBAR_HEIGHT;
  const rgb = new Float64Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1);
    for (let x = 0; x < W; x++) {
      for (let c = 0; c < 3; c++) rgb[(y * W + x) * 3 + c] = TOP[c] + (BOTTOM[c] - TOP[c]) * t;
    }
  }

  // The mark in sidebar px: every polygon edge as a segment, the hub as a
  // ring.
  const { polygons, hub } = readMark(iconSvg);
  const all = polygons.flat();
  const minX = Math.min(...all.map((p) => p[0]));
  const minY = Math.min(...all.map((p) => p[1]));
  const toX = (x) => (x - minX) * MARK.scale + MARK.left;
  const toY = (y) => (y - minY) * MARK.scale + MARK.top;
  const segments = [];
  for (const points of polygons) {
    for (let k = 0; k < points.length; k++) {
      const [ax, ay] = points[k];
      const [bx, by] = points[(k + 1) % points.length];
      segments.push([toX(ax), toY(ay), toX(bx), toY(by)]);
    }
  }
  const hubX = toX(hub.x);
  const hubY = toY(hub.y);
  const hubR = hub.r * MARK.scale;

  // Each pixel: its distance to the nearest outline, a 1 px soft edge.
  const half = LINE.width / 2;
  const reach = half + 1;
  for (let y = 0; y < H; y++) {
    const py = y + 0.5;
    for (let x = 0; x < W; x++) {
      const px = x + 0.5;
      let d = Math.abs(Math.hypot(px - hubX, py - hubY) - hubR);
      for (const [ax, ay, bx, by] of segments) {
        if (px < Math.min(ax, bx) - reach || px > Math.max(ax, bx) + reach) continue;
        if (py < Math.min(ay, by) - reach || py > Math.max(ay, by) + reach) continue;
        d = Math.min(d, segmentDistance(px, py, ax, ay, bx, by));
      }
      const alpha = Math.max(0, Math.min(1, half - d + 0.5)) * LINE.opacity;
      if (alpha === 0) continue;
      const i = (y * W + x) * 3;
      for (let c = 0; c < 3; c++) rgb[i + c] = LINE.color[c] * alpha + rgb[i + c] * (1 - alpha);
    }
  }

  // BMP: BITMAPFILEHEADER + BITMAPINFOHEADER, then bottom-up BGR rows padded
  // to 4 bytes.
  const rowSize = Math.ceil((W * 3) / 4) * 4;
  const headerSize = 14 + 40;
  const bmp = Buffer.alloc(headerSize + rowSize * H);
  bmp.write('BM', 0, 'ascii');
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(headerSize, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(W, 18);
  bmp.writeInt32LE(H, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.writeUInt32LE(rowSize * H, 34);
  // 72 dpi, in pixels per meter.
  bmp.writeInt32LE(2835, 38);
  bmp.writeInt32LE(2835, 42);
  for (let y = 0; y < H; y++) {
    const row = headerSize + (H - 1 - y) * rowSize;
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      for (let c = 0; c < 3; c++) {
        bmp[row + x * 3 + 2 - c] = Math.max(0, Math.min(255, Math.round(rgb[i + c])));
      }
    }
  }
  return bmp;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const bmp = renderSidebarBmp(fs.readFileSync(SIDEBAR_ICON, 'utf8'));
  fs.writeFileSync(SIDEBAR_BMP, bmp);
  console.log(
    `[win-sidebar] wrote ${SIDEBAR_BMP} (${SIDEBAR_WIDTH}x${SIDEBAR_HEIGHT}, ${bmp.length} bytes)`,
  );
}
