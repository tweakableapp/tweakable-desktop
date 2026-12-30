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
  import { sentenceGap } from '../../src/i18n';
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
  const gap = $derived(sentenceGap(context));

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
          'Verknüpft. Der Ordner enthält jetzt die aktuelle Version dieser App - committe sie mit deinem Versionsverwaltungsprogramm.',
          'Vinculada. La carpeta contiene ahora la versión actual de esta app: haz commit con tu herramienta de control de versiones.',
          'リンクしました。フォルダーにはこのアプリの現在のバージョンが入っています。バージョン管理ツールでコミットしてください。',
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
        'Getrennt. Der Ordner und seine Dateien bleiben unverändert.',
        'Desvinculada. La carpeta y sus archivos se dejaron como estaban.',
        'リンクを解除しました。フォルダーとそのファイルはそのまま残っています。',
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
            ? context.t('The folder can’t be found.', 'Le dossier est introuvable.', 'Der Ordner wurde nicht gefunden.', 'No se encuentra la carpeta.', 'フォルダーが見つかりません。')
            : context.t(
                'Turn on “Commit the data too” first.',
                'Activez d’abord « Valider aussi les données ».',
                'Schalte zuerst „Auch die Daten committen“ ein.',
                'Activa primero “Hacer commit también de los datos”.',
                '先に「データもコミット」をオンにしてください。',
              ));
      } else if (r.action === 'error') {
        toastError(context.t(
          `The data could not be written: ${r.error}`,
          `Les données n'ont pas pu être écrites : ${r.error}`,
          `Die Daten konnten nicht geschrieben werden: ${r.error}`,
          `No se pudieron escribir los datos: ${r.error}`,
          `データを書き込めませんでした：${r.error}`,
        ));
      } else if (r.action === 'no-db') {
        toastError(context.t(
          'This app has no data.db to save.',
          'Cette application n’a pas de data.db à enregistrer.',
          'Diese App hat keine data.db zum Speichern.',
          'Esta app no tiene ningún data.db que guardar.',
          'このアプリには保存するdata.dbがありません。',
        ));
      } else {
        const sizeWarn = dataSizeWarning(context, r);
        // A dump file the repository's ignore rules hide: the user's own tool
        // would commit the data without it.
        const ignored = r.ignored ?? [];
        // The hidden files as each language lists them (Japanese with 、 and
        // full-width parentheses).
        const hidden = {
          comma: ignored.map((f) => `${f.path} (${f.rule})`).join(', '),
          ja: ignored.map((f) => `${f.path}（${f.rule}）`).join('、'),
        };
        const ignoreWarn = ignored.length
          ? context.t(
              `Careful: an ignore rule hides ${hidden.comma}, so your tool will leave it out and the committed data could not be restored. Anchor the rule to the top (e.g. /app-prefs.json) or add the file with git add -f.`,
              `Attention : une règle d’exclusion masque ${hidden.comma}, votre outil le laissera donc de côté et les données validées ne pourraient pas être restaurées. Ancrez la règle à la racine (par ex. /app-prefs.json) ou ajoutez le fichier avec git add -f.`,
              `Vorsicht: Eine Ignorier-Regel verbirgt ${hidden.comma}, daher lässt dein Werkzeug es aus und die committeten Daten ließen sich nicht wiederherstellen. Verankere die Regel im Wurzelverzeichnis (z. B. /app-prefs.json) oder füge die Datei mit git add -f hinzu.`,
              `Cuidado: una regla de exclusión oculta ${hidden.comma}, así que tu herramienta lo dejará fuera y los datos del commit no se podrían restaurar. Ancla la regla a la raíz (p. ej. /app-prefs.json) o añade el archivo con git add -f.`,
              `注意：無視ルールによって${hidden.ja}が隠れているため、ツールはそれを除外し、コミットしたデータを復元できなくなります。ルールを最上位に固定する（例：/app-prefs.json）か、git add -fでファイルを追加してください。`,
            )
          : '';
        const warn = [dataSkippedText(context, r.skipped), sizeWarn, ignoreWarn]
          .filter(Boolean)
          .join(gap);
        const size = r.total ? dataSizeText(context, r.total) : '';
        toastOk(
          (size
            ? context.t(
                `Data written to tweakable-data/ in the folder (${size}). Commit it with your version control tool.`,
                `Données écrites dans tweakable-data/, dans le dossier (${size}). Validez-les avec votre outil de gestion de versions.`,
                `Daten in tweakable-data/ im Ordner geschrieben (${size}). Committe sie mit deinem Versionsverwaltungsprogramm.`,
                `Datos escritos en tweakable-data/ dentro de la carpeta (${size}). Haz commit con tu herramienta de control de versiones.`,
                `フォルダーのtweakable-data/にデータを書き込みました（${size}）。バージョン管理ツールでコミットしてください。`,
              )
            : context.t(
                'Data written to tweakable-data/ in the folder. Commit it with your version control tool.',
                'Données écrites dans tweakable-data/, dans le dossier. Validez-les avec votre outil de gestion de versions.',
                'Daten in tweakable-data/ im Ordner geschrieben. Committe sie mit deinem Versionsverwaltungsprogramm.',
                'Datos escritos en tweakable-data/ dentro de la carpeta. Haz commit con tu herramienta de control de versiones.',
                'フォルダーのtweakable-data/にデータを書き込みました。バージョン管理ツールでコミットしてください。',
              )) + (warn ? gap + warn : ''));
      }
      vcs.linked = await window.shell.getLinkedFolder();
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      linkBusy = false;
    }
  }

  /**
   * What leads the list of the files an export would have overwritten: the
   * same names with another content (a first export), or files changed on
   * both sides.
   */
  function conflictsLead(n: number, firstExport: boolean): string {
    if (firstExport)
      return n === 1
        ? context.t(
            'A file already in it has the same name as a file of this app but a different content:',
            "Un fichier qui s'y trouve déjà porte le même nom qu'un fichier de cette application mais avec un contenu différent :",
            'Eine Datei, die schon darin liegt, hat denselben Namen wie eine Datei dieser App, aber einen anderen Inhalt:',
            'Un archivo que ya está en ella tiene el mismo nombre que un archivo de esta app pero un contenido distinto:',
            'すでにある1件のファイルが、このアプリのファイルと同じ名前で内容が異なります：',
          )
        : context.t(
            `${n} files already in it have the same name as files of this app but a different content:`,
            `${n} fichiers qui s'y trouvent déjà portent le même nom que des fichiers de cette application mais avec un contenu différent :`,
            `${n} Dateien, die schon darin liegen, haben denselben Namen wie Dateien dieser App, aber einen anderen Inhalt:`,
            `${n} archivos que ya están en ella tienen el mismo nombre que archivos de esta app pero un contenido distinto:`,
            `すでにある${n}件のファイルが、このアプリのファイルと同じ名前で内容が異なります：`,
          );
    return n === 1
      ? context.t(
          'A file was changed in the folder and in this app:',
          'Un fichier a été modifié dans le dossier et dans cette application :',
          'Eine Datei wurde im Ordner und in dieser App geändert:',
          'Un archivo se cambió en la carpeta y en esta app:',
          '1件のファイルがフォルダーとこのアプリの両方で変更されました：',
        )
      : context.t(
          `${n} files were changed in the folder and in this app:`,
          `${n} fichiers ont été modifiés dans le dossier et dans cette application :`,
          `${n} Dateien wurden im Ordner und in dieser App geändert:`,
          `${n} archivos se cambiaron en la carpeta y en esta app:`,
          `${n}件のファイルがフォルダーとこのアプリの両方で変更されました：`,
        );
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
                'Der Ordner enthält bereits die aktuelle Version.',
                'La carpeta ya contiene la versión actual.',
                'フォルダーにはすでに現在のバージョンがあります。',
              )
            : n === 1
              ? context.t(
                  'Folder updated: 1 file change. Commit it with your version control tool.',
                  'Dossier mis à jour : 1 changement de fichier. Validez-le avec votre outil de gestion de versions.',
                  'Ordner aktualisiert: 1 Dateiänderung. Committe sie mit deinem Versionsverwaltungsprogramm.',
                  'Carpeta actualizada: 1 cambio de archivo. Haz commit con tu herramienta de control de versiones.',
                  'フォルダーを更新しました：1件のファイル変更。バージョン管理ツールでコミットしてください。',
                )
              : context.t(
                  `Folder updated: ${n} file changes. Commit them with your version control tool.`,
                  `Dossier mis à jour : ${n} changements de fichier. Validez-les avec votre outil de gestion de versions.`,
                  `Ordner aktualisiert: ${n} Dateiänderungen. Committe sie mit deinem Versionsverwaltungsprogramm.`,
                  `Carpeta actualizada: ${n} cambios de archivo. Haz commit con tu herramienta de control de versiones.`,
                  `フォルダーを更新しました：${n}件のファイル変更。バージョン管理ツールでコミットしてください。`,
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
            'Keine neue Version seit der zuletzt kopierten Nachricht.',
            'No hay ninguna versión nueva desde el último mensaje copiado.',
            '最後にコピーしたメッセージ以降、新しいバージョンはありません。',
          )
        : r.count === 1
          ? context.t(
              'Commit message copied (1 version) - paste it in your version control tool.',
              'Message de validation copié (1 version) - collez-le dans votre outil de gestion de versions.',
              'Commit-Nachricht kopiert (1 Version) - füge sie in dein Versionsverwaltungsprogramm ein.',
              'Mensaje de commit copiado (1 versión) - pégalo en tu herramienta de control de versiones.',
              'コミットメッセージをコピーしました（1件のバージョン）。バージョン管理ツールに貼り付けてください。',
            )
          : context.t(
              `Commit message copied (${r.count} versions) - paste it in your version control tool.`,
              `Message de validation copié (${r.count} versions) - collez-le dans votre outil de gestion de versions.`,
              `Commit-Nachricht kopiert (${r.count} Versionen) - füge sie in dein Versionsverwaltungsprogramm ein.`,
              `Mensaje de commit copiado (${r.count} versiones) - pégalo en tu herramienta de control de versiones.`,
              `コミットメッセージをコピーしました（${r.count}件のバージョン）。バージョン管理ツールに貼り付けてください。`,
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
          ? [context.t('The terminal command', 'La commande du terminal', 'Der Terminal-Befehl', 'El comando de la terminal', 'ターミナルコマンド')]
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
    'Verwalte diese App in deiner eigenen Versionsverwaltung - Git, SVN, Mercurial oder einer anderen, gehostet auf GitHub, GitLab, Bitbucket oder anderswo - mit dem Werkzeug deiner Wahl. Verknüpfe einen eigenen Ordner, der nur für diese App dient: Er ist eine zweite Kopie der App. Nach jedem Übernehmen schreibt Tweakable den genehmigten Code hinein, und du committest und pushst von dort. Änderungen in diesem Ordner (ein Pull, eine Bearbeitung in deinem Editor, eine hinzugefügte Datei) kommen mit „Importieren“ zurück, als Änderungen zum Prüfen.',
    'Guarda esta app en tu propio control de versiones (Git, SVN, Mercurial o cualquier otro, alojado en GitHub, GitLab, Bitbucket o donde sea) con la herramienta que prefieras. Vincula una carpeta tuya, usada solo para esta app: es una segunda copia de la app. Cada vez que aplicas cambios, Tweakable escribe en ella el código aprobado, y tú haces commit y push desde ahí. Los cambios hechos en esa carpeta (un pull, una edición en tu editor, un archivo que añadas) vuelven con Importar, como cambios para revisar.',
    'このアプリを、好きなツールで自分のバージョン管理（Git、SVN、Mercurialなど。ホストはGitHub、GitLab、Bitbucketなど、どこでもかまいません）で管理できます。このアプリ専用の自分のフォルダーをリンクしてください：それがアプリの2つ目のコピーになります。適用のたびに、Tweakableは承認されたコードをそこに書き込み、あなたはそこからコミットとプッシュを行います。そのフォルダーで行った変更（プル、エディターでの編集、追加したファイル）は、インポートで確認待ちの変更として戻ってきます。',
  )}
