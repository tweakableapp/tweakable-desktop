// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// callback-relay.ts - lets the user's browser reach the terminal agent's OAuth
// callback listener inside its EMPTY network namespace.
//
// Claude Code's sign-in listens on 127.0.0.1:<ephemeral> and sends the browser
// to http://localhost:<that port>/callback. In the cage's own network namespace
// that port does not exist on the user's machine, so the core (which sees the
// sign-in URL - claude-code.ts claudeCallbackPort) listens on the SAME port on
// the host's loopback and relays each connection into the namespace through the
// helper's inbound unix socket (sandbox-helper --netns-inbound): the client
// writes "<port>\n" first, the helper's forwarder connects to 127.0.0.1:<port>
// inside.
//
// Windows (the AppContainer cage): the same relay, into the helper's in-cage
// pipe (--loopback-inbound, opened from outside by its --inbound-path) - but on
// [::1] only: the host and the container share the loopback port space and
// Claude Code itself holds 127.0.0.1:<port> there (the host's browser cannot
// reach it - an AppContainer refuses loopback from outside), so the browser's
// "localhost" lands on the relay through IPv6.
//
// Only that one port, only loopback, only for a limited time (or until the
// agent session ends).
// Electron-free so it unit-tests.
//==============================================================================

import net from 'node:net';

export interface CallbackRelay {
  readonly port: number;
  close(): void;
}

const RELAY_LIFETIME_MS = 10 * 60 * 1000;

function listen(server: net.Server, port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const onError = () => resolve(false);
    server.once('error', onError);
    server.listen({ port, host, exclusive: true }, () => {
      server.off('error', onError);
      server.on('error', () => {});
      resolve(true);
    });
  });
}

/**
 * Listen on 127.0.0.1:<port> (and [::1]:<port> when IPv6 loopback exists - a
 * browser may try "localhost" as ::1 first) and relay into the namespace
 * through `inbound` (the helper's inbound unix socket, or on Windows its
 * in-cage pipe). Rejects when the IPv4 port is taken. `ipv6Only` (Windows):
 * [::1] only, rejecting when that is taken / unavailable.
 */
export async function startCallbackRelay(
  port: number,
  inbound: string,
  lifetimeMs = RELAY_LIFETIME_MS,
  opts: { ipv6Only?: boolean } = {},
): Promise<CallbackRelay> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad port ${port}`);
  const sockets = new Set<net.Socket>();
  // Half-open both ways: an end from one side ends the other (pipe), the rest
  // still flows; an error on either side drops both.
  const onConnection = (client: net.Socket) => {
    const inner = net.connect({ path: inbound, allowHalfOpen: true });
    for (const sock of [client, inner]) {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    }
    inner.on('connect', () => {
      inner.write(`${port}\n`);
      client.pipe(inner);
      inner.pipe(client);
    });
    const drop = () => {
      client.destroy();
      inner.destroy();
    };
    client.on('error', drop);
    inner.on('error', drop);
  };
  const server = () => net.createServer({ allowHalfOpen: true }, onConnection);
  const v4 = opts.ipv6Only ? null : server();
  if (v4 && !(await listen(v4, port, '127.0.0.1'))) {
    throw new Error(`127.0.0.1:${port} is already in use on this computer`);
  }
  const v6 = server();
  const v6ok = await listen(v6, port, '::1');
  if (!v4 && !v6ok) throw new Error(`[::1]:${port} is unavailable on this computer`);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    v4?.close();
    if (v6ok) v6.close();
    for (const s of sockets) s.destroy();
    sockets.clear();
  };
  const timer = setTimeout(close, lifetimeMs);
  timer.unref();
  return { port, close };
}
