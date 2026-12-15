// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// launch-forward.ts - the fast hand-over: a launch of a copy that ALREADY RUNS
// tells the running core what it was asked (come to the front, open these
// files, or nothing for a background launch) and ends, before the rest of the
// core is even loaded.
//
// Why: every launch is its own core process (instance-lock.ts), so a
// double-click on a file whose app already runs starts a second core only to
// pass the path along. Going through the whole startup for that (load every
// module, wait for Electron, open core.db, resolve the app) cost ~165 ms
// measured, of which the hand-over itself is 4 ms. Done first, from boot.ts,
// it is ~55 ms, and the second process is gone at once.
//
// How: resolve the app folder this launch means (the SAME classification as
// the normal launch: app-location.ts classifyAppLaunch), find that copy's lock
// file, and - only when its record names a live core running THAT folder - send
// it the command over the lock's own channel (instance-probe-sync.ts). The
// running core's answer `ok` ends this launch. Anything else (no lock, a stale
// or closing holder, a record from an older core, any doubt about the mode or
// the folder, any error) returns null and the launch goes on as if no hand-over
// existed: this file can only ever SKIP work, never change what a launch does.
//
// The lock file sits under `<userData>/apps/<appId>/...`, and the appId is
// settled by the normal launch from core.db (app-identity.ts: the id a location
// was first bound to). core.db is not open here, so the id is taken from the
// install path (an installed copy: always its bound id) or from the manifest
// slug (a dev work tree: its bound id unless the slug was edited since). A
// wrong guess finds no lock, or one whose record names another folder - and
// the launch goes on as usual. The record's `appDir` is the proof, not the
// guess.
//
// Not on macOS: there a file for a running app arrives as an Apple event in
// the running process, with no second launch to shorten.
//
// Electron-free and fs-light, so it unit-tests under node --test; boot.ts
// injects the runtime values.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { isValidAppId } from './app-identity';
import {
  type AppLocationInputs,
  appStoreDirOf,
  classifyAppLaunch,
  deriveAppSlug,
  deriveCloneSlug,
} from './app-location';
import { EXIT_CODE_FILE_ENV } from './exit-code-file';
import {
  INSTANCE_FOCUS_COMMAND,
  INSTANCE_OPEN_FILES_COMMAND,
  INSTANCE_PING_COMMAND,
  type InstanceLockRecord,
  type InstanceReply,
  instanceLockPath,
  pidAlive,
  readInstanceLock,
} from './instance-lock';
import { BACKGROUND_LAUNCH_FLAG, isPlainAppLaunch } from './launch-mode';
import { encodeOpenFiles, launchDocuments } from './open-files';

/**
 * Set to `1` to turn the fast hand-over off (every launch then goes through
 * the whole startup): a way to compare, and to rule it out when diagnosing a
 * launch.
 */
export const NO_FAST_HANDOVER_ENV = 'TWEAKABLE_NO_FAST_HANDOVER';

/**
 * What the fast hand-over needs from the process: the launch classification's
 * own inputs, plus where the launch was started and the core's private store.
 */
export interface LaunchForwardInputs extends AppLocationInputs {
  /**
   * process.defaultApp: a dev `electron <core>` launch, whose argv[1] is the
   * core folder and not an argument.
   */
  defaultApp: boolean;
  cwd: string;
  /**
   * The core's userData dir (asked for only once a launch is a candidate).
   */
  userDataDir: () => string;
}

/**
 * A running copy this launch can hand over to, and what to tell it.
 */
export interface LaunchForwardTarget {
  /**
   * The copy's store key, as the launch logs it: `<appId>` or
   * `<appId>/<cloneSlug>`.
   */
  storeKey: string;
  lockFile: string;
  record: InstanceLockRecord;
  /**
   * The lock command to send: open-files, ping (a background launch) or focus.
   */
  command: string;
  /**
   * How many files / links the command carries.
   */
  files: number;
  background: boolean;
}

/**
 * A hand-over that was done: the running core's pid, and the line the launch
 * logs before it ends (the same wording as the normal launch's).
 */
export interface LaunchForwardDone {
  pid: number;
  message: string;
}