</p>
<!-- What goes into the folder: the data only with "Commit the data too" on. -->
<div class="a-status" data-kind="info">
  {vcs.linked?.commitData
    ? context.t(
        'Approved code is written there, and your data as readable text in tweakable-data/ (“Commit the data too” is on) - never changes waiting for review, never secrets (.env files).',
        'Le code approuvé y est écrit, et vos données en texte lisible dans tweakable-data/ (« Valider aussi les données » est activé) - jamais des changements en attente de revue, jamais de secrets (fichiers .env).',
        'Dort werden genehmigter Code und deine Daten als lesbarer Text in tweakable-data/ geschrieben („Auch die Daten committen“ ist an) - nie Änderungen, die auf Prüfung warten, nie Geheimnisse (.env-Dateien).',
        'Ahí se escribe el código aprobado, y tus datos como texto legible en tweakable-data/ (si “Hacer commit también de los datos” está activado) - nunca cambios que esperan revisión, nunca secretos (archivos .env).',
        '承認済みのコードがそこに書き込まれ、データは読める形式のテキストとしてtweakable-data/に書き込まれます（「データもコミット」がオンの場合）。確認待ちの変更やシークレット（.envファイル）が書き込まれることはありません。',
      )
    : context.t(
        'Only approved code is written there - never changes waiting for review, never your data (data.db) unless you turn on “Commit the data too”, never secrets (.env files).',
        'Seul le code approuvé y est écrit - jamais des changements en attente de revue, jamais vos données (data.db) sauf si vous activez « Valider aussi les données », jamais de secrets (fichiers .env).',
        'Dort wird nur genehmigter Code geschrieben - nie Änderungen, die auf Prüfung warten, nie deine Daten (data.db), außer du aktivierst „Auch die Daten committen“, nie Geheimnisse (.env-Dateien).',
        'Ahí solo se escribe código aprobado - nunca cambios pendientes de revisión, nunca tus datos (data.db) a menos que actives “Hacer commit también de los datos”, nunca secretos (archivos .env).',
        'そこに書き込まれるのは承認されたコードだけです：確認待ちの変更は書き込まれず、「データもコミット」をオンにしない限りデータ（data.db）も書き込まれず、シークレット（.envファイル）も書き込まれません。',
      )}{gap}{context.t(
    'Your version control files (.git, .svn, ...) are never touched, and the assistant can’t see the folder. Everything else in the folder is part of the app: a README, a LICENSE or a CI configuration you add there comes into the app with Import. Files your system or editor leave behind (.DS_Store, Thumbs.db, swap files) are ignored.',
    "Vos fichiers de gestion de versions (.git, .svn, ...) ne sont jamais touchés, et l'assistant ne voit pas le dossier. Tout le reste du dossier fait partie de l'application : un README, une LICENSE ou une configuration d'intégration continue que vous y ajoutez entre dans l'application avec Importer. Les fichiers laissés par votre système ou votre éditeur (.DS_Store, Thumbs.db, fichiers d'échange) sont ignorés.",
    'Deine Dateien der Versionsverwaltung (.git, .svn, ...) werden nie angetastet, und der Assistent kann den Ordner nicht sehen. Alles andere im Ordner gehört zur App: Eine README, eine LICENSE oder eine CI-Konfiguration, die du dort hinzufügst, kommt mit „Importieren“ in die App. Dateien, die dein System oder Editor hinterlässt (.DS_Store, Thumbs.db, Swap-Dateien), werden ignoriert.',
    'Tus archivos de control de versiones (.git, .svn, ...) nunca se tocan, y el asistente no puede ver la carpeta. Todo lo demás de la carpeta forma parte de la app: un README, un LICENSE o una configuración de CI que añadas ahí entra en la app con Importar. Los archivos que tu sistema o tu editor dejan atrás (.DS_Store, Thumbs.db, archivos de intercambio) se ignoran.',
    'バージョン管理ファイル（.git、.svn、...）には一切触れず、アシスタントからもそのフォルダーは見えません。フォルダー内のそれ以外のものはすべてアプリの一部です：そこに追加したREADME、LICENSE、CI設定はインポートでアプリに取り込まれます。システムやエディターが残すファイル（.DS_Store、Thumbs.db、スワップファイル）は無視されます。',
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
          'Der verknüpfte Ordner und der Git-Dialog sind Tweakable-Pro-Funktionen. Dein Ordner bleibt verknüpft und behält seine Dateien; Tweakable schreibt nur nicht mehr hinein, bis Pro registriert ist.',
          'La carpeta vinculada y el diálogo de Git son funciones de Tweakable Pro. Tu carpeta sigue vinculada y conserva sus archivos; Tweakable simplemente deja de escribir en ella hasta que se registre Pro.',
          'リンクされたフォルダーとGitダイアログは、Tweakable Proの機能です。フォルダーはリンクされたままで、ファイルも保持されます。Proが登録されるまで、Tweakableがそこへの書き込みを止めるだけです。',
        )
      : context.t(
          'The linked folder and the Git dialog are Tweakable Pro features.',
          "Le dossier lié et le dialogue Git sont des fonctionnalités de Tweakable Pro.",
          'Der verknüpfte Ordner und der Git-Dialog sind Tweakable-Pro-Funktionen.',
          'La carpeta vinculada y el diálogo de Git son funciones de Tweakable Pro.',
          'リンクされたフォルダーとGitダイアログは、Tweakable Proの機能です。',
        )}
    <div class="a-row">
      <button class="a-btn" type="button" onclick={onlicense}
        >{context.t('Enter a Pro serial…', 'Saisir un numéro de série Pro…', 'Pro-Seriennummer eingeben…', 'Escribe un número de serie Pro…', 'Proシリアル番号を入力…')}</button>
    </div>
  </div>
{/if}

