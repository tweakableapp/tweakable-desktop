// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// assistant-window.ts - the assistant window: its one renderer view inside a
// floating window, show / hide / raise / summon over the app, the panel actions
// that open it on a section, and the global summon shortcut.
//==============================================================================

import {
  ipcMain,
  clipboard,
  BrowserWindow,
  app,
  WebContentsView,
  screen,
  globalShortcut,
  nativeImage,
} from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readAssistantAppIdentity } from './app-launchers';
import type { AppWindowBounds } from './app-process';
import { assistantAlive, sendToAssistant } from './assistant-channel';
import { quitsCoreOnAssistantClose } from './assistant-close';
import {
  normalizeAssistantShortcut,
  canonicalAccelerator,
  DEFAULT_ASSISTANT_SHORTCUT,
} from './assistant-shortcut';
import { ContextServer } from './context-server';
import {
  createDesktopShortcuts,
  displayIsXwayland,
  findDesktopEntryId,
  type DesktopShortcuts,
} from './desktop-shortcuts';
import { LINUX_DEFAULT_OZONE, ozonePlatformOf } from './display-platform';
import { DEVTOOLS_ICON, ASSISTANT_ICON } from './kit-identity';
import { session } from './session-state';
import { readConfig, writeConfig, type WinBounds } from './shell-config';
import {
  markShortcutRecording,
  releaseShortcutHolder,
  shortcutRecordingByOther,
  claimShortcutHolder,
  readShortcutHolder,
  isPidAlive,
  clearShortcutRecording,
  clearShortcutStatus,
  formatShortcutSignal,
  parseShortcutSignal,
  readShortcutPublished,
  writeShortcutStatus,
  SHORTCUT_SIGNAL_FILE,
  type ShortcutPublished,
  type ShortcutSignalRequest,
  type ShortcutSystemStatus,
} from './shortcut-holder';
import {
  createSystemShortcut,
  normalizeConfirmedShortcut,
  type DesktopHandlers,
  type ShortcutHolding,
  type SystemShortcut,
} from './system-shortcut';
import { fitBoundsToWorkArea } from './window-fit';
import { layOutOnMacIconGrid } from './mac-icon-grid';
import { assistantWindowTitle } from './launcher-sync';
import {
  activeDisplay,
  initialGeometry,
  trackWindowPlacement,
  showWithSavedPlacement,
} from './window-placement';
import { normalizeLang } from './i18n';

/**
 * The Dock icon: ASSISTANT_ICON laid out on Apple's icon grid
 * (mac-icon-grid.ts), so it sits at the size of its Dock neighbours; the raw
 * image if anything is off.
 */
function dockIcon(iconPath: string): ReturnType<typeof nativeImage.createFromPath> {
  const img = nativeImage.createFromPath(iconPath);
  if (img.isEmpty()) return img;
  const { width, height } = img.getSize();
  const grid = layOutOnMacIconGrid(img.toBitmap(), width, height);
  if (!grid) return img;
  return nativeImage.createFromBitmap(grid.bitmap, { width: grid.size, height: grid.size });
}

/**
 * macOS Dock presence for the CORE process, whose only window IS the assistant.
 * We tie the Dock icon to the assistant's visibility - shown while the
 * assistant is up, removed when it is hidden (via its titlebar X or the global
 * shortcut) - so a closed assistant leaves no orphan Dock icon that does
 * nothing when clicked. The user app is a SEPARATE Electron process that keeps
 * its own Dock icon the whole time it runs. No-op off macOS.
 */
export function setAssistantDockVisible(visible: boolean): void {
  if (process.platform !== 'darwin' || !app.dock) return;
  try {
    if (visible) {
      void app.dock.show();
      app.dock.setIcon(dockIcon(ASSISTANT_ICON));
    } else {
      app.dock.hide();
    }
  } catch (err) {
    console.warn('[core] macOS Dock update failed (non-fatal):', err);
  }
}

/**
 * Zoom bounds for the assistant window: clamp to a readable range, reset is
 * always 1.
 */
const ZOOM_MIN = 0.7;
const ZOOM_MAX = 2.0;

export function clampZoom(factor: unknown): number {
  const f = typeof factor === 'number' && Number.isFinite(factor) ? factor : 1;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, f));
}

/**
 * The ONE assistant renderer, created on first use, served over the shell://
 * protocol. (Zoom is keyed per (scheme, host); the assistant uses its own
 * "assistant" host so its setZoomFactor scales nothing else.) Held by its own
 * floating window and never recreated, so the live conversation persists across
 * every hide/show.
 */
export function ensureAssistantView(): WebContentsView {
  if (session.assistantView && assistantAlive()) return session.assistantView;
  session.assistantView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'shell-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  session.assistantView.setBackgroundColor('#ffffff');
  void session.assistantView.webContents.loadURL('shell://assistant/assistant.html');
  // A hung assistant renderer (the panel stops responding) is logged. On a DEV
  // launch, if it is STILL unresponsive 10 s later (not a burst of heavy work),
  // the core takes ONE minidump of it for diagnosis (into the crash reporter's
  // folder): SIGSEGV sent from outside makes Crashpad dump every thread. A
  // renderer does not reliably survive it (verified: it stops answering), so
  // the panel may close - acceptable for a panel that is already frozen, and
  // only ever on a dev launch.
  let hangSnapshotTaken = false;
  let hangTimer: ReturnType<typeof setTimeout> | null = null;
  const wcView = session.assistantView.webContents;
  wcView.on('unresponsive', () => {
    console.warn('[core] the assistant renderer is unresponsive');
    if (app.isPackaged || hangSnapshotTaken || hangTimer) return;
    hangTimer = setTimeout(() => {
      hangTimer = null;
      if (wcView.isDestroyed()) return;
      hangSnapshotTaken = true;
      try {
        process.kill(wcView.getOSProcessId(), 'SIGSEGV');
        console.warn(
          '[core] the assistant renderer is still hung after 10 s: took a minidump of it (.crash-dumps); the panel may close',
        );
      } catch (err) {
        console.warn(`[core] could not snapshot the hung assistant renderer: ${String(err)}`);
      }
    }, 10_000);
  });
  wcView.on('responsive', () => {
    if (hangTimer) clearTimeout(hangTimer);
    hangTimer = null;
    console.warn('[core] the assistant renderer is responsive again');
  });
  session.assistantView.webContents.on('did-finish-load', () => {
    if (!session.assistantView || session.assistantView.webContents.isDestroyed()) return;
    const z = clampZoom(readConfig().assistantZoom);
    session.assistantView.webContents.setZoomFactor(z);
    centerAssistantWindowButtons(z);
  });
  // Ctrl+Shift+I (Cmd+Option+I on macOS) while the assistant panel has focus
  // toggles DevTools on the ASSISTANT ITSELF (the panel's "Dev Tools" button
  // targets the app window, not this view).
  // Renderer-scoped on purpose: only fires when this view receives the
  // keystroke, no global hook.
  session.assistantView.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.code !== 'KeyI') return;
    const combo =
      process.platform === 'darwin'
        ? input.meta && input.alt && !input.control && !input.shift
        : input.control && input.shift && !input.alt && !input.meta;
    if (!combo) return;
    event.preventDefault();
    toggleAssistantDevTools();
  });
  return session.assistantView;
}

