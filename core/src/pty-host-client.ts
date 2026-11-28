// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// pty-host-client.ts - the core main process's side of the terminal PTY HOST
// (pty-host.ts): a separate Electron utilityProcess that is the ONLY place
// node-pty (a native addon) is loaded.
//
// Why a separate process (the VS Code "pty host" pattern): a native crash or
// hang in the pseudo- terminal layer must never take down the core - the core
// hosts the assistant, the approval gate and the app's supervision. With the
// pty in its own process, the worst case is "the terminal stopped": every live
// session gets an exit (code -1 + a reason) and the next start forks a fresh
// host.
//
// The host is forked lazily on the first start and kept for later sessions. The
// fork is injected (terminal-agents.ts passes Electron's utilityProcess.fork)
// so the protocol + crash handling are unit-tested with a fake port.
//==============================================================================

/**
 * main -> host
 */
export type HostRequest =
  | {
      type: 'start';
      id: number;
      file: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
      cols: number;
      rows: number;
    }
  | { type: 'input'; id: number; data: string }
  | { type: 'resize'; id: number; cols: number; rows: number }
  | { type: 'kill'; id: number };

/**
 * host -> main
 */
export type HostEvent =
  | { type: 'started'; id: number; pid: number }
  | { type: 'error'; id: number; error: string }
  | { type: 'data'; id: number; data: string }
  | { type: 'exit'; id: number; code: number };

/**
 * The subset of Electron's UtilityProcess the client uses.
 */
export interface HostPort {
  postMessage(msg: HostRequest): void;
  on(event: 'message', cb: (msg: HostEvent) => void): unknown;
  on(event: 'exit', cb: (code: number) => void): unknown;
  kill(): boolean;
}

export interface HostedSession {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface HostedStartOptions {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  onData: (data: string) => void;
  /**
   * `error` is set when the session ended because the HOST died, not because
   * the program exited.
   */
  onExit: (code: number, error?: string) => void;
}

export interface PtyHostClient {
  start(opts: HostedStartOptions): Promise<HostedSession>;
  /**
   * Kill the host (core exit). Live sessions die with it (no exit callbacks);
   * pending starts reject.
   */
  dispose(): void;
}

interface Live {
  onData: HostedStartOptions['onData'];
  onExit: HostedStartOptions['onExit'];
  /**
   * Set while the start is pending (no 'started' / 'error' yet).
   */
  pending: { resolve: (pid: number) => void; reject: (err: Error) => void } | null;
}

export function createPtyHostClient(opts: {
  fork: () => HostPort;
  /**
   * Told when the host process exits on its own (crash / unexpected exit), for
   * the core log.
   */
  onHostExit?: (code: number) => void;
  startTimeoutMs?: number;
}): PtyHostClient {
  let host: HostPort | null = null;
  let disposed = false;
  let seq = 0;
  const live = new Map<number, Live>();

  function onEvent(ev: HostEvent): void {
    const s = live.get(ev.id);
    if (!s) return;
    if (ev.type === 'started') {
      s.pending?.resolve(ev.pid);
      s.pending = null;
    } else if (ev.type === 'error') {
      live.delete(ev.id);
      s.pending?.reject(new Error(ev.error));
    } else if (ev.type === 'data') {
      s.onData(ev.data);
    } else if (ev.type === 'exit') {
      live.delete(ev.id);
      s.onExit(ev.code);
    }
  }

  function ensureHost(): HostPort {
    if (host) return host;
    const h = opts.fork();
    host = h;
    h.on('message', (ev) => {
      if (host === h) onEvent(ev);
    });
    h.on('exit', (code) => {
      if (host !== h) return;
      host = null;
      if (disposed) return;
      opts.onHostExit?.(code);
      // Every session on the dead host is over: fail pending starts, end
      // running ones.
      const reason = `the terminal process stopped unexpectedly (exit code ${code})`;
      for (const s of live.values()) {
        if (s.pending) s.pending.reject(new Error(reason));
        else s.onExit(-1, reason);
      }
      live.clear();
    });
    return h;
  }

  return {
    start(o: HostedStartOptions): Promise<HostedSession> {
      if (disposed) return Promise.reject(new Error('the terminal host is shut down'));
      const h = ensureHost();
      const id = ++seq;
      const timeoutMs = opts.startTimeoutMs ?? 15_000;
      return new Promise<HostedSession>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (live.get(id)?.pending) {
            live.delete(id);
            h.postMessage({ type: 'kill', id });
            reject(new Error('the terminal did not start in time'));
          }
        }, timeoutMs);
        live.set(id, {
          onData: o.onData,
          onExit: o.onExit,
          pending: {
            resolve: (pid) => {
              clearTimeout(timer);
              resolve({
                pid,
                write: (data) => host === h && h.postMessage({ type: 'input', id, data }),
                resize: (cols, rows) =>
                  host === h && h.postMessage({ type: 'resize', id, cols, rows }),
                kill: () => host === h && h.postMessage({ type: 'kill', id }),
              });
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          },
        });
        h.postMessage({
          type: 'start',
          id,
          file: o.file,
          args: o.args,
          cwd: o.cwd,
          env: o.env,
          cols: o.cols,
          rows: o.rows,
        });
      });
    },
    dispose(): void {
      disposed = true;
      const pending = [...live.values()].map((s) => s.pending);
      live.clear();
      for (const p of pending) p?.reject(new Error('the terminal host is shut down'));
      const h = host;
      host = null;
      h?.kill();
    },
  };
}
