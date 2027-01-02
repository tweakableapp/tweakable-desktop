// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the core's log in a file when its stdout goes nowhere
// (core-log-file.ts):
//   1. /dev/null is told from a file, a pipe and a closed descriptor;
//   2. names, time stamps, pruning (only our own files, the newest kept);
//   3. every line written to a stream lands in the file, stamped, a line
//      split over several writes included, the stream still getting it all;
//   4. the size cap ends the file with one last line;
//   5. a REAL child process started with stdout = /dev/null (what a core
//      relaunched by Electron gets) sees it and logs to the file.
//==============================================================================

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import {
  formatStamp,
  isDevNull,
  logFileName,
  logFilesToPrune,
  stampLines,
  startCoreLogFile,
} from '../src/core-log-file.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const MODULE_URL = pathToFileURL(path.join(ROOT, 'src', 'core-log-file.ts')).href;
/**
 * A file URL, not a bare path: on Windows `--import C:\...` is rejected (the
 * `c:` "scheme").
 */
const REGISTER = pathToFileURL(path.join(ROOT, 'test', 'hooks', 'register.mjs')).href;
const POSIX = process.platform !== 'win32';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'core-log-file-'));
}

/**
 * A stand-in stream: keeps what reaches its own write().
 */
function fakeStream(): { stream: NodeJS.WritableStream; got: string[] } {
  const got: string[] = [];
  const stream = {
    write: (chunk: unknown) => {
      got.push(String(chunk));
      return true;
    },
  } as unknown as NodeJS.WritableStream;
  return { stream, got };
}