/**
 * The assistant's DevTools, hosted in our OWN BrowserWindow (like the app does
 * for its window) purely so it carries a real title + taskbar icon - a plain
 * detached DevTools window shows a generic placeholder icon. Host window and
 * DevTools session are kept in sync: closing either closes the other, and the
 * host window (not wc.isDevToolsOpened(), which under-reports with a custom
 * host) is the toggle's source of truth, so a second press never spawns a
 * duplicate.
 */
let assistantDevToolsWin: BrowserWindow | null = null;

function toggleAssistantDevTools(): void {
  if (!session.assistantView || session.assistantView.webContents.isDestroyed()) return;
  const wc = session.assistantView.webContents;
  if ((assistantDevToolsWin && !assistantDevToolsWin.isDestroyed()) || wc.isDevToolsOpened()) {
    if (wc.isDevToolsOpened()) wc.closeDevTools();
    if (assistantDevToolsWin && !assistantDevToolsWin.isDestroyed()) assistantDevToolsWin.close();
    return;
  }
  const host = new BrowserWindow({
    width: 1000,
    height: 700,
    icon: fs.existsSync(DEVTOOLS_ICON) ? DEVTOOLS_ICON : ASSISTANT_ICON,
    title: 'Tweakable Assistant - DevTools',
    backgroundColor: '#ffffff',
  });
  assistantDevToolsWin = host;
  // The DevTools page sets its own document title ("DevTools"); keep ours so
  // the taskbar entry still says which DevTools this is.
  host.on('page-title-updated', (e) => e.preventDefault());
  host.on('closed', () => {
    if (assistantDevToolsWin === host) assistantDevToolsWin = null;
    if (!wc.isDestroyed() && wc.isDevToolsOpened()) wc.closeDevTools();
  });
  wc.once('devtools-closed', () => {
    if (!host.isDestroyed()) host.close();
  });
  wc.setDevToolsWebContents(host.webContents);
  wc.openDevTools({ mode: 'detach' });
}

/**
 * macOS: keep the assistant's native traffic-light buttons vertically centered
 * in its (zoomed) 32px titlebar. The buttons are a fixed OS size - macOS won't
 * scale them with the app zoom - so we only RE-CENTER them: at zoom z the 32px
 * titlebar renders 32*z pt tall, so the ~12pt buttons center at y = 16*z - 6
 * (10 at 100%, the value the window was created with). x stays a constant 13pt
 * inset; the titlebar's own left padding (shell Header.svelte) grows at zoom <
 * 100% so the brand/title never slides under them. No-op off macOS (the buttons
 * don't exist there).
 */
export function centerAssistantWindowButtons(zoom: number): void {
  if (process.platform !== 'darwin' || !session.assistantWin || session.assistantWin.isDestroyed())
    return;
  session.assistantWin.setWindowButtonPosition({
    x: 13,
    y: Math.max(0, Math.round(16 * zoom - 6)),
  });
}

/**
 * Ask the panel to put the caret in its message composer, so opening the
 * assistant lands the user ready to type. The renderer focuses the textarea
 * (unless a settings/history overlay is up). On the very first open the view
 * may still be loading and miss this send; the renderer's own onMount focuses
 * that case, so the two together cover every open.
 */
function focusAssistantComposer(): void {
  if (!session.assistantView || session.assistantView.webContents.isDestroyed()) return;
  // The float host window is blank - its content is this child WebContentsView.
  // Focusing the WINDOW alone routes input to the window's own empty
  // webContents, so the panel's document never gains focus (no visible caret).
  // Focus the view's webContents explicitly, then ask the panel to put the
  // caret in the composer.
  session.assistantView.webContents.focus();
  session.assistantView.webContents.send('shell:focus-composer');
}

/**
 * Size the floating host's view to fill the window exactly; the panel's thin
 * frame is CSS (assistant.css body::after). On fractional display scales (e.g.
 * 150%) an ODD DIP size lands on a half physical pixel, and the per-edge
 * rounding of view bounds can push the view 1 phys px past the real window
 * edge, clipping the CSS border on the right/bottom after a resize. So
 * snapFloatSizeToScale below keeps the window at sizes that convert to WHOLE
 * physical pixels, so the view aligns exactly and the frame is uniform on all
 * four sides.
 */
function fitFloatView(): void {
  if (!session.assistantWin || session.assistantWin.isDestroyed()) return;
  if (!session.assistantView || session.assistantView.webContents.isDestroyed()) return;
  const b = session.assistantWin.getContentBounds();
  session.assistantView.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
}

/**
 * The smallest DIP step whose multiples are whole physical pixels at this scale
 * factor (1.5 -> 2, 1.25 -> 4, 2 -> 1). Sizes on this grid can't land on half
 * pixels.
 */
function dipSnapStep(sf: number): number {
  for (let m = 1; m <= 8; m++) {
    if (Math.abs(sf * m - Math.round(sf * m)) < 1e-6) return m;
  }
  return 1;
}

/**
 * After a resize settles, nudge the window (shrink by at most step-1 DIP) onto
 * the whole-physical-pixel grid. Triggers one more resize -> fit, which then
 * no-ops.
 */
function snapFloatSizeToScale(): void {
  if (!session.assistantWin || session.assistantWin.isDestroyed()) return;
  if (session.assistantWin.isMaximized() || session.assistantWin.isFullScreen()) return;
  const b = session.assistantWin.getBounds();
  const step = dipSnapStep(screen.getDisplayMatching(b).scaleFactor);
  if (step <= 1) return;
  const w = b.width - (b.width % step);
  const h = b.height - (b.height % step);
  if (w !== b.width || h !== b.height) session.assistantWin.setSize(w, h);
}

/**
 * Same, but re-run on the next ticks. On (un)maximize some Linux WMs (xrdp/KDE)
 * fire the event before getContentBounds() reflects the new size, so a single
 * synchronous fit leaves the view at the OLD bounds (a full-screen window with
 * the panel stuck in the top-left). Re-fitting after the window settles
 * corrects it without a visible flash.
 */
function fitFloatViewSettled(): void {
  fitFloatView();
  setTimeout(fitFloatView, 0);
  setTimeout(() => {
    fitFloatView();
    snapFloatSizeToScale();
  }, 60);
}

/**
 * Resize fires continuously while dragging, and getContentBounds() can
 * transiently report a size that leaves the view a few px larger than the
 * visible window - which pushes the panel's right/bottom edge (and its frame
 * border) off-screen. Fit live for responsiveness, then fit once more shortly
 * after the drag stops, when the bounds have settled, so the view ends up
 * exactly matching the window and every edge stays on-screen.
 */
