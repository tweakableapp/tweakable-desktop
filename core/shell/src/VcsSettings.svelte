<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Settings > Version control: this app's LINKED FOLDER. The Core exports the
  applied code into a folder the user owns after every Apply, so they version it
  with any tool (Git, SVN, ...); Import brings the folder back as an ordinary
  change to review. Everything here saves immediately, except the terminal
  command (its Save button; the leave guard asks about an unsaved one -
  guardSection).
-->
<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { LinkedFolderImportResult, LinkedFolderIncoming } from '../../src/shell-bridge';
  import { getAssistantContext } from './context.svelte';
  import { closeToast, flashSaved, guardSection, panel, toastError, toastOk } from './panel.svelte';
  import { timeAgo } from './format';
  import {
    dataSizeText,
    dataSizeWarning,
    dataSkippedText,
    dataUsable,
    importFailText,
    importResultText,
    linkProblemText,
  } from './linked-folder-text';
  import { loadLinkedFolder, openTerminalHere, vcs } from './linked-folder.svelte';
  import { folderIcon, gitLogo, terminalIcon } from './icons.svelte';
  import ToggleRow from './ToggleRow.svelte';
  import FolderFiles from './FolderFiles.svelte';
  import BothChangedNote from './BothChangedNote.svelte';
  import IncomingDataChoice from './IncomingDataChoice.svelte';

  let {
    hot,
    pending,
    onlicense,
    ongit,
    onreview,
    onoffergit,
  }: {
    /**
     * automatic apply: an import's result says it is live already
     */
    hot: boolean;
    /**
     * changes wait for review: offer "Review changes"
     */
    pending: boolean;
    /**
     * "Enter a Pro serial…": Settings > License
     */
    onlicense: () => void;
    /**
     * open the Git dialog
     */
    ongit: () => void;
    /**
     * open the change review (through the leave guard)
     */
    onreview: () => void;
    /**
     * "Offer Git after each approved change" changed
     */
    onoffergit: (on: boolean) => void;
  } = $props();

  const context = getAssistantContext();

  let linkBusy = $state(false);
  /**
   * A picked folder that is NOT empty: ask whether to import what it holds or
   * update it from this app.
   */
  let linkChoice = $state<{
    path: string;
    holdsApp: boolean;
    otherApp: { slug: string; name: string | null } | null;
  } | null>(null);
  /**
   * Settings > Version control > Import…: what the import would bring in, read
   * when it is clicked (the files changed on both sides are listed before the
   * user confirms). null = not read yet / couldn't tell.
   */
  let importPreview = $state<LinkedFolderIncoming | null>(null);
  /**
   * its file list unfolded ("Show all N")
   */
  let importShowAll = $state(false);
  /**
   * The answer about the folder's data, preselected from the core's plan.
   */
  let importDataChoice = $state<'replace' | 'keep'>('keep');
  /**
   * a refused link-import: shown inside the choice it answers
   */
  let linkChoiceError = $state('');
  /**
   * the conflict pane's "Overwrite the folder" asks first
   */
  let overwriteConfirm = $state(false);
  let confirmUnlink = $state(false);
  let confirmImport = $state(false);

  function clearLinkMessages() {
    closeToast();
    linkChoiceError = '';
  }

  function reportImport(r: LinkedFolderImportResult) {
    if (!r.ok) {
      toastError(importFailText(context, r));
      return;
    }
    toastOk(importResultText(context, r, hot));
  }

  /**
   * "Link a folder...": an empty folder is linked and filled at once; a
   * non-empty one asks first.
   */
  async function pickLinkFolder() {
    clearLinkMessages();
    linkChoice = null;
    linkBusy = true;
    try {
      const res = await window.shell.pickLinkedFolder();
      if (res.cancelled) return;
      if (!res.check.ok) {
        toastError(linkProblemText(context, res.check.problem));
        return;
      }
      if (res.summary?.empty) {
        linkBusy = false; // doLink raises it again
        await doLink(res.check.path, 'export');
        return;
      }
      linkChoice = {
        path: res.check.path,
        holdsApp: !!res.summary?.holdsApp,
        otherApp: res.summary?.otherApp ?? null,
      };
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      linkBusy = false;
    }
  }

  async function doLink(folder: string, then: 'export' | 'import') {
    clearLinkMessages();
    linkBusy = true;
    try {
      const r = await window.shell.linkFolder(folder, then);
      if (!r.ok) {
        // A refused import linked nothing: the choice stays (with why), to try
        // again once its cause is fixed.
        if (r.imported && !r.imported.ok) linkChoiceError = importFailText(context, r.imported);
        else if (r.imported) reportImport(r.imported);
        else {
          linkChoice = null;
          if (r.problem) toastError(linkProblemText(context, r.problem));
        }
        return;
      }
      linkChoice = null;
      vcs.linked = r.state;
      if (r.imported) reportImport(r.imported);
      else if (r.state.status === 'ok') {
        toastOk(context.t(
          'Linked. The folder now holds this app’s current version - commit it with your version control tool.',
          'Lié. Le dossier contient maintenant la version actuelle de cette application - validez-la avec votre outil de gestion de versions.',
        ));
      }
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      linkBusy = false;
    }
  }

  async function unlinkFolderUi() {
    clearLinkMessages();
    linkBusy = true;
    try {
      vcs.linked = await window.shell.unlinkFolder();
      confirmUnlink = false;
      toastOk(context.t(
        'Unlinked. The folder and its files were left as they are.',
        'Délié. Le dossier et ses fichiers sont restés tels quels.',
      ));
    } finally {
      linkBusy = false;
    }
  }

  async function setLinkOfferCommit(on: boolean) {
    clearLinkMessages();
    vcs.linked = await window.shell.setLinkedFolderOfferCommit(on);
    onoffergit(on);
    flashSaved(context);
  }

  /**
   * Pro "Commit the data too": saved at once; the folder's data follows it when
   * the Git dialog opens or commits, or on "Write data now".
   */
  async function setLinkCommitData(on: boolean) {
    clearLinkMessages();
    try {
      vcs.linked = await window.shell.setLinkedFolderCommitData(on);
      flashSaved(context);
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * "Write data now": the data into the folder's tweakable-data/, no commit
   * (for the user's own tool).
   */
  async function writeLinkedDataNow() {
    clearLinkMessages();
    linkBusy = true;
    try {
      const r = await window.shell.writeLinkedFolderData();
      if ('refused' in r) {
        toastError(
          r.refused === 'missing'
            ? context.t('The folder can’t be found.', 'Le dossier est introuvable.')
            : context.t(
                'Turn on “Commit the data too” first.',
                'Activez d’abord « Valider aussi les données ».',
              ));
      } else if (r.action === 'error') {
        toastError(context.t(
          `The data could not be written: ${r.error}`,
          `Les données n'ont pas pu être écrites : ${r.error}`,
        ));
      } else if (r.action === 'no-db') {
        toastError(context.t(
          'This app has no data.db to save.',
          'Cette application n’a pas de data.db à enregistrer.',
        ));
      } else {
        const sizeWarn = dataSizeWarning(context, r);
        // A dump file the repository's ignore rules hide: the user's own tool
        // would commit the data without it.
        const hidden = (r.ignored ?? []).map((f) => `${f.path} (${f.rule})`).join(', ');
        const ignoreWarn = hidden
          ? context.t(
              `Careful: an ignore rule hides ${hidden}, so your tool will leave it out and the committed data could not be restored. Anchor the rule to the top (e.g. /app-prefs.json) or add the file with git add -f.`,
              `Attention : une règle d’exclusion masque ${hidden}, votre outil le laissera donc de côté et les données validées ne pourraient pas être restaurées. Ancrez la règle à la racine (par ex. /app-prefs.json) ou ajoutez le fichier avec git add -f.`,
            )
          : '';
        const warn = [dataSkippedText(context, r.skipped), sizeWarn, ignoreWarn].filter(Boolean).join(' ');
        toastOk(
          context.t(
            `Data written to tweakable-data/ in the folder${r.total ? ` (${dataSizeText(context, r.total)})` : ''}. Commit it with your version control tool.`,
            `Données écrites dans tweakable-data/, dans le dossier${r.total ? ` (${dataSizeText(context, r.total)})` : ''}. Validez-les avec votre outil de gestion de versions.`,
          ) + (warn ? ` ${warn}` : ''));
      }
      vcs.linked = await window.shell.getLinkedFolder();
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      linkBusy = false;
    }
  }

  async function setLinkExportOnApply(on: boolean) {
    clearLinkMessages();
    vcs.linked = await window.shell.setLinkedFolderExportOnApply(on);
    flashSaved(context);
  }

  /**
   * "Export now" (force = false) and "Overwrite the folder" (force = true,
   * after a conflict).
   */
  async function exportLinkedNow(force: boolean) {
    clearLinkMessages();
    overwriteConfirm = false;
    linkBusy = true;
    try {
      vcs.linked = await window.shell.exportLinkedFolder(force);
      if (vcs.linked.status === 'ok') {
        const n = vcs.linked.written + vcs.linked.deleted;
        toastOk(
          n === 0
            ? context.t(
                'The folder already holds the current version.',
                'Le dossier contient déjà la version actuelle.',
              )
            : context.t(
                `Folder updated: ${n} file change(s). Commit them with your version control tool.`,
                `Dossier mis à jour : ${n} changement(s) de fichier. Validez-les avec votre outil de gestion de versions.`,
              ));
      }
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      linkBusy = false;
    }
  }

  /**
   * "Import…": read what would come in first, so the confirmation can name the
   * files the app changed too.
   */
  async function askImportLinked() {
    clearLinkMessages();
    importPreview = null;
    importShowAll = false;
    linkBusy = true;
    try {
      importPreview = await window.shell.getLinkedFolderIncoming();
      importDataChoice = importPreview?.data?.suggested ?? 'keep';
      confirmImport = true;
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      linkBusy = false;
    }
  }

  async function importLinkedNow() {
    clearLinkMessages();
    linkBusy = true;
    try {
      const r = await window.shell.importLinkedFolder(
        dataUsable(importPreview?.data) ? importDataChoice : null,
      );
      confirmImport = false;
      importPreview = null;
      reportImport(r);
      await loadLinkedFolder();
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      linkBusy = false;
    }
  }

  async function copyLinkedMessage() {
    clearLinkMessages();
    const r = await window.shell.copyLinkedFolderMessage();
    toastOk(
      r.count === 0
        ? context.t(
            'No new version since the last copied message.',
            'Aucune nouvelle version depuis le dernier message copié.',
          )
        : context.t(
            `Commit message copied (${r.count} version(s)) - paste it in your version control tool.`,
            `Message de validation copié (${r.count} version(s)) - collez-le dans votre outil de gestion de versions.`,
          ));
  }

  /**
   * "Open in terminal" (src/open-terminal.ts): the user's own terminal, opened
   * in the linked folder. Its command (Settings > Version control, `{folder}` =
   * the folder; empty = the terminal detected on this computer) waits for its
   * Save button, so leaving the section with a change asks first
   * (guardSection).
   */
  let terminalSaved = $state('');
  let terminalDraft = $state('');
  let terminalDetected = $state<string | null>(null);
  const terminalExample =
    typeof window === 'undefined' || window.shell?.platform === 'linux'
      ? 'alacritty --working-directory {folder}'
      : window.shell?.platform === 'darwin'
        ? 'open -a Ghostty {folder}'
        : 'wt.exe -p "PowerShell" -d {folder}';

  async function loadTerminalCommand() {
    const r = await window.shell.getTerminalCommand();
    terminalSaved = terminalDraft = r.command;
    terminalDetected = r.detected;
  }

  async function saveTerminalCommand() {
    const r = await window.shell.setTerminalCommand(terminalDraft);
    terminalSaved = terminalDraft = r.command;
    flashSaved(context);
  }

  async function openTerminalFromSettings() {
    clearLinkMessages();
    toastError(await openTerminalHere(context));
  }

  function openGit() {
    clearLinkMessages();
    ongit();
  }

  // (Re)load on open and whenever App.svelte asks the open section to read its
  // data again.
  $effect(() => {
    void panel.reload;
    untrack(() => {
      void loadLinkedFolder();
      void loadTerminalCommand();
    });
  });

  onMount(() => {
    const offGuard = guardSection('vcs', {
      pending: () =>
        terminalDraft.trim() !== terminalSaved
          ? [context.t('The terminal command', 'La commande du terminal')]
          : [],
      discard: () => (terminalDraft = terminalSaved),
      save: async () => {
        if (terminalDraft.trim() !== terminalSaved) await saveTerminalCommand();
      },
    });
    // Back into view (or focused again, e.g. alt-tab back from the user's
    // editor): re-read the folder state (a folder that is back stops showing
    // "can't be found"). Only the folder state - never loadTerminalCommand,
    // which would overwrite an unsaved terminal command.
    const offVisible = window.shell.onAssistantVisible((visible) => {
      if (visible) void loadLinkedFolder();
    });
    return () => {
      offGuard();
      offVisible();
    };
  });
</script>

<p class="a-help">
  {context.t(
    'Keep this app in your own version control - Git, SVN, Mercurial or any other, hosted on GitHub, GitLab, Bitbucket or anywhere - with the tool you like. Link a folder you own, used only for this app: it is a second copy of the app. After every Apply, Tweakable writes the approved code into it, and you commit and push from there. Changes made in that folder (a pull, an edit in your editor, a file you add) come back with Import, as changes to review.',
    "Gardez cette application dans votre propre gestion de versions - Git, SVN, Mercurial ou autre, hébergée sur GitHub, GitLab, Bitbucket ou ailleurs - avec l'outil de votre choix. Liez un dossier à vous, réservé à cette application : c'en est une deuxième copie. Après chaque application de changements, Tweakable y écrit le code approuvé, et vous validez et poussez depuis ce dossier. Les changements faits dans ce dossier (une récupération, une modification dans votre éditeur, un fichier que vous ajoutez) reviennent avec Importer, comme des changements à examiner.",
  )}
</p>
<!-- What goes into the folder: the data only with "Commit the data too" on. -->
<div class="a-status" data-kind="info">
  {vcs.linked?.commitData
    ? context.t(
        'Approved code is written there, and your data as readable text in tweakable-data/ (“Commit the data too” is on) - never changes waiting for review, never secrets (.env files).',
        'Le code approuvé y est écrit, et vos données en texte lisible dans tweakable-data/ (« Valider aussi les données » est activé) - jamais des changements en attente de revue, jamais de secrets (fichiers .env).',
      )
    : context.t(
        'Only approved code is written there - never changes waiting for review, never your data (data.db) unless you turn on “Commit the data too”, never secrets (.env files).',
        'Seul le code approuvé y est écrit - jamais des changements en attente de revue, jamais vos données (data.db) sauf si vous activez « Valider aussi les données », jamais de secrets (fichiers .env).',
      )}
  {context.t(
    'Your version control files (.git, .svn, ...) are never touched, and the assistant can’t see the folder. Everything else in the folder is part of the app: a README, a LICENSE or a CI configuration you add there comes into the app with Import. Files your system or editor leave behind (.DS_Store, Thumbs.db, swap files) are ignored.',
    "Vos fichiers de gestion de versions (.git, .svn, ...) ne sont jamais touchés, et l'assistant ne voit pas le dossier. Tout le reste du dossier fait partie de l'application : un README, une LICENSE ou une configuration d'intégration continue que vous y ajoutez entre dans l'application avec Importer. Les fichiers laissés par votre système ou votre éditeur (.DS_Store, Thumbs.db, fichiers d'échange) sont ignorés.",
  )}
</div>

{#if vcs.linked && !vcs.linked.pro}
  <!-- A Tweakable Pro feature (src/pro-features.ts `git`). Never destructive: a
       linked folder stays linked and keeps its files, only exports / imports /
       commits wait for Pro. -->
  <div class="a-status" data-kind="info">
    {vcs.linked.linked
      ? context.t(
          'The linked folder and the Git dialog are Tweakable Pro features. Your folder stays linked and keeps its files; Tweakable just stops writing to it until Pro is registered.',
          "Le dossier lié et le dialogue Git sont des fonctionnalités de Tweakable Pro. Votre dossier reste lié et garde ses fichiers ; Tweakable cesse simplement d'y écrire jusqu'à l'enregistrement de Pro.",
        )
      : context.t(
          'The linked folder and the Git dialog are Tweakable Pro features.',
          "Le dossier lié et le dialogue Git sont des fonctionnalités de Tweakable Pro.",
        )}
    <div class="a-row">
      <button class="a-btn" type="button" onclick={onlicense}
        >{context.t('Enter a Pro serial…', 'Saisir un numéro de série Pro…')}</button>
    </div>
  </div>
{/if}

<h2>{context.t('Linked folder', 'Dossier lié')}</h2>
{#if !vcs.linked}
  <span class="a-help">{context.t('Loading…', 'Chargement…')}</span>
{:else if !vcs.linked.linked}
  <div class="a-field">
    <span class="a-label">{context.t('Folder', 'Dossier')}</span>
    <span class="a-help"
      >{context.t(
        'No folder linked yet. Pick an empty folder, or the folder of this app’s repository you cloned (for example on another computer). A new repository on GitHub: create it empty (no README, license or .gitignore), then clone it.',
        "Aucun dossier lié pour l'instant. Choisissez un dossier vide, ou le dossier du dépôt de cette application que vous avez cloné (par exemple sur un autre ordinateur). Un nouveau dépôt sur GitHub : créez-le vide (sans README, licence ni .gitignore), puis clonez-le.",
      )}</span>
    <div class="a-row">
      <button
        class="a-btn"
        type="button"
        disabled={linkBusy || !vcs.linked.pro}
        onclick={pickLinkFolder}>{context.t('Link a folder…', 'Lier un dossier…')}</button>
    </div>
  </div>
  {#if linkChoice}
    {@const choice = linkChoice}
    <div class="a-status" data-kind="info">
      <ul class="a-hostlist">
        <li class="a-host"><span class="a-host-name">{choice.path}</span></li>
      </ul>
      {#if choice.otherApp}
        {context.t(
          `This folder holds another app (${choice.otherApp.name ?? choice.otherApp.slug}), not this one. Pick a folder of this app, or an empty folder.`,
          `Ce dossier contient une autre application (${choice.otherApp.name ?? choice.otherApp.slug}), pas celle-ci. Choisissez un dossier de cette application, ou un dossier vide.`,
        )}
      {:else if choice.holdsApp}
        {context.t(
          'This folder already holds this app. Which version do you keep?',
          'Ce dossier contient déjà cette application. Quelle version gardez-vous ?',
        )}
        <ul class="a-help">
          <li>
            {context.t(
              'Import into this app: the folder’s version wins - this app becomes what the folder holds (you review the changes before they apply). For a repository cloned on another computer.',
              "Importer dans cette application : la version du dossier l'emporte - cette application devient ce que contient le dossier (vous examinez les changements avant qu'ils s'appliquent). Pour un dépôt cloné sur un autre ordinateur.",
            )}
          </li>
          <li>
            {context.t(
              'Replace with this app: this app’s version wins - its files are written over the folder’s (you are asked before files with a different content are overwritten).',
              "Remplacer par cette application : la version de cette application l'emporte - ses fichiers sont écrits par-dessus ceux du dossier (on vous demande avant de remplacer des fichiers au contenu différent).",
            )}
          </li>
        </ul>
        {context.t(
          'Changed on both sides? Pick Replace, then merge the two versions with your Git tool (the folder’s committed version is still in its history), and Import the result.',
          'Changée des deux côtés ? Choisissez Remplacer, puis fusionnez les deux versions avec votre outil Git (la version validée du dossier reste dans son historique), et importez le résultat.',
        )}
      {:else}
        {context.t(
          'This folder is not empty. Tweakable will write this app’s files into it; if a file there has the same name as an app file but a different content, you are asked before anything is overwritten. Its other files become part of this app the next time you import - so use a folder that is only for this app.',
          "Ce dossier n'est pas vide. Tweakable y écrira les fichiers de cette application ; si un fichier y porte le même nom qu'un fichier de l'application avec un contenu différent, on vous demande avant de remplacer quoi que ce soit. Ses autres fichiers feront partie de cette application à la prochaine importation - utilisez donc un dossier réservé à cette application.",
        )}
      {/if}
      {#if linkChoiceError}<p class="a-help a-error-line" role="alert">{linkChoiceError}</p>{/if}
      <div class="a-row">
        {#if choice.otherApp}
          <!-- Only Cancel: another app's folder is never imported nor written
               over. -->
        {:else if choice.holdsApp}
          <button
            class="a-btn"
            type="button"
            disabled={linkBusy}
            onclick={() => doLink(choice.path, 'import')}
            >{context.t('Import into this app', 'Importer dans cette application')}</button>
          <button
            class="a-btn a-btn-ghost"
            type="button"
            disabled={linkBusy}
            onclick={() => doLink(choice.path, 'export')}
            >{context.t('Replace with this app', 'Remplacer par cette application')}</button>
        {:else}
          <button
            class="a-btn"
            type="button"
            disabled={linkBusy}
            onclick={() => doLink(choice.path, 'export')}
            >{context.t('Link and write this app', 'Lier et écrire cette application')}</button>
        {/if}
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={linkBusy}
          onclick={() => {
            linkChoice = null;
            linkChoiceError = '';
          }}>{context.t('Cancel', 'Annuler')}</button>
      </div>
    </div>
  {/if}
{:else}
  <div class="a-field">
    <span class="a-label">{context.t('Folder', 'Dossier')}</span>
    <ul class="a-hostlist">
      <li class="a-host">
        <span>
          <span class="a-host-name">{vcs.linked.folder}</span>
          {#if vcs.linked.folderMissing}<br /><span class="a-host-err"
              >{context.t(
                'This folder can’t be found right now (moved, deleted, or on a drive that isn’t connected). Exports wait until it is back.',
                "Ce dossier est introuvable pour le moment (déplacé, supprimé, ou sur un disque non connecté). Les exportations attendent son retour.",
              )}</span>{/if}
        </span>
      </li>
    </ul>
    <div class="a-row">
      <button
        class="a-btn a-btn-ghost a-icon-btn"
        type="button"
        disabled={vcs.linked.folderMissing}
        onclick={() => window.shell.openLinkedFolder()}
        >{@render folderIcon()}{context.t('Open folder', 'Ouvrir le dossier')}</button>
      <button
        class="a-btn a-btn-ghost a-icon-btn"
        type="button"
        disabled={vcs.linked.folderMissing}
        onclick={openTerminalFromSettings}
        >{@render terminalIcon()}{context.t('Open in terminal', 'Ouvrir dans le terminal')}</button>
      {#if confirmUnlink}
        <span class="a-hist-confirm"
          >{context.t(
            'Unlink? The folder and its files are kept.',
            'Délier ? Le dossier et ses fichiers sont conservés.',
          )}</span>
        <button
          class="a-btn a-btn-danger"
          type="button"
          disabled={linkBusy}
          onclick={unlinkFolderUi}>{context.t('Unlink', 'Délier')}</button>
        <button
          class="a-btn a-btn-ghost"
          type="button"
          onclick={() => (confirmUnlink = false)}>{context.t('Cancel', 'Annuler')}</button>
      {:else}
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={linkBusy}
          onclick={() => (confirmUnlink = true)}>{context.t('Unlink', 'Délier')}</button>
      {/if}
    </div>
  </div>

  <div class="a-field">
    <span class="a-label">{context.t('Status', 'État')}</span>
    {#if vcs.linked.status === 'exporting'}
      <span class="a-help">{context.t('Updating the folder…', 'Mise à jour du dossier…')}</span>
    {:else if vcs.linked.status === 'conflict'}
      <div class="a-status" data-kind="danger">
        <strong>{context.t('The folder was not updated.', "Le dossier n'a pas été mis à jour.")}</strong>
        {vcs.linked.firstExport
          ? context.t(
              `${vcs.linked.conflictCount} file(s) already in it have the same name as files of this app but a different content:`,
              `${vcs.linked.conflictCount} fichier(s) qui s'y trouvent déjà portent le même nom que des fichiers de cette application mais avec un contenu différent :`,
            )
          : context.t(
              `${vcs.linked.conflictCount} file(s) were changed in the folder and in this app:`,
              `${vcs.linked.conflictCount} fichier(s) ont été modifiés dans le dossier et dans cette application :`,
            )}
        <ul class="a-hostlist">
          {#each vcs.linked.conflicts as f (f)}
            <li class="a-host"><span class="a-host-name">{f}</span></li>
          {/each}
        </ul>
        {#if vcs.linked.conflictCount > vcs.linked.conflicts.length}
          <span class="a-help"
            >{context.t(
              `... and ${vcs.linked.conflictCount - vcs.linked.conflicts.length} more.`,
              `... et ${vcs.linked.conflictCount - vcs.linked.conflicts.length} de plus.`,
            )}</span>
        {/if}
        {#if vcs.linked.firstExport}
          {context.t(
            'Overwrite them with this app’s version, or unlink and choose another folder.',
            'Remplacez-les par la version de cette application, ou déliez et choisissez un autre dossier.',
          )}
        {:else}
          {context.t(
            'Tweakable never mixes two versions of a file. Keep one side:',
            'Tweakable ne mélange jamais deux versions d’un fichier. Gardez un côté :',
          )}
          <ul class="a-help">
            <li>
              {context.t(
                'Import first: the folder’s version of these files replaces this app’s newer changes to them (you review it before it applies).',
                'Importer d’abord : la version du dossier de ces fichiers remplace les changements plus récents de cette application (vous l’examinez avant qu’elle s’applique).',
              )}
            </li>
            <li>
              {context.t(
                'Overwrite the folder: this app’s version replaces the folder’s.',
                'Remplacer le contenu du dossier : la version de cette application remplace celle du dossier.',
              )}
            </li>
          </ul>
          {context.t(
            'To keep both, commit the folder’s edits with your version control tool, overwrite, then merge the two versions there and import the result.',
            'Pour garder les deux, validez les modifications du dossier avec votre outil de gestion de versions, remplacez, puis fusionnez-y les deux versions et importez le résultat.',
          )}
        {/if}
        <div class="a-row">
          {#if overwriteConfirm}
            <span class="a-hist-confirm"
              >{context.t(
                'Edits in these files you haven’t committed are lost. Overwrite?',
                'Les modifications de ces fichiers que vous n’avez pas validées sont perdues. Remplacer ?',
              )}</span>
            <button
              class="a-btn a-btn-danger"
              type="button"
              disabled={linkBusy || !vcs.linked.pro}
              onclick={() => exportLinkedNow(true)}
              >{context.t('Overwrite', 'Remplacer')}</button>
            <button class="a-btn a-btn-ghost" type="button" onclick={() => (overwriteConfirm = false)}
              >{context.t('Cancel', 'Annuler')}</button>
          {:else}
            {#if !vcs.linked.firstExport}
              <button
                class="a-btn"
                type="button"
                disabled={linkBusy || vcs.linked.pending}
                onclick={importLinkedNow}>{context.t('Import first', "Importer d'abord")}</button>
            {/if}
            <button
              class="a-btn a-btn-danger"
              type="button"
              disabled={linkBusy || !vcs.linked.pro}
              onclick={() => (overwriteConfirm = true)}
              >{context.t('Overwrite the folder…', 'Remplacer le contenu du dossier…')}</button>
          {/if}
        </div>
      </div>
    {:else if vcs.linked.status === 'error'}
      <span class="a-help a-host-err"
        >{vcs.linked.problem
          ? linkProblemText(context, vcs.linked.problem)
          : context.t(
              `The folder could not be updated: ${vcs.linked.error}`,
              `Le dossier n'a pas pu être mis à jour : ${vcs.linked.error}`,
            )}</span>
    {:else if vcs.linked.folderMissing}
      <!-- Gone (moved, deleted, a drive unplugged): its state is unknown, not
           "up to date". -->
      <span class="a-help"
        >{vcs.linked.exportOnApply
          ? context.t(
              'Waiting for the folder to come back - it is updated as soon as it is found again.',
              'En attente du retour du dossier - il est mis à jour dès qu’il est retrouvé.',
            )
          : context.t('Waiting for the folder to come back.', 'En attente du retour du dossier.')}</span>
    {:else if vcs.linked.upToDate}
      <span class="a-help"
        >{vcs.linked.lastExportAt
          ? context.t(
              `Up to date - the folder holds the current version (updated ${timeAgo(context, vcs.linked.lastExportAt)}).`,
              `À jour - le dossier contient la version actuelle (mis à jour ${timeAgo(context, vcs.linked.lastExportAt)}).`,
            )
          : context.t(
              'Up to date - the folder holds the current version.',
              'À jour - le dossier contient la version actuelle.',
            )}</span>
    {:else}
      <span class="a-help"
        >{vcs.linked.pending
          ? context.t(
              'Changes are waiting for your review - the folder is updated once you apply them.',
              'Des changements attendent votre examen - le dossier est mis à jour une fois que vous les appliquez.',
            )
          : context.t(
              'The folder does not hold the current version yet.',
              'Le dossier ne contient pas encore la version actuelle.',
            )}</span>
    {/if}
  </div>

  <h2>{context.t('Automation', 'Automatisation')}</h2>
  <div class="a-field">
    <ToggleRow
      label={context.t('Update the folder on every Apply', 'Mettre à jour le dossier à chaque application')}
      help={context.t(
          'Off = the folder changes only when you click Update the folder now.',
          'Désactivé = le dossier ne change que lorsque vous cliquez sur Mettre à jour le dossier maintenant.',
        )}
      checked={vcs.linked.exportOnApply}
      onchange={setLinkExportOnApply} />
  </div>

  <!-- Pro "Commit the data too": any linked folder (Write data now serves SVN /
       Mercurial / a plain folder); the Git dialog writes it by itself. Greyed
       for an app without a data.db - it keeps its data its own way (SQLite is
       never forced). -->
  <div class="a-field">
    <ToggleRow
      label={context.t('Commit the data too', 'Valider aussi les données')}
      help={vcs.linked.hasDataDb
        ? context.t(
            'Keeps this app’s data (its data.db and settings, as readable text) in the folder’s tweakable-data/, written when the Git dialog opens and just before its Commit - or with Write data now. Your data then lives in the repository’s history: removing it later needs a history rewrite, so use a private repository. Turning it off removes tweakable-data/ at your next commit; older snapshots stay in the history. Every other copy of the repository holds your data too: never share such a folder with the assistant (Tweakable refuses the ones it recognizes).',
            'Garde les données de cette application (son data.db et ses réglages, en texte lisible) dans le dossier tweakable-data/ du dossier lié, écrites à l’ouverture de la fenêtre Git et juste avant sa validation - ou avec Écrire les données maintenant. Vos données sont alors dans l’historique du dépôt : les en retirer plus tard demande de réécrire l’historique, utilisez donc un dépôt privé. La désactiver retire tweakable-data/ à votre prochaine validation ; les anciennes copies restent dans l’historique. Toute autre copie du dépôt contient aussi vos données : ne partagez jamais un tel dossier avec l’assistant (Tweakable refuse ceux qu’il reconnaît).',
          ) +
          (vcs.linked.dataSkipTables.length
            ? ' ' + dataSkippedText(context, vcs.linked.dataSkipTables)
            : '')
        : context.t(
            'This app keeps its data its own way (it has no data.db) - back it up with that store’s own tools.',
            'Cette application garde ses données à sa façon (elle n’a pas de data.db) - sauvegardez-les avec les outils de ce stockage.',
          )}
      checked={vcs.linked.commitData}
      disabled={!vcs.linked.pro || (!vcs.linked.hasDataDb && !vcs.linked.commitData)}
      onchange={setLinkCommitData} />
    {#if vcs.linked.commitData && vcs.linked.hasDataDb}
      <div class="a-row">
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={linkBusy || vcs.linked.folderMissing || !vcs.linked.pro}
          onclick={writeLinkedDataNow}
          >{context.t('Write data now', 'Écrire les données maintenant')}</button>
      </div>
      {#if vcs.linked.dataWrittenAt}
        <span class="a-help"
          >{context.t(
            `Last written ${timeAgo(context, vcs.linked.dataWrittenAt)}.`,
            `Écrites ${timeAgo(context, vcs.linked.dataWrittenAt)}.`,
          )}</span>
      {/if}
    {/if}
  </div>

  <!-- The Commit and push extras only for a Git folder: SVN, Mercurial or a
       plain folder never see them. -->
  {#if vcs.linked.isGit}
  <div class="a-field">
    <ToggleRow
      label={context.t( 'Offer Git after each approved change', 'Proposer Git après chaque changement approuvé', )}
      help={context.t(
          'For a Git folder: when it has something to commit or to import, a “Git: …” link appears in the chat (a Git button in the terminal mode’s toolbar). Off = only from the Actions below.',
          'Pour un dossier Git : quand il a quelque chose à valider ou à importer, un lien « Git : … » apparaît dans la conversation (un bouton Git dans la barre d’outils du mode terminal). Désactivé = seulement depuis les Actions ci-dessous.',
        )}
      checked={vcs.linked.offerCommit}
      onchange={setLinkOfferCommit} />
  </div>
  {/if}

  <h2>{context.t('Actions', 'Actions')}</h2>
  <div class="a-field">
    <span class="a-label">{context.t('Update and commit', 'Mettre à jour et valider')}</span>
    <div class="a-row">
      <button
        class="a-btn a-btn-ghost"
        type="button"
        disabled={linkBusy || vcs.linked.folderMissing || !vcs.linked.pro}
        onclick={() => exportLinkedNow(false)}
        >{context.t('Update the folder now', 'Mettre à jour le dossier maintenant')}</button>
      <button
        class="a-btn a-btn-ghost"
        type="button"
        disabled={linkBusy || !vcs.linked.lastExportAt}
        onclick={copyLinkedMessage}
        >{context.t(
          'Copy the assistant’s latest commit message',
          'Copier le dernier message de validation de l’assistant',
        )}</button>
      {#if vcs.linked.isGit}
        <button
          class="a-btn a-btn-ghost a-icon-btn"
          type="button"
          disabled={linkBusy || vcs.linked.folderMissing || !vcs.linked.pro}
          onclick={openGit}>{@render gitLogo()}Git</button>
      {/if}
    </div>
    <span class="a-help"
      >{context.t(
        'The message lists the assistant’s titles of the versions applied since the last time you copied one, ready to paste into your version control tool.',
        "Le message liste les titres, donnés par l’assistant, des versions appliquées depuis la dernière fois que vous en avez copié un, prêt à coller dans votre outil de gestion de versions.",
      )}</span>
    {#if vcs.linked.isGit}
      <span class="a-help"
        >{context.t(
          'Git: shows where this app, the folder and its remote stand, and does the next step - pull, import, commit with that message, push - using the Git installed on this computer and your usual Git sign-in. No other tool to open.',
          'Git : montre où en sont cette application, le dossier et son dépôt distant, et fait l’étape suivante - récupérer, importer, valider avec ce message, pousser - avec le Git installé sur cet ordinateur et votre connexion Git habituelle. Sans ouvrir d’autre outil.',
        )}</span>
    {/if}
  </div>

  <div class="a-field">
    <span class="a-label">{context.t('Import from the folder', 'Importer depuis le dossier')}</span>
    <span class="a-help"
      >{context.t(
        'After a pull, a branch switch or an edit in your own editor: Import brings the changes made in the folder into this app. They show up as changes to review - nothing from the folder runs before you apply it.',
        "Après une récupération, un changement de branche ou une modification dans votre éditeur : Importer apporte dans cette application les changements faits dans le dossier. Ils apparaissent comme des changements à examiner - rien ne s'exécute avant que vous les appliquiez.",
      )}</span>
    {#if vcs.linked.pending}
      <span class="a-help"
        >{context.t(
          'This app has changes waiting for review - apply or discard them before importing.',
          "Cette application a des changements en attente de revue - appliquez-les ou abandonnez-les avant d'importer.",
        )}</span>
    {/if}
    <!-- Import… asks first, naming the files it would bring in (a plain
         question, not a warning). -->
    {#if confirmImport}
      {@const prev = importPreview}
      <span class="a-label a-import-q"
        >{prev?.refused
          ? importFailText(context, prev.refused)
          : prev && prev.files.length === 0 && prev.data
            ? context.t(
                'Bring the folder’s data into this app?',
                'Apporter les données du dossier dans cette application ?',
              )
          : prev && prev.files.length === 0
            ? context.t(
                'Nothing to import - the folder matches this app.',
                'Rien à importer - le dossier correspond à cette application.',
              )
            : prev
              ? context.t(
                  `Bring ${prev.files.length} file change(s) from the folder into this app?`,
                  `Apporter ${prev.files.length} changement(s) de fichier du dossier dans cette application ?`,
                )
              : context.t(
                  'Bring the folder’s changes into this app?',
                  'Apporter les changements du dossier dans cette application ?',
                )}</span>
      {#if prev && !prev.refused && prev.files.length > 0}
        <FolderFiles
          files={prev.files}
          all={importShowAll}
          onshowall={() => (importShowAll = true)}
          bothLabel={false} />
        <BothChangedNote files={prev.files} />
      {/if}
      {#if prev && !prev.refused && prev.data}
        <IncomingDataChoice
          data={prev.data}
          choice={importDataChoice}
          onchoice={(c) => (importDataChoice = c)}
          where="settings"
          alone={prev.files.length === 0} />
      {/if}
    {/if}
    <div class="a-row">
      {#if confirmImport}
        {@const prev = importPreview}
        <button
          class="a-btn"
          type="button"
          disabled={linkBusy ||
            !!prev?.refused ||
            (prev?.files.length === 0 && !dataUsable(prev?.data))}
          onclick={importLinkedNow}>{context.t('Import', 'Importer')}</button>
        <button
          class="a-btn a-btn-ghost"
          type="button"
          onclick={() => (confirmImport = false)}>{context.t('Cancel', 'Annuler')}</button>
      {:else}
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={linkBusy || vcs.linked.pending || vcs.linked.folderMissing || !vcs.linked.pro}
          onclick={askImportLinked}
          >{context.t('Import…', 'Importer…')}</button>
      {/if}
      {#if pending}
        <button
          class="a-btn"
          type="button"
          onclick={onreview}>{context.t('Review changes', 'Examiner les changements')}</button>
      {/if}
    </div>
  </div>

  <!-- "Open in terminal": the command that opens it, per computer
       (src/open-terminal.ts). -->
  <h2>{context.t('Terminal', 'Terminal')}</h2>
  <div class="a-field">
    <span class="a-label">{context.t('Command', 'Commande')}</span>
    <span class="a-help"
      >{terminalDetected
        ? context.t(
            `The command Open in terminal runs, for another terminal than the one found on this computer (${terminalDetected}). {folder} = the folder. Empty = ${terminalDetected}.`,
            `La commande lancée par Ouvrir dans le terminal, pour un autre terminal que celui trouvé sur cet ordinateur (${terminalDetected}). {folder} = le dossier. Vide = ${terminalDetected}.`,
          )
        : context.t(
            'No terminal was found on this computer: enter the command that opens yours, for Open in terminal. {folder} = the folder.',
            'Aucun terminal n’a été trouvé sur cet ordinateur : indiquez la commande qui ouvre le vôtre, pour Ouvrir dans le terminal. {folder} = le dossier.',
          )}</span>
    <div class="a-row">
      <input
        class="a-input a-grow"
        type="text"
        spellcheck="false"
        placeholder={terminalExample}
        aria-label={context.t('Terminal command', 'Commande du terminal')}
        bind:value={terminalDraft} />
      <button
        class="a-btn"
        type="button"
        disabled={terminalDraft.trim() === terminalSaved}
        onclick={saveTerminalCommand}>{context.t('Save', 'Enregistrer')}</button>
    </div>
  </div>
{/if}

<style>
  .a-import-q {
    font-weight: 600;
  }
</style>
