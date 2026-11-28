// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// A screenshot of the user's app (app-capture.ts): the size it is scaled to,
// its file name, how our own assistant recognizes it, and how the app's answer
// is read (never trusted beyond being a PNG). The channel itself is exercised
// end to end in app-process.test.ts (capture).
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  fitWithin,
  isScreenshotName,
  parseCaptureReply,
  screenshotFileName,
  screenshotNote,
  SCREENSHOT_MAX_EDGE,
} from '../src/app-capture.ts';

const PNG_1x1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

test('fitWithin: the longest side down to the cap, the ratio kept, never enlarged', () => {
  assert.deepEqual(fitWithin(1100, 760), { width: 1100, height: 760 });
  // A HiDPI window (2x): its longest side becomes the cap.
  assert.deepEqual(fitWithin(2200, 1520), { width: SCREENSHOT_MAX_EDGE, height: 1083 });
  assert.deepEqual(fitWithin(800, 3200, 1600), { width: 400, height: 1600 });
  assert.deepEqual(fitWithin(5000, 1, 1000), { width: 1000, height: 1 });
  assert.deepEqual(fitWithin(0, 0), { width: 0, height: 0 });
});

test('screenshotFileName: app-screenshot-<date>-<time>.png, which isScreenshotName recognizes', () => {
  const name = screenshotFileName(new Date(2026, 10, 8, 9, 5, 7));
  assert.equal(name, 'app-screenshot-20261108-090507.png');
  assert.equal(isScreenshotName(name), true);
  // A second one the same second (uniqueUploadPath's suffix).
  assert.equal(isScreenshotName('app-screenshot-20261108-090507-2.png'), true);
  for (const other of [
    'screenshot.png',
    'pasted-image-20261108-090507.png',
    'app-screenshot-20261108-090507.jpg',
    'app-screenshot-x.png',
    'my-app-screenshot-20261108-090507.png',
  ]) {
    assert.equal(isScreenshotName(other), false, other);
  }
});

test('screenshotNote: tells the model what the picture is, and not to save it unasked', () => {
  const note = screenshotNote('app-screenshot-20261108-090507.png');
  assert.match(note, /Screenshot of the app \("app-screenshot-20261108-090507\.png"\)/);
  assert.match(note, /exactly as the user saw it/);
  assert.match(note, /only if they ask/);
  // Said outright: some models otherwise save the picture into the app unasked.
  assert.match(note, /do not call save_upload for it/);
});

test('both instructions say a screenshot of the app is looked at, not saved into the app unasked', () => {
  const assets = path.join(import.meta.dirname, '..', 'assets');
  const builtIn = fs.readFileSync(path.join(assets, 'built-in-agents.md'), 'utf8');
  // The general "an attached file -> save_upload" rule names the exception
  // itself.
  assert.match(builtIn, /A screenshot of the app \(below\) is the exception/);
  assert.match(builtIn, /never `save_upload` it into the app unless they ask/);
  const cli = fs.readFileSync(path.join(assets, 'agent-cli-instructions.md'), 'utf8');
  assert.match(cli, /never copy it into the app unless they ask/);
});

test('parseCaptureReply: a PNG with its title + size; anything else a failure with a known reason', () => {
  const ok = parseCaptureReply({
    id: 1,
    ok: true,
    png: PNG_1x1,
    title: 'Notes',
    width: 1,
    height: 1,
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.title, 'Notes');
    assert.deepEqual([ok.width, ok.height], [1, 1]);
    assert.equal(ok.png.length, Buffer.from(PNG_1x1, 'base64').length);
  }
  // Not a PNG (the app process runs the app's own code too): refused.
  assert.deepEqual(
    parseCaptureReply({ id: 1, ok: true, png: Buffer.from('<svg/>').toString('base64') }),
    { ok: false, reason: 'failed', detail: 'the answer is not a PNG image' },
  );
  assert.deepEqual(parseCaptureReply({ id: 1, ok: true }), { ok: false, reason: 'failed' });
  assert.deepEqual(parseCaptureReply({ id: 1, ok: false, reason: 'minimized' }), {
    ok: false,
    reason: 'minimized',
  });
  // An unknown reason, the channel's own errors (timeout, exited): 'failed',
  // with the detail.
  assert.deepEqual(parseCaptureReply({ id: 1, ok: false, reason: 'rm -rf' }), {
    ok: false,
    reason: 'failed',
  });
  assert.deepEqual(
    parseCaptureReply({ id: 1, ok: false, error: 'no answer from the app after 10s' }),
    { ok: false, reason: 'failed', detail: 'no answer from the app after 10s' },
  );
  // A long title is cut.
  const long = parseCaptureReply({ id: 1, ok: true, png: PNG_1x1, title: 'x'.repeat(500) });
  assert.equal(long.ok && long.title.length, 200);
});
