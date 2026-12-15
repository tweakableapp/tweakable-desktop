// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Per-copy single-instance lock for the core.
//
// Every launch of a copy runs its OWN core process (one core per app, not one
// per machine), so "open the app again from the Start menu / Dock / a launcher
// while it is already running" starts a SECOND core for the SAME copy. Without
// this lock, that second core would spawn a second app process, which loses the
// app's OWN Electron single-instance lock and quits with no window - and the
// second core would read that as "The app failed to start" and raise the
// recovery dialog over an app that is visibly running. What the user means is
// simply "bring my app to the front".
//
// So the core claims a lock PER COPY (keyed on the copy's private store dir,
// which is the identity of a running copy) right after it resolves which copy
// it launches - before any window, splash, license gate or spawn. A later
// launch of the same copy finds the lock, asks the running core (over a
// loopback control socket) to bring its app to the front, and quits quietly.
// Two DIFFERENT copies (or apps) never share a lock, so they still run side by
// side.
//
// Why not Electron's `app.requestSingleInstanceLock()`: it is keyed on the
// core's userData, which is shared by every app + copy hosted by this core - it
// would serialize ALL of them behind the first core launched, and the lock
// holder has no reply channel to tell a second launch "that one is not mine, go
// ahead". This lock is per copy and answers.
//
// Mechanics (electron-free, so it unit-tests under node --test): the holder
// listens on an ephemeral loopback TCP port and writes `{pid, port, token}` to
// the lock file. A newcomer reads the file and PROBES it: connect, send
// `<token> <command>`, expect `ok`. Any failure (no file, dead pid, refused
// connection, timeout, wrong reply) means the record is STALE (a crashed /
// killed core) and the newcomer takes over. The token (random, in a
// user-private file) keeps an unrelated local process from driving the command
// channel; the commands are harmless anyway (focus, open files, apply an update
// the user just installed).
//
// A holder that is SHUTTING DOWN (its app window was closed; the app process
// can take a few seconds to die, and the core waits for it) answers `closing`
// instead of `ok`. The newcomer then waits for that core's process to end and
// claims the copy itself - otherwise a relaunch in that gap would be told
// "already running" and quit, so nothing would open at all.
//==============================================================================

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * The lock file's name inside a copy's private store dir
 * (`<userData>/apps/<appId>[/user-apps/<slug>]`, app-location.ts
 * appStoreDirOf).
 */
export const INSTANCE_LOCK_FILE = 'instance.json';
/**
 * The one command a newcomer sends: "you are already running this copy - bring
 * it to the front".
 */
export const INSTANCE_FOCUS_COMMAND = 'focus';
/**
 * A command that does nothing: asks only "is this copy's core alive?"
 * (isInstanceRunning).
 */
export const INSTANCE_PING_COMMAND = 'ping';
/**
 * `open-files <json paths>`: like focus, plus "open these files" - the newcomer
 * was launched by a file manager's "Open with" while this copy already runs
 * (open-files.ts encodes / decodes the list).
 */
export const INSTANCE_OPEN_FILES_COMMAND = 'open-files';
/**
 * `update`: like focus, plus "the user just replaced this app with an installed
 * version - apply it now" (the install receiver left the update-pending marker
 * in this copy's store; app-update.ts).
 */
export const INSTANCE_UPDATE_COMMAND = 'update';
/**
 * The longest command line the control server reads (an open-files list of up
 * to OPEN_FILES_MAX paths).
 */
const MAX_COMMAND_LINE = 512 * 1024;

export interface InstanceLockRecord {
  pid: number;
  port: number;
  token: string;
  startedAt: number;
  /**
   * The app folder the holder runs (its resolved work tree), when it said so.
   * The fast hand-over (launch-forward.ts) only talks to a holder that runs
   * the very folder its own launch resolves to.
   */
  appDir?: string;
}

export interface InstanceLockHeld {
  kind: 'acquired';
  record: InstanceLockRecord;
  /**
   * Set when a closing holder was found and waited for: its pid + how long the
   * wait took (ms).
   */
  waitedForClosing?: { pid: number; ms: number };
  /**
   * Close the control socket + remove the lock file (only if it is still ours).
   * Synchronous so a quit path can call it without awaiting (the process may be
   * about to exit).
   */
  release(): void;
}

export interface InstanceLockRunning {
  kind: 'running';
  /**
   * The live holder that acknowledged our command.
   */
  pid: number;
}

export type InstanceLockResult = InstanceLockHeld | InstanceLockRunning;

