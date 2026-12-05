// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// ai-text.ts - Settings > AI's wording and per-provider facts (pure: the
// panel's Context comes in, so it is unit-tested): provider names, preset
// endpoints, model placeholders, billing and effort labels, the Claude Code
// model aliases' labels, the terminal agents' names, the Claude Code trial.
//==============================================================================

import type { AiBilling, ProTrialAccess, TerminalAgent } from '../../src/shell-bridge';
import type { Translate } from './context.svelte';
import type { EffortLevel } from './agentModels';

/**
 * A billing option's name (the Pro dialog, Settings > AI's locked-choice
 * notice).
 */
export function billingLabel(context: Translate, billing: AiBilling): string {
  if (billing === 'claude-code')
    return context.t('The Claude Code terminal', 'Le terminal Claude Code');
  if (billing === 'codex') return context.t('The Codex terminal', 'Le terminal Codex');
  if (billing === 'grok-build')
    return context.t('The Grok Build terminal', 'Le terminal Grok Build');
  return context.t('Your own API key', 'Votre propre clé API');
}

/**
 * The Claude Code terminal's free trial in a few words, beside its "Pro" pill
 * (Settings > AI, the "Connect an AI" screen); '' once Pro unlocks it.
 */
export function claudeTrialNote(context: Translate, access: ProTrialAccess): string {
  if (access.state === 'pro') return '';
  if (access.state === 'expired') {
    return access.clockBehind
      ? context.t('Trial on hold: check the date', 'Essai en pause : vérifiez la date')
      : context.t('Trial ended', 'Essai terminé');
  }
  const n = access.daysLeft ?? 0;
  if (!access.started) return context.t(`Free ${n}-day trial`, `Essai gratuit de ${n} jours`);
  return n === 1
    ? context.t('Trial: 1 day left', 'Essai : 1 jour restant')
    : context.t(`Trial: ${n} days left`, `Essai : ${n} jours restants`);
}

/**
 * How a billing reads inside a sentence ("The assistant now uses ...").
 */
export function billingPhrase(context: Translate, billing: AiBilling): string {
  if (billing === 'claude-code')
    return context.t('the Claude Code terminal', 'le terminal Claude Code');
  if (billing === 'codex') return context.t('the Codex terminal', 'le terminal Codex');
  if (billing === 'grok-build')
    return context.t('the Grok Build terminal', 'le terminal Grok Build');
  return context.t('your own API key', 'votre propre clé API');
}

/**
 * The friendly, human-readable provider name (mirrors the Provider dropdown
 * option labels), used for the "current model" line under the AI title.
 */
export function providerLabel(context: Translate, provider: string | undefined): string {
  if (provider === 'anthropic') return context.t('Claude (Anthropic)', 'Claude (Anthropic)');
  if (provider === 'openai') return 'OpenAI';
  if (provider === 'google') return context.t('Google Gemini', 'Google Gemini');
  if (provider === 'xai') return context.t('xAI Grok', 'xAI Grok');
  if (provider === 'deepseek') return 'DeepSeek';
  if (provider === 'mistral') return 'Mistral';
  if (provider === 'ollama') return context.t('Ollama (local)', 'Ollama (local)');
  if (provider === 'ollama-cloud') return context.t('Ollama Cloud', 'Ollama Cloud');
  if (provider === 'lmstudio') return context.t('LM Studio (local)', 'LM Studio (local)');
  if (provider === 'openrouter') return 'OpenRouter';
  if (provider === 'zai') return context.t('z.ai (GLM)', 'z.ai (GLM)');
  if (provider === 'qwen') return context.t('Qwen (Alibaba)', 'Qwen (Alibaba)');
  if (provider === 'moonshot') return context.t('Moonshot (Kimi)', 'Moonshot (Kimi)');
  if (provider === 'opencode') return context.t('OpenCode Zen', 'OpenCode Zen');
  if (provider === 'openai-compatible')
    return context.t(
      'Custom endpoint (OpenAI-compatible)',
      'Point de terminaison personnalisé (compatible OpenAI)',
    );
  return provider ?? '';
}