let fitTrailingTimer: ReturnType<typeof setTimeout> | null = null;

function fitFloatViewLive(): void {
  fitFloatView();
  if (fitTrailingTimer) clearTimeout(fitTrailingTimer);
  fitTrailingTimer = setTimeout(() => {
    fitFloatView();
    snapFloatSizeToScale();
  }, 90);
}

/**
 * The app window's bounds from the most recent summon. The app prints them with
 * its summon marker and app-process.ts parses them; undefined when the summon
 * came from the core global shortcut / an app that omits them, in which case
 * positionOverApp falls back to the active display. Refreshed by showAssistant
 * on every summon.
 */
let lastSummonAppBounds: AppWindowBounds | undefined;

/**
 * Center the assistant over the app window so it visibly hovers over the app
 * when shown. Uses the app's bounds when known, else the display the user
 * works on (window-placement.ts activeDisplay).
 * Keeps the window's current size - shrunk to at most 98% of the target
 * display's work area (window-fit.ts) - and clamps it inside that work area, so
 * it can never land off-screen and every edge stays grabbable for a resize.
 * No-ops while maximized/fullscreen (those already own the whole screen).
 */
function positionOverApp(win: BrowserWindow | null, appBounds?: AppWindowBounds): void {
  if (!win || win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return;
  const size = win.getBounds();
  const app = appBounds ?? null;
  const area = app ? screen.getDisplayMatching(app).workArea : activeDisplay().workArea;
  const cx = app ? app.x + app.width / 2 : area.x + area.width / 2;
  const cy = app ? app.y + app.height / 2 : area.y + area.height / 2;
  const fit = fitBoundsToWorkArea(
    { x: cx - size.width / 2, y: cy - size.height / 2, width: size.width, height: size.height },
    area,
  );
  if (fit.width !== size.width || fit.height !== size.height) win.setBounds(fit);
  else win.setPosition(fit.x, fit.y);
}

/**
 * The saved assistant placement with its NORMAL bounds capped to the work area
 * of the display they land on (window-fit.ts), so neither the reopen nor the
 * KDE monitor correction (which re-applies the saved bounds) can restore a
 * window whose bottom edge sits off-screen. Bounds without a position are
 * capped to the display the user works on, where the window will open.
 */
function fitSavedBounds(saved: WinBounds | undefined): WinBounds | undefined {
  if (!saved || !saved.width || !saved.height) return saved;
  const hasPos = typeof saved.x === 'number' && typeof saved.y === 'number';
  const pos = { x: saved.x ?? 0, y: saved.y ?? 0 };
  const area = hasPos
    ? screen.getDisplayMatching({ ...pos, width: saved.width, height: saved.height }).workArea
    : activeDisplay().workArea;
  const fit = fitBoundsToWorkArea({ ...pos, width: saved.width, height: saved.height }, area);
  return hasPos ? { ...saved, ...fit } : { ...saved, width: fit.width, height: fit.height };
}

/**
 * Create the floating assistant window (frameless) and move the assistant view
 * into it. The core's only ordinary window. It shows a normal taskbar/dock
 * entry (icon: ASSISTANT_ICON) on every platform, and is centered over the app
 * window each time it is summoned (positionOverApp), so it is always easy to
 * find. Only called when we intend to show it - showWithSavedPlacement reveals
 * it once placed.
 */
function createFloatHost(): void {
  // Capped to the work area (fitSavedBounds) so a size remembered on a bigger
  // screen can't reopen with its bottom edge out of reach.
  const savedBounds = fitSavedBounds(readConfig().assistantWinBounds);
  // First-open default (only used when there are no saved bounds): a
  // comfortable width so the Settings sidebar + content and chat are not
  // cramped (420 is too narrow for the Settings panels). Clamp to the current
  // display's work area (minus a margin) so it can never overflow a small
  // screen; the user can still resize, and their size is remembered thereafter
  // (assistantWinBounds).
  const area = activeDisplay().workArea;
  // (fitBoundsToWorkArea caps the 560px height floor on a very short screen;
  // only its size is used.)
  const { width: defWidth, height: defHeight } = fitBoundsToWorkArea(
    {
      x: area.x,
      y: area.y,
      width: Math.min(760, Math.max(420, area.width - 80)),
      height: Math.min(720, Math.max(560, area.height - 80)),
    },
    area,
  );
  const defaultSize = { width: defWidth, height: defHeight };
  const geom = initialGeometry(savedBounds, defaultSize);
  session.assistantWin = new BrowserWindow({
    ...geom,
    minWidth: 280,
    minHeight: 320,
    // macOS: keep the REAL native traffic-light buttons - titleBarStyle
    // 'hidden' overlays the OS-drawn close/minimize/zoom on an otherwise
    // chromeless window, so the assistant gets genuine macOS behavior (the
    // green-button hover menu for window tiling included) that CSS dots cannot
    // reproduce; the titlebar hides its own controls and insets its content to
    // clear them. Every other platform stays fully frameless and draws its own
    // controls. y centers the lights in the 32px titlebar (see .a-header).
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 13, y: 10 } }
      : { frame: false }),
    // Show a normal taskbar/dock entry on every platform (icon: ASSISTANT_ICON
    // below), so the assistant is always reachable from the taskbar - a
    // frameless, taskbar-less window that opens off the app is too easy to
    // lose.
    skipTaskbar: false,
    // Created hidden; shown once placed (see showWithSavedPlacement) to avoid
    // any open-then-jump flash when it was last left maximized.
    show: false,
    // Named after its app (assistantWindowTitle), kept in step after an apply
    // (notifyAssistantAppIdentity).
    title: assistantWindowTitle(readAssistantAppIdentity().name, ContextServer.createBasic()),
    icon: ASSISTANT_ICON,
    backgroundColor: '#ffffff',
  });
  session.assistantWin.contentView.addChildView(ensureAssistantView());
  // An app summon minimizes + restores it transparent (raiseAssistant): start
  // transparent, or the first show would paint it once before that (same as
  // showAssistant's re-open).
  if (session.pendingAppSummon) session.assistantWin.setOpacity(0);
  // Re-assert the persisted "always in front" pin (the titlebar pin toggle) on
  // the fresh window, so the choice survives restarts. No-op on native Wayland
  // (Chromium ignores it).
  if (readConfig().assistantAlwaysOnTop) session.assistantWin.setAlwaysOnTop(true);
  snapFloatSizeToScale(); // start on the whole-physical-pixel grid (see fitFloatView)
  fitFloatView();
  session.assistantWin.on('resize', fitFloatViewLive);
  session.assistantWin.on('maximize', () => {
    fitFloatViewSettled();
    session.assistantView?.webContents.send('shell:maximized', true);
  });
  session.assistantWin.on('unmaximize', () => {
    fitFloatViewSettled();
    session.assistantView?.webContents.send('shell:maximized', false);
  });
  // Whenever the assistant gains focus - a summon, a taskbar-entry click,
  // alt-tab - lift it to the front. Guarded so our own re-focus
  // (raiseAssistant) doesn't loop. This single hook covers every path, so
  // showAssistant / the 'show' handler don't need to raise explicitly - their
  // focus() lands here.
  session.assistantWin.on('focus', () => {
    if (selfFocusingAssistant) return;
    raiseAssistant();
  });
  // On show: center it over the app, then bring it to the front (raiseAssistant
  // does the Windows-safe lift). We call it DIRECTLY here rather than waiting
  // on the 'focus' event, because on the FIRST open Windows' foreground lock
  // can deny focus() - so that event never fires and the assistant is left
  // behind the app.
  session.assistantWin.on('show', () => {
    positionOverApp(session.assistantWin, lastSummonAppBounds);
    raiseAssistant();
  });
  // Tell the shell when the assistant comes back into view (shown again after a
  // close, restored, focused) or leaves it, so it re-checks what may have
  // changed meanwhile outside the Core (the toolbar "Git" button: the user's
  // own edits in the linked Git folder) and polls only while it is on screen.
  const sendVisible = (visible: boolean) => {
    sendToAssistant('shell:assistant-visible', visible);
  };
  session.assistantWin.on('show', () => sendVisible(true));
  session.assistantWin.on('restore', () => sendVisible(true));
  session.assistantWin.on('focus', () => sendVisible(true));
  session.assistantWin.on('hide', () => sendVisible(false));
  session.assistantWin.on('minimize', () => sendVisible(false));
  trackWindowPlacement(session.assistantWin, 'assistantWinBounds', {
    width: geom.width,
    height: geom.height,
    x: geom.x,
    y: geom.y,
  });
  showWithSavedPlacement(session.assistantWin, savedBounds, session.assistantView);
  // Close = closeAssistant: HIDES the assistant while an app is running (never
  // destroys the conversation - the app's Assistant button and the global
  // shortcut bring it back), QUITS the core when no app is running or on its
  // way (nothing would be left to come back to). The titlebar's own close
  // button routes through closeAssistant already; this also catches macOS's
  // native red traffic light, which would otherwise destroy the window. Only a
  // real core quit is let through.
  session.assistantWin.on('close', (e) => {
    if (session.coreQuitting) return;
    e.preventDefault();
    closeAssistant();
  });
  session.assistantWin.on('closed', () => {
    session.assistantWin = null;
    session.assistantView = null;
  });
}

