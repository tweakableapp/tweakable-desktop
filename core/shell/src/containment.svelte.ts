// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// containment.svelte.ts - the agent's network confinement as the panel shares
// it: the titlebar's warning pill (Header.svelte) shows it while Settings is
// closed, Settings > Containment shows + changes it. App.svelte seeds it on
// mount and follows the core's pushes.
//==============================================================================

import type { NetConfinementInfo } from '../../src/shell-bridge';

export const net = $state({
  // The `run` tool's network-confinement state (null until the first read).
  info: null as NetConfinementInfo | null,
});
