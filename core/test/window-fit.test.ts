// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the assistant window's on-screen cap (window-fit.ts). A
// remembered size taller than the work area would leave the window's bottom
// edge off-screen, so it could not be resized vertically with the mouse - the
// window never exceeds 98% of the work area and stays inside it.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fillsWorkArea, fitBoundsToWorkArea, maxSizeForWorkArea } from '../src/window-fit.ts';

const area = { x: 0, y: 0, width: 1920, height: 1040 };

test('the allowed size is 98% of the work area, in whole DIPs', () => {
  assert.deepEqual(maxSizeForWorkArea(area), { width: 1881, height: 1019 });
});

test('a window that already fits is left exactly as it is', () => {
  const b = { x: 100, y: 50, width: 760, height: 720 };
  assert.deepEqual(fitBoundsToWorkArea(b, area), b);
});

test('a too-tall window is shortened and its bottom edge brought back on-screen', () => {
  const fit = fitBoundsToWorkArea({ x: 300, y: 0, width: 760, height: 1400 }, area);
  assert.deepEqual(fit, { x: 300, y: 0, width: 760, height: 1019 });
  assert.ok(fit.y + fit.height <= area.y + area.height);
});

test('a window poking out of the work area is moved back inside, not resized', () => {
  const fit = fitBoundsToWorkArea({ x: 1500, y: 600, width: 760, height: 720 }, area);
  assert.deepEqual(fit, { x: 1160, y: 320, width: 760, height: 720 });
});

test('a work area offset on a second monitor (and below a top panel) is honored', () => {
  const second = { x: 1920, y: 30, width: 1280, height: 690 };
  const fit = fitBoundsToWorkArea({ x: 1900, y: 0, width: 1400, height: 900 }, second);
  assert.deepEqual(fit, { x: 1920, y: 30, width: 1254, height: 676 });
});

test('a maximized size (the work area, give or take rounding) is not a normal size', () => {
  assert.equal(fillsWorkArea(area, area), true);
  assert.equal(fillsWorkArea({ x: -1, y: 0, width: 1921, height: 1035 }, area), true);
  // Only one dimension full, or the 98% cap: still a normal size the user
  // chose.
  assert.equal(fillsWorkArea({ x: 0, y: 0, width: 1920, height: 720 }, area), false);
  assert.equal(fillsWorkArea({ x: 0, y: 0, ...maxSizeForWorkArea(area) }, area), false);
});
