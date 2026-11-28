// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Why a registered Tweakable Pro does NOT unlock a paid Kit / app, so Settings
// > License can say it instead of showing a bare "Trial" next to a valid
// license (license-gate.ts serialUnlockingItem: Pro unlocks a paid item only
// when its SIGNED proSince is on or before the license's updatesUntil).
//   - 'released-after-updates': the item's major first shipped after the
//     included updates ended - a renewal unlocks it.
//   - 'no-release-date': the item is paid but has NO verified proSince - its
//     signed licensing marker is missing or does not verify (e.g. installed
//     from a file signed with a key this Kit does not trust, or unsigned).
//     Pro can never unlock that copy; installing the app again from its
//     official file does.
// PURE and dependency-free: the assistant's shell imports it.
//==============================================================================

export type ProUnlockBlocker = 'released-after-updates' | 'no-release-date';

export function proUnlockBlocker(
  item: { paid: boolean; state: string; proSince?: string },
  hasPro: boolean,
): ProUnlockBlocker | null {
  if (!hasPro || !item.paid) return null;
  if (item.state === 'unlocked-serial' || item.state === 'unlocked-free') return null;
  return item.proSince ? 'released-after-updates' : 'no-release-date';
}