/**
 * The `slug` of the manifest in this folder, or null. A plain read: the value
 * only ever picks which lock file to look at (see the file header).
 */
function manifestSlug(appDir: string): string | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(appDir, 'tweakable.json'), 'utf8')) as {
      slug?: unknown;
    };
    return typeof manifest.slug === 'string' ? manifest.slug.trim() : null;
  } catch {
    return null;
  }
}

/**
 * The running copy this launch can hand over to, or null when the launch must
 * go on as usual. Never throws.
 */
export function findLaunchForwardTarget(inp: LaunchForwardInputs): LaunchForwardTarget | null {
  try {
    if (inp.platform === 'darwin') return null;
    if (inp.env[NO_FAST_HANDOVER_ENV] === '1' || inp.env[EXIT_CODE_FILE_ENV]) return null;
    if (!isPlainAppLaunch(inp.argv)) return null;
    // Which folder the normal launch would run. Only a plain answer counts: a
    // copy to re-create, several apps or none are the normal launch's to
    // handle (and nothing of those runs yet).
    const decision = classifyAppLaunch({ ...inp, onIgnored: undefined });
    if (decision.kind !== 'dir') return null;
    const appDir = decision.dir;
    const appId = deriveAppSlug(appDir) ?? manifestSlug(appDir);
    if (!isValidAppId(appId)) return null;
    const cloneSlug = deriveCloneSlug(appDir);
    const lockFile = instanceLockPath(appStoreDirOf(inp.userDataDir(), appId, cloneSlug));
    const record = readInstanceLock(lockFile);
    // The record must name THIS folder (a core older than this file wrote
    // none: the normal launch handles it) and a live process.
    if (!record || record.appDir !== appDir || !pidAlive(record.pid)) return null;
    // The documents of this launch, read as the normal launch reads them.
    const items = launchDocuments(inp.argv.slice(inp.defaultApp ? 2 : 1), inp.cwd).paths;
    const background = inp.argv.includes(BACKGROUND_LAUNCH_FLAG);
    const command = launchLockCommand(items, background);
    return {
      storeKey: cloneSlug ? `${appId}/${cloneSlug}` : appId,
      lockFile,
      record,
      command,
      files: items.length,
      background,
    };
  } catch {
    return null;
  }
}

/**
 * Hand this launch over to the running copy when there is one: `probe` sends
 * the command and waits for the answer (instance-probe-sync.ts
 * probeInstanceReplySync). Null = nothing handed over (no running copy, or it
 * did not answer `ok`): the launch goes on as usual.
 */
export function forwardLaunch(
  inp: LaunchForwardInputs,
  probe: (rec: InstanceLockRecord, command: string) => InstanceReply | null,
): LaunchForwardDone | null {
  const target = findLaunchForwardTarget(inp);
  if (!target) return null;
  let reply: InstanceReply | null;
  try {
    reply = probe(target.record, target.command);
  } catch {
    return null;
  }
  if (reply !== 'ok') return null;
  return {
    pid: target.record.pid,
    message: alreadyRunningLine(
      target.storeKey,
      target.record.pid,
      target.files,
      target.background,
      ' (fast hand-over)',
    ),
  };
}

/**
 * The instance-lock command of a launch (here and main.ts): open its files,
 * else - a background launch - only check the copy is alive, else bring it to
 * the front.
 */
export function launchLockCommand(files: readonly string[], background: boolean): string {
  if (files.length) return `${INSTANCE_OPEN_FILES_COMMAND} ${encodeOpenFiles([...files])}`;
  return background ? INSTANCE_PING_COMMAND : INSTANCE_FOCUS_COMMAND;
}

/**
 * The line a launch logs when its copy already runs and it ends (here and
 * main.ts); `how` is added before the period.
 */
export function alreadyRunningLine(
  storeKey: string,
  pid: number,
  files: number,
  background: boolean,
  how = '',
): string {
  const running = `[core] launch: "${storeKey}" is already running (core pid ${pid})`;
  return background && !files
    ? `${running} - background launch, left as is; this launch quits${how}.`
    : `${running} - asked it to come to the front` +
        `${files ? ` and open ${files} file(s)` : ''}; this launch quits${how}.`;
}
