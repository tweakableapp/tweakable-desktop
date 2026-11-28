// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the runtime-mode model (the edit-mode vs stable-mode toggle).
// Pure, no Electron. 'prod' = stable-mode (built server, the lean/hardened
// default), 'dev' = edit-mode (Vite dev + HMR).
// The invariant: an unknown/corrupt stored value must fall back to stable-mode,
// so a bad value never silently leaves the app on the heavier, less-hardened
// dev-server runtime.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_RUNTIME_MODE,
  devApplyNeedsPageReload,
  normalizeRuntimeMode,
} from '../src/runtime-mode.ts';

test('the default runtime mode is stable-mode (prod)', () => {
  assert.equal(DEFAULT_RUNTIME_MODE, 'prod');
});

test('normalizeRuntimeMode passes through the two valid modes', () => {
  assert.equal(normalizeRuntimeMode('prod'), 'prod');
  assert.equal(normalizeRuntimeMode('dev'), 'dev');
});

test('normalizeRuntimeMode fails safe: anything unknown/corrupt becomes stable-mode', () => {
  for (const bad of ['edit', 'stable', 'DEV', '', null, undefined, 0, 1, {}, [], 'vite']) {
    assert.equal(normalizeRuntimeMode(bad), 'prod', `"${String(bad)}" must fall back to stable`);
  }
});

test('devApplyNeedsPageReload: components + styles HMR, any other module reloads the page', () => {
  // Components, styles and files the page never loads: HMR is enough.
  assert.equal(devApplyNeedsPageReload([]), false);
  assert.equal(
    devApplyNeedsPageReload([
      'src/lib/client/Playlist.svelte',
      'src/app.css',
      'src/routes/Card.tsx',
      'tweakable.json',
      'docs/notes.md',
      'AGENTS.md',
    ]),
    false,
  );
  // A shared module (a class instance would keep its old methods): reload.
  assert.equal(
    devApplyNeedsPageReload(['src/lib/client/Playlist.svelte', 'src/lib/playback.svelte.ts']),
    true,
  );
  assert.equal(devApplyNeedsPageReload(['src/lib/i18n.json']), true);
  assert.equal(devApplyNeedsPageReload(['src/lib/server/db.ts']), true);
  assert.equal(devApplyNeedsPageReload(['static/logo.png']), true);
  assert.equal(devApplyNeedsPageReload(['src/routes/+page.ts']), true);
});

test('devApplyNeedsPageReload: a route component reloads the page (HMR would show its stale loaded data)', () => {
  for (const route of [
    'src/routes/+page.svelte',
    'src/routes/+layout.svelte',
    'src/routes/+error.svelte',
    'src/routes/settings/+page.svelte',
    'src/routes/(app)/+layout@.svelte',
    'src/routes/a/b/+page@a.svelte',
  ]) {
    assert.equal(devApplyNeedsPageReload([route]), true, route);
    assert.equal(devApplyNeedsPageReload(['src/lib/client/Card.svelte', route]), true, route);
  }
  // Only the route files themselves: a component living in src/routes stays on
  // HMR.
  assert.equal(devApplyNeedsPageReload(['src/routes/Header.svelte']), false);
  assert.equal(devApplyNeedsPageReload(['src/lib/client/page.svelte']), false);
});
