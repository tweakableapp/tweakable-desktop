// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-updates.ts - keeping a terminal agent's private copy on its vendor's
// release channel, each version TESTED before use (Claude Code:
// claude-code-updates.ts, Codex: codex-updates.ts). The core pins a known-good
// version (the first install, and the fallback); on top of it, once a day when
// the terminal agent starts, it reads the channel's version, installs a newer
// one SIDE BY SIDE, tests it (claude-code-check.ts / codex-check.ts) and only
// then makes it the one used at the next start - never mid-session. A version
// that fails its test (or that the user rolled back from) is skipped for good;
// the previous version is kept for a one-click rollback, older ones removed.
//
// The state lives in <dataRoot>/tools/<agent>/state.json (removing the folder =
// uninstall).
// Electron-free so it unit-tests; terminal-agents.ts drives it.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './atomic-file';
import { compareVersions } from './version-compare';

export interface AgentTestRecord {
  version: string;
  ok: boolean;
  /**
   * ISO time
   */
  at: string;
  detail: string;
}

export interface AgentUpdateState {
  /**
   * The version in use (installed + passed its test); null = the core's pinned
   * version.
   */
  current: string | null;
  /**
   * The version used before `current`, kept installed for a rollback.
   */
  previous: string | null;
  /**
   * The last registry check (ISO) and the channel's version then (Claude Code:
   * Anthropic's `stable` tag; Codex: the newest week-old release -
   * codex-updates.ts).
   */
  lastCheckAt: string | null;
  latestStable: string | null;
  /**
   * Why the last check could not read the registry (cleared by the next good
   * one).
   */
  lastCheckError: string | null;
  /**
   * The last version tested before use, and how it went.
   */
  lastTest: AgentTestRecord | null;
  /**
   * Versions never to pick again: failed their test, or the user rolled back
   * from them.
   */
  skipped: string[];
}

export const UPDATE_STATE_FILE = 'state.json';
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

/**
 * Run an agent's first install (the terminal panel's consent card), then tell
 * the assistant panel the agent changed - once it succeeded - so Settings reads
 * its status again (the version note, Grok's model list). Without it, Settings
 * says "Not installed yet" until a restart (measured with Grok). A failed or
 * thrown install notifies nothing.
 */
export async function installThenNotify<R extends { ok: boolean }>(
  install: () => Promise<R>,
  notify: () => void,
): Promise<R> {
  const result = await install();
  if (result.ok) notify();
  return result;
}

export function isVersion(v: unknown): v is string {
  return typeof v === 'string' && VERSION_RE.test(v);
}

export function emptyUpdateState(): AgentUpdateState {
  return {
    current: null,
    previous: null,
    lastCheckAt: null,
    latestStable: null,
    lastCheckError: null,
    lastTest: null,
    skipped: [],
  };
}

/**
 * Read the state, keeping only well-formed fields (a hand-edited / corrupt file
 * never breaks a start).
 */
export function readUpdateState(toolsDir: string): AgentUpdateState {
  const s = emptyUpdateState();
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(toolsDir, UPDATE_STATE_FILE), 'utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    return s;
  }
  if (!raw || typeof raw !== 'object') return s;
  const str = (v: unknown) => (typeof v === 'string' && v.length <= 2000 ? v : null);
  if (isVersion(raw.current)) s.current = raw.current;
  if (isVersion(raw.previous)) s.previous = raw.previous;
  s.lastCheckAt = str(raw.lastCheckAt);
  if (isVersion(raw.latestStable)) s.latestStable = raw.latestStable;
  s.lastCheckError = str(raw.lastCheckError);
  const t = raw.lastTest as Record<string, unknown> | null;
  if (t && isVersion(t.version) && typeof t.ok === 'boolean' && str(t.at)) {
    s.lastTest = { version: t.version, ok: t.ok, at: str(t.at)!, detail: str(t.detail) ?? '' };
  }
  if (Array.isArray(raw.skipped)) s.skipped = [...new Set(raw.skipped.filter(isVersion))];
  return s;
}

