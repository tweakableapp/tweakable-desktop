// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// assistant-channel.ts - reaching the assistant panel from the main process:
// whether it exists, and pushing an event to it.
//==============================================================================

import type { IpcMainInvokeEvent } from 'electron';
import { session } from './session-state';

/**
 * Whether the assistant panel exists (created and not destroyed).
 */
export function assistantAlive(): boolean {
  return !!session.assistantView && !session.assistantView.webContents.isDestroyed();
}

/**
 * Push an event to the assistant panel, when it exists.
 */
export function sendToAssistant(channel: string, ...args: unknown[]): void {
  if (assistantAlive()) session.assistantView!.webContents.send(channel, ...args);
}

export function isShellSender(e: IpcMainInvokeEvent): boolean {
  const wc = e.sender;
  // The assistant panel renders in its own child view inside the float window,
  // so gate on THAT webContents, not the float window's own blank one.
  return (
    !!session.assistantView &&
    !session.assistantView.webContents.isDestroyed() &&
    wc === session.assistantView.webContents
  );
}
