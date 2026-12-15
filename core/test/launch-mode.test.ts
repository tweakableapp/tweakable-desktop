// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: telling the normal launch of an app from the core's other modes
// by argv alone (launch-mode.ts).
//
// The fast hand-over (launch-forward.ts) runs before main.ts is loaded and
// must only ever apply to the normal launch: a headless command mistaken for
// one would be answered "the app is already running" and never run. So the
// list of mode flags is checked against main.ts's own startup dispatch here: a
// mode added there and not listed fails this test.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_LAUNCH_FLAG, CLI_MODE_FLAGS, isPlainAppLaunch } from '../src/launch-mode.ts';

const SRC = path.resolve(import.meta.dirname, '../src');

test('a launch of an app is a plain launch: its selectors, documents, Chromium switches', () => {
  assert.equal(isPlainAppLaunch(['/opt/core']), true);
  assert.equal(isPlainAppLaunch(['/opt/core', '--app=my-app']), true);
  assert.equal(isPlainAppLaunch(['/opt/core', '--app', 'my-app', '/home/u/a.png']), true);
  assert.equal(
    isPlainAppLaunch(['/opt/core', '--app-dir=/x/user-apps/main', 'file:///a.png']),
    true,
  );
  assert.equal(isPlainAppLaunch(['/opt/core', '--app=my-app', BACKGROUND_LAUNCH_FLAG]), true);
  assert.equal(
    isPlainAppLaunch([
      'electron',
      '.',
      '--no-sandbox',
      '--ozone-platform=x11',
      '--user-data-dir=/t/ud',
    ]),
    true,
  );
  assert.equal(isPlainAppLaunch(['/opt/core', '--app=mail', 'mailto:someone@example.com']), true);
});

test('every other mode is not a plain launch, in both flag forms', () => {
  for (const flag of CLI_MODE_FLAGS) {
    assert.equal(isPlainAppLaunch(['/opt/core', flag]), false, flag);
    assert.equal(isPlainAppLaunch(['/opt/core', '--app=my-app', `${flag}=value`]), false, flag);
  }
  // A flag that merely starts like a mode's is not that mode.
  assert.equal(isPlainAppLaunch(['/opt/core', '--reset-application']), true);
});

test('a bare App file on the command line is an install, not a plain launch', () => {
  assert.equal(isPlainAppLaunch(['/opt/core', '/dl/Some App.tweakable-desktop']), false);
  assert.equal(isPlainAppLaunch(['/opt/core', 'C:\\dl\\app.TWEAKABLE-other-kit']), false);
  assert.equal(isPlainAppLaunch(['/opt/core', '/dl/old.twk-desktop']), false);
  // The executable itself is never read as an argument.
  assert.equal(isPlainAppLaunch(['/opt/core.tweakable-desktop']), true);
  // A document that only mentions the word is one.
  assert.equal(isPlainAppLaunch(['/opt/core', '/docs/about.tweakable-desktop.png']), true);
});

test("main.ts's startup dispatch: every mode flag it reads is listed", () => {
  const main = fs.readFileSync(path.join(SRC, 'main.ts'), 'utf8');
  const start = main.indexOf('// Startup dispatch.');
  const end = main.indexOf('// The core is the platform beside the app');
  assert.ok(start > 0 && end > start, 'the dispatch block is where this test expects it');
  const dispatch = main.slice(start, end);

  // The `export const X_FLAG = '--...'` constants of the whole core, by name.
  const constants = new Map<string, string>();
  for (const file of fs.readdirSync(SRC).filter((f) => f.endsWith('.ts'))) {
    const text = fs.readFileSync(path.join(SRC, file), 'utf8');
    for (const m of text.matchAll(/export const ([A-Z_]+_FLAG) = '(--[a-z-]+)'/g)) {
      constants.set(m[1], m[2]);
    }
  }

  const read = new Set<string>();
  // Only the code: the block's comment describes the flags in prose.
  const code = dispatch
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');
  for (const m of code.matchAll(/'(--[a-z-]+)=?'/g)) read.add(m[1]);
  for (const m of code.matchAll(/\b([A-Z_]+_FLAG)\b/g)) {
    const value = constants.get(m[1]);
    assert.ok(value, `${m[1]} is defined as a flag constant`);
    read.add(value);
  }
  assert.ok(read.size >= 8, `the dispatch's flags were found (${[...read].join(' ')})`);
  for (const flag of read) {
    assert.ok(CLI_MODE_FLAGS.includes(flag), `${flag} is read by the dispatch but not listed`);
  }
  // The modes the dispatch reaches through a helper, not a literal.
  assert.ok(code.includes('runAppDistDir') && CLI_MODE_FLAGS.includes('--run-app-dist'));
  assert.ok(code.includes('installAppTarget(') && CLI_MODE_FLAGS.includes('--install-app'));
  // The two flags that only come with --run-app-dist.
  for (const name of ['REPRO_DRIVER_FLAG', 'APP_CHANNEL_FLAG']) {
    assert.ok(CLI_MODE_FLAGS.includes(constants.get(name) ?? ''), name);
  }
  // The background flag is a plain launch's own.
  assert.ok(!CLI_MODE_FLAGS.includes(BACKGROUND_LAUNCH_FLAG));
});
