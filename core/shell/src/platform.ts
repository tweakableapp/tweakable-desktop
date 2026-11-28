// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

/**
 * The OS the assistant window runs on (from the preload). On macOS the window
 * keeps the native traffic-light buttons, so the titlebar and the dialogs put
 * their close control on the left.
 */
export const isMac = typeof window !== 'undefined' && window.shell?.platform === 'darwin';
