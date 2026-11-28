// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// serial-chain.ts - a tiny promise chain that runs async jobs strictly one
// after another, in call order. main.ts runs every work-tree snapshot AND the
// Apply's "read HEAD + commit the milestone + move the branch" step on one
// chain, so a snapshot can never interleave with that ref move (otherwise an
// edit arriving mid-Apply could be overwritten by the milestone and vanish from
// the review); license-actions.ts serializes its serial checks the same way. A
// failed job rejects only its own caller; the jobs after it still run.
//==============================================================================

export interface SerialChain {
  run<T>(job: () => Promise<T>): Promise<T>;
}

export function createSerialChain(): SerialChain {
  let tail: Promise<void> = Promise.resolve();
  return {
    run<T>(job: () => Promise<T>): Promise<T> {
      const result = tail.then(job);
      tail = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  };
}