test('isDevNull: /dev/null yes; a file, a pipe, a closed descriptor no', { skip: !POSIX }, () => {
  const devNull = fs.openSync('/dev/null', 'w');
  const dir = tempDir();
  const file = fs.openSync(path.join(dir, 'f'), 'w');
  try {
    assert.equal(isDevNull(devNull), true);
    assert.equal(isDevNull(file), false);
    assert.equal(isDevNull(999_999), false);
  } finally {
    fs.closeSync(devNull);
    fs.closeSync(file);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // a pipe (this test runner's own stdout may be one): not a character device
  const pipeLike = { isCharacterDevice: () => false, rdev: 0 } as fs.Stats;
  const nullLike = { isCharacterDevice: () => true, rdev: 259 } as fs.Stats;
  assert.equal(isDevNull(1, { fstat: () => pipeLike, stat: () => nullLike }), false);
  // another character device (a terminal)
  const tty = { isCharacterDevice: () => true, rdev: 34816 } as fs.Stats;
  assert.equal(isDevNull(1, { fstat: () => tty, stat: () => nullLike }), false);
  assert.equal(isDevNull(1, { fstat: () => nullLike, stat: () => nullLike }), true);
});

test('isDevNull: no /dev/null at all (Windows) is false, never a throw', () => {
  const fail = (): fs.Stats => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  assert.equal(isDevNull(1, { fstat: fail, stat: fail }), false);
});

test('file names and time stamps: local time, zero-padded', () => {
  const d = new Date(2026, 0, 5, 7, 8, 9, 45);
  assert.equal(logFileName(d, 4321), 'core-20260105-070809-4321.log');
  assert.equal(formatStamp(d), '2026-01-05 07:08:09.045');
});

test('pruning: only our own files, the oldest first, room left for the new one', () => {
  const ours = [
    'core-20261231-090000-3.log',
    'core-20261230-090000-2.log',
    'core-20261229-090000-1.log',
  ];
  const names = [...ours, 'notes.txt', 'core-x.log'];
  assert.deepEqual(logFilesToPrune(names, 10), []);
  assert.deepEqual(logFilesToPrune(names, 3), ['core-20261229-090000-1.log']);
  assert.deepEqual(logFilesToPrune(names, 1), [
    'core-20261229-090000-1.log',
    'core-20261230-090000-2.log',
    'core-20261231-090000-3.log',
  ]);
});

test('stampLines: a stamp at each line start, a line split over writes stamped once', () => {
  assert.deepEqual(stampLines('a\nb\n', true, 'T'), { out: 'T a\nT b\n', atLineStart: true });
  const first = stampLines('hal', true, 'T');
  assert.deepEqual(first, { out: 'T hal', atLineStart: false });
  assert.deepEqual(stampLines('f\nnext', first.atLineStart, 'U'), {
    out: 'f\nU next',
    atLineStart: false,
  });
  assert.deepEqual(stampLines('', true, 'T'), { out: '', atLineStart: true });
});

test('startCoreLogFile: every write lands in the file, stamped; the stream gets it all', () => {
  const dir = path.join(tempDir(), 'logs');
  const out = fakeStream();
  const err = fakeStream();
  const now = () => new Date(2026, 11, 31, 4, 28, 38, 7);
  const file = startCoreLogFile({ dir, streams: [out.stream, err.stream], now, pid: 77 });
  assert.equal(file, path.join(dir, 'core-20261231-042838-77.log'));
  out.stream.write('[core] boot: first\n');
  err.stream.write(Buffer.from('[core] a warn'));
  err.stream.write(' - its end\n');
  out.stream.write('[core] é\n');
  assert.deepEqual(out.got, ['[core] boot: first\n', '[core] é\n']);
  assert.deepEqual(err.got, ['[core] a warn', ' - its end\n']);
  assert.equal(
    fs.readFileSync(file!, 'utf8'),
    '2026-12-31 04:28:38.007 [core] boot: first\n' +
      '2026-12-31 04:28:38.007 [core] a warn - its end\n' +
      '2026-12-31 04:28:38.007 [core] é\n',
  );
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

test('startCoreLogFile: the oldest files go, the newest stay', () => {
  const dir = tempDir();
  for (let i = 1; i <= 4; i++)
    fs.writeFileSync(path.join(dir, `core-2026120${i}-000000-1.log`), '');
  fs.writeFileSync(path.join(dir, 'keep-me.txt'), '');
  const file = startCoreLogFile({ dir, streams: [], keep: 3, pid: 9 });
  assert.ok(file);
  assert.deepEqual(
    fs.readdirSync(dir).sort(),
    [
      'core-20261203-000000-1.log',
      'core-20261204-000000-1.log',
      path.basename(file),
      'keep-me.txt',
    ].sort(),
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('startCoreLogFile: past the cap, one last line and nothing more', () => {
  const dir = tempDir();
  const out = fakeStream();
  const now = () => new Date(2026, 11, 31, 12, 0, 0, 0);
  const file = startCoreLogFile({ dir, streams: [out.stream], now, maxBytes: 80 });
  out.stream.write('one\n'); // 24 + 4 = 28 bytes
  out.stream.write('two\n'); // 56
  out.stream.write('three, too long\n'); // past 80
  out.stream.write('four\n');
  assert.equal(out.got.length, 4, 'the stream itself still gets every write');
  assert.equal(
    fs.readFileSync(file!, 'utf8'),
    '2026-12-31 12:00:00.000 one\n' +
      '2026-12-31 12:00:00.000 two\n' +
      '2026-12-31 12:00:00.000 [core-log] the file is full - nothing more.\n',
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('startCoreLogFile: a folder it cannot create is null, never a throw', () => {
  const dir = tempDir();
  const blocker = path.join(dir, 'a-file');
  fs.writeFileSync(blocker, '');
  assert.equal(startCoreLogFile({ dir: path.join(blocker, 'logs'), streams: [] }), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a real process with stdout = /dev/null logs to the file', { skip: !POSIX }, async () => {
  const dir = tempDir();
  const script = `
    const { isDevNull, startCoreLogFile } = await import(${JSON.stringify(MODULE_URL)});
    if (!isDevNull(1)) process.exit(3);
    const file = startCoreLogFile({ dir: ${JSON.stringify(dir)} });
    if (!file) process.exit(4);
    console.log('[core] boot: a relaunched core');
    console.warn('[core] a warning');
    process.exit(0);
  `;
  const code = await new Promise<number | null>((resolve, reject) => {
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
      // 'ignore' = /dev/null, as Electron's relauncher gives the new core
      { stdio: 'ignore' },
    );
    child.on('error', reject);
    child.on('exit', resolve);
  });
  assert.equal(code, 0);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  const text = fs.readFileSync(path.join(dir, files[0]!), 'utf8');
  assert.match(text, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} \[core\] boot: a relaunched core\n/);
  assert.match(text, /\[core\] a warning\n$/);
  fs.rmSync(dir, { recursive: true, force: true });
});