/**
 * Guard against the self-focus loop: raiseAssistant re-focuses the assistant,
 * which re-fires the window's 'focus' event, which would call raiseAssistant
 * again... True from when we trigger our own focus until the WM has delivered
 * the resulting event.
 */
let selfFocusingAssistant = false;

export const FOREGROUND_YIELD_MS = 2000;

/**
 * Lift the assistant window to the front with a brief ALWAYS-ON-TOP pulse
 * (setAlwaysOnTop true -> moveTop -> false): plain moveTop() from the core,
 * which is not the foreground process on the first open (Windows' foreground
 * lock), cannot rise above the app's foreground window, but the topmost band
 * can - and dropping topmost again leaves the assistant as the top NON-topmost
 * window, without floating over unrelated apps forever (UNLESS the user pinned
 * "always in front" - then the pulse leaves it topmost; see the setAlwaysOnTop
 * call below). Called from the 'focus' event (taskbar/alt-tab) AND directly
 * from 'show' (a summon). The lift is repeated because the first open maps the
 * window late.
 * NOTE: we deliberately do NOT bring the app window up with the assistant - on
 * Windows that blinks the app's taskbar icon (a poor experience). The assistant
 * floats on its own.
 */
export function raiseAssistant(): void {
  const win = session.assistantWin;
  if (!win || win.isDestroyed()) return;
  const lift = (): void => {
    // While a recovery dialog is up, do NOT lift the assistant - it would rise
    // over the modal dialog (its own child), which is exactly the
    // under-the-assistant bug this guards.
    if (win.isDestroyed() || !win.isVisible() || session.recoveryOpen) {
      selfFocusingAssistant = false;
      return;
    }
    // The foreground is handed to an App-file receiver (foregroundYieldUntil):
    // no steal, no raise.
    if (Date.now() < session.foregroundYieldUntil) {
      selfFocusingAssistant = false;
      return;
    }
    selfFocusingAssistant = true;
    try {
      // macOS: the core is a SEPARATE application from the app, and the app is
      // the frontmost app when its titlebar button (Assistant /
      // changes-to-review) is clicked. A background app's moveTop()/focus()
      // cannot steal the foreground on macOS, so the assistant would stay
      // behind the app - activate the core application first so its window can
      // actually come forward. (On Linux/X11 the WM honors the raise, so this
      // is not needed there.)
      if (process.platform === 'darwin') app.focus({ steal: true });
      if (session.pendingAppSummon) {
        session.pendingAppSummon = false;
        // Transparent through it: the minimize / restore animations play after
        // the calls return.
        win.setOpacity(0);
        win.minimize();
        win.restore();
        setTimeout(() => {
          if (!win.isDestroyed()) win.setOpacity(1);
        }, 200);
      }
      win.setAlwaysOnTop(true);
      win.moveTop();
      win.focus();
      // Drop back out of the topmost band so we don't float over unrelated apps
      // forever - UNLESS the user pinned "always in front", in which case we
      // keep it topmost. Reading the config each pulse means a live toggle is
      // honored without re-plumbing this path.
      win.setAlwaysOnTop(readConfig().assistantAlwaysOnTop === true);
      win.flashFrame(false); // clear the Windows taskbar attention blink
      focusAssistantComposer();
    } finally {
      // Always release the guard (even if a WM call threw) so a later summon
      // isn't dead-locked into thinking we are still self-focusing. Released
      // after the WM delivers our focus().
      setTimeout(() => (selfFocusingAssistant = false), 200);
    }
  };
  lift(); // immediately (mostly reasserts - the click already brought us up)
  // Re-assert on later ticks: on the first open the window maps late and
  // Windows' foreground lock can deny the initial focus(), so a single pass can
  // leave the assistant behind.
  setTimeout(lift, 200);
  setTimeout(lift, 450);
}

/**
 * Show the assistant in its own floating window, reasserting the saved
 * monitor/maximized state. The view is never destroyed - hide/show just toggles
 * the window - so the live conversation persists.
 */
