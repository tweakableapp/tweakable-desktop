<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Settings > AI: which AI the assistant uses - the provider (a rich dropdown),
  its billing (an API key, or a terminal agent: Claude Code, Codex, Grok Build,
  Antigravity, Mistral Vibe), the model (+ effort), the server URL of a custom
  endpoint - and each terminal agent's version card. Most choices save at once;
  the key, the server URL and a typed model wait for their button, so the leave
  guard asks about them (guardSection). The terminal agents' state and what the
  choice makes of the panel (terminalMode) live in ai.svelte.ts; App.svelte owns
  the Pro dialog, the Claude Code admin dialog and the "Connect an AI" screen.
-->
<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type {
    AgentCliStatus,
    AiBilling,
    AntigravityModelInfo,
    ClaudePermissionMode,
    CodexModelInfo,
    GrokModelsInfo,
    TerminalAgent,
  } from '../../src/shell-bridge';
  // Which AI choices need Tweakable Pro: the core's own rule (pure), so the
  // pills here never drift from what the core enforces.
  import { aiChoiceUsable, aiProviderNeedsPro } from '../../src/ai-pro';
  import { getAssistantContext } from './context.svelte';
  import {
    closeToast,
    flashSaved,
    guardSection,
    panel,
    saveConfig,
    toastError,
    toastOk,
  } from './panel.svelte';
  import { dateTimeText } from './format';
  import { isMac } from './platform';
  import { claudeAdminExplanation, claudeAdminFailure } from './claudeAdmin';
  import {
    CLAUDE_CODE_MODEL_ALIASES,
    EFFORT_LEVELS,
    GROK_PLAN_EFFORT_LEVELS,
    STANDARD_EFFORT_LEVELS,
    antigravityDefaultEfforts,
    antigravityModelChoices,
    effortForModel,
    isClaudeCodeModelAlias,
    runsPlanModels,
    terminalChoiceDefaults,
    type EffortLevel,
  } from './agentModels';
  import {
    agentLabel,
    agentChannelLabel,
    agentUpdatePolicy,
    antigravityMacWarning,
    terminalUnavailable,
    billingLabel,
    billingPhrase,
    claudeAliasLabel,
    claudeTrialNote,
    effortLabel,
    frOf,
    isLocalNoKey,
    modelPlaceholder,
    presetEndpoint,
    providerLabel,
  } from './ai-text';
  import {
    ai,
    agentBridge,
    agentStatusOf,
    freeStartKind,
    refreshAgentStatus,
    setAgentStatus,
  } from './ai.svelte';

  let {
    aiReady,
    onguidedsetup,
    onlicense,
    onpro,
    adminfirst,
  }: {
    /**
     * the panel's readiness check (null = not known yet)
     */
    aiReady: boolean | null;
    /**
     * open the "Connect an AI" screen
     */
    onguidedsetup: () => void;
    /**
     * Settings > License (a locked Pro choice)
     */
    onlicense: () => void;
    /**
     * a Pro choice picked without Pro (`trialEnded`: the Claude Code terminal,
     * its free trial over): App.svelte's Pro dialog names it
     */
    onpro: (choice: string, trialEnded?: boolean) => void;
    /**
     * Windows: the Claude Code terminal's one-time admin permission first
     * (App.svelte's dialog); false = not now, `then` re-runs the pick once it
     * is granted.
     */
    adminfirst: (then: () => Promise<void>) => Promise<boolean>;
  } = $props();

  const context = getAssistantContext();

  /**
   * Draft fields for the settings form (the model + server URL follow the saved
   * config: the $effect below).
   */
  let keyDraft = $state('');
  let modelDraft = $state('');
  /**
   * Base URL for the custom 'openai-compatible' provider (seeded from config;
   * presets use their fixed endpoint and don't show this field).
   */
  let baseURLDraft = $state('');
  /**
   * Live model discovery (the active provider's own model list): the discovered
   * ids populate a dropdown next to the free-text model field. Reset when the
   * provider changes.
   */
  let discoveredModels = $state<string[]>([]);
  let discovering = $state(false);
  let modelStatus = $state('');
  /**
   * "Test connection": a minimal real model call that verifies the active
   * provider config.
   */
  let testing = $state(false);

  /**
   * Bumped when a Pro billing is refused, so the radios re-render on the
   * billing actually in force.
   */
  let billingRenderKey = $state(0);

  /**
   * The providers of Settings > AI, in display order. `pro` = the whole
   * provider needs Pro (Anthropic does not: its API key is free - its Pro
   * billing, the Claude Code terminal, carries its own pill).
   */
  const aiProviders = $derived(
    [
      { value: 'anthropic', label: context.t('Claude (Anthropic)', 'Claude (Anthropic)') },
      { value: 'openai', label: 'OpenAI' },
      { value: 'google', label: context.t('Google Gemini', 'Google Gemini') },
      { value: 'xai', label: context.t('xAI Grok', 'xAI Grok') },
      { value: 'mistral', label: 'Mistral' },
      { value: 'deepseek', label: 'DeepSeek' },
      { value: 'ollama', label: context.t('Ollama (local)', 'Ollama (local)') },
      { value: 'ollama-cloud', label: context.t('Ollama Cloud', 'Ollama Cloud') },
      { value: 'lmstudio', label: context.t('LM Studio (local)', 'LM Studio (local)') },
      { value: 'openrouter', label: 'OpenRouter' },
      { value: 'zai', label: context.t('z.ai (GLM)', 'z.ai (GLM)') },
      { value: 'qwen', label: context.t('Qwen (Alibaba)', 'Qwen (Alibaba)') },
      { value: 'moonshot', label: context.t('Moonshot (Kimi)', 'Moonshot (Kimi)') },
      { value: 'opencode', label: context.t('OpenCode Zen', 'OpenCode Zen') },
      {
        value: 'openai-compatible',
        label: context.t(
          'Custom endpoint (OpenAI-compatible)',
          'Point de terminaison personnalisé (compatible OpenAI)',
        ),
      },
    ].map((p) => ({ ...p, pro: providerNeedsPro(p.value) })),
  );

  /**
   * The Grok Build terminal can run here: xAI's free way in (ai-pro.ts - its
   * API key stays Pro).
   */
  const grokOffered = $derived(ai.terminalAvailable && !!ai.statuses['grok-build']?.supported);

  /**
   * The Antigravity terminal can run here: Google through a Google account,
   * free like its API key.
   */
  const antigravityOffered = $derived(
    ai.terminalAvailable && !!ai.statuses.antigravity?.supported,
  );

  /**
   * The Mistral Vibe terminal can run here: Mistral's free way in (ai-pro.ts -
   * its API key stays Pro).
   */
  const vibeOffered = $derived(ai.terminalAvailable && !!ai.statuses.vibe?.supported);

  /**
   * How many paths the "Connect an AI" screen shows here, in words: its three
   * fixed ones (ConnectAi.svelte), + the Grok card, the Google account card
   * and the Mistral account card where the core offers those terminals (the
   * same tests as App.svelte's).
   * Where the Google account is the free start (ai.svelte.ts freeStartKind),
   * it is one of the three, not a card of its own; while the free start is
   * not known yet, ConnectAi.svelte shows no Google card either.
   */
  const guidedWays = $derived.by(() => {
    const free = freeStartKind();
    const googleCard = antigravityOffered && free !== null && free !== 'google';
    const n = (grokOffered ? 1 : 0) + (googleCard ? 1 : 0) + (vibeOffered ? 1 : 0);
    return [
      context.t('three', 'trois'),
      context.t('four', 'quatre'),
      context.t('five', 'cinq'),
      context.t('six', 'six'),
    ][n];
  });

  /**
   * Does picking this provider need Pro? xAI does not where the Grok Build
   * terminal is offered, nor Mistral where the Mistral Vibe terminal is (like
   * Anthropic: the Pro option - their API key - carries its own pill).
   */
  function providerNeedsPro(provider: string): boolean {
    if (provider === 'xai' && grokOffered) return false;
    if (provider === 'mistral' && vibeOffered) return false;
    return aiProviderNeedsPro(provider);
  }

  /**
   * The provider dropdown (Settings > AI): open state + the highlighted option
   * (keyboard / hover). A hover is a real mousemove, never mouseenter:
   * scrolling the list (End, a long ArrowDown) slides an option under a resting
   * pointer, and Chromium's mouseenter for it would steal the keyboard's
   * highlight.
   */
  let providerMenuOpen = $state(false);
  let providerActive = $state(0);
  const currentProviderOption = $derived(aiProviders.find((p) => p.value === panel.config?.provider));

  function openProviderMenu() {
    const i = aiProviders.findIndex((p) => p.value === panel.config?.provider);
    providerActive = i >= 0 ? i : 0;
    providerMenuOpen = true;
  }

  function closeProviderMenu() {
    providerMenuOpen = false;
  }

  function chooseProvider(provider: string) {
    closeProviderMenu();
    if (provider !== panel.config?.provider) void setProvider(provider);
  }
  // Keep the highlighted option in view while moving through a list taller than
  // the popup.
  $effect(() => {
    if (!providerMenuOpen) return;
    document.getElementById(`a-provider-opt-${providerActive}`)?.scrollIntoView({ block: 'nearest' });
  });

  function providerMenuKeydown(e: KeyboardEvent) {
    const last = aiProviders.length - 1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!providerMenuOpen) return openProviderMenu();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      providerActive = Math.min(last, Math.max(0, providerActive + step));
    } else if (e.key === 'Home' || e.key === 'End') {
      if (!providerMenuOpen) return;
      e.preventDefault();
      providerActive = e.key === 'Home' ? 0 : last;
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!providerMenuOpen) return openProviderMenu();
      chooseProvider(aiProviders[providerActive].value);
    } else if (e.key === 'Escape' && providerMenuOpen) {
      // Close the list only - not Settings around it.
      e.preventDefault();
      e.stopPropagation();
      closeProviderMenu();
    } else if (e.key === 'Tab') {
      closeProviderMenu();
    }
  }

  /**
   * Focus left the dropdown (a click elsewhere, Tab): close it.
   */
  function providerMenuFocusOut(e: FocusEvent) {
    const to = e.relatedTarget as Node | null;
    if (!to || !(e.currentTarget as HTMLElement).contains(to)) closeProviderMenu();
  }

  async function setBilling(billing: AiBilling) {
    if (
      panel.config &&
      !aiChoiceUsable(panel.config.provider, billing, {
        ai: panel.config.aiPro,
        claudeCode: panel.config.claudeCode,
      })
    ) {
      onpro(billingLabel(context, billing), billing === 'claude-code');
      billingRenderKey++;
      return;
    }
    if (billing === 'claude-code' && !(await adminfirst(() => setBilling(billing)))) {
      // Windows: the one-time admin permission comes first - the previous
      // billing stays picked.
      billingRenderKey++;
      return;
    }
    const phrase = billingPhrase(context, billing);
    // The Grok Build terminal starts on Grok's own default model (empty): the
    // xAI API's model names (grok-4...) are not the plan's (grok-4.7...); a
    // Max / Ultra effort moves down to the plan's top level. The Antigravity
    // terminal too: a Gemini API model name is not one of the account's; and
    // the Mistral Vibe terminal: a Mistral API model id is not a Vibe alias
    // (its start fails at once). And back from any of them to the API key:
    // the plan's model names are not the API's - its default (empty) then.
    const defaults = terminalChoiceDefaults(billing, panel.config?.effort);
    const fromPlanModels = billing === 'key' && runsPlanModels(panel.config?.billing);
    await saveConfig(
      context,
      defaults ? { billing, ...defaults } : fromPlanModels ? { billing, model: '' } : { billing },
      context.t(
        `Saved. The assistant now uses ${phrase}.`,
        `Enregistré. L'assistant utilise maintenant ${phrase}.`,
      ),
    );
    clearingKey = false;
  }

  /**
   * Switch the active AI provider, then reseed the per-provider drafts from the
   * newly-active provider's saved values (model + base URL are remembered per
   * provider, so switching is instant and non-destructive). Keys are
   * write-only; hasKey (from config) shows whether one is saved.
   */
  async function setProvider(provider: string) {
    if (providerNeedsPro(provider) && !panel.config?.aiPro) {
      onpro(aiProviders.find((p) => p.value === provider)?.label ?? provider);
      return;
    }
    const label = aiProviders.find((p) => p.value === provider)?.label ?? provider;
    // xAI without Pro: its free option, the Grok Build terminal (its model
    // empty = Grok's default for the plan, see setBilling); Mistral without
    // Pro: the Mistral Vibe terminal the same way.
    const freeTerminal: TerminalAgent | null = panel.config?.aiPro
      ? null
      : provider === 'xai'
        ? 'grok-build'
        : provider === 'mistral'
          ? 'vibe'
          : null;
    const config = await saveConfig(
      context,
      freeTerminal
        ? {
            provider,
            billing: freeTerminal,
            ...terminalChoiceDefaults(freeTerminal, panel.config?.effort),
          }
        : { provider },
      context.t(
        `Saved. The AI provider is now ${label}.`,
        `Enregistré. Le fournisseur d'IA est maintenant ${label}.`,
      ),
    );
    modelDraft = config.model;
    baseURLDraft = config.baseURL;
    keyDraft = '';
    // Discovery results + any test result belong to the previous provider -
    // clear them.
    discoveredModels = [];
    modelStatus = '';
    clearingKey = false;
  }

  /**
   * Ask the active provider's endpoint what models it serves (its own listing
   * endpoint) and populate the dropdown. The free-text field stays the source
   * of truth (a brand-new id can always be typed).
   */
  async function findModels() {
    discovering = true;
    modelStatus = '';
    try {
      const r = await window.assistant.listModels();
      if (r.ok) {
        discoveredModels = r.models;
        modelStatus = r.models.length
          ? `${r.models.length} ${context.t('models found', 'modèles trouvés')}`
          : context.t('No models returned by the server.', 'Aucun modèle renvoyé par le serveur.');
      } else {
        discoveredModels = [];
        modelStatus = r.error;
      }
    } catch (e) {
      discoveredModels = [];
      modelStatus = e instanceof Error ? e.message : String(e);
    } finally {
      discovering = false;
    }
  }

  /**
   * The terminal agents' model dropdowns (agentModels.ts), each with "Other"
   * for a full model name typed in the field below. Both are keyed on the SAVED
   * model, not the draft: typing into the open field must not hide it
   * mid-typing - a listed name returns to the dropdown once saved.
   */
  const OTHER_MODEL = '__other';
  /**
   * Claude Code: its own family aliases (each always means Anthropic's newest
   * model of that family, so the list never goes stale - not a model catalog).
   * The user picked "Other" while the saved value is still an alias: keep the
   * field open until they save or pick an alias again.
   */
  let claudeOtherModelPicked = $state(false);
  const claudeSavedModel = $derived((panel.config?.model ?? '').trim().toLowerCase());
  const claudeModelIsAlias = $derived(isClaudeCodeModelAlias(claudeSavedModel));
  const claudeModelOther = $derived(claudeOtherModelPicked || !claudeModelIsAlias);

  async function pickClaudeModel(value: string) {
    if (value === OTHER_MODEL) {
      // Open the field empty for a full model name (the placeholder shows an
      // example); until it is saved, the AI section reads as unsaved like any
      // other typed model.
      claudeOtherModelPicked = true;
      if (claudeModelIsAlias) modelDraft = '';
      return;
    }
    claudeOtherModelPicked = false;
    await pickModel(value);
  }

  /**
   * Codex: its OWN catalog - the models shipped inside the Codex version in use
   * (the core reads it from the binary, codex.ts parseCodexModels; re-read when
   * the version changes) - plus "Codex default" (an empty model: Codex picks,
   * best with a ChatGPT plan). null = no list (not installed yet, or
   * unreadable): the free-text field alone. Each model lists the reasoning
   * levels it supports, which the Effort choice follows.
   */
  let codexModels = $state<CodexModelInfo[] | null>(null);
  let codexOtherModelPicked = $state(false);
  /**
   * The model saved for the chosen terminal agent (Codex, Grok Build,
   * Antigravity: each lists its own models), as written.
   */
  const savedModel = $derived((panel.config?.model ?? '').trim());
  const codexModelInfo = $derived(codexModels?.find((m) => m.id === savedModel) ?? null);
  const codexModelOther = $derived(
    codexOtherModelPicked || (savedModel !== '' && !codexModelInfo),
  );
  const codexModelList = $derived(ai.codexChosen && !!codexModels?.length);
  $effect(() => {
    if (!ai.codexChosen || !ai.statuses.codex?.installed) return;
    const version = ai.statuses.codex.version;
    void window.shell.codex
      .models()
      .then((models) => {
        // Still the version in use (a later read is not overwritten by an
        // earlier one).
        if (ai.statuses.codex?.version === version) codexModels = models;
      })
      .catch(() => (codexModels = null));
  });

  async function pickCodexModel(value: string) {
    if (value === OTHER_MODEL) {
      // The field opens on the saved name (empty = Codex's default) to edit or
      // replace.
      codexOtherModelPicked = true;
      return;
    }
    codexOtherModelPicked = false;
    await pickListedModel(value, codexModels?.find((m) => m.id === value) ?? null);
  }

  /**
   * Save a model picked in an agent's own list (Codex, Antigravity), whose
   * `info` names the levels it supports ("" = the agent's default model, no
   * `info`): the effort is kept when the model has it, else saved with it as
   * the nearest level the model does have.
   */
  async function pickListedModel(
    value: string,
    info: { name: string; efforts: readonly EffortLevel[] } | null,
  ) {
    const effort = (panel.config?.effort ?? 'high') as EffortLevel;
    const nextEffort = info ? effortForModel(effort, info.efforts) : effort;
    if (nextEffort === effort) {
      // (Not pickModel: it ignores an empty id, and "" here is the agent's
      // default.)
      modelDraft = value;
      await saveModel();
      return;
    }
    // The current effort is above what this model supports: saved together with
    // the nearest level it does support, and the message says so.
    modelDraft = value;
    const name = info?.name ?? value;
    const level = effortLabel(context, nextEffort);
    const config = await saveConfig(
      context,
      { model: value, effort: nextEffort },
      context.t(
        `Saved. The model is now ${name}. It does not offer that effort, so Effort is now ${level}.`,
        `Enregistré. Le modèle est maintenant ${name}. Il n'offre pas cet effort, donc l'effort est maintenant ${level}.`,
      ),
    );
    modelDraft = config.model;
  }

  /**
   * Grok Build: the signed-in account's models (the core runs `grok models` in
   * the cage with the user's grok-home - the plan decides the list), plus "Grok
   * default" (an empty model: Grok picks, best with a plan). Signed out or
   * unreadable: the free-text field alone (Grok's built-in list then is not
   * the plan's).
   */
  let grokModels = $state<GrokModelsInfo | null>(null);
  let grokOtherModelPicked = $state(false);
  const grokModelList = $derived(
    ai.grokChosen && !!grokModels?.signedIn && grokModels.models.length > 0,
  );
  const grokModelOther = $derived(
    grokOtherModelPicked ||
      (savedModel !== '' && !(grokModels?.models.includes(savedModel) ?? false)),
  );
  $effect(() => {
    if (!ai.grokChosen || !ai.statuses['grok-build']?.installed) return;
    const version = ai.statuses['grok-build'].version;
    void window.shell.grokBuild
      .models()
      .then((models) => {
        if (ai.statuses['grok-build']?.version === version) grokModels = models;
      })
      .catch(() => (grokModels = null));
  });

  async function pickGrokModel(value: string) {
    if (value === OTHER_MODEL) {
      grokOtherModelPicked = true;
      return;
    }
    grokOtherModelPicked = false;
    // (Not pickModel: "" here is Grok's default.)
    modelDraft = value;
    await saveModel();
  }

  /**
   * Antigravity: the signed-in account's models (the core runs `agy models` in
   * the cage with the user's antigravity-home), plus "Antigravity default" (an
   * empty model: Antigravity picks). Google lists one row per model and level;
   * the dropdown offers each model once and the Effort choice takes its levels
   * (agentModels.ts antigravityModelChoices). Signed out or unreadable: the
   * free-text field alone.
   */
  let antigravityRows = $state<AntigravityModelInfo[] | null>(null);
  let antigravityOtherModelPicked = $state(false);
  const antigravityModels = $derived(antigravityModelChoices(antigravityRows ?? []));
  const antigravityModelInfo = $derived(
    antigravityModels.find((m) => m.id === savedModel) ?? null,
  );
  const antigravityModelList = $derived(ai.antigravityChosen && antigravityModels.length > 0);
  const antigravityModelOther = $derived(
    antigravityOtherModelPicked || (savedModel !== '' && !antigravityModelInfo),
  );
  $effect(() => {
    if (!ai.antigravityChosen || !ai.statuses.antigravity?.installed) return;
    const version = ai.statuses.antigravity.version;
    void window.shell.antigravity
      .models()
      .then((rows) => {
        if (ai.statuses.antigravity?.version === version) antigravityRows = rows;
      })
      .catch(() => (antigravityRows = null));
  });

  async function pickAntigravityModel(value: string) {
    if (value === OTHER_MODEL) {
      antigravityOtherModelPicked = true;
      return;
    }
    antigravityOtherModelPicked = false;
    // Its default model (""): the effort stays within the levels the
    // account's models have (which model Antigravity picks is not known here).
    await pickListedModel(
      value,
      antigravityModels.find((m) => m.id === value) ?? {
        name: context.t('Antigravity default', "Modèle par défaut d'Antigravity"),
        efforts: antigravityDefaultEfforts(antigravityModels),
      },
    );
  }

  /**
   * The Effort choices: a listed Codex model's own levels; Codex with its
   * default or an unlisted model (levels unknown) the whole scale; a listed
   * Antigravity model's own levels, its default model the levels of the
   * account's models; every other choice the standard five (+ the saved one
   * when it is outside them - e.g. Codex's Ultra while another AI is chosen,
   * which runs as Max).
   */
  const effortLevels = $derived<readonly EffortLevel[]>(
    ai.grokChosen
      ? GROK_PLAN_EFFORT_LEVELS
      : ai.antigravityChosen
        ? antigravityModelInfo?.efforts.length
          ? antigravityModelInfo.efforts
          : savedModel === ''
            ? antigravityDefaultEfforts(antigravityModels)
            : STANDARD_EFFORT_LEVELS
        : !ai.codexChosen
          ? STANDARD_EFFORT_LEVELS
          : codexModelInfo?.efforts.length
            ? codexModelInfo.efforts
            : EFFORT_LEVELS,
  );
  const effortDefault = $derived<EffortLevel>(
    ai.codexChosen && codexModelInfo?.defaultEffort ? codexModelInfo.defaultEffort : 'high',
  );

  function effortOptionLabel(level: EffortLevel): string {
    const label = effortLabel(context, level);
    if (!effortLevels.includes(level)) {
      if (ai.grokChosen) {
        const xhigh = effortLabel(context, 'xhigh');
        return context.t(
          `${label} (runs as ${xhigh} in Grok Build)`,
          `${label} (${xhigh} dans Grok Build)`,
        );
      }
      return level === 'ultra' && !ai.codexChosen
        ? context.t('Ultra (Codex only - runs as Max here)', 'Ultra (Codex seulement - Max ici)')
        : context.t(`${label} (not offered by this model)`, `${label} (non offert par ce modèle)`);
    }
    return level === effortDefault ? context.t(`${label} (default)`, `${label} (défaut)`) : label;
  }

  /**
   * Pick a discovered model from the dropdown: set the field and save it in one
   * step.
   */
  async function pickModel(id: string) {
    if (!id) return;
    modelDraft = id;
    await saveModel();
  }

  /**
   * Verify the current provider/model/key/endpoint actually works (a minimal
   * real model call).
   */
  async function testConnection() {
    testing = true;
    closeToast();
    try {
      const r = await window.assistant.testConnection();
      if (r.ok) toastOk(context.t('Connected - the model responded.', 'Connecté - le modèle a répondu.'));
      else toastError(r.error || context.t('The connection test failed.', 'Le test de connexion a échoué.'));
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      testing = false;
    }
  }

  async function saveKey() {
    await saveConfig(context, { key: keyDraft });
    keyDraft = '';
    clearingKey = false;
  }

  /**
   * Delete the saved API key for the ACTIVE provider (the icon button next to
   * Save key, shown only when a key is saved). An empty key write clears the
   * vault entry, so config.hasKey flips false (the "(saved)" tag + the clear
   * button disappear, and the not-configured banner returns). Two-step:
   * clearingKey gates a small inline confirm so a stray click can't wipe a key.
   */
  let clearingKey = $state(false);

  async function clearKey() {
    await saveConfig(
      context,
      { key: '' },
      context.t('Saved. The API key was removed.', 'Enregistré. La clé API a été retirée.'),
    );
    keyDraft = '';
    clearingKey = false;
  }

  async function saveBaseURL() {
    // The field shows the saved value, so it does not read as unsaved.
    baseURLDraft = (await saveConfig(context, { baseURL: baseURLDraft.trim() })).baseURL;
  }

  async function saveModel() {
    // Send the raw value - the core applies the Claude default for an empty
    // Anthropic model, and leaves other providers empty (they then prompt for a
    // model id).
    const { model } = await saveConfig(context, { model: modelDraft.trim() }, false);
    // Show what was saved (the default for an emptied Anthropic model), so it
    // does not read as unsaved.
    modelDraft = model;
    // A saved listed name goes back to the agent's dropdown; any other name
    // keeps the field open.
    claudeOtherModelPicked = false;
    codexOtherModelPicked = false;
    grokOtherModelPicked = false;
    antigravityOtherModelPicked = false;
    flashSaved(
      context,
      model
        ? context.t(`Saved. The model is now ${model}.`, `Enregistré. Le modèle est maintenant ${model}.`)
        : undefined,
    );
  }

  /**
   * The Claude Code terminal's trial beside its "Pro" pill ('' with Pro).
   */
  const claudeTrial = $derived(
    panel.config ? claudeTrialNote(context, panel.config.claudeCode) : '',
  );

  /**
   * ...and what happens after it, in the Claude Code help (while it runs).
   */
  const claudeTrialHelp = $derived.by(() => {
    const n = panel.config?.claudeCode.daysLeft ?? 0;
    return panel.config?.claudeCode.started
      ? context.t(
          `Its free trial ends in ${n} ${n === 1 ? 'day' : 'days'} on this computer; after that, it needs Tweakable Pro (a single payment, no subscription).`,
          `Son essai gratuit se termine dans ${n} ${n === 1 ? 'jour' : 'jours'} sur cet ordinateur ; ensuite, il demande Tweakable Pro (un seul paiement, sans abonnement).`,
        )
      : context.t(
          `It is free for ${n} days on this computer, counted from its first start; after that, it needs Tweakable Pro (a single payment, no subscription).`,
          `Il est gratuit pendant ${n} jours sur cet ordinateur, à compter de son premier démarrage ; ensuite, il demande Tweakable Pro (un seul paiement, sans abonnement).`,
        );
  });

  /**
   * What the locked choice is called in Settings > AI's notice: the provider
   * when it is the Pro one, else the billing option.
   */
  const aiLockedChoice = $derived(
    !panel.config
      ? ''
      : providerNeedsPro(panel.config.provider)
        ? (currentProviderOption?.label ?? panel.config.provider)
        : billingLabel(context, panel.config.billing),
  );

  /**
   * "Check for updates now" in a terminal agent's version block (the agents'
   * state + its refresh: ai.svelte.ts): the result is one toast. Only the
   * chosen agent's block shows, so the agents share its messages.
   */
  async function checkAgentUpdate(agent: TerminalAgent): Promise<void> {
    closeToast();
    const name = agentLabel(agent);
    const shown = agentStatusOf(agent);
    if (shown) setAgentStatus(agent, { ...shown, updating: true });
    const before = shown?.version;
    const st = await agentBridge(agent).checkUpdate();
    setAgentStatus(agent, st);
    if (st.lastCheckError) {
      toastError(st.lastCheckError);
    } else if (st.version !== before) {
      toastOk(
        context.t(
          `${name} ${st.version} passed its test. It is used from the next start (New chat).`,
          `${name} ${st.version} a réussi son test. Il est utilisé dès le prochain démarrage (Nouvelle conversation).`,
        ),
      );
    } else if (st.lastTest && !st.lastTest.ok && st.lastTest.version === st.latestStable) {
      const v = st.lastTest.version;
      const detail = st.lastTest.detail;
      toastError(
        st.lastTestSkipped
          ? context.t(
              `${name} ${v} failed its test and is skipped: ${detail}`,
              `${name} ${v} a échoué à son test et est ignoré : ${detail}`,
            )
          : context.t(
              `${name} ${v} could not be installed; it is tried again at the next check: ${detail}`,
              `${name} ${v} n'a pas pu être installé ; il sera réessayé à la prochaine vérification : ${detail}`,
            ),
      );
    } else {
      toastOk(context.t(`${name} is up to date.`, `${name} est à jour.`));
    }
  }

  async function rollbackAgentVersion(agent: TerminalAgent): Promise<void> {
    closeToast();
    const prev = agentStatusOf(agent)?.previous;
    const res = await agentBridge(agent).rollback();
    await refreshAgentStatus(agent);
    if (res.ok) {
      toastOk(
        context.t(
          `Rolled back to ${agentLabel(agent)} ${prev}. It is used from the next start (New chat).`,
          `Retour à ${agentLabel(agent)} ${prev}. Il est utilisé dès le prochain démarrage (Nouvelle conversation).`,
        ),
      );
    } else {
      toastError(res.error || context.t('The roll back failed.', 'Le retour en arrière a échoué.'));
    }
  }
  /**
   * Windows: the one-time admin permission the caged terminal needs
   * (claudeAdmin.ts) - checked only while "Claude Code terminal" is picked, so
   * nothing is asked of anyone who never chooses it.
   */
  let claudeAdmin = $state<{ needed: boolean; folders: string[] } | null>(null);
  let claudeAdminBusy = $state(false);
  /**
   * the last grant failed: its button says "Try again"
   */
  let claudeAdminFailed = $state(false);
  $effect(() => {
    if (!(ai.terminalAvailable && ai.claudeCodeChosen)) {
      claudeAdmin = null;
      claudeAdminFailed = false;
      return;
    }
    void window.shell.claudeCode.adminStatus().then((st) => (claudeAdmin = st));
  });

  /**
   * This section's own button for that permission (picking the terminal asks
   * through App.svelte's dialog: adminfirst).
   */
  async function allowClaudeAdmin(): Promise<void> {
    claudeAdminBusy = true;
    closeToast();
    try {
      const res = await window.shell.claudeCode.adminGrant();
      claudeAdmin = await window.shell.claudeCode.adminStatus();
      claudeAdminFailed = !res.ok;
      if (res.ok) {
        toastOk(
          context.t('Done. The Claude Code terminal can start.', 'C’est fait. Le terminal Claude Code peut démarrer.'),
        );
      } else {
        toastError(claudeAdminFailure(context, res));
      }
    } finally {
      claudeAdminBusy = false;
    }
  }

  /**
   * The model / server URL drafts follow the SAVED values (seeded on open, then
   * after a provider switch, a pick, a save or a reloaded config); a draft
   * being typed stays while its saved value does not change.
   */
  let seededModel: string | undefined;
  let seededBaseURL: string | undefined;
  $effect(() => {
    const model = panel.config?.model;
    const baseURL = panel.config?.baseURL;
    untrack(() => {
      if (model !== undefined && model !== seededModel) {
        seededModel = model;
        modelDraft = model;
      }
      if (baseURL !== undefined && baseURL !== seededBaseURL) {
        seededBaseURL = baseURL;
        baseURLDraft = baseURL;
      }
    });
  });

  onMount(() =>
    guardSection('ai', {
      pending: () => {
        const out: string[] = [];
        if (!panel.config) return out;
        if (keyDraft) out.push(context.t('The API key', 'La clé API'));
        if (panel.config.provider === 'openai-compatible' && baseURLDraft.trim() !== panel.config.baseURL) {
          out.push(context.t('The server URL', "L'URL du serveur"));
        }
        if (modelDraft.trim() !== panel.config.model) out.push(context.t('The model', 'Le modèle'));
        return out;
      },
      discard: () => {
        if (!panel.config) return;
        keyDraft = '';
        modelDraft = panel.config.model;
        claudeOtherModelPicked = false;
        codexOtherModelPicked = false;
        grokOtherModelPicked = false;
        antigravityOtherModelPicked = false;
        baseURLDraft = panel.config.baseURL;
      },
      save: async () => {
        if (keyDraft) await saveKey();
        if (panel.config?.provider === 'openai-compatible' && baseURLDraft.trim() !== panel.config.baseURL) {
          await saveBaseURL();
        }
        if (panel.config && modelDraft.trim() !== panel.config.model) await saveModel();
      },
    }),
  );
