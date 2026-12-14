<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Settings > Global > Apps: the Kit-wide list of installed apps
  (apps.svelte.ts) - open one in its own window, export it to a file, remove
  it - plus "Import an app..." and "New app...". Shown only where the list is
  supported (an installed Core).
-->
<script lang="ts">
  import { untrack } from 'svelte';
  import { getAssistantContext } from './context.svelte';
  import { closeToast, panel, showToast, toastError, toastOk } from './panel.svelte';
  import { apps, appsSignature, exportApp, importRun, loadApps } from './apps.svelte';
  import type { WithKitTarget } from '../../src/shell-bridge';

  const context = getAssistantContext();

  /**
   * --- Global > Apps > "Import an app...": pick a `.tweakable-<kitSlug>` file,
   *     the Core hands it to its own receiver (a detached `--install-app`). The
   *     receiver reports a failure itself (an error window); here we only show
   *     that it started, or the immediate name checks (a file for another Kit /
   *     not an App file), and the list reloads when it exits.
   */
  let importBusy = $state(false);

  async function importAppUi() {
    if (importBusy) return;
    importBusy = true;
    closeToast();
    try {
      const res = await window.shell.importApp();
      if (res.ok && res.restoreOf) {
        // The user's own backup: its data is restored into the app it came
        // from.
        importRun.toastId = showToast(
          'info',
          context.t(
            `Restoring the data of "${res.restoreOf}"... If something is wrong, an error window says what.`,
            `Restauration des données de « ${res.restoreOf} »... En cas de problème, une fenêtre d'erreur l'indique.`,
          ),
        );
        importRun.restoreOf = res.restoreOf;
        importRun.before = appsSignature();
      } else if (res.ok) {
        importRun.toastId = showToast(
          'info',
          context.t(
            'Installing... it appears in the list above when ready. If something is wrong, an error window says what.',
            "Installation en cours... elle apparaît dans la liste ci-dessus une fois prête. En cas de problème, une fenêtre d'erreur l'indique.",
          ),
        );
        // The receiver runs in a DETACHED child (with --no-launch, so the app
        // does NOT open on its own); when it exits, onAppsImportDone reloads
        // the list (importFinished).
        importRun.before = appsSignature();
      } else if (res.cancelled) {
        // Nothing picked - stay quiet.
      } else if (res.reason === 'other-kit') {
        toastError(context.t(
          `This file is an app for another Kit ("${res.kitSlug ?? '?'}"). Open it with that Kit instead - each Kit installs its own apps.`,
          `Ce fichier est une application pour un autre Kit (« ${res.kitSlug ?? '?'} »). Ouvrez-le avec ce Kit-là - chaque Kit installe ses propres applications.`,
        ));
      } else if (res.reason === 'unknown') {
        toastError(context.t(
          `This is not an app file for this Kit. An app file ends with "${apps.fileExt}".`,
          `Ce n'est pas un fichier d'application pour ce Kit. Un fichier d'application se termine par « ${apps.fileExt} ».`,
        ));
      } else {
        toastError(context.t(
          'The installer could not be started. Double-click the app file in your file manager instead.',
          "L'installateur n'a pas pu démarrer. Double-cliquez plutôt sur le fichier d'application dans votre gestionnaire de fichiers.",
        ));
      }
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      importBusy = false;
    }
  }

  /**
   * --- Global > Apps: the Kit-wide list of installed apps. Open another
   *     installed app in its own window, or remove one (its template +
   *     launcher; copies are always kept). The running app (`current`) can be
   *     neither opened again nor removed. The list is read-only; open + remove
   *     go through the shell-gated IPC and then reload.
   */
  let confirmRemoveAppSlug = $state<string | null>(null);
  /**
   * The inline Export form on one app row, and whether its data comes along.
   */
  let exportAppSlug = $state<string | null>(null);
  let exportAppIncludeData = $state(false);
  /**
   * Whether the export also carries the Kit's installer, and for which of
   * apps.withKitTargets (as "os-arch").
   */
  let exportAppWithKit = $state(false);
  let exportAppSystems = $state<string[]>([]);
  const systemKey = (t: WithKitTarget): string => `${t.os}-${t.arch}`;
  const exportTargets = $derived(
    exportAppWithKit
      ? apps.withKitTargets
          .filter((t) => exportAppSystems.includes(systemKey(t)))
          .map(({ os, arch }) => ({ os, arch }))
      : undefined,
  );


  async function openAppUi(slug: string) {
    if (apps.busy) return;
    apps.busy = true;
    closeToast();
    try {
      await window.shell.openApp(slug);
      toastOk(context.t(
        'Opening in its own window. This app keeps running.',
        "Ouverture dans sa propre fenêtre. Cette application continue de fonctionner.",
      ));
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      apps.busy = false;
    }
  }

  async function removeAppUi(slug: string) {
    if (apps.busy) return;
    apps.busy = true;
    closeToast();
    // An app made with "New app" was never installed from a file, so only a
    // file exported from it brings it back.
    const newApp = apps.list.find((a) => a.slug === slug)?.newApp === true;
    try {
      const res = await window.shell.uninstallApp(slug);
      confirmRemoveAppSlug = null;
      toastOk(
        res.keptCopies === 0
          ? context.t('App removed.', 'Application retirée.')
          : newApp
            ? context.t(
                'App removed. Its changes and data stay on this computer: importing a file you exported from it brings them back.',
                "Application retirée. Ses modifications et ses données restent sur cet ordinateur : importer un fichier que vous en avez exporté les retrouve.",
              )
            : context.t(
                'App removed. Your changes and data were kept: installing it again brings them back.',
                "Application retirée. Vos modifications et vos données ont été conservées : la réinstaller les retrouve.",
              ));
      await loadApps();
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      apps.busy = false;
    }
  }

  /**
   * --- Global > Apps > "New app...": a second, different app started from an
   *     installed app - its own app-menu + "Open with" entries - instead of
   *     another version of the same app. The core places it, then opens it in
   *     its own window.
   */
  let newAppOpen = $state(false);
  let newAppName = $state('');
  let newAppSource = $state('');
  let newAppFrom = $state<'installed' | 'current'>('installed');
  let newAppBusy = $state(false);
  /**
   * The starting points: every installed app, the Kit's starter first.
   */
  const newAppSources = $derived(
    [...apps.list].sort((a, b) => Number(b.starter) - Number(a.starter)),
  );

  /**
   * Another app already shows this name (case-insensitive): warned, not
   * refused.
   */
  const newAppNameClash = $derived.by(() => {
    const n = newAppName.replace(/\s+/g, ' ').trim().toLowerCase();
    return n !== '' && apps.list.some((a) => a.name.trim().toLowerCase() === n);
  });

  function openNewAppForm() {
    newAppOpen = true;
    newAppName = '';
    newAppSource = newAppSources[0]?.slug ?? '';
    newAppFrom = 'installed';
  }

  async function newAppUi() {
    const name = newAppName.trim();
    if (!name || !newAppSource || newAppBusy) return;
    newAppBusy = true;
    closeToast();
    try {
      await window.shell.newApp(newAppSource, name, newAppFrom);
      newAppOpen = false;
      toastOk(context.t(
        `"${name}" was created and opens in its own window. This app keeps running.`,
        `« ${name} » a été créée et s'ouvre dans sa propre fenêtre. Cette application continue de fonctionner.`,
      ));
      await loadApps();
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      newAppBusy = false;
    }
  }

  // (Re)load on open and whenever App.svelte asks the open section to read its
  // data again.
  $effect(() => {
    void panel.reload;
    untrack(() => void loadApps());
  });
