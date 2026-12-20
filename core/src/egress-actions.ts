// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// egress-actions.ts - the egress broker the confined runs reach the network
// through: where its Linux socket lives, starting it, and its status for the
// settings panel.
//==============================================================================

import { ipcMain } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { start as startEgress } from './egress-broker';
import { errorText } from './error-text';
import { INSTALL_DIR } from './kit-identity';
import { startPipeBridge } from './sandbox';
import { session } from './session-state';

// --- Egress broker -----------------------------------------------------------
/**
 * The Linux egress unix-socket path. It MUST be short: an AF_UNIX pathname is
 * capped at ~108 bytes (sun_path), and the per-app run-scratch dir alone
 * already overflows that (~115 chars), so a socket there fails to bind - the
 * empty-netns bridge silently dies and confined runs drop to the Landlock
 * TCP-only fallback, which cannot filter UDP.
 * So put it in the user's private runtime dir instead ($XDG_RUNTIME_DIR, a 0700
 * per-user tmpfs; /tmp as a fallback), under a per-app 0700 subdir. It needs no
 * file grant: the empty netns shares the mount namespace, and the cage allows
 * connecting to this one socket folder (agent-run.ts allowUnix - a Landlock ABI
 * below 9 does not gate unix-socket connect at all).
 */
export function linuxEgressSocketPath(name = 'egress.sock'): string | null {
  if (process.platform !== 'linux') return null;
  const hash = crypto.createHash('sha256').update(session.storeKey).digest('hex').slice(0, 10);
  // Try bases in order of preference, skipping any whose socket path would
  // overflow the 108-byte sun_path limit, and taking the first that binds.
  // $XDG_RUNTIME_DIR (/run/user/<uid>, a private 0700 per-user tmpfs,
  // auto-cleaned on logout) is preferred; os.tmpdir() honors $TMPDIR (which CAN
  // be long, hence the guard); literal /tmp is the guaranteed-short last resort
  // (~35 chars), so a usable short path essentially always exists. If somehow
  // none fit/bind, return null and the bridge is skipped - the containment pill
  // then WARNS that UDP is not blocked (never a silent leak).
  const seen = new Set<string>();
  const bases = [process.env.XDG_RUNTIME_DIR, os.tmpdir(), '/tmp'].filter(
    (b): b is string => !!b && path.isAbsolute(b),
  );
  for (const base of bases) {
    const dir = path.join(base, `tweakable-${hash}`);
    if (seen.has(dir)) continue; // os.tmpdir() is often /tmp - don't retry the same dir
    seen.add(dir);
    const sock = path.join(dir, name);
    if (sock.length > 100) continue; // safe margin under sun_path (108)
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700); // defeat umask so it stays owner-only
      return sock;
    } catch {
      /* unwritable base - try the next one */
    }
  }
  return null;
}

/**
 * Start the HTTP(S)-only loopback forward proxy that enforces the active
 * scope's host allow-list. It is the confined agent's SOLE web path
 * (agent-run.ts runs the executor through the cage with direct sockets denied +
 * this proxy in its env); the trusted shell makes its own LLM calls directly.
 */
export async function startEgressBroker(): Promise<void> {
  try {
    // Linux: also expose the broker on a unix socket (in a short-path runtime
    // dir, see linuxEgressSocketPath), so a confined `run` child in an EMPTY
    // network namespace can reach it without any direct TCP/UDP. Best-effort -
    // if it can't bind, the broker still runs on loopback TCP and agent-run
    // falls back to the Landlock deny-tcp + port-hole path (TCP-only; the
    // containment pill then warns that UDP is not blocked). Not used on
    // macOS/Windows (their sandbox profile / AppContainer block UDP directly).
    const unixSocketPath =
      process.platform === 'linux' && !session.activeScope?.unconfined
        ? linuxEgressSocketPath()
        : null;
    session.egressBroker = await startEgress({
      scope: session.activeScope ?? undefined,
      unixSocketPath,
      heldTo: () => session.networkHeldTo(false),
    });
    const s = session.egressBroker.status();
    console.log(
      `[egress] broker ready on ${s.address.host}:${s.address.port} ` +
        `(allow-list: ${s.unconfined ? 'unconfined - all hosts' : s.hosts.join(', ')})`,
    );
  } catch (e) {
    session.egressBroker = null;
    console.warn(`[egress] could not start the egress broker: ${errorText(e)}`);
  }
  // win32: a caged AppContainer child cannot reach the broker's loopback port,
  // so also stand up the named-pipe bridge in front of it. A failure is
  // non-fatal but honest: confined runs then have NO web path (file tools still
  // work; npm install would not).
  if (
    session.egressBroker &&
    process.platform === 'win32' &&
    session.activeScope &&
    !session.activeScope.unconfined
  ) {
    try {
      session.egressBridge = await startPipeBridge(
        INSTALL_DIR,
        session.activeScope,
        session.egressBroker.address.port,
      );
      console.log(`[egress] pipe bridge ready on ${session.egressBridge.pipePath}`);
    } catch (e) {
      session.egressBridge = null;
      console.warn(`[egress] could not start the pipe bridge: ${errorText(e)}`);
    }
  }
}

/**
 * What the Network part of the Containment UI shows: the allow-list + loopback
 * address, never the session token.
 */
function egressGet(): unknown {
  if (!session.egressBroker) return { running: false };
  const s = session.egressBroker.status();
  return {
    running: true,
    address: s.address,
    hosts: s.hosts,
    unconfined: s.unconfined,
    held: s.held,
  };
}

/**
 * The egress broker's status.
 */
export function registerEgressIpc(): void {
  ipcMain.handle('egress:get', () => egressGet());
}
