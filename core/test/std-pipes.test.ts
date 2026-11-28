// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the Core's stdout / stderr losing their reader (std-pipes.ts).
// Unguarded, when the dev launch's terminal closes, the next console.warn /
// console.log fails with EPIPE (stderr's pipe) or EIO (stdout's terminal) and
// the Core dies behind a blocking error dialog. So:
//   1. a REAL child process whose stderr reader went away keeps logging and
//      exits normally once guarded - and, unguarded, dies of that EPIPE (the
//      case reproduces the bug, it does not just pass);
//   2. any other stream error is still thrown.
//==============================================================================

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { ignoreClosedStdPipes, isClosedPipeError } from '../src/std-pipes.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const MODULE_URL = pathToFileURL(path.join(ROOT, 'src', 'std-pipes.ts')).href;
/**
 * A file URL, not a bare path: on Windows `--import C:\...` is rejected (the
 * `c:` "scheme").
 */
const REGISTER = pathToFileURL(path.join(ROOT, 'test', 'hooks', 'register.mjs')).href;

/**
 * A child that logs to stderr for a while after its reader went away, then
 * exits 0.
 */
function runLogger(guarded: boolean): Promise<number | null> {
  const script = `
    ${guarded ? `const { ignoreClosedStdPipes } = await import(${JSON.stringify(MODULE_URL)}); ignoreClosedStdPipes();` : ''}
    const end = Date.now() + 1500;
    const timer = setInterval(() => {
      console.warn('a log line nobody reads');
      if (Date.now() > end) { clearInterval(timer); process.exit(0); }
    }, 20);
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--import',
        REGISTER,
        '--input-type=module',
        '-e',
        script,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    child.stderr!.destroy(); // the reader goes away (the launch terminal closed)
    child.on('error', reject);
    child.on('exit', (code) => resolve(code));
  });
}

test('a closed stderr pipe: the guarded process keeps running, the unguarded one dies of EPIPE', async () => {
  assert.equal(await runLogger(true), 0);
  assert.notEqual(await runLogger(false), 0);
});

test('only a closed pipe is ignored: any other stream error is still thrown', () => {
  assert.equal(isClosedPipeError(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })), true);
  // the dev launch's terminal tab closed: stdout writes to a closed terminal
  // (e.g. on macOS)
  assert.equal(isClosedPipeError(Object.assign(new Error('write EIO'), { code: 'EIO' })), true);
  assert.equal(
    isClosedPipeError(Object.assign(new Error('x'), { code: 'ERR_STREAM_DESTROYED' })),
    true,
  );
  assert.equal(isClosedPipeError(Object.assign(new Error('x'), { code: 'ENOSPC' })), false);
  assert.equal(isClosedPipeError(null), false);

  const stream = new EventEmitter() as unknown as NodeJS.WritableStream;
  ignoreClosedStdPipes([stream]);
  assert.doesNotThrow(() =>
    stream.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })),
  );
  assert.throws(
    () => stream.emit('error', Object.assign(new Error('disk full'), { code: 'ENOSPC' })),
    /disk full/,
  );
});
