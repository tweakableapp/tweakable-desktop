// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// apps.svelte.ts - the Kit-wide list of installed apps as the panel shares it:
// Settings > Global lists them (open, export, remove, import a file, start a
// new app), Settings > License offers "Export this app" once a trial has ended,
// and the Settings nav shows Global only where the list is supported (an
// installed Core).
// App.svelte seeds it on mount and ends an import when the core says so.
//==============================================================================

import type { InstalledAppInfo } from '../../src/shell-bridge';
import type { Translate } from './context.svelte';
import { closeToast, toastError, toastOk } from './panel.svelte';

class AppsState {
  /**
   * False in a dev launch (no installed-apps layout): the Global section is
   * hidden then (loadApps sets it).
   */
  supported = $state(false);
  list = $state<InstalledAppInfo[]>([]);
  /**
   * an open / export / remove round-trip is in flight
   */
  busy = $state(false);
  /**
   * This Kit's slug, so the help/error text can show the real App-file
   * extension instead of "<kit>". The extension always begins with `tweakable`:
   * a slug already starting with `tweakable-` is used as-is, else `tweakable-`
   * is prefixed (mirrors the core's brandedKitExtension and the website's own
   * rule).
   */
  kitSlug = $state('');
  fileExt = $derived(
    this.kitSlug
      ? `.${this.kitSlug.startsWith('tweakable-') ? this.kitSlug : `tweakable-${this.kitSlug}`}`
      : '.tweakable-<kit>',
  );
}

export const apps = new AppsState();

export async function loadApps(): Promise<void> {
  try {
    const res = await window.shell.listApps();
    apps.supported = res.supported;
    apps.list = res.supported ? res.apps : [];
    if (res.kitSlug) apps.kitSlug = res.kitSlug;
  } catch {
    apps.list = [];
  }
}

/**
 * A compact signature of the list so a poll can tell when it actually changed
 * (a new app, or a re-import that bumped a version / copy count).
 */
export function appsSignature(): string {
  return apps.list.map((a) => `${a.slug}@${a.version ?? ''}#${a.copies}`).join('|');
}

/**
 * The running "Import an app..." (Settings > Global starts it; its end comes as
 * a core push to App.svelte).
 */
export const importRun = {
  /**
   * The list as it was when an import started (null = none running), so its end
   * can tell whether it changed.
   */
  before: null as string | null,
  /**
   * The app whose data the running import restores (the user's own backup),
   * else null.
   */
  restoreOf: null as string | null,
  /**
   * The "Installing..." / "Restoring..." toast, closed when the import ends
   * with nothing to say (the receiver's own window told why) - unless a newer
   * toast replaced it meanwhile.
   */
  toastId: 0,
};

/**
 * The import's receiver exited (shell:apps-import-done): reload the list.
 * Changed = the app was placed or updated -> tell the user to Open it;
 * unchanged = it failed (its own error window says why) or a question in it was
 * declined -> drop the "Installing..." note.
 */
export async function importFinished(context: Translate, code: number | null): Promise<void> {
  if (importRun.before === null) return;
  const before = importRun.before;
  const restoreOf = importRun.restoreOf;
  importRun.before = null;
  importRun.restoreOf = null;
  await loadApps();
  if (restoreOf) {
    if (code === 0) {
      toastOk(
        context.t(
          `The backup's data is in "${restoreOf}" (right away if it is open, else the next time you open it). Your previous data was saved as an export file first.`,
          `Les données de la sauvegarde sont dans « ${restoreOf} » (tout de suite si elle est ouverte, sinon à sa prochaine ouverture). Vos données précédentes ont d'abord été enregistrées dans un fichier d'export.`,
        ),
      );
    } else {
      closeToast(importRun.toastId);
    }
  } else if (appsSignature() !== before) {
    toastOk(
      context.t(
        'App installed. Click "Open" in the list above to launch it.',
        'Application installée. Cliquez sur « Ouvrir » dans la liste ci-dessus pour la lancer.',
      ),
    );
  } else {
    closeToast(importRun.toastId);
  }
}

/**
 * Export an app to a shareable file: any installed app, the running one
 * included; a native save dialog picks where. `exported` runs once the dialog
 * is done (Global closes its inline Export form then).
 */
export async function exportApp(
  context: Translate,
  slug: string,
  includeData: boolean,
  exported?: () => void,
): Promise<void> {
  if (apps.busy) return;
  apps.busy = true;
  closeToast();
  try {
    const res = await window.shell.exportApp(slug, includeData);
    exported?.();
    if (res.ok && res.path) {
      // Say plainly that this is the app AS A FILE and the person who opens it
      // needs this same Kit installed (the file names the Kit, but the Kit is
      // not on their machine unless they install it).
      toastOk(
        context.t(
          `Exported to ${res.path}. Whoever opens this file needs the same Kit installed.`,
          `Exporté vers ${res.path}. Quiconque ouvre ce fichier doit avoir le même Kit installé.`,
        ),
      );
    }
    // A cancelled save dialog leaves no notice (the user backed out on
    // purpose).
  } catch (e) {
    toastError(e instanceof Error ? e.message : String(e));
  } finally {
    apps.busy = false;
  }
}
