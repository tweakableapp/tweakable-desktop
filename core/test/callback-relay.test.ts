// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// callback-relay.ts - the host-side listener that lets the user's browser reach
// the terminal agent's OAuth callback inside its empty network namespace. A
// fake "inbound socket" (what the helper's forwarder listens on) checks the
// relay's protocol: the target port as the first line, then the browser's bytes
// both ways. Plus: a taken port is refused, close() stops it.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startCallbackRelay } from '../src/callback-relay.ts';

const unix = process.platform !== 'win32';

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

function request(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = net.connect(port, '127.0.0.1');
    let got = '';
    c.on('connect', () => c.end(text));
    c.on('data', (b) => (got += b.toString()));
    c.on('end', () => resolve(got));
    c.on('error', reject);
  });
}

test(
  'the relay forwards a browser connection into the namespace with the port header',
  { skip: !unix },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-relay-'));
    const inbound = path.join(dir, 'in.sock');
    const seen: string[] = [];
    const fake = net.createServer((c) => {
      let buf = '';
      c.on('data', (b) => {
        buf += b.toString();
        if (buf.endsWith('\n\n')) {
          seen.push(buf);
          c.end('HTTP/1.1 302 Found\r\n\r\n');
        }
      });
    });
    await new Promise<void>((r) => fake.listen(inbound, () => r()));
    const port = await freePort();
    const relay = await startCallbackRelay(port, inbound);
    try {
      assert.equal(relay.port, port);
      const answer = await request(port, 'GET /callback?code=x\n\n');
      assert.equal(answer, 'HTTP/1.1 302 Found\r\n\r\n');
      assert.deepEqual(seen, [`${port}\nGET /callback?code=x\n\n`]);
      // A port already taken on this computer is refused (the browser would
      // reach someone else).
      await assert.rejects(startCallbackRelay(port, inbound), /already in use/);
    } finally {
      relay.close();
      fake.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // Closed: the port is free again.
    const again = net.createServer();
    await new Promise<void>((r, j) => again.once('error', j).listen(port, '127.0.0.1', () => r()));
    again.close();
  },
);

test('ipv6Only (Windows): [::1] only, 127.0.0.1 left to its holder, relayed into a pipe', async (t) => {
  // Is there an IPv6 loopback here at all (some containers have none)?
  const probe = net.createServer();
  const v6 = await new Promise<boolean>((r) => {
    probe.once('error', () => r(false));
    probe.listen(0, '::1', () => r(true));
  });
  probe.close();
  if (!v6) return t.skip('no IPv6 loopback on this machine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-relay6-'));
  // The helper's in-cage pipe on Windows, an inbound socket elsewhere - the
  // relay dials either.
  const inbound = unix
    ? path.join(dir, 'in.sock')
    : `\\\\.\\pipe\\tw-relay6-${process.pid}-${Date.now()}`;
  const fake = net.createServer((c) =>
    c.once('data', (b) => c.end(`GOT ${JSON.stringify(b.toString())}`)),
  );
  await new Promise<void>((r) => fake.listen(inbound, () => r()));
  // Claude Code's own listener on 127.0.0.1:<port> (in the cage, sharing the
  // port space).
  const holder = net.createServer();
  await new Promise<void>((r) => holder.listen(0, '127.0.0.1', () => r()));
  const port = (holder.address() as net.AddressInfo).port;
  const relay = await startCallbackRelay(port, inbound, undefined, { ipv6Only: true });
  try {
    const answer = await new Promise<string>((resolve, reject) => {
      const c = net.connect(port, '::1');
      let got = '';
      c.on('connect', () => c.write('GET /callback\n'));
      c.on('data', (b) => (got += b.toString()));
      c.on('end', () => resolve(got));
      c.on('error', reject);
    });
    assert.equal(answer, `GOT ${JSON.stringify(`${port}\nGET /callback\n`)}`);
    // [::1]:<port> taken -> refused, never a silent fallback to 127.0.0.1.
    await assert.rejects(
      startCallbackRelay(port, inbound, undefined, { ipv6Only: true }),
      /unavailable/,
    );
  } finally {
    relay.close();
    holder.close();
    fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the relay closes itself after its lifetime', { skip: !unix }, async () => {
  const port = await freePort();
  const relay = await startCallbackRelay(port, '/nonexistent/in.sock', 50);
  await new Promise((r) => setTimeout(r, 150));
  const s = net.createServer();
  await new Promise<void>((r, j) => s.once('error', j).listen(port, '127.0.0.1', () => r()));
  s.close();
  relay.close();
});
