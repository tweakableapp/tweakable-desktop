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
  import { labelParts, sentenceGap } from '../../src/i18n';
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
  const gap = $derived(sentenceGap(context));

  /**
   * A name and its model as one text: "name - model", "name（model）" in
   * Japanese (no dash joining two parts there).
   */
  function nameWithModel(name: string, model: string): string {
    return context.t(
      `${name} - ${model}`,
      `${name} - ${model}`,
      `${name} - ${model}`,
      `${name} - ${model}`,
      `${name}（${model}）`,
    );
  }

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
      'anthropic',
      'openai',
      'google',
      'xai',
      'mistral',
      'deepseek',
      'ollama',
      'ollama-cloud',
      'lmstudio',
      'openrouter',
      'zai',
      'qwen',
      'moonshot',
      'opencode',
      'openai-compatible',
    ].map((value) => ({
      value,
      label: providerLabel(context, value),
      pro: providerNeedsPro(value),
    })),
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
      context.t('three', 'trois', 'drei', 'tres', '3'),
      context.t('four', 'quatre', 'vier', 'cuatro', '4'),
      context.t('five', 'cinq', 'fünf', 'cinco', '5'),
      context.t('six', 'six', 'sechs', 'seis', '6'),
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
        `Gespeichert. Der Assistent verwendet jetzt ${phrase}.`,
        `Guardado. Ahora el asistente usa: ${phrase}.`,
        `保存しました。アシスタントは今後${phrase}を使います。`,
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
        `Gespeichert. Der KI-Anbieter ist jetzt ${label}.`,
        `Guardado. Ahora el proveedor de IA es ${label}.`,
        `保存しました。AIプロバイダーは${label}になりました。`,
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
          ? context.t(
              `${r.models.length} models found`,
              `${r.models.length} modèles trouvés`,
              `${r.models.length} Modelle gefunden`,
              `${r.models.length} modelos encontrados`,
              `${r.models.length}件のモデルが見つかりました`,
            )
          : context.t('No models returned by the server.', 'Aucun modèle renvoyé par le serveur.', 'Der Server hat keine Modelle zurückgegeben.', 'El servidor no devolvió ningún modelo.', 'サーバーからモデルが返されませんでした。');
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
        `Gespeichert. Das Modell ist jetzt ${name}. Es bietet diesen Aufwand nicht an, daher ist der Aufwand jetzt ${level}.`,
        `Guardado. Ahora el modelo es ${name}. No ofrece ese esfuerzo, así que Esfuerzo pasa a ser ${level}.`,
        `保存しました。モデルは${name}になりました。このモデルはそのエフォートに対応していないため、エフォートは${level}になりました。`,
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
        name: context.t('Antigravity default', "Modèle par défaut d'Antigravity", 'Antigravity-Standard', 'Predeterminado de Antigravity', 'Antigravityの既定'),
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
          `${label} (läuft in Grok Build als ${xhigh})`,
          `${label} (se ejecuta como ${xhigh} en Grok Build)`,
          `${label}（Grok Buildでは${xhigh}として実行）`,
        );
      }
      return level === 'ultra' && !ai.codexChosen
        ? context.t('Ultra (Codex only - runs as Max here)', 'Ultra (Codex seulement - Max ici)', 'Ultra (nur Codex - läuft hier als Max)', 'Ultra (solo Codex - aquí funciona como Max)', 'ウルトラ（Codexのみ：ここでは最大として実行）')
        : context.t(
            `${label} (not offered by this model)`,
            `${label} (non offert par ce modèle)`,
            `${label} (von diesem Modell nicht angeboten)`,
            `${label} (no disponible en este modelo)`,
            `${label}（このモデルでは利用不可）`,
          );
    }
    return level === effortDefault ? context.t(
      `${label} (default)`,
      `${label} (défaut)`,
      `${label} (Standard)`,
      `${label} (por defecto)`,
      `${label}（既定）`,
    ) : label;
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
      if (r.ok) toastOk(context.t(
        'Connected - the model responded.',
        'Connecté - le modèle a répondu.',
        'Verbunden - das Modell hat geantwortet.',
        'Conectado - el modelo respondió.',
        '接続しました。モデルが応答しました。',
      ));
      else toastError(r.error || context.t(
        'The connection test failed.',
        'Le test de connexion a échoué.',
        'Der Verbindungstest ist fehlgeschlagen.',
        'La prueba de conexión falló.',
        '接続テストに失敗しました。',
      ));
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
      context.t('Saved. The API key was removed.', 'Enregistré. La clé API a été retirée.', 'Gespeichert. Der API-Schlüssel wurde entfernt.', 'Guardado. Se eliminó la clave de API.', '保存しました。APIキーを削除しました。'),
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
        ? context.t(
            `Saved. The model is now ${model}.`,
            `Enregistré. Le modèle est maintenant ${model}.`,
            `Gespeichert. Das Modell ist jetzt ${model}.`,
            `Guardado. Ahora el modelo es ${model}.`,
            `保存しました。モデルは${model}になりました。`,
          )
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
      ? (n === 1 ? context.t(
          `Its free trial ends in ${n} day on this computer; after that, it needs Tweakable Pro (a single payment, no subscription).`,
          `Son essai gratuit se termine dans ${n} jour sur cet ordinateur ; ensuite, il demande Tweakable Pro (un seul paiement, sans abonnement).`,
          `Seine kostenlose Testphase auf diesem Computer endet in ${n} Tag; danach braucht es Tweakable Pro (eine einmalige Zahlung, kein Abo).`,
          `Su prueba gratuita termina en ${n} día en este equipo; después, necesita Tweakable Pro (un pago único, sin suscripción).`,
          `このコンピューターでの無料試用はあと${n}日で終了します。その後はTweakable Proが必要です（1回限りの支払いで、サブスクリプションはありません）。`,
        ) : context.t(
          `Its free trial ends in ${n} days on this computer; after that, it needs Tweakable Pro (a single payment, no subscription).`,
          `Son essai gratuit se termine dans ${n} jours sur cet ordinateur ; ensuite, il demande Tweakable Pro (un seul paiement, sans abonnement).`,
          `Seine kostenlose Testphase auf diesem Computer endet in ${n} Tagen; danach braucht es Tweakable Pro (eine einmalige Zahlung, kein Abo).`,
          `Su prueba gratuita termina en ${n} días en este equipo; después, necesita Tweakable Pro (un pago único, sin suscripción).`,
          `このコンピューターでの無料試用はあと${n}日で終了します。その後はTweakable Proが必要です（1回限りの支払いで、サブスクリプションはありません）。`,
        ))
      : context.t(
          `It is free for ${n} days on this computer, counted from its first start; after that, it needs Tweakable Pro (a single payment, no subscription).`,
          `Il est gratuit pendant ${n} jours sur cet ordinateur, à compter de son premier démarrage ; ensuite, il demande Tweakable Pro (un seul paiement, sans abonnement).`,
          `Es ist auf diesem Computer ${n} Tage lang kostenlos, ab seinem ersten Start; danach braucht es Tweakable Pro (eine einmalige Zahlung, kein Abo).`,
          `Es gratis durante ${n} días en este equipo, contados desde su primer inicio; después, necesita Tweakable Pro (un pago único, sin suscripción).`,
          `このコンピューターで初回起動から${n}日間無料です。その後はTweakable Proが必要です（1回限りの支払いで、サブスクリプションはありません）。`,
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
          `${name} ${st.version} hat seinen Test bestanden. Es wird ab dem nächsten Start verwendet („Neuer Chat“).`,
          `${name} ${st.version} superó su prueba. Se usa desde el próximo inicio (Nuevo chat).`,
          `${name} ${st.version}はテストに合格しました。次回の起動（「新しいチャット」）から使われます。`,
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
              `${name} ${v} hat seinen Test nicht bestanden und wird übersprungen: ${detail}`,
              `${name} ${v} no superó su prueba y se omite: ${detail}`,
              `${name} ${v}はテストに失敗したため、スキップされます：${detail}`,
            )
          : context.t(
              `${name} ${v} could not be installed; it is tried again at the next check: ${detail}`,
              `${name} ${v} n'a pas pu être installé ; il sera réessayé à la prochaine vérification : ${detail}`,
              `${name} ${v} konnte nicht installiert werden; bei der nächsten Prüfung wird es erneut versucht: ${detail}`,
              `No se pudo instalar ${name} ${v}; se vuelve a intentar en la próxima comprobación: ${detail}`,
              `${name} ${v}をインストールできませんでした。次回のチェックで再試行します：${detail}`,
            ),
      );
    } else {
      toastOk(context.t(`${name} is up to date.`, `${name} est à jour.`, `${name} ist aktuell.`, `${name} está actualizado.`, `${name}は最新です。`));
    }
  }

  async function rollbackAgentVersion(agent: TerminalAgent): Promise<void> {
    closeToast();
    const prev = agentStatusOf(agent)?.previous;
    const res = await agentBridge(agent).rollback();
    await refreshAgentStatus(agent);
    if (res.ok) {
      const name = agentLabel(agent);
      toastOk(
        context.t(
          `Rolled back to ${name} ${prev}. It is used from the next start (New chat).`,
          `Retour à ${name} ${prev}. Il est utilisé dès le prochain démarrage (Nouvelle conversation).`,
          `Zurückgesetzt auf ${name} ${prev}. Diese Version wird ab dem nächsten Start verwendet („Neuer Chat“).`,
          `Revertido a ${name} ${prev}. Se usa a partir del próximo inicio (Nuevo chat).`,
          `${name} ${prev}に戻しました。次回の起動（「新しいチャット」）から使われます。`,
        ),
      );
    } else {
      // 'unavailable' = the core's code for a system without the terminal.
      toastError(
        res.error === 'unavailable'
          ? context.t(
              'The terminal is not available on this system.',
              "Le terminal n'est pas disponible sur ce système.",
              'Das Terminal ist auf diesem System nicht verfügbar.',
              'La terminal no está disponible en este sistema.',
              'このシステムではターミナルを使えません。',
            )
          : res.error ||
              context.t(
                'The roll back failed.',
                'Le retour en arrière a échoué.',
                'Das Zurücksetzen ist fehlgeschlagen.',
                'No se pudo revertir.',
                '戻す操作に失敗しました。',
              ),
      );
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
          context.t(
            'Done. The Claude Code terminal can start.',
            'C’est fait. Le terminal Claude Code peut démarrer.',
            'Erledigt. Das Claude-Code-Terminal kann starten.',
            'Listo. La terminal de Claude Code ya puede iniciarse.',
            '完了しました。Claude Codeのターミナルを起動できます。',
          ),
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
        if (keyDraft) out.push(context.t('The API key', 'La clé API', 'Der API-Schlüssel', 'La clave de API', 'APIキー'));
        if (panel.config.provider === 'openai-compatible' && baseURLDraft.trim() !== panel.config.baseURL) {
          out.push(context.t('The server URL', "L'URL du serveur", 'Die Server-URL', 'La URL del servidor', 'サーバーのURL'));
        }
        if (modelDraft.trim() !== panel.config.model) out.push(context.t('The model', 'Le modèle', 'Das Modell', 'El modelo', 'モデル'));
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
        <span class="a-label" id="billing-{agent}">{context.t('Billing', 'Facturation', 'Abrechnung', 'Facturación', '支払い方法')}</span>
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
          {context.t('Use my own API key', 'Utiliser ma propre clé API', 'Meinen eigenen API-Schlüssel verwenden', 'Usar mi propia clave de API', '自分のAPIキーを使う')}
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
    <span class="a-label">{context.t(
      `${name} version`,
      `Version ${frOf(name)}`,
      `Version von ${name}`,
      `Versión de ${name}`,
      `${name}のバージョン`,
    )}</span>
    <ul class="a-cc-facts">
      <li>
        {#if cc.installed}
          {context.t('In use:', 'En usage :', 'In Verwendung:', 'En uso:', '使用中：')} <strong>{cc.version}</strong>
          {#if cc.version === cc.pinned}
            {context.t(
              '(the version this Tweakable core was tested with)',
              '(la version avec laquelle ce coeur Tweakable a été testé)',
              '(die Version, mit der dieser Tweakable-Kern getestet wurde)',
              '(la versión con la que se probó este núcleo de Tweakable)',
              '（このTweakableコアでテストされたバージョン）',
            )}
          {/if}
        {:else}
          {context.t(
            `Not installed yet: ${cc.version} is downloaded the first time the terminal starts.`,
            `Pas encore installé : ${cc.version} est téléchargé au premier démarrage du terminal.`,
            `Noch nicht installiert: ${cc.version} wird beim ersten Start des Terminals heruntergeladen.`,
            `Aún no instalado: ${cc.version} se descarga la primera vez que se inicia la terminal.`,
            `まだインストールされていません：ターミナルの初回起動時に${cc.version}がダウンロードされます。`,
          )}
        {/if}
      </li>
      <li>
        {agentChannelLabel(context, agent)}{gap}{#if cc.latestStable}<strong
            >{cc.latestStable}</strong
          >{:else}{context.t(
            'not checked yet',
            'pas encore vérifiée',
            'noch nicht geprüft',
            'aún sin comprobar',
            '未確認',
          )}{/if}{#if cc.lastCheckAt}{@const checkedAt = dateTimeText(context, cc.lastCheckAt)}{context.t(
            ` (checked ${checkedAt})`,
            ` (vérifiée le ${checkedAt})`,
            ` (geprüft am ${checkedAt})`,
            ` (comprobada el ${checkedAt})`,
            `（${checkedAt}に確認）`,
          )}{/if}{#if cc.lastCheckError}{context.t(
            ` - the last check failed: ${cc.lastCheckError}`,
            ` - la dernière vérification a échoué : ${cc.lastCheckError}`,
            ` - die letzte Prüfung ist fehlgeschlagen: ${cc.lastCheckError}`,
            ` - la última comprobación falló: ${cc.lastCheckError}`,
            `。前回のチェックは失敗しました：${cc.lastCheckError}`,
          )}{/if}
      </li>
      {#if cc.lastTest}
        {@const testedAt = dateTimeText(context, cc.lastTest.at)}
        <li>
          {context.t(
            'Last tested:',
            'Dernier test :',
            'Zuletzt getestet:',
            'Última prueba:',
            '最終テスト：',
          )}{gap}<strong>{cc.lastTest.version}</strong>{context.t(
            ' - ',
            ' - ',
            ' - ',
            ' - ',
            '、',
          )}{#if cc.lastTest.ok}<span class="a-cc-ok"
              >{context.t('passed', 'réussi', 'bestanden', 'superada', '合格')}</span
            >{:else}<span class="a-cc-failed"
              >{context.t('failed', 'échoué', 'fehlgeschlagen', 'fallida', '失敗')}</span
            >{context.t(
              `: ${cc.lastTest.detail}`,
              ` : ${cc.lastTest.detail}`,
              `: ${cc.lastTest.detail}`,
              `: ${cc.lastTest.detail}`,
              `：${cc.lastTest.detail}`,
            )}{/if}{context.t(
            ` (${testedAt})`,
            ` (${testedAt})`,
            ` (${testedAt})`,
            ` (${testedAt})`,
            `（${testedAt}）`,
          )}
        </li>
      {/if}
      {#if cc.previous}
        <li>
          {context.t('Previous version kept:', 'Version précédente conservée :', 'Beibehaltene vorherige Version:', 'Versión anterior conservada:', '保持した以前のバージョン：')}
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
          '(Automatische Prüfungen sind bei diesem Start deaktiviert.)',
          '(Las comprobaciones automáticas están desactivadas en este inicio.)',
          '（今回の起動では自動チェックはオフです。）',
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
          ? context.t('Checking and testing...', 'Vérification et test...', 'Wird geprüft und getestet...', 'Comprobando y probando...', 'チェックとテスト中...')
          : context.t('Check for updates now', 'Vérifier les mises à jour', 'Jetzt nach Updates suchen', 'Buscar actualizaciones ahora', '今すぐアップデートを確認')}</button>
      {#if cc.previous}
        <button
          class="a-btn a-btn-ghost"
          type="button"
          disabled={cc.updating}
          onclick={() => rollbackAgentVersion(agent)}
          >{context.t(
            `Roll back to ${cc.previous}`,
            `Revenir à ${cc.previous}`,
            `Zurück zu ${cc.previous}`,
            `Volver a ${cc.previous}`,
            `${cc.previous}に戻す`,
          )}</button>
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
    {#each labelParts(
      context.t(
        '{name} runs in the assistant panel',
        "{name} s'exécute dans le panneau de l'assistant",
        '{name} läuft im Assistent-Bereich',
        '{name} se ejecuta en el panel del asistente',
        '{name}はアシスタントパネルで実行されます',
      ),
    ) as part, i (i)}{#if part.slot}<span class="a-current-model-name"
          >{panel.config.model
            ? nameWithModel(ai.terminalAgentName, panel.config.model)
            : ai.terminalAgentName}</span
        >{:else}{part.text}{/if}{/each}
  </p>
{:else if panel.config?.model && aiReady === true}
  <p class="a-current-model">
    {#each labelParts(
      context.t(
        '{name} is the current model',
        '{name} est le modèle actuel',
        '{name} ist das aktuelle Modell',
        '{name} es el modelo actual',
        '{name}が現在のモデルです',
      ),
    ) as part, i (i)}{#if part.slot}<span class="a-current-model-name"
          >{nameWithModel(providerLabel(context, panel.config.provider), panel.config.model)}</span
        >{:else}{part.text}{/if}{/each}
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
      `Unsicher, was du wählen sollst? Die geführte Einrichtung bietet ${guidedWays} einfache Wege, Schritt für Schritt.`,
      `¿No sabes qué elegir? La configuración guiada ofrece ${guidedWays} formas sencillas, paso a paso.`,
      `何を選べばよいかわかりませんか？ガイド付きセットアップでは、${guidedWays}つの簡単な方法を順を追って案内します。`,
    )}
  </span>
  <button class="a-btn a-btn-ghost" type="button" onclick={onguidedsetup}>
    {context.t('Guided setup', 'Configuration guidée', 'Geführte Einrichtung', 'Configuración guiada', 'ガイド付きセットアップ')}
  </button>
</div>

<!-- Save key + (when a key is saved) a small icon button to clear it, shared by
     the Anthropic and the per-provider key fields. Clearing takes a
     confirmation (clearingKey) so a stray click cannot wipe a saved key. -->
{#snippet keySaveRow()}
  <div class="a-key-row">
    <button class="a-btn a-key-save" type="button" onclick={saveKey} disabled={!keyDraft}
      >{context.t('Save key', 'Enregistrer la clé', 'Schlüssel speichern', 'Guardar clave', 'キーを保存')}</button>
    {#if panel.config?.hasKey && !clearingKey}
      <button
        class="a-icon-btn a-key-clear"
        type="button"
        title={context.t('Clear the saved key', 'Effacer la clé enregistrée', 'Gespeicherten Schlüssel löschen', 'Borrar la clave guardada', '保存したキーを消去')}
        aria-label={context.t('Clear the saved key', 'Effacer la clé enregistrée', 'Gespeicherten Schlüssel löschen', 'Borrar la clave guardada', '保存したキーを消去')}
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
          'Gespeicherten Schlüssel für diesen Anbieter löschen?',
          '¿Borrar la clave guardada de este proveedor?',
          'このプロバイダーの保存したキーを消去しますか？',
        )}</span>
      <button
        class="a-btn a-btn-ghost"
        type="button"
        onclick={() => (clearingKey = false)}>{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button>
      <button class="a-btn a-btn-danger" type="button" onclick={clearKey}
        >{context.t('Clear key', 'Effacer la clé', 'Schlüssel löschen', 'Borrar clave', 'キーを消去')}</button>
    </div>
  {/if}
{/snippet}

<h2>{context.t('Provider and access', 'Fournisseur et accès', 'Anbieter und Zugang', 'Proveedor y acceso', 'プロバイダーとアクセス')}</h2>
<div class="a-field">
  <span class="a-label" id="a-provider-label">{context.t('Provider', 'Fournisseur', 'Anbieter', 'Proveedor', 'プロバイダー')}</span>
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
          'Die kostenlose Testphase des Claude-Code-Terminals ist angehalten: Das Datum dieses Computers liegt vor dem letzten Start des Terminals. Stelle das richtige Datum ein, um die verbleibenden Tage zurückzubekommen, registriere deine Pro-Seriennummer oder wähle eine Option ohne das Pro-Abzeichen (OpenAI, Claude mit deinem eigenen API-Schlüssel, Google Gemini).',
          'La prueba gratuita de la terminal de Claude Code está en pausa: la fecha de este equipo es anterior a la última vez que se ejecutó. Pon la fecha correcta para recuperar los días que le quedan, registra tu número de serie Pro o elige una opción sin la insignia Pro (OpenAI, Claude con tu propia clave de API, Google Gemini).',
          'Claude Codeのターミナルの無料試用は一時停止中です：このコンピューターの日付が前回の実行より前に設定されています。正しい日付に設定して残りの日数を戻すか、Proのシリアル番号を登録するか、Proバッジのないオプション（OpenAI、自分のAPIキーを使うClaude、Google Gemini）を選んでください。',
        )}
      {:else if ai.claudeTrialEnded}
        {context.t(
          "The Claude Code terminal's free trial has ended on this computer, so the assistant cannot use it anymore. Register your Pro serial to keep using it, or pick an option without the Pro badge (OpenAI, Claude with your own API key, Google Gemini).",
          "L'essai gratuit du terminal Claude Code est terminé sur cet ordinateur : l'assistant ne peut donc plus l'utiliser. Enregistrez votre numéro de série Pro pour continuer à l'utiliser, ou choisissez une option sans le badge Pro (OpenAI, Claude avec votre propre clé API, Google Gemini).",
          'Die kostenlose Testphase des Claude-Code-Terminals ist auf diesem Computer abgelaufen, daher kann der Assistent es nicht mehr verwenden. Registriere deine Pro-Seriennummer, um es weiter zu nutzen, oder wähle eine Option ohne das Pro-Abzeichen (OpenAI, Claude mit deinem eigenen API-Schlüssel, Google Gemini).',
          'La prueba gratuita de la terminal de Claude Code terminó en este equipo, así que el asistente ya no puede usarla. Registra tu número de serie Pro para seguir usándola, o elige una opción sin la insignia Pro (OpenAI, Claude con tu propia clave de API, Google Gemini).',
          'このコンピューターでClaude Codeのターミナルの無料試用が終了したため、アシスタントはこれを使えなくなりました。引き続き使うにはProのシリアル番号を登録するか、Proバッジのないオプション（OpenAI、自分のAPIキーを使うClaude、Google Gemini）を選んでください。',
        )}
      {:else}
      {context.t(
        `${aiLockedChoice} needs Tweakable Pro, and no Pro license is registered, so the assistant cannot use it. Register your Pro serial, or pick an option without the Pro badge (OpenAI, Claude with your own API key, Google Gemini).`,
        `${aiLockedChoice} demande Tweakable Pro, et aucune licence Pro n'est enregistrée : l'assistant ne peut donc pas l'utiliser. Enregistrez votre numéro de série Pro, ou choisissez une option sans le badge Pro (OpenAI, Claude avec votre propre clé API, Google Gemini).`,
        `${aiLockedChoice} erfordert Tweakable Pro, und es ist keine Pro-Lizenz registriert, daher kann der Assistent es nicht nutzen. Registriere deine Pro-Seriennummer oder wähle eine Option ohne das Pro-Abzeichen (OpenAI, Claude mit deinem eigenen API-Schlüssel, Google Gemini).`,
        `${aiLockedChoice} necesita Tweakable Pro, y no hay ninguna licencia Pro registrada, así que el asistente no puede usarla. Registra tu número de serie Pro, o elige una opción sin la insignia Pro (OpenAI, Claude con tu propia clave de API, Google Gemini).`,
        `${aiLockedChoice}にはTweakable Proが必要ですが、Proライセンスが登録されていないため、アシスタントは使用できません。Proのシリアル番号を登録するか、Proバッジのないオプション（OpenAI、自分のAPIキーを使うClaude、Google Gemini）を選んでください。`,
      )}
      {/if}
    </span>
    <div class="a-btn-row">
      <button class="a-btn" type="button" onclick={onlicense}
        >{context.t('Enter a Pro serial', 'Saisir un numéro de série Pro', 'Pro-Seriennummer eingeben', 'Escribe un número de serie Pro', 'Proシリアル番号を入力')}</button>
    </div>
  </div>
{/if}

{#if panel.config?.provider === 'anthropic'}
  {#key billingRenderKey}
  <div class="a-field">
    <span class="a-label">{context.t('Billing', 'Facturation', 'Abrechnung', 'Facturación', '支払い方法')}</span>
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
          'Claude-Code-Terminal (Abo erlauben)',
          'Terminal de Claude Code (permitir suscripción)',
          'Claude Codeのターミナル（サブスクリプションを許可）',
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
      {context.t('Use my own API key', 'Utiliser ma propre clé API', 'Meinen eigenen API-Schlüssel verwenden', 'Usar mi propia clave de API', '自分のAPIキーを使う')}</label
    >
  </div>
  {/key}

  {#if panel.config?.billing === 'claude-code'}
    <p class="a-help" hidden={ai.aiLocked}>
      {ai.terminalAvailable
        ? context.t(
            "The assistant panel runs Claude Code, Anthropic's own program, in the app folder instead of the chat. Sign in inside it with your Claude account (Pro or Max) or an API key. Pick another option above to go back to the chat.",
            "Le panneau de l'assistant exécute Claude Code, le programme d'Anthropic, dans le dossier de l'application à la place de la discussion. Connectez-vous dans Claude Code avec votre compte Claude (Pro ou Max) ou une clé API. Choisissez une autre option ci-dessus pour revenir à la discussion.",
            'Der Assistent-Bereich führt Claude Code, das eigene Programm von Anthropic, im App-Ordner statt des Chats aus. Melde dich darin mit deinem Claude-Konto (Pro oder Max) oder einem API-Schlüssel an. Wähle oben eine andere Option, um zum Chat zurückzukehren.',
            'El panel del asistente ejecuta Claude Code, el propio programa de Anthropic, en la carpeta de la app en lugar del chat. Inicia sesión en él con tu cuenta de Claude (Pro o Max) o una clave de API. Elige otra opción arriba para volver al chat.',
            'アシスタントパネルでは、チャットの代わりに、Anthropic独自のプログラムであるClaude Codeをアプリのフォルダーで実行します。その中でClaudeアカウント（ProまたはMax）またはAPIキーでサインインしてください。チャットに戻るには、上で別のオプションを選んでください。',
          ) + (panel.config?.claudeCode.state === 'trial' ? gap + claudeTrialHelp : '')
        : terminalUnavailable(context, 'claude-code')}
    </p>
    {#if claudeAdmin?.needed}
      <div class="a-field">
        <span class="a-label"
          >{context.t('One-time Windows permission', 'Permission Windows unique', 'Einmalige Windows-Berechtigung', 'Permiso único de Windows', '1回限りのWindowsの権限')}</span>
        <span class="a-help">{claudeAdminExplanation(context, claudeAdmin.folders)}</span>
          <div class="a-btn-row">
            <button
              class="a-btn"
              type="button"
              disabled={claudeAdminBusy}
              onclick={allowClaudeAdmin}
              >{claudeAdminBusy
                ? context.t('Waiting for Windows...', 'En attente de Windows...', 'Warten auf Windows...', 'Esperando a Windows...', 'Windowsを待っています...')
                : claudeAdminFailed
                  ? context.t('Try again', 'Réessayer', 'Erneut versuchen', 'Reintentar', '再試行')
                  : context.t('Allow (administrator)', 'Autoriser (administrateur)', 'Erlauben (Administrator)', 'Permitir (administrador)', '許可（管理者）')}</button>
          </div>
      </div>
    {/if}
    {#if ai.terminalAvailable && ai.statuses['claude-code']?.supported}
      {@render agentVersion('claude-code', ai.statuses['claude-code'])}
    {/if}
  {:else}
    <div class="a-field">
      <span class="a-label"
        >{context.t('Anthropic API key', 'Clé API Anthropic', 'Anthropic-API-Schlüssel', 'Clave de API de Anthropic', 'AnthropicのAPIキー')}
        {#if panel.config?.hasKey}<span class="a-connected">{context.t(
          '(saved)',
          '(enregistrée)',
          '(gespeichert)',
          '(guardada)',
          '（保存済み）',
        )}</span>{/if}</span>
      <input class="a-input" type="password" placeholder="sk-ant-..." bind:value={keyDraft} />
      {@render keySaveRow()}
    </div>
  {/if}
{:else}
  {#if panel.config?.provider === 'openai'}
    {@render terminalBilling(
      'codex',
      context.t(
        'Codex terminal (allow ChatGPT plan)',
        'Terminal Codex (permet le forfait ChatGPT)',
        'Codex-Terminal (ChatGPT-Abo erlauben)',
        'Terminal de Codex (permitir plan de ChatGPT)',
        'Codexのターミナル（ChatGPTプランを許可）',
      ),
      context.t(
        "The assistant panel runs Codex, OpenAI's own program, in the app folder instead of the chat. Sign in inside it with your ChatGPT account or an OpenAI API key. Pick another option above to go back to the chat.",
        "Le panneau de l'assistant exécute Codex, le programme d'OpenAI, dans le dossier de l'application à la place de la discussion. Connectez-vous dans Codex avec votre compte ChatGPT ou une clé API OpenAI. Choisissez une autre option ci-dessus pour revenir à la discussion.",
        'Der Assistent-Bereich führt Codex, das eigene Programm von OpenAI, im App-Ordner statt des Chats aus. Melde dich darin mit deinem ChatGPT-Konto oder einem OpenAI-API-Schlüssel an. Wähle oben eine andere Option, um zum Chat zurückzukehren.',
        'El panel del asistente ejecuta Codex, el propio programa de OpenAI, en la carpeta de la app en lugar del chat. Inicia sesión en él con tu cuenta de ChatGPT o una clave de API de OpenAI. Elige otra opción arriba para volver al chat.',
        'アシスタントパネルでは、チャットの代わりに、OpenAI独自のプログラムであるCodexをアプリのフォルダーで実行します。その中でChatGPTアカウントまたはOpenAIのAPIキーでサインインしてください。チャットに戻るには、上で別のオプションを選んでください。',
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
        'Grok-Build-Terminal (X Subscription erlauben)',
        'Terminal de Grok Build (permitir plan X Subscription)',
        'Grok Buildのターミナル（X Subscriptionプランを許可）',
      ),
      context.t(
        "The assistant panel runs Grok Build, xAI's own program, in the app folder instead of the chat. Sign in inside it with your xAI account (an X Subscription plan). Pick another option above to go back to the chat.",
        "Le panneau de l'assistant exécute Grok Build, le programme de xAI, dans le dossier de l'application à la place de la discussion. Connectez-vous dans Grok Build avec votre compte xAI (un forfait de l'abonnement X). Choisissez une autre option ci-dessus pour revenir à la discussion.",
        'Der Assistent-Bereich führt Grok Build, das eigene Programm von xAI, im App-Ordner statt des Chats aus. Melde dich darin mit deinem xAI-Konto an (mit einer X Subscription). Wähle oben eine andere Option, um zum Chat zurückzukehren.',
        'El panel del asistente ejecuta Grok Build, el propio programa de xAI, en la carpeta de la app en lugar del chat. Inicia sesión en él con tu cuenta de xAI (un plan X Subscription). Elige otra opción arriba para volver al chat.',
        'アシスタントパネルでは、チャットの代わりに、xAI独自のプログラムであるGrok Buildをアプリのフォルダーで実行します。その中でxAIアカウント（X Subscriptionプラン）でサインインしてください。チャットに戻るには、上で別のオプションを選んでください。',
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
        'Antigravity-Terminal (Google-Konto erlauben)',
        'Terminal de Antigravity (permitir cuenta de Google)',
        'Antigravityのターミナル（Googleアカウントを許可）',
      ),
      context.t(
        "The assistant panel runs Antigravity, Google's own program, in the app folder instead of the chat. Sign in inside it with your Google account. Google may ask you to verify your account once: that check is Google's own. Pick another option above to go back to the chat.",
        "Le panneau de l'assistant exécute Antigravity, le programme de Google, dans le dossier de l'application à la place de la discussion. Connectez-vous dans Antigravity avec votre compte Google. Google peut vous demander de vérifier votre compte une fois : cette vérification est celle de Google. Choisissez une autre option ci-dessus pour revenir à la discussion.",
        'Der Assistent-Bereich führt Antigravity, das eigene Programm von Google, im App-Ordner statt des Chats aus. Melde dich darin mit deinem Google-Konto an. Google bittet dich eventuell einmal, dein Konto zu bestätigen: Diese Prüfung stammt von Google selbst. Wähle oben eine andere Option, um zum Chat zurückzukehren.',
        'El panel del asistente ejecuta Antigravity, el propio programa de Google, en la carpeta de la app en lugar del chat. Inicia sesión en él con tu cuenta de Google. Puede que Google te pida verificar tu cuenta una vez: esa comprobación es de Google. Elige otra opción arriba para volver al chat.',
        'アシスタントパネルでは、チャットの代わりに、Google独自のプログラムであるAntigravityをアプリのフォルダーで実行します。その中でGoogleアカウントでサインインしてください。Googleから一度アカウントの確認を求められることがあります：この確認はGoogle自身によるものです。チャットに戻るには、上で別のオプションを選んでください。',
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
        'Mistral-Vibe-Terminal (Mistral-Konto erlauben)',
        'Terminal de Mistral Vibe (permitir cuenta de Mistral)',
        'Mistral Vibeのターミナル（Mistralアカウントを許可）',
      ),
      context.t(
        "The assistant panel runs Mistral Vibe, Mistral's own program, in the app folder instead of the chat. Sign in inside it with your Mistral account: a free account allows limited use, a Vibe Pro or Team plan more. Pick another option above to go back to the chat.",
        "Le panneau de l'assistant exécute Mistral Vibe, le programme de Mistral, dans le dossier de l'application à la place de la discussion. Connectez-vous dans Mistral Vibe avec votre compte Mistral : un compte gratuit permet un usage limité, un forfait Vibe Pro ou Team davantage. Choisissez une autre option ci-dessus pour revenir à la discussion.",
        'Der Assistent-Bereich führt Mistral Vibe, das eigene Programm von Mistral, im App-Ordner statt des Chats aus. Melde dich darin mit deinem Mistral-Konto an: Ein kostenloses Konto erlaubt begrenzte Nutzung, ein Vibe-Pro- oder Team-Abo mehr. Wähle oben eine andere Option, um zum Chat zurückzukehren.',
        'El panel del asistente ejecuta Mistral Vibe, el propio programa de Mistral, en la carpeta de la app en lugar del chat. Inicia sesión en él con tu cuenta de Mistral: una cuenta gratuita permite un uso limitado; un plan Vibe Pro o Team, más. Elige otra opción arriba para volver al chat.',
        'アシスタントパネルでは、チャットの代わりに、Mistral独自のプログラムであるMistral Vibeをアプリのフォルダーで実行します。その中でMistralアカウントでサインインしてください：無料アカウントでは利用が制限され、Vibe ProまたはTeamプランではより多く使えます。チャットに戻るには、上で別のオプションを選んでください。',
      ),
      true,
    )}
  {/if}
  {#if !ai.codexChosen && !ai.grokChosen && !ai.antigravityChosen && !ai.vibeChosen}
  <!-- The custom OpenAI-compatible endpoint: its server URL (the presets use
       their fixed endpoint). -->
  {#if panel.config?.provider === 'openai-compatible'}
    <div class="a-field">
      <span class="a-label">{context.t('Server URL', 'URL du serveur', 'Server-URL', 'URL del servidor', 'サーバーURL')}</span>
      <input
        class="a-input"
        placeholder="http://localhost:8080/v1"
        bind:value={baseURLDraft} />
      <button
        class="a-btn"
        type="button"
        onclick={saveBaseURL}
        disabled={!baseURLDraft.trim()}
        >{context.t('Save URL', "Enregistrer l'URL", 'URL speichern', 'Guardar URL', 'URLを保存')}</button>
    </div>
  {:else}
    <p class="a-help">
      {context.t('Endpoint', 'Point de terminaison', 'Endpunkt', 'Endpoint', 'エンドポイント')}:
      <code>{presetEndpoint(panel.config?.provider)}</code>
    </p>
  {/if}

  {#if isLocalNoKey(panel.config?.provider)}
    <p class="a-help">
      {panel.config?.provider === 'lmstudio'
        ? context.t(
            "Runs against LM Studio's local server - no key needed. Start the server in LM Studio (Developer tab).",
            "Utilise le serveur local de LM Studio - aucune clé requise. Démarrez le serveur dans LM Studio (onglet Développeur).",
            'Nutzt den lokalen Server von LM Studio - kein Schlüssel nötig. Starte den Server in LM Studio (Tab „Developer“).',
            'Funciona con el servidor local de LM Studio - no hace falta clave. Inicia el servidor en LM Studio (pestaña Developer).',
            'LM Studioのローカルサーバーで動作します：キーは不要です。LM Studioでサーバーを起動してください（Developerタブ）。',
          )
        : context.t(
            'Runs against your local Ollama - no key needed. Make sure Ollama is running (ollama serve).',
            "Utilise votre Ollama local - aucune clé requise. Assurez-vous qu'Ollama est lancé (ollama serve).",
            'Nutzt dein lokales Ollama - kein Schlüssel nötig. Stelle sicher, dass Ollama läuft (ollama serve).',
            'Funciona con tu Ollama local - no hace falta clave. Asegúrate de que Ollama esté en ejecución (ollama serve).',
            'ローカルのOllamaで動作します：キーは不要です。Ollamaが起動していることを確認してください（ollama serve）。',
          )}
    </p>
  {:else}
    <div class="a-field">
      <span class="a-label"
        >{context.t('API key', 'Clé API', 'API-Schlüssel', 'Clave de API', 'APIキー')}
        {#if panel.config?.hasKey}<span class="a-connected">{context.t(
          '(saved)',
          '(enregistrée)',
          '(gespeichert)',
          '(guardada)',
          '（保存済み）',
        )}</span>{/if}</span>
      <input class="a-input" type="password" bind:value={keyDraft} />
      {@render keySaveRow()}
    </div>
  {/if}
  {/if}
{/if}

<h2>{context.t('Model', 'Modèle', 'Modell', 'Modelo', 'モデル')}</h2>
<div class="a-field">
  <span class="a-label">{context.t('Model', 'Modèle', 'Modell', 'Modelo', 'モデル')}</span>
  {#if ai.claudeCodeChosen}
    <!-- Claude Code gets the model through its --model flag. No live list (that
         needs an API key, and this mode signs in inside Claude Code), but its
         family aliases always work and never go stale: a dropdown of those, +
         "Other" for a full model name in the field. -->
    <p class="a-help">
      {context.t(
        'Passed to Claude Code when it starts. Each choice always means Anthropic\'s newest model of that family; pick "Other model name" to type a full model name. Changes apply at the next start (New chat restarts it); inside Claude Code, /model changes it too.',
        "Transmis à Claude Code au démarrage. Chaque choix désigne toujours le plus récent modèle d'Anthropic de cette famille ; choisissez « Autre nom de modèle » pour saisir un nom de modèle complet. Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Claude Code, /model le change aussi.",
        'Wird Claude Code beim Start übergeben. Jede Auswahl steht immer für das neueste Modell dieser Familie von Anthropic; wähle „Anderer Modellname“, um einen vollständigen Modellnamen einzugeben. Änderungen gelten ab dem nächsten Start („Neuer Chat“ startet es neu); in Claude Code geht das auch mit /model.',
        'Se pasa a Claude Code al iniciarse. Cada opción corresponde siempre al modelo más reciente de Anthropic de esa familia; elige “Otro nombre de modelo” para escribir un nombre de modelo completo. Los cambios se aplican en el próximo inicio (Nuevo chat lo reinicia); dentro de Claude Code, /model también lo cambia.',
        'Claude Codeの起動時に渡されます。どの選択肢も、常にそのファミリーのAnthropicの最新モデルを意味します。完全なモデル名を入力するには「ほかのモデル名」を選んでください。変更は次回の起動時に適用されます（「新しいチャット」で再起動します）。Claude Code内では/modelでも変更できます。',
      )}
    </p>
    <select
      class="a-input"
      aria-label={context.t('Claude Code model', 'Modèle de Claude Code', 'Claude-Code-Modell', 'Modelo de Claude Code', 'Claude Codeのモデル')}
      value={claudeModelOther ? OTHER_MODEL : claudeSavedModel}
      onchange={(e) => pickClaudeModel(e.currentTarget.value)}>
      {#each CLAUDE_CODE_MODEL_ALIASES as alias}
        <option value={alias}>{claudeAliasLabel(context, alias)}</option>
      {/each}
      <option value={OTHER_MODEL}
        >{context.t('Other model name...', 'Autre nom de modèle...', 'Anderer Modellname...', 'Otro nombre de modelo...', 'ほかのモデル名...')}</option>
    </select>
  {:else if codexModelList}
    <!-- Codex gets the model through its -m flag. Its own catalog (the Codex
         version in use) fills the dropdown, + its default (no -m) and "Other"
         for a name it does not list. -->
    <p class="a-help">
      {context.t(
        'Passed to Codex when it starts. The list comes from Codex itself (the models of the Codex version in use); "Codex default" lets Codex choose, the best choice with a ChatGPT plan. Pick "Other model name" for one it does not list. Changes apply at the next start (New chat restarts it); inside Codex, /model changes it too.',
        "Transmis à Codex au démarrage. La liste vient de Codex lui-même (les modèles de la version de Codex utilisée) ; « Modèle par défaut de Codex » laisse Codex choisir, le meilleur choix avec un forfait ChatGPT. Choisissez « Autre nom de modèle » pour un modèle qu'il ne liste pas. Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Codex, /model le change aussi.",
        'Wird Codex beim Start übergeben. Die Liste kommt von Codex selbst (die Modelle der verwendeten Codex-Version); „Codex-Standard“ lässt Codex wählen, die beste Wahl mit einem ChatGPT-Abo. Wähle „Anderer Modellname“ für ein Modell, das nicht aufgelistet ist. Änderungen gelten ab dem nächsten Start („Neuer Chat“ startet es neu); in Codex geht das auch mit /model.',
        'Se pasa a Codex al iniciarse. La lista viene del propio Codex (los modelos de la versión de Codex en uso); “Predeterminado de Codex” deja elegir a Codex, la mejor opción con un plan de ChatGPT. Elige “Otro nombre de modelo” para uno que no esté en la lista. Los cambios se aplican en el próximo inicio (Nuevo chat lo reinicia); dentro de Codex, /model también lo cambia.',
        'Codexの起動時に渡されます。リストはCodex自体から取得したもの（使用中のCodexのバージョンのモデル）です。「Codexの既定」を選ぶとCodexに任せます。ChatGPTプランでは最適な選択です。リストにないモデルは「ほかのモデル名」を選んでください。変更は次回の起動時に適用されます（「新しいチャット」で再起動します）。Codex内では/modelでも変更できます。',
      )}
    </p>
    <select
      class="a-input"
      aria-label={context.t('Codex model', 'Modèle de Codex', 'Codex-Modell', 'Modelo de Codex', 'Codexのモデル')}
      value={codexModelOther ? OTHER_MODEL : savedModel}
      onchange={(e) => pickCodexModel(e.currentTarget.value)}>
      <option value=""
        >{context.t(
          'Codex default (recommended)',
          'Modèle par défaut de Codex (recommandé)',
          'Codex-Standard (empfohlen)',
          'Predeterminado de Codex (recomendado)',
          'Codexの既定（推奨）',
        )}</option>
      {#each codexModels ?? [] as m}
        <option value={m.id}>{m.description ? `${m.name} - ${m.description}` : m.name}</option>
      {/each}
      <option value={OTHER_MODEL}
        >{context.t('Other model name...', 'Autre nom de modèle...', 'Anderer Modellname...', 'Otro nombre de modelo...', 'ほかのモデル名...')}</option>
    </select>
  {:else if grokModelList}
    <!-- Grok Build gets the model through its -m flag. The signed-in account's
         list (a caged `grok models`) fills the dropdown, + its default (no -m)
         and "Other" for a name it does not list. -->
    <p class="a-help">
      {context.t(
        'Passed to Grok Build when it starts. The list comes from Grok itself (the models of your plan); "Grok default" lets Grok choose, the best choice with a plan. Changes apply at the next start (New chat restarts it); inside Grok Build, /model changes it too.',
        "Transmis à Grok Build au démarrage. La liste vient de Grok lui-même (les modèles de votre forfait) ; « Modèle par défaut de Grok » laisse Grok choisir, le meilleur choix avec un forfait. Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Grok Build, /model le change aussi.",
        'Wird Grok Build beim Start übergeben. Die Liste kommt von Grok selbst (die Modelle deines Abos); „Grok-Standard“ lässt Grok wählen, die beste Wahl mit einem Abo. Änderungen gelten ab dem nächsten Start („Neuer Chat“ startet es neu); in Grok Build geht das auch mit /model.',
        'Se pasa a Grok Build al iniciarse. La lista viene del propio Grok (los modelos de tu plan); “Predeterminado de Grok” deja elegir a Grok, la mejor opción con un plan. Los cambios se aplican en el próximo inicio (Nuevo chat lo reinicia); dentro de Grok Build, /model también lo cambia.',
        'Grok Buildの起動時に渡されます。リストはGrok自体から取得したもの（プランのモデル）です。「Grokの既定」を選ぶとGrokに任せます。プランでは最適な選択です。変更は次回の起動時に適用されます（「新しいチャット」で再起動します）。Grok Build内では/modelでも変更できます。',
      )}
    </p>
    <select
      class="a-input"
      aria-label={context.t('Grok Build model', 'Modèle de Grok Build', 'Grok-Build-Modell', 'Modelo de Grok Build', 'Grok Buildのモデル')}
      value={grokModelOther ? OTHER_MODEL : savedModel}
      onchange={(e) => pickGrokModel(e.currentTarget.value)}>
      <option value=""
        >{context.t(
          'Grok default (recommended)',
          'Modèle par défaut de Grok (recommandé)',
          'Grok-Standard (empfohlen)',
          'Predeterminado de Grok (recomendado)',
          'Grokの既定（推奨）',
        )}{grokModels?.defaultModel
          ? context.t(
              ` - ${grokModels.defaultModel}`,
              ` - ${grokModels.defaultModel}`,
              ` - ${grokModels.defaultModel}`,
              ` - ${grokModels.defaultModel}`,
              `：${grokModels.defaultModel}`,
            )
          : ''}</option>
      {#each grokModels?.models ?? [] as m}
        <option value={m}>{m}</option>
      {/each}
      <option value={OTHER_MODEL}
        >{context.t('Other model name...', 'Autre nom de modèle...', 'Anderer Modellname...', 'Otro nombre de modelo...', 'ほかのモデル名...')}</option>
    </select>
  {:else if ai.grokChosen}
    <!-- No list (not installed or not signed in yet, or unreadable): the
         free-text field alone. -->
    <p class="a-help">
      {context.t(
        "Passed to Grok Build when it starts. Leave it empty to use Grok's default model (best with a plan). Once you have signed in inside Grok Build, your plan's models are listed here. Changes apply at the next start (New chat restarts it); inside Grok Build, /model changes it too.",
        "Transmis à Grok Build au démarrage. Laissez-le vide pour utiliser le modèle par défaut de Grok (le meilleur choix avec un forfait). Une fois connecté dans Grok Build, les modèles de votre forfait sont listés ici. Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Grok Build, /model le change aussi.",
        'Wird Grok Build beim Start übergeben. Lass es leer, um das Standardmodell von Grok zu nutzen (am besten mit einem Abo). Sobald du dich in Grok Build angemeldet hast, werden hier die Modelle deines Abos aufgelistet. Änderungen gelten ab dem nächsten Start („Neuer Chat“ startet es neu); in Grok Build geht das auch mit /model.',
        'Se pasa a Grok Build al iniciarse. Déjalo vacío para usar el modelo predeterminado de Grok (lo mejor con un plan). Cuando hayas iniciado sesión dentro de Grok Build, los modelos de tu plan aparecerán aquí. Los cambios se aplican en el próximo inicio (Nuevo chat lo reinicia); dentro de Grok Build, /model también lo cambia.',
        'Grok Buildの起動時に渡されます。空のままにすると、Grokの既定のモデルを使います（プランでは最適です）。Grok Build内でサインインすると、プランのモデルがここに表示されます。変更は次回の起動時に適用されます（「新しいチャット」で再起動します）。Grok Build内では/modelでも変更できます。',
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
        'Wird Antigravity beim Start übergeben. Die Liste kommt von Antigravity selbst (die Modelle deines Google-Kontos); „Antigravity-Standard“ lässt es wählen. Wähle „Anderer Modellname“ für ein Modell, das nicht aufgelistet ist. Änderungen gelten ab dem nächsten Start („Neuer Chat“ startet es neu); in Antigravity geht das auch mit /model.',
        'Se pasa a Antigravity al iniciarse. La lista viene del propio Antigravity (los modelos de tu cuenta de Google); “Predeterminado de Antigravity” le deja elegir. Elige “Otro nombre de modelo” para uno que no esté en la lista. Los cambios se aplican en el próximo inicio (Nuevo chat lo reinicia); dentro de Antigravity, /model también lo cambia.',
        'Antigravityの起動時に渡されます。リストはAntigravity自体から取得したもの（Googleアカウントのモデル）です。「Antigravityの既定」を選ぶとAntigravityに任せます。リストにないモデルは「ほかのモデル名」を選んでください。変更は次回の起動時に適用されます（「新しいチャット」で再起動します）。Antigravity内では/modelでも変更できます。',
      )}
    </p>
    <select
      class="a-input"
      aria-label={context.t('Antigravity model', "Modèle d'Antigravity", 'Antigravity-Modell', 'Modelo de Antigravity', 'Antigravityのモデル')}
      value={antigravityModelOther ? OTHER_MODEL : savedModel}
      onchange={(e) => pickAntigravityModel(e.currentTarget.value)}>
      <option value=""
        >{context.t(
          'Antigravity default (recommended)',
          "Modèle par défaut d'Antigravity (recommandé)",
          'Antigravity-Standard (empfohlen)',
          'Predeterminado de Antigravity (recomendado)',
          'Antigravityの既定（推奨）',
        )}</option>
      {#each antigravityModels as m}
        <option value={m.id}>{m.name}</option>
      {/each}
      <option value={OTHER_MODEL}
        >{context.t('Other model name...', 'Autre nom de modèle...', 'Anderer Modellname...', 'Otro nombre de modelo...', 'ほかのモデル名...')}</option>
    </select>
  {:else if ai.antigravityChosen}
    <!-- No list (not installed or not signed in yet, or unreadable): the
         free-text field alone. -->
    <p class="a-help">
      {context.t(
        "Passed to Antigravity when it starts. Leave it empty to use Antigravity's default model. Once you have signed in inside Antigravity, your account's models are listed here. Changes apply at the next start (New chat restarts it); inside Antigravity, /model changes it too.",
        "Transmis à Antigravity au démarrage. Laissez-le vide pour utiliser le modèle par défaut d'Antigravity. Une fois connecté dans Antigravity, les modèles de votre compte sont listés ici. Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Antigravity, /model le change aussi.",
        'Wird Antigravity beim Start übergeben. Lass es leer, um das Standardmodell von Antigravity zu nutzen. Sobald du dich in Antigravity angemeldet hast, werden hier die Modelle deines Kontos aufgelistet. Änderungen gelten ab dem nächsten Start („Neuer Chat“ startet es neu); in Antigravity geht das auch mit /model.',
        'Se pasa a Antigravity al iniciarse. Déjalo vacío para usar el modelo predeterminado de Antigravity. Cuando hayas iniciado sesión dentro de Antigravity, los modelos de tu cuenta aparecerán aquí. Los cambios se aplican en el próximo inicio (Nuevo chat lo reinicia); dentro de Antigravity, /model también lo cambia.',
        'Antigravityの起動時に渡されます。空のままにすると、Antigravityの既定のモデルを使います。Antigravity内でサインインすると、アカウントのモデルがここに表示されます。変更は次回の起動時に適用されます（「新しいチャット」で再起動します）。Antigravity内では/modelでも変更できます。',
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
        'Wird Mistral Vibe beim Start einer neuen Sitzung übergeben. Lass es leer, um das Modell deines Abos zu nutzen (empfohlen): Ein Name, den Mistral Vibe nicht kennt, lässt es schon beim Start scheitern. Änderungen gelten ab dem nächsten Start („Neuer Chat“ startet es neu); in Mistral Vibe geht das auch mit /model.',
        'Se pasa a Mistral Vibe al iniciar una nueva sesión. Déjalo vacío para usar el modelo de tu plan (recomendado): un nombre que Mistral Vibe no conoce lo detiene al iniciarse. Los cambios se aplican en el próximo inicio (Nuevo chat lo reinicia); dentro de Mistral Vibe, /model también lo cambia.',
        'Mistral Vibeが新しいセッションを開始するときに渡されます。空のままにすると、プランのモデルを使います（推奨）：Mistral Vibeが知らない名前を指定すると、起動時に停止します。変更は次回の起動時に適用されます（「新しいチャット」で再起動します）。Mistral Vibe内では/modelでも変更できます。',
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
        'Wird Codex beim Start übergeben. Lass es leer, um das Standardmodell von Codex zu nutzen (am besten mit einem ChatGPT-Abo). Änderungen gelten ab dem nächsten Start („Neuer Chat“ startet es neu); in Codex geht das auch mit /model.',
        'Se pasa a Codex al iniciarse. Déjalo vacío para usar el modelo predeterminado de Codex (lo mejor con un plan de ChatGPT). Los cambios se aplican en el próximo inicio (Nuevo chat lo reinicia); dentro de Codex, /model también lo cambia.',
        'Codexの起動時に渡されます。空のままにすると、Codexの既定のモデルを使います（ChatGPTプランでは最適です）。変更は次回の起動時に適用されます（「新しいチャット」で再起動します）。Codex内では/modelでも変更できます。',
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
            >{modelDraft || context.t('(choose a model)', '(choisir un modèle)', '(Modell auswählen)', '(elige un modelo)', '（モデルを選択）')}</option>
        {/if}
        {#each discoveredModels as m}<option value={m}>{m}</option>{/each}
      </select>
      <button
        class="a-refresh-btn"
        class:a-spinning={discovering}
        type="button"
        onclick={findModels}
        disabled={discovering}
        title={context.t('Refresh the list', 'Actualiser la liste', 'Liste aktualisieren', 'Actualizar la lista', 'リストを更新')}
        aria-label={context.t('Refresh the list', 'Actualiser la liste', 'Liste aktualisieren', 'Actualizar la lista', 'リストを更新')}>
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
        'Speichere oben einen API-Schlüssel, um die verfügbaren Modelle zu laden.',
        'Guarda una clave de API arriba para cargar los modelos disponibles.',
        '上でAPIキーを保存すると、利用できるモデルが読み込まれます。',
      )}
    </p>
  {:else if panel.config?.modelListHint === 'url'}
    <!-- The custom endpoint has no base URL yet: same idea, point at the URL
         field above. -->
    <p class="a-model-need">
      {context.t(
        'Set the server URL above to load the available models.',
        "Indiquez l'URL du serveur ci-dessus pour charger les modèles disponibles.",
        'Gib oben die Server-URL ein, um die verfügbaren Modelle zu laden.',
        'Indica la URL del servidor arriba para cargar los modelos disponibles.',
        '上でサーバーURLを設定すると、利用できるモデルが読み込まれます。',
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
        ? context.t('Listing models...', 'Chargement des modèles...', 'Modelle werden abgerufen...', 'Listando modelos...', 'モデルを一覧表示しています...')
        : context.t('List models...', 'Lister les modèles...', 'Modelle auflisten...', 'Listar modelos...', 'モデルを一覧表示...')}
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
      aria-label={context.t('Model name', 'Nom du modèle', 'Modellname', 'Nombre del modelo', 'モデル名')}
      bind:value={modelDraft}
      placeholder={ai.antigravityChosen
        ? 'gemini-4-hydrogen'
        : ai.vibeChosen
          ? 'mistral-large-4'
          : modelPlaceholder(panel.config?.provider)} />
    <div class="a-btn-row">
      <button class="a-btn" type="button" onclick={saveModel}
        >{context.t('Save model', 'Enregistrer le modèle', 'Modell speichern', 'Guardar modelo', 'モデルを保存')}</button>
      {#if !ai.terminalAgentChosen}
        <button
          class="a-btn a-btn-ghost"
          type="button"
          onclick={testConnection}
          disabled={testing}
          >{testing
            ? context.t('Testing...', 'Test en cours...', 'Wird getestet...', 'Probando...', 'テスト中...')
            : context.t('Test connection', 'Tester la connexion', 'Verbindung testen', 'Probar conexión', '接続をテスト')}</button>
      {/if}
    </div>
  {/if}
</div>

<div class="a-field">
  <span class="a-label">{context.t('Effort', 'Effort', 'Aufwand', 'Esfuerzo', 'エフォート')}</span>
  <select
    class="a-input"
    aria-label={context.t('Effort', 'Effort', 'Aufwand', 'Esfuerzo', 'エフォート')}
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
        'Wird Claude Code beim Start übergeben (--effort); Änderungen gelten ab dem nächsten Start.',
        'Se pasa a Claude Code al iniciarse (--effort); los cambios se aplican en el próximo inicio.',
        'Claude Codeの起動時に渡されます（--effort）。変更は次回の起動時に適用されます。',
      )}</span>
  {:else if ai.grokChosen}
    <span class="a-help"
      >{context.t(
        'Passed to Grok Build when it starts (--reasoning-effort); changes apply at the next start. These are the levels of the plan models; one that lacks a level (Grok 4.5 has no Extra high) runs at its own default.',
        "Transmis à Grok Build au démarrage (--reasoning-effort) ; les changements s'appliquent au prochain démarrage. Ce sont les niveaux des modèles du forfait ; un modèle sans ce niveau (Grok 4.5 n'a pas Très élevé) utilise son niveau par défaut.",
        'Wird Grok Build beim Start übergeben (--reasoning-effort); Änderungen gelten ab dem nächsten Start. Das sind die Stufen der Abo-Modelle; ein Modell ohne eine Stufe (Grok 4.5 hat kein „Sehr hoch“) läuft mit seiner eigenen Standardstufe.',
        'Se pasa a Grok Build al iniciarse (--reasoning-effort); los cambios se aplican en el próximo inicio. Estos son los niveles de los modelos del plan; un modelo que no tiene un nivel (Grok 4.5 no tiene Extra alto) funciona con su propio valor predeterminado.',
        'Grok Buildの起動時に渡されます（--reasoning-effort）。変更は次回の起動時に適用されます。これらはプランのモデルのレベルです。あるレベルを持たないモデル（Grok 4.5には「超高」がありません）は、そのモデル自体の既定値で動作します。',
      )}</span>
  {:else if ai.antigravityChosen && antigravityModelInfo?.efforts.length}
    <span class="a-help"
      >{context.t(
        `Passed to Antigravity when it starts (--effort); changes apply at the next start. These are the levels ${antigravityModelInfo.name} offers.`,
        `Transmis à Antigravity au démarrage (--effort) ; les changements s'appliquent au prochain démarrage. Ce sont les niveaux qu'offre ${antigravityModelInfo.name}.`,
        `Wird Antigravity beim Start übergeben (--effort); Änderungen gelten ab dem nächsten Start. Das sind die Stufen, die ${antigravityModelInfo.name} anbietet.`,
        `Se pasa a Antigravity al iniciarse (--effort); los cambios se aplican en el próximo inicio. Estos son los niveles que ofrece ${antigravityModelInfo.name}.`,
        `Antigravityの起動時に渡されます（--effort）。変更は次回の起動時に適用されます。これらは${antigravityModelInfo.name}が提供するレベルです。`,
      )}</span>
  {:else if ai.antigravityChosen}
    <span class="a-help"
      >{context.t(
        "Passed to Antigravity when it starts (--effort); changes apply at the next start. If its model lacks the level, Antigravity says so when it starts and uses that model's own default.",
        "Transmis à Antigravity au démarrage (--effort) ; les changements s'appliquent au prochain démarrage. Si son modèle n'a pas ce niveau, Antigravity le signale à son démarrage et utilise le niveau par défaut de ce modèle.",
        'Wird Antigravity beim Start übergeben (--effort); Änderungen gelten ab dem nächsten Start. Wenn sein Modell die Stufe nicht hat, meldet Antigravity das beim Start und nutzt die Standardstufe dieses Modells.',
        'Se pasa a Antigravity al iniciarse (--effort); los cambios se aplican en el próximo inicio. Si su modelo no tiene ese nivel, Antigravity lo indica al iniciarse y usa el valor predeterminado de ese modelo.',
        'Antigravityの起動時に渡されます（--effort）。変更は次回の起動時に適用されます。モデルにそのレベルがない場合、Antigravityは起動時にそのことを伝え、そのモデル自体の既定値を使います。',
      )}</span>
  {:else if ai.vibeChosen}
    <span class="a-help"
      >{context.t(
        'Passed to Mistral Vibe when it starts a new session (--thinking); changes apply at the next start. The levels offered depend on the model.',
        "Transmis à Mistral Vibe quand il démarre une nouvelle session (--thinking) ; les changements s'appliquent au prochain démarrage. Les niveaux offerts dépendent du modèle.",
        'Wird Mistral Vibe beim Start einer neuen Sitzung übergeben (--thinking); Änderungen gelten ab dem nächsten Start. Die angebotenen Stufen hängen vom Modell ab.',
        'Se pasa a Mistral Vibe al iniciar una nueva sesión (--thinking); los cambios se aplican en el próximo inicio. Los niveles disponibles dependen del modelo.',
        'Mistral Vibeが新しいセッションを開始するときに渡されます（--thinking）。変更は次回の起動時に適用されます。提供されるレベルはモデルによって異なります。',
      )}</span>
  {:else if ai.codexChosen && codexModelInfo?.efforts.length}
    <span class="a-help"
      >{context.t(
        `Passed to Codex when it starts; changes apply at the next start. These are the levels ${codexModelInfo.name} offers.`,
        `Transmis à Codex au démarrage ; les changements s'appliquent au prochain démarrage. Ce sont les niveaux qu'offre ${codexModelInfo.name}.`,
        `Wird Codex beim Start übergeben; Änderungen gelten ab dem nächsten Start. Das sind die Stufen, die ${codexModelInfo.name} anbietet.`,
        `Se pasa a Codex al iniciarse; los cambios se aplican en el próximo inicio. Estos son los niveles que ofrece ${codexModelInfo.name}.`,
        `Codexの起動時に渡されます。変更は次回の起動時に適用されます。これらは${codexModelInfo.name}が提供するレベルです。`,
      )}</span>
  {:else if ai.codexChosen}
    <span class="a-help"
      >{context.t(
        'Passed to Codex when it starts; changes apply at the next start. The levels offered depend on the model.',
        "Transmis à Codex au démarrage ; les changements s'appliquent au prochain démarrage. Les niveaux offerts dépendent du modèle.",
        'Wird Codex beim Start übergeben; Änderungen gelten ab dem nächsten Start. Die angebotenen Stufen hängen vom Modell ab.',
        'Se pasa a Codex al iniciarse; los cambios se aplican en el próximo inicio. Los niveles disponibles dependen del modelo.',
        'Codexの起動時に渡されます。変更は次回の起動時に適用されます。提供されるレベルはモデルによって異なります。',
      )}</span>
  {:else if panel.config && panel.config.provider === 'openai'}
    <span class="a-help"
      >{context.t(
        'Applies to OpenAI reasoning models (o-series, GPT-5); other OpenAI models ignore it.',
        "S'applique aux modèles de raisonnement OpenAI (série o, GPT-5) ; les autres modèles OpenAI l'ignorent.",
        'Gilt für OpenAI-Reasoning-Modelle (o-Serie, GPT-5); andere OpenAI-Modelle ignorieren es.',
        'Se aplica a los modelos de razonamiento de OpenAI (serie o, GPT-5); los demás modelos de OpenAI lo ignoran.',
        'OpenAIの推論モデル（oシリーズ、GPT-5）に適用されます。ほかのOpenAIモデルでは無視されます。',
      )}</span>
  {:else if panel.config && panel.config.provider === 'google'}
    <span class="a-help"
      >{context.t(
        'Applies to Gemini 3 models (mapped to the thinking level); earlier Gemini models ignore it.',
        "S'applique aux modèles Gemini 3 (converti en niveau de réflexion) ; les modèles Gemini antérieurs l'ignorent.",
        'Gilt für Gemini-3-Modelle (auf die Denkstufe abgebildet); ältere Gemini-Modelle ignorieren es.',
        'Se aplica a los modelos Gemini 3 (se traduce al nivel de razonamiento); los modelos Gemini anteriores lo ignoran.',
        'Gemini 3モデルに適用されます（思考レベルに対応）。それ以前のGeminiモデルでは無視されます。',
      )}</span>
  {:else if panel.config && panel.config.provider === 'xai'}
    <span class="a-help"
      >{context.t(
        'Applies to grok-3-mini models (low or high); other Grok models ignore it.',
        "S'applique aux modèles grok-3-mini (faible ou élevé) ; les autres modèles Grok l'ignorent.",
        'Gilt für grok-3-mini-Modelle (niedrig oder hoch); andere Grok-Modelle ignorieren es.',
        'Se aplica a los modelos grok-3-mini (bajo o alto); los demás modelos de Grok lo ignoran.',
        'grok-3-miniモデル（lowまたはhigh）に適用されます。ほかのGrokモデルでは無視されます。',
      )}</span>
  {:else if panel.config && panel.config.provider !== 'anthropic'}
    <span class="a-help"
      >{context.t(
        'This provider ignores the effort setting.',
        "Ce fournisseur ignore le réglage d'effort.",
        'Dieser Anbieter ignoriert die Aufwand-Einstellung.',
        'Este proveedor ignora el ajuste de esfuerzo.',
        'このプロバイダーはエフォート設定を無視します。',
      )}</span>
  {/if}
</div>

{#if ai.claudeCodeChosen}
  <div class="a-field">
    <span class="a-label">{context.t('Permission mode', 'Mode de permission', 'Berechtigungsmodus', 'Modo de permisos', '権限モード')}</span>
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
        >{context.t('Accept edits (default)', 'Accepter les modifications (défaut)', 'Bearbeitungen akzeptieren (Standard)', 'Aceptar ediciones (predeterminado)', '編集を承認（既定）')}</option>
      <option value="auto">{context.t('Auto mode', 'Mode auto', 'Auto-Modus', 'Modo automático', '自動モード')}</option>
      <option value="ask">{context.t('Ask every time', 'Demander à chaque fois', 'Jedes Mal fragen', 'Preguntar cada vez', '毎回確認する')}</option>
      <option value="bypass"
        >{context.t('Bypass all permissions', 'Ignorer toutes les permissions', 'Alle Berechtigungen umgehen', 'Omitir todos los permisos', 'すべての権限確認をスキップ')}</option>
    </select>
    <span class="a-help"
      >{context.t(
        'The mode Claude Code starts in (--permission-mode): what it asks you about first. Accept edits = file changes without asking, commands still ask; Auto = Claude Code decides what still needs your OK; Ask every time = every change and command; Bypass = never asks. Changes apply at the next start (New chat restarts it); inside Claude Code, Shift+Tab switches the mode too.',
        "Le mode dans lequel Claude Code démarre (--permission-mode) : ce pour quoi il vous demande d'abord. Accepter les modifications = changements de fichiers sans demander, les commandes demandent toujours ; Auto = Claude Code décide ce qui demande encore votre accord ; Demander à chaque fois = chaque changement et chaque commande ; Ignorer = ne demande jamais. Les changements s'appliquent au prochain démarrage (Nouvelle discussion le redémarre) ; dans Claude Code, Maj+Tab change aussi le mode.",
        'Der Modus, in dem Claude Code startet (--permission-mode): wonach es dich zuerst fragt. Bearbeitungen akzeptieren = Dateiänderungen ohne Nachfrage, Befehle fragen weiterhin; Auto = Claude Code entscheidet, was noch dein OK braucht; Jedes Mal fragen = jede Änderung und jeder Befehl; Umgehen = fragt nie. Änderungen gelten ab dem nächsten Start („Neuer Chat“ startet es neu); in Claude Code wechselt auch Shift+Tab den Modus.',
        'El modo en que se inicia Claude Code (--permission-mode): sobre qué te pregunta primero. Aceptar ediciones = cambios de archivos sin preguntar, los comandos siguen preguntando; Auto = Claude Code decide qué necesita aún tu visto bueno; Preguntar cada vez = cada cambio y comando; Omitir = nunca pregunta. Los cambios se aplican en el próximo inicio (Nuevo chat lo reinicia); dentro de Claude Code, Shift+Tab también cambia el modo.',
        'Claude Codeの起動時のモード（--permission-mode）：最初に何を確認するかを決めます。「編集を承認」はファイルの変更を確認なしで行い、コマンドは確認します。「自動モード」はまだ承認が必要なものをClaude Codeが判断します。「毎回確認する」はすべての変更とコマンドを確認します。「すべての権限確認をスキップ」は一切確認しません。変更は次回の起動時に適用されます（「新しいチャット」で再起動します）。Claude Code内では、Shift+Tabでもモードを切り替えられます。',
      )}</span>
    {#if panel.config?.claudePermissionMode === 'bypass'}
      <div class="a-warn">
        {context.t(
          'Heads up: Claude Code will run any command without asking. It stays in the sandbox (Settings > Containment) and, unless you chose "Apply automatically", its changes still wait for you to apply them - but a bad instruction in what it reads could make it run commands you would have refused.',
          "Attention : Claude Code exécutera n'importe quelle commande sans demander. Il reste dans le bac à sable (Réglages > Confinement) et, sauf si vous avez choisi « Appliquer automatiquement », ses changements attendent toujours que vous les appliquiez - mais une mauvaise instruction dans ce qu'il lit pourrait lui faire exécuter des commandes que vous auriez refusées.",
          'Achtung: Claude Code führt jeden Befehl aus, ohne zu fragen. Es bleibt in der Sandbox (Einstellungen > Isolierung) und, sofern du nicht „Automatisch übernehmen“ gewählt hast, warten seine Änderungen weiterhin darauf, dass du sie übernimmst - aber eine schädliche Anweisung in dem, was es liest, könnte es Befehle ausführen lassen, die du abgelehnt hättest.',
          'Atención: Claude Code ejecutará cualquier comando sin preguntar. Se queda en el sandbox (Ajustes > Aislamiento) y, salvo que hayas elegido “Aplicar automáticamente”, sus cambios siguen esperando a que los apliques; pero una instrucción maliciosa en lo que lee podría hacer que ejecute comandos que habrías rechazado.',
          '注意：Claude Codeは確認なしで任意のコマンドを実行します。サンドボックス内にとどまり（設定 > 隔離）、「自動的に適用」を選んでいない限り、変更は引き続き適用を待ちます。ただし、読み込んだ内容に悪意のある指示が含まれていると、あなたなら拒否したはずのコマンドを実行してしまう可能性があります。',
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