export function showAssistant(appBounds?: AppWindowBounds): void {
  lastSummonAppBounds = appBounds; // the 'show' handler centers the window over this
  setAssistantDockVisible(true); // macOS: bring the assistant's Dock icon back when re-summoned
  ensureAssistantView();
  if (!session.assistantWin || session.assistantWin.isDestroyed()) {
    createFloatHost(); // creates, attaches the view, and shows (over the app) once placed
    return;
  }
  if (session.assistantView && assistantAlive()) session.assistantView.setVisible(true);
  fitFloatView();
  // Summoning a MINIMIZED assistant should bring it back.
  if (session.assistantWin.isMinimized()) session.assistantWin.restore();
  if (session.assistantWin.isVisible()) {
    // Already open: a re-summon pulls it back over the app and on top.
    positionOverApp(session.assistantWin, appBounds);
    raiseAssistant();
  } else {
    // An app summon minimizes + restores it transparent (raiseAssistant): start
    // transparent, or show() would paint it once before that.
    if (session.pendingAppSummon) session.assistantWin.setOpacity(0);
    session.assistantWin.show(); // the 'show' handler positions it over the app + raises it
  }
  focusAssistantComposer();
}

/**
 * Show the assistant AND open its Review-changes panel - the action behind the
 * app titlebar's "changes to review" pill. The review UI lives in the assistant
 * window (the assistant panel listens for shell:open-review via shell-preload's
 * onOpenReview); the core owns the pending set, so it drives the open. On the
 * very first open the view may still be loading and miss the send, so we defer
 * it until the view has loaded (+ a beat for the panel's onMount to register
 * its listener), mirroring the focus-composer pattern.
 */
export function openReviewInAssistant(): void {
  showAssistant();
  const view = session.assistantView;
  if (!view || view.webContents.isDestroyed()) return;
  const send = (): void => {
    if (view && !view.webContents.isDestroyed()) view.webContents.send('shell:open-review');
  };
  if (view.webContents.isLoadingMainFrame()) {
    view.webContents.once('did-finish-load', () => setTimeout(send, 60));
  } else {
    send();
  }
}

/**
 * Show the assistant AND send `channel` (+ `args`) to its panel - the core-side
 * half of an app request that lands in core-owned UI (Settings, the composer).
 * Defers the send until the view has loaded on a first open. `appBounds`
 * centers the assistant over the app.
 */
function showAssistantAndSend(
  appBounds: AppWindowBounds | undefined,
  channel: string,
  ...args: unknown[]
): void {
  showAssistant(appBounds);
  const view = session.assistantView;
  if (!view || view.webContents.isDestroyed()) return;
  const send = (): void => {
    if (view && !view.webContents.isDestroyed()) view.webContents.send(channel, ...args);
  };
  if (view.webContents.isLoadingMainFrame()) {
    view.webContents.once('did-finish-load', () => setTimeout(send, 60));
  } else {
    send();
  }
}

/**
 * Show the assistant AND open its Settings > License section - the action
 * behind the app titlebar's trial pill (the panel listens for
 * shell:open-license via shell-preload's onOpenLicense).
 */
export function openLicenseInAssistant(appBounds?: AppWindowBounds): void {
  showAssistantAndSend(appBounds, 'shell:open-license');
}

/**
 * Show the assistant AND open its Settings, on `section` when the app named one
 * (e.g. "ai") - a link in the app such as its help (the panel listens for
 * shell:open-settings via onOpenSettings and ignores a section it doesn't know,
 * opening its first one).
 */
export function openSettingsInAssistant(appBounds?: AppWindowBounds, section?: string): void {
  showAssistantAndSend(appBounds, 'shell:open-settings', section);
}

/**
 * Show the assistant AND pre-fill its message box with `draft` - the app asked
 * for it (e.g. the user clicked a suggested request in the app). The text is
 * only placed in the composer, never sent: the user reviews it and presses Send
 * (the panel listens for shell:draft via shell-preload's onDraft).
 */
export function draftInAssistant(draft: string, appBounds?: AppWindowBounds): void {
  showAssistantAndSend(appBounds, 'shell:draft', draft);
}

/**
 * Show the assistant ON ITS CHAT - the app asked for it (a summon with
 * `"chat":true`, e.g. the app's "Screenshot" button pointing at the chat's
 * camera button): the panel closes Settings (through its leave guard) and the
 * conversation history (it listens for shell:show-chat via shell-preload's
 * onShowChat).
 */
export function chatInAssistant(appBounds?: AppWindowBounds): void {
  showAssistantAndSend(appBounds, 'shell:show-chat');
}

/**
 * Hide the assistant window (from its own titlebar close button or the global
 * shortcut).
 * The conversation is untouched - the window is only hidden, never destroyed -
 * and the app's Assistant button / the global shortcut bring it right back.
 */
export function hideAssistant(): void {
  if (session.assistantWin && !session.assistantWin.isDestroyed()) session.assistantWin.hide();
  // macOS: drop the core's Dock icon while the assistant is hidden, so a closed
  // assistant leaves no orphan Dock entry (the app's own Dock icon stays).
  // Re-summon via the app's Assistant button or the global shortcut brings both
  // the window and the Dock icon back (showAssistant).
  setAssistantDockVisible(false);
}

/**
 * The USER dismissed the assistant (its close button, the window's X, or the
 * summon shortcut tucking it away). While the app runs - or is on its way back
 * (an apply/restore rebuild, the launch/restart build, the recovery dialog) -
 * this only hides it. With NO app running and nothing coming, the assistant is
 * the core's last reason to exist, so the core quits instead of lingering
 * invisible (no window, no tray icon) while holding the global shortcut. The
 * decision itself is the pure, unit-tested assistant-close.ts rule (which says
 * why).
 */
export function closeAssistant(): void {
  const quit = quitsCoreOnAssistantClose({
    appRunning: session.appProcess !== null,
    applying: session.applying,
    relaunchInFlight: session.appRelaunchInFlight,
    recoveryOpen: session.recoveryOpen,
  });
  if (!quit) {
    hideAssistant();
    return;
  }
  console.log('[core] assistant closed with no app running - quitting.');
  app.quit();
}

/**
 * Minimize the assistant to the taskbar (its titlebar minimize button). The
 * window always has a taskbar entry to restore it from (skipTaskbar: false in
 * createFloatHost).
 */
export function minimizeAssistant(): void {
  if (!session.assistantWin || session.assistantWin.isDestroyed()) return;
  session.assistantWin.minimize();
}

/**
 * The global-shortcut summon: bring the assistant to the front (show + focus)
 * from anywhere; if it is already up front, tuck it away. This core-owned OS
 * affordance is the GUARANTEE that the assistant is always reachable - it
 * cannot be edited away like the app's own titlebar button / tray can.
 */
function summonAssistant(): void {
  const up =
    session.assistantWin &&
    !session.assistantWin.isDestroyed() &&
    session.assistantWin.isVisible() &&
    session.assistantWin.isFocused();
  if (up) closeAssistant();
  else showAssistant();
}

