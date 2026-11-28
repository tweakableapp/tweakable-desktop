// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// pty-host.ts - the terminal PTY HOST: the entry of a separate Electron
// utilityProcess (forked by terminal-agents.ts through pty-host-client.ts) and
// the ONLY process that loads node-pty. It runs the terminal sessions
// (terminal-preview.ts startTerminal) and relays their bytes / exits to the
// core over the utility-process message port. If anything native in here
// crashes or hangs, only this process dies - the core reports "the terminal
// stopped" and forks a fresh host on the next start.
//
// It holds no policy: the core decides what runs (program, args, cwd, env) and
// sends it fully resolved. Messages are the HostRequest / HostEvent types of
// pty-host-client.ts.
//==============================================================================

import { startTerminal, type TerminalSession } from './terminal-preview';
import type { HostEvent, HostRequest } from './pty-host-client';
import { errorText } from './error-text';

const port = process.parentPort;
const sessions = new Map<number, TerminalSession>();

function send(ev: HostEvent): void {
  port.postMessage(ev);
}

port.on('message', (e: Electron.MessageEvent) => {
  const msg = e.data as HostRequest;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'start') {
    try {
      const session = startTerminal({
        cwd: msg.cwd,
        cols: msg.cols,
        rows: msg.rows,
        command: { file: msg.file, args: msg.args, env: msg.env },
        onData: (data) => send({ type: 'data', id: msg.id, data }),
        onExit: (code) => {
          sessions.delete(msg.id);
          send({ type: 'exit', id: msg.id, code });
        },
      });
      sessions.set(msg.id, session);
      send({ type: 'started', id: msg.id, pid: session.pid });
    } catch (err) {
      send({ type: 'error', id: msg.id, error: errorText(err) });
    }
  } else if (msg.type === 'input') {
    sessions.get(msg.id)?.write(msg.data);
  } else if (msg.type === 'resize') {
    sessions.get(msg.id)?.resize(msg.cols, msg.rows);
  } else if (msg.type === 'kill') {
    sessions.get(msg.id)?.kill();
  }
});
