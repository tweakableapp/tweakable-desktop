// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the Windows installer's sidebar image
// (tools/kit-packaging/make-win-installer-sidebar.mjs).
//
// Pins: the committed assets/win-installer-sidebar.bmp is what the tool draws
// from the current icon (a new icon without a regenerated sidebar fails
// here), it is the 24-bit 164x314 BMP NSIS's MUI2 Welcome / Finish pages
// take, and the Windows installer config points at it (else electron-builder
// shows its default blue picture).
//==============================================================================

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  renderSidebarBmp,
  SIDEBAR_BMP,
  SIDEBAR_HEIGHT,
  SIDEBAR_ICON,
  SIDEBAR_WIDTH,
} from '../tools/kit-packaging/make-win-installer-sidebar.mjs';

const CORE = path.join(import.meta.dirname, '..');
const committed = readFileSync(SIDEBAR_BMP);

test('the committed sidebar is what the tool draws from the current icon', () => {
  const drawn = renderSidebarBmp(readFileSync(SIDEBAR_ICON, 'utf8'));
  assert.ok(
    drawn.equals(committed),
    'assets/win-installer-sidebar.bmp is stale: run node tools/kit-packaging/make-win-installer-sidebar.mjs',
  );
});

test('the sidebar is a 24-bit, uncompressed 164x314 BMP', () => {
  assert.equal(committed.toString('ascii', 0, 2), 'BM');
  assert.equal(committed.readUInt32LE(2), committed.length);
  assert.equal(committed.readInt32LE(18), SIDEBAR_WIDTH);
  assert.equal(committed.readInt32LE(22), SIDEBAR_HEIGHT);
  assert.equal(committed.readUInt16LE(28), 24);
  assert.equal(committed.readUInt32LE(30), 0);
  assert.equal(SIDEBAR_WIDTH, 164);
  assert.equal(SIDEBAR_HEIGHT, 314);
});

test('the Windows installer config uses the sidebar', () => {
  const template = readFileSync(
    path.join(CORE, 'tools', 'kit-packaging', 'templates', 'electron-builder.win.yml.tmpl'),
    'utf8',
  );
  assert.match(template, /^ {2}installerSidebar: assets\/win-installer-sidebar\.bmp$/m);
});