/**
 * The global shortcut that summons the assistant (assistant-shortcut.ts): the
 * user's choice in Settings > Assistant (core.db, one setting for every app of
 * this Kit major), on by default. Only ONE core of the Kit registers it - the
 * one holding the claim (shortcut-holder.ts): macOS would otherwise fire every
 * open app's core on one key press. Registration is best-effort: when another
 * program already holds the combo, register() may fail - logged, and the app's
 * own Assistant button still summons. On some OSes a combo another program
 * holds even fails SILENTLY.
 *
 * Who holds the key is system-shortcut.ts's business (summonShortcut): the
 * core's own grab, or - Linux under Wayland, once the user confirmed it - the
 * desktop. This is the accelerator this core has taken (null = none).
 */
let assistantShortcutHeld: string | null = null;

/**
 * The combo last reported "already in use": the 15s take-over retry below fails
 * the same way for as long as the other program holds it, so that is said once
 * (again after a success or for another combo).
 */
let assistantShortcutBusyLogged: string | null = null;

/**
 * The desktop's side of the summon shortcut, or null when the core holds its
 * key itself: Linux, the core an X11 window (the switch its launcher passes),
 * its X display served by Xwayland (checked on the X server, so an X11 remote
 * session keeps its grab).
 */
function summonDesktop(handlers: DesktopHandlers): DesktopShortcuts | null {
  if (process.platform !== 'linux') return null;
  if (ozonePlatformOf(process.argv) !== LINUX_DEFAULT_OZONE) return null;
  if (!displayIsXwayland()) return null;
  // The Kit's session at the portal: the same token at every launch and for
  // every core of this Kit major (their shared data folder).
  const kit = crypto.createHash('sha256').update(app.getPath('userData')).digest('hex');
  return createDesktopShortcuts({
    token: `tweakable_assistant_${kit.slice(0, 8)}`,
    // The hidden menu entry the Kit's install adds for the core's own windows
    // (their class = the core's name): the system's dialog names the Kit, and
    // one confirmation serves every app.
    appId: findDesktopEntryId({ wmClass: app.getName() }),
    ...handlers,
  });
}

/**
 * The summon shortcut's holder (system-shortcut.ts), created at first use (the
 * app must be ready). The key the desktop confirmed is kept in the shared
 * config, so whichever core holds the claim binds the same one, silently.
 */
let summonKeys: SystemShortcut | null = null;

function summonShortcut(): SystemShortcut {
  summonKeys ??= createSystemShortcut({
    idPrefix: 'assistant',
    description: () =>
      ContextServer.createBasic().t(
        'Open the assistant',
        "Ouvrir l'assistant",
        'Assistenten öffnen',
        'Abrir el asistente',
        'アシスタントを開く',
      ),
    run: summonAssistant,
    keys: {
      register: (accelerator, run) => globalShortcut.register(accelerator, run),
      unregister: (accelerator) => globalShortcut.unregister(accelerator),
    },
    desktop: summonDesktop,
    readConfirmed: () => normalizeConfirmedShortcut(readConfig().assistantShortcutSystem),
    writeConfirmed: (confirmed) => {
      writeConfig(ContextServer.createBasic(), { assistantShortcutSystem: confirmed ?? undefined });
    },
    onChange: summonShortcutChanged,
  });
  return summonKeys;
}

/**
 * How each holding in which the desktop has a part is published.
 */
const PUBLISHED_STATUS: Partial<Record<ShortcutHolding, ShortcutSystemStatus>> = {
  shared: 'shared',
  pending: 'pending',
  system: 'ok',
  unset: 'unset',
};

/**
 * This core's holder as the settings show it: the desktop's part in the
 * shortcut (null when it has none: the core's own exclusive grab, nothing
 * taken), and whether it keeps the key by its own grab in a Wayland session
 * whose desktop cannot hold it (the key may not come while another program is
 * in front).
 */
function ownShortcutPublished(): ShortcutPublished {
  const state = summonKeys?.state();
  const status = state?.desktop ? PUBLISHED_STATUS[state.holding] : undefined;
  return {
    system:
      state && status ? { status, key: state.systemKey, canConfigure: state.canConfigure } : null,
    waylandFallback: state?.waylandFallback === true,
  };
}

/**
 * The holder's state, published for the settings of the other cores. Returns
 * whether it changed.
 */
function publishShortcutStatus(): boolean {
  const dir = app.getPath('userData');
  if (readShortcutHolder(dir) !== process.pid) return false;
  const own = ownShortcutPublished();
  return writeShortcutStatus(dir, process.pid, own.system, own.waylandFallback);
}

/**
 * The holder answered later than applyAssistantShortcut returned (the desktop
 * confirmed or refused the key, the user changed it in the system's settings,
 * the portal went away): this core's panel and the other cores are told.
 */
function summonShortcutChanged(): void {
  if (session.assistantShortcutQuitting) return;
  const dir = app.getPath('userData');
  const holding = summonKeys?.state().holding;
  if (assistantShortcutHeld && holding === 'taken') {
    // The desktop's portal turned out unusable and another PROGRAM has the
    // combo: free the claim, as applyAssistantShortcut does.
    assistantShortcutHeld = null;
    clearShortcutStatus(dir, process.pid);
    releaseShortcutHolder(dir, process.pid);
  } else {
    publishShortcutStatus();
  }
  notifyAssistantShortcutChanged();
  signalAssistantShortcutChanged();
}

/**
 * (Re)register the shortcut from the stored setting. Returns whether one is now
 * held. `ask`: also have the desktop confirm a key it does not hold yet (its
 * own dialog opens) - only ever after a user's action in the settings.
 */
export function applyAssistantShortcut({ ask = false }: { ask?: boolean } = {}): boolean {
  if (session.assistantShortcutQuitting) return false;
  const dir = app.getPath('userData');
  // Created only by the holder (its desktop's files are read then).
  const giveUp = () => {
    summonKeys?.drop();
    assistantShortcutHeld = null;
    clearShortcutStatus(dir, process.pid);
  };
  const s = normalizeAssistantShortcut(readConfig().assistantShortcut);
  if (!s.enabled) {
    // Turned off: give the claim up (the other cores re-apply on the signal and
    // stay off too).
    giveUp();
    if (releaseShortcutHolder(dir, process.pid)) signalAssistantShortcutChanged();
    return false;
  }
  // Recording - here or in another core's panel - keeps the claim (no other
  // core grabs the combo the user is about to press) but releases the combo, so
  // the press is recorded instead of summoning an assistant.
  if (session.assistantShortcutRecording || shortcutRecordingByOther(dir, process.pid)) {
    giveUp();
    return false;
  }
  if (!claimShortcutHolder(dir, process.pid)) {
    giveUp();
    console.log(
      `[core] global assistant shortcut held by another app of this Kit (core pid ${readShortcutHolder(dir) ?? '?'}).`,
    );
    return false;
  }
  const holding = summonShortcut().take(s.accelerator, { ask });
  if (holding !== 'taken') {
    // 'grab' = the core's own key grab; under Wayland: 'shared' (the same, not
    // confirmed by the desktop), 'pending' / 'system' / 'unset' (the desktop).
    console.log(`[core] global assistant shortcut registered: ${s.accelerator} (${holding})`);
    assistantShortcutHeld = s.accelerator;
    assistantShortcutBusyLogged = null;
    // A state the other cores' settings show changed (a request of theirs now
    // pending, a new key): they are told at once, not when the desktop answers.
    if (publishShortcutStatus()) signalAssistantShortcutChanged();
    return true;
  }
  if (assistantShortcutBusyLogged !== s.accelerator) {
    assistantShortcutBusyLogged = s.accelerator;
    console.warn(
      `[core] could not register global shortcut ${s.accelerator} (already in use); ` +
        "the app's own Assistant button still summons the assistant.",
    );
  }
  // Another PROGRAM has the combo: free the claim (another core would fail the
  // same way, and may try).
  assistantShortcutHeld = null;
  clearShortcutStatus(dir, process.pid);
  releaseShortcutHolder(dir, process.pid);
  return false;
}