export function writeUpdateState(toolsDir: string, state: AgentUpdateState): void {
  fs.mkdirSync(toolsDir, { recursive: true });
  const file = path.join(toolsDir, UPDATE_STATE_FILE);
  writeFileAtomic(file, JSON.stringify(state, null, 2));
}

/**
 * The version a start uses: the tested `current` when it is installed, else the
 * pinned one - or the pinned one when a newer core pins a newer version than
 * `current` (and it is installed).
 */
export function activeVersion(
  state: AgentUpdateState,
  pinned: string,
  installed: (version: string) => boolean,
): string {
  const current = state.current && installed(state.current) ? state.current : null;
  if (!current) return pinned;
  return compareVersions(pinned, current) > 0 && installed(pinned) ? pinned : current;
}

/**
 * What to install + test next: the newest of the channel's version and the
 * core's pin, when it is newer than the active version and not skipped; else
 * null.
 */
export function updateTarget(
  state: AgentUpdateState,
  stable: string | null,
  pinned: string,
  active: string,
): string | null {
  const candidates = [stable, pinned].filter(
    (v): v is string => isVersion(v) && !state.skipped.includes(v),
  );
  if (!candidates.length) return null;
  const best = candidates.reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b));
  return compareVersions(best, active) > 0 ? best : null;
}

/**
 * Record how installing + testing `version` went (onto the freshly re-read
 * state). `active` = the version a start uses NOW: when it is already `version`
 * or newer, another Tweakable process (an older core without the update lock,
 * or a concurrent start) installed it meanwhile, so a failure here is stale
 * (typically npm's ENOENT from that process removing a shared folder) and is
 * not recorded - a version in use must never show as failed. A download failure
 * is retried at the next check; a version that FAILED its test is skipped for
 * good.
 */
export function recordUpdateResult(
  state: AgentUpdateState,
  r: {
    version: string;
    ok: boolean;
    detail: string;
    at: string;
    downloaded: boolean;
    active: string;
  },
): AgentUpdateState {
  if (!r.ok && compareVersions(r.active, r.version) >= 0) return state;
  const next: AgentUpdateState = {
    ...state,
    lastTest: { version: r.version, ok: r.ok, at: r.at, detail: r.detail },
  };
  if (r.ok) {
    if (r.active !== r.version) next.previous = r.active;
    next.current = r.version;
  } else if (r.downloaded) {
    next.skipped = [...new Set([...state.skipped, r.version])];
  }
  return next;
}

/**
 * The test record Settings shows: a failure of the version in use (or an older
 * one) is dropped - it is stale (another process installed that version
 * meanwhile, see recordUpdateResult).
 */
export function shownLastTest(state: AgentUpdateState, active: string): AgentTestRecord | null {
  const t = state.lastTest;
  return t && !t.ok && compareVersions(active, t.version) >= 0 ? null : t;
}

/**
 * One update run per agent ON THE MACHINE: every Tweakable core process (each
 * app, each Kit major) shares the tools folder, so the in-process guard is not
 * enough. An exclusive lock file holding the owner's pid; a lock whose owner
 * has exited (or older than UPDATE_LOCK_MAX_MS - a pid can be reused) is taken
 * over. Returns the release function, or null when another live process holds
 * it.
 */
export const UPDATE_LOCK_FILE = 'update.lock';
export const UPDATE_LOCK_MAX_MS = 60 * 60 * 1000;

