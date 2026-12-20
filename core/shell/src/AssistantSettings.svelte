<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Settings > Assistant: how it talks to you (the technical level, with an
  example reply), the summon shortcut (recording a new one), and its
  instructions - the built-in part (read-only) and this app's AGENTS.md, saved
  by a button: the leave guard asks about an unsaved edit (guardSection).
-->
<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { AssistantPublicConfig, AssistantShortcutState } from '../../src/shell-bridge';
  import { acceleratorFromKeyEvent, displayAccelerator } from '../../src/assistant-shortcut';
  import { getAssistantContext } from './context.svelte';
  import { flashSaved, guardSection, panel, saveConfig } from './panel.svelte';
  import ToggleRow from './ToggleRow.svelte';

  const context = getAssistantContext();
  type TechLevel = AssistantPublicConfig['techLevel'];
  const techLevel = $derived<TechLevel>(panel.config?.techLevel ?? 'standard');

  /**
   * Assistant instructions: the immutable built-in contract + this app's
   * editable AGENTS.md. Loaded when the section opens. `instructionsDraft` is
   * the editable app copy; the agent can also change AGENTS.md via its own
   * tools, so we reload on open rather than caching for the whole session.
   */
  let builtInInstructions = $state('');
  let instructionsDraft = $state('');
  /**
   * The AGENTS.md text as last loaded / saved - what tells an unsaved edit (the
   * leave guard).
   */
  let instructionsSaved = $state('');
  let instructionsLoaded = $state(false);
  /**
   * The file holds a change the assistant is NOT told yet (its own edit, an
   * import): it gets the applied version until the change is applied, or
   * saved here (core app-instructions.ts).
   */
  let instructionsWaiting = $state(false);

  async function loadInstructions() {
    const i = await window.assistant.getInstructions();
    builtInInstructions = i.builtIn;
    instructionsDraft = i.app;
    instructionsSaved = i.app;
    instructionsWaiting = i.waiting;
    instructionsLoaded = true;
  }
  /**
   * Settings > Assistant > Summon shortcut: the global shortcut that opens the
   * assistant from anywhere (src/assistant-shortcut.ts; one setting for all the
   * apps of this Kit). "Change" records the next key combination; the core
   * releases the current shortcut meanwhile, so pressing it records it instead
   * of closing this panel.
   */
  let shortcut = $state<AssistantShortcutState | null>(null);
  let recordingShortcut = $state(false);
  let shortcutHint = $state('');

  async function saveShortcut(patch: { enabled?: boolean; accelerator?: string }) {
    shortcut = await window.assistant.shortcut.set(patch);
    if (!shortcut.error) flashSaved(context);
  }

  async function startShortcutRecording() {
    shortcutHint = '';
    recordingShortcut = true;
    shortcut = await window.assistant.shortcut.recording(true);
  }

  async function cancelShortcutRecording() {
    if (!recordingShortcut) return;
    recordingShortcut = false;
    shortcut = await window.assistant.shortcut.recording(false);
  }

  /**
   * Linux under Wayland: the desktop can hold the key itself, once the user
   * confirmed it in the system's own window (never shown unasked - this button
   * asks for it). Its answer comes back through shortcut.onChanged.
   */
  async function confirmShortcut() {
    shortcut = await window.assistant.shortcut.confirm();
  }

  /**
   * The key shown: the one the desktop really uses when it holds the shortcut
   * and names it (the user may have changed it there), else ours.
   */
  const shownShortcut = $derived(
    !shortcut
      ? ''
      : (shortcut.system?.status === 'ok' && shortcut.system.key) ||
          displayAccelerator(shortcut.accelerator, shortcut.platform),
  );

  async function onShortcutKey(e: KeyboardEvent) {
    e.preventDefault();
    e.stopPropagation();
    const bare = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
    if (e.key === 'Escape' && bare) return cancelShortcutRecording();
    const acc = acceleratorFromKeyEvent(e, shortcut?.platform ?? '');
    if (!acc) {
      // A modifier alone is the start of a combination; anything else is not a
      // usable shortcut.
      if (!/^(Shift|Control|Alt|Meta|OS)/.test(e.code)) {
        shortcutHint = context.t(
          'Hold Ctrl, Alt or Super (Cmd, Option or Control on macOS), then press a letter, a digit or an F-key.',
          'Maintenez Ctrl, Alt ou Super (Cmd, Option ou Control sur macOS), puis appuyez sur une lettre, un chiffre ou une touche F.',
        );
      }
      return;
    }
    recordingShortcut = false;
    await saveShortcut({ accelerator: acc });
  }

  async function saveInstructions() {
    const i = await window.assistant.setInstructions(instructionsDraft);
    builtInInstructions = i.builtIn;
    instructionsDraft = i.app;
    instructionsSaved = i.app;
    instructionsWaiting = i.waiting;
    flashSaved(context);
  }

  // (Re)load on open and whenever App.svelte asks the open section to read its
  // data again.
  $effect(() => {
    void panel.reload;
    untrack(() => {
      void loadInstructions();
      void window.assistant.shortcut.get().then((st) => (shortcut = st));
    });
  });

  onMount(() => {
    const offGuard = guardSection('assistant', {
      pending: () =>
        instructionsLoaded && instructionsDraft !== instructionsSaved
          ? [context.t("This app's instructions", 'Les instructions de cette application')]
          : [],
      discard: () => (instructionsDraft = instructionsSaved),
      save: async () => {
        if (instructionsLoaded && instructionsDraft !== instructionsSaved) await saveInstructions();
      },
    });
    // The summon shortcut changed in another app's assistant, this core took it
    // over, or the desktop answered about the key.
    const offShortcut = window.assistant.shortcut.onChanged(() => {
      if (!recordingShortcut) void window.assistant.shortcut.get().then((st) => (shortcut = st));
    });
    return () => {
      offGuard();
      offShortcut();
    };
  });
