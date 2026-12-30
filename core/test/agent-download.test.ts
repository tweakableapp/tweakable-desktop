// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-download.ts - the checks every downloaded agent CLI's install shares
// (Grok Build, Antigravity, Mistral Vibe): a version's form, a checksum's
// form, an executable's first bytes.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  downloadFile,
  executableMagicOk,
  failedLine,
  isAgentReleaseVersion,
  isSha256Hex,
  isSha512Hex,
} from '../src/agent-download.ts';
import { translator } from '../src/i18n.ts';

test('isAgentReleaseVersion: plain X.Y.Z only, of bounded length', () => {
  for (const v of ['1.0.97', '3.2.7', '1.5.25', '0.0.0', '9999.9999.999999']) {
    assert.equal(isAgentReleaseVersion(v), true, v);
  }
  for (const v of ['v3.2.7', '3.2', '3.2.7-beta', '3.2.7.1', '12345.0.0', '1.0.1234567', '', 3]) {
    assert.equal(isAgentReleaseVersion(v), false, String(v));
  }
});

test('isSha512Hex / isSha256Hex: lower-case hex of the exact length', () => {
  assert.equal(isSha512Hex('a'.repeat(128)), true);
  assert.equal(isSha512Hex('0123456789abcdef'.repeat(8)), true);
  assert.equal(isSha512Hex('A'.repeat(128)), false, 'upper case');
  assert.equal(isSha512Hex('a'.repeat(127)), false);
  assert.equal(isSha512Hex('a'.repeat(129)), false);
  assert.equal(isSha512Hex(`${'a'.repeat(127)}g`), false);
  assert.equal(isSha256Hex('f'.repeat(64)), true);
  assert.equal(isSha256Hex('F'.repeat(64)), false, 'upper case');
  assert.equal(isSha256Hex('f'.repeat(63)), false);
  assert.equal(isSha256Hex('f'.repeat(128)), false, 'a SHA-512 is not a SHA-256');
  assert.equal(isSha256Hex(`sha256:${'f'.repeat(64)}`), false);
});

test('executableMagicOk: ELF on Linux, Mach-O 64-bit or universal on macOS, MZ on Windows', () => {
  const elf = Uint8Array.of(0x7f, 0x45, 0x4c, 0x46);
  const macho = Uint8Array.of(0xcf, 0xfa, 0xed, 0xfe);
  const universal = Uint8Array.of(0xca, 0xfe, 0xba, 0xbe);
  const mz = Uint8Array.of(0x4d, 0x5a, 0x90, 0x00);
  const html = new TextEncoder().encode('<!DO');
  assert.equal(executableMagicOk('linux', elf), true);
  assert.equal(executableMagicOk('macos', macho), true);
  assert.equal(executableMagicOk('macos', universal), true);
  assert.equal(executableMagicOk('windows', mz), true);
  for (const os of ['linux', 'macos', 'windows'] as const) {
    assert.equal(executableMagicOk(os, html), false, `${os}: an error page`);
    assert.equal(executableMagicOk(os, new Uint8Array(0)), false, `${os}: an empty file`);
  }
  assert.equal(executableMagicOk('linux', mz), false);
  assert.equal(executableMagicOk('macos', elf), false);
  assert.equal(executableMagicOk('windows', elf), false);
  assert.equal(executableMagicOk('linux', elf.subarray(0, 3)), false, 'a truncated file');
});

test("a download's failure and its log line are worded in the install's language", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-agent-download-'));
  try {
    const es = translator('es');
    const notFound = (async () => new Response('gone', { status: 404 })) as typeof fetch;
    const got = await downloadFile('https://example.invalid/x', path.join(dir, 'x'), {
      fetchImpl: notFound,
      stallMs: 5000,
      onOutput: () => {},
      hash: 'sha256',
      maxBytes: 1024,
      tr: es,
    });
    assert.deepEqual(got, { error: 'el servidor respondió 404' });
    assert.equal(failedLine(es, 'x'), '  falló: x\n');
    assert.equal(failedLine(translator('ja'), 'x'), '  失敗しました：x\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
