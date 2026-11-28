// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// appendEnvelopeTrailer (tools/kit-packaging/kit-envelope.mjs): the Windows Kit
// finalize step appends the kit.json trailer to the fresh `.exe`, which a
// scanner can hold for a moment (EBUSY, seen once on the ARM64 Windows VM,
// 2026-11-11). A transient lock is retried, a partly appended trailer trimmed
// first, and any other error thrown at once.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendEnvelopeTrailer,
  buildEnvelopeTrailer,
  KIT_ENVELOPE_MAGIC,
} from '../tools/kit-packaging/kit-envelope.mjs';

const KIT = { kind: 'kit', slug: 'tweakable-desktop', version: '1.0.0', os: 'win', arch: 'x64' };
const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(4096, 0x5a)]);

function tempExe(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-envelope-'));
  const file = path.join(dir, 'kit.exe');
  fs.writeFileSync(file, EXE);
  return file;
}
const locked = (code: string) => Object.assign(new Error(`${code}: resource busy`), { code });
const magicCount = (buf: Buffer) => {
  let n = 0;
  for (let i = buf.indexOf(KIT_ENVELOPE_MAGIC); i >= 0; i = buf.indexOf(KIT_ENVELOPE_MAGIC, i + 1))
    n++;
  return n;
};

test('appendEnvelopeTrailer: a transient lock is retried; a partial append is trimmed, never doubled', () => {
  const file = tempExe();
  const trailer = buildEnvelopeTrailer(KIT);
  let calls = 0;
  const logs: string[] = [];
  const waits: number[] = [];
  const n = appendEnvelopeTrailer(file, KIT, {
    delayMs: 10,
    sleep: (ms: number) => waits.push(ms),
    log: (m: string) => logs.push(m),
    append: (f: string, bytes: Buffer) => {
      calls++;
      if (calls === 1) {
        // A first attempt that wrote half the trailer, then lost the file to a
        // lock.
        fs.appendFileSync(f, bytes.subarray(0, 10));
        throw locked('EBUSY');
      }
      if (calls === 2) throw locked('EPERM');
      fs.appendFileSync(f, bytes);
    },
  });
  assert.equal(n, trailer.length);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [10, 20]);
  assert.equal(logs.length, 2);
  const out = fs.readFileSync(file);
  assert.ok(out.equals(Buffer.concat([EXE, trailer])));
  assert.equal(magicCount(out), 2); // one frame = the magic at both ends
});

test('appendEnvelopeTrailer: another error, or a lock outlasting the attempts, is thrown', () => {
  const file = tempExe();
  let calls = 0;
  const quiet = { sleep: () => {}, log: () => {} };
  assert.throws(
    () =>
      appendEnvelopeTrailer(file, KIT, {
        ...quiet,
        append: () => {
          calls++;
          throw locked('ENOSPC');
        },
      }),
    /ENOSPC/,
  );
  assert.equal(calls, 1);

  calls = 0;
  assert.throws(
    () =>
      appendEnvelopeTrailer(file, KIT, {
        ...quiet,
        attempts: 3,
        append: () => {
          calls++;
          throw locked('EBUSY');
        },
      }),
    /EBUSY/,
  );
  assert.equal(calls, 3);
  assert.ok(fs.readFileSync(file).equals(EXE));

  // No seams: the real append, the file gets one frame.
  appendEnvelopeTrailer(file, KIT);
  assert.equal(magicCount(fs.readFileSync(file)), 2);
});
