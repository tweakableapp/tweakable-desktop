// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// kde-active-display.ts - on KDE Plasma, the display the user is working on,
// asked of KWin: where the core's own windows open (the launch splash, its
// dialogs, the Assistant; window-placement.ts activeDisplay).
//
// Why: the core opens a window on the display under the mouse pointer. But in
// a Wayland session the core runs on X11 (XWayland), and an X11 program only
// learns where the pointer is while it is over an X11 window: launched from a
// terminal or a file manager (Wayland programs), it gets wherever the pointer
// last crossed an X11 window - maybe another display. KWin knows its "active
// output" (the one of the focused window, or under the mouse, as the user set
// it) and says so over D-Bus.
//
// KWin names its outputs ("HDMI-A-1") and Electron does not, so they are
// matched by their place in the whole desktop: KWin's layout and the one the
// core sees are the same up to a scale (XWayland may scale every coordinate),
// so each output is placed relative to the box around all of them.
//
// Asked synchronously (the callers place a window as they create it): one
// short dbus-send per window, the outputs read once and again after a display
// change (forgetKwinOutputs). Anywhere else (not KDE, KWin not answering) it
// gives null and the caller uses the pointer. Electron-free, so it unit-tests
// under node --test.
//==============================================================================

import { spawnSync } from 'node:child_process';

/**
 * A box in desktop coordinates.
 */
export interface DisplayBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * One of KWin's outputs: its name and its place.
 */
export interface KwinOutput extends DisplayBox {
  name: string;
}

/**
 * How long a D-Bus call may take before the pointer is used instead.
 */
const DBUS_TIMEOUT_MS = 400;

/**
 * The outputs in KWin's support information ("Screen 0:", then "Name:",
 * "Enabled:", "Geometry: x,y,WxH"), the disabled ones left out.
 */
export function parseKwinScreens(text: string): KwinOutput[] {
  const outputs: { name: string; enabled: boolean; geometry: DisplayBox | null }[] = [];
  let current: (typeof outputs)[number] | null = null;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (/^Screen \d+:$/.test(line)) {
      current = { name: '', enabled: true, geometry: null };
      outputs.push(current);
      continue;
    }
    if (!current) continue;
    let m: RegExpExecArray | null;
    if ((m = /^Name:\s*(.+)$/.exec(line))) current.name = m[1].trim();
    else if ((m = /^Enabled:\s*(\d+)$/.exec(line))) current.enabled = m[1] !== '0';
    else if ((m = /^Geometry:\s*(-?\d+),(-?\d+),(\d+)x(\d+)$/.exec(line))) {
      current.geometry = { x: +m[1], y: +m[2], width: +m[3], height: +m[4] };
    } else if (line === '' && current.geometry) current = null;
  }
  return outputs
    .filter((o) => o.enabled && o.name && o.geometry)
    .map((o) => ({ name: o.name, ...(o.geometry as DisplayBox) }));
}

/**
 * The center of each box, placed in the box around all of them (0 to 1 each
 * way).
 */
function relativeCenters(boxes: DisplayBox[]): { x: number; y: number }[] {
  const minX = Math.min(...boxes.map((b) => b.x));
  const minY = Math.min(...boxes.map((b) => b.y));
  const maxX = Math.max(...boxes.map((b) => b.x + b.width));
  const maxY = Math.max(...boxes.map((b) => b.y + b.height));
  const w = maxX - minX || 1;
  const h = maxY - minY || 1;
  return boxes.map((b) => ({
    x: (b.x + b.width / 2 - minX) / w,
    y: (b.y + b.height / 2 - minY) / h,
  }));
}

/**
 * The display (each with its `bounds`) that is KWin's output `activeName`, or
 * null when they do not match (not the same number of displays, an unknown
 * name).
 */
export function matchDisplay<D extends { bounds: DisplayBox }>(
  outputs: KwinOutput[],
  activeName: string,
  displays: D[],
): D | null {
  if (!displays.length || outputs.length !== displays.length) return null;
  const active = outputs.findIndex((o) => o.name === activeName);
  if (active < 0) return null;
  if (displays.length === 1) return displays[0];
  const target = relativeCenters(outputs)[active];
  const centers = relativeCenters(displays.map((d) => d.bounds));
  let best: D | null = null;
  let bestDistance = Infinity;
  centers.forEach((c, i) => {
    const d = Math.hypot(c.x - target.x, c.y - target.y);
    if (d < bestDistance) {
      bestDistance = d;
      best = displays[i];
    }
  });
  return best;
}

/**
 * The text of a `dbus-send --print-reply` string answer (`   string "..."`,
 * maybe over several lines), or null.
 */
export function dbusStringReply(stdout: string): string | null {
  const m = /string "([\s\S]*)"\s*$/.exec(stdout);
  return m ? m[1] : null;
}

/**
 * A string-returning KWin D-Bus method's answer, or null.
 */
function kwinCall(method: string): string | null {
  try {
    const r = spawnSync(
      'dbus-send',
      ['--session', '--print-reply', '--dest=org.kde.KWin', '/KWin', `org.kde.KWin.${method}`],
      { timeout: DBUS_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
    );
    return r.status === 0 ? dbusStringReply(String(r.stdout ?? '')) : null;
  } catch {
    return null;
  }
}

/**
 * Is this KDE Plasma (where KWin can be asked)?
 */
export function onKde(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  return (
    platform === 'linux' &&
    /KDE/i.test(`${env.XDG_CURRENT_DESKTOP || ''}:${env.KDE_FULL_SESSION || ''}`)
  );
}

/**
 * KWin's outputs, read once (null = not read yet or unreadable).
 */
let outputs: KwinOutput[] | null = null;

/**
 * Read KWin's outputs again at the next question (a display was added,
 * removed or changed).
 */
export function forgetKwinOutputs(): void {
  outputs = null;
}

/**
 * Among `displays`, the one KWin calls active, or null (not KDE, no answer, no
 * match).
 */
export function kdeActiveDisplay<D extends { bounds: DisplayBox }>(displays: D[]): D | null {
  if (!onKde(process.platform, process.env)) return null;
  if (!outputs) {
    const info = kwinCall('supportInformation');
    outputs = info ? parseKwinScreens(info) : null;
  }
  const name = outputs ? kwinCall('activeOutputName') : null;
  if (!outputs || !name) return null;
  return matchDisplay(outputs, name.trim(), displays);
}
