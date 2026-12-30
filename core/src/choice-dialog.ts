// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// choice-dialog.ts - a small dialog window of the core's own (shell://choice):
// a question or a warning, its text, and a row of buttons, one of them shown
// as THE answer (a colored button) or as a destructive one (red). For the
// questions a native message box cannot say well enough: it cannot color a
// button, and the install receiver has no window of its own, so a native box
// gets no icon in the title bar or the taskbar - this window carries the
// Tweakable icon.
//
// One dialog at a time per process. Resolves with the index of the button
// clicked; closing the window (or Escape) = `cancelId`. The page
// (shell/choice.html + choice.js) reaches only the three calls of
// choice-preload.ts, and only from this window.
//==============================================================================

import path from 'node:path';
import { app, BrowserWindow, ipcMain, nativeTheme } from 'electron';
import { ASSISTANT_ICON } from './kit-identity';
import { registerShellProtocol } from './shell-protocol';
import { centerOnActiveDisplay } from './window-placement';

/**
 * One button: `primary` = the suggested answer (colored, bold), `danger` = an
 * answer that drops something (red); neither = a plain button.
 */
export interface ChoiceButton {
  label: string;
  style?: 'primary' | 'danger';
}

/**
 * What the dialog shows and how it answers.
 */
export interface ChoiceDialogSpec {
  /**
   * The window title.
   */
  title: string;
  /**
   * The question, in bold.
   */
  message: string;
  /**
   * The explanation below it (paragraphs separated by a blank line).
   */
  detail: string;
  /**
   * Left to right.
   */
  buttons: ChoiceButton[];
  /**
   * The button Enter presses (focused when the dialog opens).
   */
  defaultId: number;
  /**
   * The answer of Escape and of closing the window.
   */
  cancelId: number;
  icon: 'question' | 'warning';
  /**
   * The page language (a Lang code: `en`, `fr`, `de`, `es`, `ja`).
   */
  lang: string;
}

/**
 * The window's width (three long French labels fit on one row); its height
 * follows its content.
 */
const WIDTH = 720;

let current: {
  spec: ChoiceDialogSpec;
  win: BrowserWindow;
  done: (answer: number) => void;
} | null = null;
let ipcReady = false;

/**
 * The page's three calls, answered only for the open dialog's own page.
 */
function registerIpc(): void {
  if (ipcReady) return;
  ipcReady = true;
  const own = (sender: Electron.WebContents): boolean =>
    !!current && !current.win.isDestroyed() && sender === current.win.webContents;
  ipcMain.handle('choice:get', (e) => (own(e.sender) ? current!.spec : null));
  ipcMain.handle('choice:choose', (e, index: unknown) => {
    if (!own(e.sender)) return;
    const n = Number(index);
    if (Number.isInteger(n) && n >= 0 && n < current!.spec.buttons.length) current!.done(n);
  });
  ipcMain.on('choice:size', (e, height: unknown) => {
    if (!own(e.sender)) return;
    const h = Math.round(Number(height));
    if (!Number.isFinite(h) || h <= 0) return;
    const win = current!.win;
    win.setContentSize(WIDTH, Math.min(h, 800));
    const [w, outer] = win.getSize();
    const at = centerOnActiveDisplay(w, outer);
    win.setPosition(at.x, at.y);
    if (!win.isVisible()) present(win);
  });
}

/**
 * Show the dialog in front WITH the focus. It is the first window of a process
 * the user just started (opening a file), which a window manager may open
 * behind the window they clicked from (focus-stealing prevention): the
 * always-on-top pulse brings it up, as the assistant's summon does; macOS needs
 * the application activated first.
 */
function present(win: BrowserWindow): void {
  if (process.platform === 'darwin') app.focus({ steal: true });
  win.show();
  win.setAlwaysOnTop(true);
  win.moveTop();
  win.focus();
  win.setAlwaysOnTop(false);
}

/**
 * Show the dialog and resolve with the index of the button the user clicked
 * (`cancelId` when the window is closed). With `parent`, it is modal over it.
 */
export function showChoiceDialog(
  spec: ChoiceDialogSpec,
  parent?: BrowserWindow | null,
): Promise<number> {
  registerShellProtocol();
  registerIpc();
  if (current && !current.win.isDestroyed()) current.win.close();
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      width: WIDTH,
      height: 240,
      // On the display the user works on (activeDisplay), not the primary
      // one; moved again once its height is known.
      ...centerOnActiveDisplay(WIDTH, 240),
      useContentSize: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      title: spec.title,
      icon: ASSISTANT_ICON,
      ...(parent && !parent.isDestroyed() ? { parent, modal: true } : {}),
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1b1f' : '#ffffff',
      webPreferences: {
        preload: path.join(__dirname, 'choice-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.removeMenu();
    let settled = false;
    const done = (answer: number): void => {
      if (settled) return;
      settled = true;
      if (current?.win === win) current = null;
      if (!win.isDestroyed()) win.close();
      resolve(answer);
    };
    current = { spec, win, done };
    win.on('closed', () => done(spec.cancelId));
    // Shown once the page reported its height (choice:size), so it opens at
    // its final size; a page that never reports still shows.
    setTimeout(() => {
      if (!win.isDestroyed() && !win.isVisible()) present(win);
    }, 1500);
    void win.loadURL('shell://choice/choice.html');
  });
}
