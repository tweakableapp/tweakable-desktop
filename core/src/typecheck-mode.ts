// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// typecheck-mode.ts - the per-app "type-check mode" model. It governs the
// CADENCE of the check-and-fix routine (run the app's type-check + lint in the
// core - uncaged, app-build.ts checkApp - and hand any errors to the assistant
// to fix):
//
//   - 'never'     : the check runs ONLY when the user clicks "Clean up the
//                   code". The per-edit loop is never touched.
//   - 'ask'       : the SAFE DEFAULT. After each assistant modification a "Run
//                   type check" pill appears in the chat; clicking it runs the
//                   check + fix. Zero forced latency - the check is one click
//                   away exactly when it is relevant.
//   - 'automatic' : the check + fix runs by itself after each modification, no
//     pill.
//
// The mode only changes WHAT TRIGGERS the one shared routine; it never bypasses
// the human approval gate (every fix still lands as an ordinary pending change,
// reviewed before it is applied).
//
// It is a pure UI-cadence preference: unlike apply/runtime mode it drives no
// live app machinery and carries no security weight (an unknown value simply
// falls back to the default 'ask'). Shell-owned
// + per-app, stored like the other per-app modes (shell-config.ts). Kept a pure
//   model (no Electron /
// fs) so it is trivially testable and shared by the config store, main.ts, and
// the settings UI.
//==============================================================================

export type TypeCheckMode = 'never' | 'ask' | 'automatic';

/**
 * Ask is the default: the check is one click away after a change, with no
 * forced per-edit latency.
 */
export const DEFAULT_TYPECHECK_MODE: TypeCheckMode = 'ask';

/**
 * Normalize an untrusted stored/incoming value to a valid mode (defaults to
 * 'ask').
 */
export function normalizeTypeCheckMode(s: unknown): TypeCheckMode {
  return s === 'never' || s === 'automatic' ? s : DEFAULT_TYPECHECK_MODE;
}
