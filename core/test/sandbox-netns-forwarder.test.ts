// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Real-cage test: the helper's own EMPTY network namespace + forwarder
// (sandbox-helper --netns), the terminal agent's strong network mode. Through
// the REAL prebuilt helper and the bundled node: inside, direct TCP and UDP go
// nowhere; 127.0.0.1:<proxy port> reaches a unix socket OUTSIDE (the broker's);
// a listener inside on an ephemeral port (Claude Code's OAuth callback) is
// reachable from the host through the inbound socket + the core's callback
// relay. The program keeps the caller's uid (not a mapped root), and the
// forwarder exits with it. Skips without Landlock / unprivileged user
// namespaces / the bundled node.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probe, helperNetnsUsable, linuxConfinedArgv } from '../src/sandbox.ts';
import { resolveNodeRuntime, nodeInvocation } from '../src/node-runtime.ts';
import { computeScope } from '../src/containment.ts';
import { startCallbackRelay } from '../src/callback-relay.ts';

const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('e2e: --netns: no direct network, the proxy port reaches the broker socket, the callback is relayed in', async (t) => {
  if (process.platform !== 'linux') return t.skip('the helper netns is Linux-only');
  if (!probe(coreRoot).available) return t.skip('no Landlock cage on this machine');
  if (!helperNetnsUsable(coreRoot)) return t.skip('unprivileged user namespaces unavailable here');
  const rt = resolveNodeRuntime(coreRoot);
  const node = rt ? nodeInvocation(rt, 'node') : null;
  if (!node) return t.skip('no bundled node runtime for this machine/arch');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-nsf-'));
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  const brokerSock = path.join(dir, 'broker.sock');
  const inbound = path.join(dir, 'in.sock');
  const portFile = path.join(work, 'port.txt');
  // The "broker": echoes what arrives over its unix socket.
  const broker = net.createServer((c) => c.once('data', (b) => c.end(`BROKER:${b}`)));
  await new Promise<void>((r) => broker.listen(brokerSock, () => r()));
  t.after(() => {
    broker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const proxyPort = 40000 + (process.pid % 20000);
  const scope = computeScope('confined', {
    installDir: coreRoot,
    appLocationDir: work,
    scratchDir: work,
  });

  const script = `
const net = require('net'), dgram = require('dgram'), fs = require('fs');
const log = (s) => console.log(s);
log('UID ' + process.getuid());
const t = net.connect(443, '1.1.1.1');
t.on('connect', () => log('TCP-OPEN')); t.on('error', (e) => log('TCP-' + e.code));
const u = dgram.createSocket('udp4');
u.on('error', (e) => log('UDP-' + e.code));
u.send(Buffer.from('x'), 53, '1.1.1.1', (e) => log('UDP-' + (e ? e.code : 'OPEN')));
const p = net.connect(${proxyPort}, '127.0.0.1');
p.on('connect', () => p.write('hello')); p.on('data', (d) => log('PROXY ' + d));
p.on('error', (e) => log('PROXY-' + e.code));
const srv = net.createServer((c) => c.once('data', (d) => { log('INBOUND ' + String(d).trim()); c.end('CALLBACK-OK'); srv.close(); }));
srv.listen(0, '127.0.0.1', () => fs.writeFileSync(${JSON.stringify(portFile)}, String(srv.address().port)));
setTimeout(() => process.exit(0), 8000);
`;
  const confined = linuxConfinedArgv(
    coreRoot,
    scope,
    node.file,
    [...node.prefixArgs, '-e', script],
    {
      denyTcp: true,
      allowTcpPorts: [proxyPort],
      allowTcpBindPorts: [0],
      netns: { proxyPort, proxySocket: brokerSock, inboundSocket: inbound },
    },
  );
  const child = spawn(confined.file, confined.args, {
    env: { ...process.env, ...node.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (b: Buffer) => (out += b.toString()));
  child.stderr.on('data', (b: Buffer) => (out += b.toString()));
  const exited = new Promise((r) => child.on('close', r));

  // Act as the browser: the callback port inside, reached from the host through
  // the relay.
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(portFile) && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(portFile), `the caged listener never started: ${out}`);
  const port = Number(fs.readFileSync(portFile, 'utf8'));
  const relay = await startCallbackRelay(port, inbound);
  const answer = await new Promise<string>((resolve, reject) => {
    const c = net.connect(port, '127.0.0.1');
    let got = '';
    c.on('connect', () => c.write('GET /callback\n'));
    c.on('data', (b) => (got += b.toString()));
    c.on('end', () => resolve(got));
    c.on('error', reject);
  });
  relay.close();
  await exited;

  assert.equal(answer, 'CALLBACK-OK', out);
  assert.match(out, /INBOUND GET \/callback/);
  assert.match(out, new RegExp(`UID ${process.getuid!()}\\b`), 'the caller keeps its own uid');
  assert.ok(!out.includes('TCP-OPEN'), `direct TCP must be dead: ${out}`);
  assert.ok(!out.includes('UDP-OPEN'), `direct UDP must be dead: ${out}`);
  assert.match(out, /UDP-E[A-Z]+/, out);
  assert.match(out, /PROXY BROKER:hello/, `the proxy port must reach the broker socket: ${out}`);
  // The forwarder ended with the program (its inbound socket does not answer).
  await new Promise((r) => setTimeout(r, 300));
  const stillThere = await new Promise<boolean>((resolve) => {
    const c = net.connect(inbound);
    c.on('connect', () => {
      c.destroy();
      resolve(true);
    });
    c.on('error', () => resolve(false));
  });
  assert.equal(stillThere, false, 'the forwarder must exit with the confined program');
});
