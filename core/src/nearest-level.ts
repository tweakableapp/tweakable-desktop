// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// nearest-level.ts - the one rule for an effort / thinking level a model does
// not offer: the wanted level, else the nearest one below it, else the lowest.
// Pure and dependency-free: the core (vibe.ts vibeThinkingFor) and the
// assistant's Settings > AI (shell/src/agentModels.ts effortForModel) share
// it.
//==============================================================================

/**
 * The level to use when a model offers only `offered` (pure): `wanted` when
 * it is offered, else the nearest offered level BELOW it on the scale
 * `order` (a model topping out at xhigh turns max into xhigh), else the
 * lowest offered one. Only the levels of `order` count, in its order; null
 * when `offered` holds none of them.
 */
export function nearestLevel<L extends string>(
  wanted: L,
  offered: readonly string[],
  order: readonly L[],
): L | null {
  const usable = order.filter((l) => offered.includes(l));
  if (usable.includes(wanted)) return wanted;
  const rank = order.indexOf(wanted);
  const below = usable.filter((l) => order.indexOf(l) < rank);
  return below.length ? below[below.length - 1] : (usable[0] ?? null);
}
