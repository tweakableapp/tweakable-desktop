// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// exit-code-file - a core started through `open -n -W` hands its exit code back
// through a file.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  EXIT_CODE_FILE_ENV,
  readExitCode,
  takeExitCodeFile,
  writeExitCode,
} from '../src/exit-code-file.ts';

test('takeExitCodeFile returns the file and removes the variable, so no child inherits it', () => {
  const env: NodeJS.ProcessEnv = { [EXIT_CODE_FILE_ENV]: '/tmp/x.code', OTHER: '1' };
  assert.equal(takeExitCodeFile(env), '/tmp/x.code');
  assert.deepEqual(env, { OTHER: '1' });
  assert.equal(takeExitCodeFile(env), '');
});

test('the written code is read back once, then the file is gone; no file = null', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-exit-code-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'receiver.code');
  writeExitCode(file, 3);
  assert.equal(readExitCode(file), 3);
  assert.equal(fs.existsSync(file), false);
  assert.equal(readExitCode(file), null);
  writeExitCode(file, 0);
  assert.equal(readExitCode(file), 0);
  fs.writeFileSync(file, 'garbage');
  assert.equal(readExitCode(file), null);
  writeExitCode(path.join(dir, 'missing', 'x.code'), 1); // an unwritable path is not an error
});
