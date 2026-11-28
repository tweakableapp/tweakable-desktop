<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  The change review: the assistant's pending (written, not applied) changes, to
  read before Apply - a short "What changed" summary (every Technical level but
  Developer + details), the files beside their diffs, the app's version once
  applied (a small change by default; a new feature or a major change on
  request) and Apply / Discard. Apply applies exactly the commit shown: an
  edit landing meanwhile refreshes the list (and says so) instead of going live
  unseen. Apply + Discard are App.svelte's (they log to the conversation).
-->
<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type {
    AssistantPublicConfig,
    ChangedFile,
    CopyVersionChoice,
    NativeBuildFailure,
    VersionLevel,
  } from '../../src/shell-bridge';
  import ApplyFailure from './ApplyFailure.svelte';
  import { getAssistantContext } from './context.svelte';
  import FileDiffs from './FileDiffs.svelte';
  import Modal from './Modal.svelte';

  let {
    techLevel,
    agentBusy,
    applyError,
    onapply,
    ondiscard,
    onfix,
    onclose,
  }: {
    techLevel: AssistantPublicConfig['techLevel'];
    /**
     * The assistant is mid-turn: its edits are incomplete, so Apply / Discard
     * wait.
     */
    agentBusy: boolean;
    /**
     * The last Apply failed (shown above the list).
     */
    applyError: { nativeBuild?: NativeBuildFailure } | null;
    /**
     * Apply `head` (the commit shown), raising the app's version at `level`;
     * 'stale' = an edit landed first, nothing applied.
     */
    onapply: (
      head: string | null,
      count: number,
      level: VersionLevel,
    ) => Promise<'applied' | 'stale' | 'failed'>;
    ondiscard: (count: number) => Promise<void>;
    /**
     * "Ask the assistant to fix it" (a failed Apply).
     */
    onfix: () => void;
    onclose: () => void;
  } = $props();

  const context = getAssistantContext();

  let files = $state<ChangedFile[]>([]);
  /**
   * The exact commit the list + diffs describe. Apply hands it back, so an edit
   * landing in between is never applied unseen.
   */
  let head = $state<string | null>(null);
  /**
   * An edit landed while the panel was open, so the list was refreshed - say so
   * above it.
   */
  let updated = $state(false);
  /**
   * The changes are a new official version combined with the user's changes
   * (not the assistant's work): the intro says so. null = an ordinary change.
   */
  let update = $state<{ version: string | null } | null>(null);
  /**
   * The app's version once applied, per choice (null: no version to raise).
   */
  let version = $state<CopyVersionChoice | null>(null);
  /**
   * The user's choice for the version: a small change unless they pick more.
   */
  let level = $state<VersionLevel>('patch');
  let loading = $state(true);
  /**
   * an apply / discard is in flight
   */
  let busy = $state(false);
  let confirmDiscard = $state(false);
  /**
   * The plain-language "What changed" summary. null = none (loading, no model,
   * or not shown).
   */
  let summary = $state<string | null>(null);
  let summaryLoading = $state(false);
  /**
   * Whether the file list + diffs show. Non-technical starts with them folded
   * under the summary.
   */
  let showCode = $state(untrack(() => techLevel !== 'beginner'));

  /**
   * The app's NATIVE LAYER (its Electron main/preload process): a change there
   * applies via a full app relaunch and touches how the core supervises the
   * app, so it is flagged (never approved absent-mindedly).
   */
  const isNativeLayer = (p: string) => p === 'electron' || p.startsWith('electron/');
  const hasNative = $derived(files.some((f) => isNativeLayer(f.path)));

  /**
   * The official version under review, as the intro's subject.
   */
  function updateName(lang: 'en' | 'fr'): string {
    const v = update?.version;
    if (lang === 'fr') {
      return v ? `La version ${v} de l'application` : "La nouvelle version de l'application";
    }
    return v ? `Version ${v} of the app` : 'The new version of the app';
  }

  async function load() {
    loading = true;
    try {
      ({ files, head, update, version } = await window.shell.getPendingChanges());
    } finally {
      loading = false;
    }
  }

  /**
   * Best-effort: one cheap model call in the core, cached per pending state; a
   * failure just leaves the file list (and, at Non-technical, its "Show the
   * code changes" toggle).
   */
  async function loadSummary() {
    if (files.length === 0 || techLevel === 'developer-details') return;
    summaryLoading = true;
    try {
      summary = await window.shell.describePendingChanges(context.getCurrentLang());
    } catch {
      summary = null;
    } finally {
      summaryLoading = false;
    }
  }

  /**
   * An edit landed while the panel is open (an apply-state push): if the
   * pending commit moved, show the new list in place and flag it. Not mid-apply
   * / discard (their own pushes) or mid-load.
   */
  async function refreshIfMoved() {
    if (busy || loading) return;
    const next = await window.shell.getPendingChanges();
    if (busy || next.head === head) return;
    ({ files, head, update, version } = next);
    updated = true;
    summary = null;
    void loadSummary();
  }

  onMount(() => {
    void load().then(loadSummary);
    return window.shell.onApplyState(() => void refreshIfMoved());
  });

  async function apply() {
    busy = true;
    let outcome: 'applied' | 'stale' | 'failed';
    try {
      outcome = await onapply(head, files.length, level);
    } finally {
      busy = false;
    }
    if (outcome === 'stale') {
      await load();
      updated = true;
    }
  }

  async function discard() {
    busy = true;
    try {
      await ondiscard(files.length);
    } finally {
      busy = false;
      confirmDiscard = false;
    }
  }