/**
 * At quit: free the key right away and stop answering the desktop (the claim is
 * released by the caller, main.ts teardownForExit).
 */
export function closeAssistantShortcut(): void {
  summonKeys?.close();
  assistantShortcutHeld = null;
  try {
    clearShortcutStatus(app.getPath('userData'), process.pid);
  } catch {
    // best-effort on the way out
  }
}

/**
 * Tell this core's panel the shortcut state may have changed (another core
 * changed it, or this core took the claim over), so an open Settings >
 * Assistant shows what is true now.
 */
function notifyAssistantShortcutChanged(): void {
  sendToAssistant('assistant:shortcut-changed');
}

export function signalAssistantShortcutChanged(request: ShortcutSignalRequest = ''): void {
  try {
    fs.writeFileSync(
      path.join(app.getPath('userData'), SHORTCUT_SIGNAL_FILE),
      formatShortcutSignal(process.pid, Date.now(), request),
    );
  } catch (err) {
    console.warn('[core] could not signal the shortcut change to the other cores:', err);
  }
}

export function watchAssistantShortcutSignal(): void {
  const dir = app.getPath('userData');
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    fs.watch(dir, (_event, name) => {
      if (name !== SHORTCUT_SIGNAL_FILE) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        let signal: ReturnType<typeof parseShortcutSignal> = null;
        try {
          signal = parseShortcutSignal(
            fs.readFileSync(path.join(dir, SHORTCUT_SIGNAL_FILE), 'utf8'),
          );
        } catch {
          // removed again - nothing to do
        }
        if (!signal || signal.from === process.pid) return;
        // A request made in another core's settings, for the holder to carry
        // out (the other cores stand aside in applyAssistantShortcut).
        if (signal.request === 'configure') {
          if (assistantShortcutHeld) summonKeys?.configure();
          return;
        }
        applyAssistantShortcut({ ask: signal.request === 'ask' });
        notifyAssistantShortcutChanged();
      }, 200);
    });
  } catch (err) {
    console.warn('[core] cannot watch for shortcut changes from the other cores:', err);
  }
  // A holder that CRASHED never signals: every so often a core without the
  // shortcut checks whether the claim is free (or its holder gone) and takes it
  // over.
  setInterval(() => {
    if (assistantShortcutHeld || session.assistantShortcutRecording) return;
    if (!normalizeAssistantShortcut(readConfig().assistantShortcut).enabled) return;
    // (Our own claim while not holding = another core's recording ended without
    // a signal: re-apply too.)
    if (otherShortcutHolder() !== null) return;
    if (applyAssistantShortcut()) notifyAssistantShortcutChanged();
  }, 15_000).unref();
}

export function endAssistantShortcutRecording(): void {
  if (session.assistantShortcutRecording) clearTimeout(session.assistantShortcutRecording);
  session.assistantShortcutRecording = null;
  clearShortcutRecording(app.getPath('userData'), process.pid);
}

/**
 * The pid of ANOTHER live core holding the shortcut, or null.
 */
function otherShortcutHolder(): number | null {
  const holder = readShortcutHolder(app.getPath('userData'));
  return holder !== null && holder !== process.pid && isPidAlive(holder) ? holder : null;
}

/**
 * What Settings > Assistant shows: the setting, the default, whether THIS core
 * holds the shortcut now, whether another open app of this Kit does (then it is
 * not a conflict with another program), and the desktop's part in it - or that
 * it cannot hold the key (`waylandFallback`) - as the holder sees it, this core
 * or the other.
 */
export function assistantShortcutState(error?: string) {
  const s = normalizeAssistantShortcut(readConfig().assistantShortcut);
  const other = assistantShortcutHeld === null ? otherShortcutHolder() : null;
  const published =
    assistantShortcutHeld !== null
      ? ownShortcutPublished()
      : other !== null
        ? readShortcutPublished(app.getPath('userData'), other)
        : { system: null, waylandFallback: false };
  return {
    ...s,
    defaultAccelerator: DEFAULT_ASSISTANT_SHORTCUT,
    registered: assistantShortcutHeld !== null,
    heldElsewhere: other !== null,
    system: published.system,
    waylandFallback: published.waylandFallback,
    platform: process.platform,
    ...(error ? { error } : {}),
  };
}

/**
 * A request about the desktop's part made in THIS core's settings, carried out
 * by whichever core holds the shortcut: 'ask' = have the desktop confirm the
 * key (its dialog opens), 'configure' = open the system's keyboard settings.
 */
function requestOfShortcutHolder(request: 'ask' | 'configure'): void {
  if (otherShortcutHolder() !== null) return signalAssistantShortcutChanged(request);
  if (request === 'configure') summonKeys?.configure();
  else applyAssistantShortcut({ ask: true });
}

/**
 * The assistant window: hide, theme + language, window controls, pin, zoom, the
 * summon shortcut, copy text.
 */
