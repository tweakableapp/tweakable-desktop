// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// openCoreDb - how the Electron side opens core.db (db.ts initDb), with what a
// brand-new core.db's config starts with: the assistant in the operating
// system's language - one of the offered ones, else English - so a new user's
// first launch is in their language: the splash, the assistant, and the first
// app, which starts in the assistant's language (TWEAKABLE_DEFAULT_LANG). An
// existing install keeps its config, chosen language or not: initDb writes this
// only when it creates the row.
//==============================================================================

import { app } from 'electron';
import { initDb } from './db';
import { langFromLocale, normalizeLang } from './i18n';
import type { ShellConfig } from './shell-config';

/**
 * The first config of a new core.db. getPreferredSystemLanguages works before
 * the app is ready (a command-line mode can create core.db first);
 * getLocale only after, hence the fallback order. TWEAKABLE_FIRST_LANG
 * replaces the system's language (the e2e harness pins English: its specs
 * look up English labels, whatever the test machine's language).
 */
function firstCoreConfig(): ShellConfig {
  const pinned = process.env.TWEAKABLE_FIRST_LANG;
  return {
    assistantLang: pinned
      ? normalizeLang(pinned)
      : langFromLocale(app.getPreferredSystemLanguages()[0] || app.getLocale()),
  };
}

/**
 * Open core.db (a no-op when already open), creating it with firstCoreConfig
 * when it does not exist yet. Every Electron caller opens it through here, so
 * whichever runs first on a new install (the launch, a command-line mode, an
 * app file opened) gives it the system's language.
 */
export function openCoreDb(userDataDir: string): void {
  initDb(userDataDir, firstCoreConfig());
}