/**
 * How long a probe waits for the holder to answer. Loopback answers in
 * milliseconds; a holder that is alive but wedged for longer than this is
 * treated as stale (the newcomer takes over, which is the better outcome for
 * the user than a silent exit).
 */
const PROBE_TIMEOUT_MS = 1500;
/**
 * How long a newcomer waits for a CLOSING holder's process to end before taking
 * over anyway. Covers the core's own worst case: its 10s force-kill deadline on
 * a wedged app quit (app-process.ts).
 */
const CLOSING_WAIT_MS = 15_000;
const CLOSING_POLL_MS = 100;

/**
 * What a holder answers a newcomer: `ok` = running, the command was done;
 * `closing` = shutting down, come back once I am gone.
 */
export type InstanceReply = 'ok' | 'closing';
/**
 * How many times acquisition retries when a racing launch wrote the lock file
 * between our probe and our exclusive create (two launches in the same
 * instant). Each retry re-probes the racer's record.
 */
const ACQUIRE_ATTEMPTS = 3;

export function readInstanceLock(lockFile: string): InstanceLockRecord | null {
  let text: string;
  try {
    text = fs.readFileSync(lockFile, 'utf8');
  } catch {
    return null;
  }
  try {
    const rec = JSON.parse(text) as Partial<InstanceLockRecord>;
    if (
      !rec ||
      typeof rec.pid !== 'number' ||
      typeof rec.port !== 'number' ||
      typeof rec.token !== 'string' ||
      !rec.token
    ) {
      return null;
    }
    return {
      pid: rec.pid,
      port: rec.port,
      token: rec.token,
      startedAt: typeof rec.startedAt === 'number' ? rec.startedAt : 0,
      ...(typeof rec.appDir === 'string' && rec.appDir ? { appDir: rec.appDir } : {}),
    };
  } catch {
    return null; // corrupt / half-written = stale
  }
}

/**
 * True when a process with this pid exists (signal 0 = existence check). EPERM
 * means it exists but belongs to another user - still "exists". Any other error
 * (ESRCH) = gone.
 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Send `command` to the holder described by `rec`, and resolve its answer: `ok`
 * (alive, ours - the token matched - and the command was done), `closing`
 * (alive and ours, but shutting down), or null on any failure, which the caller
 * treats as a stale record.
 */
export function probeInstanceReply(
  rec: InstanceLockRecord,
  command: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<InstanceReply | null> {
  return new Promise((resolve) => {
    let settled = false;
    let reply = '';
    const parsed = (): InstanceReply | null => {
      const r = reply.trim();
      return r === 'ok' || r === 'closing' ? r : null;
    };
    const done = (r: InstanceReply | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(r);
    };
    const sock = net.connect({ host: '127.0.0.1', port: rec.port });
    const timer = setTimeout(() => done(null), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(`${rec.token} ${command}\n`));
    sock.on('data', (chunk: string) => {
      reply += chunk;
      if (reply.includes('\n')) done(parsed());
    });
    sock.on('end', () => done(parsed()));
    sock.on('error', () => done(null));
    sock.on('close', () => done(null));
  });
}

/**
 * True when a core holds this copy's lock right now (running or closing): its
 * record names a live pid AND that core answers a ping with our token, so a
 * stale record whose pid was reused reads as not running. Lets a caller leave a
 * running copy's state alone (an uninstall's grant revoke).
 */
export async function isInstanceRunning(
  lockFile: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  const rec = readInstanceLock(lockFile);
  if (!rec || !pidAlive(rec.pid)) return false;
  return (await probeInstanceReply(rec, INSTANCE_PING_COMMAND, timeoutMs)) !== null;
}

/**
 * Wait until `pid` has exited, polling; false if it is still alive after
 * `timeoutMs`.
 */
async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (pidAlive(pid)) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, CLOSING_POLL_MS));
  }
  return true;
}

/**
 * The holder's control server: one line per connection, `<token> <command>`. A
 * bad token gets `denied`; a good one runs `onCommand` and answers what it
 * returns (`ok` by default, `closing` while the holder shuts down). Bound to
 * loopback on an ephemeral port.
 */
