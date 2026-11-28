// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The Electron fuses an installed core is packaged with. Without them,
// `NODE_OPTIONS=--require patch.js` or `--inspect` on the shipped core runs
// foreign code INSIDE it, which could replace its license checks.
// electron-builder flips them from the `electronFuses` block, which lives in
// TWO configs (Linux + macOS: electron-builder.yml; Windows: the generated
// config's template,
// tools/kit-packaging/templates/electron-builder.win.yml.tmpl) - this pins both
// to the same, intended values so neither drifts.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const CORE_ROOT = path.resolve(import.meta.dirname, '..');
const CONFIGS = [
  'electron-builder.yml',
  path.join('tools', 'kit-packaging', 'templates', 'electron-builder.win.yml.tmpl'),
];

/**
 * The `electronFuses:` block of a config, as { fuse: value } (top-level key,
 * 2-space indented entries).
 */
function fusesOf(rel: string): Record<string, string> {
  const text = fs.readFileSync(path.join(CORE_ROOT, rel), 'utf8');
  const m = /^electronFuses:\n((?: {2}\w+: \w+\n)+)/m.exec(text);
  assert.ok(m, `${rel} has an electronFuses block`);
  return Object.fromEntries(
    m[1]
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/:\s*/) as [string, string]),
  );
}

test('both packaging configs set the same fuses', () => {
  const [a, b] = CONFIGS.map(fusesOf);
  assert.deepEqual(b, a);
});

test('the fuses block outside code injection, and keep what the core needs', () => {
  for (const rel of CONFIGS) {
    const f = fusesOf(rel);
    assert.equal(f.enableNodeOptionsEnvironmentVariable, 'false', `${rel}: NODE_OPTIONS ignored`);
    assert.equal(f.enableNodeCliInspectArguments, 'false', `${rel}: --inspect / SIGUSR1 ignored`);
    assert.equal(f.onlyLoadAppFromAsar, 'true', `${rel}: app code only from app.asar`);
    // The exit watchdog runs the core's own binary as plain node
    // (src/exit-watchdog.ts): turning this off would silently disable the
    // watchdog on every OS.
    assert.equal(f.runAsNode, 'true', `${rel}: run-as-node kept for the exit watchdog`);
  }
});
