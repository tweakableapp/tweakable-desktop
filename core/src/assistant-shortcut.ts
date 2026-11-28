// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// assistant-shortcut.ts - the global shortcut that summons the assistant from
// anywhere. The user can change it or turn it off (Settings > Assistant); it is
// one setting for every app of this Kit major (core.db), since only one process
// can hold a global shortcut.
//
// An accelerator is stored in Electron's syntax
// (`CommandOrControl+Shift+Alt+A`): one or more modifiers, then ONE key. It
// must have a modifier other than Shift - a plain letter (or Shift+letter)
// grabbed system-wide would break typing everywhere. Pure (no Electron), so the
// panel can use it too (recording a key press, showing the shortcut in the OS's
// words) and it unit-tests under node --test.
//==============================================================================

/**
 * The default: Ctrl+Shift+Alt+A (Cmd+Shift+Option+A on macOS) - rarely taken by
 * another program.
 */
export const DEFAULT_ASSISTANT_SHORTCUT = 'CommandOrControl+Shift+Alt+A';

export interface AssistantShortcutSetting {
  enabled: boolean;
  accelerator: string;
}

/**
 * The modifiers, in the order a canonical accelerator lists them.
 */
const MODIFIERS = ['CommandOrControl', 'Command', 'Control', 'Super', 'Shift', 'Alt'] as const;
type Modifier = (typeof MODIFIERS)[number];

/**
 * The keys a shortcut may end with: KeyboardEvent.code -> Electron's key name.
 */
const KEY_BY_CODE: Readonly<Record<string, string>> = (() => {
  const map: Record<string, string> = {
    Space: 'Space',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    Insert: 'Insert',
    Delete: 'Delete',
    Comma: ',',
    Period: '.',
    Slash: '/',
    Semicolon: ';',
    Quote: "'",
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Minus: '-',
    Equal: '=',
    Backquote: '`',
  };
  for (let c = 65; c <= 90; c++) map[`Key${String.fromCharCode(c)}`] = String.fromCharCode(c);
  for (let d = 0; d <= 9; d++) map[`Digit${d}`] = String(d);
  for (let f = 1; f <= 24; f++) map[`F${f}`] = `F${f}`;
  return map;
})();
const KEYS = new Set(Object.values(KEY_BY_CODE));

/**
 * `acc` in canonical form (known modifiers, each once, in MODIFIERS order, then
 * one known key), or null when it is not a usable shortcut (no key, an unknown
 * token, or no modifier besides Shift).
 */
export function canonicalAccelerator(acc: unknown): string | null {
  if (typeof acc !== 'string' || acc.length > 100) return null;
  const tokens = acc.split('+');
  // A trailing `+` key is not one of ours; a `++` leaves an empty token - both
  // rejected below.
  const key = (tokens.pop() ?? '').toLowerCase();
  const keyName = [...KEYS].find((k) => k.toLowerCase() === key);
  if (!keyName) return null;
  const mods = new Set<Modifier>();
  for (const t of tokens) {
    const m = MODIFIERS.find((x) => x.toLowerCase() === t.toLowerCase());
    if (!m || mods.has(m)) return null;
    mods.add(m);
  }
  if (![...mods].some((m) => m !== 'Shift')) return null;
  return [...MODIFIERS.filter((m) => mods.has(m)), keyName].join('+');
}

/**
 * The stored setting with its defaults applied: on, the default shortcut (also
 * for an unusable stored one).
 */
export function normalizeAssistantShortcut(value: unknown): AssistantShortcutSetting {
  const v = (value && typeof value === 'object' ? value : {}) as Partial<AssistantShortcutSetting>;
  return {
    enabled: v.enabled !== false,
    accelerator: canonicalAccelerator(v.accelerator) ?? DEFAULT_ASSISTANT_SHORTCUT,
  };
}

/**
 * The accelerator a key press in the "record a shortcut" field means, or null
 * while it is not one yet (a modifier alone, an unsupported key, Shift as the
 * only modifier). The main modifier of the OS (Ctrl, or Cmd on macOS) is
 * recorded as `CommandOrControl`, so the default reads the same everywhere.
 */
export function acceleratorFromKeyEvent(
  e: { code: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean },
  platform: string,
): string | null {
  const key = KEY_BY_CODE[e.code];
  if (!key) return null;
  const mac = platform === 'darwin';
  const mods: string[] = [];
  if (mac ? e.metaKey : e.ctrlKey) mods.push('CommandOrControl');
  if (mac ? e.ctrlKey : e.metaKey) mods.push(mac ? 'Control' : 'Super');
  if (e.shiftKey) mods.push('Shift');
  if (e.altKey) mods.push('Alt');
  return canonicalAccelerator([...mods, key].join('+'));
}

/**
 * How the OS names a shortcut: `Ctrl+Shift+Alt+A`; on macOS
 * `Cmd+Shift+Option+A`; on Windows `Win` for Super.
 */
export function displayAccelerator(acc: string, platform: string): string {
  const mac = platform === 'darwin';
  const names: Record<string, string> = {
    CommandOrControl: mac ? 'Cmd' : 'Ctrl',
    Command: 'Cmd',
    Control: 'Ctrl',
    Super: mac ? 'Cmd' : platform === 'win32' ? 'Win' : 'Super',
    Shift: 'Shift',
    Alt: mac ? 'Option' : 'Alt',
  };
  return acc
    .split('+')
    .map((t) => names[t] ?? t)
    .join('+');
}
