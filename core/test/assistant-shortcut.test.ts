// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The assistant's global summon shortcut (src/assistant-shortcut.ts) - what may
// be stored, what a key press in Settings records, and how each OS names it.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acceleratorFromKeyEvent,
  canonicalAccelerator,
  DEFAULT_ASSISTANT_SHORTCUT,
  displayAccelerator,
  normalizeAssistantShortcut,
} from '../src/assistant-shortcut';

test('the default is Ctrl+Shift+Alt+A (Cmd on macOS), and is itself canonical', () => {
  assert.equal(DEFAULT_ASSISTANT_SHORTCUT, 'CommandOrControl+Shift+Alt+A');
  assert.equal(canonicalAccelerator(DEFAULT_ASSISTANT_SHORTCUT), DEFAULT_ASSISTANT_SHORTCUT);
});

test('canonicalAccelerator: known modifiers once, in a fixed order, then one known key', () => {
  assert.equal(
    canonicalAccelerator('alt+shift+commandorcontrol+a'),
    'CommandOrControl+Shift+Alt+A',
  );
  assert.equal(canonicalAccelerator('Control+F5'), 'Control+F5');
  assert.equal(canonicalAccelerator('Super+Space'), 'Super+Space');
  assert.equal(canonicalAccelerator('Alt+/'), 'Alt+/');
  for (const bad of [
    'A', // no modifier: would grab a plain letter everywhere
    'Shift+A', // Shift alone is no better
    'Control+Shift', // no key
    'Control+Control+A',
    'Hyper+A',
    'Control+Enter', // not a key we offer
    'Control+',
    'Control++',
    '',
    42,
    null,
    `Control+${'A'.repeat(200)}`,
  ]) {
    assert.equal(canonicalAccelerator(bad), null, String(bad));
  }
});

test('normalizeAssistantShortcut: on + the default unless a usable setting is stored', () => {
  const def = { enabled: true, accelerator: DEFAULT_ASSISTANT_SHORTCUT };
  assert.deepEqual(normalizeAssistantShortcut(undefined), def);
  assert.deepEqual(normalizeAssistantShortcut({ accelerator: 'A' }), def);
  assert.deepEqual(normalizeAssistantShortcut({ enabled: false, accelerator: 'alt+f9' }), {
    enabled: false,
    accelerator: 'Alt+F9',
  });
  assert.deepEqual(normalizeAssistantShortcut('junk'), def);
});

const press = (
  code: string,
  mods: Partial<Record<'ctrl' | 'alt' | 'shift' | 'meta', boolean>>,
) => ({
  code,
  ctrlKey: !!mods.ctrl,
  altKey: !!mods.alt,
  shiftKey: !!mods.shift,
  metaKey: !!mods.meta,
});

test('acceleratorFromKeyEvent: the OS main modifier is recorded as CommandOrControl', () => {
  // Ctrl+Shift+Alt+A on Linux / Windows, Cmd+Shift+Option+A on macOS: both are
  // the default.
  const pc = press('KeyA', { ctrl: true, shift: true, alt: true });
  const mac = press('KeyA', { meta: true, shift: true, alt: true });
  assert.equal(acceleratorFromKeyEvent(pc, 'linux'), DEFAULT_ASSISTANT_SHORTCUT);
  assert.equal(acceleratorFromKeyEvent(pc, 'win32'), DEFAULT_ASSISTANT_SHORTCUT);
  assert.equal(acceleratorFromKeyEvent(mac, 'darwin'), DEFAULT_ASSISTANT_SHORTCUT);
  // The other one keeps its own name.
  assert.equal(acceleratorFromKeyEvent(press('KeyK', { meta: true }), 'linux'), 'Super+K');
  assert.equal(acceleratorFromKeyEvent(press('KeyK', { ctrl: true }), 'darwin'), 'Control+K');
  // The physical key, whatever the layout prints on it.
  assert.equal(acceleratorFromKeyEvent(press('Digit7', { alt: true }), 'linux'), 'Alt+7');
  assert.equal(
    acceleratorFromKeyEvent(press('F12', { ctrl: true }), 'linux'),
    'CommandOrControl+F12',
  );
});

test('acceleratorFromKeyEvent: nothing yet for a modifier alone, Shift alone, or an unsupported key', () => {
  assert.equal(
    acceleratorFromKeyEvent(press('ShiftLeft', { shift: true, ctrl: true }), 'linux'),
    null,
  );
  assert.equal(acceleratorFromKeyEvent(press('KeyA', { shift: true }), 'linux'), null);
  assert.equal(acceleratorFromKeyEvent(press('KeyA', {}), 'linux'), null);
  assert.equal(acceleratorFromKeyEvent(press('Enter', { ctrl: true }), 'linux'), null);
});

test("displayAccelerator: each OS's own key names", () => {
  assert.equal(displayAccelerator(DEFAULT_ASSISTANT_SHORTCUT, 'linux'), 'Ctrl+Shift+Alt+A');
  assert.equal(displayAccelerator(DEFAULT_ASSISTANT_SHORTCUT, 'win32'), 'Ctrl+Shift+Alt+A');
  assert.equal(displayAccelerator(DEFAULT_ASSISTANT_SHORTCUT, 'darwin'), 'Cmd+Shift+Option+A');
  assert.equal(displayAccelerator('Super+K', 'win32'), 'Win+K');
  assert.equal(displayAccelerator('Super+K', 'linux'), 'Super+K');
  assert.equal(displayAccelerator('Control+K', 'darwin'), 'Ctrl+K');
});
