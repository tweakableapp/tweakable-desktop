// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The one rule behind "the user dismissed the assistant" (its close button, the
// X, or the summon shortcut tucking it away): HIDE it when there is still an
// app to come back to, QUIT the core when there is not.
//
// Why: the core deliberately stays alive with every window closed while the app
// runs (the assistant is summonable at any time, the app's own window is the
// visible thing). But when the app is NOT running - it failed to build or
// start, or crashed, and the user dismissed recovery - a hidden assistant
// leaves a core with no window, no tray icon, and no reason to exist. Such a
// core can sit invisible for days holding the global summon shortcut, so every
// later core logs "shortcut already in use" and the stale one answers the
// summon instead.
//
// The "no app" case must not fire while an app is legitimately on its way: an
// apply/restore rebuild (`applying`), the launch-time or restart-time build
// (`relaunchInFlight`), or the recovery dialog still open and parented to the
// assistant (`recoveryOpen`). Pure so it unit-tests under node --test;
// assistant-window.ts closeAssistant feeds it the live session state.
//==============================================================================

export interface AssistantCloseState {
  /**
   * The app's Electron process is up (`session.appProcess` is set).
   */
  appRunning: boolean;
  /**
   * An Apply / Restore is rebuilding + relaunching the app
   * (`session.applying`).
   */
  applying: boolean;
  /**
   * The launch-time or "Restart app" build + spawn is in progress
   * (`session.appRelaunchInFlight`).
   */
  relaunchInFlight: boolean;
  /**
   * The native recovery dialog is open (`session.recoveryOpen`).
   */
  recoveryOpen: boolean;
}

/**
 * True when dismissing the assistant should quit the core (nothing is running
 * or coming back).
 */
export function quitsCoreOnAssistantClose(s: AssistantCloseState): boolean {
  return !s.appRunning && !s.applying && !s.relaunchInFlight && !s.recoveryOpen;
}
