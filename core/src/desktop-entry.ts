// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// desktop-entry.ts - reading the Linux menu entries (`.desktop` files).
//
// The [Desktop Entry] group of a `.desktop` file, its keys, and the XDG data
// directories whose `applications/` folders hold the entries. Shared by the
// launcher sync (launcher-sync.ts), the default handlers, start at login and
// the desktop's shortcuts (desktop-shortcuts.ts). No other import, so it
// unit-tests under node --test.
//==============================================================================

import path from 'node:path';
import { xdgDataHome } from './app-location';

/**
 * One `Key=value` or `Key[locale]=value` line (spaces around `=` are
 * insignificant per the spec).
 */
export const KEY_LINE = /^([A-Za-z0-9-]+)(\[[^\]\s]+\])?\s*=\s?(.*)$/;

/**
 * The [Desktop Entry] group's line range [start, end) in `lines` (start = the
 * header line), or null.
 */
export function desktopEntryGroup(lines: string[]): { start: number; end: number } | null {
  const start = lines.findIndex((l) => l.trim() === '[Desktop Entry]');
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !lines[end].trim().startsWith('[')) end++;
  return { start, end };
}

/**
 * The value of `key` (e.g. `Name`, `Comment[fr]`) in the [Desktop Entry] group,
 * or undefined.
 */
export function desktopEntryKey(text: string, key: string): string | undefined {
  const lines = String(text ?? '').split('\n');
  const group = desktopEntryGroup(lines);
  if (!group) return undefined;
  for (let i = group.start + 1; i < group.end; i++) {
    const m = KEY_LINE.exec(lines[i].replace(/\r$/, ''));
    if (m && `${m[1]}${m[2] ?? ''}` === key) return m[3];
  }
  return undefined;
}

/**
 * The XDG data directories, the user's first: `$XDG_DATA_HOME` (else
 * `~/.local/share`), then `$XDG_DATA_DIRS` (else `/usr/local/share` and
 * `/usr/share`). Only absolute paths count.
 */
export function xdgDataDirs(env: Record<string, string | undefined>, home: string): string[] {
  return [
    xdgDataHome(env, home),
    ...(env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':'),
  ].filter((d) => path.isAbsolute(d));
}
