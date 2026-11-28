// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// choice-preload.ts - the bridge of the core's choice dialog
// (choice-dialog.ts, shell/choice.html): what to show, the answer, and the
// page's height. Deliberately separate from shell-preload.ts: the dialog
// reaches nothing else. contextIsolation is on; only `window.choice` crosses
// over.
//==============================================================================

import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('choice', {
  // The dialog to show: { title, message, detail, buttons: [{ label, style }],
  // defaultId, cancelId, icon, lang }.
  get: () => ipcRenderer.invoke('choice:get'),
  // The user's answer: the index of the button.
  choose: (index: number) => ipcRenderer.invoke('choice:choose', index),
  // The page's content height, so the window fits it.
  size: (height: number) => ipcRenderer.send('choice:size', height),
});
