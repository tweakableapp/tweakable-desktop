// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// license.svelte.ts - this computer's licensing (trial / Tweakable Pro) as the
// panel shares it: Settings > License shows it and registers a serial; the
// titlebar's pills and the assistant's title (Header.svelte) and the trial lock
// (App.svelte) read it. Shell-owned, per computer. App.svelte seeds it on mount
// and follows the core's pushes; the License section re-reads it when it opens.
//==============================================================================

import type { LicenseInfo } from '../../src/shell-bridge';

class LicenseState {
  info = $state<LicenseInfo | null>(null);
  /**
   * A PAID Kit/App whose trial has expired blocks the launch; the core opens
   * the assistant on Settings > License so a serial can be entered. While that
   * block stands (gated + not allowed) the Settings modal is LOCKED to the
   * License section: every other nav item is disabled and the modal cannot be
   * closed, so the only way forward is to register (or quit). Cleared
   * automatically the moment a valid serial makes the gate allow again (a
   * registered serial refreshes `info`, so `allowed` flips true and this
   * derives back to false).
   */
  locked = $derived(!!this.info && this.info.gated && !this.info.allowed);
}

export const license = new LicenseState();

export async function loadLicensing(): Promise<void> {
  license.info = await window.shell.getLicensing();
}
