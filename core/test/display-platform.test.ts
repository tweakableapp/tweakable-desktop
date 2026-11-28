// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// display-platform.ts - every Electron process the core starts on Linux stays
// on X11 unless the user chose another --ozone-platform (Electron 38+ defaults
// to native Wayland).
//==============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ozoneArgsForChild, ozonePlatformOf } from '../src/display-platform.ts';

test('ozonePlatformOf: both switch spellings, the last one wins, null when absent', () => {
  assert.equal(ozonePlatformOf(['--app', 'x']), null);
  assert.equal(ozonePlatformOf(['--ozone-platform=wayland']), 'wayland');
  assert.equal(ozonePlatformOf(['--ozone-platform', 'x11']), 'x11');
  assert.equal(ozonePlatformOf(['--ozone-platform=wayland', '--ozone-platform=x11']), 'x11');
  assert.equal(ozonePlatformOf(['--ozone-platform']), null);
  assert.equal(ozonePlatformOf(['--ozone-platform-hint=auto']), null);
});

test('ozoneArgsForChild: X11 by default on Linux, the core choice forwarded, nothing elsewhere', () => {
  assert.deepEqual(ozoneArgsForChild(['/core'], [], 'linux'), ['--ozone-platform=x11']);
  assert.deepEqual(ozoneArgsForChild(['/core', '--ozone-platform=wayland'], [], 'linux'), [
    '--ozone-platform=wayland',
  ]);
  assert.deepEqual(ozoneArgsForChild(['/core'], ['--ozone-platform=auto'], 'linux'), []);
  assert.deepEqual(ozoneArgsForChild(['/core'], [], 'win32'), []);
  assert.deepEqual(ozoneArgsForChild(['/core'], [], 'darwin'), []);
});
