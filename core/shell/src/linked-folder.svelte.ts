// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// linked-folder.svelte.ts - this app's LINKED FOLDER (the user's own folder,
// under their version control, that applied changes are exported to and
// imported from) as the panel's components share it: its state (Settings >
// Version control shows it, the Git dialog updates it after its own actions)
// and "Open in terminal".
//==============================================================================

import type { LinkedFolderState } from '../../src/shell-bridge';
import type { Translate } from './context.svelte';
import { terminalFailText } from './linked-folder-text';

export const vcs = $state({
  // The linked folder's state (null until the first read).
  linked: null as LinkedFolderState | null,
});

export async function loadLinkedFolder(): Promise<void> {
  vcs.linked = await window.shell.getLinkedFolder();
}

/**
 * Opens the user's own terminal in the linked folder; '' = it opened, else why
 * not.
 */
export async function openTerminalHere(context: Translate): Promise<string> {
  try {
    const r = await window.shell.openLinkedFolderTerminal();
    return r.ok ? '' : terminalFailText(context, r);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
