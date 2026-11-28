// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// change-title.ts - normalize the model's raw change-title output into one
// clean change-history label. Kept out of assistant.ts (which imports electron)
// so this pure logic unit-tests under `node --test`.
//==============================================================================

/**
 * Take the first line only, unwrap a MATCHING surrounding quote pair (the model
 * sometimes wraps the whole title in quotes despite the instruction) while
 * KEEPING inner quotes - so `Update greeting to "Hello"` is left intact and
 * only `"Add a toggle"` is unwrapped - then cap the length. Returns null for an
 * empty result. A LONE leading or trailing quote is kept: stripping it would
 * chop the closing quote off a legitimate inner-quoted value.
 */
export function cleanChangeTitle(text: string): string | null {
  const title = String(text || '')
    .split('\n', 1)[0]
    .trim()
    .replace(/^(["'])(.*)\1$/, '$2')
    .trim();
  return title ? title.slice(0, 80) : null;
}