export function registerAssistantWindowIpc(): void {
  // Close the assistant window (its titlebar close button): hides it while the
  // app runs (the conversation survives; the app's Assistant button / the
  // global shortcut bring it back), quits the core when no app is running
  // (closeAssistant).
  ipcMain.handle('shell:hide-assistant', () => closeAssistant());

  // Copy plain text to the OS clipboard on the panel's behalf (the "Copy
  // conversation" context-menu action). Routed through the core rather than
  // navigator.clipboard so it works regardless of the renderer's
  // focus/permission state.
  ipcMain.handle('shell:copy-text', async (_e, text: string) => {
    await clipboard.writeText(typeof text === 'string' ? text : String(text ?? ''));
  });

  // Assistant theme: the assistant panel keeps its OWN theme (applied locally
  // via a data-theme attribute, not nativeTheme - the app owns its own theme in
  // its own process).
  // Persisted shell-side. Default 'system'.
  ipcMain.handle('shell:get-assistant-theme', () => readConfig().assistantTheme || 'system');
  ipcMain.handle('shell:set-assistant-theme', (_e, theme: string) => {
    const t: 'system' | 'light' | 'dark' = theme === 'light' || theme === 'dark' ? theme : 'system';
    writeConfig(ContextServer.createBasic(), { assistantTheme: t });
    return t;
  });

  // The assistant panel's own interface language (separate from the app's,
  // which the app owns). The panel reads it on load and applies it locally (its
  // Context).
  ipcMain.handle('shell:get-assistant-lang', () => readConfig().assistantLang || 'en');
  ipcMain.handle('shell:set-assistant-lang', (_e, lang: string) => {
    const l = normalizeLang(lang);
    writeConfig(ContextServer.createBasic(), { assistantLang: l });
    // Its window title is in that language too.
    const win = session.assistantWin;
    if (win && !win.isDestroyed())
      win.setTitle(
        assistantWindowTitle(readAssistantAppIdentity().name, ContextServer.createWithLang(l)),
      );
    return l;
  });

  // Window controls for the frameless assistant window. Which window acts is
  // derived from the calling webContents. Close is absent - the assistant hides
  // instead (shell:hide-assistant) so the panel + chat survive.
  ipcMain.handle('shell:win-toggle-maximize', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.handle('shell:win-is-maximized', (e) =>
    Boolean(BrowserWindow.fromWebContents(e.sender)?.isMaximized()),
  );
  // Minimize the assistant window to the taskbar (its titlebar minimize
  // button).
  ipcMain.handle('shell:win-minimize', () => minimizeAssistant());

  // "Always in front" pin (the titlebar pin toggle): keep the assistant window
  // above other windows so clicking the app (its taskbar icon or its content)
  // leaves the assistant on top instead of behind it. Persisted shell-side
  // (re-asserted at window create) and applied live via setAlwaysOnTop. Global
  // by nature - while on it floats over EVERY window, not only the app; ignored
  // on native Wayland (Chromium can't honor it there).
  // The app this assistant belongs to (the titlebar chip + window title); later
  // changes are pushed (notifyAssistantAppIdentity, app-launchers.ts).
  ipcMain.handle('shell:get-app-identity', () => readAssistantAppIdentity());
  ipcMain.handle('shell:get-assistant-pinned', () => readConfig().assistantAlwaysOnTop === true);
  ipcMain.handle('shell:set-assistant-pinned', (_e, pinned: boolean) => {
    const on = Boolean(pinned);
    writeConfig(ContextServer.createBasic(), { assistantAlwaysOnTop: on });
    if (session.assistantWin && !session.assistantWin.isDestroyed())
      session.assistantWin.setAlwaysOnTop(on);
    return on;
  });

  // Assistant-window zoom (scales its own webContents) + whether its titlebar
  // shows the zoom control (a UI toggle; Ctrl/Cmd+wheel zoom works regardless).
  // Persisted shell-side.
  ipcMain.handle(
    'shell:get-assistant-zoom-control',
    () => readConfig().assistantZoomControlVisible !== false,
  );
  ipcMain.handle('shell:set-assistant-zoom-control', (_e, visible: boolean) => {
    const v = Boolean(visible);
    writeConfig(ContextServer.createBasic(), { assistantZoomControlVisible: v });
    return v;
  });
  // Whether the assistant toolbar shows the app's "Dev Tools" button (UI-only).
  // Hidden by default.
  ipcMain.handle(
    'shell:get-assistant-devtools-button',
    () => readConfig().assistantDevToolsButtonVisible === true,
  );
  ipcMain.handle('shell:set-assistant-devtools-button', (_e, visible: boolean) => {
    const v = Boolean(visible);
    writeConfig(ContextServer.createBasic(), { assistantDevToolsButtonVisible: v });
    return v;
  });
  ipcMain.handle('shell:get-assistant-zoom', () => clampZoom(readConfig().assistantZoom));
  ipcMain.handle('shell:set-assistant-zoom', (e, factor: number) => {
    const z = clampZoom(factor);
    e.sender.setZoomFactor(z);
    // keep the native traffic lights centered as the titlebar zooms
    centerAssistantWindowButtons(z);
    writeConfig(ContextServer.createBasic(), { assistantZoom: z });
    return z;
  });

  // Settings > Assistant > Summon shortcut (assistant-shortcut.ts).
  ipcMain.handle('assistant:shortcut-get', () => assistantShortcutState());
  ipcMain.handle('assistant:shortcut-set', (_e, patch) => {
    const p = (patch && typeof patch === 'object' ? patch : {}) as {
      enabled?: unknown;
      accelerator?: unknown;
    };
    const current = normalizeAssistantShortcut(readConfig().assistantShortcut);
    const next = { ...current };
    if (typeof p.enabled === 'boolean') next.enabled = p.enabled;
    if (p.accelerator !== undefined) {
      const acc = canonicalAccelerator(p.accelerator);
      if (!acc) return assistantShortcutState('invalid');
      next.accelerator = acc;
    }
    // A new key once the system holds one: it is asked to confirm it at once -
    // the user is acting on the shortcut, its dialog comes as no surprise.
    const ask =
      next.enabled &&
      next.accelerator !== current.accelerator &&
      normalizeConfirmedShortcut(readConfig().assistantShortcutSystem) !== null;
    endAssistantShortcutRecording();
    writeConfig(ContextServer.createBasic(), { assistantShortcut: next });
    applyAssistantShortcut({ ask });
    signalAssistantShortcutChanged(ask ? 'ask' : '');
    return assistantShortcutState();
  });
  // "Confirm with the system": the desktop is asked to hold the key.
  ipcMain.handle('assistant:shortcut-confirm', () => {
    requestOfShortcutHolder('ask');
    return assistantShortcutState();
  });
  // Open the system's keyboard settings on the shortcut.
  ipcMain.handle('assistant:shortcut-configure', () => {
    requestOfShortcutHolder('configure');
  });
  // The panel records a new combo: release the shortcut meanwhile (see
  // assistantShortcutRecording).
  ipcMain.handle('assistant:shortcut-recording', (_e, on) => {
    // The holder may be another core: the marker + signal make it release the
    // combo too.
    const RECORDING_MS = 60_000;
    if (on === true) {
      endAssistantShortcutRecording();
      session.assistantShortcutRecording = setTimeout(() => {
        endAssistantShortcutRecording();
        applyAssistantShortcut();
        signalAssistantShortcutChanged();
      }, RECORDING_MS);
      markShortcutRecording(app.getPath('userData'), process.pid, Date.now() + RECORDING_MS);
      applyAssistantShortcut();
      signalAssistantShortcutChanged();
    } else {
      endAssistantShortcutRecording();
      applyAssistantShortcut();
      signalAssistantShortcutChanged();
    }
    return assistantShortcutState();
  });
}
