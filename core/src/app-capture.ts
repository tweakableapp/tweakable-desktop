// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// app-capture.ts - a screenshot of the user's app, taken when the user asks for
// one (the camera button of the assistant) and shown to them before it goes to
// the Assistant (ScreenshotDialog.svelte).
//
// The app is its own Electron process (app-process.ts), so the core cannot
// capture its window itself. But the core's own main runs first in that process
// (main.ts runAppMain), so it opens a private channel there: fd 3 of the app
// process, one JSON object per line (json-line-channel.ts), asked for with
// APP_CHANNEL_FLAG. app-capture-driver.ts answers it inside the app process
// with Electron's capturePage of the app window the user last used - the page
// only: no other program, no desktop, no OS permission (it is not screen
// recording). It works for every app, whatever its electron/main.cjs: the app's
// code is not involved. Not the stdin command channel: on Windows the app's
// main.cjs reads fd 0 raw, and a second reader would take its lines.
//
// This file is the Electron-free part (unit-tested under node --test): the
// flag, the size cap, the file name, and reading the reply.
//==============================================================================

import type { ChannelReply } from './json-line-channel';

/**
 * The flag (beside --run-app-dist) that tells runAppMain fd 3 is the core's
 * channel.
 */
export const APP_CHANNEL_FLAG = '--core-channel';
/**
 * The longest side of a screenshot, in pixels: the size the models see in full
 * (Anthropic resizes a larger image down to about this anyway) - a HiDPI window
 * is twice as big and only costs more.
 */
export const SCREENSHOT_MAX_EDGE = 1568;
/**
 * How long the core waits for the app's answer.
 */
export const CAPTURE_TIMEOUT_MS = 10_000;

/**
 * Why there is no screenshot:
 * - 'not-running': no app process (or its channel is closed);
 * - 'no-window': the app has no window on screen (started in the background,
 *   closed to a tray icon);
 * - 'minimized': its windows are all minimized;
 * - 'empty': the window gave an empty picture (not painted yet);
 * - 'failed': anything else (the detail says what).
 */
export type CaptureFailure = 'not-running' | 'no-window' | 'minimized' | 'empty' | 'failed';

export type CaptureResult =
  | { ok: true; png: Buffer; title: string; width: number; height: number }
  | { ok: false; reason: CaptureFailure; detail?: string };

/**
 * The size an image of `width` x `height` is scaled to so its longest side is
 * at most `maxEdge` (never enlarged; at least 1 x 1).
 */
export function fitWithin(
  width: number,
  height: number,
  maxEdge = SCREENSHOT_MAX_EDGE,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge || longest <= 0) return { width, height };
  const k = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * k)),
    height: Math.max(1, Math.round(height * k)),
  };
}

/**
 * The file name of a screenshot: app-screenshot-<date>-<time>.png. The agents'
 * instructions name this prefix, so the Assistant knows such an image is the
 * app as the user sees it.
 */
export const SCREENSHOT_PREFIX = 'app-screenshot';

export function screenshotFileName(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${SCREENSHOT_PREFIX}-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.png`
  );
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FAILURES: CaptureFailure[] = ['not-running', 'no-window', 'minimized', 'empty', 'failed'];

/**
 * The app's answer -> a result. Anything malformed is a failure (the answer
 * comes from the app's process, which runs the app's own code too: never
 * trusted beyond being an image).
 */
export function parseCaptureReply(reply: ChannelReply): CaptureResult {
  if (reply.ok && typeof reply.png === 'string' && reply.png) {
    const png = Buffer.from(reply.png, 'base64');
    const isPng = png.length > 8 && png.subarray(0, 8).equals(PNG_SIGNATURE);
    if (!isPng) return { ok: false, reason: 'failed', detail: 'the answer is not a PNG image' };
    return {
      ok: true,
      png,
      title: typeof reply.title === 'string' ? reply.title.slice(0, 200) : '',
      width: Number(reply.width) || 0,
      height: Number(reply.height) || 0,
    };
  }
  const reason = FAILURES.includes(reply.reason as CaptureFailure)
    ? (reply.reason as CaptureFailure)
    : 'failed';
  const detail = typeof reply.error === 'string' ? reply.error.slice(0, 300) : undefined;
  return detail ? { ok: false, reason, detail } : { ok: false, reason };
}

/**
 * Whether an attachment's name is one screenshotFileName gave (a `-2` when the
 * uploads folder already had it) - how our own assistant tells a screenshot of
 * the app from an image the user attached.
 */
export function isScreenshotName(name: string): boolean {
  return new RegExp(`^${SCREENSHOT_PREFIX}-\\d{8}-\\d{6}(-\\d+)?\\.png$`).test(name);
}

/**
 * Our own assistant's note beside such an image (assistant.ts stageUploads), in
 * place of the usual "call save_upload" note: what the picture is, so the model
 * reads it as the app the user sees.
 */
export function screenshotNote(name: string): string {
  return (
    `[Screenshot of the app ("${name}"): the app's window exactly as the user saw it when they took it ` +
    "with the assistant's camera button. Use it to see what they mean. It is not a file to add: do " +
    `not call save_upload for it - save it into the app (name "${name}") only if they ask for that.]`
  );
}
