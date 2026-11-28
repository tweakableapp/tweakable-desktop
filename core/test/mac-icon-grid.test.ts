// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: laying an icon out on Apple's icon grid (mac-icon-grid.ts) -
// the art ends at the same share of the slot whatever margin the source has
// (none, or one of its own), centred, its pixels untouched, and an image
// with nothing to lay out is refused.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layOutOnMacIconGrid, MAC_ICON_CONTENT_RATIO } from '../src/mac-icon-grid';

/**
 * A `size` x `size` transparent bitmap with an opaque `art` x `art` square at
 * (`x`, `y`), each art pixel [x, y, 7, 255] so a test can tell where it came
 * from.
 */
function bitmapWithArt(size: number, art: number, x: number, y: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let j = y; j < y + art; j++) {
    for (let i = x; i < x + art; i++) {
      out.set([i, j, 7, 255], (j * size + i) * 4);
    }
  }
  return out;
}

/**
 * The bounding box of the visible pixels of a square bitmap.
 */
function visibleBox(bitmap: Uint8Array, size: number): { left: number; top: number; w: number } {
  let left = size;
  let top = size;
  let right = -1;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (bitmap[(y * size + x) * 4 + 3] === 0) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
    }
  }
  return { left, top, w: right - left + 1 };
}

test('a full-bleed icon and one with its own margin end at the same share of the slot', () => {
  const fullBleed = layOutOnMacIconGrid(bitmapWithArt(100, 100, 0, 0), 100, 100);
  const margined = layOutOnMacIconGrid(bitmapWithArt(115, 100, 7, 8), 115, 115);
  assert.ok(fullBleed && margined);
  assert.equal(fullBleed.size, Math.round(100 / MAC_ICON_CONTENT_RATIO));
  assert.equal(margined.size, fullBleed.size);
  assert.deepEqual(visibleBox(margined.bitmap, margined.size), {
    left: 12,
    top: 12,
    w: 100,
  });
});

test('the art is centred and its pixels are moved, never changed', () => {
  const grid = layOutOnMacIconGrid(bitmapWithArt(50, 10, 3, 30), 50, 50);
  assert.ok(grid);
  const { left, top, w } = visibleBox(grid.bitmap, grid.size);
  assert.equal(w, 10);
  assert.equal(left, Math.floor((grid.size - 10) / 2));
  assert.equal(top, left);
  const first = (top * grid.size + left) * 4;
  assert.deepEqual([...grid.bitmap.subarray(first, first + 4)], [3, 30, 7, 255]);
});

test('a non-square art is centred on its longest side', () => {
  const src = new Uint8Array(40 * 20 * 4);
  for (let i = 0; i < 40 * 20; i++) src[i * 4 + 3] = 255;
  const grid = layOutOnMacIconGrid(src, 40, 20);
  assert.ok(grid);
  assert.equal(grid.size, Math.round(40 / MAC_ICON_CONTENT_RATIO));
  const box = visibleBox(grid.bitmap, grid.size);
  assert.equal(box.w, 40);
  assert.equal(box.top, Math.floor((grid.size - 20) / 2));
});

test('nothing to lay out: an empty image, a wrong size, no visible pixel', () => {
  assert.equal(layOutOnMacIconGrid(new Uint8Array(0), 0, 0), null);
  assert.equal(layOutOnMacIconGrid(new Uint8Array(16), 3, 3), null);
  assert.equal(layOutOnMacIconGrid(new Uint8Array(4 * 4 * 4), 4, 4), null);
});
