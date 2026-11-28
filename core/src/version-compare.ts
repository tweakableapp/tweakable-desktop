// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// version-compare.ts - numeric comparison of dotted version strings.
//==============================================================================

/**
 * Compare two dotted version strings numerically (`"1.2.0"` vs `"1.10.0"`):
 * returns -1 if `a < b`, 1 if `a > b`, 0 if equal. Tolerant - non-numeric /
 * missing parts count as 0, any pre-release/build suffix (`-rc.1`, `+meta`) is
 * ignored.
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const parts = (v: string): number[] =>
    String(v ?? '')
      .split(/[-+]/)[0] // drop any pre-release / build metadata (`-rc.1`, `+meta`) before splitting
      .split('.')
      .map((p) => {
        const n = parseInt(p, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const pa = parts(a);
  const pb = parts(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}