</script>

<h2>{context.t('How it talks to you', 'Sa façon de vous parler')}</h2>
<!-- Per machine, saved at once; it reaches the model on the next message (the
     system prompt is built per run). -->
<div class="a-field">
  <span class="a-label">{context.t('Technical level', 'Niveau technique')}</span>
  <select
    class="a-input"
    value={techLevel}
    onchange={(e) => saveConfig(context, { techLevel: e.currentTarget.value as TechLevel })}>
    <option value="beginner">{context.t('Non-technical', 'Non technique')}</option>
    <option value="standard">{context.t('Standard (default)', 'Standard (défaut)')}</option>
    <option value="developer">{context.t('Developer', 'Développeur')}</option>
    <option value="developer-details"
      >{context.t('Developer (+ technical details)', 'Développeur (+ détails techniques)')}</option>
  </select>
  <span class="a-help"
    >{context.t(
      'How the assistant talks to you: the words it uses and how much technical detail it gives. It does not change the quality of its work. Applies to all your apps on this computer, from your next message.',
      "La façon dont l'assistant vous parle : les mots qu'il utilise et le niveau de détail technique qu'il donne. Cela ne change pas la qualité de son travail. S'applique à toutes vos applications sur cet ordinateur, dès votre prochain message.",
    )}</span>
  <!-- The same change reported at the selected level, so the choice is
       concrete. -->
  <div class="a-techlevel-sample">
    <span class="a-label">{context.t('Example reply', 'Exemple de réponse')}</span>
    <p>
      {#if techLevel === 'beginner'}
        {context.t(
          'Done! The Save button is now green, so it is easier to spot.',
          "C'est fait ! Le bouton Enregistrer est maintenant vert, il est donc plus facile à repérer.",
        )}
      {:else if techLevel === 'standard'}
        {context.t(
          "I made the Save button green by changing the main page's style (its CSS - the rules that control how the page looks).",
          "J'ai rendu le bouton Enregistrer vert en modifiant le style de la page principale (son CSS - les règles qui définissent l'apparence de la page).",
        )}
      {:else if techLevel === 'developer'}
        {context.t(
          'Made the Save button green with a CSS rule in the main page component.',
          'Bouton Enregistrer passé au vert avec une règle CSS dans le composant de la page principale.',
        )}
      {:else}
        {context.t('Set', 'Ajouté')} <code>background: #2a7</code>
        {context.t('on', 'sur')} <code>.save-btn</code>
        {context.t('in', 'dans')} <code>src/routes/+page.svelte</code>.
      {/if}
    </p>
  </div>
</div>

<hr class="a-set-div" />
<h2 class="a-subhead">{context.t('Summon shortcut', "Raccourci d'appel")}</h2>
<div class="a-field">
  <ToggleRow
    label={context.t( 'Open the assistant with a keyboard shortcut', "Ouvrir l'assistant avec un raccourci clavier", )}
    help={context.t(
        'Works from any program, for all your apps on this computer. The Assistant button in each app always works too.',
        "Fonctionne depuis n'importe quel programme, pour toutes vos applications sur cet ordinateur. Le bouton Assistant de chaque application fonctionne toujours aussi.",
      )}
    checked={shortcut?.enabled ?? true}
    onchange={(on) => saveShortcut({ enabled: on })} />
  {#if shortcut?.enabled}
    <div class="a-shortcut-row">
      {#if recordingShortcut}
        <!-- svelte-ignore a11y_autofocus -->
        <input
          class="a-input a-shortcut-rec"
          readonly
          autofocus
          aria-label={context.t('New shortcut', 'Nouveau raccourci')}
          value={context.t('Press the new keys... (Esc to cancel)', 'Appuyez sur les nouvelles touches... (Échap pour annuler)')}
          onkeydown={onShortcutKey}
          onblur={cancelShortcutRecording} />
      {:else}
        <kbd class="a-kbd">{shownShortcut}</kbd>
        <button class="a-btn a-btn-ghost" type="button" onclick={startShortcutRecording}
          >{context.t('Change', 'Modifier')}</button>
        {#if shortcut.accelerator !== shortcut.defaultAccelerator}
          <button
            class="a-btn a-btn-ghost"
            type="button"
            onclick={() => saveShortcut({ accelerator: shortcut?.defaultAccelerator })}
            >{context.t('Back to', 'Revenir à')}
            {displayAccelerator(shortcut.defaultAccelerator, shortcut.platform)}</button>
        {/if}
      {/if}
    </div>
    {#if recordingShortcut && shortcutHint}<span class="a-help">{shortcutHint}</span>{/if}
    {#if !recordingShortcut && !shortcut.registered && shortcut.heldElsewhere}
      <p class="a-help a-shortcut-elsewhere">
        {context.t(
          'Another of your open apps has it right now: the shortcut opens that app\'s assistant. This one takes it over when that app closes.',
          "Une autre de vos applications ouvertes l'a pour le moment : le raccourci ouvre l'assistant de cette application. Celle-ci le reprend quand l'autre se ferme.",
        )}
      </p>
    {:else if !recordingShortcut && !shortcut.registered}
      <p class="a-error">
        {context.t(
          'Not active right now: another program already uses this combination. If it never works, pick another one.',
          "Pas actif pour le moment : un autre programme utilise déjà cette combinaison. S'il ne fonctionne jamais, choisissez-en un autre.",
        )}
      </p>
    {/if}
    {#if !recordingShortcut && shortcut.system}
      {#if shortcut.system.status === 'unset'}
        <p class="a-error">
          {context.t(
            "No key is set for it in the system's keyboard settings.",
            'Aucune touche ne lui est attribuée dans les réglages de clavier du système.',
          )}
        </p>
      {:else}
        <p class="a-help">
          {#if shortcut.system.status === 'shared'}
            {context.t(
              'Not confirmed by the system. On this desktop the system can hold this shortcut, so that nothing else reacts to it. Until it has confirmed it, the keys may also act in the program in front, or not come through at all. The system will show its own window to confirm it.',
              "Non confirmé par le système. Sur ce bureau, le système peut détenir ce raccourci, pour que rien d'autre n'y réagisse. Tant qu'il ne l'a pas confirmé, les touches peuvent aussi agir dans le programme au premier plan, ou ne pas passer du tout. Le système affichera sa propre fenêtre pour le confirmer.",
            )}
          {:else if shortcut.system.status === 'pending'}
            {context.t(
              'Waiting for the system to confirm this shortcut...',
              'En attente de la confirmation de ce raccourci par le système...',
            )}
          {:else}
            {context.t(
              'On this desktop the system holds this shortcut: it asks you to confirm a new one, and it can also be changed in its own keyboard settings.',
              "Sur ce bureau, c'est le système qui détient ce raccourci : il vous demande d'en confirmer un nouveau, et il peut aussi être changé dans ses propres réglages de clavier.",
            )}
          {/if}
        </p>
      {/if}
      {#if shortcut.system.status === 'shared' || shortcut.system.canConfigure}
        <div class="a-shortcut-row">
          {#if shortcut.system.status === 'shared'}
            <button class="a-btn" type="button" onclick={confirmShortcut}
              >{context.t('Confirm with the system', 'Confirmer avec le système')}</button>
          {/if}
          {#if shortcut.system.canConfigure}
            <button
              class="a-btn a-btn-ghost"
              type="button"
              onclick={() => window.assistant.shortcut.configure()}
              >{context.t(
                "Open the system's keyboard settings",
                'Ouvrir les réglages de clavier du système',
              )}</button>
          {/if}
        </div>
      {/if}
    {/if}
    {#if !recordingShortcut && shortcut.waylandFallback}
      <p class="a-help a-shortcut-fallback">
        {context.t(
          'On this desktop, this shortcut may not work while another program is in front.',
          "Sur ce bureau, ce raccourci peut ne pas fonctionner lorsqu'un autre programme est au premier plan.",
        )}
      </p>
    {/if}
  {/if}
</div>

<hr class="a-set-div" />
<h2 class="a-subhead">{context.t('Instructions', 'Instructions')}</h2>
<p class="a-help">
  {context.t(
    "What the assistant is told at the start of every conversation. The built-in part ships with the core and cannot be changed. This app's instructions are yours to edit - the assistant can change them too, when you ask it to: its change takes effect once you have applied it.",
    "Ce qui est dit à l'assistant au début de chaque conversation. La partie intégrée est fournie avec le core et ne peut pas être modifiée. Les instructions de cette application vous appartiennent - l'assistant peut aussi les modifier, si vous le lui demandez : sa modification prend effet une fois que vous l'avez appliquée.",
  )}
</p>

<div class="a-field">
  <span class="a-label"
    >{context.t("This app's instructions (AGENTS.md)", "Instructions de cette application (AGENTS.md)")}</span>
  <textarea
    class="a-input a-instructions"
    rows="14"
    placeholder={context.t(
      'Tell the assistant about this app - its stack, structure, and your conventions.',
      "Décrivez cette application à l'assistant - sa pile technique, sa structure et vos conventions.",
    )}
    bind:value={instructionsDraft}></textarea>
  {#if instructionsWaiting}
    <p class="a-help a-instructions-waiting" role="status">
      {context.t(
        'These instructions hold a change that is not applied yet: the assistant still follows the applied version. Read it before you accept it - apply the pending changes, or save here to accept this text now.',
        "Ces instructions contiennent une modification qui n'est pas encore appliquée : l'assistant suit toujours la version appliquée. Lisez-la avant de l'accepter - appliquez les changements en attente, ou enregistrez ici pour accepter ce texte maintenant.",
      )}
    </p>
  {/if}
  <button class="a-btn" type="button" onclick={saveInstructions}
    >{context.t('Save instructions', 'Enregistrer les instructions')}</button>
</div>

<details class="a-field">
  <summary class="a-label"
    >{context.t('Built-in instructions (read-only)', 'Instructions intégrées (lecture seule)')}</summary>
  <pre class="a-instructions-builtin">{instructionsLoaded
      ? builtInInstructions
      : context.t('Loading...', 'Chargement...')}</pre>
</details>

<style>
  .a-instructions {
    resize: vertical;
    min-height: 8em;
    line-height: 1.45;
  }
  .a-instructions-builtin {
    margin: 6px 0 0;
    padding: 9px;
    border: 1px solid var(--code-border);
    border-radius: 6px;
    background: var(--surface-alt);
    color: var(--code-text);
    font-size: 12px;
    line-height: 1.45;
    white-space: pre-wrap;
    overflow-x: auto;
  }
  /*
   * Settings > Assistant: the example reply under the Technical level choice.
   */
  .a-techlevel-sample {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 4px;
    padding: 9px 11px;
    border-left: 3px solid var(--accent);
    border-radius: 0 6px 6px 0;
    background: var(--surface-alt);
  }
  .a-techlevel-sample p {
    margin: 0;
    font-size: 12.5px;
    line-height: 1.45;
  }
  .a-techlevel-sample code {
    font-size: 11.5px;
  }
  /*
   * Settings > Assistant > Summon shortcut: the current combination as a key
   * cap, or the recording field.
   */
  .a-shortcut-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .a-kbd {
    padding: 4px 10px;
    font-family: ui-monospace, monospace;
    font-size: 13px;
    border: 1px solid light-dark(#cfcfcf, #3a3a40);
    border-bottom-width: 2px;
    border-radius: 6px;
  }
  .a-shortcut-rec {
    min-width: 300px;
    border-color: light-dark(#c2410c, #45454d);
    outline: 2px solid rgba(194, 65, 12, 0.25);
  }
</style>
