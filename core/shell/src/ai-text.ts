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
  if (billing === 'key')
    return context.t(
      'Your own API key',
      'Votre propre clé API',
      'Dein eigener API-Schlüssel',
      'Tu propia clave de API',
      '自分のAPIキー',
    );
  const name = agentLabel(billing);
  return context.t(
    `The ${name} terminal`,
    `Le terminal ${name}`,
    `Das Terminal von ${name}`,
    `La terminal de ${name}`,
    `${name}のターミナル`,
  );
}

/**
 * The Claude Code terminal's free trial in a few words, beside its "Pro" pill
 * (Settings > AI, the "Connect an AI" screen); '' once Pro unlocks it.
 */
export function claudeTrialNote(context: Translate, access: ProTrialAccess): string {
  if (access.state === 'pro') return '';
  if (access.state === 'expired') {
    return access.clockBehind
      ? context.t(
          'Trial on hold: check the date',
          'Essai en pause : vérifiez la date',
          'Testphase pausiert: Prüfe das Datum',
          'Prueba en pausa: comprueba la fecha',
          '試用期間を一時停止中：日付を確認してください',
        )
      : context.t(
          'Trial ended',
          'Essai terminé',
          'Testphase abgelaufen',
          'Prueba terminada',
          '試用期間終了',
        );
  }
  const n = access.daysLeft ?? 0;
  if (!access.started)
    return context.t(
      `Free ${n}-day trial`,
      `Essai gratuit de ${n} jours`,
      `Kostenlose Testphase (${n} Tage)`,
      `Prueba gratuita de ${n} días`,
      `${n}日間の無料試用`,
    );
  return n === 1
    ? context.t(
        'Trial: 1 day left',
        'Essai : 1 jour restant',
        'Testphase: noch 1 Tag',
        'Prueba: queda 1 día',
        '試用期間：残り1日',
      )
    : context.t(
        `Trial: ${n} days left`,
        `Essai : ${n} jours restants`,
        `Testphase: noch ${n} Tage`,
        `Prueba: quedan ${n} días`,
        `試用期間：残り${n}日`,
      );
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
    'Unter macOS braucht Antigravity eine Berechtigung, die die anderen Assistenten nicht erhalten: Programme, die es ausführt, können Verbindungen von anderen Geräten in deinem Netzwerk annehmen. Ein getäuschter Assistent könnte das nutzen, um die Dateien dieser App oder deine Google-Anmeldung für Antigravity mit jemandem im selben Netzwerk zu teilen. Vermeide das in Netzwerken, denen du nicht vertraust, etwa in öffentlichem WLAN, oder aktiviere „Alle eingehenden Verbindungen blockieren“ in der macOS-Firewall (Systemeinstellungen > Netzwerk > Firewall > Optionen).',
    'En macOS, Antigravity necesita un permiso que los demás asistentes no reciben: los programas que ejecuta pueden aceptar conexiones de otros dispositivos de tu red. Un asistente engañado podría usarlo para compartir los archivos de esta app, o tu sesión de Google de Antigravity, con alguien de la misma red. Evítalo en redes que no sean de confianza, como una Wi-Fi pública, o activa “Bloquear todas las conexiones entrantes” en el firewall de macOS (Ajustes del Sistema > Red > Firewall > Opciones).',
    'macOSでは、Antigravityにはほかのアシスタントには与えられない権限が必要です：Antigravityが実行するプログラムが、ネットワーク上のほかのデバイスからの接続を受け付けられるようになります。だまされたアシスタントがこれを使って、このアプリのファイルやAntigravity用のGoogleのサインイン情報を、同じネットワーク上の誰かと共有する可能性があります。公共Wi-Fiなど信頼できないネットワークでは使わないか、macOSのファイアウォールで「外部からの接続をすべてブロック」をオンにしてください（システム設定 > ネットワーク > ファイアウォール > オプション）。',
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
      ? context.t('about 250 MB', 'environ 250 Mo', 'etwa 250 MB', 'unos 250 MB', '約250 MB')
      : context.t('about 270 MB', 'environ 270 Mo', 'etwa 270 MB', 'unos 270 MB', '約270 MB');
  }
  return context.t(
    'about 100 MB, about 300 MB once unpacked',
    'environ 100 Mo, environ 300 Mo une fois décompressé',
    'etwa 100 MB, etwa 300 MB entpackt',
    'unos 100 MB, unos 300 MB una vez descomprimido',
    '約100 MB、展開後は約300 MB',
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
      `etwa ${mb} MB, etwa 560 MB entpackt`,
      `unos ${mb} MB, unos 560 MB una vez descomprimido`,
      `約${mb} MB、展開後は約560 MB`,
    );
  }
  return context.t(
    `about ${mb} MB`,
    `environ ${mb} Mo`,
    `etwa ${mb} MB`,
    `unos ${mb} MB`,
    `約${mb} MB`,
  );
}