export function acquireUpdateLock(
  toolsDir: string,
  opts: { pid?: number; now?: number; isAlive?: (pid: number) => boolean } = {},
): (() => void) | null {
  const pid = opts.pid ?? process.pid;
  const now = opts.now ?? Date.now();
  const isAlive = opts.isAlive ?? pidAlive;
  const file = path.join(toolsDir, UPDATE_LOCK_FILE);
  fs.mkdirSync(toolsDir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid, at: now }), { flag: 'wx' });
      return () => {
        try {
          const held = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: unknown };
          if (held.pid === pid) fs.rmSync(file, { force: true });
        } catch {
          // Already gone (or unreadable): nothing to release.
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    let held: { pid?: unknown; at?: unknown } = {};
    try {
      held = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof held;
    } catch {
      // Unreadable (half-written by a crashed owner): treated as stale.
    }
    const live =
      typeof held.pid === 'number' &&
      typeof held.at === 'number' &&
      now - held.at < UPDATE_LOCK_MAX_MS &&
      now >= held.at &&
      isAlive(held.pid);
    if (live) return null;
    fs.rmSync(file, { force: true });
  }
  return null;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = alive, owned by another user.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function dueForCheck(state: AgentUpdateState, now: number): boolean {
  if (!state.lastCheckAt) return true;
  const last = Date.parse(state.lastCheckAt);
  return !Number.isFinite(last) || now - last >= CHECK_INTERVAL_MS || now < last;
}

/**
 * The release a "newest soaked" channel adopts at `now` (pure; Codex's and
 * Mistral Vibe's rule): the NEWEST of `items` out for at least `soakMs` that
 * no later patch of its own x.y line replaced (a quick follow-up patch means
 * the release had a problem: the patch must age itself). An item with no time
 * (`at` null) is never adopted but still replaces the older patches of its
 * line. Null when none qualifies.
 */
export function soakedRelease<T extends { version: string; at: number | null }>(
  items: readonly T[],
  now: number,
  soakMs: number,
): T | null {
  const line = (v: string) => v.split('.').slice(0, 2).join('.');
  const replaced = (v: string) =>
    items.some((o) => line(o.version) === line(v) && compareVersions(o.version, v) > 0);
  const soaked = items.filter((i) => i.at !== null && now - i.at >= soakMs && !replaced(i.version));
  if (!soaked.length) return null;
  return soaked.reduce((a, b) => (compareVersions(a.version, b.version) >= 0 ? a : b));
}

/**
 * The file of an agent's own channel record beside its update state (the
 * downloads a release state.json cannot hold - Antigravity, Mistral Vibe): its
 * own file, so an older core that rewrites state.json (keeping only the
 * fields it knows) never drops it.
 */
export const CHANNEL_FILE = 'channel.json';

/**
 * The channel record's JSON object and its `build` (one of `builds`' keys), or
 * null when the file is missing or unreadable, not an object, or of no known
 * build - the caller then starts from an empty record. Its other fields are
 * the caller's to check.
 */
export function readChannelFile<B extends string>(
  toolsDir: string,
  builds: Readonly<Record<B, unknown>>,
): { build: B; raw: Record<string, unknown> } | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(toolsDir, CHANNEL_FILE), 'utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.build !== 'string' || !Object.hasOwn(builds, raw.build)) return null;
  return { build: raw.build as B, raw };
}

export function writeChannelFile(toolsDir: string, record: unknown): void {
  fs.mkdirSync(toolsDir, { recursive: true });
  writeFileAtomic(path.join(toolsDir, CHANNEL_FILE), JSON.stringify(record, null, 2));
}

/**
 * Remove every installed version folder not in `keep` (plus leftover staging
 * folders). Returns the removed names. Only x.y.z / x.y.z.partial[-<pid>]
 * folders are touched - never state.json or anything else. A staging folder of
 * a LIVE process (an install in flight elsewhere) is left alone.
 */
const STAGING_RE = /^(.+)\.partial(?:-(\d+))?$/;

export function pruneInstalls(
  toolsDir: string,
  keep: readonly string[],
  isAlive: (pid: number) => boolean = pidAlive,
): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(toolsDir);
  } catch {
    return removed;
  }
  for (const name of names) {
    const staging = STAGING_RE.exec(name);
    const base = staging ? staging[1] : name;
    if (!isVersion(base)) continue;
    if (!staging && keep.includes(base)) continue;
    if (staging?.[2] && isAlive(Number(staging[2]))) continue;
    fs.rmSync(path.join(toolsDir, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}