</script>

<!-- A provider's billing choice between its terminal agent - a program that
     replaces the chat, signed in with the user's own plan - and an API key
     (Codex, Grok Build, Antigravity, Mistral Vibe; Claude Code's has its trial
     and its Windows permission), shown where the core offers that agent or once
     it is chosen; then the agent's help and version. -->
{#snippet terminalBilling(
  agent: TerminalAgent,
  choiceLabel: string,
  help: string,
  keyNeedsPro = false,
)}
  {@const offered = ai.terminalAvailable && !!ai.statuses[agent]?.supported}
  {@const status = ai.statuses[agent]}
  {#if offered || ai.chosenAgent === agent}
    {#key billingRenderKey}
      <div class="a-field" role="radiogroup" aria-labelledby="billing-{agent}">
        <span class="a-label" id="billing-{agent}">{context.t('Billing', 'Facturation')}</span>
        <label
          ><input
            type="radio"
            name="billing"
            checked={panel.config?.billing === agent}
            onchange={() => setBilling(agent)} />
          {choiceLabel}</label
        >
        <label
          ><input
            type="radio"
            name="billing"
            checked={panel.config?.billing !== agent}
            onchange={() => setBilling('key')} />
          {context.t('Use my own API key', 'Utiliser ma propre clé API')}
          {#if keyNeedsPro && !panel.config?.aiPro}<span class="a-pro-pill">Pro</span>{/if}</label
        >
      </div>
    {/key}
    {#if ai.chosenAgent === agent}
      <p class="a-help">{ai.terminalAvailable ? help : terminalUnavailable(context, agent)}</p>
      <!-- macOS: Antigravity's cage has to let it listen on the network
           there - said here for as long as it is the choice, and on its
           consent card. -->
      {#if agent === 'antigravity' && isMac && ai.terminalAvailable}
        <div class="a-warn" role="note">{antigravityMacWarning(context)}</div>
      {/if}
      {#if offered && status}
        {@render agentVersion(agent, status)}
      {/if}
    {/if}
  {/if}
{/snippet}

<!-- A terminal agent's version block in Settings > AI (Claude Code / Codex /
     Grok Build / Antigravity - agent-updates.ts): the version in use, its
     channel at the last check, the last test, "Check for updates now" +
     rollback. -->
{#snippet agentVersion(agent: TerminalAgent, cc: AgentCliStatus)}
  {@const name = agentLabel(agent)}
  <div class="a-field a-cc-version">
    <span class="a-label">{context.t(`${name} version`, `Version ${frOf(name)}`)}</span>
    <ul class="a-cc-facts">
      <li>
        {#if cc.installed}
          {context.t('In use:', 'En usage :')} <strong>{cc.version}</strong>
          {#if cc.version === cc.pinned}
            {context.t(
              '(the version this Tweakable core was tested with)',
              '(la version avec laquelle ce coeur Tweakable a été testé)',
            )}
          {/if}
        {:else}
          {context.t(
            `Not installed yet: ${cc.version} is downloaded the first time the terminal starts.`,
            `Pas encore installé : ${cc.version} est téléchargé au premier démarrage du terminal.`,
          )}
        {/if}
      </li>
      <li>
        {agentChannelLabel(context, agent)}
        {#if cc.latestStable}<strong>{cc.latestStable}</strong>{:else}{context.t(
            'not checked yet',
            'pas encore vérifiée',
          )}{/if}
        {#if cc.lastCheckAt}
          ({context.t('checked', 'vérifiée le')} {dateTimeText(context, cc.lastCheckAt)})
        {/if}
        {#if cc.lastCheckError}
          - {context.t('the last check failed:', 'la dernière vérification a échoué :')}
          {cc.lastCheckError}
        {/if}
      </li>
      {#if cc.lastTest}
        <li>
          {context.t('Last tested:', 'Dernier test :')} <strong>{cc.lastTest.version}</strong>
          -
          {#if cc.lastTest.ok}
            <span class="a-cc-ok">{context.t('passed', 'réussi')}</span>
          {:else}
            <span class="a-cc-failed">{context.t('failed', 'échoué')}</span>:
            {cc.lastTest.detail}
          {/if}
          ({dateTimeText(context, cc.lastTest.at)})
        </li>
      {/if}
      {#if cc.previous}
        <li>
          {context.t('Previous version kept:', 'Version précédente conservée :')}
          <strong>{cc.previous}</strong>
        </li>
      {/if}
    </ul>
    <span class="a-help">
      {agentUpdatePolicy(context, agent)}
      {#if !cc.autoUpdates}
        {context.t(
          '(Automatic checks are off on this launch.)',
          '(Les vérifications automatiques sont désactivées pour ce lancement.)',
        )}
      {/if}
    </span>
    <div class="a-btn-row">
      <button
        class="a-btn"
        type="button"
        disabled={cc.updating}
        onclick={() => checkAgentUpdate(agent)}
        >{cc.updating
          ? context.t('Checking and testing...', 'Vérification et test...')
          : context.t('Check for updates now', 'Vérifier les mises à jour')}</button>
      {#if cc.previous}
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={cc.updating}
          onclick={() => rollbackAgentVersion(agent)}
          >{context.t(`Roll back to ${cc.previous}`, `Revenir à ${cc.previous}`)}</button>
      {/if}
    </div>
  </div>
{/snippet}


<!-- The current provider + model at a glance, under the title and above the
     Provider field (in terminal mode: the agent that runs in the panel).
     Otherwise shown only when the AI is actually USABLE (a model selected AND
     its credentials in place): aiReady gates it so this can't claim a "current
     model" while the panel's own banner says the AI is not set up yet. Same
     readiness signal as that banner (checkAiReady). -->
{#if ai.terminalMode && panel.config}
  <p class="a-current-model">
    <span class="a-current-model-name"
      >{ai.terminalAgentName}{panel.config.model ? ` - ${panel.config.model}` : ''}</span>
    {context.t('runs in the assistant panel', "s'exécute dans le panneau de l'assistant")}
  </p>
{:else if panel.config?.model && aiReady === true}
  <p class="a-current-model">
    <span class="a-current-model-name"
      >{providerLabel(context, panel.config.provider)} - {panel.config.model}</span>
    {context.t('is the current model', 'est le modèle actuel')}
  </p>
{/if}

<!-- The beginner's way: the "Connect an AI" screen (ConnectAi.svelte) - its
     paths with their steps (three to five: guidedWays), instead of every
     provider and billing option below. -->
<div class="a-guided">
  <span>
    {context.t(
      `Not sure what to choose? The guided setup offers ${guidedWays} simple ways, step by step.`,
      `Vous hésitez ? La configuration guidée propose ${guidedWays} façons simples, pas à pas.`,
    )}
  </span>
  <button class="a-btn a-btn-ghost" type="button" onclick={onguidedsetup}>
    {context.t('Guided setup', 'Configuration guidée')}
  </button>
</div>

<!-- Save key + (when a key is saved) a small icon button to clear it, shared by
     the Anthropic and the per-provider key fields. Clearing takes a
     confirmation (clearingKey) so a stray click cannot wipe a saved key. -->
{#snippet keySaveRow()}
  <div class="a-key-row">
    <button class="a-btn a-key-save" type="button" onclick={saveKey} disabled={!keyDraft}
      >{context.t('Save key', 'Enregistrer la clé')}</button>
    {#if panel.config?.hasKey && !clearingKey}
      <button
        class="a-icon-btn a-key-clear"
        type="button"
        title={context.t('Clear the saved key', 'Effacer la clé enregistrée')}
        aria-label={context.t('Clear the saved key', 'Effacer la clé enregistrée')}
        onclick={() => (clearingKey = true)}>
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true">
          <path d="M3 6h18" />
          <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          <path d="M6 6l1 14a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-14" />
        </svg>
      </button>
    {/if}
  </div>
  {#if clearingKey}
    <div class="a-key-confirm">
      <span
        >{context.t(
          'Clear the saved key for this provider?',
          'Effacer la clé enregistrée pour ce fournisseur ?',
        )}</span>
      <button
        class="a-btn a-btn-ghost"
        type="button"
        onclick={() => (clearingKey = false)}>{context.t('Cancel', 'Annuler')}</button>
      <button class="a-btn a-btn-danger" type="button" onclick={clearKey}
        >{context.t('Clear key', 'Effacer la clé')}</button>
    </div>
  {/if}
{/snippet}

<h2>{context.t('Provider and access', 'Fournisseur et accès')}</h2>
<div class="a-field">
  <span class="a-label" id="a-provider-label">{context.t('Provider', 'Fournisseur')}</span>
  <!-- A rich dropdown (a native <select> cannot hold the "Pro" pill): the ARIA
       select-only combobox - a button + a listbox. Focus stays on the button;
       the highlighted option is its aria-activedescendant. -->
  <div class="a-rsel" onfocusout={providerMenuFocusOut}>
    <button
      class="a-input a-rsel-btn"
      type="button"
      role="combobox"
      aria-haspopup="listbox"
      aria-controls="a-provider-list"
      aria-expanded={providerMenuOpen}
      aria-labelledby="a-provider-label"
      aria-activedescendant={providerMenuOpen ? `a-provider-opt-${providerActive}` : undefined}
      onclick={() => (providerMenuOpen ? closeProviderMenu() : openProviderMenu())}
      onkeydown={providerMenuKeydown}>
      <span class="a-rsel-text">{currentProviderOption?.label ?? panel.config?.provider ?? ''}</span>
      {#if currentProviderOption?.pro}<span class="a-pro-pill">Pro</span>{/if}
      <svg class="a-rsel-chev" viewBox="0 0 24 24" aria-hidden="true"
        ><polyline points="6 9 12 15 18 9" /></svg>
    </button>
    {#if providerMenuOpen}
      <ul
        class="a-rsel-list"
        id="a-provider-list"
        role="listbox"
        aria-labelledby="a-provider-label">
        {#each aiProviders as p, i (p.value)}
          <li
            id="a-provider-opt-{i}"
            role="option"
            aria-selected={p.value === panel.config?.provider}
            class:a-rsel-active={i === providerActive}
            onmousedown={(e) => e.preventDefault()}
            onmousemove={() => (providerActive = i)}
            onclick={() => chooseProvider(p.value)}
            onkeydown={providerMenuKeydown}>
            <span class="a-rsel-text">{p.label}</span>
            {#if p.pro}<span class="a-pro-pill">Pro</span>{/if}
            {#if p.value === panel.config?.provider}<span class="a-rsel-check" aria-hidden="true"
                >✓</span>{/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</div>

{#if ai.aiLocked}
  <!-- The saved choice needs Tweakable Pro and none is registered, or its
       free trial is over (src/ai-pro.ts): the radio below still shows it
       selected, so say right here why the assistant cannot use it. -->
  <div class="a-warn a-ai-locked" role="status">
    <span>
      {#if ai.claudeTrialEnded && panel.config?.claudeCode.clockBehind}
        {context.t(
          "The Claude Code terminal's free trial is on hold: this computer's date is set before the last time it ran. Set the right date to get its remaining days back, register your Pro serial, or pick an option without the Pro badge (OpenAI, Claude with your own API key, Google Gemini).",
          "L'essai gratuit du terminal Claude Code est en pause : la date de cet ordinateur est antérieure à sa dernière utilisation. Remettez la bonne date pour retrouver ses jours restants, enregistrez votre numéro de série Pro, ou choisissez une option sans le badge Pro (OpenAI, Claude avec votre propre clé API, Google Gemini).",
        )}
      {:else if ai.claudeTrialEnded}
        {context.t(
          "The Claude Code terminal's free trial has ended on this computer, so the assistant cannot use it anymore. Register your Pro serial to keep using it, or pick an option without the Pro badge (OpenAI, Claude with your own API key, Google Gemini).",
          "L'essai gratuit du terminal Claude Code est terminé sur cet ordinateur : l'assistant ne peut donc plus l'utiliser. Enregistrez votre numéro de série Pro pour continuer à l'utiliser, ou choisissez une option sans le badge Pro (OpenAI, Claude avec votre propre clé API, Google Gemini).",
        )}
      {:else}
      {context.t(
        `${aiLockedChoice} needs Tweakable Pro, and no Pro license is registered, so the assistant cannot use it. Register your Pro serial, or pick an option without the Pro badge (OpenAI, Claude with your own API key, Google Gemini).`,
        `${aiLockedChoice} demande Tweakable Pro, et aucune licence Pro n'est enregistrée : l'assistant ne peut donc pas l'utiliser. Enregistrez votre numéro de série Pro, ou choisissez une option sans le badge Pro (OpenAI, Claude avec votre propre clé API, Google Gemini).`,
      )}
      {/if}
    </span>
    <div class="a-btn-row">
      <button class="a-btn" type="button" onclick={onlicense}
        >{context.t('Enter a Pro serial', 'Saisir un numéro de série Pro')}</button>
    </div>
  </div>
{/if}

{#if panel.config?.provider === 'anthropic'}
  {#key billingRenderKey}
  <div class="a-field">
    <span class="a-label">{context.t('Billing', 'Facturation')}</span>
    {#if ai.terminalAvailable || ai.claudeCodeChosen}
      <!-- Anthropic's own Claude Code in a terminal that replaces the chat -
           the way to use a Claude subscription. Where the core offers it. -->
      <label
        ><input
          type="radio"
          name="billing"
          checked={panel.config?.billing === 'claude-code'}
          onchange={() => setBilling('claude-code')} />
        {context.t(
          'Claude Code terminal (allow subscription)',
          "Terminal Claude Code (permet l'abonnement)",
        )}
        <span class="a-pro-pill">Pro</span>
        {#if claudeTrial}<span class="a-trial-note">{claudeTrial}</span>{/if}</label
      >
    {/if}
    <label
      ><input
        type="radio"
        name="billing"
        checked={panel.config?.billing === 'key'}
        onchange={() => setBilling('key')} />
      {context.t('Use my own API key', 'Utiliser ma propre clé API')}</label
    >
  </div>
  {/key}

  {#if panel.config?.billing === 'claude-code'}
    <p class="a-help" hidden={ai.aiLocked}>
      {ai.terminalAvailable
        ? context.t(
            "The assistant panel runs Claude Code, Anthropic's own program, in the app folder instead of the chat. Sign in inside it with your Claude account (Pro or Max) or an API key. Pick another option above to go back to the chat.",
            "Le panneau de l'assistant exécute Claude Code, le programme d'Anthropic, dans le dossier de l'application à la place de la discussion. Connectez-vous dans Claude Code avec votre compte Claude (Pro ou Max) ou une clé API. Choisissez une autre option ci-dessus pour revenir à la discussion.",
          ) + (panel.config?.claudeCode.state === 'trial' ? ' ' + claudeTrialHelp : '')
        : terminalUnavailable(context, 'claude-code')}
    </p>
    {#if claudeAdmin?.needed}
      <div class="a-field">
        <span class="a-label"
          >{context.t('One-time Windows permission', 'Permission Windows unique')}</span>
        <span class="a-help">{claudeAdminExplanation(context, claudeAdmin.folders)}</span>
          <div class="a-btn-row">
            <button
              class="a-btn"
              type="button"
              disabled={claudeAdminBusy}
              onclick={allowClaudeAdmin}
              >{claudeAdminBusy
                ? context.t('Waiting for Windows...', 'En attente de Windows...')
                : claudeAdminFailed
                  ? context.t('Try again', 'Réessayer')
                  : context.t('Allow (administrator)', 'Autoriser (administrateur)')}</button>
          </div>
      </div>
    {/if}
    {#if ai.terminalAvailable && ai.statuses['claude-code']?.supported}
      {@render agentVersion('claude-code', ai.statuses['claude-code'])}
    {/if}
  {:else}
    <div class="a-field">
      <span class="a-label"
        >{context.t('Anthropic API key', 'Clé API Anthropic')}
        {#if panel.config?.hasKey}<span class="a-connected">{context.t('(saved)', '(enregistrée)')}</span>{/if}</span>
      <input class="a-input" type="password" placeholder="sk-ant-..." bind:value={keyDraft} />
      {@render keySaveRow()}
    </div>
  {/if}
{:else}
  {#if panel.config?.provider === 'openai'}
    {@render terminalBilling(
      'codex',
      context.t('Codex terminal (allow ChatGPT plan)', 'Terminal Codex (permet le forfait ChatGPT)'),
      context.t(
        "The assistant panel runs Codex, OpenAI's own program, in the app folder instead of the chat. Sign in inside it with your ChatGPT account or an OpenAI API key. Pick another option above to go back to the chat.",
        "Le panneau de l'assistant exécute Codex, le programme d'OpenAI, dans le dossier de l'application à la place de la discussion. Connectez-vous dans Codex avec votre compte ChatGPT ou une clé API OpenAI. Choisissez une autre option ci-dessus pour revenir à la discussion.",
      ),
    )}
  {/if}
  {#if panel.config?.provider === 'xai'}
    <!-- Free in Tweakable (ai-pro.ts); xAI's API key stays a Pro choice. -->
    {@render terminalBilling(
      'grok-build',
      context.t(
        'Grok Build terminal (allow X Subscription plan)',
        "Terminal Grok Build (permet le forfait de l'abonnement X)",
      ),
      context.t(
        "The assistant panel runs Grok Build, xAI's own program, in the app folder instead of the chat. Sign in inside it with your xAI account (an X Subscription plan). Pick another option above to go back to the chat.",
        "Le panneau de l'assistant exécute Grok Build, le programme de xAI, dans le dossier de l'application à la place de la discussion. Connectez-vous dans Grok Build avec votre compte xAI (un forfait de l'abonnement X). Choisissez une autre option ci-dessus pour revenir à la discussion.",
      ),
      true,
    )}
  {/if}
  {#if panel.config?.provider === 'google'}
    <!-- Its free tier or a Google AI plan, free in Tweakable like the Gemini
         API key. Google's own check of the account ("Verify your info to
         continue") stops some first sign-ins: named in the help so it does
         not read as a Tweakable fault. -->
    {@render terminalBilling(
      'antigravity',
      context.t(
        'Antigravity terminal (allow Google account)',
        'Terminal Antigravity (permet le compte Google)',
      ),
      context.t(
        "The assistant panel runs Antigravity, Google's own program, in the app folder instead of the chat. Sign in inside it with your Google account. Google may ask you to verify your account once: that check is Google's own. Pick another option above to go back to the chat.",
        "Le panneau de l'assistant exécute Antigravity, le programme de Google, dans le dossier de l'application à la place de la discussion. Connectez-vous dans Antigravity avec votre compte Google. Google peut vous demander de vérifier votre compte une fois : cette vérification est celle de Google. Choisissez une autre option ci-dessus pour revenir à la discussion.",
      ),
    )}
  {/if}
  {#if panel.config?.provider === 'mistral'}
    <!-- Free in Tweakable (ai-pro.ts); Mistral's API key stays a Pro
         choice. -->
    {@render terminalBilling(
      'vibe',
      context.t(
        'Mistral Vibe terminal (allow Mistral account)',
        'Terminal Mistral Vibe (permet le compte Mistral)',
      ),
      context.t(
        "The assistant panel runs Mistral Vibe, Mistral's own program, in the app folder instead of the chat. Sign in inside it with your Mistral account: a free account allows limited use, a Vibe Pro or Team plan more. Pick another option above to go back to the chat.",
        "Le panneau de l'assistant exécute Mistral Vibe, le programme de Mistral, dans le dossier de l'application à la place de la discussion. Connectez-vous dans Mistral Vibe avec votre compte Mistral : un compte gratuit permet un usage limité, un forfait Vibe Pro ou Team davantage. Choisissez une autre option ci-dessus pour revenir à la discussion.",
      ),
      true,
    )}
  {/if}
  {#if !ai.codexChosen && !ai.grokChosen && !ai.antigravityChosen && !ai.vibeChosen}
  <!-- The custom OpenAI-compatible endpoint: its server URL (the presets use
       their fixed endpoint). -->
  {#if panel.config?.provider === 'openai-compatible'}
    <div class="a-field">
      <span class="a-label">{context.t('Server URL', 'URL du serveur')}</span>
      <input
        class="a-input"
        placeholder="http://localhost:8080/v1"
        bind:value={baseURLDraft} />
      <button
        class="a-btn"
        type="button"
        onclick={saveBaseURL}
        disabled={!baseURLDraft.trim()}
        >{context.t('Save URL', "Enregistrer l'URL")}</button>
    </div>
  {:else}
    <p class="a-help">
      {context.t('Endpoint', 'Point de terminaison')}:
      <code>{presetEndpoint(panel.config?.provider)}</code>
    </p>
  {/if}

  {#if isLocalNoKey(panel.config?.provider)}
    <p class="a-help">
      {panel.config?.provider === 'lmstudio'
        ? context.t(
            "Runs against LM Studio's local server - no key needed. Start the server in LM Studio (Developer tab).",
            "Utilise le serveur local de LM Studio - aucune clé requise. Démarrez le serveur dans LM Studio (onglet Développeur).",
          )
        : context.t(
            'Runs against your local Ollama - no key needed. Make sure Ollama is running (ollama serve).',
            "Utilise votre Ollama local - aucune clé requise. Assurez-vous qu'Ollama est lancé (ollama serve).",
          )}
    </p>
  {:else}
    <div class="a-field">
      <span class="a-label"
        >{context.t('API key', 'Clé API')}
        {#if panel.config?.hasKey}<span class="a-connected">{context.t('(saved)', '(enregistrée)')}</span>{/if}</span>
      <input class="a-input" type="password" bind:value={keyDraft} />
      {@render keySaveRow()}
    </div>
  {/if}
  {/if}
{/if}

<h2>{context.t('Model', 'Modèle')}</h2>
<div class="a-field">
  <span class="a-label">{context.t('Model', 'Modèle')}</span>
  {#if ai.claudeCodeChosen}
    <!-- Claude Code gets the model through its --model flag. No live list (that
         needs an API key, and this mode signs in inside Claude Code), but its
         family aliases always work and never go stale: a dropdown of those, +
         "Other" for a full model name in the field. -->
    <p class="a-help">
      {context.t(
        'Passed to Claude Code when it starts. Each choice always means Anthropic\'s newest model of that family; pick "Other model name" to type a full model name. Changes apply at the next start (New chat restarts it); inside Claude Code, /model changes it too.',
        'Transmis à Claude Code au démarrage. Chaque choix désigne toujours le plus récent modèle d\'Anthropic de cette famille ; choisissez « Autre nom de modèle » pour saisir un nom de modèle complet. Les changements s\'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Claude Code, /model le change aussi.',
      )}
    </p>
    <select
      class="a-input"
      aria-label={context.t('Claude Code model', 'Modèle de Claude Code')}
      value={claudeModelOther ? OTHER_MODEL : claudeSavedModel}
      onchange={(e) => pickClaudeModel(e.currentTarget.value)}>
      {#each CLAUDE_CODE_MODEL_ALIASES as alias}
        <option value={alias}>{claudeAliasLabel(context, alias)}</option>
      {/each}
      <option value={OTHER_MODEL}
        >{context.t('Other model name...', 'Autre nom de modèle...')}</option>
    </select>
  {:else if codexModelList}
    <!-- Codex gets the model through its -m flag. Its own catalog (the Codex
         version in use) fills the dropdown, + its default (no -m) and "Other"
         for a name it does not list. -->
    <p class="a-help">
      {context.t(
        'Passed to Codex when it starts. The list comes from Codex itself (the models of the Codex version in use); "Codex default" lets Codex choose, the best choice with a ChatGPT plan. Pick "Other model name" for one it does not list. Changes apply at the next start (New chat restarts it); inside Codex, /model changes it too.',
        "Transmis à Codex au démarrage. La liste vient de Codex lui-même (les modèles de la version de Codex utilisée) ; « Modèle par défaut de Codex » laisse Codex choisir, le meilleur choix avec un forfait ChatGPT. Choisissez « Autre nom de modèle » pour un modèle qu'il ne liste pas. Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Codex, /model le change aussi.",
      )}
    </p>
    <select
      class="a-input"
      aria-label={context.t('Codex model', 'Modèle de Codex')}
      value={codexModelOther ? OTHER_MODEL : savedModel}
      onchange={(e) => pickCodexModel(e.currentTarget.value)}>
      <option value=""
        >{context.t('Codex default (recommended)', 'Modèle par défaut de Codex (recommandé)')}</option>
      {#each codexModels ?? [] as m}
        <option value={m.id}>{m.description ? `${m.name} - ${m.description}` : m.name}</option>
      {/each}
      <option value={OTHER_MODEL}
        >{context.t('Other model name...', 'Autre nom de modèle...')}</option>
    </select>
  {:else if grokModelList}
    <!-- Grok Build gets the model through its -m flag. The signed-in account's
         list (a caged `grok models`) fills the dropdown, + its default (no -m)
         and "Other" for a name it does not list. -->
    <p class="a-help">
      {context.t(
        'Passed to Grok Build when it starts. The list comes from Grok itself (the models of your plan); "Grok default" lets Grok choose, the best choice with a plan. Changes apply at the next start (New chat restarts it); inside Grok Build, /model changes it too.',
        "Transmis à Grok Build au démarrage. La liste vient de Grok lui-même (les modèles de votre forfait) ; « Modèle par défaut de Grok » laisse Grok choisir, le meilleur choix avec un forfait. Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Grok Build, /model le change aussi.",
      )}
    </p>
    <select
      class="a-input"
      aria-label={context.t('Grok Build model', 'Modèle de Grok Build')}
      value={grokModelOther ? OTHER_MODEL : savedModel}
      onchange={(e) => pickGrokModel(e.currentTarget.value)}>
      <option value=""
        >{context.t('Grok default (recommended)', 'Modèle par défaut de Grok (recommandé)')}{grokModels?.defaultModel
          ? ` - ${grokModels.defaultModel}`
          : ''}</option>
      {#each grokModels?.models ?? [] as m}
        <option value={m}>{m}</option>
      {/each}
      <option value={OTHER_MODEL}
        >{context.t('Other model name...', 'Autre nom de modèle...')}</option>
    </select>
  {:else if ai.grokChosen}
    <!-- No list (not installed or not signed in yet, or unreadable): the
         free-text field alone. -->
    <p class="a-help">
      {context.t(
        "Passed to Grok Build when it starts. Leave it empty to use Grok's default model (best with a plan). Once you have signed in inside Grok Build, your plan's models are listed here. Changes apply at the next start (New chat restarts it); inside Grok Build, /model changes it too.",
        "Transmis à Grok Build au démarrage. Laissez-le vide pour utiliser le modèle par défaut de Grok (le meilleur choix avec un forfait). Une fois connecté dans Grok Build, les modèles de votre forfait sont listés ici. Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Grok Build, /model le change aussi.",
      )}
    </p>
  {:else if antigravityModelList}
    <!-- Antigravity gets the model through its --model flag. The signed-in
         account's list (a caged `agy models`, one entry per model) fills the
         dropdown, + its default (no --model) and "Other" for a name it does
         not list. -->
    <p class="a-help">
      {context.t(
        'Passed to Antigravity when it starts. The list comes from Antigravity itself (the models of your Google account); "Antigravity default" lets it choose. Pick "Other model name" for one it does not list. Changes apply at the next start (New chat restarts it); inside Antigravity, /model changes it too.',
        "Transmis à Antigravity au démarrage. La liste vient d'Antigravity lui-même (les modèles de votre compte Google) ; « Modèle par défaut d'Antigravity » le laisse choisir. Choisissez « Autre nom de modèle » pour un modèle qu'il ne liste pas. Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Antigravity, /model le change aussi.",
      )}
    </p>
    <select
      class="a-input"
      aria-label={context.t('Antigravity model', "Modèle d'Antigravity")}
      value={antigravityModelOther ? OTHER_MODEL : savedModel}
      onchange={(e) => pickAntigravityModel(e.currentTarget.value)}>
      <option value=""
        >{context.t(
          'Antigravity default (recommended)',
          "Modèle par défaut d'Antigravity (recommandé)",
        )}</option>
      {#each antigravityModels as m}
        <option value={m.id}>{m.name}</option>
      {/each}
      <option value={OTHER_MODEL}
        >{context.t('Other model name...', 'Autre nom de modèle...')}</option>
    </select>
  {:else if ai.antigravityChosen}
    <!-- No list (not installed or not signed in yet, or unreadable): the
         free-text field alone. -->
    <p class="a-help">
      {context.t(
        "Passed to Antigravity when it starts. Leave it empty to use Antigravity's default model. Once you have signed in inside Antigravity, your account's models are listed here. Changes apply at the next start (New chat restarts it); inside Antigravity, /model changes it too.",
        "Transmis à Antigravity au démarrage. Laissez-le vide pour utiliser le modèle par défaut d'Antigravity. Une fois connecté dans Antigravity, les modèles de votre compte sont listés ici. Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Antigravity, /model le change aussi.",
      )}
    </p>
  {:else if ai.vibeChosen}
    <!-- Mistral Vibe gets the model through its --model flag, for a new
         session only (History keeps the session's own). No list: Vibe has no
         command that prints one. An alias it does not know stops its start
         at once, so empty (its plan's model) is the safe choice. -->
    <p class="a-help">
      {context.t(
        "Passed to Mistral Vibe when it starts a new session. Leave it empty to use your plan's model (recommended): a name Mistral Vibe does not know stops it at its start. Changes apply at the next start (New chat restarts it); inside Mistral Vibe, /model changes it too.",
        "Transmis à Mistral Vibe quand il démarre une nouvelle session. Laissez-le vide pour utiliser le modèle de votre forfait (recommandé) : un nom que Mistral Vibe ne connaît pas l'arrête à son démarrage. Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Mistral Vibe, /model le change aussi.",
      )}
    </p>
  {:else if ai.codexChosen}
    <!-- Codex gets the model through its -m flag (none = Codex's own default).
         No list (Codex not installed yet, or its catalog unreadable): the
         free-text field alone. -->
    <p class="a-help">
      {context.t(
        "Passed to Codex when it starts. Leave it empty to use Codex's default model (best with a ChatGPT plan). Changes apply at the next start (New chat restarts it); inside Codex, /model changes it too.",
        "Transmis à Codex au démarrage. Laissez-le vide pour utiliser le modèle par défaut de Codex (le meilleur choix avec un forfait ChatGPT). Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Codex, /model le change aussi.",
      )}
    </p>
  {:else if discoveredModels.length}
    <!-- Results arrived: the dropdown (+ a refresh control) replaces the "List
         models..." link. -->
    <div class="a-select-row">
      <select
        class="a-input"
        value={modelDraft}
        onchange={(e) => pickModel(e.currentTarget.value)}>
        {#if !discoveredModels.includes(modelDraft)}
          <option value={modelDraft}
            >{modelDraft || context.t('(choose a model)', '(choisir un modèle)')}</option>
        {/if}
        {#each discoveredModels as m}<option value={m}>{m}</option>{/each}
      </select>
      <button
        class="a-refresh-btn"
        class:a-spinning={discovering}
        type="button"
        onclick={findModels}
        disabled={discovering}
        title={context.t('Refresh the list', 'Actualiser la liste')}
        aria-label={context.t('Refresh the list', 'Actualiser la liste')}>
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true">
          <polyline points="23 4 23 10 17 10" />
          <polyline points="1 20 1 14 7 14" />
          <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
        </svg>
      </button>
    </div>
  {:else if panel.config?.modelListHint === 'key'}
    <!-- A key-required provider with no key saved. There is no hardcoded
         fallback list, so the live list cannot be fetched yet - show a visible
         message telling the user to add a key, in place of a "List models" link
         that would only error. -->
    <p class="a-model-need">
      {context.t(
        'Save an API key above to load the available models.',
        'Enregistrez une clé API ci-dessus pour charger les modèles disponibles.',
      )}
    </p>
  {:else if panel.config?.modelListHint === 'url'}
    <!-- The custom endpoint has no base URL yet: same idea, point at the URL
         field above. -->
    <p class="a-model-need">
      {context.t(
        'Set the server URL above to load the available models.',
        "Indiquez l'URL du serveur ci-dessus pour charger les modèles disponibles.",
      )}
    </p>
  {:else if panel.config}
    <!-- Ready to fetch: a link that lists the models live from the provider's
         OWN endpoint (no hardcoded catalog - the list is always current or
         nothing). -->
    <button
      class="a-check-link a-icon-btn a-find-link"
      type="button"
      onclick={findModels}
      disabled={discovering}>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <line x1="21" y1="21" x2="16.65" y2="16.65" />
      </svg>
      {discovering
        ? context.t('Listing models...', 'Chargement des modèles...')
        : context.t('List models...', 'Lister les modèles...')}
    </button>
  {/if}
  {#if modelStatus}<span class="a-help a-model-status">{modelStatus}</span>{/if}
  {#if ai.claudeCodeChosen
    ? claudeModelOther
    : codexModelList
      ? codexModelOther
      : grokModelList
        ? grokModelOther
        : antigravityModelList
          ? antigravityModelOther
          : true}
    <input
      class="a-input"
      aria-label={context.t('Model name', 'Nom du modèle')}
      bind:value={modelDraft}
      placeholder={ai.antigravityChosen
        ? 'gemini-4-hydrogen'
        : ai.vibeChosen
          ? 'mistral-large-4'
          : modelPlaceholder(panel.config?.provider)} />
    <div class="a-btn-row">
      <button class="a-btn" type="button" onclick={saveModel}
        >{context.t('Save model', 'Enregistrer le modèle')}</button>
      {#if !ai.terminalAgentChosen}
        <button
          class="a-btn a-btn-ghost"
          type="button"
          onclick={testConnection}
          disabled={testing}
          >{testing
            ? context.t('Testing...', 'Test en cours...')
            : context.t('Test connection', 'Tester la connexion')}</button>
      {/if}
    </div>
  {/if}
</div>

<div class="a-field">
  <span class="a-label">{context.t('Effort', 'Effort')}</span>
  <select
    class="a-input"
    aria-label={context.t('Effort', 'Effort')}
    value={panel.config?.effort ?? 'high'}
    onchange={(e) => saveConfig(context, { effort: e.currentTarget.value as EffortLevel })}>
    {#each EFFORT_LEVELS as level}
      {#if effortLevels.includes(level) || level === (panel.config?.effort ?? 'high')}
        <option value={level}>{effortOptionLabel(level)}</option>
      {/if}
    {/each}
  </select>
  {#if ai.claudeCodeChosen}
    <span class="a-help"
      >{context.t(
        'Passed to Claude Code when it starts (--effort); changes apply at the next start.',
        "Transmis à Claude Code au démarrage (--effort) ; les changements s'appliquent au prochain démarrage.",
      )}</span>
  {:else if ai.grokChosen}
    <span class="a-help"
      >{context.t(
        'Passed to Grok Build when it starts (--reasoning-effort); changes apply at the next start. These are the levels of the plan models; one that lacks a level (Grok 4.5 has no Extra high) runs at its own default.',
        "Transmis à Grok Build au démarrage (--reasoning-effort) ; les changements s'appliquent au prochain démarrage. Ce sont les niveaux des modèles du forfait ; un modèle sans ce niveau (Grok 4.5 n'a pas Très élevé) utilise son niveau par défaut.",
      )}</span>
  {:else if ai.antigravityChosen && antigravityModelInfo?.efforts.length}
    <span class="a-help"
      >{context.t(
        `Passed to Antigravity when it starts (--effort); changes apply at the next start. These are the levels ${antigravityModelInfo.name} offers.`,
        `Transmis à Antigravity au démarrage (--effort) ; les changements s'appliquent au prochain démarrage. Ce sont les niveaux qu'offre ${antigravityModelInfo.name}.`,
      )}</span>
  {:else if ai.antigravityChosen}
    <span class="a-help"
      >{context.t(
        "Passed to Antigravity when it starts (--effort); changes apply at the next start. If its model lacks the level, Antigravity says so when it starts and uses that model's own default.",
        "Transmis à Antigravity au démarrage (--effort) ; les changements s'appliquent au prochain démarrage. Si son modèle n'a pas ce niveau, Antigravity le signale à son démarrage et utilise le niveau par défaut de ce modèle.",
      )}</span>
  {:else if ai.vibeChosen}
    <span class="a-help"
      >{context.t(
        'Passed to Mistral Vibe when it starts a new session (--thinking); changes apply at the next start. The levels offered depend on the model.',
        "Transmis à Mistral Vibe quand il démarre une nouvelle session (--thinking) ; les changements s'appliquent au prochain démarrage. Les niveaux offerts dépendent du modèle.",
      )}</span>
  {:else if ai.codexChosen && codexModelInfo?.efforts.length}
    <span class="a-help"
      >{context.t(
        `Passed to Codex when it starts; changes apply at the next start. These are the levels ${codexModelInfo.name} offers.`,
        `Transmis à Codex au démarrage ; les changements s'appliquent au prochain démarrage. Ce sont les niveaux qu'offre ${codexModelInfo.name}.`,
      )}</span>
  {:else if ai.codexChosen}
    <span class="a-help"
      >{context.t(
        'Passed to Codex when it starts; changes apply at the next start. The levels offered depend on the model.',
        "Transmis à Codex au démarrage ; les changements s'appliquent au prochain démarrage. Les niveaux offerts dépendent du modèle.",
      )}</span>
  {:else if panel.config && panel.config.provider === 'openai'}
    <span class="a-help"
      >{context.t(
        'Applies to OpenAI reasoning models (o-series, GPT-5); other OpenAI models ignore it.',
        "S'applique aux modèles de raisonnement OpenAI (série o, GPT-5) ; les autres modèles OpenAI l'ignorent.",
      )}</span>
  {:else if panel.config && panel.config.provider === 'google'}
    <span class="a-help"
      >{context.t(
        'Applies to Gemini 3 models (mapped to the thinking level); earlier Gemini models ignore it.',
        "S'applique aux modèles Gemini 3 (converti en niveau de réflexion) ; les modèles Gemini antérieurs l'ignorent.",
      )}</span>
  {:else if panel.config && panel.config.provider === 'xai'}
    <span class="a-help"
      >{context.t(
        'Applies to grok-3-mini models (low or high); other Grok models ignore it.',
        "S'applique aux modèles grok-3-mini (faible ou élevé) ; les autres modèles Grok l'ignorent.",
      )}</span>
  {:else if panel.config && panel.config.provider !== 'anthropic'}
    <span class="a-help"
      >{context.t(
        'This provider ignores the effort setting.',
        "Ce fournisseur ignore le réglage d'effort.",
      )}</span>
  {/if}
</div>

{#if ai.claudeCodeChosen}
  <div class="a-field">
    <span class="a-label">{context.t('Permission mode', 'Mode de permission')}</span>
    <!-- The mode the Claude Code terminal starts in: saved at once, applies at
         its next start (like its model + effort). -->
    <!-- Bypass = warning-toned select, so the risky choice stands out even with
         the note scrolled away. -->
    <select
      class="a-input"
      class:a-input-warn={panel.config?.claudePermissionMode === 'bypass'}
      value={panel.config?.claudePermissionMode ?? 'acceptEdits'}
      onchange={(e) => saveConfig(context, {
          claudePermissionMode: e.currentTarget.value as ClaudePermissionMode,
        })}
    >
      <option value="acceptEdits"
        >{context.t('Accept edits (default)', 'Accepter les modifications (défaut)')}</option>
      <option value="auto">{context.t('Auto mode', 'Mode auto')}</option>
      <option value="ask">{context.t('Ask every time', 'Demander à chaque fois')}</option>
      <option value="bypass"
        >{context.t('Bypass all permissions', 'Ignorer toutes les permissions')}</option>
    </select>
    <span class="a-help"
      >{context.t(
        'The mode Claude Code starts in (--permission-mode): what it asks you about first. Accept edits = file changes without asking, commands still ask; Auto = Claude Code decides what still needs your OK; Ask every time = every change and command; Bypass = never asks. Changes apply at the next start (New chat restarts it); inside Claude Code, Shift+Tab switches the mode too.',
        "Le mode dans lequel Claude Code démarre (--permission-mode) : ce pour quoi il vous demande d'abord. Accepter les modifications = changements de fichiers sans demander, les commandes demandent toujours ; Auto = Claude Code décide ce qui demande encore votre accord ; Demander à chaque fois = chaque changement et chaque commande ; Ignorer = ne demande jamais. Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Claude Code, Maj+Tab change aussi le mode.",
      )}</span>
    {#if panel.config?.claudePermissionMode === 'bypass'}
      <div class="a-warn">
        {context.t(
          'Heads up: Claude Code will run any command without asking. It stays in the sandbox (Settings > Containment) and, unless you chose "Apply automatically", its changes still wait for you to apply them - but a bad instruction in what it reads could make it run commands you would have refused.',
          "Attention : Claude Code exécutera n'importe quelle commande sans demander. Il reste dans le bac à sable (Réglages > Confinement) et, sauf si vous avez choisi « Appliquer automatiquement », ses changements attendent toujours que vous les appliquiez - mais une mauvaise instruction dans ce qu'il lit pourrait lui faire exécuter des commandes que vous auriez refusées.",
        )}
      </div>
    {/if}
  </div>
{/if}

<style>
  /* Settings > AI: the line that opens the guided "Connect an AI" screen. */
  .a-guided {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    margin-bottom: 14px;
    font-size: 12.5px;
    color: var(--text-dim);
  }
  /* The "(saved)" tag next to a saved API key - green in both themes. */
  .a-connected {
    color: light-dark(#1a7f37, #3fb950);
    font-weight: 600;
  }
  /*
   * The terminal agent's version card: its facts (in use, latest, last check /
   * test), the test's result.
   */
  .a-cc-facts {
    margin: 2px 0 6px;
    padding-left: 18px;
    font-size: 12.5px;
    line-height: 1.5;
  }
  .a-cc-ok {
    color: light-dark(#1a7f37, #3fb950);
    font-weight: 600;
  }
  .a-cc-failed {
    color: var(--error-text);
    font-weight: 600;
  }
  /*
   * Save key + clear-key controls (Settings > AI): the Save button, then a
   * small trash icon button (shown only when a key is saved) to delete the
   * active provider's saved key.
   */
  .a-key-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .a-key-clear {
    flex: 0 0 auto;
    padding: 6px;
    background: transparent;
    color: light-dark(#b04a4a, #e59a9a);
    border: 1px solid light-dark(#e0b4b8, #5a2f2f);
    border-radius: 6px;
    cursor: pointer;
    line-height: 0;
  }
  .a-key-clear:hover {
    color: #fff;
    background: #cf2331;
    border-color: #cf2331;
  }
  .a-key-clear svg {
    width: 15px;
    height: 15px;
    display: block;
  }
  /*
   * The inline "clear the saved key?" confirmation, shown under the button row
   * after the trash click.
   */
  .a-key-confirm {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 6px;
    font-size: 12.5px;
    color: var(--warn-text);
  }
  /*
   * The "List models..." discovery link that sits above the model input until
   * results arrive.
   * Reuses .a-check-link (muted link look + theme) + .a-icon-btn (magnifier
   * layout).
   */
  .a-find-link {
    align-self: flex-start;
    /* Resting look: brand colour + underline. */
    color: var(--accent-text);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .a-find-link:hover,
  .a-find-link:focus-visible {
    /*
     * Hover drops the underline and deepens the colour - the inverse of the
     * resting state.
     */
    color: light-dark(#9a3f1c, #f2b79a);
    text-decoration: none;
  }
  .a-find-link svg {
    width: 13px;
    height: 13px;
  }
  .a-find-link:disabled {
    cursor: default;
    opacity: 0.6;
  }
  /*
   * The "N models found" / discovery status, sitting right under the dropdown
   * (or the link).
   */
  .a-model-status {
    margin-top: -2px;
  }
  /*
   * "Save an API key / set the server URL to load the models" - shown in place
   * of the "List models" link when the live list cannot be fetched yet (there
   * is no hardcoded catalog). A clearly-visible info line (not the faint help
   * grey), pointing up at the key / URL field.
   */
  .a-model-need {
    align-self: stretch;
    margin: 0;
    font-size: 12px;
    line-height: 1.45;
    padding: 8px 10px;
    border-radius: 6px;
    border: 1px solid var(--info-border);
    background: var(--info-bg);
    color: var(--info-text);
  }
  /*
   * The "current model" line under the AI title: a soft green pill (the AI is
   * set up and in use), so the active provider/model stands out at a glance.
   */
  .a-current-model {
    display: inline-block;
    align-self: flex-start;
    margin: 0;
    padding: 5px 12px;
    border-radius: 999px;
    border: 1px solid light-dark(#a8d8b5, #34433a);
    background: light-dark(#eaf6ed, #222a25);
    color: light-dark(#116329, #a9cbb3);
    font-size: 12px;
    font-weight: 400;
    line-height: 1.4;
  }
  .a-current-model-name {
    font-weight: 600;
  }
  /* The discovered-models dropdown + its refresh control, laid out in a row. */
  .a-select-row {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .a-select-row .a-input {
    flex: 1;
    min-width: 0;
  }
  .a-refresh-btn {
    flex: none;
    border: none;
    background: none;
    padding: 4px;
    border-radius: 6px;
    color: var(--text-faint);
    cursor: pointer;
    line-height: 0;
  }
  .a-refresh-btn:hover,
  .a-refresh-btn:focus-visible {
    color: var(--accent-text);
  }
  .a-refresh-btn:disabled {
    cursor: default;
  }
  .a-refresh-btn svg {
    width: 16px;
    height: 16px;
    display: block;
  }
  .a-refresh-btn.a-spinning svg {
    animation: a-refresh-spin 0.8s linear infinite;
  }
  @keyframes a-refresh-spin {
    to {
      transform: rotate(360deg);
    }
  }
  /*
   * A rich dropdown (Settings > AI > Provider): a button that looks like the
   * other inputs + a listbox.
   */
  .a-rsel {
    position: relative;
    max-width: 420px;
  }
  .a-rsel-btn {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    background: var(--input-bg, #fff);
    color: inherit;
    text-align: left;
    cursor: pointer;
  }
  .a-rsel-text {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .a-rsel-chev {
    flex: none;
    width: 14px;
    height: 14px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
    opacity: 0.6;
  }
  .a-rsel-list {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    right: 0;
    z-index: 30;
    max-height: 300px;
    overflow-y: auto;
    margin: 0;
    padding: 4px;
    list-style: none;
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--input-border);
    border-radius: 6px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
  }
  .a-rsel-list li {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
    border-radius: 4px;
    font-size: 13px;
    cursor: pointer;
  }
  .a-rsel-list li.a-rsel-active {
    background: light-dark(#eef0f3, #3a3a41);
  }
  .a-rsel-check {
    flex: none;
    font-size: 12px;
    opacity: 0.7;
  }
  /*
   * A form control holding a risky choice (Claude Code's "Bypass all
   * permissions"): the .a-warn tones.
   */
  .a-input.a-input-warn {
    border-color: light-dark(#d9965f, #8a5f24);
    background: var(--warn-bg);
    color: var(--warn-text);
    font-weight: 600;
  }
  /*
   * ...but not its opened list (Chromium styles the options like the select).
   */
  .a-input.a-input-warn option {
    background: var(--surface);
    color: light-dark(#222, #f0f0f2);
    font-weight: 400;
  }
</style>
