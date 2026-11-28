// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// app-capture-driver.ts - runs INSIDE the user's app process (main.ts
// runAppMain, before the app's own main.cjs loads, when started with
// APP_CHANNEL_FLAG): answers the core's requests on the app's private channel,
// fd 3 (app-capture.ts). One request so far, `capture`: a screenshot of the app
// window the user last used, with Electron's capturePage - the page only, never
// the screen. Nothing else of the app changes: no Electron module is patched,
// its windows and pages are left alone.
//==============================================================================

import net from 'node:net';
import { app, BrowserWindow } from 'electron';
import { fitWithin, SCREENSHOT_MAX_EDGE, type CaptureFailure } from './app-capture';
import { errorText } from './error-text';

type Reply = Record<string, unknown>;

/**
 * The app window the user last focused (the one they look at when they click
 * the camera button in the assistant window, which has the focus then).
 */
let lastFocusedId: number | null = null;

/**
 * A failure answer.
 */
const fail = (reason: CaptureFailure, error?: string): Reply => ({
  ok: false,
  reason,
  ...(error ? { error } : {}),
});

/**
 * The window to capture: the last focused one when it is on screen, else the
 * largest on-screen one.
 */
function pickWindow(): BrowserWindow | CaptureFailure {
  const windows = BrowserWindow.getAllWindows().filter(
    (w) => !w.isDestroyed() && !w.webContents.isDestroyed(),
  );
  const onScreen = windows.filter((w) => w.isVisible() && !w.isMinimized());
  if (!onScreen.length) return windows.some((w) => w.isMinimized()) ? 'minimized' : 'no-window';
  const last = onScreen.find((w) => w.id === lastFocusedId);
  if (last) return last;
  const area = (w: BrowserWindow) => {
    const b = w.getBounds();
    return b.width * b.height;
  };
  return onScreen.reduce((best, w) => (area(w) > area(best) ? w : best));
}

async function capture(cmd: Record<string, unknown>): Promise<Reply> {
  const picked = pickWindow();
  if (typeof picked === 'string') return fail(picked);
  const maxEdge = Math.min(Math.max(Number(cmd.maxEdge) || SCREENSHOT_MAX_EDGE, 200), 4096);
  let img = await picked.webContents.capturePage();
  if (img.isEmpty()) return fail('empty');
  const size = img.getSize();
  const fit = fitWithin(size.width, size.height, maxEdge);
  if (fit.width !== size.width) img = img.resize({ ...fit, quality: 'best' });
  const out = img.getSize();
  return {
    ok: true,
    png: img.toPNG().toString('base64'),
    title: picked.getTitle(),
    width: out.width,
    height: out.height,
  };
}

/**
 * Called by main.ts runAppMain before it loads the app's main.
 */
export function installAppChannel(): void {
  let sock: net.Socket;
  try {
    sock = new net.Socket({ fd: 3, readable: true, writable: true });
  } catch (err) {
    console.error('[core] app channel: fd 3 could not be opened:', errorText(err));
    return;
  }
  app.on('browser-window-focus', (_e, w) => {
    lastFocusedId = w.id;
  });
  const send = (msg: Reply): void => {
    if (!sock.destroyed) sock.write(JSON.stringify(msg) + '\n');
  };
  let buf = '';
  let queue: Promise<void> = Promise.resolve();
  sock.setEncoding('utf8');
  sock.on('data', (chunk: string) => {
    buf += chunk;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let cmd: Record<string, unknown>;
      try {
        cmd = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      // One at a time, in order.
      queue = queue.then(async () => {
        let reply: Reply;
        try {
          await app.whenReady();
          reply =
            cmd.cmd === 'capture'
              ? await capture(cmd)
              : fail('failed', `unknown request ${JSON.stringify(cmd.cmd)}`);
        } catch (err) {
          reply = fail('failed', errorText(err));
        }
        send({ ...reply, id: cmd.id });
      });
    }
    if (buf.length > 1024 * 1024) buf = '';
  });
  // The core closed it (it quit): nothing to do - the core stops the app
  // itself.
  sock.on('error', () => {});
  // Never keep the app alive for this pipe alone.
  sock.unref();
}