/**
 * Settings > AI, an agent's version: what its update channel is, before the
 * channel's version (each agent follows its vendor its own way:
 * agent-updates.ts in the core).
 */
export function agentChannelLabel(context: Translate, agent: TerminalAgent): string {
  switch (agent) {
    case 'claude-code':
      return context.t(
        "Anthropic's latest stable:",
        'Dernière version stable d’Anthropic :',
        'Neueste stabile Version von Anthropic:',
        'Última versión estable de Anthropic:',
        'Anthropicの最新安定版：',
      );
    case 'codex':
      return context.t(
        'Newest release out for a week:',
        'Dernière version publiée depuis une semaine :',
        'Neueste Version, die mindestens eine Woche verfügbar ist:',
        'Versión más reciente publicada hace al menos una semana:',
        '公開から1週間経った最新リリース：',
      );
    case 'grok-build':
      return context.t(
        "xAI's stable version for a week:",
        'Version stable de xAI depuis une semaine :',
        'Seit einer Woche stabile Version von xAI:',
        'Versión estable de xAI desde hace una semana:',
        '安定版になって1週間経ったxAIのバージョン：',
      );
    case 'antigravity':
      return context.t(
        "Google's newest release out for a week:",
        'Dernière version de Google publiée depuis une semaine :',
        'Googles neueste Version, die mindestens eine Woche verfügbar ist:',
        'Versión más reciente de Google publicada hace al menos una semana:',
        '公開から1週間経ったGoogleの最新リリース：',
      );
    case 'vibe':
      return context.t(
        "Mistral's newest release out for a week:",
        'Dernière version de Mistral publiée depuis une semaine :',
        'Neueste Version von Mistral, die mindestens eine Woche verfügbar ist:',
        'Versión más reciente de Mistral publicada hace al menos una semana:',
        '公開から1週間経ったMistralの最新リリース：',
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
        'Tweakable hält Claude Code auf der stabilen Version von Anthropic: etwa einmal am Tag sucht es nach einer neueren, testet sie vor der Verwendung in der Sandbox und wechselt beim nächsten Start.',
        'Tweakable mantiene Claude Code en la versión estable de Anthropic: aproximadamente una vez al día busca una más reciente, la prueba en el sandbox antes de usarla y cambia a ella en el siguiente inicio.',
        'TweakableはClaude CodeをAnthropicの安定版に保ちます：1日に1回ほど新しいバージョンを探し、使用前にサンドボックスでテストして、次回の起動時に切り替えます。',
      );
    case 'codex':
      return context.t(
        "Tweakable keeps Codex on OpenAI's releases once they have been out for a week: about once a day it looks for a newer one, tests it in the sandbox before using it, and switches at the next start.",
        'Tweakable garde Codex sur les versions d’OpenAI publiées depuis au moins une semaine : environ une fois par jour, il cherche une version plus récente, la teste dans le bac à sable avant de l’utiliser, et l’adopte au prochain démarrage.',
        'Tweakable hält Codex auf den Versionen von OpenAI, sobald sie eine Woche alt sind: etwa einmal am Tag sucht es nach einer neueren, testet sie vor der Verwendung in der Sandbox und wechselt beim nächsten Start.',
        'Tweakable mantiene Codex en las versiones de OpenAI que llevan una semana publicadas: aproximadamente una vez al día busca una más reciente, la prueba en el sandbox antes de usarla y cambia a ella en el siguiente inicio.',
        'TweakableはCodexを、公開から1週間経ったOpenAIのリリースに保ちます：1日に1回ほど新しいバージョンを探し、使用前にサンドボックスでテストして、次回の起動時に切り替えます。',
      );
    case 'grok-build':
      return context.t(
        "Tweakable keeps Grok Build on xAI's stable version once it has been stable for a week: about once a day it looks for a newer one, tests it in the sandbox before using it, and switches at the next start.",
        'Tweakable garde Grok Build sur la version stable de xAI une fois qu’elle est stable depuis une semaine : environ une fois par jour, il cherche une version plus récente, la teste dans le bac à sable avant de l’utiliser, et l’adopte au prochain démarrage.',
        'Tweakable hält Grok Build auf der stabilen Version von xAI, sobald sie eine Woche lang stabil ist: etwa einmal am Tag sucht es nach einer neueren, testet sie vor der Verwendung in der Sandbox und wechselt beim nächsten Start.',
        'Tweakable mantiene Grok Build en la versión estable de xAI cuando lleva una semana como estable: aproximadamente una vez al día busca una más reciente, la prueba en el sandbox antes de usarla y cambia a ella en el siguiente inicio.',
        'TweakableはGrok Buildを、安定版になって1週間経ったxAIのバージョンに保ちます：1日に1回ほど新しいバージョンを探し、使用前にサンドボックスでテストして、次回の起動時に切り替えます。',
      );
    case 'antigravity':
      return context.t(
        "Tweakable keeps Antigravity on Google's releases once they have been out for a week: about once a day it looks for a newer one, tests it in the sandbox before using it, and switches at the next start.",
        'Tweakable garde Antigravity sur les versions de Google publiées depuis au moins une semaine : environ une fois par jour, il cherche une version plus récente, la teste dans le bac à sable avant de l’utiliser, et l’adopte au prochain démarrage.',
        'Tweakable hält Antigravity auf den Versionen von Google, sobald sie eine Woche alt sind: etwa einmal am Tag sucht es nach einer neueren, testet sie vor der Verwendung in der Sandbox und wechselt beim nächsten Start.',
        'Tweakable mantiene Antigravity en las versiones de Google que llevan una semana publicadas: aproximadamente una vez al día busca una más reciente, la prueba en el sandbox antes de usarla y cambia a ella en el siguiente inicio.',
        'TweakableはAntigravityを、公開から1週間経ったGoogleのリリースに保ちます：1日に1回ほど新しいバージョンを探し、使用前にサンドボックスでテストして、次回の起動時に切り替えます。',
      );
    case 'vibe':
      return context.t(
        "Tweakable keeps Mistral Vibe on Mistral's releases once they have been out for a week: about once a day it looks for a newer one, tests it in the sandbox before using it, and switches at the next start.",
        'Tweakable garde Mistral Vibe sur les versions de Mistral publiées depuis au moins une semaine : environ une fois par jour, il cherche une version plus récente, la teste dans le bac à sable avant de l’utiliser, et l’adopte au prochain démarrage.',
        'Tweakable hält Mistral Vibe auf den Versionen von Mistral, sobald sie eine Woche alt sind: etwa einmal am Tag sucht es nach einer neueren, testet sie vor der Verwendung in der Sandbox und wechselt beim nächsten Start.',
        'Tweakable mantiene Mistral Vibe en las versiones de Mistral que llevan una semana publicadas: aproximadamente una vez al día busca una más reciente, la prueba en el sandbox antes de usarla y cambia a ella en el siguiente inicio.',
        'TweakableはMistral Vibeを、公開から1週間経ったMistralのリリースに保ちます：1日に1回ほど新しいバージョンを探し、使用前にサンドボックスでテストして、次回の起動時に切り替えます。',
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
    `Das Terminal von ${name} ist auf diesem System noch nicht verfügbar. Wähle oben eine andere Option, um den Assistenten zu nutzen.`,
    `La terminal de ${name} aún no está disponible en este sistema. Elige otra opción de arriba para usar el asistente.`,
    `${name}のターミナルはこのシステムではまだ利用できません。アシスタントを使うには、上で別のオプションを選んでください。`,
  );
}

/**
 * How a billing reads inside a sentence ("The assistant now uses ...").
 */
export function billingPhrase(context: Translate, billing: AiBilling): string {
  if (billing === 'key')
    return context.t(
      'your own API key',
      'votre propre clé API',
      'deinen eigenen API-Schlüssel',
      'tu propia clave de API',
      '自分のAPIキー',
    );
  const name = agentLabel(billing);
  return context.t(
    `the ${name} terminal`,
    `le terminal ${name}`,
    `das Terminal von ${name}`,
    `la terminal de ${name}`,
    `${name}のターミナル`,
  );
}

/**
 * The friendly, human-readable provider name (the Provider dropdown's option
 * labels), used for the "current model" line under the AI title. A brand name
 * is the same in every language; only an added word or the parentheses (full
 * width in Japanese) are translated.
 */
export function providerLabel(context: Translate, provider: string | undefined): string {
  switch (provider) {
    case 'anthropic':
      return context.t(
        'Claude (Anthropic)',
        'Claude (Anthropic)',
        'Claude (Anthropic)',
        'Claude (Anthropic)',
        'Claude（Anthropic）',
      );
    case 'openai':
      return 'OpenAI';
    case 'google':
      return 'Google Gemini';
    case 'xai':
      return 'xAI Grok';
    case 'mistral':
      return 'Mistral';
    case 'deepseek':
      return 'DeepSeek';
    case 'ollama':
      return context.t(
        'Ollama (local)',
        'Ollama (local)',
        'Ollama (lokal)',
        'Ollama (local)',
        'Ollama（ローカル）',
      );
    case 'ollama-cloud':
      return 'Ollama Cloud';
    case 'lmstudio':
      return context.t(
        'LM Studio (local)',
        'LM Studio (local)',
        'LM Studio (lokal)',
        'LM Studio (local)',
        'LM Studio（ローカル）',
      );
    case 'openrouter':
      return 'OpenRouter';
    case 'zai':
      return context.t('z.ai (GLM)', 'z.ai (GLM)', 'z.ai (GLM)', 'z.ai (GLM)', 'z.ai（GLM）');
    case 'qwen':
      return context.t(
        'Qwen (Alibaba)',
        'Qwen (Alibaba)',
        'Qwen (Alibaba)',
        'Qwen (Alibaba)',
        'Qwen（Alibaba）',
      );
    case 'moonshot':
      return context.t(
        'Moonshot (Kimi)',
        'Moonshot (Kimi)',
        'Moonshot (Kimi)',
        'Moonshot (Kimi)',
        'Moonshot（Kimi）',
      );
    case 'opencode':
      return 'OpenCode Zen';
    case 'openai-compatible':
      return context.t(
        'Custom endpoint (OpenAI-compatible)',
        'Point de terminaison personnalisé (compatible OpenAI)',
        'Eigener Endpunkt (OpenAI-kompatibel)',
        'Endpoint personalizado (compatible con OpenAI)',
        'カスタムエンドポイント（OpenAI互換）',
      );
    default:
      return provider ?? '';
  }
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
  return 'claude-opus-5-6';
}

/**
 * An Effort level's name.
 */
export function effortLabel(context: Translate, level: EffortLevel): string {
  if (level === 'low') return context.t('Low', 'Faible', 'Niedrig', 'Bajo', '低');
  if (level === 'medium') return context.t('Medium', 'Moyen', 'Mittel', 'Medio', '中');
  if (level === 'high') return context.t('High', 'Élevé', 'Hoch', 'Alto', '高');
  if (level === 'xhigh')
    return context.t('Extra high', 'Très élevé', 'Sehr hoch', 'Muy alto', '超高');
  if (level === 'max') return context.t('Max', 'Max', 'Max', 'Máximo', '最大');
  return context.t('Ultra', 'Ultra', 'Ultra', 'Ultra', 'ウルトラ');
}

/**
 * A Claude Code model alias (opus / sonnet / haiku / fable) as the model choice
 * lists it.
 */
export function claudeAliasLabel(context: Translate, alias: string): string {
  if (alias === 'opus')
    return context.t(
      'Opus - the newest Opus',
      'Opus - le plus récent Opus',
      'Opus - das neueste Opus',
      'Opus - el Opus más reciente',
      'Opus：最新のOpus',
    );
  if (alias === 'sonnet')
    return context.t(
      'Sonnet - the newest Sonnet',
      'Sonnet - le plus récent Sonnet',
      'Sonnet - das neueste Sonnet',
      'Sonnet - el Sonnet más reciente',
      'Sonnet：最新のSonnet',
    );
  if (alias === 'haiku')
    return context.t(
      'Haiku - the newest Haiku',
      'Haiku - le plus récent Haiku',
      'Haiku - das neueste Haiku',
      'Haiku - el Haiku más reciente',
      'Haiku：最新のHaiku',
    );
  if (alias === 'fable')
    return context.t(
      'Fable - the newest Fable',
      'Fable - le plus récent Fable',
      'Fable - das neueste Fable',
      'Fable - el Fable más reciente',
      'Fable：最新のFable',
    );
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
