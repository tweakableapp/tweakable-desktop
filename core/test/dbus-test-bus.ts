// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// dbus-test-bus.ts - for the tests of the core's D-Bus code (dbus.ts,
// desktop-shortcuts.ts): a private session bus (a real dbus-daemon on its own
// socket) for a test to talk through, and a wait for something that comes
// later.
//==============================================================================

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * D-Bus is the Linux desktop's bus: the tests that need one run there only.
 */
export const HAS_DBUS = process.platform === 'linux';

/**
 * A private session bus: its address, and how to stop it.
 */
export interface TestBus {
  address: string;
  stop: () => void;
}

/**
 * The private bus's configuration: a session bus on `socket` that anyone on it
 * may use, with NO service folders. With the system's own session
 * configuration a call to a name nobody owns would START the real program
 * installed under that name (on a desktop machine: the real portal, in place
 * of the stand-in a test stopped).
 */
const busConfig = (
  socket: string,
) => `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:path=${socket}</listen>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
`;

/**
 * Starts a dbus-daemon on a socket in a fresh temporary folder and waits until
 * it listens.
 */
export async function startTestBus(): Promise<TestBus> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-dbus-'));
  const socket = path.join(dir, 'bus');
  const config = path.join(dir, 'bus.conf');
  fs.writeFileSync(config, busConfig(socket));
  const daemon: ChildProcess = spawn(
    'dbus-daemon',
    [`--config-file=${config}`, '--nofork', '--nopidfile'],
    { stdio: 'ignore' },
  );
  let failed: Error | null = null;
  daemon.on('error', (err) => (failed = err));
  for (let i = 0; i < 200 && !fs.existsSync(socket); i++) {
    if (failed) throw failed;
    await new Promise((r) => setTimeout(r, 25));
  }
  if (!fs.existsSync(socket)) throw new Error('dbus-daemon did not start');
  return {
    address: `unix:path=${socket}`,
    stop: () => {
      daemon.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Waits until `check` returns something truthy and returns it; throws after
 * `timeoutMs`.
 */
export async function until<T>(check: () => T, timeoutMs = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}
