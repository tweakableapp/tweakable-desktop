// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// json-line-channel.ts - the core's side of a private pipe to an Electron
// process it started: one JSON object per line, both ways. A request carries an
// `id`, its reply the same `id`; any other line with an `event` is an event.
// Used for the assistant's throwaway app copy (app-repro.ts, its driver on
// fd 3) and for the user's own app (app-process.ts, its core channel on fd 3 -
// app-capture.ts).
// Electron-free (unit-tested under node --test).
//==============================================================================

import type { Duplex } from 'node:stream';

export interface ChannelReply {
  id: number;
  ok: boolean;
  text?: string;
  /**
   * A screenshot, base64 PNG.
   */
  png?: string;
  /**
   * The repro `settle`: whether the page went quiet before PAGE_SETTLE_CAP_MS
   * (waitPageSettled).
   */
  settled?: boolean;
  error?: string;
  [k: string]: unknown;
}
export interface ChannelEvent {
  event: string;
  [k: string]: unknown;
}

export interface JsonLineChannel {
  send(cmd: Record<string, unknown>, timeoutMs: number): Promise<ChannelReply>;
  close(): void;
}

/**
 * The longest line kept while waiting for its newline (a screenshot is a few MB
 * of base64).
 */
const MAX_LINE = 64 * 1024 * 1024;

/**
 * `peer` names the other side in the errors a request resolves with ("the app
 * copy").
 */
export function createJsonLineChannel(
  stream: Duplex,
  onEvent: (e: ChannelEvent) => void,
  peer: string,
): JsonLineChannel {
  let nextId = 1;
  let buf = '';
  const pending = new Map<number, (r: ChannelReply) => void>();
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buf += chunk;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== 'object') continue;
      const m = msg as Record<string, unknown>;
      if (typeof m.id === 'number' && pending.has(m.id)) {
        const resolve = pending.get(m.id);
        pending.delete(m.id);
        resolve?.(m as unknown as ChannelReply);
      } else if (typeof m.event === 'string') {
        onEvent(m as ChannelEvent);
      }
    }
    // A runaway line (no newline) cannot grow without bound.
    if (buf.length > MAX_LINE) buf = '';
  });
  const failAll = (error: string) => {
    for (const [id, resolve] of pending) resolve({ id, ok: false, error });
    pending.clear();
  };
  stream.on('close', () => failAll(`${peer} has exited`));
  stream.on('error', () => {});
  return {
    send(cmd, timeoutMs) {
      const id = nextId++;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ id, ok: false, error: `no answer from ${peer} after ${timeoutMs / 1000}s` });
        }, timeoutMs);
        pending.set(id, (r) => {
          clearTimeout(timer);
          resolve(r);
        });
        if (stream.destroyed || !stream.writable) {
          pending.delete(id);
          clearTimeout(timer);
          resolve({ id, ok: false, error: `${peer} has exited` });
          return;
        }
        stream.write(JSON.stringify({ ...cmd, id }) + '\n');
      });
    },
    close() {
      failAll(`${peer} was stopped`);
      stream.destroy();
    },
  };
}
