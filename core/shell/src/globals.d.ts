// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The two bridges the assistant window's preload exposes on window (contract:
// src/shell-bridge.ts).
// They are the panel's only surface - there is no Node, no direct network (CSP
// forbids it).
//==============================================================================

import type { AssistantBridge, ShellBridge } from '../../src/shell-bridge';

declare global {
  interface Window {
    shell: ShellBridge;
    assistant: AssistantBridge;
  }
}
