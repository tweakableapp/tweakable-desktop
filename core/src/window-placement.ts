// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// window-placement.ts - remember each window's size, position and maximized
// state across restarts (in core.db), and reopen it there: on a display that
// still exists, already maximized when it was, without a visible jump.
//==============================================================================

import { screen, BrowserWindow, WebContentsView } from 'electron';
import { ContextServer } from './context-server';
import { forgetKwinOutputs, kdeActiveDisplay } from './kde-active-display';
import { type WinBounds, writeConfig, type ShellConfig } from './shell-config';
import { fillsWorkArea } from './window-fit';

/**
 * A saved position is worth restoring only if a grabbable chunk still overlaps
 * a live display's work area - otherwise its monitor is disconnected and a
 * frameless window would open off every screen with no way to drag it back.
 */
function boundsOnSomeDisplay(b: WinBounds): boolean {
  if (typeof b.x !== 'number' || typeof b.y !== 'number') return false;
  const x = b.x;
  const y = b.y;
  return screen.getAllDisplays().some((d) => {
    const wa = d.workArea;
    const overlapW = Math.min(x + b.width, wa.x + wa.width) - Math.max(x, wa.x);
    const overlapH = Math.min(y + b.height, wa.y + wa.height) - Math.max(y, wa.y);
    return overlapW > 80 && overlapH > 40; // at least a titlebar-sized sliver is reachable
  });
}

/**
 * The BrowserWindow geometry options to open with: the saved normal bounds if
 * they still land on a live display, otherwise the default size (WM centers
 * it).
 */
export function initialGeometry(
  saved: WinBounds | undefined,
  def: { width: number; height: number },
): { width: number; height: number; x?: number; y?: number } {
  if (saved && boundsOnSomeDisplay(saved)) {
    return {
      width: saved.width || def.width,
      height: saved.height || def.height,
      x: saved.x,
      y: saved.y,
    };
  }
  return { ...def };
}

/**
 * Open a frameless window already in its saved placement, WITHOUT a visible
 * "open at the normal size, then jump to maximized" flash.
 * The window is created hidden (show:false); once its first paint is ready we
 * apply the saved monitor + maximized state and only THEN show it - so the user
 * only ever sees the final state. On WMs that honour pre-show geometry
 * (Windows, macOS, most X11) this is fully flicker-free.
 *
 * maximize() implies show(), which would suppress `ready-to-show`, so the
 * placement is applied INSIDE that handler (after the first paint), never
 * before it.
 *
 * Some KDE setups still re-center a frameless window onto the primary monitor
 * at map time, ignoring geometry set before it is shown. For that case a single
 * deferred correction re-asserts the saved monitor (and re-maximizes) once the
 * window has settled - the common single-monitor path never triggers it.
 */
type NormalBounds = { x: number; y: number; width: number; height: number };

function savedNormalBounds(saved: WinBounds | undefined): NormalBounds | null {
  return saved && boundsOnSomeDisplay(saved) && typeof saved.x === 'number'
    ? { x: saved.x, y: saved.y as number, width: saved.width, height: saved.height }
    : null;
}

/**
 * `contentView`, when given, is a WebContentsView that provides the window's
 * actual content (the window itself loads nothing). Such a blank host never
 * fires 'ready-to-show', so we'd otherwise wait out the full fallback before
 * revealing - a visible open delay.
 * Driving the reveal from the content view's first paint keeps the open snappy.
 */
export function showWithSavedPlacement(
  win: BrowserWindow,
  saved: WinBounds | undefined,
  contentView?: WebContentsView | null,
): void {
  const wantMax = !!saved?.maximized;
  const normal = savedNormalBounds(saved);

  const placeAndShow = (): void => {
    if (win.isDestroyed() || win.isVisible()) return;
    if (wantMax) {
      // Pre-size to the saved monitor's work area so the maximize lands on the
      // right screen, then open already maximized - the un-maximized size is
      // never shown.
      const disp = normal ? screen.getDisplayMatching(normal) : screen.getPrimaryDisplay();
      win.setBounds(disp.workArea);
      win.maximize();
    }
    win.show();
    scheduleMonitorCorrection(win, normal, wantMax);
  };

  win.once('ready-to-show', placeAndShow);
  // A content view host paints via the view, not the window's own webContents,
  // so reveal as soon as that view has loaded (or right away if it already
  // has).
  if (contentView && !contentView.webContents.isDestroyed()) {
    if (contentView.webContents.isLoadingMainFrame()) {
      contentView.webContents.once('did-finish-load', placeAndShow);
    } else {
      placeAndShow();
    }
  }
  // Fallback: if neither trigger fires, show anyway so it can't get stuck
  // hidden.
  setTimeout(placeAndShow, 1500);
}

