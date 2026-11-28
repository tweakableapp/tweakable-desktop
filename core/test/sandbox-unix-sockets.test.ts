// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Real-cage test: a caged `run` cannot connect to the user's own unix sockets.
// Below Landlock ABI 9, neither the file cage, the TCP rules nor an empty netns
// stop connect() to a PATHNAME unix socket - so a caged tool could reach the
// session D-Bus (ask systemd for an UNCAGED process), ssh-agent, X11 / Wayland,
// docker. The helper denies every socket created OUTSIDE the cage
// (LANDLOCK_ACCESS_FS_RESOLVE_UNIX, ABI 9) except under --allow-unix, and every
// outside ABSTRACT socket (Landlock scope, ABI 6). Sockets the caged tree
// creates itself stay usable (dev tools' own IPC). Exercises the REAL
// makeConfinedRunner + sandbox-helper + bundled node in both Linux broker
// mechanisms (Landlock deny-TCP, and the empty netns whose broker socket is the
// one granted outside socket). Skips below ABI 9 (the residual is then a
// warning in Settings > Containment, not a cage rule).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probe, netnsAvailable, LANDLOCK_UNIX_ABI } from '../src/sandbox.ts';
import { resolveToolboxCommand } from '../src/toolbox.ts';
import { resolveNodeRuntime } from '../src/node-runtime.ts';
import { computeScope } from '../src/containment.ts';
import { start as startEgress, type EgressBroker } from '../src/egress-broker.ts';
import { makeConfinedRunner } from '../src/agent-run.ts';

const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * A server the UNCAGED test process owns - what the user's D-Bus / ssh-agent is
 * to the agent.
 */
function listen(address: string): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((c) => c.end());
    server.once('error', reject);
    server.listen(address, () => resolve(server));
  });
}

test('e2e: a caged run cannot connect to unix sockets created outside the cage', async (t) => {
  if (process.platform !== 'linux') return t.skip('Landlock unix-socket rules are Linux-only');
  const p = probe(coreRoot);
  if (!p.available) return t.skip('no Landlock cage on this machine');
  if ((p.abi ?? 0) < LANDLOCK_UNIX_ABI) {
    return t.skip(`Landlock ABI ${p.abi} < ${LANDLOCK_UNIX_ABI}: unix sockets are a residual here`);
  }
  if (!resolveNodeRuntime(coreRoot)) return t.skip('no bundled node runtime for this machine/arch');

  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-unix-app-'));
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-unix-scratch-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-unix-outside-'));
  const brokerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-unix-broker-'));
  const outside = path.join(outsideDir, 'user.sock');
  const abstract = `tw-unix-test-${process.pid}`;
  const servers = [await listen(outside), await listen(`\0${abstract}`)];
  let broker: EgressBroker | null = null;
  t.after(() => {
    for (const s of servers) s.close();
    void broker?.close();
    for (const d of [appDir, scratchDir, outsideDir, brokerDir]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
  const scope = computeScope('confined', {
    installDir: coreRoot,
    appLocationDir: appDir,
    scratchDir,
  });

  // The child tries the user's pathname socket, the user's abstract socket,
  // then a socket it creates itself in its own scratch (must keep working).
  const own = path.join(scratchDir, 'own.sock');
  const script =
    "const net=require('net');" +
    'const tryc=(label,p)=>new Promise((r)=>{const c=net.connect(p);' +
    "c.on('connect',()=>{console.log(label+'-OPEN');c.destroy();r();});" +
    "c.on('error',(e)=>{console.log(label+'-'+e.code);r();});});" +
    '(async()=>{' +
    `await tryc('OUT',${JSON.stringify(outside)});` +
    `await tryc('ABS',${JSON.stringify(`\0${abstract}`)});` +
    `const s=net.createServer((c)=>c.end()).listen(${JSON.stringify(own)},async()=>{` +
    "await tryc('OWN',s.address());s.close();process.exit(0);});})();";
  const body = (s: string): string => s.split('\n').slice(1).join('\n');
  const check = (out: string, mode: string) => {
    assert.ok(
      !out.includes('OUT-OPEN'),
      `${mode}: an outside pathname socket must be denied: ${out}`,
    );
    assert.match(out, /OUT-EACCES/, `${mode}: expected the Landlock EACCES: ${out}`);
    assert.ok(
      !out.includes('ABS-OPEN'),
      `${mode}: an outside abstract socket must be denied: ${out}`,
    );
    assert.match(out, /OWN-OPEN/, `${mode}: the cage's own socket must stay usable: ${out}`);
  };

  // 1) Landlock deny-TCP mechanism (no broker unix socket).
  const landlockRun = makeConfinedRunner({
    installDir: coreRoot,
    appDir,
    scratchDir,
    scope: () => scope,
    network: () => ({ proxyEnv: {}, brokerPort: null, brokerPipe: null, brokerUnix: null }),
    netMode: () => 'broker',
  });
  check(body(await landlockRun('node', ['-e', script])), 'landlock');

  // 2) Empty-netns mechanism: the broker's unix socket (OUTSIDE the scope, like
  //    the real $XDG_RUNTIME_DIR/tweakable-<hash>/egress.sock) is the one
  //    outside socket it may reach.
  const tb = resolveToolboxCommand(coreRoot, 'unshare');
  if ('error' in tb || !netnsAvailable(tb.file)) return; // no netns here: case 1 covered it
  broker = await startEgress({ scope, unixSocketPath: path.join(brokerDir, 'egress.sock') });
  const b = broker;
  const netnsRun = makeConfinedRunner({
    installDir: coreRoot,
    appDir,
    scratchDir,
    scope: () => scope,
    network: () => ({
      proxyEnv: b.proxyEnv(),
      brokerPort: b.address.port,
      brokerPipe: null,
      brokerUnix: b.unixPath,
    }),
    netMode: () => 'broker',
  });
  check(body(await netnsRun('node', ['-e', script])), 'netns');
  const viaBridge = body(
    await netnsRun('node', [
      '-e',
      `const c=require('net').connect(${JSON.stringify(b.unixPath)});` +
        "c.on('connect',()=>{console.log('BROKER-OPEN');c.destroy();});" +
        "c.on('error',(e)=>console.log('BROKER-'+e.code));",
    ]),
  );
  assert.match(viaBridge, /BROKER-OPEN/, `the granted broker socket must connect: ${viaBridge}`);
});
