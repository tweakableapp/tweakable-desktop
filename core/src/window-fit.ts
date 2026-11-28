// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// window-fit.ts - keep a window fully reachable on its display: at most
// MAX_WORK_AREA_FRACTION of the work area in each direction, and moved (not
// resized) back inside it when it pokes out.
//
// Why: the assistant reopens at its remembered size (assistantWinBounds) and is
// re-centered over the app on every summon. A saved size taller than the
// current work area (a smaller monitor, a lower resolution, a taskbar that
// grew, or the first-open default's 560px floor on a short screen) would leave
// the bottom edge under the taskbar / off-screen, so the user could not grab it
// to resize the window vertically. Capping slightly below the full work area
// keeps every edge on-screen and grabbable.
// Pure so it unit-tests under node --test; assistant-window.ts feeds it the
// live display.
//==============================================================================

export const MAX_WORK_AREA_FRACTION = 0.98;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The largest size allowed on `area`: MAX_WORK_AREA_FRACTION of it, rounded
 * down to whole DIPs.
 */
export function maxSizeForWorkArea(area: Rect): { width: number; height: number } {
  return {
    width: Math.floor(area.width * MAX_WORK_AREA_FRACTION),
    height: Math.floor(area.height * MAX_WORK_AREA_FRACTION),
  };
}

/**
 * `b` shrunk to the allowed size on `area` (never grown) and shifted to lie
 * fully inside it.
 */
export function fitBoundsToWorkArea(b: Rect, area: Rect): Rect {
  const max = maxSizeForWorkArea(area);
  const width = Math.min(b.width, max.width);
  const height = Math.min(b.height, max.height);
  const clamp = (v: number, lo: number, span: number): number =>
    Math.round(Math.max(lo, Math.min(v, lo + span)));
  return {
    x: clamp(b.x, area.x, area.width - width),
    y: clamp(b.y, area.y, area.height - height),
    width,
    height,
  };
}

/**
 * Slack, in DIPs, for a maximized window's bounds vs its work area (fractional
 * scaling rounds them).
 */
const FILL_TOLERANCE = 8;

/**
 * Does `b` cover the whole of `area`, i.e. is it a MAXIMIZED window's size
 * rather than a normal one?
 * A window manager can report the resize of a maximize before the window says
 * it is maximized (seen on KDE); recording that size as the normal one would
 * make the assistant reopen almost full-screen.
 */
export function fillsWorkArea(b: Rect, area: Rect): boolean {
  return b.width >= area.width - FILL_TOLERANCE && b.height >= area.height - FILL_TOLERANCE;
}
