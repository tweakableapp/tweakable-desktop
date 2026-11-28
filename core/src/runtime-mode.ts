// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// runtime-mode.ts - the per-app "runtime mode" model (the edit-mode /
// stable-mode toggle).
//
// The SAME malleable app runs one of two ways; this per-app setting picks
// which:
//
//   - 'prod' (STABLE-MODE, the default): the built adapter-node server. Lean
//     (~60-80MB), hardened, CSP on - the way the app normally runs (steady
//     state, nobody editing).
//   - 'dev'  (EDIT-MODE): a `vite dev` server + HMR on the approved dist tree,
//     so an approved apply lands via HMR (~8x faster, state-preserving) instead
//     of a cold build + reload. On while the user is actively reshaping the
//     app; ~310MB RSS, so not the resting runtime.
//
// Both run the SAME approved dist/ code (the airgap is identical) - there is NO
// frozen "shipped" build to contrast against: stable-mode is just this app when
// nobody is editing (Tweakable apps, paid ones included, always stay
// malleable). Guidance given to the user: switch to edit-mode before a lot of
// changes, back to stable-mode when done.
//
// This drives the low-level TWEAKABLE_RUNTIME mechanism (main.cjs /
// app-process.ts): the string values are exactly what that env contract already
// speaks ('prod' | 'dev'), so the UI just labels them stable/edit. It is
// shell-owned + per-app (like the apply mode + containment level), so the
// agent-editable app can never flip its own runtime.
//
// Pure model (no Electron / fs) so it is trivially testable and shared by the
// config store (shell-config.ts), main.ts, and - via the mirrored type in
// shell-bridge.ts - the settings UI.
//==============================================================================

export type RuntimeMode = 'prod' | 'dev';

/**
 * Stable-mode (the built server) is the default and the steady-state runtime;
 * edit-mode is an explicit, opt-in reshaping session. An unknown/corrupt stored
 * value falls back here.
 */
export const DEFAULT_RUNTIME_MODE: RuntimeMode = 'prod';

/**
 * Normalize an untrusted stored/incoming value to a valid mode (defaults to
 * 'prod' = stable).
 */
export function normalizeRuntimeMode(s: unknown): RuntimeMode {
  return s === 'dev' ? 'dev' : DEFAULT_RUNTIME_MODE;
}

/**
 * Edit-mode apply: can Vite's HMR carry these changed files, or must the page
 * reload? HMR swaps a changed COMPONENT (or stylesheet) in place, but a plain
 * module (`.ts` / `.js` / `.svelte.ts` / JSON ...) is only re-imported by the
 * components that import it: an object an earlier version created - a shared
 * store / class instance, a timer, an <audio> element, a listener - survives
 * with the OLD code, and the updated components then call methods it doesn't
 * have (e.g. a new "reorder" method on a playlist store fails until "Restart
 * app"). So HMR stays only for component / style edits (+ files the running
 * page never loads: docs, the manifest); anything else reloads the page.
 * React's .jsx/.tsx count as components: Fast Refresh already falls back to a
 * full reload by itself for a file that exports anything but components.
 *
 * A ROUTE component is the exception: HMR re-creates it, and everything under
 * it, from the data the page loaded when it opened (SvelteKit's `data`; the
 * load does not run again), so state the user changed since - and saved through
 * the backend - shows its OLD value again (a list the user emptied comes back
 * on screen while the database holds the new one). Re-creating it already
 * resets everything under it, so a page reload loses nothing more and shows the
 * saved data.
 */
const HMR_SAFE_FILE = /\.(svelte|vue|jsx|tsx|css|scss|sass|less|styl|stylus|pcss|postcss|sss)$/i;
const ROUTE_COMPONENT = /(^|\/)\+(page|layout|error)(@[^/]*)?\.svelte$/;
const NOT_LOADED_BY_PAGE = (p: string): boolean =>
  /\.(md|txt)$/i.test(p) || p === 'tweakable.json' || p.startsWith('docs/');

export function devApplyNeedsPageReload(changedPaths: readonly string[]): boolean {
  return changedPaths.some(
    (p) => (!HMR_SAFE_FILE.test(p) || ROUTE_COMPONENT.test(p)) && !NOT_LOADED_BY_PAGE(p),
  );
}
