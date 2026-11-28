// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// launch-baseline.ts - the app's launch-time baseline resolution ("fail
// closed" + anti-laundering).
// Kept apart from main.ts's launch() so the security decision is a PURE
// function of its inputs and can be unit-tested without Electron / core.db.
//
// The question at every launch: which app-git commit does the running app get
// built from? The work tree (the movable app folder) may hold the agent's
// un-approved edits from a previous session, so it can NEVER be the answer once
// anything has been approved - adopting it would be the laundering hole the
// airgap exists to close (corrupt the history, restart, and un-approved code
// silently becomes the baseline). So:
//
//   1. The baseline is the PERSISTED applied oid (core.db). We materialize
//      EXACTLY that commit into the dist tree - never the current work tree,
//      even if the work tree's HEAD differs.
//   2. If that persisted commit cannot be materialized (its history is lost /
//      corrupt), we FAIL CLOSED: refuse to run rather than fall back to the
//      work tree. With no resolvable approved baseline there is nothing a
//      review could have shown, so running anything is a gate bypass.
//   3. ONLY when NO oid was ever persisted (a genuine first run, or a store
//      that never recorded one) do we adopt the current work tree as the first
//      baseline and persist it: nothing NEW runs, because that tree is exactly
//      the installed template / what the previous core ran.
//
// SELF-HEAL of an externally WIPED history (the uninstall "delete my app +
// data" path deletes the app's `history.git` while `core.db` keeps its applied
// oid): a persisted oid whose history repo is ENTIRELY ABSENT is treated like
// step 3 (adopt the fresh work tree, overwriting the stale oid) rather than
// failing closed. This is SAFE, not a laundering hole, because the history repo
// lives in the core-owned userData OUTSIDE the agent's cage (agent-git.ts) -
// the caged agent can NEVER delete it, so a fully-absent gitdir can only come
// from the user / the uninstaller. A history that is PRESENT but cannot promote
// the persisted commit (missing / corrupt / tampered) is NOT this case and
// still FAILS CLOSED - that is the anti-laundering defense intact.
//
// This module owns steps 1-3 as a decision; main.ts supplies the effects
// (snapshot / read / promote / persist) and turns the decision into the process
// state (baselineBlocked, the user-facing error text, whether to build +
// spawn).
//==============================================================================

import { errorText } from './error-text';

/**
 * The effects the resolver needs, injected so the decision itself stays pure +
 * testable.
 */
export interface BaselineDeps {
  /**
   * Snapshot the work tree and return its HEAD oid (normalizing any at-rest
   * uncommitted change into a commit so the later pending-review diff is
   * accurate), or null if the repo has no commits at all. Must NOT throw - a
   * snapshot failure resolves to the current HEAD (or null).
   */
  snapshot: () => Promise<string | null>;
  /**
   * The persisted applied-baseline oid for this app (core.db), or null if none
   * was ever stored.
   */
  readPersistedOid: () => string | null;
  /**
   * Materialize a commit's tracked tree into the dist tree the app is built +
   * run from. Throws if the commit's history is missing / corrupt / contains an
   * unsafe entry - that throw is what triggers the fail-closed path. Only ever
   * called with an oid we intend to run.
   */
  promote: (oid: string) => Promise<void>;
  /**
   * Persist a newly adopted first baseline (step 3). Never called on the
   * persisted-oid path (that oid is already stored) nor on any blocked path (we
   * adopt nothing when we fail closed).
   */
  persistOid: (oid: string) => void;
  /**
   * Whether this app's history repo was ENTIRELY ABSENT at launch. MUST be
   * captured BEFORE anything (re)creates the gitdir - main.ts calls ensureRepo
   * before resolving, so it snapshots this first.
   * True only for a wiped/never-created repo, which is unreachable by the caged
   * agent (see header): it is the signal that lets a stale persisted oid
   * self-heal instead of failing closed.
   */
  historyAbsent: () => boolean;
}

/**
 * The outcome. `run` -> build + spawn the app from baselineOid (null = an empty
 * repo with no commits yet, a legitimate fresh state). `blocked` -> FAIL
 * CLOSED: do not build or spawn, and every later apply path must refuse too,
 * because no approved baseline is resolvable.
 */
export type BaselineDecision =
  | { kind: 'run'; baselineOid: string | null; adopted: boolean }
  | {
      kind: 'blocked';
      /**
       * 'persisted-unpromotable': an approved oid exists but its history could
       * not be loaded - the anti-laundering case (never fall back to the work
       * tree). 'first-baseline-failed': no oid was ever persisted and even
       * staging the work tree as the first baseline failed.
       */
      reason: 'persisted-unpromotable' | 'first-baseline-failed';
      /**
       * the commit we tried (and refused) to run from
       */
      oid: string;
      /**
       * the underlying error message, for the user-facing explanation
       */
      cause: string;
    };

/**
 * Resolve which commit the app launches from, failing closed when the approved
 * baseline cannot be materialized. Pure but for the injected effects; see the
 * file header for the invariants.
 */
export async function resolveLaunchBaseline(deps: BaselineDeps): Promise<BaselineDecision> {
  // 0. Was the history repo entirely wiped? Capture BEFORE snapshot (which
  //    re-creates the gitdir).
  //    An absent repo is unreachable by the caged agent, so it means a user /
  //    uninstaller wipe - the one case where a persisted oid may be self-healed
  //    rather than failed closed (see header).
  const historyWasAbsent = deps.historyAbsent();

  // 1. Normalize the work tree to a commit (does NOT choose the baseline - only
  //    makes the later pending diff accurate). A snapshot failure is non-fatal;
  //    deps.snapshot handles it.
  const headNow = await deps.snapshot();

  // 2. The baseline is the PERSISTED oid - promote exactly it, never the work
  //    tree. Skip this only when the history was entirely wiped externally:
  //    then the oid is unpromotable by ABSENCE, not by tampering, so we fall
  //    through to adopt the fresh work tree (step 3, overwriting the stale oid)
  //    instead of failing closed.
  const persistedOid = deps.readPersistedOid();
  if (persistedOid && !historyWasAbsent) {
    try {
      await deps.promote(persistedOid);
      return { kind: 'run', baselineOid: persistedOid, adopted: false };
    } catch (err) {
      // Fail closed: the approved history is present but corrupt/tampered;
      // running the work tree would launder it. (An ENTIRELY absent history
      // took the self-heal branch above, not this one.)
      return {
        kind: 'blocked',
        reason: 'persisted-unpromotable',
        oid: persistedOid,
        cause: errorText(err),
      };
    }
  }

  // 3. No oid ever persisted (genuine first run), OR the history was wiped
  //    externally (self-heal).
  //    Adopt the work tree as the baseline (nothing NEW runs - it is the
  //    freshly (re)installed template) and persist it, overwriting any stale
  //    oid left behind.
  if (headNow) {
    try {
      await deps.promote(headNow);
      deps.persistOid(headNow);
      return { kind: 'run', baselineOid: headNow, adopted: true };
    } catch (err) {
      return {
        kind: 'blocked',
        reason: 'first-baseline-failed',
        oid: headNow,
        cause: errorText(err),
      };
    }
  }

  // No persisted oid and no commits at all: an empty repo. Nothing to promote
  // or refuse; the app runs with no baseline yet (the first apply establishes
  // one).
  return { kind: 'run', baselineOid: null, adopted: false };
}
