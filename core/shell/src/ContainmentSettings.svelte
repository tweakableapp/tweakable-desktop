<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Settings > Containment: the agent's cage level, shell-owned + per app. The
  user can widen it to Extended (Tweakable Pro; plus read-only shared folders)
  or turn the sandbox off entirely (Unconfined) - a deliberate, acknowledged
  choice. The level and the shared folders apply through a restart ("Restart to
  apply"; the leave guard asks about them - guardSection); the network
  allow-list, "Allow all network requests" and the web_fetch user-agent apply at
  once.
-->
<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import ToggleRow from './ToggleRow.svelte';
  import DataRequest from './DataRequest.svelte';
  import { dateTimeText } from './format';
  import { effectSummary, requesterInSentence, seriesUndoNote } from './data-request-text';
  import type {
    ContainmentInfo,
    ContainmentLevelId,
    DataAccessMode,
    DataChangeDone,
    EgressInfo,
  } from '../../src/shell-bridge';
  // The host-entry parser/validator is shared verbatim with the core (a PURE,
  // import-free module), so the live "Allowed hosts" preview here can never
  // drift from what the core actually stores and the egress broker enforces.
  import { normalizeHost, suggestWildcard } from '../../src/containment';
  import { getAssistantContext } from './context.svelte';
  import { labelParts, namesList, optionSep, sentenceGap } from '../../src/i18n';
  import { frOf } from './ai-text';
  import {
    closeToast,
    flashSaved,
    guardSection,
    panel,
    saveConfig,
    showToast,
    toastError,
  } from './panel.svelte';
  import { net } from './containment.svelte';
  import {
    egressNote,
    enforcementText,
    folderProblemText,
    levelShort,
    levelTitle,
  } from './containment-text';
  import { changesGuardNote, networkGuardNote } from './outside-guard-text';

  let {
    terminalMode,
    terminalAgentName,
    onextendedpro,
  }: {
    /**
     * a terminal agent (Claude Code / Codex) replaces the chat: its own sandbox
     * notes
     */
    terminalMode: boolean;
    terminalAgentName: string;
    /**
     * Extended picked without Tweakable Pro: App.svelte's Pro dialog
     */
    onextendedpro: () => void;
  } = $props();

  const context = getAssistantContext();

  const gap = $derived(sentenceGap(context));

  let containment = $state<ContainmentInfo | null>(null);
  let netBusy = $state(false);
  let egress = $state<EgressInfo | null>(null);
  let selectedLevel = $state<ContainmentLevelId>('confined');
  /**
   * an "Allow all network requests" toggle round-trip is in flight
   */
  let netAllBusy = $state(false);
  /**
   * the "add a host" input
   */
  let hostDraft = $state('');
  /**
   * an add/remove IPC round-trip is in flight
   */
  let hostBusy = $state(false);
  /**
   * required to turn the sandbox off (never a buried toggle)
   */
  let ackUnconfined = $state(false);
  /**
   * The READ-ONLY shared folders (Extended): a draft list, saved with the level
   * by "Restart to apply" (they widen the file cage, which is set at launch),
   * reverted by Cancel.
   */
  let folderDraft = $state<string[]>([]);
  /**
   * the native folder picker is open
   */
  let folderBusy = $state(false);
  let ctBusy = $state(false);

  /**
   * The persisted + live allow-list (comes straight from `containment`, since
   * add/remove save immediately - there is no separate working copy that could
   * be lost on modal close).
   */
  let allowedHosts = $derived(containment?.extraHosts ?? []);
  /**
   * "Allow all network requests" is applied live too, so it reads straight from
   * `containment`.
   */
  let networkAllowAll = $derived(containment?.networkAllowAll ?? false);

  /**
   * Live parse of the "add a host" input: an error to show, the exact host to
   * add, and the optional "allow every subdomain" wildcard suggestion (e.g.
   * *.example.com). Kept in the core's pure normalizeHost/suggestWildcard so
   * the preview matches what the core stores exactly.
   */
  let hostParsed = $derived(normalizeHost(hostDraft, context));
  let hostError = $derived(hostDraft.trim() && 'error' in hostParsed ? hostParsed.error : '');
  let hostToAdd = $derived('host' in hostParsed ? hostParsed.host : '');
  let hostWildcard = $derived(hostToAdd ? suggestWildcard(hostToAdd) : null);
  /**
   * For a bare apex (e.g. "example.com"), spell out a concrete subdomain the
   * wildcard would add (e.g. "www.example.com") - the redirect gotcha: an apex
   * often redirects to www, which the apex entry alone does NOT cover. Only
   * shown for the apex case (a typed subdomain already names its own host, so
   * no example is needed there).
   */
  let hostWwwExample = $derived(
    hostWildcard && hostToAdd.split('.').length === 2 ? `www.${hostToAdd}` : '',
  );

  /**
   * "Changed" compares to the ACTIVE (enforced) value, since that is what a
   * restart would move away from. Turning the sandbox off needs the explicit
   * acknowledgement. The level and the shared folders apply on restart, so
   * either change shows the row. The host list and "Allow all network requests"
   * are NOT here: they are applied live (persist + update the running broker),
   * so they never need a restart.
   * Extended is a Tweakable Pro feature (src/pro-features.ts `sharedFolders`):
   * without Pro a saved Extended runs as Confined, and a restart would not
   * change that - so it is not a pending change then.
   */
  let extendedLocked = $derived(
    !!containment && selectedLevel === 'extended' && !containment.extendedPro,
  );
  let levelChanged = $derived(
    !!containment && selectedLevel !== containment.activeLevel && !extendedLocked,
  );
  /**
   * The picked level's name, for the texts about applying it.
   */
  const selectedTitle = $derived(levelTitle(context, selectedLevel));
  /**
   * Shared folders: `foldersDirty` = the draft differs from the SAVED list
   * (needs a save); `foldersChanged` = at Extended, the usable draft differs
   * from what is enforced (needs a restart). A saved folder that can't be used
   * (e.g. missing) is never "enforced", so it alone never shows the restart
   * bar.
   */
  let savedFolders = $derived(containment?.sharedFolders.map((f) => f.path) ?? []);
  let folderProblems = $derived(
    new Map((containment?.sharedFolders ?? []).map((f) => [f.path, f.problem])),
  );
  const sameList = (a: string[], b: string[]) =>
    a.length === b.length && a.every((x) => b.includes(x));
  let foldersDirty = $derived(!!containment && !sameList(folderDraft, savedFolders));
  let foldersChanged = $derived(
    !!containment &&
      selectedLevel === 'extended' &&
      !extendedLocked &&
      !sameList(
        folderDraft.filter((f) => !folderProblems.get(f)),
        containment.activeSharedFolders,
      ),
  );
  let ctChanged = $derived(levelChanged || foldersChanged || foldersDirty);
  let applyDisabled = $derived(selectedLevel === 'unconfined' && !ackUnconfined);

  async function loadContainment() {
    containment = await window.shell.getContainment();
    net.info = containment.net;
    selectedLevel = containment.level; // radios reflect the CHOSEN (saved) level
    folderDraft = containment.sharedFolders.map((f) => f.path);
    hostDraft = '';
    ackUnconfined = false;
    egress = await window.shell.getEgress();
  }

  /**
   * Approve (or revoke) UNCONFINED network for the run tool on a kernel that
   * can't confine it.
   * Off = the safe "no network" mode. Applies to the next run (no relaunch).
   */
  async function setNetApproval(approved: boolean) {
    netBusy = true;
    try {
      net.info = await window.shell.setNetApproval(approved);
      if (containment) containment = { ...containment, net: net.info };
      flashSaved(context);
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      netBusy = false;
    }
  }

  /**
   * Bumped when Extended is refused, so the level radios re-render on the level
   * actually chosen.
   */
  let levelRenderKey = $state(0);

  function selectLevel(id: ContainmentLevelId) {
    if (id === 'extended' && containment && !containment.extendedPro) {
      onextendedpro();
      levelRenderKey++;
      return;
    }
    selectedLevel = id;
    if (id !== 'unconfined') ackUnconfined = false;
  }

  function cancelContainment() {
    // Only the restart-gated choices (the level, the shared folders) revert
    // here. The host list AND "Allow all network requests" are applied +
    // persisted live, so they are not "pending" and must not be rolled back by
    // Cancel.
    if (containment) selectedLevel = containment.level;
    folderDraft = savedFolders;
    ackUnconfined = false;
  }

  /**
   * "Add a folder…": the core checks the folder the native picker returns; a
   * refused one shows why.
   */
  async function addSharedFolder() {
    folderBusy = true;
    closeToast();
    try {
      const res = await window.shell.pickSharedFolder();
      if (res.cancelled) return;
      const c = res.check;
      if (!c.ok) {
        toastError(folderProblemText(context, c.problem));
        return;
      }
      if (!folderDraft.includes(c.path)) folderDraft = [...folderDraft, c.path];
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      folderBusy = false;
    }
  }

  function removeSharedFolder(p: string) {
    folderDraft = folderDraft.filter((f) => f !== p);
  }

  /**
   * Toggle "Allow all network requests": persist + apply live to the running
   * broker (no restart).
   */
  async function setNetworkAll(allow: boolean) {
    netAllBusy = true;
    try {
      const res = await window.shell.setContainmentNetwork(allow);
      if (containment) {
        containment = {
          ...containment,
          networkAllowAll: res.networkAllowAll,
          activeNetworkAllowAll: res.networkAllowAll, // applied live -> enforced now matches
        };
      }
      egress = await window.shell.getEgress();
      flashSaved(context);
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      netAllBusy = false;
    }
  }

  /**
   * Persist the given host list AND apply it live to the running broker (no
   * restart), then reflect the authoritative (normalized/deduped) result back
   * into `containment` so the chips survive a modal close and the egress status
   * line updates at once.
   */
  async function saveHosts(next: string[]) {
    hostBusy = true;
    closeToast();
    try {
      const res = await window.shell.setContainmentHosts(next);
      if (containment) {
        // Applied live -> what is enforced this session now matches the saved
        // list.
        containment = { ...containment, extraHosts: res.extraHosts, activeExtraHosts: res.extraHosts };
      }
      egress = await window.shell.getEgress();
      flashSaved(context);
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      hostBusy = false;
    }
  }

  /**
   * Add a host (or wildcard). `value` defaults to the parsed input; the
   * wildcard button passes the *.domain suggestion instead. No-op on
   * invalid/duplicate.
   */
  function addHost(value?: string) {
    const host = value ?? hostToAdd;
    if (!host || allowedHosts.includes(host)) return;
    hostDraft = '';
    void saveHosts([...allowedHosts, host]);
  }

  function removeHost(host: string) {
    void saveHosts(allowedHosts.filter((h) => h !== host));
  }

  async function applyContainment() {
    ctBusy = true;
    closeToast();
    try {
      // The level and the shared folders are restart-gated (they change the
      // FILE cage). Save them, then relaunch. (Hosts and "Allow all network
      // requests" are applied live, not here.)
      if (levelChanged) await window.shell.setContainment(selectedLevel);
      // a plain array: IPC cannot clone a $state proxy
      if (foldersDirty) await window.shell.setSharedFolders($state.snapshot(folderDraft));
      showToast(
        'info',
        levelChanged
          ? context.t(
              `Restarting to apply the ${selectedTitle} level…`,
              `Redémarrage pour appliquer le niveau ${selectedTitle}…`,
              `Neustart, um die Stufe ${selectedTitle} zu übernehmen…`,
              `Reiniciando para aplicar el nivel ${selectedTitle}…`,
              `「${selectedTitle}」レベルを適用するために再起動しています…`,
            )
          : context.t(
              'Restarting to apply the shared folders…',
              'Redémarrage pour appliquer les dossiers partagés…',
              'Neustart, um die freigegebenen Ordner zu übernehmen…',
              'Reiniciando para aplicar las carpetas compartidas…',
              '共有フォルダーを適用するために再起動しています…',
            ),
      );
      await window.shell.applyContainmentRestart();
    } catch (e) {
      ctBusy = false;
      toastError(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * The web_fetch User-Agent override (blank = use the browser-like default),
   * saved on change; the field follows the saved value (a reloaded config
   * included).
   */
  let uaDraft = $state('');
  $effect(() => {
    uaDraft = panel.config?.webFetchUA ?? '';
  });

  /**
   * Blank clears it (back to the browser-like default). The core trims + caps;
   * the draft is reseeded from the saved value so the field reflects it.
   */
  async function setWebFetchUA(ua: string) {
    uaDraft = (await saveConfig(context, { webFetchUA: ua })).webFetchUA;
  }

  /**
   * "Always allow a copy of my data in test copies" (per app, off by default):
   * read on open, saved at once.
   */
  let reproDataCopy = $state(false);

  async function loadReproDataCopy() {
    try {
      reproDataCopy = await window.shell.getReproDataCopy();
    } catch {
      /* the toggle stays off */
    }
  }

  async function setReproDataCopy(on: boolean) {
    const previous = reproDataCopy;
    reproDataCopy = on; // optimistic
    try {
      reproDataCopy = await window.shell.setReproDataCopy(on);
      flashSaved(context);
    } catch (err) {
      reproDataCopy = previous;
      toastError(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * What the assistant gets of this app's data without asking (per app, 'ask'
   * by default): read on open, saved at once. A wider level is confirmed by
   * the core in a native box, and the choice shown is always the stored one -
   * the one before when the user said no there.
   */
  let dataAccess = $state<DataAccessMode>('ask');

  async function loadDataAccess() {
    try {
      dataAccess = await window.shell.getDataAccess();
    } catch {
      /* the choice stays on "ask" */
    }
  }

  async function setDataAccess(mode: DataAccessMode) {
    const previous = dataAccess;
    dataAccess = mode; // optimistic
    try {
      dataAccess = await window.shell.setDataAccess(mode);
      if (dataAccess === mode) flashSaved(context);
    } catch (err) {
      dataAccess = previous;
      toastError(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * The last data request that ran, while it can be undone (30 days): its Undo
   * stays here once its banner is closed. Read on open + the core's pushes.
   */
  let dataDone = $state<DataChangeDone | null>(null);
  let undoOpen = $state(false);

  // (Re)load on open and whenever App.svelte asks the open section to read its
  // data again.
  $effect(() => {
    void panel.reload;
    untrack(() => void loadContainment());
    untrack(() => void loadReproDataCopy());
    untrack(() => void loadDataAccess());
  });

  onMount(() => {
    void window.shell.getDataRequests().then((s) => (dataDone = s.done));
    return window.shell.onDataRequests((s) => {
      dataDone = s.done;
      if (!s.done) undoOpen = false;
    });
  });

  onMount(() =>
    // The level and the shared folders wait for "Restart to apply": the leave
    // guard asks about them, and its Save is that restart.
    guardSection('containment', {
      pending: () => {
        const out: string[] = [];
        if (levelChanged) {
          out.push(
            context.t(
              `The containment level (${selectedTitle}) - it applies on a restart`,
              `Le niveau de confinement (${selectedTitle}) - il s'applique au redémarrage`,
              `Die Isolierungsstufe (${selectedTitle}) - sie gilt nach einem Neustart`,
              `El nivel de aislamiento (${selectedTitle}) - se aplica al reiniciar`,
              `隔離レベル（${selectedTitle}）：再起動時に適用されます`,
            ),
          );
        }
        if (foldersChanged || foldersDirty) {
          out.push(
            context.t(
              'The shared folders - they apply on a restart',
              'Les dossiers partagés - ils s’appliquent au redémarrage',
              'Die freigegebenen Ordner - sie gelten nach einem Neustart',
              'Las carpetas compartidas - se aplican al reiniciar',
              '共有フォルダー：再起動時に適用されます',
            ),
          );
        }
        return out;
      },
      discard: cancelContainment,
      save: applyContainment,
      byRestart: true,
      blocked: () =>
        applyDisabled
          ? context.t(
              'To turn the sandbox off, first tick the confirmation under the level.',
              "Pour désactiver le bac à sable, cochez d'abord la confirmation sous le niveau.",
              'Um die Sandbox auszuschalten, setze zuerst das Häkchen bei der Bestätigung unter der Stufe.',
              'Para desactivar el sandbox, marca primero la confirmación debajo del nivel.',
              'サンドボックスをオフにするには、まずレベルの下にある確認にチェックを入れてください。',
            )
          : '',
      busy: () => ctBusy,
    }),
  );
</script>

<p class="a-help">
  {context.t(
    'How much of your machine the assistant may touch when it edits this app. This is per-app, and changing it restarts the app - a running sandbox is never widened in place.',
    "Quelle part de votre machine l'assistant peut toucher lorsqu'il modifie cette application. C'est par application, et le changer redémarre l'application - un bac à sable en cours n'est jamais élargi à chaud.",
    'Wie viel von deinem Rechner der Assistent anfassen darf, wenn er diese App bearbeitet. Das gilt pro App, und eine Änderung startet die App neu - eine laufende Sandbox wird nie im laufenden Betrieb erweitert.',
    'Cuánto de tu equipo puede tocar el asistente cuando edita esta app. Es por app, y cambiarlo reinicia la app: un sandbox en ejecución nunca se amplía sobre la marcha.',
    'このアプリを編集するときに、アシスタントがコンピューターのどこまで触れてよいかを設定します。アプリごとの設定で、変更するとアプリが再起動します（実行中のサンドボックスがその場で広げられることはありません）。',
  )}
</p>
{#if containment}
  {@const activeTitle = levelTitle(context, containment.activeLevel)}
  <h2>{context.t('Sandbox', 'Bac à sable', 'Sandbox', 'Sandbox', 'サンドボックス')}</h2>
  <div class="a-field">
    <span class="a-label"
      >{context.t(
        `Now enforced: ${activeTitle}`,
        `Appliqué actuellement : ${activeTitle}`,
        `Aktuell wirksam: ${activeTitle}`,
        `Ahora en vigor: ${activeTitle}`,
        `現在適用中：${activeTitle}`,
      )}</span>
    <div class="a-status" data-kind={containment.enforcement.kind}>
      {enforcementText(context, containment.enforcement)}
    </div>
  </div>

  <div class="a-field">
    <span class="a-label">{context.t('Level', 'Niveau', 'Stufe', 'Nivel', 'レベル')}</span>
    {#key levelRenderKey}
      {#each containment.levels as lvl}
        <label class="a-radio">
          <input
            type="radio"
            name="ctLevel"
            value={lvl}
            checked={selectedLevel === lvl}
            onchange={() => selectLevel(lvl)} />
          <span
            ><strong>{levelTitle(context, lvl)}</strong>
            {#if lvl === 'extended'}<span class="a-pro-pill">Pro</span>{/if}
            - {levelShort(context, lvl)}</span>
        </label>
      {/each}
    {/key}
    {#if extendedLocked}
      <!-- A saved Extended without Tweakable Pro (src/containment.ts
           enforcedLevel): it runs as Confined; nothing is lost. -->
      <p class="a-help">
        {context.t(
          'Extended is a Tweakable Pro feature. Until Pro is registered, the assistant runs Confined; your shared folders stay saved.',
          "Étendu est une fonctionnalité de Tweakable Pro. Tant que Pro n'est pas enregistré, l'assistant fonctionne en mode Confiné ; vos dossiers partagés restent enregistrés.",
          '„Erweitert“ ist eine Tweakable-Pro-Funktion. Bis Pro registriert ist, läuft der Assistent im Modus „Isoliert“; deine freigegebenen Ordner bleiben gespeichert.',
          'Ampliado es una función de Tweakable Pro. Hasta que Pro esté registrado, el asistente se ejecuta en modo Aislado; tus carpetas compartidas siguen guardadas.',
          '「拡張」はTweakable Proの機能です。Proが登録されるまで、アシスタントは「隔離」で動作します。共有フォルダーは保存されたままです。',
        )}
      </p>
    {/if}
  </div>

  <!-- The READ-ONLY shared folders (Extended). A draft, saved by "Restart to
       apply" like the level (they widen the file cage). Read-only by design: a
       write outside the app folder would skip the review-before-apply step and
       the app's history (no rollback). -->
  {#if selectedLevel === 'extended'}
    <div class="a-field">
      <span class="a-label"
        >{context.t('Shared folders (read-only)', 'Dossiers partagés (lecture seule)', 'Freigegebene Ordner (schreibgeschützt)', 'Carpetas compartidas (de solo lectura)', '共有フォルダー（読み取り専用）')}</span>
      <span class="a-help">
        {context.t(
          'Folders the assistant may READ in addition to this app - for example an existing project you want it to port a feature from. Mention the folder in your message (e.g. "port the export feature from /path/to/project") and it will look there.',
          "Dossiers que l'assistant peut LIRE en plus de cette application - par exemple un projet existant dont vous voulez qu'il porte une fonctionnalité. Mentionnez le dossier dans votre message (p. ex. « porte la fonction d'export depuis /chemin/vers/projet ») et il ira y regarder.",
          'Ordner, die der Assistent zusätzlich zu dieser App LESEN darf - zum Beispiel ein bestehendes Projekt, aus dem er eine Funktion übernehmen soll. Nenne den Ordner in deiner Nachricht (z. B. „portiere die Exportfunktion aus /pfad/zum/projekt“), dann schaut er dort nach.',
          'Carpetas que el asistente puede LEER además de esta app, por ejemplo un proyecto existente del que quieres que traiga una función. Menciona la carpeta en tu mensaje (p. ej., “trae la función de exportar de /path/to/project”) y buscará ahí.',
          'このアプリのほかに、アシスタントが読み取ることのできるフォルダーです（読み取りのみ）。たとえば、機能を移植したい既存のプロジェクトなどです。メッセージでそのフォルダーを指定すると（例：「/path/to/projectからエクスポート機能を移植して」）、アシスタントはそこを参照します。',
        )}
      </span>
      <div class="a-status" data-kind="info">
        {context.t(
          'Read-only: the assistant can list, read and search these folders, but it can never change, add or delete anything in them. Its changes always go into this app, where you review them before they apply. What it reads there is sent to your AI provider, like this app’s own code.',
          "Lecture seule : l'assistant peut lister, lire et chercher dans ces dossiers, mais il ne peut jamais rien y modifier, ajouter ou supprimer. Ses changements vont toujours dans cette application, où vous les examinez avant qu'ils s'appliquent. Ce qu'il y lit est envoyé à votre fournisseur d'IA, comme le code de cette application.",
          'Schreibgeschützt: Der Assistent kann diese Ordner auflisten, lesen und durchsuchen, aber nie etwas darin ändern, hinzufügen oder löschen. Seine Änderungen landen immer in dieser App, wo du sie prüfst, bevor sie übernommen werden. Was er dort liest, wird an deinen KI-Anbieter gesendet, wie der eigene Code dieser App.',
          'De solo lectura: el asistente puede listar, leer y buscar en estas carpetas, pero nunca puede cambiar, añadir ni borrar nada en ellas. Sus cambios siempre van a esta app, donde los revisas antes de que se apliquen. Lo que lee ahí se envía a tu proveedor de IA, igual que el propio código de esta app.',
          '読み取り専用：アシスタントはこれらのフォルダーの一覧表示、読み取り、検索ができますが、中のものを変更、追加、削除することはできません。アシスタントの変更は常にこのアプリに入り、適用される前に確認できます。そこで読んだ内容は、このアプリ自体のコードと同じように、AIプロバイダーに送られます。',
        )}
      </div>
      {#if window.shell?.platform === 'win32'}
        <!-- The Windows cage reaches a folder through a permission set on every
             file in it (src/containment-actions.ts reconcileWinCageGrants):
             once after sharing, once after unsharing. -->
        <span class="a-help">
          {context.t(
            'On Windows, after you share a big folder (for example one with node_modules), the assistant’s first command after the restart can take a little while: Windows gives the assistant’s sandbox read permission on every file in it, once. Stopping sharing takes that permission back the same way.',
            "Sous Windows, après le partage d'un gros dossier (par exemple avec node_modules), la première commande de l'assistant après le redémarrage peut prendre un peu de temps : Windows donne au bac à sable de l'assistant la permission de lecture sur chaque fichier, une seule fois. Arrêter le partage retire cette permission de la même façon.",
            'Unter Windows kann der erste Befehl des Assistenten nach dem Neustart etwas dauern, wenn du einen großen Ordner freigegeben hast (zum Beispiel einen mit node_modules): Windows gibt der Sandbox des Assistenten einmalig Leserechte für jede Datei darin. Das Aufheben der Freigabe entzieht diese Berechtigung auf dieselbe Weise.',
            'En Windows, después de compartir una carpeta grande (por ejemplo, una con node_modules), el primer comando del asistente tras el reinicio puede tardar un poco: Windows da al sandbox del asistente permiso de lectura sobre cada archivo de la carpeta, una sola vez. Dejar de compartirla retira ese permiso de la misma forma.',
            'Windowsでは、大きなフォルダー（たとえばnode_modulesを含むもの）を共有した後、再起動後のアシスタントの最初のコマンドに少し時間がかかることがあります：Windowsがアシスタントのサンドボックスに、その中のすべてのファイルの読み取り権限を1回だけ与えるためです。共有をやめると、同じ方法でその権限が取り消されます。',
          )}
        </span>
      {/if}
      {#if folderDraft.length}
        <ul class="a-hostlist">
          {#each folderDraft as f (f)}
            {@const pr = folderProblems.get(f)}
            <li class="a-host">
              <span>
                <span class="a-host-name">{f}</span>
                {#if pr}<br /><span class="a-host-err">{folderProblemText(context, pr)}</span>{/if}
              </span>
              <button
                class="a-host-x"
                type="button"
                disabled={ctBusy}
                aria-label={context.t('Stop sharing', 'Ne plus partager', 'Freigabe aufheben', 'Dejar de compartir', '共有を停止')}
                title={context.t('Stop sharing', 'Ne plus partager', 'Freigabe aufheben', 'Dejar de compartir', '共有を停止')}
                onclick={() => removeSharedFolder(f)}>×</button>
            </li>
          {/each}
        </ul>
      {:else}
        <span class="a-help"
          >{context.t(
            'No folder shared yet. With none, Extended gives the same access as Confined.',
            "Aucun dossier partagé pour l'instant. Sans dossier, Étendu donne le même accès que Confiné.",
            'Noch kein Ordner freigegeben. Ohne einen gibt „Erweitert“ denselben Zugriff wie „Isoliert“.',
            'Aún no hay ninguna carpeta compartida. Sin ninguna, Ampliado da el mismo acceso que Aislado.',
            'まだ共有フォルダーがありません。共有フォルダーがない場合、「拡張」は「隔離」と同じアクセスになります。',
          )}</span>
      {/if}
      <div class="a-row">
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={folderBusy || ctBusy}
          onclick={addSharedFolder}
          >{context.t('Share a folder…', 'Partager un dossier…', 'Einen Ordner freigeben…', 'Compartir una carpeta…', 'フォルダーを共有…')}</button>
      </div>
    </div>
  {/if}

  {#if selectedLevel === 'unconfined'}
    <div class="a-warn">
      <strong>{context.t('Turning the sandbox off.', 'Désactivation du bac à sable.', 'Die Sandbox wird ausgeschaltet.', 'Desactivando el sandbox.', 'サンドボックスをオフにしています。')}</strong>{gap}{context.t(
        'The assistant will get full access to this machine - it could read, change or delete any file and reach any network, including if a bad instruction slips into what it reads. Only do this if you understand the risk.',
        "L'assistant obtiendra un accès complet à cette machine - il pourrait lire, modifier ou supprimer n'importe quel fichier et atteindre n'importe quel réseau, y compris si une mauvaise instruction se glisse dans ce qu'il lit. Ne faites ceci que si vous comprenez le risque.",
        'Der Assistent erhält vollen Zugriff auf diesen Rechner - er könnte jede Datei lesen, ändern oder löschen und jedes Netzwerk erreichen, auch wenn eine schädliche Anweisung in das gelangt, was er liest. Tu das nur, wenn du das Risiko verstehst.',
        'El asistente tendrá acceso total a este equipo - podría leer, cambiar o eliminar cualquier archivo y acceder a cualquier red, incluso si se cuela una mala instrucción en lo que lee. Haz esto solo si entiendes el riesgo.',
        'アシスタントにこのマシンへのフルアクセスが与えられます：どのファイルでも読み取り、変更、削除でき、どのネットワークにもアクセスできます。読み取る内容に悪意のある指示が紛れ込んだ場合も同様です。リスクを理解している場合にのみ行ってください。',
      )}
      <label class="a-check a-warn-ack">
        <input
          type="checkbox"
          checked={ackUnconfined}
          onchange={(e) => (ackUnconfined = e.currentTarget.checked)} />
        {context.t(
          'I understand and want to turn the sandbox off',
          'Je comprends et je veux désactiver le bac à sable',
          'Ich verstehe und möchte die Sandbox ausschalten',
          'Lo entiendo y quiero desactivar el sandbox',
          '理解したうえでサンドボックスをオフにする',
        )}
      </label>
    </div>
  {/if}

  <!-- The level (and its shared folders) are the choices here NOT applied live
       (they change the file cage, so they need a restart): the apply bar sits
       right under them, not at the bottom of the section, and leaving the
       section while they are pending asks first (guardSection). -->
  {#if ctChanged}
    <div class="a-field a-pending" role="status">
      <strong class="a-pending-title"
        >{context.t('Not applied yet', 'Pas encore appliqué', 'Noch nicht übernommen', 'Aún no aplicado', '未適用')}</strong>
      <span class="a-help">
        {context.t(
          'These changes take effect only after a restart. Until then, the current access stays enforced.',
          "Ces changements ne prennent effet qu'après un redémarrage. D'ici là, l'accès actuel reste appliqué.",
          'Diese Änderungen werden erst nach einem Neustart wirksam. Bis dahin gilt weiterhin der aktuelle Zugriff.',
          'Estos cambios solo surten efecto tras reiniciar. Hasta entonces, se mantiene el acceso actual.',
          'これらの変更は再起動後にのみ有効になります。それまでは現在のアクセス制限が適用されたままです。',
        )}
      </span>
      <div class="a-row">
        <button
          class="a-btn"
          type="button"
          disabled={ctBusy || applyDisabled}
          onclick={applyContainment}>{context.t(
            'Restart to apply',
            'Redémarrer pour appliquer',
            'Zum Übernehmen neu starten',
            'Reiniciar para aplicar',
            '再起動して適用',
          )}</button>
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={ctBusy}
          onclick={cancelContainment}>{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button>
      </div>
    </div>
  {/if}

  <h2>{context.t('Network', 'Réseau', 'Netzwerk', 'Red', 'ネットワーク')}</h2>
  {#if egress}
    {#if egress.running}
      {@const where = `${egress.address?.host}:${egress.address?.port}`}
      {@const hosts = namesList(egress.hosts ?? [])}
      <div class="a-status" data-kind={egress.unconfined ? 'danger' : 'ok'}>
        {egress.unconfined
          ? context.t(
              `Proxy on ${where} - allowed hosts: all hosts (unconfined).`,
              `Proxy sur ${where} - hôtes autorisés : tous les hôtes (non confiné).`,
              `Proxy aktiv auf ${where} - erlaubte Hosts: alle Hosts (nicht isoliert).`,
              `Proxy activado en ${where} - hosts permitidos: todos los hosts (sin aislar).`,
              `プロキシ有効（${where}）、許可されたホスト：すべてのホスト（隔離なし）。`,
            )
          : context.t(
              `Proxy on ${where} - allowed hosts: ${hosts.comma}.`,
              `Proxy sur ${where} - hôtes autorisés : ${hosts.comma}.`,
              `Proxy aktiv auf ${where} - erlaubte Hosts: ${hosts.comma}.`,
              `Proxy activado en ${where} - hosts permitidos: ${hosts.comma}.`,
              `プロキシ有効（${where}）、許可されたホスト：${hosts.ja}。`,
            )}{gap}{egressNote(context, egress)}
      </div>
    {:else}
      <div class="a-status" data-kind="info">{egressNote(context, egress)}</div>
    {/if}
  {/if}

  <!-- UDP-not-contained warning. Shown when a confined run's outbound UDP isn't
       actually blocked: on Linux this happens when the empty-netns egress
       bridge couldn't start (e.g. no usable user namespace), so the Run tool
       fell back to the TCP-only Landlock cage. TCP + HTTP stay caged by the
       egress allow-list; only connectionless UDP leaks.
       Not in terminal mode (Claude Code / Codex, no Run tool there): its own
       note follows. -->
  {#if net.info && !net.info.udpContained && !terminalMode}
    <div class="a-field">
      <div class="a-status" data-kind="warn">
        {context.t(
          'Outbound UDP is not blocked on this machine: the network bridge that fully confines the sandboxed Run tool couldn’t start, so it fell back to a TCP-only cage.',
          'L’UDP sortant n’est pas bloqué sur cette machine : le pont réseau qui confine entièrement l’outil Run n’a pas pu démarrer, il est donc retombé sur une cage limitée au TCP.',
          'Ausgehendes UDP wird auf diesem Rechner nicht blockiert: Die Netzwerkbrücke, die das isolierte Run-Werkzeug vollständig abschottet, konnte nicht starten, daher wird ein reiner TCP-Käfig verwendet.',
          'El UDP saliente no está bloqueado en este equipo: el puente de red que aísla por completo la herramienta Run del sandbox no pudo iniciarse, así que se recurrió a una jaula solo TCP.',
          'このマシンでは送信UDPがブロックされていません：サンドボックス内のRunツールを完全に隔離するネットワークブリッジを起動できなかったため、TCPのみのケージに切り替えました。',
        )}
      </div>
      <span class="a-help">
        {context.t(
          'TCP and HTTP(S) are still restricted to the egress allow-list, and the file sandbox is unaffected - only connectionless UDP (e.g. DNS) can leave. This is an environment limitation (an unusable user namespace), not an app change.',
          'Le TCP et le HTTP(S) restent limités à la liste d’autorisation, et le bac à sable des fichiers n’est pas affecté - seul l’UDP sans connexion (p. ex. DNS) peut sortir. C’est une limite de l’environnement (espace de noms utilisateur inutilisable), pas un changement d’application.',
          'TCP und HTTP(S) bleiben auf die Egress-Zulassungsliste beschränkt, und die Datei-Sandbox ist nicht betroffen - nur verbindungsloses UDP (z. B. DNS) kann nach außen. Das ist eine Einschränkung der Umgebung (ein unbrauchbarer User-Namespace), keine Änderung an der App.',
          'TCP y HTTP(S) siguen limitados a la lista de salida permitida, y el sandbox de archivos no se ve afectado - solo puede salir UDP sin conexión (p. ej., DNS). Es una limitación del entorno (un espacio de nombres de usuario inutilizable), no un cambio de la app.',
          'TCPとHTTP(S)は引き続き外部通信の許可リストに制限され、ファイルのサンドボックスにも影響はありません：外に出られるのはコネクションレスのUDP（例：DNS）だけです。これは環境の制限（使用できないユーザー名前空間）によるもので、アプリの変更ではありません。',
        )}
      </span>
    </div>
  {/if}

  <!-- The same for the terminal agent (Claude Code / Codex): its own empty
       network namespace needs unprivileged user namespaces; without them it
       runs in the Landlock-only fallback - TCP denied except the broker's port,
       UDP open. Shown only here, never as a titlebar pill. -->
  {#if terminalMode && net.info && !net.info.agentCliUdpContained && selectedLevel !== 'unconfined'}
    <div class="a-field a-cc-udp-note">
      <div class="a-status" data-kind="warn">
        {context.t(
          `${terminalAgentName}’s network is only partly sandboxed on this computer: outbound UDP is not blocked.`,
          `Le réseau ${frOf(terminalAgentName)} n’est que partiellement isolé sur cet ordinateur : l’UDP sortant n’est pas bloqué.`,
          `Das Netzwerk von ${terminalAgentName} ist auf diesem Computer nur teilweise isoliert: Ausgehendes UDP wird nicht blockiert.`,
          `La red de ${terminalAgentName} solo está parcialmente aislada en este equipo: el UDP saliente no se bloquea.`,
          `このコンピューターでは${terminalAgentName}のネットワークは一部しかサンドボックス化されていません：送信UDPはブロックされません。`,
        )}
      </div>
      <span class="a-help">
        {context.t(
          `Its full network sandbox runs it in an empty network namespace, which needs unprivileged user namespaces - this system does not allow them (Ubuntu 23.10 and later block them for programs without an AppArmor profile). ${terminalAgentName} then runs in a TCP-only sandbox: TCP can only reach one port (the egress broker’s), so HTTP(S) still goes through the allow-list, and your files stay confined, but connectionless UDP (e.g. DNS) can leave.`,
          `Son isolation réseau complète le place dans un espace de noms réseau vide, ce qui exige les espaces de noms utilisateur non privilégiés - ce système ne les permet pas (Ubuntu 23.10 et suivants les bloquent pour les programmes sans profil AppArmor). ${terminalAgentName} tourne alors dans un bac à sable limité au TCP : le TCP ne peut joindre qu’un port (celui du relais de sortie), donc le HTTP(S) passe toujours par la liste d’autorisation, et vos fichiers restent confinés, mais l’UDP sans connexion (p. ex. DNS) peut sortir.`,
          `Seine vollständige Netzwerk-Sandbox führt es in einem leeren Netzwerk-Namespace aus, was unprivilegierte User-Namespaces erfordert - dieses System erlaubt sie nicht (Ubuntu 23.10 und neuer blockiert sie für Programme ohne AppArmor-Profil). ${terminalAgentName} läuft dann in einer reinen TCP-Sandbox: TCP kann nur einen Port erreichen (den des Egress-Brokers), daher läuft HTTP(S) weiterhin über die Zulassungsliste und deine Dateien bleiben isoliert, aber verbindungsloses UDP (z. B. DNS) kann nach außen gelangen.`,
          `Su sandbox de red completo lo ejecuta en un espacio de nombres de red vacío, que necesita espacios de nombres de usuario sin privilegios, y este sistema no los permite (Ubuntu 23.10 y posteriores los bloquean para los programas sin perfil de AppArmor). Entonces ${terminalAgentName} se ejecuta en un sandbox solo TCP: TCP solo puede llegar a un puerto (el del broker de salida), así que HTTP(S) sigue pasando por la lista de salida permitida y tus archivos siguen aislados, pero el UDP sin conexión (p. ej., DNS) puede salir.`,
          `完全なネットワークサンドボックスは空のネットワーク名前空間で実行するため、非特権ユーザー名前空間が必要ですが、このシステムでは許可されていません（Ubuntu 23.10以降は、AppArmorプロファイルのないプログラムに対してこれをブロックします）。そのため${terminalAgentName}はTCPのみのサンドボックスで実行されます：TCPは1つのポート（外部通信ブローカーのポート）にしか到達できないため、HTTP(S)は引き続き許可リストを通り、ファイルも隔離されたままですが、コネクションレスのUDP（DNSなど）は外部に出る可能性があります。`,
        )}
      </span>
    </div>
  {/if}

  <!-- Local-sockets warning (Linux, Landlock ABI < 9): the kernel cannot stop a
       caged agent from connecting to the user's own unix sockets. A known
       residual, not a mode - nothing to approve. -->
  {#if net.info && !net.info.localSocketsContained && selectedLevel !== 'unconfined'}
    <div class="a-field a-sockets-note">
      <div class="a-status" data-kind="warn">
        {terminalMode
          ? context.t(
              `This kernel cannot stop ${terminalAgentName}, though sandboxed, from talking to local services on this computer (your desktop session bus, SSH agent, display server).`,
              `Ce noyau ne peut pas empêcher ${terminalAgentName}, bien qu’isolé, de communiquer avec les services locaux de cet ordinateur (bus de session du bureau, agent SSH, serveur d’affichage).`,
              `Dieser Kernel kann ${terminalAgentName} trotz Sandbox nicht daran hindern, mit lokalen Diensten auf diesem Computer zu kommunizieren (dem Sitzungsbus deines Desktops, dem SSH-Agenten, dem Display-Server).`,
              `Este kernel no puede impedir que ${terminalAgentName}, aunque esté en el sandbox, se comunique con servicios locales de este equipo (el bus de sesión de tu escritorio, el agente SSH, el servidor gráfico).`,
              `このカーネルでは、${terminalAgentName}がサンドボックス化されていても、このコンピューター上のローカルサービス（デスクトップのセッションバス、SSHエージェント、ディスプレイサーバー）と通信するのを防げません。`,
            )
          : context.t(
              'This kernel cannot stop the sandboxed assistant from talking to local services on this computer (your desktop session bus, SSH agent, display server).',
              'Ce noyau ne peut pas empêcher l’assistant isolé de communiquer avec les services locaux de cet ordinateur (bus de session du bureau, agent SSH, serveur d’affichage).',
              'Dieser Kernel kann den Assistenten in der Sandbox nicht daran hindern, mit lokalen Diensten auf diesem Computer zu kommunizieren (dem Sitzungsbus deines Desktops, dem SSH-Agenten, dem Display-Server).',
              'Este kernel no puede impedir que el asistente, aunque esté en el sandbox, se comunique con servicios locales de este equipo (el bus de sesión de tu escritorio, el agente SSH, el servidor gráfico).',
              'このカーネルでは、サンドボックス化されたアシスタントがこのコンピューター上のローカルサービス（デスクトップのセッションバス、SSHエージェント、ディスプレイサーバー）と通信するのを防げません。',
            )}
      </div>
      <span class="a-help">
        {context.t(
          'Your files and the network stay confined. A newer Linux kernel (Landlock ABI 9) closes this gap.',
          'Vos fichiers et le réseau restent confinés. Un noyau Linux plus récent (Landlock ABI 9) comble cette lacune.',
          'Deine Dateien und das Netzwerk bleiben isoliert. Ein neuerer Linux-Kernel (Landlock ABI 9) schließt diese Lücke.',
          'Tus archivos y la red siguen aislados. Un kernel de Linux más reciente (Landlock ABI 9) cierra esta brecha.',
          'ファイルとネットワークは隔離されたままです。より新しいLinuxカーネル（Landlock ABI 9）でこの抜け穴は塞がれます。',
        )}{net.info.abi != null
          ? context.t(` (this kernel: ABI ${net.info.abi})`, ` (ce noyau : ABI ${net.info.abi})`, ` (dieser Kernel: ABI ${net.info.abi})`, ` (este kernel: ABI ${net.info.abi})`, `（このカーネル：ABI ${net.info.abi}）`)
          : ''}
      </span>
    </div>
  {/if}

  <!-- Kernel-too-old-to-confine-network warning + the per-app approval. Only
       shown when the machine can't confine the agent's network (Landlock ABI <
       4). Off = the safe "no network" mode (or "run disabled" when even that
       can't be enforced); on = unconfined. -->
  {#if net.info && !net.info.confinable}
    {@const mechanism = `${net.info.mechanism}${net.info.abi != null ? ` ABI ${net.info.abi}` : ''}`}
    <div class="a-field">
      <div class="a-status" data-kind={net.info.mode === 'open' ? 'danger' : 'info'}>
        {context.t(
          `This computer’s kernel is too old to confine the assistant’s network (${mechanism}, needs Linux 6.7+).`,
          `Le noyau de cet ordinateur est trop ancien pour confiner le réseau de l’assistant (${mechanism}, nécessite Linux 6.7+).`,
          `Der Kernel dieses Computers ist zu alt, um das Netzwerk des Assistenten zu isolieren (${mechanism}, benötigt Linux 6.7+).`,
          `El kernel de este equipo es demasiado antiguo para aislar la red del asistente (${mechanism}, necesita Linux 6.7+).`,
          `このコンピューターのカーネルは古すぎて、アシスタントのネットワークを隔離できません（${mechanism}、Linux 6.7以降が必要）。`,
        )}{gap}{net.info.approved
          ? context.t(
              'Unconfined network is ALLOWED for this app: the sandboxed Run tool can reach any host.',
              'Le réseau non confiné est AUTORISÉ pour cette application : l’outil Run peut joindre n’importe quel hôte.',
              'Nicht isoliertes Netzwerk ist für diese App ERLAUBT: Das Run-Werkzeug in der Sandbox kann jeden Host erreichen.',
              'La red sin aislar está PERMITIDA para esta app: la herramienta Run del sandbox puede acceder a cualquier host.',
              'このアプリでは隔離なしのネットワークが許可されています：サンドボックス化されたRunツールはどのホストにもアクセスできます。',
            )
          : net.info.canOfferNoNetwork
            ? context.t(
                'To keep you safe, the sandboxed Run tool currently has NO network (it can still edit files and run local commands).',
                'Pour vous protéger, l’outil Run n’a actuellement AUCUN réseau (il peut toujours modifier des fichiers et exécuter des commandes locales).',
                'Zu deiner Sicherheit hat das Run-Werkzeug in der Sandbox derzeit KEIN Netzwerk (es kann weiterhin Dateien bearbeiten und lokale Befehle ausführen).',
                'Para protegerte, la herramienta Run del sandbox NO tiene red por ahora (aún puede editar archivos y ejecutar comandos locales).',
                '安全のため、サンドボックス化されたRunツールは現在ネットワークを一切使えません（ファイルの編集やローカルコマンドの実行は引き続き可能です）。',
              )
            : context.t(
                'The sandboxed Run tool is disabled here (this system can’t cut its network either).',
                'L’outil Run est désactivé ici (ce système ne peut pas non plus couper son réseau).',
                'Das Run-Werkzeug in der Sandbox ist hier deaktiviert (dieses System kann auch sein Netzwerk nicht trennen).',
                'La herramienta Run del sandbox está desactivada aquí (este sistema tampoco puede cortar su red).',
                'サンドボックス化されたRunツールはここでは無効です（このシステムではそのネットワークを遮断することもできません）。',
              )}
      </div>
      <label class="a-check">
        <input
          type="checkbox"
          checked={net.info.approved}
          disabled={netBusy}
          onchange={(e) => setNetApproval(e.currentTarget.checked)} />
        {context.t(
          'Allow unconfined network for this app’s Run tool (I accept the risk)',
          'Autoriser le réseau non confiné pour l’outil Run de cette application (j’accepte le risque)',
          'Nicht isolierten Netzwerkzugriff für das Run-Werkzeug dieser App erlauben (ich akzeptiere das Risiko)',
          'Permitir red sin aislar para la herramienta Run de esta app (acepto el riesgo)',
          'このアプリのRunツールに隔離なしのネットワークを許可（リスクを承知しています）',
        )}
      </label>
      <span class="a-help">
        {context.t(
          'On a newer kernel (Linux 6.7+) the network is confined automatically and this choice isn’t needed. The file sandbox stays on either way - the assistant can still only touch this app folder.',
          'Sur un noyau plus récent (Linux 6.7+), le réseau est confiné automatiquement et ce choix est inutile. Le bac à sable des fichiers reste actif dans tous les cas - l’assistant ne peut toucher que ce dossier d’application.',
          'Auf einem neueren Kernel (Linux 6.7+) wird das Netzwerk automatisch isoliert, und diese Auswahl ist nicht nötig. Die Datei-Sandbox bleibt in jedem Fall aktiv - der Assistent kann weiterhin nur diesen App-Ordner bearbeiten.',
          'Con un kernel más reciente (Linux 6.7+), la red se aísla automáticamente y esta opción no es necesaria. El sandbox de archivos sigue activo en ambos casos - el asistente solo puede tocar la carpeta de esta app.',
          '新しいカーネル（Linux 6.7以降）ではネットワークが自動的に隔離されるため、この選択は不要です。ファイルのサンドボックスはどちらの場合も有効なままで、アシスタントが触れられるのは引き続きこのアプリフォルダーだけです。',
        )}
      </span>
      {#if net.info.approved}
        <div class="a-warn">
          {context.t(
            'With this on, the Run tool (npm, node, ...) can reach ANY host directly - the egress allow-list and the local/metadata blocks do NOT apply. Only the file sandbox still limits it to this app folder.',
            'Avec cette option, l’outil Run (npm, node, ...) peut joindre N’IMPORTE QUEL hôte directement - la liste d’autorisation et les blocages locaux/métadonnées ne s’appliquent PAS. Seul le bac à sable des fichiers le limite encore à ce dossier d’application.',
            'Ist dies aktiv, kann das Run-Werkzeug (npm, node, ...) JEDEN Host direkt erreichen - die Egress-Zulassungsliste und die Sperren für lokale Adressen/Metadaten gelten NICHT. Nur die Datei-Sandbox beschränkt es noch auf diesen App-Ordner.',
            'Con esto activado, la herramienta Run (npm, node, ...) puede acceder a CUALQUIER host directamente - la lista de salida permitida y los bloqueos de local/metadatos NO se aplican. Solo el sandbox de archivos sigue limitándola a la carpeta de esta app.',
            'これをオンにすると、Runツール（npm、nodeなど）はどのホストにも直接アクセスできます：外部通信の許可リストやローカル/メタデータのブロックは適用されません。ファイルのサンドボックスだけが、引き続きこのアプリフォルダーに制限します。',
          )}
        </div>
      {/if}
    </div>
  {/if}

  <!-- Per-host allow-list: let the user permit specific sites (or a *.domain
       wildcard) WITHOUT opening every host. A network relaxation orthogonal to
       the file cage, stored in the core-owned config (never the app db),
       shell-gated, applied LIVE (no restart). Hidden at Unconfined (already
       unrestricted). -->
  {#if selectedLevel !== 'unconfined'}
    <div class="a-field">
      <span class="a-label">{context.t('Allowed hosts', 'Hôtes autorisés', 'Erlaubte Hosts', 'Hosts permitidos', '許可されたホスト')}</span>
      <span class="a-help">
        {context.t(
          'Sites the assistant may reach in addition to the package registry, while the file sandbox stays on. Changes here apply right away - no restart. Enter a host like example.com, or *.example.com to allow every subdomain.',
          "Sites que l'assistant peut atteindre en plus du registre de paquets, le bac à sable des fichiers restant actif. Les changements ici s'appliquent immédiatement - sans redémarrage. Entrez un hôte comme example.com, ou *.example.com pour autoriser tous les sous-domaines.",
          'Websites, die der Assistent zusätzlich zur Paket-Registry erreichen darf, während die Datei-Sandbox aktiv bleibt. Änderungen hier gelten sofort - kein Neustart. Gib einen Host wie example.com ein, oder *.example.com, um alle Subdomains zuzulassen.',
          'Sitios a los que el asistente puede acceder además del registro de paquetes, mientras el sandbox de archivos sigue activo. Los cambios aquí se aplican al instante - sin reiniciar. Escribe un host como example.com, o *.example.com para permitir todos los subdominios.',
          'ファイルのサンドボックスを有効にしたまま、パッケージレジストリに加えてアシスタントがアクセスできるサイトです。ここでの変更はすぐに適用されます：再起動は不要です。example.comのようなホストを入力するか、すべてのサブドメインを許可するには*.example.comと入力してください。',
        )}
      </span>

      {#if networkAllowAll}
        <span class="a-help">
          {context.t(
            'Every host is already allowed below, so this list has no effect. Turn off "Allow all network requests" to restrict the assistant to specific hosts.',
            "Tous les hôtes sont déjà autorisés ci-dessous, cette liste est donc sans effet. Désactivez « Autoriser toutes les requêtes réseau » pour limiter l'assistant à des hôtes précis.",
            'Unten sind bereits alle Hosts erlaubt, daher hat diese Liste keine Wirkung. Schalte „Alle Netzwerkanfragen erlauben“ aus, um den Assistenten auf bestimmte Hosts zu beschränken.',
            'Todos los hosts ya están permitidos más abajo, así que esta lista no tiene efecto. Desactiva “Permitir todas las solicitudes de red” para limitar al asistente a hosts concretos.',
            '下ですでにすべてのホストが許可されているため、このリストは効果がありません。アシスタントを特定のホストに制限するには、「すべてのネットワークリクエストを許可」をオフにしてください。',
          )}
        </span>
      {:else}
        {#if allowedHosts.length}
          <ul class="a-hostlist">
            {#each allowedHosts as h (h)}
              <li class="a-host">
                <span class="a-host-name">{h}</span>
                <button
                  class="a-host-x"
                  type="button"
                  disabled={hostBusy}
                  aria-label={context.t('Remove', 'Retirer', 'Entfernen', 'Quitar', '削除')}
                  title={context.t('Remove', 'Retirer', 'Entfernen', 'Quitar', '削除')}
                  onclick={() => removeHost(h)}>×</button>
              </li>
            {/each}
          </ul>
        {:else}
          <span class="a-help"
            >{context.t(
              'No extra hosts allowed yet.',
              'Aucun hôte supplémentaire autorisé pour le moment.',
              'Noch keine zusätzlichen Hosts erlaubt.',
              'Aún no se permite ningún host adicional.',
              '追加で許可されたホストはまだありません。',
            )}</span>
        {/if}

        <div class="a-row">
          <input
            class="a-input a-grow"
            type="text"
            spellcheck="false"
            autocomplete="off"
            placeholder="example.com"
            value={hostDraft}
            disabled={hostBusy}
            oninput={(e) => (hostDraft = e.currentTarget.value)}
            onkeydown={(e) => {
              // A key that confirms an IME composition (Japanese) is not a submit.
              if (e.isComposing) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                addHost();
              }
            }} />
          <button
            class="a-btn"
            type="button"
            disabled={hostBusy || !hostToAdd || allowedHosts.includes(hostToAdd)}
            onclick={() => addHost()}>{context.t('Add', 'Ajouter', 'Hinzufügen', 'Añadir', '追加')}</button>
        </div>

        {#if hostError}
          <span class="a-help a-host-err">{hostError}</span>
        {:else if hostToAdd}
          <span class="a-help">
            {#each labelParts(
              context.t(
                'Will allow {host}.',
                'Autorisera {host}.',
                'Zugelassen wird {host}.',
                'Permitirá {host}.',
                '{host}を許可します。',
              ),
            ) as part, i (i)}
              {#if part.slot}<strong>{hostToAdd}</strong>{:else}{part.text}{/if}
            {/each}
            {#if hostWildcard && !allowedHosts.includes(hostWildcard)}
              {#if hostWwwExample}
                {#each labelParts(
                  context.t(
                    'Subdomains such as {example} are NOT included (a bare domain often redirects to www).',
                    'Les sous-domaines comme {example} ne sont PAS inclus (un domaine nu redirige souvent vers www).',
                    'Subdomains wie {example} sind NICHT enthalten (eine reine Domain leitet oft auf www um).',
                    'Los subdominios como {example} NO se incluyen (un dominio sin www suele redirigir a www).',
                    '{example}のようなサブドメインは含まれません（ドメイン名だけの場合、wwwにリダイレクトされることがよくあります）。',
                  ),
                ) as part, i (i)}
                  {#if part.slot}<strong>{hostWwwExample}</strong>{:else}{part.text}{/if}
                {/each}
              {/if}
              <button
                class="a-btn a-btn-ghost a-host-wild"
                type="button"
                disabled={hostBusy}
                onclick={() => addHost(hostWildcard)}
                >{context.t(
                  `Also allow all subdomains: ${hostWildcard}`,
                  `Autoriser aussi tous les sous-domaines : ${hostWildcard}`,
                  `Auch alle Subdomains erlauben: ${hostWildcard}`,
                  `Permitir también todos los subdominios: ${hostWildcard}`,
                  `すべてのサブドメインも許可：${hostWildcard}`,
                )}</button>
            {/if}
          </span>
        {/if}
      {/if}
    </div>
  {/if}

  <!-- Network allow-all: opens the egress allow-list to every host WITHOUT
       lifting the file cage. Applied live (no restart), like the per-host list.
       Ignored at Unconfined (already unrestricted). -->
  {#if selectedLevel !== 'unconfined'}
    <div class="a-field">
      <label class="a-check">
        <input
          type="checkbox"
          checked={networkAllowAll}
          disabled={netAllBusy}
          onchange={(e) => setNetworkAll(e.currentTarget.checked)} />
        {context.t(
          'Allow all network requests (HTTP/HTTPS)',
          'Autoriser toutes les requêtes réseau (HTTP/HTTPS)',
          'Alle Netzwerkanfragen erlauben (HTTP/HTTPS)',
          'Permitir todas las solicitudes de red (HTTP/HTTPS)',
          'すべてのネットワークリクエストを許可（HTTP/HTTPS）',
        )}
      </label>
      <span class="a-help">
        {context.t(
          'Lets the assistant reach any website on any port (to install packages, fetch components or check a stream from any host), while KEEPING the file sandbox on - it still can only touch this app folder. Local/loopback/LAN addresses and the mail ports (25, 465, 587) stay blocked. Applies immediately, no restart.',
          "Permet à l'assistant d'atteindre n'importe quel site web sur n'importe quel port (pour installer des paquets, récupérer des composants ou vérifier un flux depuis n'importe quel hôte), tout en GARDANT le bac à sable des fichiers actif - il ne peut toujours toucher que ce dossier d'application. Les adresses locales/loopback/réseau local et les ports de courriel (25, 465, 587) restent bloqués. S'applique immédiatement, sans redémarrage.",
          'Erlaubt dem Assistenten, jede Website auf jedem Port zu erreichen (um Pakete zu installieren, Komponenten abzurufen oder einen Stream von einem beliebigen Host zu prüfen), während die Datei-Sandbox AKTIV BLEIBT - er kann weiterhin nur diesen App-Ordner berühren. Lokale/Loopback-/LAN-Adressen und die Mail-Ports (25, 465, 587) bleiben gesperrt. Gilt sofort, ohne Neustart.',
          'Permite que el asistente llegue a cualquier sitio web en cualquier puerto (para instalar paquetes, obtener componentes o comprobar un stream de cualquier host), MANTENIENDO activado el sandbox de archivos: sigue pudiendo tocar solo la carpeta de esta app. Las direcciones locales/loopback/LAN y los puertos de correo (25, 465, 587) siguen bloqueados. Se aplica de inmediato, sin reiniciar.',
          'ファイルのサンドボックスはオンのまま、アシスタントが任意のポートで任意のWebサイトにアクセスできるようにします（パッケージのインストール、コンポーネントの取得、任意のホストのストリームの確認のため）。アシスタントが触れられるのは引き続きこのアプリフォルダーだけです。ローカル/ループバック/LANのアドレスとメールのポート（25、465、587）はブロックされたままです。再起動なしで、すぐに適用されます。',
        )}
      </span>
      {#if networkAllowAll}
        <div class="a-warn">
          {context.t(
            'Heads up: with all hosts allowed, a bad instruction that slips into what the assistant reads could send this app’s files to any site. The file sandbox still blocks access outside this app folder.',
            "Attention : avec tous les hôtes autorisés, une mauvaise instruction glissée dans ce que lit l'assistant pourrait envoyer les fichiers de cette application vers n'importe quel site. Le bac à sable des fichiers bloque toujours l'accès hors de ce dossier d'application.",
            'Achtung: Wenn alle Hosts erlaubt sind, könnte eine schädliche Anweisung, die in das gelangt, was der Assistent liest, die Dateien dieser App an jede beliebige Website senden. Die Datei-Sandbox blockiert weiterhin den Zugriff außerhalb dieses App-Ordners.',
            'Atención: con todos los hosts permitidos, una instrucción maliciosa que se cuele en lo que lee el asistente podría enviar los archivos de esta app a cualquier sitio. El sandbox de archivos sigue bloqueando el acceso fuera de la carpeta de esta app.',
            '注意：すべてのホストを許可すると、アシスタントが読む内容に紛れ込んだ悪意のある指示によって、このアプリのファイルが任意のサイトに送信される可能性があります。ファイルのサンドボックスは引き続き、このアプリフォルダー外へのアクセスをブロックします。',
          )}
        </div>
        <span class="a-help a-net-guard" data-held={egress?.held ? 'true' : 'false'}>
          {networkGuardNote(context, !!egress?.held)}
        </span>
      {/if}
    </div>
  {/if}

  <!-- web_fetch User-Agent: what the assistant's web_fetch tool sends as its
       UA.
       Blank = the built-in browser-like default (shown as the placeholder).
       Applies to the next fetch, no restart - so it lives outside the ctChanged
       block. -->
  <div class="a-field">
    <span class="a-label"
      >{context.t('Web fetch user-agent', 'User-agent des requêtes web', 'User-Agent für Webabrufe', 'User-agent de las solicitudes web', 'Web取得のユーザーエージェント')}</span>
    <input
      class="a-input"
      type="text"
      spellcheck="false"
      autocomplete="off"
      placeholder={panel.config?.webFetchUADefault ?? ''}
      value={uaDraft}
      oninput={(e) => (uaDraft = e.currentTarget.value)}
      onchange={(e) => setWebFetchUA(e.currentTarget.value)} />
    <span class="a-help"
      >{context.t(
        'The User-Agent header the assistant sends when it fetches a web page. Leave blank to use a browser-like default (shown above); set it only if a site needs a specific one. Applies to the next fetch.',
        "L'en-tête User-Agent que l'assistant envoie lorsqu'il récupère une page web. Laissez vide pour utiliser une valeur par défaut de type navigateur (affichée ci-dessus) ; ne le définissez que si un site en exige un précis. S'applique à la prochaine requête.",
        'Der User-Agent-Header, den der Assistent beim Abrufen einer Webseite sendet. Lass das Feld leer, um einen browserähnlichen Standardwert (oben angezeigt) zu verwenden; setze ihn nur, wenn eine Website einen bestimmten verlangt. Gilt ab dem nächsten Abruf.',
        'El encabezado User-Agent que envía el asistente cuando obtiene una página web. Déjalo vacío para usar un valor predeterminado de tipo navegador (mostrado arriba); indícalo solo si un sitio necesita uno concreto. Se aplica a la próxima solicitud.',
        'アシスタントがWebページを取得するときに送るUser-Agentヘッダーです。空欄にすると、ブラウザーに似た既定値（上に表示）を使います。特定のものが必要なサイトの場合にのみ設定してください。次回の取得から適用されます。',
      )}</span>
    {#if uaDraft.trim()}
      <button class="a-btn a-btn-ghost" type="button" onclick={() => setWebFetchUA('')}
        >{context.t('Reset to default', 'Réinitialiser par défaut', 'Auf Standard zurücksetzen', 'Restablecer', '既定に戻す')}</button>
    {/if}
  </div>

  <!-- The app's data: outside the app folder, so outside the assistant's reach
       (app-data-dir.ts). It asks for what it needs (a data request), and the
       user decides each time - unless they let its requests pass here
       (data-access.ts). A COPY of the data also reaches it through its own test
       copy of the app, asked each time unless that is on. Saved at once (no
       restart). -->
  <h2>{context.t('Your data', 'Vos données', 'Deine Daten', 'Tus datos', 'データ')}</h2>
  <p class="a-help">
    {containment.activeLevel === 'unconfined'
      ? context.t(
          "The sandbox is off for this app: the assistant can reach everything on this computer, this app's data included.",
          "Le bac à sable est désactivé pour cette application : l'assistant peut accéder à tout sur cet ordinateur, y compris aux données de cette application.",
          'Die Sandbox ist für diese App ausgeschaltet: Der Assistent kann auf alles auf diesem Computer zugreifen, auch auf die Daten dieser App.',
          'El sandbox está desactivado para esta app: el asistente puede acceder a todo lo que hay en este equipo, incluidos los datos de esta app.',
          'このアプリのサンドボックスはオフです：アシスタントはこのコンピューター上のすべて（このアプリのデータを含む）にアクセスできます。',
        )
      : context.t(
          "An app is two things: its code, which the assistant reshapes, and your data - what you entered in the app, kept in the app's database. This section is about the second. The assistant cannot open that database: it works on the code only. When it needs to see or change some of your data, it asks, and you choose below what happens then. To try a fix, it can start its own test copy of the app, which starts with an empty database.",
          "Une application, c'est deux choses : son code, que l'assistant remodèle, et vos données - ce que vous avez saisi dans l'application, gardé dans la base de données de l'application. Cette section concerne les secondes. L'assistant ne peut pas ouvrir cette base de données : il travaille seulement sur le code. Quand il a besoin de voir ou de modifier une partie de vos données, il le demande, et vous choisissez ci-dessous ce qui se passe alors. Pour essayer une correction, il peut lancer sa propre copie d'essai de l'application, qui démarre avec une base de données vide.",
          'Eine App besteht aus zwei Dingen: ihrem Code, den der Assistent umgestaltet, und deinen Daten - dem, was du in die App eingegeben hast, gespeichert in der Datenbank der App. In diesem Abschnitt geht es um Letztere. Der Assistent kann diese Datenbank nicht öffnen: Er arbeitet nur am Code. Wenn er einige deiner Daten sehen oder ändern muss, fragt er, und du wählst unten, was dann passiert. Um eine Korrektur auszuprobieren, kann er seine eigene Testkopie der App starten, die mit einer leeren Datenbank beginnt.',
          'Una app tiene dos partes: su código, que el asistente transforma, y tus datos - lo que introdujiste en la app, guardado en la base de datos de la app. Esta sección trata de lo segundo. El asistente no puede abrir esa base de datos: solo trabaja con el código. Cuando necesita ver o cambiar algunos de tus datos, pregunta, y tú eliges abajo qué pasa entonces. Para probar una corrección, puede iniciar su propia copia de prueba de la app, que empieza con una base de datos vacía.',
          'アプリは2つのものでできています。アシスタントが作り変えるコードと、データ（アプリに入力したもので、アプリのデータベースに保存されています）です。このセクションは後者についてです。アシスタントはそのデータベースを開けず、扱うのはコードだけです。データの一部を見たり変更したりする必要があるときは確認を求めます。そのときどうするかを下で選べます。修正を試すために、アシスタントはアプリの専用テスト用コピーを起動できます。このコピーは空のデータベースで始まります。',
        )}
  </p>
  <div class="a-field" role="radiogroup" aria-labelledby="a-data-access-label">
    <span class="a-label" id="a-data-access-label">
      {context.t(
        'When the assistant asks to see or change your data',
        "Quand l'assistant demande à voir ou à modifier vos données",
        'Wenn der Assistent deine Daten sehen oder ändern möchte',
        'Cuando el asistente pide ver o cambiar tus datos',
        'アシスタントがデータの表示や変更を求めたとき',
      )}
    </span>
    <label class="a-radio">
      <input
        type="radio"
        name="dataAccess"
        value="ask"
        checked={dataAccess === 'ask'}
        onchange={() => setDataAccess('ask')} />
      <span>
        <strong>{context.t('Ask me every time', 'Me demander chaque fois', 'Jedes Mal fragen', 'Preguntarme cada vez', '毎回確認する')}</strong>{optionSep(context)}{context.t(
          'the default: you see each request first, the rows it would read or the change it would make, and you decide.',
          "le choix par défaut : vous voyez d'abord chaque demande, les lignes qu'il lirait ou la modification qu'il ferait, et vous décidez.",
          'die Standardeinstellung: Du siehst jede Anfrage zuerst - die Zeilen, die er lesen, oder die Änderung, die er vornehmen würde - und entscheidest.',
          'la opción por defecto: ves primero cada solicitud, las filas que leería o el cambio que haría, y tú decides.',
          '既定：各リクエスト（読み取る行や加える変更）を先に確認して、判断します。',
        )}
      </span>
    </label>
    <label class="a-radio">
      <input
        type="radio"
        name="dataAccess"
        value="read"
        checked={dataAccess === 'read'}
        onchange={() => setDataAccess('read')} />
      <span>
        <strong>
          {context.t('Let it read without asking', 'Le laisser lire sans demander', 'Lesen ohne Nachfrage erlauben', 'Dejar que lea sin preguntar', '確認なしで読み取りを許可')}
        </strong>{optionSep(context)}{context.t(
          'it gets the rows it asks for at once. What it reads goes to the AI service you use. A change still waits for you.',
          "il reçoit tout de suite les lignes qu'il demande. Ce qu'il lit est envoyé au service d'IA que vous utilisez. Une modification vous attend encore.",
          'er erhält die angefragten Zeilen sofort. Was er liest, geht an den KI-Dienst, den du nutzt. Eine Änderung wartet weiterhin auf dich.',
          'recibe al instante las filas que pide. Lo que lee va al servicio de IA que usas. Un cambio sigue esperándote.',
          '要求した行をすぐに受け取ります。読み取った内容は使用中のAIサービスに送られます。変更は引き続き確認を待ちます。',
        )}
      </span>
    </label>
    <label class="a-radio">
      <input
        type="radio"
        name="dataAccess"
        value="all"
        checked={dataAccess === 'all'}
        onchange={() => setDataAccess('all')} />
      <span>
        <strong>
          {context.t(
            'Let it read and change without asking',
            'Le laisser lire et modifier sans demander',
            'Lesen und Ändern ohne Nachfrage erlauben',
            'Dejar que lea y cambie sin preguntar',
            '確認なしで読み取りと変更を許可',
          )}
        </strong>{optionSep(context)}{context.t(
          'its changes run at once too: rows added, changed and deleted. Your data is saved before each change; you are told afterwards, and you can undo.',
          'ses modifications sont exécutées tout de suite aussi : des lignes ajoutées, modifiées et supprimées. Vos données sont sauvegardées avant chaque modification ; on vous le dit ensuite, et vous pouvez annuler.',
          'auch seine Änderungen werden sofort ausgeführt: hinzugefügte, geänderte und gelöschte Zeilen. Deine Daten werden vor jeder Änderung gesichert; du erfährst es danach und kannst es rückgängig machen.',
          'sus cambios también se ejecutan al instante: filas añadidas, cambiadas y eliminadas. Tus datos se guardan antes de cada cambio; se te avisa después y puedes deshacerlo.',
          '変更もすぐに実行されます：行の追加、変更、削除。各変更の前にデータが保存されます。実行後に通知され、元に戻すこともできます。',
        )}{gap}{changesGuardNote(context)}
      </span>
    </label>
  </div>
  <div class="a-field">
    <ToggleRow
      label={context.t(
        'Always allow a copy of my data in test copies',
        "Toujours autoriser une copie de mes données dans les copies d'essai",
        'Eine Kopie meiner Daten in Testkopien immer erlauben',
        'Permitir siempre una copia de mis datos en las copias de prueba',
        'テスト用コピーにデータのコピーを使うことを常に許可',
      )}
      help={context.t(
        'Off: when the assistant asks to try something on a copy of your data, you are asked each time. On: it gets that copy without asking. It can then read it, and what it reads goes to the AI service you use. Your data itself is never changed.',
        "Désactivé : quand l'assistant demande à essayer quelque chose sur une copie de vos données, on vous le demande chaque fois. Activé : il obtient cette copie sans demander. Il peut alors la lire, et ce qu'il lit est envoyé au service d'IA que vous utilisez. Vos données elles-mêmes ne sont jamais modifiées.",
        'Aus: Wenn der Assistent etwas an einer Kopie deiner Daten ausprobieren möchte, wirst du jedes Mal gefragt. An: Er erhält diese Kopie ohne Nachfrage. Er kann sie dann lesen, und was er liest, geht an den KI-Dienst, den du nutzt. Deine Daten selbst werden nie geändert.',
        'Desactivado: cuando el asistente pide probar algo en una copia de tus datos, se te pregunta cada vez. Activado: recibe esa copia sin preguntar. Entonces puede leerla, y lo que lee se envía al servicio de IA que usas. Tus datos en sí nunca se cambian.',
        'オフ：アシスタントがデータのコピーで何かを試そうとするたびに確認されます。オン：アシスタントは確認なしでそのコピーを受け取ります。その後アシスタントはコピーを読み取れるようになり、読み取った内容は使っているAIサービスに送られます。データそのものが変更されることはありません。',
      )}
      checked={reproDataCopy}
      onchange={setReproDataCopy} />
  </div>
  {#if dataDone}
    {@const ranAt = dateTimeText(context, dataDone.ranAt)}
    {@const undoUntil = dateTimeText(context, dataDone.undoUntil)}
    {@const who = requesterInSentence(context, dataDone.agent)}
    <!-- The last change that ran on a request of the assistant
         (data-request-flow.ts) - by the user's Run, or without asking when
         they allow it above: undoable for 30 days, or until the next one.
         Several run in a row without asking are undone together. -->
    <div class="a-field a-data-last">
      <span class="a-label">
        {context.t('Last change to your data', 'Dernière modification de vos données', 'Letzte Änderung an deinen Daten', 'Último cambio en tus datos', 'データの最終変更')}
      </span>
      <span class="a-help">
        {dataDone.auto
          ? context.t(
              `"${dataDone.title}", run without asking on ${ranAt} at the request of ${who}. It can be undone until ${undoUntil}, or until another request runs.`,
              `« ${dataDone.title} », exécutée sans demander le ${ranAt} à la demande de ${who}. Elle peut être annulée jusqu'au ${undoUntil}, ou jusqu'à ce qu'une autre demande soit exécutée.`,
              `„${dataDone.title}“, ohne Nachfrage ausgeführt am ${ranAt}, angefragt von: ${who}. Es kann bis ${undoUntil} rückgängig gemacht werden oder bis eine andere Anfrage ausgeführt wird.`,
              `“${dataDone.title}”, ejecutada sin preguntar el ${ranAt} a petición de ${who}. Se puede deshacer hasta el ${undoUntil}, o hasta que se ejecute otra solicitud.`,
              `「${dataDone.title}」は${who}の依頼により、確認なしで${ranAt}に実行されました。${undoUntil}まで、またはほかのリクエストが実行されるまで元に戻せます。`,
            )
          : context.t(
              `"${dataDone.title}", run on ${ranAt} at the request of ${who}. It can be undone until ${undoUntil}, or until another request runs.`,
              `« ${dataDone.title} », exécutée le ${ranAt} à la demande de ${who}. Elle peut être annulée jusqu'au ${undoUntil}, ou jusqu'à ce qu'une autre demande soit exécutée.`,
              `„${dataDone.title}“, ausgeführt am ${ranAt}, angefragt von: ${who}. Es kann bis ${undoUntil} rückgängig gemacht werden oder bis eine andere Anfrage ausgeführt wird.`,
              `“${dataDone.title}”, ejecutada el ${ranAt} a petición de ${who}. Se puede deshacer hasta el ${undoUntil}, o hasta que se ejecute otra solicitud.`,
              `「${dataDone.title}」は${who}の依頼により${ranAt}に実行されました。${undoUntil}まで、またはほかのリクエストが実行されるまで元に戻せます。`,
            )}
      </span>
      <span class="a-help a-data-effect">{effectSummary(context, dataDone.tables)}</span>
      {#if dataDone.count > 1}
        <span class="a-help">
          {context.t(
            `It is the last of ${dataDone.count} changes run in a row without asking.`,
            `C'est la dernière de ${dataDone.count} modifications exécutées de suite sans demander.`,
            `Sie ist die letzte von ${dataDone.count} Änderungen, die nacheinander ohne Nachfrage ausgeführt wurden.`,
            `Es el último de ${dataDone.count} cambios ejecutados seguidos sin preguntar.`,
            `確認なしで連続して実行された${dataDone.count}件の変更のうち、最後のものです。`,
          )}{gap}{seriesUndoNote(context, dataDone)}
        </span>
      {/if}
      <div class="a-btn-row">
        <button class="a-btn a-btn-ghost" type="button" onclick={() => (undoOpen = true)}>
          {context.t('Undo...', 'Annuler...', 'Rückgängig...', 'Deshacer...', '元に戻す...')}
        </button>
      </div>
    </div>
    {#if undoOpen}
      <DataRequest undo={dataDone} onclose={() => (undoOpen = false)} />
    {/if}
  {/if}
{:else}
  <p class="a-empty">{context.t(
    'Loading containment status…',
    'Chargement du statut de confinement…',
    'Isolierungsstatus wird geladen…',
    'Cargando el estado del aislamiento…',
    '隔離の状態を読み込んでいます…',
  )}</p>
{/if}

<style>
  /*
   * A setting changed but not applied yet (the containment level, its shared
   * folders): shown right under them.
   */
  .a-field.a-pending {
    gap: 8px;
    padding: 10px 12px;
    border-radius: 6px;
    border: 1px solid light-dark(#9fc0ea, #2f4f75);
    background: var(--info-bg);
  }
  .a-pending-title {
    font-size: 13px;
    color: light-dark(#1d4f8c, #9cc4f2);
  }
  .a-check {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 13px;
  }
  .a-host-x {
    flex: none;
    border: none;
    background: none;
    color: var(--text-muted);
    font-size: 16px;
    line-height: 1;
    cursor: pointer;
    padding: 2px 6px;
    border-radius: 4px;
  }
  .a-host-x:hover,
  .a-host-x:focus-visible {
    background: light-dark(rgba(176, 0, 0, 0.12), rgba(255, 90, 90, 0.16));
    color: var(--error-text);
  }
  .a-host-wild {
    margin-left: 6px;
    padding: 2px 8px;
    font-size: 11px;
  }
  .a-warn-ack {
    font-weight: 600;
  }
</style>