<h2>{context.t('Linked folder', 'Dossier lié', 'Verknüpfter Ordner', 'Carpeta vinculada', 'リンクされたフォルダー')}</h2>
{#if !vcs.linked}
  <span class="a-help">{context.t('Loading…', 'Chargement…', 'Wird geladen…', 'Cargando…', '読み込んでいます…')}</span>
{:else if !vcs.linked.linked}
  <div class="a-field">
    <span class="a-label">{context.t('Folder', 'Dossier', 'Ordner', 'Carpeta', 'フォルダー')}</span>
    <span class="a-help"
      >{context.t(
        'No folder linked yet. Pick an empty folder, or the folder of this app’s repository you cloned (for example on another computer). A new repository on GitHub: create it empty (no README, license or .gitignore), then clone it.',
        "Aucun dossier lié pour l'instant. Choisissez un dossier vide, ou le dossier du dépôt de cette application que vous avez cloné (par exemple sur un autre ordinateur). Un nouveau dépôt sur GitHub : créez-le vide (sans README, licence ni .gitignore), puis clonez-le.",
        'Noch kein Ordner verknüpft. Wähle einen leeren Ordner oder den Ordner des Repositorys dieser App, das du geklont hast (zum Beispiel auf einem anderen Computer). Ein neues Repository auf GitHub: Lege es leer an (ohne README, Lizenz oder .gitignore) und klone es dann.',
        'Aún no hay ninguna carpeta vinculada. Elige una carpeta vacía, o la carpeta del repositorio de esta app que clonaste (por ejemplo, en otro equipo). Para un repositorio nuevo en GitHub: créalo vacío (sin README, licencia ni .gitignore) y luego clónalo.',
        'まだフォルダーがリンクされていません。空のフォルダーか、（たとえば別のコンピューターで）クローンしたこのアプリのリポジトリのフォルダーを選んでください。GitHubの新しいリポジトリの場合：空のまま（README、ライセンス、.gitignoreなしで）作成してから、クローンしてください。',
      )}</span>
    <div class="a-row">
      <button
        class="a-btn"
        type="button"
        disabled={linkBusy || !vcs.linked.pro}
        onclick={pickLinkFolder}>{context.t('Link a folder…', 'Lier un dossier…', 'Ordner verknüpfen…', 'Vincular una carpeta…', 'フォルダーをリンク…')}</button>
    </div>
  </div>
  {#if linkChoice}
    {@const choice = linkChoice}
    <div class="a-status" data-kind="info">
      <ul class="a-hostlist">
        <li class="a-host"><span class="a-host-name">{choice.path}</span></li>
      </ul>
      {#if choice.otherApp}
        {@const other = choice.otherApp.name ?? choice.otherApp.slug}
        {context.t(
          `This folder holds another app (${other}), not this one. Pick a folder of this app, or an empty folder.`,
          `Ce dossier contient une autre application (${other}), pas celle-ci. Choisissez un dossier de cette application, ou un dossier vide.`,
          `Dieser Ordner enthält eine andere App (${other}), nicht diese. Wähle einen Ordner dieser App oder einen leeren Ordner.`,
          `Esta carpeta contiene otra app (${other}), no esta. Elige una carpeta de esta app, o una carpeta vacía.`,
          `このフォルダーにはこのアプリではなく別のアプリ（${other}）が入っています。このアプリのフォルダーか、空のフォルダーを選んでください。`,
        )}
      {:else if choice.holdsApp}
        {context.t(
          'This folder already holds this app. Which version do you keep?',
          'Ce dossier contient déjà cette application. Quelle version gardez-vous ?',
          'Dieser Ordner enthält bereits diese App. Welche Version behältst du?',
          'Esta carpeta ya contiene esta app. ¿Qué versión conservas?',
          'このフォルダーにはすでにこのアプリがあります。どちらのバージョンを残しますか？',
        )}
        <ul class="a-help">
          <li>
            {context.t(
              'Import into this app: the folder’s version wins - this app becomes what the folder holds (you review the changes before they apply). For a repository cloned on another computer.',
              "Importer dans cette application : la version du dossier l'emporte - cette application devient ce que contient le dossier (vous examinez les changements avant qu'ils s'appliquent). Pour un dépôt cloné sur un autre ordinateur.",
              'In diese App importieren: Die Version des Ordners gewinnt - diese App wird zu dem, was der Ordner enthält (du prüfst die Änderungen, bevor sie übernommen werden). Für ein Repository, das auf einem anderen Computer geklont wurde.',
              'Importar a esta app: gana la versión de la carpeta; esta app pasa a ser lo que contiene la carpeta (revisas los cambios antes de que se apliquen). Para un repositorio clonado en otro equipo.',
              'このアプリにインポート：フォルダー側のバージョンが優先され、このアプリはフォルダーの内容と同じになります（変更は適用前に確認できます）。別のコンピューターでクローンしたリポジトリ向けです。',
            )}
          </li>
          <li>
            {context.t(
              'Replace with this app: this app’s version wins - its files are written over the folder’s (you are asked before files with a different content are overwritten).',
              "Remplacer par cette application : la version de cette application l'emporte - ses fichiers sont écrits par-dessus ceux du dossier (on vous demande avant de remplacer des fichiers au contenu différent).",
              'Durch diese App ersetzen: Die Version dieser App gewinnt - ihre Dateien überschreiben die des Ordners (du wirst gefragt, bevor Dateien mit anderem Inhalt überschrieben werden).',
              'Reemplazar con esta app: gana la versión de esta app - sus archivos se escriben sobre los de la carpeta (se te pregunta antes de sobrescribir archivos con un contenido distinto).',
              'このアプリで置き換え：このアプリのバージョンが優先され、そのファイルでフォルダーのファイルが上書きされます（内容が異なるファイルを上書きする前に確認されます）。',
            )}
          </li>
        </ul>
        {context.t(
          'Changed on both sides? Pick Replace, then merge the two versions with your Git tool (the folder’s committed version is still in its history), and Import the result.',
          'Changée des deux côtés ? Choisissez Remplacer, puis fusionnez les deux versions avec votre outil Git (la version validée du dossier reste dans son historique), et importez le résultat.',
          'Auf beiden Seiten geändert? Wähle „Ersetzen“, führe dann die beiden Versionen mit deinem Git-Werkzeug zusammen (die committete Version des Ordners ist noch in seinem Verlauf) und importiere das Ergebnis.',
          '¿Cambió en los dos lados? Elige Reemplazar, luego fusiona las dos versiones con tu herramienta de Git (la versión con commit de la carpeta sigue en su historial) e importa el resultado.',
          '両方で変更されていますか？「置き換え」を選び、Gitツールで2つのバージョンをマージしてから（フォルダーのコミット済みバージョンは履歴に残っています）、その結果をインポートしてください。',
        )}
      {:else}
        {context.t(
          'This folder is not empty. Tweakable will write this app’s files into it; if a file there has the same name as an app file but a different content, you are asked before anything is overwritten. Its other files become part of this app the next time you import - so use a folder that is only for this app.',
          "Ce dossier n'est pas vide. Tweakable y écrira les fichiers de cette application ; si un fichier y porte le même nom qu'un fichier de l'application avec un contenu différent, on vous demande avant de remplacer quoi que ce soit. Ses autres fichiers feront partie de cette application à la prochaine importation - utilisez donc un dossier réservé à cette application.",
          'Dieser Ordner ist nicht leer. Tweakable schreibt die Dateien dieser App hinein; hat eine Datei dort denselben Namen wie eine App-Datei, aber einen anderen Inhalt, wirst du gefragt, bevor etwas überschrieben wird. Seine übrigen Dateien werden beim nächsten Import Teil dieser App - verwende also einen Ordner, der nur für diese App da ist.',
          'Esta carpeta no está vacía. Tweakable escribirá en ella los archivos de esta app; si un archivo de ahí tiene el mismo nombre que un archivo de la app pero un contenido diferente, se te preguntará antes de sobrescribir nada. Sus otros archivos pasarán a formar parte de esta app la próxima vez que importes - así que usa una carpeta que sea solo para esta app.',
          'このフォルダーは空ではありません。Tweakableはこのアプリのファイルをここに書き込みます。そこにアプリのファイルと同じ名前で内容が異なるファイルがある場合は、上書きする前に確認します。その他のファイルは、次回のインポート時にこのアプリの一部になります：そのため、このアプリ専用のフォルダーを使ってください。',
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
            >{context.t('Import into this app', 'Importer dans cette application', 'In diese App importieren', 'Importar a esta app', 'このアプリにインポート')}</button>
          <button
            class="a-btn a-btn-ghost"
            type="button"
            disabled={linkBusy}
            onclick={() => doLink(choice.path, 'export')}
            >{context.t('Replace with this app', 'Remplacer par cette application', 'Durch diese App ersetzen', 'Reemplazar con esta app', 'このアプリで置き換え')}</button>
        {:else}
          <button
            class="a-btn"
            type="button"
            disabled={linkBusy}
            onclick={() => doLink(choice.path, 'export')}
            >{context.t('Link and write this app', 'Lier et écrire cette application', 'Verknüpfen und App hineinschreiben', 'Vincular y escribir esta app', 'リンクしてこのアプリを書き込む')}</button>
        {/if}
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={linkBusy}
          onclick={() => {
            linkChoice = null;
            linkChoiceError = '';
          }}>{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button>
      </div>
    </div>
  {/if}
{:else}
  <div class="a-field">
    <span class="a-label">{context.t('Folder', 'Dossier', 'Ordner', 'Carpeta', 'フォルダー')}</span>
    <ul class="a-hostlist">
      <li class="a-host">
        <span>
          <span class="a-host-name">{vcs.linked.folder}</span>
          {#if vcs.linked.folderMissing}<br /><span class="a-host-err"
              >{context.t(
                'This folder can’t be found right now (moved, deleted, or on a drive that isn’t connected). Exports wait until it is back.',
                "Ce dossier est introuvable pour le moment (déplacé, supprimé, ou sur un disque non connecté). Les exportations attendent son retour.",
                'Dieser Ordner wird gerade nicht gefunden (verschoben, gelöscht oder auf einem nicht verbundenen Laufwerk). Exporte warten, bis er wieder da ist.',
                'No se encuentra esta carpeta en este momento (se movió, se eliminó o está en una unidad que no está conectada). Las exportaciones esperan hasta que vuelva a estar disponible.',
                '現在このフォルダーが見つかりません（移動された、削除された、または接続されていないドライブ上にあります）。見つかるまでエクスポートは待機します。',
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
        >{@render folderIcon()}{context.t('Open folder', 'Ouvrir le dossier', 'Ordner öffnen', 'Abrir carpeta', 'フォルダーを開く')}</button>
      <button
        class="a-btn a-btn-ghost a-icon-btn"
        type="button"
        disabled={vcs.linked.folderMissing}
        onclick={openTerminalFromSettings}
        >{@render terminalIcon()}{context.t('Open in terminal', 'Ouvrir dans le terminal', 'Im Terminal öffnen', 'Abrir en la terminal', 'ターミナルで開く')}</button>
      {#if confirmUnlink}
        <span class="a-hist-confirm"
          >{context.t(
            'Unlink? The folder and its files are kept.',
            'Délier ? Le dossier et ses fichiers sont conservés.',
            'Trennen? Der Ordner und seine Dateien bleiben erhalten.',
            '¿Desvincular? La carpeta y sus archivos se conservan.',
            'リンクを解除しますか？フォルダーとそのファイルは残ります。',
          )}</span>
        <button
          class="a-btn a-btn-danger"
          type="button"
          disabled={linkBusy}
          onclick={unlinkFolderUi}>{context.t('Unlink', 'Délier', 'Trennen', 'Desvincular', 'リンク解除')}</button>
        <button
          class="a-btn a-btn-ghost"
          type="button"
          onclick={() => (confirmUnlink = false)}>{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button>
      {:else}
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={linkBusy}
          onclick={() => (confirmUnlink = true)}>{context.t('Unlink', 'Délier', 'Trennen', 'Desvincular', 'リンク解除')}</button>
      {/if}
    </div>
  </div>

  <div class="a-field">
    <span class="a-label">{context.t('Status', 'État', 'Status', 'Estado', '状態')}</span>
    {#if vcs.linked.status === 'exporting'}
      <span class="a-help">{context.t('Updating the folder…', 'Mise à jour du dossier…', 'Ordner wird aktualisiert…', 'Actualizando la carpeta…', 'フォルダーを更新しています…')}</span>
    {:else if vcs.linked.status === 'conflict'}
      <div class="a-status" data-kind="danger">
        <strong>{context.t(
          'The folder was not updated.',
          "Le dossier n'a pas été mis à jour.",
          'Der Ordner wurde nicht aktualisiert.',
          'La carpeta no se actualizó.',
          'フォルダーは更新されませんでした。',
        )}</strong>{gap}{conflictsLead(vcs.linked.conflictCount, vcs.linked.firstExport)}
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
              `... und ${vcs.linked.conflictCount - vcs.linked.conflicts.length} weitere.`,
              `... y ${vcs.linked.conflictCount - vcs.linked.conflicts.length} más.`,
              `...ほか${vcs.linked.conflictCount - vcs.linked.conflicts.length}件。`,
            )}</span>
        {/if}
        {#if vcs.linked.firstExport}
          {context.t(
            'Overwrite them with this app’s version, or unlink and choose another folder.',
            'Remplacez-les par la version de cette application, ou déliez et choisissez un autre dossier.',
            'Überschreibe sie mit der Version dieser App, oder hebe die Verknüpfung auf und wähle einen anderen Ordner.',
            'Sobrescríbelos con la versión de esta app, o desvincula la carpeta y elige otra.',
            'このアプリのバージョンで上書きするか、リンクを解除して別のフォルダーを選んでください。',
          )}
        {:else}
          {context.t(
            'Tweakable never mixes two versions of a file. Keep one side:',
            'Tweakable ne mélange jamais deux versions d’un fichier. Gardez un côté :',
            'Tweakable mischt nie zwei Versionen einer Datei. Behalte eine Seite:',
            'Tweakable nunca mezcla dos versiones de un archivo. Conserva uno de los dos lados:',
            'Tweakableはファイルの2つのバージョンを混ぜることはありません。どちらか一方を残してください：',
          )}
          <ul class="a-help">
            <li>
              {context.t(
                'Import first: the folder’s version of these files replaces this app’s newer changes to them (you review it before it applies).',
                'Importer d’abord : la version du dossier de ces fichiers remplace les changements plus récents de cette application (vous l’examinez avant qu’elle s’applique).',
                'Zuerst importieren: Die Version dieser Dateien aus dem Ordner ersetzt die neueren Änderungen dieser App daran (du prüfst sie, bevor sie übernommen wird).',
                'Importar primero: la versión de la carpeta de estos archivos reemplaza los cambios más recientes que esta app les hizo (la revisas antes de que se aplique).',
                '先にインポート：これらのファイルのフォルダー側のバージョンが、このアプリでの新しい変更を置き換えます（適用前に確認できます）。',
              )}
            </li>
            <li>
              {context.t(
                'Overwrite the folder: this app’s version replaces the folder’s.',
                'Remplacer le contenu du dossier : la version de cette application remplace celle du dossier.',
                'Ordner überschreiben: Die Version dieser App ersetzt die des Ordners.',
                'Sobrescribir la carpeta: la versión de esta app reemplaza la de la carpeta.',
                'フォルダーを上書き：このアプリのバージョンでフォルダーの内容を置き換えます。',
              )}
            </li>
          </ul>
          {context.t(
            'To keep both, commit the folder’s edits with your version control tool, overwrite, then merge the two versions there and import the result.',
            'Pour garder les deux, validez les modifications du dossier avec votre outil de gestion de versions, remplacez, puis fusionnez-y les deux versions et importez le résultat.',
            'Um beides zu behalten, committe die Bearbeitungen des Ordners mit deinem Werkzeug für die Versionsverwaltung, überschreibe, führe dann dort die beiden Versionen zusammen und importiere das Ergebnis.',
            'Para conservar ambas, haz commit de las ediciones de la carpeta con tu herramienta de control de versiones, sobrescribe, luego fusiona las dos versiones ahí e importa el resultado.',
            '両方を残すには、バージョン管理ツールでフォルダーの編集をコミットしてから上書きし、そのツールで2つのバージョンをマージして結果をインポートしてください。',
          )}
        {/if}
        <div class="a-row">
          {#if overwriteConfirm}
            <span class="a-hist-confirm"
              >{context.t(
                'Edits in these files you haven’t committed are lost. Overwrite?',
                'Les modifications de ces fichiers que vous n’avez pas validées sont perdues. Remplacer ?',
                'Nicht committete Änderungen in diesen Dateien gehen verloren. Überschreiben?',
                'Se perderán las ediciones sin commit de estos archivos. ¿Sobrescribir?',
                'これらのファイルのコミットしていない編集は失われます。上書きしますか？',
              )}</span>
            <button
              class="a-btn a-btn-danger"
              type="button"
              disabled={linkBusy || !vcs.linked.pro}
              onclick={() => exportLinkedNow(true)}
              >{context.t('Overwrite', 'Remplacer', 'Überschreiben', 'Sobrescribir', '上書き')}</button>
            <button class="a-btn a-btn-ghost" type="button" onclick={() => (overwriteConfirm = false)}
              >{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button>
          {:else}
            {#if !vcs.linked.firstExport}
              <button
                class="a-btn"
                type="button"
                disabled={linkBusy || vcs.linked.pending}
                onclick={importLinkedNow}>{context.t('Import first', "Importer d'abord", 'Zuerst importieren', 'Importar primero', '先にインポート')}</button>
            {/if}
            <button
              class="a-btn a-btn-danger"
              type="button"
              disabled={linkBusy || !vcs.linked.pro}
              onclick={() => (overwriteConfirm = true)}
              >{context.t('Overwrite the folder…', 'Remplacer le contenu du dossier…', 'Ordner überschreiben…', 'Sobrescribir la carpeta…', 'フォルダーを上書き…')}</button>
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
              `Der Ordner konnte nicht aktualisiert werden: ${vcs.linked.error}`,
              `No se pudo actualizar la carpeta: ${vcs.linked.error}`,
              `フォルダーを更新できませんでした：${vcs.linked.error}`,
            )}</span>
    {:else if vcs.linked.folderMissing}
      <!-- Gone (moved, deleted, a drive unplugged): its state is unknown, not
           "up to date". -->
      <span class="a-help"
        >{vcs.linked.exportOnApply
          ? context.t(
              'Waiting for the folder to come back - it is updated as soon as it is found again.',
              'En attente du retour du dossier - il est mis à jour dès qu’il est retrouvé.',
              'Warten, bis der Ordner wieder da ist - er wird aktualisiert, sobald er wieder gefunden wird.',
              'Esperando a que la carpeta vuelva a estar disponible - se actualiza en cuanto se encuentre de nuevo.',
              'フォルダーが戻るのを待っています：再び見つかり次第、更新されます。',
            )
          : context.t(
              'Waiting for the folder to come back.',
              'En attente du retour du dossier.',
              'Warten, bis der Ordner wieder da ist.',
              'Esperando a que la carpeta vuelva a estar disponible.',
              'フォルダーが戻るのを待っています。',
            )}</span>
    {:else if vcs.linked.upToDate}
      {@const exported = vcs.linked.lastExportAt ? timeAgo(context, vcs.linked.lastExportAt) : ''}
      <span class="a-help"
        >{exported
          ? context.t(
              `Up to date - the folder holds the current version (updated ${exported}).`,
              `À jour - le dossier contient la version actuelle (mis à jour ${exported}).`,
              `Auf dem neuesten Stand - der Ordner enthält die aktuelle Version (aktualisiert ${exported}).`,
              `Al día - la carpeta contiene la versión actual (actualizada: ${exported}).`,
              `最新：フォルダーには現在のバージョンがあります（${exported}に更新）。`,
            )
          : context.t(
              'Up to date - the folder holds the current version.',
              'À jour - le dossier contient la version actuelle.',
              'Auf dem neuesten Stand - der Ordner enthält die aktuelle Version.',
              'Al día - la carpeta contiene la versión actual.',
              '最新：フォルダーには現在のバージョンがあります。',
            )}</span>
    {:else}
      <span class="a-help"
        >{vcs.linked.pending
          ? context.t(
              'Changes are waiting for your review - the folder is updated once you apply them.',
              'Des changements attendent votre examen - le dossier est mis à jour une fois que vous les appliquez.',
              'Änderungen warten auf deine Prüfung - der Ordner wird aktualisiert, sobald du sie übernimmst.',
              'Hay cambios esperando tu revisión - la carpeta se actualiza cuando los apliques.',
              '変更が確認待ちです。適用するとフォルダーが更新されます。',
            )
          : context.t(
              'The folder does not hold the current version yet.',
              'Le dossier ne contient pas encore la version actuelle.',
              'Der Ordner enthält die aktuelle Version noch nicht.',
              'La carpeta aún no contiene la versión actual.',
              'フォルダーにはまだ現在のバージョンがありません。',
            )}</span>
    {/if}
  </div>

  <h2>{context.t('Automation', 'Automatisation', 'Automatisierung', 'Automatización', '自動化')}</h2>
  <div class="a-field">
    <ToggleRow
      label={context.t(
        'Update the folder on every Apply',
        'Mettre à jour le dossier à chaque application',
        'Ordner bei jedem Übernehmen aktualisieren',
        'Actualizar la carpeta cada vez que apliques',
        '適用のたびにフォルダーを更新',
      )}
      help={context.t(
          'Off = the folder changes only when you click Update the folder now.',
          'Désactivé = le dossier ne change que lorsque vous cliquez sur Mettre à jour le dossier maintenant.',
          'Aus = Der Ordner ändert sich nur, wenn du auf „Ordner jetzt aktualisieren“ klickst.',
          'Desactivado = la carpeta solo cambia cuando haces clic en Actualizar la carpeta ahora.',
          'オフ＝「今すぐフォルダーを更新」をクリックしたときだけフォルダーが変わります。',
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
      label={context.t('Commit the data too', 'Valider aussi les données', 'Auch die Daten committen', 'Hacer commit también de los datos', 'データもコミット')}
      help={vcs.linked.hasDataDb
        ? context.t(
            'Keeps this app’s data (its data.db and settings, as readable text) in the folder’s tweakable-data/, written when the Git dialog opens and just before its Commit - or with Write data now. Your data then lives in the repository’s history: removing it later needs a history rewrite, so use a private repository. Turning it off removes tweakable-data/ at your next commit; older snapshots stay in the history. Every other copy of the repository holds your data too: never share such a folder with the assistant (Tweakable refuses the ones it recognizes).',
            'Garde les données de cette application (son data.db et ses réglages, en texte lisible) dans le dossier tweakable-data/ du dossier lié, écrites à l’ouverture de la fenêtre Git et juste avant sa validation - ou avec Écrire les données maintenant. Vos données sont alors dans l’historique du dépôt : les en retirer plus tard demande de réécrire l’historique, utilisez donc un dépôt privé. La désactiver retire tweakable-data/ à votre prochaine validation ; les anciennes copies restent dans l’historique. Toute autre copie du dépôt contient aussi vos données : ne partagez jamais un tel dossier avec l’assistant (Tweakable refuse ceux qu’il reconnaît).',
            'Speichert die Daten dieser App (ihre data.db und Einstellungen, als lesbaren Text) im Ordner tweakable-data/ des verknüpften Ordners, geschrieben beim Öffnen des Git-Dialogs und direkt vor dessen Commit - oder mit „Daten jetzt schreiben“. Deine Daten liegen dann im Verlauf des Repositorys: Sie später zu entfernen erfordert ein Umschreiben des Verlaufs, nutze also ein privates Repository. Ausschalten entfernt tweakable-data/ bei deinem nächsten Commit; ältere Stände bleiben im Verlauf. Jede andere Kopie des Repositorys enthält ebenfalls deine Daten: Gib einen solchen Ordner nie für den Assistenten frei (Tweakable lehnt die ab, die es erkennt).',
            'Guarda los datos de esta app (su data.db y sus ajustes, como texto legible) en tweakable-data/ dentro de la carpeta, escritos al abrir el diálogo de Git y justo antes de su commit, o con Escribir los datos ahora. Tus datos pasan a estar en el historial del repositorio: quitarlos después requiere reescribir el historial, así que usa un repositorio privado. Desactivarlo elimina tweakable-data/ en tu próximo commit; las instantáneas anteriores se quedan en el historial. Cualquier otra copia del repositorio también contiene tus datos: nunca compartas una carpeta así con el asistente (Tweakable rechaza las que reconoce).',
            'このアプリのデータ（data.dbと設定を、読めるテキストとして）をフォルダーのtweakable-data/に保存します。Gitダイアログを開いたときとコミットの直前、または「今すぐデータを書き込む」で書き込まれます。データはリポジトリの履歴に残るため、後で削除するには履歴の書き換えが必要です。プライベートリポジトリを使ってください。オフにすると、次のコミットでtweakable-data/が削除されますが、古いスナップショットは履歴に残ります。リポジトリのほかのコピーにもデータが含まれます：そのようなフォルダーは決してアシスタントと共有しないでください（Tweakableは認識できるものを拒否します）。',
          ) +
          (vcs.linked.dataSkipTables.length
            ? gap + dataSkippedText(context, vcs.linked.dataSkipTables)
            : '')
        : context.t(
            'This app keeps its data its own way (it has no data.db) - back it up with that store’s own tools.',
            'Cette application garde ses données à sa façon (elle n’a pas de data.db) - sauvegardez-les avec les outils de ce stockage.',
            'Diese App speichert ihre Daten auf ihre eigene Art (sie hat keine data.db) - sichere sie mit den Werkzeugen dieses Speichers.',
            'Esta app guarda sus datos a su manera (no tiene data.db) - haz su copia de seguridad con las herramientas propias de ese almacenamiento.',
            'このアプリは独自の方法でデータを保存しています（data.dbはありません）：その保存先専用のツールでバックアップしてください。',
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
          >{context.t('Write data now', 'Écrire les données maintenant', 'Daten jetzt schreiben', 'Escribir los datos ahora', '今すぐデータを書き込む')}</button>
      </div>
      {#if vcs.linked.dataWrittenAt}
        {@const written = timeAgo(context, vcs.linked.dataWrittenAt)}
        <span class="a-help"
          >{context.t(
            `Last written ${written}.`,
            `Écrites ${written}.`,
            `Zuletzt geschrieben ${written}.`,
            `Última escritura: ${written}.`,
            `最終書き込み：${written}。`,
          )}</span>
      {/if}
    {/if}
  </div>

  <!-- The Commit and push extras only for a Git folder: SVN, Mercurial or a
       plain folder never see them. -->
  {#if vcs.linked.isGit}
  <div class="a-field">
    <ToggleRow
      label={context.t( 
        'Offer Git after each approved change',
        'Proposer Git après chaque changement approuvé',
        'Nach jeder genehmigten Änderung Git anbieten',
        'Ofrecer Git después de cada cambio aprobado',
        '承認した変更ごとにGitを提案',
      )}
      help={context.t(
          'For a Git folder: when it has something to commit or to import, a “Git: …” link appears in the chat (a Git button in the terminal mode’s toolbar). Off = only from the Actions below.',
          'Pour un dossier Git : quand il a quelque chose à valider ou à importer, un lien « Git : … » apparaît dans la conversation (un bouton Git dans la barre d’outils du mode terminal). Désactivé = seulement depuis les Actions ci-dessous.',
          'Für einen Git-Ordner: Wenn es etwas zu committen oder zu importieren gibt, erscheint im Chat ein Link „Git: …“ (im Terminal-Modus eine Git-Schaltfläche in der Symbolleiste). Aus = nur über die Aktionen unten.',
          'Para una carpeta de Git: cuando hay algo para hacer commit o para importar, aparece un enlace “Git: …” en el chat (un botón Git en la barra de herramientas del modo terminal). Desactivado = solo desde las acciones de abajo.',
          'Gitフォルダーの場合：コミットまたはインポートするものがあると、チャットに「Git：…」リンクが表示されます（ターミナルモードではツールバーのGitボタン）。オフにすると、下の「操作」からのみ使えます。',
        )}
      checked={vcs.linked.offerCommit}
      onchange={setLinkOfferCommit} />
  </div>
  {/if}

  <h2>{context.t('Actions', 'Actions', 'Aktionen', 'Acciones', '操作')}</h2>
  <div class="a-field">
    <span class="a-label">{context.t('Update and commit', 'Mettre à jour et valider', 'Aktualisieren und committen', 'Actualizar y hacer commit', '更新してコミット')}</span>
    <div class="a-row">
      <button
        class="a-btn a-btn-ghost"
        type="button"
        disabled={linkBusy || vcs.linked.folderMissing || !vcs.linked.pro}
        onclick={() => exportLinkedNow(false)}
        >{context.t('Update the folder now', 'Mettre à jour le dossier maintenant', 'Ordner jetzt aktualisieren', 'Actualizar la carpeta ahora', '今すぐフォルダーを更新')}</button>
      <button
        class="a-btn a-btn-ghost"
        type="button"
        disabled={linkBusy || !vcs.linked.lastExportAt}
        onclick={copyLinkedMessage}
        >{context.t(
          'Copy the assistant’s latest commit message',
          'Copier le dernier message de validation de l’assistant',
          'Die letzte Commit-Nachricht des Assistenten kopieren',
          'Copiar el último mensaje de commit del asistente',
          'アシスタントの最新のコミットメッセージをコピー',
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
        'Die Nachricht listet die Titel auf, die der Assistent den seit deinem letzten Kopieren übernommenen Versionen gegeben hat, bereit zum Einfügen in dein Werkzeug für die Versionsverwaltung.',
        'El mensaje enumera los títulos que el asistente dio a las versiones aplicadas desde la última vez que copiaste uno, listo para pegar en tu herramienta de control de versiones.',
        'このメッセージには、前回コピーした後に適用されたバージョンの、アシスタントによるタイトルが並びます。バージョン管理ツールにそのまま貼り付けられます。',
      )}</span>
    {#if vcs.linked.isGit}
      <span class="a-help"
        >{context.t(
          'Git: shows where this app, the folder and its remote stand, and does the next step - pull, import, commit with that message, push - using the Git installed on this computer and your usual Git sign-in. No other tool to open.',
          'Git : montre où en sont cette application, le dossier et son dépôt distant, et fait l’étape suivante - récupérer, importer, valider avec ce message, pousser - avec le Git installé sur cet ordinateur et votre connexion Git habituelle. Sans ouvrir d’autre outil.',
          'Git: zeigt, wo diese App, der Ordner und sein Remote stehen, und erledigt den nächsten Schritt - pullen, importieren, mit dieser Nachricht committen, pushen - mit dem auf diesem Computer installierten Git und deiner üblichen Git-Anmeldung. Kein anderes Programm nötig.',
          'Git: muestra en qué estado están esta app, la carpeta y su remoto, y hace el siguiente paso (pull, importar, commit con ese mensaje, push) usando el Git instalado en este equipo y tu inicio de sesión de Git habitual. Sin abrir ninguna otra herramienta.',
          'Git：このアプリ、フォルダー、そのリモートの状態を表示し、次のステップ（プル、インポート、そのメッセージでのコミット、プッシュ）を、このコンピューターにインストールされたGitと普段使っているGitのサインイン情報で実行します。ほかのツールを開く必要はありません。',
        )}</span>
    {/if}
  </div>

  <div class="a-field">
    <span class="a-label">{context.t('Import from the folder', 'Importer depuis le dossier', 'Aus dem Ordner importieren', 'Importar desde la carpeta', 'フォルダーからインポート')}</span>
    <span class="a-help"
      >{context.t(
        'After a pull, a branch switch or an edit in your own editor: Import brings the changes made in the folder into this app. They show up as changes to review - nothing from the folder runs before you apply it.',
        "Après une récupération, un changement de branche ou une modification dans votre éditeur : Importer apporte dans cette application les changements faits dans le dossier. Ils apparaissent comme des changements à examiner - rien ne s'exécute avant que vous les appliquiez.",
        'Nach einem Pull, einem Branch-Wechsel oder einer Bearbeitung in deinem eigenen Editor: „Importieren“ holt die im Ordner gemachten Änderungen in diese App. Sie erscheinen als zu prüfende Änderungen - nichts aus dem Ordner läuft, bevor du es übernimmst.',
        'Después de un pull, un cambio de rama o una edición en tu propio editor: Importar trae a esta app los cambios hechos en la carpeta. Aparecen como cambios para revisar - nada de la carpeta se ejecuta antes de que lo apliques.',
        'プル、ブランチの切り替え、自分のエディターでの編集のあと：インポートすると、フォルダーで行われた変更がこのアプリに取り込まれます。変更は確認待ちとして表示され、適用するまでフォルダーのものは何も実行されません。',
      )}</span>
    {#if vcs.linked.pending}
      <span class="a-help"
        >{context.t(
          'This app has changes waiting for review - apply or discard them before importing.',
          "Cette application a des changements en attente de revue - appliquez-les ou abandonnez-les avant d'importer.",
          'Diese App hat Änderungen, die auf Prüfung warten - übernimm oder verwirf sie vor dem Importieren.',
          'Esta app tiene cambios esperando revisión - aplícalos o descártalos antes de importar.',
          'このアプリには確認待ちの変更があります：インポートする前に、適用するか破棄してください。',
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
                'Die Daten des Ordners in diese App holen?',
                '¿Traer a esta app los datos de la carpeta?',
                'フォルダーのデータをこのアプリに取り込みますか？',
              )
          : prev && prev.files.length === 0
            ? context.t(
                'Nothing to import - the folder matches this app.',
                'Rien à importer - le dossier correspond à cette application.',
                'Nichts zu importieren - der Ordner stimmt mit dieser App überein.',
                'No hay nada que importar - la carpeta coincide con esta app.',
                'インポートするものはありません：フォルダーはこのアプリと一致しています。',
              )
            : prev && prev.files.length === 1
              ? context.t(
                  'Bring 1 file change from the folder into this app?',
                  'Apporter 1 changement de fichier du dossier dans cette application ?',
                  '1 Dateiänderung aus dem Ordner in diese App holen?',
                  '¿Traer a esta app 1 cambio de archivo de la carpeta?',
                  'フォルダーから1件のファイルの変更をこのアプリに取り込みますか？',
                )
            : prev
              ? context.t(
                  `Bring ${prev.files.length} file changes from the folder into this app?`,
                  `Apporter ${prev.files.length} changements de fichier du dossier dans cette application ?`,
                  `${prev.files.length} Dateiänderungen aus dem Ordner in diese App holen?`,
                  `¿Traer a esta app ${prev.files.length} cambios de archivo de la carpeta?`,
                  `フォルダーから${prev.files.length}件のファイルの変更をこのアプリに取り込みますか？`,
                )
              : context.t(
                  'Bring the folder’s changes into this app?',
                  'Apporter les changements du dossier dans cette application ?',
                  'Die Änderungen des Ordners in diese App holen?',
                  '¿Traer a esta app los cambios de la carpeta?',
                  'フォルダーの変更をこのアプリに取り込みますか？',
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
          onclick={importLinkedNow}>{context.t('Import', 'Importer', 'Importieren', 'Importar', 'インポート')}</button>
        <button
          class="a-btn a-btn-ghost"
          type="button"
          onclick={() => (confirmImport = false)}>{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button>
      {:else}
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={linkBusy || vcs.linked.pending || vcs.linked.folderMissing || !vcs.linked.pro}
          onclick={askImportLinked}
          >{context.t('Import…', 'Importer…', 'Importieren…', 'Importar…', 'インポート…')}</button>
      {/if}
      {#if pending}
        <button
          class="a-btn"
          type="button"
          onclick={onreview}>{context.t('Review changes', 'Examiner les changements', 'Änderungen prüfen', 'Revisar cambios', '変更を確認')}</button>
      {/if}
    </div>
  </div>

  <!-- "Open in terminal": the command that opens it, per computer
       (src/open-terminal.ts). -->
  <h2>{context.t('Terminal', 'Terminal', 'Terminal', 'Terminal', 'ターミナル')}</h2>
  <div class="a-field">
    <span class="a-label">{context.t('Command', 'Commande', 'Befehl', 'Comando', 'コマンド')}</span>
    <span class="a-help"
      >{terminalDetected
        ? context.t(
            `The command Open in terminal runs, for another terminal than the one found on this computer (${terminalDetected}). ${'{folder}'} = the folder. Empty = ${terminalDetected}.`,
            `La commande lancée par Ouvrir dans le terminal, pour un autre terminal que celui trouvé sur cet ordinateur (${terminalDetected}). ${'{folder}'} = le dossier. Vide = ${terminalDetected}.`,
            `Der Befehl, den „Im Terminal öffnen“ ausführt, für ein anderes Terminal als das auf diesem Computer gefundene (${terminalDetected}). ${'{folder}'} = der Ordner. Leer = ${terminalDetected}.`,
            `El comando que ejecuta “Abrir en la terminal”, para otra terminal que no sea la encontrada en este equipo (${terminalDetected}). ${'{folder}'} = la carpeta. Vacío = ${terminalDetected}.`,
            `「ターミナルで開く」が実行するコマンドです。このコンピューターで見つかったもの（${terminalDetected}）以外のターミナルを使う場合に設定します。${'{folder}'}＝フォルダー。空欄＝${terminalDetected}。`,
          )
        : context.t(
            'No terminal was found on this computer: enter the command that opens yours, for Open in terminal. {folder} = the folder.',
            'Aucun terminal n’a été trouvé sur cet ordinateur : indiquez la commande qui ouvre le vôtre, pour Ouvrir dans le terminal. {folder} = le dossier.',
            'Auf diesem Computer wurde kein Terminal gefunden: Gib den Befehl ein, der deines öffnet, für „Im Terminal öffnen“. {folder} = der Ordner.',
            'No se encontró ninguna terminal en este equipo: escribe el comando que abre la tuya, para Abrir en la terminal. {folder} = la carpeta.',
            'このコンピューターでターミナルが見つかりませんでした：「ターミナルで開く」で使う、ターミナルを開くコマンドを入力してください。{folder}はフォルダーを表します。',
          )}</span>
    <div class="a-row">
      <input
        class="a-input a-grow"
        type="text"
        spellcheck="false"
        placeholder={terminalExample}
        aria-label={context.t('Terminal command', 'Commande du terminal', 'Terminal-Befehl', 'Comando de terminal', 'ターミナルコマンド')}
        bind:value={terminalDraft} />
      <button
        class="a-btn"
        type="button"
        disabled={terminalDraft.trim() === terminalSaved}
        onclick={saveTerminalCommand}>{context.t('Save', 'Enregistrer', 'Speichern', 'Guardar', '保存')}</button>
    </div>
  </div>
{/if}

<style>
  .a-import-q {
    font-weight: 600;
  }
</style>
