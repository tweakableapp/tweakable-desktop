// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// app-window-icon.ts unit tests: which manifest icon the core gives an app's
// windows on Linux - a PNG / JPEG inside the app's folder, nothing else.
//==============================================================================

import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { APP_WINDOW_ICON_PX, appWindowIconPath } from '../src/app-window-icon.ts';

const dist = path.resolve('/apps/starter-app/dist');

test('appWindowIconPath: the manifest PNG / JPEG, inside the app folder', () => {
  assert.equal(
    appWindowIconPath(dist, JSON.stringify({ icon: 'assets/taskbar-icon.png' })),
    path.join(dist, 'assets', 'taskbar-icon.png'),
  );
  assert.equal(
    appWindowIconPath(dist, JSON.stringify({ icon: './icon.JPG' })),
    path.join(dist, 'icon.JPG'),
  );
});

test('appWindowIconPath: null for no icon, an SVG, bad JSON or a path outside', () => {
  assert.equal(appWindowIconPath(dist, '{}'), null);
  assert.equal(appWindowIconPath(dist, JSON.stringify({ icon: '' })), null);
  assert.equal(appWindowIconPath(dist, JSON.stringify({ icon: 42 })), null);
  assert.equal(appWindowIconPath(dist, JSON.stringify({ icon: 'assets/icon.svg' })), null);
  assert.equal(appWindowIconPath(dist, '{not json'), null);
  assert.equal(appWindowIconPath(dist, JSON.stringify({ icon: '../../escape.png' })), null);
  assert.equal(appWindowIconPath(dist, JSON.stringify({ icon: '/etc/icon.png' })), null);
  assert.equal(appWindowIconPath(dist, JSON.stringify({ icon: '../dist-evil/icon.png' })), null);
});

test('APP_WINDOW_ICON_PX stays under the size Electron drops on Linux (255 px)', () => {
  assert.ok(APP_WINDOW_ICON_PX >= 64 && APP_WINDOW_ICON_PX < 255);
});
