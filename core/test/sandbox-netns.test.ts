// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Real-cage test: the "no network" run mode (an empty network namespace)
// actually enforced by the REAL cage. On a Linux kernel too old for Landlock
// TCP rules (ABI < 4) the confined `run` tool falls back to running the command
// inside an empty netns (`unshare -n -r` OUTSIDE the Landlock helper), giving
// it NO network at all while the file cage still holds. This proves both halves
// against the real sandbox-helper + toybox, so a regression (netns not applied,
// or the file cage broken by the nesting) fails the suite. Gated on a usable
// cage + toolbox + unprivileged userns, so it runs on Linux CI and skips
// cleanly elsewhere.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnConfined, probe, netnsAvailable } from '../src/sandbox.ts';
import { resolveToolboxCommand } from '../src/toolbox.ts';
import { computeScope } from '../src/containment.ts';

const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('e2e: the "no network" mode isolates the network AND keeps the file cage', async (t) => {
  if (!probe(coreRoot).available) return t.skip('no Landlock cage on this machine');
  const tbRoute = resolveToolboxCommand(coreRoot, 'wget');
  if ('error' in tbRoute) return t.skip('no bundled toolbox for this machine/arch');
  const toolbox = tbRoute.file; // the toybox multicall binary (also runs `unshare`)
  if (!netnsAvailable(toolbox)) return t.skip('unprivileged user namespaces unavailable here');

  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-netns-app-'));
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(appDir, 'in.txt'), 'IN-SCOPE-OK');
  const scope = computeScope('confined', { installDir: coreRoot, appLocationDir: appDir });

  // A host-side HTTP server the caged child must NOT be able to reach from
  // inside the netns.
  const srv = http.createServer((_q, r) => r.end('REACHED-THE-NETWORK'));
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', () => res()));
  const port = (srv.address() as net.AddressInfo).port;
  t.after(() => srv.close());

  // Run a toybox applet through the cage WITH the netns wrap (last arg = the
  // toolbox for unshare).
  const runCaged = (appletArgs: string[]): Promise<string> =>
    new Promise((resolve) => {
      const child = spawnConfined(
        coreRoot,
        scope,
        toolbox,
        appletArgs,
        { stdio: ['ignore', 'pipe', 'pipe'] },
        {},
        toolbox,
      );
      let out = '';
      child.stdout?.on('data', (d: Buffer) => (out += d));
      child.stderr?.on('data', (d: Buffer) => (out += d));
      child.on('error', (e) => resolve('SPAWN-ERR: ' + e.message));
      child.on('close', () => resolve(out));
    });

  // 1) Network must be UNREACHABLE (empty netns) - the loopback server is not
  //    reached.
  const netOut = await runCaged(['wget', '-O-', `http://127.0.0.1:${port}/`]);
  assert.ok(
    !netOut.includes('REACHED-THE-NETWORK'),
    `the netns must block all network, but the child reached the server: ${netOut}`,
  );
  assert.match(
    netOut,
    /unreachable|refused|no route|error|fail/i,
    `expected a network error: ${netOut}`,
  );

  // 2) The FILE cage still holds under the netns: an in-scope read works...
  const inScope = await runCaged(['cat', path.join(appDir, 'in.txt')]);
  assert.match(inScope, /IN-SCOPE-OK/, 'an in-scope read must still work inside the netns cage');

  // ...and an out-of-scope read is DENIED (not the file's real contents).
  const outScope = await runCaged(['cat', '/etc/passwd']);
  assert.ok(
    !outScope.includes('root:'),
    `an out-of-scope read must be denied by the file cage, got: ${outScope}`,
  );
});
