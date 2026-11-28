// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mac-icon-grid.ts - lay an app icon out on Apple's icon grid, for the macOS
// Dock icon (app.dock.setIcon) and the `.icns` of an app's ~/Applications
// wrapper.
//
// macOS icons are drawn with the icon body at 824 px of a 1024 px slot, on a
// transparent margin; the Dock, Finder and Launchpad show the whole slot. An
// icon drawn full-bleed therefore looks bigger than its neighbours, and one
// that already has a margin of its own (our apps' taskbar-icon.png: the tile
// at 87 % of its canvas) must not be padded a second time. So the art is first
// trimmed to its bounding box (every pixel that is not fully transparent),
// then centred at MAC_ICON_CONTENT_RATIO of a transparent square - whatever
// margin the source has.
//
// Pure (no Electron): it works on a raw 4-bytes-per-pixel bitmap, as
// nativeImage.toBitmap() returns it. Alpha is byte 3 in both BGRA and RGBA and
// the rest is pure byte-relocation, so it is independent of the platform's
// byte order.
//==============================================================================

/**
 * The share of the icon slot the art spans on its longest side (Apple's icon
 * grid: an 824 px body in a 1024 px slot).
 */
export const MAC_ICON_CONTENT_RATIO = 824 / 1024;

/**
 * A square bitmap (4 bytes per pixel, the source's byte order) and its side.
 */
export interface MacIconGridBitmap {
  /**
   * The pixels, row by row.
   */
  bitmap: Buffer;
  /**
   * The width = the height, in pixels.
   */
  size: number;
}

/**
 * Lay the art of a `width` x `height` bitmap out on Apple's icon grid (see the
 * file header). Returns null when there is nothing to lay out: a size that
 * does not match the bitmap, or an image with no visible pixel - the caller
 * then keeps its image as it is.
 */
export function layOutOnMacIconGrid(
  src: Uint8Array,
  width: number,
  height: number,
): MacIconGridBitmap | null {
  if (!width || !height || src.length !== width * height * 4) return null;

  // The art's bounding box.
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (src[(y * width + x) * 4 + 3] === 0) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < 0) return null;

  const artW = right - left + 1;
  const artH = bottom - top + 1;
  const size = Math.round(Math.max(artW, artH) / MAC_ICON_CONTENT_RATIO);
  const offX = Math.floor((size - artW) / 2);
  const offY = Math.floor((size - artH) / 2);
  const bitmap = Buffer.alloc(size * size * 4); // zero-filled = fully transparent
  const from = Buffer.from(src.buffer, src.byteOffset, src.byteLength);
  for (let y = 0; y < artH; y++) {
    const start = ((y + top) * width + left) * 4;
    from.copy(bitmap, ((y + offY) * size + offX) * 4, start, start + artW * 4);
  }
  return { bitmap, size };
}
