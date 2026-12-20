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
  let hostParsed = $derived(normalizeHost(hostDraft));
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
              `Restarting to apply the ${levelTitle(context, selectedLevel)} level…`,
              `Redémarrage pour appliquer le niveau ${levelTitle(context, selectedLevel)}…`,
            )
          : context.t(
              'Restarting to apply the shared folders…',
              'Redémarrage pour appliquer les dossiers partagés…',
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
              `The containment level (${levelTitle(context, selectedLevel)}) - it applies on a restart`,
              `Le niveau de confinement (${levelTitle(context, selectedLevel)}) - il s'applique au redémarrage`,
            ),
          );
        }
        if (foldersChanged || foldersDirty) {
          out.push(
            context.t(
              'The shared folders - they apply on a restart',
              'Les dossiers partagés - ils s’appliquent au redémarrage',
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
  )}
</p>
{#if containment}
  <h2>{context.t('Sandbox', 'Bac à sable')}</h2>
  <div class="a-field">
    <span class="a-label"
      >{context.t('Now enforced', 'Appliqué actuellement')}: {levelTitle(context, 
        containment.activeLevel,
      )}</span>
    <div class="a-status" data-kind={containment.enforcement.kind}>
      {enforcementText(context, containment.enforcement)}
    </div>
  </div>

  <div class="a-field">
    <span class="a-label">{context.t('Level', 'Niveau')}</span>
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
        >{context.t('Shared folders (read-only)', 'Dossiers partagés (lecture seule)')}</span>
      <span class="a-help">
        {context.t(
          'Folders the assistant may READ in addition to this app - for example an existing project you want it to port a feature from. Mention the folder in your message (e.g. "port the export feature from /path/to/project") and it will look there.',
          "Dossiers que l'assistant peut LIRE en plus de cette application - par exemple un projet existant dont vous voulez qu'il porte une fonctionnalité. Mentionnez le dossier dans votre message (p. ex. « porte la fonction d'export depuis /chemin/vers/projet ») et il ira y regarder.",
        )}
      </span>
      <div class="a-status" data-kind="info">
        {context.t(
          'Read-only: the assistant can list, read and search these folders, but it can never change, add or delete anything in them. Its changes always go into this app, where you review them before they apply. What it reads there is sent to your AI provider, like this app’s own code.',
          "Lecture seule : l'assistant peut lister, lire et chercher dans ces dossiers, mais il ne peut jamais rien y modifier, ajouter ou supprimer. Ses changements vont toujours dans cette application, où vous les examinez avant qu'ils s'appliquent. Ce qu'il y lit est envoyé à votre fournisseur d'IA, comme le code de cette application.",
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
                aria-label={context.t('Stop sharing', 'Ne plus partager')}
                title={context.t('Stop sharing', 'Ne plus partager')}
                onclick={() => removeSharedFolder(f)}>×</button>
            </li>
          {/each}
        </ul>
      {:else}
        <span class="a-help"
          >{context.t(
            'No folder shared yet. With none, Extended gives the same access as Confined.',
            "Aucun dossier partagé pour l'instant. Sans dossier, Étendu donne le même accès que Confiné.",
          )}</span>
      {/if}
      <div class="a-row">
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={folderBusy || ctBusy}
          onclick={addSharedFolder}
          >{context.t('Share a folder…', 'Partager un dossier…')}</button>
      </div>
    </div>
  {/if}

  {#if selectedLevel === 'unconfined'}
    <div class="a-warn">
      <strong>{context.t('Turning the sandbox off.', 'Désactivation du bac à sable.')}</strong>
      {context.t(
        'The assistant will get full access to this machine - it could read, change or delete any file and reach any network, including if a bad instruction slips into what it reads. Only do this if you understand the risk.',
        "L'assistant obtiendra un accès complet à cette machine - il pourrait lire, modifier ou supprimer n'importe quel fichier et atteindre n'importe quel réseau, y compris si une mauvaise instruction se glisse dans ce qu'il lit. Ne faites ceci que si vous comprenez le risque.",
      )}
      <label class="a-check a-warn-ack">
        <input
          type="checkbox"
          checked={ackUnconfined}
          onchange={(e) => (ackUnconfined = e.currentTarget.checked)} />
        {context.t(
          'I understand and want to turn the sandbox off',
          'Je comprends et je veux désactiver le bac à sable',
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
        >{context.t('Not applied yet', 'Pas encore appliqué')}</strong>
      <span class="a-help">
        {context.t(
          'These changes take effect only after a restart. Until then, the current access stays enforced.',
          "Ces changements ne prennent effet qu'après un redémarrage. D'ici là, l'accès actuel reste appliqué.",
        )}
      </span>
      <div class="a-row">
        <button
          class="a-btn"
          type="button"
          disabled={ctBusy || applyDisabled}
          onclick={applyContainment}>{context.t('Restart to apply', 'Redémarrer pour appliquer')}</button>
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={ctBusy}
          onclick={cancelContainment}>{context.t('Cancel', 'Annuler')}</button>
      </div>
    </div>
  {/if}

  <h2>{context.t('Network', 'Réseau')}</h2>
  {#if egress}
    {#if egress.running}
      <div class="a-status" data-kind={egress.unconfined ? 'danger' : 'ok'}>
        {context.t('Proxy on', 'Proxy sur')}
        {egress.address?.host}:{egress.address?.port} - {context.t(
          'allowed hosts:',
          'hôtes autorisés :',
        )}
        {egress.unconfined
          ? context.t('all hosts (unconfined)', 'tous les hôtes (non confiné)')
          : (egress.hosts ?? []).join(', ')}. {egressNote(context, egress)}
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
        )}
      </div>
      <span class="a-help">
        {context.t(
          'TCP and HTTP(S) are still restricted to the egress allow-list, and the file sandbox is unaffected - only connectionless UDP (e.g. DNS) can leave. This is an environment limitation (an unusable user namespace), not an app change.',
          'Le TCP et le HTTP(S) restent limités à la liste d’autorisation, et le bac à sable des fichiers n’est pas affecté - seul l’UDP sans connexion (p. ex. DNS) peut sortir. C’est une limite de l’environnement (espace de noms utilisateur inutilisable), pas un changement d’application.',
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
        )}
      </div>
      <span class="a-help">
        {context.t(
          `Its full network sandbox runs it in an empty network namespace, which needs unprivileged user namespaces - this system does not allow them (Ubuntu 23.10 and later block them for programs without an AppArmor profile). ${terminalAgentName} then runs in a TCP-only sandbox: TCP can only reach one port (the egress broker’s), so HTTP(S) still goes through the allow-list, and your files stay confined, but connectionless UDP (e.g. DNS) can leave.`,
          `Son isolation réseau complète le place dans un espace de noms réseau vide, ce qui exige les espaces de noms utilisateur non privilégiés - ce système ne les permet pas (Ubuntu 23.10 et suivants les bloquent pour les programmes sans profil AppArmor). ${terminalAgentName} tourne alors dans un bac à sable limité au TCP : le TCP ne peut joindre qu’un port (celui du relais de sortie), donc le HTTP(S) passe toujours par la liste d’autorisation, et vos fichiers restent confinés, mais l’UDP sans connexion (p. ex. DNS) peut sortir.`,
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
            )
          : context.t(
              'This kernel cannot stop the sandboxed assistant from talking to local services on this computer (your desktop session bus, SSH agent, display server).',
              'Ce noyau ne peut pas empêcher l’assistant isolé de communiquer avec les services locaux de cet ordinateur (bus de session du bureau, agent SSH, serveur d’affichage).',
            )}
      </div>
      <span class="a-help">
        {context.t(
          'Your files and the network stay confined. A newer Linux kernel (Landlock ABI 9) closes this gap.',
          'Vos fichiers et le réseau restent confinés. Un noyau Linux plus récent (Landlock ABI 9) comble cette lacune.',
        )}{net.info.abi != null
          ? context.t(` (this kernel: ABI ${net.info.abi})`, ` (ce noyau : ABI ${net.info.abi})`)
          : ''}
      </span>
    </div>
  {/if}

  <!-- Kernel-too-old-to-confine-network warning + the per-app approval. Only
       shown when the machine can't confine the agent's network (Landlock ABI <
       4). Off = the safe "no network" mode (or "run disabled" when even that
       can't be enforced); on = unconfined. -->
  {#if net.info && !net.info.confinable}
    <div class="a-field">
      <div class="a-status" data-kind={net.info.mode === 'open' ? 'danger' : 'info'}>
        {context.t(
          'This computer’s kernel is too old to confine the assistant’s network',
          'Le noyau de cet ordinateur est trop ancien pour confiner le réseau de l’assistant',
        )} ({net.info.mechanism}{net.info.abi != null ? ` ABI ${net.info.abi}` : ''}, {context.t(
          'needs Linux 6.7+',
          'nécessite Linux 6.7+',
        )}).
        {net.info.approved
          ? context.t(
              'Unconfined network is ALLOWED for this app: the sandboxed Run tool can reach any host.',
              'Le réseau non confiné est AUTORISÉ pour cette application : l’outil Run peut joindre n’importe quel hôte.',
            )
          : net.info.canOfferNoNetwork
            ? context.t(
                'To keep you safe, the sandboxed Run tool currently has NO network (it can still edit files and run local commands).',
                'Pour vous protéger, l’outil Run n’a actuellement AUCUN réseau (il peut toujours modifier des fichiers et exécuter des commandes locales).',
              )
            : context.t(
                'The sandboxed Run tool is disabled here (this system can’t cut its network either).',
                'L’outil Run est désactivé ici (ce système ne peut pas non plus couper son réseau).',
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
        )}
      </label>
      <span class="a-help">
        {context.t(
          'On a newer kernel (Linux 6.7+) the network is confined automatically and this choice isn’t needed. The file sandbox stays on either way - the assistant can still only touch this app folder.',
          'Sur un noyau plus récent (Linux 6.7+), le réseau est confiné automatiquement et ce choix est inutile. Le bac à sable des fichiers reste actif dans tous les cas - l’assistant ne peut toucher que ce dossier d’application.',
        )}
      </span>
      {#if net.info.approved}
        <div class="a-warn">
          {context.t(
            'With this on, the Run tool (npm, node, ...) can reach ANY host directly - the egress allow-list and the local/metadata blocks do NOT apply. Only the file sandbox still limits it to this app folder.',
            'Avec cette option, l’outil Run (npm, node, ...) peut joindre N’IMPORTE QUEL hôte directement - la liste d’autorisation et les blocages locaux/métadonnées ne s’appliquent PAS. Seul le bac à sable des fichiers le limite encore à ce dossier d’application.',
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
      <span class="a-label">{context.t('Allowed hosts', 'Hôtes autorisés')}</span>
      <span class="a-help">
        {context.t(
          'Sites the assistant may reach in addition to the package registry, while the file sandbox stays on. Changes here apply right away - no restart. Enter a host like example.com, or *.example.com to allow every subdomain.',
          "Sites que l'assistant peut atteindre en plus du registre de paquets, le bac à sable des fichiers restant actif. Les changements ici s'appliquent immédiatement - sans redémarrage. Entrez un hôte comme example.com, ou *.example.com pour autoriser tous les sous-domaines.",
        )}
      </span>

      {#if networkAllowAll}
        <span class="a-help">
          {context.t(
            'Every host is already allowed below, so this list has no effect. Turn off "Allow all network requests" to restrict the assistant to specific hosts.',
            "Tous les hôtes sont déjà autorisés ci-dessous, cette liste est donc sans effet. Désactivez « Autoriser toutes les requêtes réseau » pour limiter l'assistant à des hôtes précis.",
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
                  aria-label={context.t('Remove', 'Retirer')}
                  title={context.t('Remove', 'Retirer')}
                  onclick={() => removeHost(h)}>×</button>
              </li>
            {/each}
          </ul>
        {:else}
          <span class="a-help"
            >{context.t(
              'No extra hosts allowed yet.',
              'Aucun hôte supplémentaire autorisé pour le moment.',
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
              if (e.key === 'Enter') {
                e.preventDefault();
                addHost();
              }
            }} />
          <button
            class="a-btn"
            type="button"
            disabled={hostBusy || !hostToAdd || allowedHosts.includes(hostToAdd)}
            onclick={() => addHost()}>{context.t('Add', 'Ajouter')}</button>
        </div>

        {#if hostError}
          <span class="a-help a-host-err">{hostError}</span>
        {:else if hostToAdd}
          <span class="a-help">
            {context.t('Will allow', 'Autorisera')} <strong>{hostToAdd}</strong>.
            {#if hostWildcard && !allowedHosts.includes(hostWildcard)}
              {#if hostWwwExample}
                {context.t('Subdomains such as', 'Les sous-domaines comme')}
                <strong>{hostWwwExample}</strong>
                {context.t(
                  'are NOT included (a bare domain often redirects to www).',
                  'ne sont PAS inclus (un domaine nu redirige souvent vers www).',
                )}
              {/if}
              <button
                class="a-btn a-btn-ghost a-host-wild"
                type="button"
                disabled={hostBusy}
                onclick={() => addHost(hostWildcard)}
                >{context.t(
                  'Also allow all subdomains',
                  'Autoriser aussi tous les sous-domaines',
                )}: {hostWildcard}</button>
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
        )}
      </label>
      <span class="a-help">
        {context.t(
          'Lets the assistant reach any website on any port (to install packages, fetch components or check a stream from any host), while KEEPING the file sandbox on - it still can only touch this app folder. Local/loopback/LAN addresses and the mail ports (25, 465, 587) stay blocked. Applies immediately, no restart.',
          "Permet à l'assistant d'atteindre n'importe quel site web sur n'importe quel port (pour installer des paquets, récupérer des composants ou vérifier un flux depuis n'importe quel hôte), tout en GARDANT le bac à sable des fichiers actif - il ne peut toujours toucher que ce dossier d'application. Les adresses locales/loopback/réseau local et les ports de courriel (25, 465, 587) restent bloqués. S'applique immédiatement, sans redémarrage.",
        )}
      </span>
      {#if networkAllowAll}
        <div class="a-warn">
          {context.t(
            'Heads up: with all hosts allowed, a bad instruction that slips into what the assistant reads could send this app’s files to any site. The file sandbox still blocks access outside this app folder.',
            "Attention : avec tous les hôtes autorisés, une mauvaise instruction glissée dans ce que lit l'assistant pourrait envoyer les fichiers de cette application vers n'importe quel site. Le bac à sable des fichiers bloque toujours l'accès hors de ce dossier d'application.",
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
      >{context.t('Web fetch user-agent', 'User-agent des requêtes web')}</span>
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
      )}</span>
    {#if uaDraft.trim()}
      <button class="a-btn a-btn-ghost" type="button" onclick={() => setWebFetchUA('')}
        >{context.t('Reset to default', 'Réinitialiser par défaut')}</button>
    {/if}
  </div>

  <!-- The app's data: outside the app folder, so outside the assistant's reach
       (app-data-dir.ts). It asks for what it needs (a data request), and the
       user decides each time - unless they let its requests pass here
       (data-access.ts). A COPY of the data also reaches it through its own test
       copy of the app, asked each time unless that is on. Saved at once (no
       restart). -->
  <h2>{context.t('Your data', 'Vos données')}</h2>
  <p class="a-help">
    {containment.activeLevel === 'unconfined'
      ? context.t(
          "The sandbox is off for this app: the assistant can reach everything on this computer, this app's data included.",
          "Le bac à sable est désactivé pour cette application : l'assistant peut accéder à tout sur cet ordinateur, y compris aux données de cette application.",
        )
      : context.t(
          "An app is two things: its code, which the assistant reshapes, and your data - what you entered in the app, kept in the app's database. This section is about the second. The assistant cannot open that database: it works on the code only. When it needs to see or change some of your data, it asks, and you choose below what happens then. To try a fix, it can start its own test copy of the app, which starts with an empty database.",
          "Une application, c'est deux choses : son code, que l'assistant remodèle, et vos données - ce que vous avez saisi dans l'application, gardé dans la base de données de l'application. Cette section concerne les secondes. L'assistant ne peut pas ouvrir cette base de données : il travaille seulement sur le code. Quand il a besoin de voir ou de modifier une partie de vos données, il le demande, et vous choisissez ci-dessous ce qui se passe alors. Pour essayer une correction, il peut lancer sa propre copie d'essai de l'application, qui démarre avec une base de données vide.",
        )}
  </p>
  <div class="a-field" role="radiogroup" aria-labelledby="a-data-access-label">
    <span class="a-label" id="a-data-access-label">
      {context.t(
        'When the assistant asks to see or change your data',
        "Quand l'assistant demande à voir ou à modifier vos données",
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
        <strong>{context.t('Ask me every time', 'Me demander chaque fois')}</strong>
        - {context.t(
          'the default: you see each request first, the rows it would read or the change it would make, and you decide.',
          "le choix par défaut : vous voyez d'abord chaque demande, les lignes qu'il lirait ou la modification qu'il ferait, et vous décidez.",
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
          {context.t('Let it read without asking', 'Le laisser lire sans demander')}
        </strong>
        - {context.t(
          'it gets the rows it asks for at once. What it reads goes to the AI service you use. A change still waits for you.',
          "il reçoit tout de suite les lignes qu'il demande. Ce qu'il lit est envoyé au service d'IA que vous utilisez. Une modification vous attend encore.",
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
          )}
        </strong>
        - {context.t(
          'its changes run at once too: rows added, changed and deleted. Your data is saved before each change; you are told afterwards, and you can undo.',
          'ses modifications sont exécutées tout de suite aussi : des lignes ajoutées, modifiées et supprimées. Vos données sont sauvegardées avant chaque modification ; on vous le dit ensuite, et vous pouvez annuler.',
        )}
        {changesGuardNote(context)}
      </span>
    </label>
  </div>
  <div class="a-field">
    <ToggleRow
      label={context.t(
        'Always allow a copy of my data in test copies',
        "Toujours autoriser une copie de mes données dans les copies d'essai",
      )}
      help={context.t(
        'Off: when the assistant asks to try something on a copy of your data, you are asked each time. On: it gets that copy without asking. It can then read it, and what it reads goes to the AI service you use. Your data itself is never changed.',
        "Désactivé : quand l'assistant demande à essayer quelque chose sur une copie de vos données, on vous le demande chaque fois. Activé : il obtient cette copie sans demander. Il peut alors la lire, et ce qu'il lit est envoyé au service d'IA que vous utilisez. Vos données elles-mêmes ne sont jamais modifiées.",
      )}
      checked={reproDataCopy}
      onchange={setReproDataCopy} />
  </div>
  {#if dataDone}
    <!-- The last change that ran on a request of the assistant
         (data-request-flow.ts) - by the user's Run, or without asking when
         they allow it above: undoable for 30 days, or until the next one.
         Several run in a row without asking are undone together. -->
    <div class="a-field a-data-last">
      <span class="a-label">
        {context.t('Last change to your data', 'Dernière modification de vos données')}
      </span>
      <span class="a-help">
        {dataDone.auto
          ? context.t(
              `"${dataDone.title}", run without asking on ${dateTimeText(context, dataDone.ranAt)} at the request of ${requesterInSentence(context, dataDone.agent)}. It can be undone until ${dateTimeText(context, dataDone.undoUntil)}, or until another request runs.`,
              `« ${dataDone.title} », exécutée sans demander le ${dateTimeText(context, dataDone.ranAt)} à la demande de ${requesterInSentence(context, dataDone.agent)}. Elle peut être annulée jusqu'au ${dateTimeText(context, dataDone.undoUntil)}, ou jusqu'à ce qu'une autre demande soit exécutée.`,
            )
          : context.t(
              `"${dataDone.title}", run on ${dateTimeText(context, dataDone.ranAt)} at the request of ${requesterInSentence(context, dataDone.agent)}. It can be undone until ${dateTimeText(context, dataDone.undoUntil)}, or until another request runs.`,
              `« ${dataDone.title} », exécutée le ${dateTimeText(context, dataDone.ranAt)} à la demande de ${requesterInSentence(context, dataDone.agent)}. Elle peut être annulée jusqu'au ${dateTimeText(context, dataDone.undoUntil)}, ou jusqu'à ce qu'une autre demande soit exécutée.`,
            )}
      </span>
      <span class="a-help a-data-effect">{effectSummary(context, dataDone.tables)}</span>
      {#if dataDone.count > 1}
        <span class="a-help">
          {context.t(
            `It is the last of ${dataDone.count} changes run in a row without asking.`,
            `C'est la dernière de ${dataDone.count} modifications exécutées de suite sans demander.`,
          )}
          {seriesUndoNote(context, dataDone)}
        </span>
      {/if}
      <div class="a-btn-row">
        <button class="a-btn a-btn-ghost" type="button" onclick={() => (undoOpen = true)}>
          {context.t('Undo...', 'Annuler...')}
        </button>
      </div>
    </div>
    {#if undoOpen}
      <DataRequest undo={dataDone} onclose={() => (undoOpen = false)} />
    {/if}
  {/if}
{:else}
  <p class="a-empty">{context.t('Loading containment status…', 'Chargement du statut de confinement…')}</p>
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
