// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the launch splash's logo indicator (shell/splash.html +
// splash.css).
//
// Pins: the splash logo paths are the Tweakable mark's own (identical to
// assets/tweakable-icon.svg, so a logo regeneration that forgets the splash
// fails here), the gear-teeth span the hub keyframes are timed on still matches
// the outline geometry, and the page uses no inline styles (the shell:// CSP is
// style-src 'self', which silently drops style="" attributes and <style>
// blocks).
//==============================================================================

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const CORE = path.join(import.meta.dirname, '..');
const html = readFileSync(path.join(CORE, 'shell', 'splash.html'), 'utf8');
const css = readFileSync(path.join(CORE, 'shell', 'splash.css'), 'utf8');
const icon = readFileSync(path.join(CORE, 'assets', 'tweakable-icon.svg'), 'utf8');

function pathD(source: string, marker: RegExp): string {
  const m = source.match(marker);
  assert.ok(m, `no path matching ${marker}`);
  return m[1];
}
const outlineD = pathD(html, /<path\s+id="outline"\s+pathLength="100"\s+d="([^"]+)"/);
const gearD = pathD(html, /<path\s+class="gear"\s+d="([^"]+)"/);

test('the splash logo paths are the mark from assets/tweakable-icon.svg', () => {
  const iconPaths = [...icon.matchAll(/<path d="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(iconPaths.includes(outlineD), 'the outline is not the icon head path');
  assert.ok(iconPaths.includes(gearD), 'the gear is not the icon gear/slot path');
});

test('the hub keyframes are timed on where the gear teeth sit along the outline', () => {
  const pts = [...outlineD.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((m) => [
    Number(m[1]),
    Number(m[2]),
  ]);
  pts.push(pts[0]);
  const cum = [0];
  for (let i = 1; i < pts.length; i++)
    cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const at = (x: number, y: number) => {
    const i = pts.findIndex((p) => p[0] === x && p[1] === y);
    assert.ok(i > 0, `outline point ${x},${y} not found`);
    return (100 * cum[i]) / cum[cum.length - 1];
  };
  // Where the slot meets the gear, on the way in (right side) and out (left
  // side).
  const from = at(16.086, 12.641);
  const to = at(13.414, 12.641);
  // The ember's bright front 10 % (of a 15 % comet) is on [from, to] from
  // (from - 15) to (to - 5) % of a lap; splash.css fades the hub over 4 %
  // centred on each edge.
  const fullOn = css.match(/(\d+(?:\.\d+)?)%,\s*(\d+(?:\.\d+)?)% \{\s*opacity: 1;/);
  assert.ok(fullOn, 'splash-hub has no fully-on span');
  assert.ok(
    Math.abs(Number(fullOn[1]) - (from - 15 + 2)) < 0.3,
    `on edge ${fullOn[1]} vs ${from - 13}`,
  );
  assert.ok(Math.abs(Number(fullOn[2]) - (to - 5 - 2)) < 0.3, `off edge ${fullOn[2]} vs ${to - 7}`);
});

test('the splash uses no inline styles (blocked by the shell CSP)', () => {
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');
  assert.doesNotMatch(markup, /\sstyle=/);
  assert.doesNotMatch(markup, /<style[\s>]/);
});
