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

import type { InstalledAppInfo, WithKitChoice, WithKitTarget } from '../../src/shell-bridge';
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
  /**
   * The Kit's display name, and the systems an export "with the Kit" can be
   * made for (none = the Export form does not offer it).
   */
  kitName = $state('');
  withKitTargets = $state<WithKitChoice[]>([]);
  /**
   * Where a running export "with the Kit" is ("Downloading ... 40%"), else
   * empty.
   */
  exportProgress = $state('');
}

export const apps = new AppsState();

export async function loadApps(): Promise<void> {
  try {
    const res = await window.shell.listApps();
    apps.supported = res.supported;
    apps.list = res.supported ? res.apps : [];
    if (res.kitSlug) apps.kitSlug = res.kitSlug;
    apps.kitName = res.kitName;
    apps.withKitTargets = res.withKitTargets;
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
          `Die Daten der Sicherung kommen in „${restoreOf}“ (sofort, wenn die App geöffnet ist, sonst beim nächsten Öffnen). Deine bisherigen Daten wurden vorher als Exportdatei gespeichert.`,
          `Los datos de la copia de seguridad están en “${restoreOf}” (al instante si está abierta; si no, la próxima vez que la abras). Tus datos anteriores se guardaron antes como archivo de exportación.`,
          `バックアップのデータは「${restoreOf}」に入りました（開いている場合はすぐに、そうでなければ次に開いたときに）。以前のデータは、先にエクスポートファイルとして保存されました。`,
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
        'App installiert. Klicke in der Liste oben auf „Öffnen“, um sie zu starten.',
        'App instalada. Haz clic en “Abrir” en la lista de arriba para iniciarla.',
        'アプリをインストールしました。上のリストの「開く」をクリックすると起動します。',
      ),
    );
  } else {
    closeToast(importRun.toastId);
  }
}

/**
 * The folder of a file path, as the system writes it (either separator).
 */
function folderOf(file: string): string {
  return file.slice(0, Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')));
}

/**
 * Export an app to a shareable file: any installed app, the running one
 * included; a native save dialog picks where. `exported` runs once the export
 * is done (Global closes its inline Export form then). With `withKit` (some of
 * apps.withKitTargets): one file per system that also holds the Kit's
 * installer, in a folder a native dialog picks; its progress shows in
 * apps.exportProgress meanwhile.
 */
export async function exportApp(
  context: Translate,
  slug: string,
  includeData: boolean,
  exported?: () => void,
  withKit?: WithKitTarget[],
): Promise<void> {
  if (apps.busy) return;
  apps.busy = true;
  closeToast();
  const offProgress = window.shell.onExportProgress((text) => (apps.exportProgress = text));
  try {
    // A plain copy of the targets: a $state proxy does not cross the bridge.
    const res = await window.shell.exportApp(
      slug,
      includeData,
      withKit?.map((t) => ({ os: t.os, arch: t.arch })),
    );
    exported?.();
    if (res.ok && res.paths?.length) {
      // The opposite promise of a plain export: this file needs nothing else.
      const where = res.paths.length === 1 ? res.paths[0] : folderOf(res.paths[0]);
      toastOk(
        res.paths.length === 1
          ? context.t(
              `Exported to ${where}. Whoever receives this file needs nothing else: it installs ${apps.kitName} and the app.`,
              `Exporté vers ${where}. La personne qui reçoit ce fichier n'a besoin de rien d'autre : il installe ${apps.kitName} et l'application.`,
              `Exportiert nach ${where}. Wer diese Datei erhält, braucht nichts weiter: Sie installiert ${apps.kitName} und die App.`,
              `Exportado a ${where}. Quien reciba este archivo no necesita nada más: instala ${apps.kitName} y la app.`,
              `${where}にエクスポートしました。このファイルを受け取った人は、ほかに何も必要ありません：${apps.kitName}とアプリがインストールされます。`,
            )
          : context.t(
              `${res.paths.length} files exported to ${where}, one per system. Whoever receives one needs nothing else: it installs ${apps.kitName} and the app.`,
              `${res.paths.length} fichiers exportés vers ${where}, un par système. La personne qui en reçoit un n'a besoin de rien d'autre : il installe ${apps.kitName} et l'application.`,
              `${res.paths.length} Dateien nach ${where} exportiert, eine pro System. Wer eine erhält, braucht nichts weiter: Sie installiert ${apps.kitName} und die App.`,
              `${res.paths.length} archivos exportados a ${where}, uno por sistema. Quien reciba uno no necesita nada más: instala ${apps.kitName} y la app.`,
              `${res.paths.length}個のファイルを${where}にエクスポートしました（システムごとに1つ）。受け取った人は他に何も必要ありません：${apps.kitName}とアプリがインストールされます。`,
            ),
      );
    } else if (res.ok && res.path) {
      // Say plainly that this is the app AS A FILE and the person who opens it
      // needs this same Kit installed (the file names the Kit, but the Kit is
      // not on their machine unless they install it).
      toastOk(
        context.t(
          `Exported to ${res.path}. Whoever opens this file needs the same Kit installed.`,
          `Exporté vers ${res.path}. Quiconque ouvre ce fichier doit avoir le même Kit installé.`,
          `Exportiert nach ${res.path}. Wer diese Datei öffnet, muss dasselbe Kit installiert haben.`,
          `Exportado a ${res.path}. Quien abra este archivo necesita tener instalado el mismo Kit.`,
          `${res.path}にエクスポートしました。このファイルを開く人には、同じKitのインストールが必要です。`,
        ),
      );
    } else if (res.error) {
      toastError(res.error);
    }
    // A cancelled dialog leaves no notice (the user backed out on purpose).
  } catch (e) {
    toastError(e instanceof Error ? e.message : String(e));
  } finally {
    offProgress();
    apps.exportProgress = '';
    apps.busy = false;
  }
}