</script>

<Modal
  class="a-rv"
  label={context.t('Review changes', 'Examiner les changements')}
  {onclose}>
  {#snippet title()}
    {context.t('Review changes', 'Examiner les changements')}
    {#if files.length}<span class="a-rv-count">{files.length}</span>{/if}
  {/snippet}
  <div class="a-set-body a-rv-body">
    {#if updated}
      <!-- An edit landed while the panel was open (or right before Apply, which
           then applied nothing): the list below is the new one - Apply now
           applies exactly what it shows. -->
      <p class="a-rv-updated" role="status">
        {context.t(
          'New changes arrived while you were reviewing, so the list below is updated. Check them before you apply.',
          'De nouveaux changements sont arrivés pendant votre vérification : la liste ci-dessous est à jour. Vérifiez-les avant d’appliquer.',
        )}
      </p>
    {/if}
    {#if applyError}
      <ApplyFailure nativeBuild={applyError.nativeBuild} {onfix} />
    {/if}
    {#if loading}
      <p class="a-help">{context.t('Loading changes…', 'Chargement des changements…')}</p>
    {:else if files.length === 0}
      <p class="a-help">
        {context.t(
          'No pending changes - the running app is up to date.',
          "Aucun changement en attente - l'application en cours d'exécution est à jour.",
        )}
      </p>
    {:else}
      <p class="a-help a-rv-intro">
        {#if update && techLevel === 'beginner'}
          {context.t(
            `${updateName('en')}, combined with your changes - you will not see it yet. Apply to start using it - or Discard to keep the app exactly as it is now.`,
            `${updateName('fr')}, combinée avec vos modifications - vous ne la verrez pas encore. Appliquez pour commencer à l'utiliser - ou Annulez pour garder l'application telle quelle.`,
          )}
        {:else if update}
          {context.t(
            `${updateName('en')}, combined with your changes. It is not live yet. Review it, then Apply to rebuild + restart the app - or Discard to keep the current version.`,
            `${updateName('fr')}, combinée avec vos modifications. Elle n'est pas encore active. Examinez-la, puis Appliquez pour recompiler + redémarrer l'application - ou Annulez pour garder la version actuelle.`,
          )}
        {:else if techLevel === 'beginner'}
          {context.t(
            'The assistant changed the app, but you will not see it yet. Apply to start using the changes - or Discard to keep the app exactly as it is now.',
            "L'assistant a modifié l'application, mais vous ne le verrez pas encore. Appliquez pour commencer à utiliser les changements - ou Annulez pour garder l'application telle quelle.",
          )}
        {:else}
          {context.t(
            'The assistant made these changes, but they are not live yet. Review them, then Apply to rebuild + restart the app - or Discard to leave the app exactly as it is now.',
            "L'assistant a effectué ces changements, mais ils ne sont pas encore actifs. Examinez-les, puis Appliquez pour recompiler + redémarrer l'application - ou Annulez pour laisser l'application telle quelle.",
          )}
        {/if}
      </p>
      {#if techLevel !== 'developer-details' && (summaryLoading || summary)}
        <div class="a-rv-summary" aria-live="polite">
          <span class="a-label">{context.t('What changed', 'Ce qui a changé')}</span>
          {#if summary}
            <p>{summary}</p>
          {:else}
            <p class="a-help">{context.t('Summarizing the changes…', 'Résumé des changements…')}</p>
          {/if}
        </div>
      {/if}
      {#if hasNative}
        <p class="a-rv-native-note">
          {#if techLevel === 'beginner'}
            {context.t(
              'This change affects how the app starts, so the app will fully close and reopen when you apply it.',
              "Ce changement modifie la façon dont l'application démarre : elle se fermera et se rouvrira complètement quand vous l'appliquerez.",
            )}
          {:else}
            {context.t(
              'This change touches the native layer (electron/) - the app’s main process. It applies via a full app relaunch, not a live reload, and affects how the app starts and is supervised. Review it carefully before applying.',
              "Ce changement touche la couche native (electron/) - le processus principal de l’application. Il s’applique via un redémarrage complet, pas un rechargement à chaud, et affecte la façon dont l’application démarre. Examinez-le attentivement avant de l’appliquer.",
            )}
          {/if}
        </p>
      {/if}
      {#if techLevel === 'beginner'}
        <button
          class="a-rv-code-toggle"
          type="button"
          aria-expanded={showCode}
          onclick={() => (showCode = !showCode)}>
          <span aria-hidden="true">{showCode ? '▾' : '▸'}</span>
          {showCode
            ? context.t('Hide the code changes', 'Masquer les changements de code')
            : context.t(
                `Show the code changes (${files.length} file${files.length === 1 ? '' : 's'})`,
                `Afficher les changements de code (${files.length} fichier${files.length === 1 ? '' : 's'})`,
              )}
        </button>
      {/if}
      {#if showCode}
        <FileDiffs
          files={files}
          loadDiff={(path) => window.shell.getFileDiff(path, head ?? undefined)}>
          {#snippet tag(f)}
            {#if isNativeLayer(f.path)}
                    <span
                      class="a-rv-native"
                      title={context.t(
                        'Native layer (app main process) - applies via a full app relaunch',
                        "Couche native (processus principal) - s'applique via un redémarrage complet",
                      )}>{context.t('native', 'natif')}</span>
            {/if}
          {/snippet}
        </FileDiffs>
      {/if}
    {/if}
  </div>
  {#if files.length > 0}
    <footer class="a-rv-footer">
      {#if confirmDiscard}
        <span class="a-rv-confirm">
          {context.t(
            'Discard all changes? The app stays exactly as it is now.',
            "Annuler tous les changements ? L'application reste exactement telle quelle.",
          )}
        </span>
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={busy}
          onclick={() => (confirmDiscard = false)}>{context.t('Cancel', 'Annuler')}</button>
        <button
          class="a-btn a-btn-danger"
          type="button"
          disabled={busy || agentBusy}
          onclick={discard}>{context.t('Discard changes', 'Tout annuler')}</button>
      {:else}
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={busy || agentBusy}
          onclick={() => (confirmDiscard = true)}
          >{context.t('Discard changes', 'Tout annuler')}</button>
        <span class="a-rv-spacer"></span>
        {#if version?.setByChange}
          <!-- The change itself set the version (the user asked for it): the
               Apply keeps it. -->
          <span class="a-rv-version">
            {context.t(
              `The new version becomes ${version.setByChange}`,
              `La nouvelle version devient ${version.setByChange}`,
            )}
          </span>
        {:else if version}
          <label class="a-rv-version">
            {context.t('The new version becomes', 'La nouvelle version devient')}
            <select class="a-input" bind:value={level} disabled={busy}>
              <option value="patch"
                >{context.t(
                  `${version.patch} - a small change`,
                  `${version.patch} - un petit changement`,
                )}</option>
              <option value="minor"
                >{context.t(
                  `${version.minor} - a new feature`,
                  `${version.minor} - une nouvelle fonctionnalité`,
                )}</option>
              <option value="major"
                >{context.t(
                  `${version.major} - a major change`,
                  `${version.major} - un changement majeur`,
                )}</option>
            </select>
          </label>
        {/if}
        <button
          class="a-btn"
          type="button"
          disabled={busy || agentBusy}
          onclick={apply}>
          {#if busy}
            <span class="a-rv-apply-spin a-spin" aria-hidden="true">↻</span>
          {/if}
          {context.t('Apply changes', 'Appliquer')}</button>
      {/if}
    </footer>
  {/if}
</Modal>

<style>
  .a-rv-count {
    display: inline-block;
    min-width: 16px;
    padding: 0 5px;
    margin-left: 6px;
    border-radius: 9px;
    background: var(--border);
    color: var(--text-soft);
    font-size: 11px;
    font-weight: 700;
    text-align: center;
  }
  /*
   * The plain-language "What changed" summary (every Technical level but
   * Developer + details), under the intro.
   */
  .a-rv-summary {
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border);
  }
  .a-rv-summary p {
    margin: 0;
    font-size: 13px;
    line-height: 1.5;
  }
  /* Non-technical: the toggle that unfolds the file list + diffs. */
  .a-rv-code-toggle {
    flex: 0 0 auto;
    align-self: flex-start;
    margin: 8px 14px;
    padding: 0;
    border: 0;
    background: none;
    font: inherit;
    font-size: 12px;
    color: var(--accent);
    cursor: pointer;
  }
  .a-rv-code-toggle:hover {
    text-decoration: underline;
  }
  /*
   * Native-layer flag: a small chip on any electron/** file in the review list.
   */
  .a-rv-native {
    flex: 0 0 auto;
    margin-left: auto;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    color: light-dark(#8a4b00, #d8bf98);
    background: light-dark(#ffe8c2, #302a22);
    border: 1px solid light-dark(#f0c684, #4a3f30);
  }
  /*
   * The one-line notice above the file list when the pending set touches the
   * native layer.
   */
  .a-rv-native-note {
    margin: 0 0 8px;
    padding: 8px 10px;
    border-radius: 6px;
    font-size: 12px;
    line-height: 1.45;
    color: light-dark(#8a4b00, #d8bf98);
    background: light-dark(#fff6e8, #2c2721);
    border: 1px solid light-dark(#f0c684, #4a3f30);
  }
  .a-rv-footer {
    flex: 0 0 auto;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border-top: 1px solid var(--border);
  }
  .a-rv-spacer {
    flex: 1 1 auto;
  }
  /*
   * "The new version becomes 1.0.4" (+ the small change / new feature / major
   * change choice), just before Apply.
   */
  .a-rv-version {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--text-soft);
    white-space: nowrap;
  }
  .a-rv-version select {
    width: auto;
    min-width: 0;
    padding-block: 2px;
    font-size: 12px;
  }
  .a-rv-confirm {
    font-size: 12px;
    color: var(--text-soft);
  }
  /*
   * Spinner shown inside the Apply-changes button while the rebuild + restart
   * is in flight.
   */
  .a-rv-apply-spin {
    display: inline-block;
    margin-right: 5px;
    font-size: 12px;
    line-height: 1;
    vertical-align: -1px;
  }
  /*
   * "New changes arrived while you were reviewing": informational, not an
   * error.
   */
  .a-rv-updated {
    margin: 0 0 12px;
    font-size: 12px;
    line-height: 1.5;
    padding: 10px 12px;
    border-radius: 6px;
    border: 1px solid light-dark(#f0d3a8, #4a3f30);
    background: light-dark(#fdf4e7, #2c2721);
    color: light-dark(#7a4a0c, #dccbb0);
  }
</style>