</script>

<p class="a-help">
  {context.t(
    'These options apply to the whole Kit, not only to this app.',
    "Ces options s'appliquent à tout le Kit, pas seulement à cette application.",
  )}
</p>
<hr class="a-set-div" />
<h2 class="a-subhead">{context.t('Apps', 'Applications')}</h2>
<p class="a-help">
  {context.t(
    'Apps installed on this Kit. Open one in its own window, export one to a file, or remove one - removing keeps its changes and data on this computer.',
    "Applications installées sur ce Kit. Ouvrez-en une dans sa propre fenêtre, exportez-en une dans un fichier, ou retirez-en une - le retrait conserve ses modifications et ses données sur cet ordinateur.",
  )}
</p>
{#if apps.list.length > 0}
  {#snippet exportAppButton(slug: string)}
    <button
      class="a-btn a-btn-ghost"
      type="button"
      disabled={apps.busy}
      title={context.t(
        'Save this app as a file you can give to a friend or move to another computer',
        'Enregistrer cette application dans un fichier à donner à un ami ou à déplacer vers un autre ordinateur',
      )}
      onclick={() => {
        exportAppSlug = slug;
        exportAppIncludeData = false;
        exportAppWithKit = false;
        exportAppSystems = apps.withKitTargets.map(systemKey);
        confirmRemoveAppSlug = null;
      }}>{context.t('Export...', 'Exporter...')}</button>
  {/snippet}
  <ul class="a-apps-list">
    {#each apps.list as a (a.slug)}
      <li class="a-app-row" class:is-current={a.current}>
        <div class="a-app-main">
          <span class="a-app-name">
            {a.name}
            {#if a.current}<span class="a-app-badge"
                >{context.t('Running now', 'En cours')}</span>{/if}
          </span>
          {#if a.version}<span class="a-app-meta"><span>v{a.version}</span></span>{/if}
        </div>
        <div class="a-app-acts" class:is-exporting={exportAppSlug === a.slug}>
          {#if exportAppSlug === a.slug}
            <div class="a-export-opts">
              <label class="a-export-opt">
                <input
                  type="checkbox"
                  bind:checked={exportAppIncludeData}
                  disabled={apps.busy} />
                {context.t(
                  'Include my data (for my own other computer)',
                  'Inclure mes données (pour mon autre ordinateur)',
                )}
              </label>
              {#if apps.withKitTargets.length > 0}
                <label
                  class="a-export-opt"
                  title={context.t(
                    `One file that also holds ${apps.kitName}'s installer: whoever receives it needs nothing else`,
                    `Un seul fichier qui contient aussi l'installateur de ${apps.kitName} : la personne qui le reçoit n'a besoin de rien d'autre`,
                  )}>
                  <input
                    type="checkbox"
                    bind:checked={exportAppWithKit}
                    disabled={apps.busy} />
                  {context.t(
                    `Include ${apps.kitName} (for someone who does not have it)`,
                    `Inclure ${apps.kitName} (pour quelqu'un qui ne l'a pas)`,
                  )}
                </label>
                {#if exportAppWithKit}
                  <div class="a-export-systems">
                    {#each apps.withKitTargets as target (systemKey(target))}
                      <label class="a-export-opt">
                        <input
                          type="checkbox"
                          bind:group={exportAppSystems}
                          value={systemKey(target)}
                          disabled={apps.busy} />
                        {target.label}
                      </label>
                    {/each}
                  </div>
                {/if}
              {/if}
              {#if apps.exportProgress}
                <span class="a-app-meta">{apps.exportProgress}</span>
              {/if}
            </div>
            <button
              class="a-btn"
              type="button"
              disabled={apps.busy || exportTargets?.length === 0}
              onclick={() =>
                exportApp(
                  context,
                  a.slug,
                  exportAppIncludeData,
                  () => (exportAppSlug = null),
                  exportTargets,
                )}>{context.t('Export', 'Exporter')}</button>
            <button
              class="a-btn a-btn-ghost"
              type="button"
              disabled={apps.busy}
              onclick={() => (exportAppSlug = null)}
              >{context.t('Cancel', 'Annuler')}</button>
          {:else if a.current}
            <span class="a-app-meta"
              >{context.t('This app', 'Cette application')}</span>
            {@render exportAppButton(a.slug)}
          {:else if confirmRemoveAppSlug === a.slug}
            <span class="a-hist-confirm"
              >{context.t(
                'Remove this app? Your changes and data are kept.',
                'Retirer cette application ? Vos modifications et vos données sont conservées.',
              )}</span>
            <button
              class="a-btn a-btn-danger"
              type="button"
              disabled={apps.busy}
              onclick={() => removeAppUi(a.slug)}>{context.t('Remove', 'Retirer')}</button>
            <button
              class="a-btn a-btn-ghost"
              type="button"
              onclick={() => (confirmRemoveAppSlug = null)}
              >{context.t('Cancel', 'Annuler')}</button>
          {:else}
            <button
              class="a-btn"
              type="button"
              disabled={apps.busy}
              onclick={() => openAppUi(a.slug)}>{context.t('Open', 'Ouvrir')}</button>
            {@render exportAppButton(a.slug)}
            <button
              class="a-btn a-btn-ghost"
              type="button"
              disabled={apps.busy}
              onclick={() => (confirmRemoveAppSlug = a.slug)}
              >{context.t('Remove', 'Retirer')}</button>
          {/if}
        </div>
      </li>
    {/each}
  </ul>
{/if}
{#if apps.list.length > 0}
  <hr class="a-set-div" />
  <div class="a-field">
    <span class="a-label">{context.t('New app', 'Nouvelle application')}</span>
    {#if newAppOpen}
      <div class="a-app-dup">
        <input
          class="a-input"
          type="text"
          maxlength="80"
          placeholder={context.t('Name for the new app', 'Nom de la nouvelle application')}
          bind:value={newAppName}
          disabled={newAppBusy}
          onkeydown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void newAppUi();
            } else if (e.key === 'Escape') {
              newAppOpen = false;
            }
          }} />
        <span class="a-app-dup-title">{context.t('Start from', 'Partir de')}</span>
        <select class="a-input" bind:value={newAppSource} disabled={newAppBusy}>
          {#each newAppSources as a (a.slug)}
            <option value={a.slug}
              >{a.starter
                ? context.t(`${a.name} (the Kit's starter app)`, `${a.name} (l'application de départ du Kit)`)
                : a.name}</option>
          {/each}
        </select>
        <label
          ><input
            type="radio"
            name="newAppFrom"
            value="installed"
            bind:group={newAppFrom}
            disabled={newAppBusy} />
          {context.t(
            'As it was installed - without your changes or your data',
            'Telle qu\'installée - sans vos modifications ni vos données',
          )}</label
        >
        <label
          ><input
            type="radio"
            name="newAppFrom"
            value="current"
            bind:group={newAppFrom}
            disabled={newAppBusy} />
          {context.t(
            'As it is now - with your approved changes and your data',
            'Telle qu\'elle est maintenant - avec vos modifications approuvées et vos données',
          )}</label
        >
        {#if newAppNameClash}
          <div class="a-warn" role="status">
            {context.t(
              'An app with this name already exists. You can keep it, but a different name is easier to tell apart in your app menu.',
              "Une application porte déjà ce nom. Vous pouvez le garder, mais un nom différent est plus facile à distinguer dans votre menu d'applications.",
            )}
          </div>
        {/if}
        <div class="a-import-app">
          <button
            class="a-btn"
            type="button"
            disabled={newAppBusy || !newAppName.trim() || !newAppSource}
            onclick={newAppUi}>{context.t('Create and open', 'Créer et ouvrir')}</button>
          <button
            class="a-btn a-btn-ghost"
            type="button"
            disabled={newAppBusy}
            onclick={() => (newAppOpen = false)}>{context.t('Cancel', 'Annuler')}</button>
        </div>
      </div>
    {:else}
      <div class="a-import-app">
        <button class="a-btn" type="button" onclick={openNewAppForm}
          >{context.t('New app...', 'Nouvelle application...')}</button>
      </div>
    {/if}
    <span class="a-help"
      >{context.t(
        'Start a separate app, with its own entry in your app menu and in "Open with" and its own change history. It starts from the app you pick, as it was installed or as it is now. An app started from a paid app needs that app\'s license.',
        "Démarrez une application distincte, avec sa propre entrée dans votre menu d'applications et dans « Ouvrir avec », et son propre historique. Elle part de l'application choisie, telle qu'installée ou telle qu'elle est maintenant. Une application créée à partir d'une application payante nécessite la licence de celle-ci.",
      )}</span>
  </div>
{/if}
<hr class="a-set-div" />
<div class="a-field">
  <span class="a-label">{context.t('Import an app', 'Importer une application')}</span>
  <div class="a-import-app">
    <button class="a-btn" type="button" disabled={importBusy} onclick={importAppUi}
      >{context.t('Import an app...', 'Importer une application...')}</button>
  </div>
  <span class="a-help"
    >{context.t(
      `Apps for this Kit come as a single file whose name ends with "${apps.fileExt}" - from the marketplace, or shared by someone. Double-clicking such a file installs it; this button does the same for a file you pick, and works even if your system does not know the file type. The file is checked against the Tweakable signature before anything is installed. The imported app then appears in the list above, where you can open it; this app keeps running.`,
      `Les applications pour ce Kit se présentent en un seul fichier dont le nom se termine par « ${apps.fileExt} » - depuis le marché, ou partagé par quelqu'un. Un double-clic sur ce fichier l'installe ; ce bouton fait la même chose pour un fichier que vous choisissez, même si votre système ne reconnaît pas ce type de fichier. Le fichier est vérifié contre la signature Tweakable avant toute installation. L'application importée apparaît ensuite dans la liste ci-dessus, d'où vous pouvez l'ouvrir ; cette application continue de fonctionner.`,
    )}</span>
</div>

<style>
  /*
   * Global > Apps: the inline "include my data" checkbox shown when exporting
   * an app.
   */
  .a-export-opt {
    display: inline-flex;
    gap: 6px;
    align-items: center;
    font-size: 0.85em;
  }
  /*
   * The Export form's choices, one under the other on a line of their own
   * (the Export / Cancel buttons follow, at the right), then where a running
   * export "with the Kit" is ("Downloading ... 40%").
   */
  .a-app-acts.is-exporting {
    flex-basis: 100%;
  }
  .a-export-opts {
    flex-basis: 100%;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
  }
  /* The systems of an export "with the Kit", under its checkbox. */
  .a-export-systems {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 14px;
    padding-left: 22px;
  }
  /* Global > Apps: the import button row. */
  .a-import-app {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  /*
   * The Global > Apps list: one row per installed app with its name, version
   * and per-row actions; the running app is marked and cannot be removed.
   */
  .a-apps-list {
    list-style: none;
    margin: 12px 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .a-app-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border: 1px solid var(--border-pale);
    border-radius: 8px;
  }
  .a-app-row.is-current {
    border-color: light-dark(#cfe0cf, #34433a);
    background: light-dark(rgba(39, 122, 51, 0.05), rgba(39, 122, 51, 0.1));
  }
  .a-app-main {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    margin-right: auto;
  }
  .a-app-name {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .a-app-badge {
    flex: none;
    font-size: 11px;
    font-weight: 600;
    color: #277a33;
    background: rgba(39, 122, 51, 0.12);
    border-radius: 999px;
    padding: 1px 8px;
  }
  .a-app-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 10px;
    font-size: 12px;
    color: light-dark(#888, #9a9aa2);
  }
  .a-app-acts {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-items: center;
    gap: 6px;
    margin-left: auto;
  }
  .a-app-dup {
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex: 1 1 auto;
    min-width: 0;
  }
  .a-app-dup-title {
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