function startControlServer(
  token: string,
  onCommand: (command: string) => InstanceReply | void,
): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((sock) => {
      let buf = '';
      sock.setEncoding('utf8');
      sock.setTimeout(PROBE_TIMEOUT_MS, () => sock.destroy());
      sock.on('error', () => {});
      sock.on('data', (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl < 0) {
          if (buf.length > MAX_COMMAND_LINE) sock.destroy(); // not our protocol
          return;
        }
        const line = buf.slice(0, nl).trim();
        buf = '';
        const sp = line.indexOf(' ');
        const gotToken = sp < 0 ? line : line.slice(0, sp);
        const command = sp < 0 ? '' : line.slice(sp + 1).trim();
        if (gotToken !== token) {
          sock.end('denied\n');
          return;
        }
        let answer: InstanceReply = 'ok';
        try {
          if (onCommand(command) === 'closing') answer = 'closing';
        } catch {
          // A failing handler must not keep the newcomer waiting - it did its
          // part.
        }
        sock.end(`${answer}\n`);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('instance lock: control server has no TCP address'));
        return;
      }
      server.unref(); // never keeps a process alive on its own
      resolve({ server, port: addr.port });
    });
  });
}

/**
 * Claim the lock at `lockFile` (its directory must exist). If a LIVE holder
 * answers `ok`, the result is `running` (the holder was already told to focus).
 * A holder that answers `closing` is waited for (until its process has exited,
 * at most `closingWaitMs`), then claimed over. Otherwise this process becomes
 * the holder and `onCommand` receives later newcomers' commands (return
 * `closing` from it while shutting down). Never throws on a stale/corrupt
 * file - only on a real I/O failure creating the lock (the caller decides; the
 * core logs and launches anyway).
 */
export async function acquireInstanceLock(
  lockFile: string,
  onCommand: (command: string) => InstanceReply | void,
  opts: {
    probeTimeoutMs?: number;
    command?: string;
    closingWaitMs?: number;
    /**
     * The app folder this core runs, written into the record (see
     * InstanceLockRecord.appDir).
     */
    appDir?: string;
  } = {},
): Promise<InstanceLockResult> {
  const command = opts.command ?? INSTANCE_FOCUS_COMMAND;
  let waitedForClosing: InstanceLockHeld['waitedForClosing'];
  for (let attempt = 1; attempt <= ACQUIRE_ATTEMPTS; attempt++) {
    const existing = readInstanceLock(lockFile);
    if (existing) {
      // Fast path: a dead pid is stale without a probe (a still-listening port
      // cannot be its).
      const reply = pidAlive(existing.pid)
        ? await probeInstanceReply(existing, command, opts.probeTimeoutMs)
        : null;
      if (reply === 'ok') return { kind: 'running', pid: existing.pid };
      if (reply === 'closing') {
        // Shutting down: wait for that core to be gone (its app included - the
        // core waits for it), so this launch never races a dying app for the
        // same copy. After the wait - or its timeout, a holder wedged that long
        // being as good as gone - claim the copy as if the record were stale.
        const t0 = Date.now();
        await waitForPidExit(existing.pid, opts.closingWaitMs ?? CLOSING_WAIT_MS);
        waitedForClosing = { pid: existing.pid, ms: Date.now() - t0 };
      }
      try {
        fs.unlinkSync(lockFile); // stale - reclaim
      } catch {
        // already gone (or a racer removed it) - the exclusive create below
        // decides
      }
    }
    const token = crypto.randomBytes(16).toString('hex');
    const { server, port } = await startControlServer(token, onCommand);
    const record: InstanceLockRecord = {
      pid: process.pid,
      port,
      token,
      startedAt: Date.now(),
      ...(opts.appDir ? { appDir: opts.appDir } : {}),
    };
    const last = attempt === ACQUIRE_ATTEMPTS;
    try {
      // Exclusive create: a racing launch that wrote between our read and this
      // write makes it fail with EEXIST, and we loop to probe ITS record
      // instead of clobbering it. On the last attempt write unconditionally -
      // never leave the user with no app because of a race.
      fs.writeFileSync(lockFile, JSON.stringify(record), { flag: last ? 'w' : 'wx' });
    } catch (err) {
      server.close();
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
    return {
      kind: 'acquired',
      record,
      ...(waitedForClosing ? { waitedForClosing } : {}),
      release: () => releaseLock(lockFile, record, server),
    };
  }
  // Unreachable (the last attempt writes unconditionally), kept for the type
  // checker.
  throw new Error('instance lock: could not acquire');
}

function releaseLock(lockFile: string, ours: InstanceLockRecord, server: net.Server): void {
  server.close();
  const current = readInstanceLock(lockFile);
  // Only remove OUR record - a newcomer that took over a stale file of ours
  // must keep its own.
  if (current && current.pid === ours.pid && current.port === ours.port) {
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // already gone
    }
  }
}

/**
 * The lock file for a copy's private store dir.
 */
export function instanceLockPath(appStoreDir: string): string {
  return path.join(appStoreDir, INSTANCE_LOCK_FILE);
}
