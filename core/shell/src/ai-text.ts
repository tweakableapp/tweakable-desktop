// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// ai-text.ts - Settings > AI's wording and per-provider facts (pure: the
// panel's Context comes in, so it is unit-tested): provider names, preset
// endpoints, model placeholders, billing and effort labels, the Claude Code
// model aliases' labels, the terminal agents' names (and the French elision
// before them), the Claude Code trial, the Antigravity terminal's macOS
// warning, the agents' download sizes.
//==============================================================================

import type { AiBilling, ProTrialAccess, TerminalAgent } from '../../src/shell-bridge';
import type { Translate } from './context.svelte';
import type { EffortLevel } from './agentModels';
import { VIBE_PIN, vibeDownloadSize as vibeDownloadBytes, vibePlatform } from '../../src/vibe-pin';

/**
 * A billing option's name (the Pro dialog, Settings > AI's locked-choice
 * notice).
 */
export function billingLabel(context: Translate, billing: AiBilling): string {
  if (billing === 'key') return context.t('Your own API key', 'Votre propre clé API');
  const name = agentLabel(billing);
  return context.t(`The ${name} terminal`, `Le terminal ${name}`);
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
 * macOS: what the user is told before using the Antigravity terminal there -
 * on its consent card (TerminalPanel.svelte) and under its choice in Settings
 * > AI. Antigravity only starts when it may listen on the network, and the
 * macOS sandbox cannot keep that to this computer (the core's antigravity.ts
 * ANTIGRAVITY_PLATFORMS). The firewall's "Block all incoming connections" is
 * the one setting that closes the gap: its default settings still let
 * Apple's own programs listen.
 */
export function antigravityMacWarning(context: Translate): string {
  return context.t(
    "On macOS, Antigravity needs a permission the other assistants do not get: programs it runs can accept connections from other devices on your network. A misled assistant could use this to share this app's files, or your Google sign-in for Antigravity, with someone on the same network. Avoid it on networks you do not trust, such as public Wi-Fi, or turn on “Block all incoming connections” in the macOS firewall (System Settings > Network > Firewall > Options).",
    "Sur macOS, Antigravity a besoin d'une permission que les autres assistants n'ont pas : les programmes qu'il lance peuvent accepter des connexions venant d'autres appareils de votre réseau. Un assistant induit en erreur pourrait s'en servir pour partager les fichiers de cette application, ou votre connexion Google pour Antigravity, avec quelqu'un sur le même réseau. Évitez-le sur les réseaux auxquels vous ne faites pas confiance, comme un Wi-Fi public, ou activez « Bloquer toutes les connexions entrantes » dans le coupe-feu de macOS (Réglages Système > Réseau > Coupe-feu > Options).",
  );
}

/**
 * The size of the Antigravity download on its consent card
 * (TerminalPanel.svelte), measured on the pinned builds (the core's
 * antigravity.ts ANTIGRAVITY_PIN; measure again when the pin moves): Windows
 * gets a bare `.exe` with nothing to unpack (x64 268 MiB, arm64 254 MiB);
 * Linux and macOS get a `.tar.gz` (86 - 104 MiB) that unpacks to about
 * 300 MB.
 */
export function antigravityDownloadSize(
  context: Translate,
  platform: string,
  arch: string,
): string {
  if (platform === 'win32') {
    return arch === 'arm64'
      ? context.t('about 250 MB', 'environ 250 Mo')
      : context.t('about 270 MB', 'environ 270 Mo');
  }
  return context.t(
    'about 100 MB, about 300 MB once unpacked',
    'environ 100 Mo, environ 300 Mo une fois décompressé',
  );
}

/**
 * The size of the Mistral Vibe download on its consent card
 * (TerminalPanel.svelte): BOTH of its programs for this machine's build, from
 * the pin's own sizes (the core's vibe-pin.ts VIBE_PIN), to the nearest 10 MB.
 * On Linux also what it takes once unpacked (measured on the pinned builds:
 * about 560 MB on both).
 */
export function vibeDownloadSize(context: Translate, platform: string, arch: string): string {
  const plat = vibePlatform(platform, arch);
  const bytes = plat
    ? vibeDownloadBytes(plat)
    : Math.max(...Object.values(VIBE_PIN).map((d) => d.acp.size + d.appServer.size));
  const mb = Math.round(bytes / 1e7) * 10;
  if (platform === 'linux') {
    return context.t(
      `about ${mb} MB, about 560 MB once unpacked`,
      `environ ${mb} Mo, environ 560 Mo une fois décompressé`,
    );
  }
  return context.t(`about ${mb} MB`, `environ ${mb} Mo`);
}

/**
 * Settings > AI, an agent's version: what its update channel is, before the
 * channel's version (each agent follows its vendor its own way:
 * agent-updates.ts in the core).
 */
export function agentChannelLabel(context: Translate, agent: TerminalAgent): string {
  switch (agent) {
    case 'claude-code':
      return context.t("Anthropic's latest stable:", 'Dernière version stable d’Anthropic :');
    case 'codex':
      return context.t(
        'Newest release out for a week:',
        'Dernière version publiée depuis une semaine :',
      );
    case 'grok-build':
      return context.t(
        "xAI's stable version for a week:",
        'Version stable de xAI depuis une semaine :',
      );
    case 'antigravity':
      return context.t(
        "Google's newest release out for a week:",
        'Dernière version de Google publiée depuis une semaine :',
      );
    case 'vibe':
      return context.t(
        "Mistral's newest release out for a week:",
        'Dernière version de Mistral publiée depuis une semaine :',
      );
  }
}

/**
 * Settings > AI, an agent's version: how Tweakable keeps it up to date.
 */
export function agentUpdatePolicy(context: Translate, agent: TerminalAgent): string {
  switch (agent) {
    case 'claude-code':
      return context.t(
        "Tweakable keeps Claude Code on Anthropic's stable version: about once a day it looks for a newer one, tests it in the sandbox before using it, and switches at the next start.",
        'Tweakable garde Claude Code sur la version stable d’Anthropic : environ une fois par jour, il cherche une version plus récente, la teste dans le bac à sable avant de l’utiliser, et l’adopte au prochain démarrage.',
      );
    case 'codex':
      return context.t(
        "Tweakable keeps Codex on OpenAI's releases once they have been out for a week: about once a day it looks for a newer one, tests it in the sandbox before using it, and switches at the next start.",
        'Tweakable garde Codex sur les versions d’OpenAI publiées depuis au moins une semaine : environ une fois par jour, il cherche une version plus récente, la teste dans le bac à sable avant de l’utiliser, et l’adopte au prochain démarrage.',
      );
    case 'grok-build':
      return context.t(
        "Tweakable keeps Grok Build on xAI's stable version once it has been stable for a week: about once a day it looks for a newer one, tests it in the sandbox before using it, and switches at the next start.",
        'Tweakable garde Grok Build sur la version stable de xAI une fois qu’elle est stable depuis une semaine : environ une fois par jour, il cherche une version plus récente, la teste dans le bac à sable avant de l’utiliser, et l’adopte au prochain démarrage.',
      );
    case 'antigravity':
      return context.t(
        "Tweakable keeps Antigravity on Google's releases once they have been out for a week: about once a day it looks for a newer one, tests it in the sandbox before using it, and switches at the next start.",
        'Tweakable garde Antigravity sur les versions de Google publiées depuis au moins une semaine : environ une fois par jour, il cherche une version plus récente, la teste dans le bac à sable avant de l’utiliser, et l’adopte au prochain démarrage.',
      );
    case 'vibe':
      return context.t(
        "Tweakable keeps Mistral Vibe on Mistral's releases once they have been out for a week: about once a day it looks for a newer one, tests it in the sandbox before using it, and switches at the next start.",
        'Tweakable garde Mistral Vibe sur les versions de Mistral publiées depuis au moins une semaine : environ une fois par jour, il cherche une version plus récente, la teste dans le bac à sable avant de l’utiliser, et l’adopte au prochain démarrage.',
      );
  }
}

/**
 * Settings > AI, a terminal agent chosen where it cannot run (a platform the
 * core does not offer it on).
 */
export function terminalUnavailable(context: Translate, agent: TerminalAgent): string {
  const name = agentLabel(agent);
  return context.t(
    `The ${name} terminal is not available on this system yet. Pick another option above to use the assistant.`,
    `Le terminal ${name} n'est pas encore disponible sur ce système. Choisissez une autre option ci-dessus pour utiliser l'assistant.`,
  );
}

/**
 * How a billing reads inside a sentence ("The assistant now uses ...").
 */
export function billingPhrase(context: Translate, billing: AiBilling): string {
  if (billing === 'key') return context.t('your own API key', 'votre propre clé API');
  const name = agentLabel(billing);
  return context.t(`the ${name} terminal`, `le terminal ${name}`);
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
 * A terminal agent as the panel speaks of it.
 */
export interface TerminalAgentFacts {
  /**
   * Its product name (not translated).
   */
  name: string;
  /**
   * The company it sends to (the screenshot dialog names who receives the
   * picture).
   */
  company: string;
  /**
   * The Settings > AI provider whose terminal billing runs it (its billing
   * is the agent's own id).
   */
  provider: string;
}

/**
 * The terminal agents, one entry each: a new agent cannot be left out
 * anywhere these facts are needed (the type wants every agent).
 */
export const TERMINAL_AGENT_FACTS: Readonly<Record<TerminalAgent, TerminalAgentFacts>> = {
  'claude-code': { name: 'Claude Code', company: 'Anthropic', provider: 'anthropic' },
  codex: { name: 'Codex', company: 'OpenAI', provider: 'openai' },
  'grok-build': { name: 'Grok Build', company: 'xAI', provider: 'xai' },
  antigravity: { name: 'Antigravity', company: 'Google', provider: 'google' },
  vibe: { name: 'Mistral Vibe', company: 'Mistral', provider: 'mistral' },
};

/**
 * Every terminal agent, in the order the panel lists them.
 */
export const TERMINAL_AGENTS = Object.keys(TERMINAL_AGENT_FACTS) as TerminalAgent[];

/**
 * A terminal agent's product name (not translated).
 */
export const agentLabel = (agent: TerminalAgent): string => TERMINAL_AGENT_FACTS[agent].name;

/**
 * The company a terminal agent sends to.
 */
export const agentCompany = (agent: TerminalAgent): string => TERMINAL_AGENT_FACTS[agent].company;

/**
 * The terminal agent an AI choice runs (its billing names the agent, with the
 * agent's own provider), or null: an API key, or a billing left over from
 * another provider.
 */
export function agentOfChoice(
  provider: string | undefined,
  billing: AiBilling | undefined,
): TerminalAgent | null {
  if (!billing || billing === 'key') return null;
  return TERMINAL_AGENT_FACTS[billing].provider === provider ? billing : null;
}

/**
 * French "de" before a product name, elided before a vowel: "de Codex",
 * "d'Antigravity".
 */
export const frOf = (name: string): string =>
  /^[aeiouy]/i.test(name) ? `d'${name}` : `de ${name}`;

/**
 * French "que" before a product name: "que Codex", "qu'Antigravity".
 */
export const frThat = (name: string): string =>
  /^[aeiouy]/i.test(name) ? `qu'${name}` : `que ${name}`;