/**
 * The fixed endpoint shown as a hint for the preset providers (mirrors
 * model-factory's PROVIDER_PRESETS; display-only). Empty for the custom +
 * Anthropic providers.
 */
export function presetEndpoint(provider: string | undefined): string {
  if (provider === 'openai') return 'https://api.openai.com/v1';
  if (provider === 'google') return 'https://generativelanguage.googleapis.com/v1beta';
  if (provider === 'xai') return 'https://api.x.ai/v1';
  if (provider === 'deepseek') return 'https://api.deepseek.com/v1';
  if (provider === 'mistral') return 'https://api.mistral.ai/v1';
  if (provider === 'ollama') return 'http://localhost:11434/v1';
  if (provider === 'ollama-cloud') return 'https://ollama.com/v1';
  if (provider === 'lmstudio') return 'http://localhost:1234/v1';
  if (provider === 'openrouter') return 'https://openrouter.ai/api/v1';
  if (provider === 'zai') return 'https://api.z.ai/api/paas/v4';
  if (provider === 'qwen') return 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';
  if (provider === 'moonshot') return 'https://api.moonshot.ai/v1';
  if (provider === 'opencode') return 'https://opencode.ai/zen/v1';
  return '';
}

/**
 * The local, no-key providers (Ollama + LM Studio): they show a "no key needed"
 * note instead of a key field. Mirrors model-factory's isLocalProvider.
 */
export function isLocalNoKey(provider: string | undefined): boolean {
  return provider === 'ollama' || provider === 'lmstudio';
}

/**
 * An example model id per provider, shown as the model field's placeholder.
 */
export function modelPlaceholder(provider: string | undefined): string {
  if (provider === 'openai') return 'gpt-5.1';
  if (provider === 'google') return 'gemini-2.5-pro';
  if (provider === 'xai') return 'grok-4';
  if (provider === 'deepseek') return 'deepseek-chat';
  if (provider === 'mistral') return 'mistral-large-latest';
  if (provider === 'ollama') return 'llama3.1';
  if (provider === 'ollama-cloud') return 'gpt-oss:120b-cloud';
  if (provider === 'lmstudio') return 'qwen2.5-coder';
  if (provider === 'openrouter') return 'openai/gpt-4o-mini';
  if (provider === 'zai') return 'glm-4.6';
  if (provider === 'qwen') return 'qwen-max';
  if (provider === 'moonshot') return 'kimi-latest';
  if (provider === 'opencode') return 'claude-sonnet-4';
  if (provider === 'openai-compatible') return 'model-id';
  return 'claude-opus-5-5';
}

/**
 * An Effort level's name.
 */
export function effortLabel(context: Translate, level: EffortLevel): string {
  if (level === 'low') return context.t('Low', 'Faible');
  if (level === 'medium') return context.t('Medium', 'Moyen');
  if (level === 'high') return context.t('High', 'Élevé');
  if (level === 'xhigh') return context.t('Extra high', 'Très élevé');
  if (level === 'max') return context.t('Max', 'Max');
  return context.t('Ultra', 'Ultra');
}

/**
 * A Claude Code model alias (opus / sonnet / haiku / fable) as the model choice
 * lists it.
 */
export function claudeAliasLabel(context: Translate, alias: string): string {
  if (alias === 'opus') return context.t('Opus - the newest Opus', 'Opus - le plus récent Opus');
  if (alias === 'sonnet')
    return context.t('Sonnet - the newest Sonnet', 'Sonnet - le plus récent Sonnet');
  if (alias === 'haiku')
    return context.t('Haiku - the newest Haiku', 'Haiku - le plus récent Haiku');
  if (alias === 'fable')
    return context.t('Fable - the newest Fable', 'Fable - le plus récent Fable');
  return alias;
}

/**
 * A terminal agent's product name (not translated).
 */
export const agentLabel = (agent: TerminalAgent): string =>
  agent === 'codex' ? 'Codex' : agent === 'grok-build' ? 'Grok Build' : 'Claude Code';