/**
 * KDE fallback only: if the WM re-centered the frameless window onto the wrong
 * monitor at map time, nudge it back onto the saved one (re-maximizing there if
 * it was maximized). A no-op - and therefore invisible - whenever the placement
 * stuck.
 */
function scheduleMonitorCorrection(
  win: BrowserWindow,
  normal: NormalBounds | null,
  wantMax: boolean,
): void {
  if (!normal) return;
  setTimeout(() => {
    if (win.isDestroyed()) return;
    const b = win.getBounds();
    const center = { x: b.x + Math.floor(b.width / 2), y: b.y + Math.floor(b.height / 2) };
    const wantDisp = screen.getDisplayMatching(normal);
    const onWrongMonitor = screen.getDisplayNearestPoint(center).id !== wantDisp.id;
    // Only compare position when NOT maximized - a maximized window's bounds
    // are the work area, not the saved normal bounds, so that mismatch is
    // expected.
    const movedByWM = !win.isMaximized() && !wantMax && (b.x !== normal.x || b.y !== normal.y);
    if (!onWrongMonitor && !movedByWM) return;
    if (win.isMaximized()) win.unmaximize(); // required before it can be moved
    if (wantMax) {
      win.setBounds(wantDisp.workArea);
      win.maximize();
    } else {
      win.setBounds(normal);
    }
  }, 300);
}

/**
 * Persist a window's placement on move/resize/(un)maximize/close. The NORMAL
 * bounds are sampled only while not maximized/minimized (a maximized window's
 * bounds are the work area, not the size to reopen at); the maximized flag is
 * stored alongside.
 */
export function trackWindowPlacement(
  win: BrowserWindow,
  key: 'assistantWinBounds',
  initial: WinBounds,
): void {
  let lastNormal: WinBounds = { ...initial };
  let timer: ReturnType<typeof setTimeout> | null = null;
  const save = (): void => {
    if (win.isDestroyed()) return;
    const value: WinBounds = { ...lastNormal, maximized: win.isMaximized() };
    // Best-effort, from a timer / window event: a throw here would be an
    // uncaught main-process exception (Electron's blocking error box) - e.g.
    // core.db busy past its timeout while another core writes.
    try {
      writeConfig(ContextServer.createBasic(), { [key]: value } as Partial<ShellConfig>);
    } catch (err) {
      console.warn(`[core] could not save the ${key} window placement:`, err);
    }
  };
  const sample = (): void => {
    if (win.isDestroyed()) return;
    // A size filling the work area is a maximize whose state is not reported
    // yet - not a normal size.
    const b = win.getBounds();
    const maximizing = fillsWorkArea(b, screen.getDisplayMatching(b).workArea);
    if (!win.isMaximized() && !win.isMinimized() && !maximizing) {
      lastNormal = { x: b.x, y: b.y, width: b.width, height: b.height };
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(save, 400);
  };
  win.on('resize', sample);
  win.on('move', sample);
  win.on('maximize', save);
  win.on('unmaximize', save);
  win.on('close', () => {
    if (timer) clearTimeout(timer);
    save();
  });
}

/**
 * Whether KWin's outputs are read again on a display change (once).
 */
let followingDisplays = false;

/**
 * The display the user works on: on KDE the one KWin calls active
 * (kde-active-display.ts: under XWayland the pointer may be stale), else the
 * one under the pointer.
 */
export function activeDisplay(): Electron.Display {
  if (!followingDisplays) {
    followingDisplays = true;
    screen.on('display-added', forgetKwinOutputs);
    screen.on('display-removed', forgetKwinOutputs);
    screen.on('display-metrics-changed', forgetKwinOutputs);
  }
  return (
    kdeActiveDisplay(screen.getAllDisplays()) ??
    screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  );
}

/**
 * Center a to-be-shown window on the display the user works on
 * (activeDisplay), NOT the primary display. Electron's `center: true` uses
 * the PRIMARY display on Linux, so a window opens on whatever monitor happens
 * to be primary even when focus + cursor are on another monitor.
 */
export function centerOnActiveDisplay(width: number, height: number): { x: number; y: number } {
  const area = activeDisplay().workArea;
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
  };
}
