// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// apply-mode.ts - the per-app "apply mode" model.
//
// A malleable app's agent always WRITES + COMMITS its edits (in-process
// isomorphic-git, caged). The apply mode decides WHEN those written changes
// actually go live - i.e. when the powerful, unconfined app backend is
// rebuilt + restarted so the new code runs:
//
//   - 'hot'    : auto-apply. Every edit-batch rebuilds + restarts immediately.
//                Fastest.
//   - 'manual' : the SAFE DEFAULT. The agent writes + commits, but the running
//     app is NOT restarted until the user clicks Apply/Restart - a review
//     window before any newly written (and powerful) backend code ever
//     executes.
//
// This is the human approval gate that bounds the "agent writes malicious
// backend code, the app runs it" deferred attack: the new code only runs once
// the user approves. It is shell-owned + per-app (like the containment level),
// so the agent-editable app can never flip its own gate. There is deliberately
// NO separate "auto-approve" toggle: it would be the same thing as 'hot'.
//
// Pure model (no Electron / fs) so it is trivially testable and shared by the
// config store, main, and - via the mirrored type in shell-bridge.ts - the
// settings UI.
//==============================================================================

export type ApplyMode = 'hot' | 'manual';

/**
 * Manual is the safe default: new backend code waits for an explicit human
 * Apply.
 */
export const DEFAULT_APPLY_MODE: ApplyMode = 'manual';

/**
 * Normalize an untrusted stored/incoming value to a valid mode (defaults to
 * manual, the safe side: an unknown/corrupt value never silently opens the gate
 * to auto-apply).
 */
export function normalizeApplyMode(s: unknown): ApplyMode {
  return s === 'hot' ? 'hot' : DEFAULT_APPLY_MODE;
}
