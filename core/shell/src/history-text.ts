// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// history-text.ts - a version's shown label in Settings > Changes history (and
// its "what changed" overlay, the restore title, "Undo just this"). Pure (the
// panel's Context comes in), so it is unit-tested.
//==============================================================================

import type { HistoryVersion } from '../../src/shell-bridge';
import type { Translate } from './context.svelte';

/**
 * The user's custom name if set, else a localized "Official version X" for
 * the official row, else for the pristine base entry "First installed
 * version" (a copy of an official app: its `installedVersion` is set) or
 * "Original version", else the assistant's title.
 */
export function versionLabel(
  context: Translate,
  e: Pick<HistoryVersion, 'name' | 'base' | 'title' | 'official' | 'installedVersion'>,
): string {
  if (e.name && e.name.trim()) return e.name;
  if (e.official !== undefined) {
    return context.t(
      `Official version ${e.official}`,
      `Version officielle ${e.official}`,
      `Offizielle Version ${e.official}`,
      `Versión oficial ${e.official}`,
      `公式バージョン${e.official}`,
    );
  }
  if (e.base) {
    return e.installedVersion !== undefined
      ? context.t(
          'First installed version',
          'Première version installée',
          'Erste installierte Version',
          'Primera versión instalada',
          '最初にインストールしたバージョン',
        )
      : context.t(
          'Original version',
          "Version d'origine",
          'Originalversion',
          'Versión original',
          '元のバージョン',
        );
  }
  return e.title;
}
