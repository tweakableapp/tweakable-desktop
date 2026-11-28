// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mac-icns.mjs - the Kit's macOS icon (build/icon.icns: the app bundle's icon
// and the DMG's volume icon), built from the full-bleed brand PNG with the
// macOS-native sips + iconutil.
//
// macOS icons are drawn with the icon body at 824 px of a 1024 px slot, on a
// transparent margin (Apple's icon grid - src/mac-icon-grid.ts lays the apps'
// icons out the same way); the brand PNG is full-bleed, so it is first scaled
// to that share and padded back to its size with transparent pixels, or the
// Kit would look bigger than its Dock / Finder neighbours. Only the .icns:
// the Linux / Windows installers keep the full-bleed PNG.
//==============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The share of the icon slot the art spans (Apple's icon grid).
 */
const MAC_ICON_CONTENT_RATIO = 824 / 1024;

/**
 * The iconset entries, by pixel size. The brand PNG is 512 px, so the set
 * stops at 512 (no 1024 @2x).
 */
const ICONSET_SIZES = [
  [16, 'icon_16x16.png'],
  [32, 'icon_16x16@2x.png'],
  [32, 'icon_32x32.png'],
  [64, 'icon_32x32@2x.png'],
  [128, 'icon_128x128.png'],
  [256, 'icon_128x128@2x.png'],
  [256, 'icon_256x256.png'],
  [512, 'icon_256x256@2x.png'],
  [512, 'icon_512x512.png'],
];

/**
 * This file's path: build-core.mjs rebuilds the .icns when it is newer than
 * the icon (a change of recipe).
 */
export const MAC_ICNS_RECIPE = fileURLToPath(import.meta.url);

/**
 * Build `icns` from the full-bleed square PNG `srcPng` (see the file header),
 * in a work folder beside it that is removed afterwards. Throws when a tool
 * fails (the callers treat the icon as best-effort).
 */
export function buildKitIcns(srcPng, icns) {
  const work = `${icns}.work`;
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(path.join(work, 'icon.iconset'), { recursive: true });
  try {
    const sips = (...args) => execFileSync('sips', args, { stdio: 'ignore' });
    const out = execFileSync('sips', ['-g', 'pixelWidth', srcPng], { encoding: 'utf8' });
    const side = Number(/pixelWidth:\s*(\d+)/.exec(out)?.[1]);
    if (!side) throw new Error(`cannot read the size of ${srcPng}`);
    const body = Math.round(side * MAC_ICON_CONTENT_RATIO);
    const scaled = path.join(work, 'scaled.png');
    const grid = path.join(work, 'grid.png');
    sips('-z', String(body), String(body), srcPng, '--out', scaled);
    sips('--padToHeightWidth', String(side), String(side), scaled, '--out', grid);
    for (const [px, name] of ICONSET_SIZES) {
      sips('-z', String(px), String(px), grid, '--out', path.join(work, 'icon.iconset', name));
    }
    fs.mkdirSync(path.dirname(icns), { recursive: true });
    execFileSync('iconutil', ['-c', 'icns', path.join(work, 'icon.iconset'), '-o', icns], {
      stdio: 'inherit',
    });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
