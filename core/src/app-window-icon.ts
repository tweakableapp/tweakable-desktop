// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// app-window-icon.ts - the icon the core gives an app's windows on Linux. An
// app passes its manifest icon to its windows (`icon:`), but our apps' icons
// are 1024 px PNGs and Electron (45) on Linux / X11 silently drops a window
// icon that large: the window gets an EMPTY _NET_WM_ICON (measured: up to 200
// px set, from 255 px empty), so a taskbar that falls back on the window's own
// icon (KDE, for the starter app, whose claiming .desktop entry is a hidden
// one) shows a generic icon. The app runs inside the core's process
// (main.ts runAppMain), so the core sets every app window's icon to the
// manifest icon, scaled down to APP_WINDOW_ICON_PX - for every app and every
// copy at once, with no change to the app's (malleable) code.
// Electron-free (unit-tested under node --test).
//==============================================================================

import path from 'node:path';

/**
 * The size (px) of an app window's icon on Linux: well under the size Electron
 * drops, and sharp in a taskbar (32-64 px, twice that on a high-DPI screen).
 */
export const APP_WINDOW_ICON_PX = 128;

/**
 * The image types Electron's nativeImage loads (it cannot read an SVG).
 */
const LOADABLE_ICON = /\.(png|jpe?g)$/i;

/**
 * The absolute path of the icon an app's manifest (`tweakable.json` text, read
 * from `distDir`) declares, or null: no icon, an SVG, malformed JSON, or a
 * path that would leave the app's folder (the manifest is the app's own,
 * malleable file).
 */
export function appWindowIconPath(distDir: string, manifestText: string): string | null {
  let icon: unknown;
  try {
    icon = (JSON.parse(manifestText) as { icon?: unknown }).icon;
  } catch {
    return null;
  }
  if (typeof icon !== 'string' || !icon.trim() || !LOADABLE_ICON.test(icon)) return null;
  if (path.isAbsolute(icon)) return null;
  const root = path.resolve(distDir);
  const file = path.resolve(root, icon);
  return file.startsWith(root + path.sep) ? file : null;
}
