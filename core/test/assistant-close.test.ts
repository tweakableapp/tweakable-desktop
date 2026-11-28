// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The assistant-dismiss rule (assistant-close.ts) - hide while an app is (or is
// about to be) running, quit the core when nothing is. A core whose app never
// started must not survive invisibly (no window, no tray icon, holding the
// global shortcut) once its assistant is dismissed - while every "the app is on
// its way" state still just hides it.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quitsCoreOnAssistantClose, type AssistantCloseState } from '../src/assistant-close.ts';

const idle: AssistantCloseState = {
  appRunning: false,
  applying: false,
  relaunchInFlight: false,
  recoveryOpen: false,
};

test('nothing running, nothing in flight -> dismissing the assistant quits the core', () => {
  assert.equal(quitsCoreOnAssistantClose(idle), true);
});

test('a running app keeps the core alive (the assistant only hides)', () => {
  assert.equal(quitsCoreOnAssistantClose({ ...idle, appRunning: true }), false);
});

test('an app on its way keeps the core alive: apply/restore, launch/restart build, recovery dialog', () => {
  assert.equal(quitsCoreOnAssistantClose({ ...idle, applying: true }), false);
  assert.equal(quitsCoreOnAssistantClose({ ...idle, relaunchInFlight: true }), false);
  assert.equal(quitsCoreOnAssistantClose({ ...idle, recoveryOpen: true }), false);
});

test('a crashed app whose recovery was dismissed -> quit (the invisible-core case)', () => {
  // After handleAppExit: appProcess null, the recovery dialog closed via "Open
  // assistant only", no rebuild started - the user then closes the assistant.
  assert.equal(
    quitsCoreOnAssistantClose({ ...idle, appRunning: false, recoveryOpen: false }),
    true,
  );
});
