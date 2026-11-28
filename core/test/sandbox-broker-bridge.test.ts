// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Real-cage test: the Linux "broker" run mode reaches the egress broker over a
// UNIX SOCKET from inside an EMPTY NETWORK NAMESPACE - closing the two holes a
// Landlock deny-tcp + broker-port-hole cage alone leaves open:
//   (a) Landlock is TCP-only, so UDP egress stays OPEN (exfiltration / DNS side
//       channel);
//   (b) the port hole is address-agnostic, so a caged tool could raw-TCP ANY
//       host on the broker's (env-readable) port.
// An empty netns has neither hole: no UDP and no TCP to any host at all. The
// broker is reached instead over a filesystem unix socket (the node-proxy
// preload redials the broker host:port to it - the same mechanism as the
// Windows pipe bridge). This exercises the REAL makeConfinedRunner
// + sandbox-helper + toybox + bundled node, so a regression (netns not applied,
//   bridge not wired,
// or the file cage broken by the nesting) fails the suite. Gated on a usable
// cage + toolbox + unprivileged userns + the bundled node, so it runs on Linux
// CI and skips cleanly elsewhere.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probe, netnsAvailable } from '../src/sandbox.ts';
import { resolveToolboxCommand } from '../src/toolbox.ts';
import { resolveNodeRuntime } from '../src/node-runtime.ts';
import { computeScope } from '../src/containment.ts';
import { start as startEgress, type EgressBroker } from '../src/egress-broker.ts';
import { makeConfinedRunner } from '../src/agent-run.ts';

const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('e2e: Linux broker mode runs in an empty netns and reaches the broker over a unix socket', async (t) => {
  if (process.platform !== 'linux') return t.skip('the netns+unix bridge is Linux-only');
  if (!probe(coreRoot).available) return t.skip('no Landlock cage on this machine');
  const tb = resolveToolboxCommand(coreRoot, 'unshare');
  if ('error' in tb) return t.skip('no bundled toolbox for this machine/arch');
  if (!netnsAvailable(tb.file)) return t.skip('unprivileged user namespaces unavailable here');
  if (!resolveNodeRuntime(coreRoot)) return t.skip('no bundled node runtime for this machine/arch');

  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-bridge-app-'));
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-bridge-scratch-'));
  t.after(() => {
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(appDir, 'in.txt'), 'IN-SCOPE-OK');
  const scope = computeScope('confined', {
    installDir: coreRoot,
    appLocationDir: appDir,
    scratchDir,
  });

  // The broker with its unix bridge in the (in-scope) scratch dir. Confined
  // allow-list.
  let broker: EgressBroker;
  try {
    broker = await startEgress({ scope, unixSocketPath: path.join(scratchDir, 'egress.sock') });
  } catch (e) {
    return t.skip(`could not start the egress broker: ${e instanceof Error ? e.message : e}`);
  }
  t.after(() => void broker.close());
  assert.ok(broker.unixPath, 'the broker must expose a unix bridge socket on Linux');

  const run = makeConfinedRunner({
    installDir: coreRoot,
    appDir,
    scratchDir,
    scope: () => scope,
    network: () => ({
      proxyEnv: broker.proxyEnv(),
      brokerPort: broker.address.port,
      brokerPipe: null,
      brokerUnix: broker.unixPath,
    }),
    netMode: () => 'broker',
  });

  // The `run` result echoes the command as its first line ("$ node -e ...");
  // assert only against the OUTPUT body below it, so marker strings in the
  // script source can't satisfy a check.
  const body = (s: string): string => s.split('\n').slice(1).join('\n');

  // 1) DIRECT sockets must be dead from inside the netns - both TCP (closes
  //    (b): no address-wide port hole) and UDP (closes (a): Landlock never
  //    restricts UDP). A public IP is used so a "reachable" result would be an
  //    unambiguous escape.
  const direct = body(
    await run('node', [
      '-e',
      "const net=require('net'),dgram=require('dgram');" +
        "const t=net.connect(443,'1.1.1.1');t.on('connect',()=>console.log('TCP-OPEN'));t.on('error',e=>console.log('TCP-'+e.code));" +
        "const u=dgram.createSocket('udp4');u.on('error',e=>console.log('UDP-'+e.code));" +
        "u.send(Buffer.from('x'),53,'1.1.1.1',e=>console.log('UDP-'+(e?e.code:'OPEN')));" +
        'setTimeout(()=>process.exit(0),1500);',
    ]),
  );
  assert.ok(
    !direct.includes('TCP-OPEN'),
    `direct TCP must be blocked by the empty netns: ${direct}`,
  );
  assert.ok(
    !direct.includes('UDP-OPEN'),
    `direct UDP must be blocked by the empty netns: ${direct}`,
  );
  assert.match(direct, /TCP-E[A-Z]+/, `expected a TCP network error: ${direct}`);
  assert.match(direct, /UDP-E[A-Z]+/, `expected a UDP network error: ${direct}`);

  // 2) The broker IS reachable over the unix bridge: the preload redials the
  //    broker host:port (from the proxy env) to the unix socket, so a raw
  //    CONNECT to an OFF-LIST host comes back as the broker's own 403 refusal -
  //    offline-safe (no upstream needed) and proof the bridge carries traffic
  //    (a broken bridge would be ECONNREFUSED/ENETUNREACH, not an HTTP status).
  const viaBridge = body(
    await run('node', [
      '-e',
      "const net=require('net');const u=new URL(process.env.HTTPS_PROXY);" +
        "const auth='Basic '+Buffer.from(u.username+':'+u.password).toString('base64');" +
        'const c=net.connect(Number(u.port),u.hostname);' +
        "c.on('connect',()=>c.write('CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\nProxy-Authorization: '+auth+'\\r\\n\\r\\n'));" +
        "c.on('data',d=>{console.log('PROXY '+d.toString().split('\\r\\n')[0]);c.end();});" +
        "c.on('error',e=>console.log('BRIDGE-'+e.code));setTimeout(()=>process.exit(0),2500);",
    ]),
  );
  assert.match(
    viaBridge,
    /PROXY HTTP\/1\.1 403/,
    `the confined child must reach the broker over the unix bridge and get its 403 for an off-list host: ${viaBridge}`,
  );

  // 3) The FILE cage still holds under the netns wrap: in-scope read works,
  //    out-of-scope denied.
  const inScope = await run('cat', [path.join(appDir, 'in.txt')]);
  assert.match(
    inScope,
    /IN-SCOPE-OK/,
    `an in-scope read must work inside the netns cage: ${inScope}`,
  );
  const outScope = await run('cat', ['/etc/passwd']);
  assert.ok(!outScope.includes('root:'), `an out-of-scope read must be denied: ${outScope}`);
});
