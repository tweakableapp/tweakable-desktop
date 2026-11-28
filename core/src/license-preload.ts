// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// license-preload.ts - the bridge for the Core's first-launch LICENSE window
// (license-actions.ts showLicenseGate): the license is accepted before the app
// opens. Deliberately SEPARATE from shell-preload.ts: the license gate must NOT
// reach the privileged assistant actions (Apply, containment, ...), only the
// three calls it needs. contextIsolation is on; only `window.license` crosses
// over.
//==============================================================================

import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('license', {
  // Fetch the license TEXT to display + the localized chrome (heading / intro /
  // buttons) for the Core's current interface language. Returns { text, lang,
  // t: {...} }.
  get: () =>
    ipcRenderer.invoke('license:get') as Promise<{
      text: string;
      lang: 'en' | 'fr';
      t: { heading: string; intro: string; agree: string; decline: string };
    }>,
  // The user accepted: persist acceptance and let launch proceed to the app.
  accept: () => ipcRenderer.invoke('license:accept'),
  // The user declined: the app does not open; the Core quits.
  decline: () => ipcRenderer.invoke('license:decline'),
});
