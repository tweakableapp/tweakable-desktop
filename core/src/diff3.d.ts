// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// diff3.d.ts - the types of the `diff3` package (MIT, no types of its own):
// the three-way line merge isomorphic-git uses, which official-update.ts uses
// directly.
//==============================================================================

declare module 'diff3' {
  /**
   * One block of the merge: lines every side agrees on (after the merge), or a
   * conflict with the three sides' lines.
   */
  export type Diff3Block<T> =
    | { ok: T[]; conflict?: undefined }
    | {
        ok?: undefined;
        conflict: { a: T[]; aIndex: number; o: T[]; oIndex: number; b: T[]; bIndex: number };
      };

  /**
   * Merge `a` and `b`, two edits of the common ancestor `o` (arrays of lines).
   */
  export default function diff3Merge<T>(a: T[], o: T[], b: T[]): Diff3Block<T>[];
}
