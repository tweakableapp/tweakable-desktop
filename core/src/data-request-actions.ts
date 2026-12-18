// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// data-request-actions.ts - the USER's side of a data request
// (data-request-flow.ts), as the Assistant window's IPC: read the state, try
// the request on a copy (a read request: run its query on a copy), run it,
// share a read request's rows with the AI, decline it, undo the last one that
// ran, close its banner. All shell-gated: only the assistant panel may decide -
// never the app (which the agent edits), and no agent has a way to these
// channels.
//==============================================================================

import { ipcMain } from 'electron';
import { isShellSender } from './assistant-channel';
import type { DataRequestFlow } from './data-request-flow';

const SHELL_ONLY = 'a data request can only be decided from the shell';

function requestId(id: unknown): string {
  if (typeof id !== 'string' || !id || id.length > 100) throw new Error('no request id');
  return id;
}

export function registerDataRequestIpc(flow: DataRequestFlow): void {
  ipcMain.handle('data-requests:get', (e) => {
    if (!isShellSender(e)) throw new Error(SHELL_ONLY);
    return flow.state();
  });
  ipcMain.handle('data-requests:try', (e, id: unknown) => {
    if (!isShellSender(e)) throw new Error(SHELL_ONLY);
    return flow.tryIt(requestId(id));
  });
  ipcMain.handle('data-requests:run', (e, id: unknown) => {
    if (!isShellSender(e)) throw new Error(SHELL_ONLY);
    return flow.run(requestId(id));
  });
  ipcMain.handle('data-requests:share', (e, id: unknown) => {
    if (!isShellSender(e)) throw new Error(SHELL_ONLY);
    return flow.share(requestId(id));
  });
  ipcMain.handle('data-requests:decline', (e, id: unknown) => {
    if (!isShellSender(e)) throw new Error(SHELL_ONLY);
    return flow.decline(requestId(id));
  });
  ipcMain.handle('data-requests:undo', (e, id: unknown) => {
    if (!isShellSender(e)) throw new Error(SHELL_ONLY);
    return flow.undo(requestId(id));
  });
  ipcMain.handle('data-requests:hide-done', (e, id: unknown) => {
    if (!isShellSender(e)) throw new Error(SHELL_ONLY);
    flow.hideDone(requestId(id));
  });
}
