// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// open-files.ts - "Open with <app>": the files the OS hands an app.
//
// A file manager's "Open with" (and a default-app double-click) runs the app's
// launcher with the files as arguments (`Exec=... --app=<appSlug> %U` on
// Linux). The launcher runs the CORE, not the app, so the core is the one that
// must pick the files out of its argv and hand them to the app it starts - or,
// when that copy is already running, pass them over the per-copy instance lock
// to the core that runs it.
// The core only forwards PATHS: it never opens them. The app (unconfined - only
// the agent is caged) reads them itself, the same as a file the user picks in
// its own open dialog.
// A LINK the app is registered for (`mailto:...` - file-associations.ts
// declaredUrlSchemes) comes the same way and travels in the same lists, beside
// the paths: an item is either an absolute path or such a link
// (splitOpenItems). The app gets the links on their own channel.
//
// Electron-free, so it unit-tests under node --test.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeclarableUrlScheme } from './file-associations';

/**
 * At most this many files per launch / hand-over (a "select all + Open with" on
 * a huge folder must not build an unbounded command line for the app's stdin or
 * the instance-lock socket).
 */
export const OPEN_FILES_MAX = 200;

/**
 * The longest link forwarded (a `mailto:` with a whole message body in it is
 * a few KB).
 */
export const OPEN_URL_MAX_LENGTH = 16 * 1024;

/**
 * `raw` as a link to hand the app, or null: a `<scheme>:` an app may declare
 * (isDeclarableUrlScheme - never `file:`, `http:`, ...), at most
 * OPEN_URL_MAX_LENGTH, no control character (one line on every channel). The
 * link is kept as given; the app parses it.
 */
export function openableUrl(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length > OPEN_URL_MAX_LENGTH) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
  if (!m || !isDeclarableUrlScheme(m[1].toLowerCase())) return null;
  return raw;
}

/**
 * An opened-items list (launchDocuments / decodeOpenFiles) split into the local
 * paths and the links (openableUrl).
 */
export function splitOpenItems(items: readonly string[]): { paths: string[]; urls: string[] } {
  const paths: string[] = [];
  const urls: string[] = [];
  for (const item of items) {
    if (path.isAbsolute(item) || path.win32.isAbsolute(item)) paths.push(item);
    else if (openableUrl(item)) urls.push(item);
  }
  return { paths, urls };
}

/**
 * The core flags of a NORMAL launch that take their value as the NEXT argument
 * (`--app <slug>`), so that value is never mistaken for a file. Every other
 * flag is a lone `--x` or `--x=<v>` (Chromium's switches included). The CLI
 * modes with valued flags (--install-app, --verify-artifact, ...) never reach
 * the normal launch, which is the only one that reads documents.
 */
const VALUED_FLAGS = new Set(['--app', '--app-dir']);

/**
 * The raw document arguments of a launch: every positional argument (not a
 * flag, not a valued flag's value). `args` is argv WITHOUT the executable (and
 * without the app path of a dev `electron .`).
 */
export function documentArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (VALUED_FLAGS.has(a)) {
      i++; // its value is the next argument
      continue;
    }
    if (a.startsWith('-') || !a) continue;
    out.push(a);
  }
  return out;
}

/**
 * A document argument as an absolute local path, or null when it is not an
 * existing local file / folder (a `file://` URL - what `%U` may pass - becomes
 * its path; a relative path resolves against `cwd`; any other URL scheme is not
 * a local file).
 */
export function resolveDocumentArg(raw: string, cwd: string): string | null {
  let p = raw;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    if (!raw.toLowerCase().startsWith('file://')) return null;
    try {
      p = fileURLToPath(raw);
    } catch {
      return null;
    }
  }
  const abs = path.resolve(cwd, p);
  try {
    fs.statSync(abs);
  } catch {
    return null;
  }
  return abs;
}

/**
 * The documents a launch was asked to open: `raw` = the argv entries they came
 * from (so a core RESTART can leave them out - replayed, they would open
 * again), `paths` = the usable items - absolute paths, and links (openableUrl)
 * for an argument that is not a local file (deduped, capped at
 * OPEN_FILES_MAX).
 */
export function launchDocuments(
  args: readonly string[],
  cwd: string,
): { raw: string[]; paths: string[] } {
  const raw = documentArgs(args);
  const paths: string[] = [];
  for (const r of raw) {
    const p = resolveDocumentArg(r, cwd) ?? openableUrl(r);
    if (p && !paths.includes(p)) paths.push(p);
    if (paths.length >= OPEN_FILES_MAX) break;
  }
  return { raw, paths };
}

/**
 * `paths` plus the documents the OS handed over OUTSIDE argv - macOS sends
 * "Open with" files as `open-file` events, never as arguments: only absolute
 * paths of existing local files / folders are kept, deduped, capped at
 * OPEN_FILES_MAX.
 */
export function withOpenedDocuments(paths: readonly string[], opened: readonly string[]): string[] {
  const out = paths.slice(0, OPEN_FILES_MAX);
  for (const p of opened) {
    if (out.length >= OPEN_FILES_MAX) break;
    if (!path.isAbsolute(p)) continue;
    const abs = resolveDocumentArg(p, path.sep);
    if (abs && !out.includes(abs)) out.push(abs);
  }
  return out;
}

/**
 * `items` plus the links the OS handed over OUTSIDE argv - macOS sends a link
 * the app is registered for as an `open-url` event: only openable links
 * (openableUrl) are kept, deduped, capped at OPEN_FILES_MAX.
 */
export function withOpenedUrls(items: readonly string[], urls: readonly string[]): string[] {
  const out = items.slice(0, OPEN_FILES_MAX);
  for (const u of urls) {
    if (out.length >= OPEN_FILES_MAX) break;
    if (openableUrl(u) && !out.includes(u)) out.push(u);
  }
  return out;
}

/**
 * One line of JSON for a command channel (stdin / the instance-lock socket):
 * the items (paths and links), capped.
 */
export function encodeOpenFiles(paths: readonly string[]): string {
  return JSON.stringify(paths.slice(0, OPEN_FILES_MAX));
}

/**
 * Parse what encodeOpenFiles produced, from an UNTRUSTED channel: only absolute
 * path strings and openable links (openableUrl) survive (no newline - an item
 * can't smuggle a second command line), capped; anything malformed is [].
 */
export function decodeOpenFiles(text: string): string[] {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  return v
    .filter(
      (p): p is string =>
        typeof p === 'string' &&
        p.length > 0 &&
        ((path.isAbsolute(p) && !/[\r\n\0]/.test(p)) || openableUrl(p) !== null),
    )
    .slice(0, OPEN_FILES_MAX);
}

/**
 * `args` with the given raw document arguments removed (what a core restart
 * replays).
 */
export function withoutDocumentArgs(args: readonly string[], raw: readonly string[]): string[] {
  const drop = [...raw];
  return args.filter((a) => {
    const i = drop.indexOf(a);
    if (i < 0) return true;
    drop.splice(i, 1);
    return false;
  });
}
