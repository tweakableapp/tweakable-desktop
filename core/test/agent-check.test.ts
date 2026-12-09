// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-check.ts - the parts every agent's version test shares: one caged run
// (runCheckLaunch), launched again when the Windows in-cage forwarder lost its
// port.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import { runCheckLaunch } from '../src/agent-check.ts';
import { WIN_FORWARDER_FAILURE } from '../src/claude-code.ts';

test('runCheckLaunch: one run, cleaned up; a lost forwarder is launched again, three times at most', async () => {
  const cwd = os.tmpdir();
  const node = (code: string) => ({ file: process.execPath, args: ['-e', code], env: {} });
  const lost = `process.stderr.write(${JSON.stringify(`${WIN_FORWARDER_FAILURE} taken`)}); process.exit(8)`;
  let launches = 0;
  let cleanups = 0;
  const once = await runCheckLaunch({
    launch: () => ({
      ...node('console.log(process.env.DBG_MARK); process.exit(3)'),
      cleanup: () => cleanups++,
    }),
    cwd,
    timeoutMs: 20_000,
    prepare: (cmd) => ({ ...cmd, env: { ...cmd.env, DBG_MARK: 'prepared' } }),
  });
  assert.deepEqual(once, { code: 3, output: 'prepared\n' });
  assert.equal(cleanups, 1);
  // An exit 8 without the forwarder's words is an answer, not a retry.
  const plain = await runCheckLaunch({
    launch: () => (launches++, node('process.exit(8)')),
    cwd,
    timeoutMs: 20_000,
  });
  assert.equal(plain.code, 8);
  assert.equal(launches, 1);
  launches = 0;
  cleanups = 0;
  const second = await runCheckLaunch({
    launch: () => ({
      ...node(++launches === 1 ? lost : 'console.log("up")'),
      cleanup: () => cleanups++,
    }),
    cwd,
    timeoutMs: 20_000,
  });
  assert.deepEqual(second, { code: 0, output: 'up\n' });
  assert.deepEqual([launches, cleanups], [2, 2]);
  launches = 0;
  const never = await runCheckLaunch({
    launch: () => (launches++, node(lost)),
    cwd,
    timeoutMs: 20_000,
  });
  assert.equal(never.code, 8);
  assert.equal(launches, 3);
  const none = await runCheckLaunch({
    launch: () => {
      throw new Error('no helper');
    },
    cwd,
    timeoutMs: 20_000,
  });
  const why = 'could not prepare the sandbox: Error: no helper';
  assert.deepEqual(none, { code: null, output: why, error: why });
});
