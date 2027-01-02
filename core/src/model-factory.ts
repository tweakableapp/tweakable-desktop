// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// model-factory.ts - the ONE place that turns the assistant's provider + model
// settings into a concrete Vercel AI SDK `LanguageModel`. Every call site in
// assistant.ts (the chat `streamText`, the change title and the review summary)
// goes through `createModel`, so adding a provider is a new `case` here, not a
// change spread across the module.
//
// The Anthropic case uses @ai-sdk/anthropic; the OpenAI-compatible cases -
// Ollama local + Ollama Cloud, OpenRouter, and any custom BYO endpoint - all
// share ONE @ai-sdk/openai-compatible path, differing only in base URL +
// whether a key is required. A provider createModel does not build throws
// ProviderNotAvailableError, which the callers surface to the user as "not
// available yet".
//
// Kept free of electron / node built-ins so the pure parsing + preset logic
// unit-tests without a running shell (test/model-factory.test.ts). The AI SDK
// provider packages are ESM-only and pulled in with dynamic import() inside
// each case, matching assistant.ts's pattern (esbuild bundle:false preserves
// the real import()).
//==============================================================================

import type { LanguageModel } from 'ai';
// The exact shape streamText/generateText accept for providerOptions (a
// per-provider options bag).
// Type-only import (erased at build) from the AI SDK's shared utils, so no
// runtime dependency added.
import type { ProviderOptions } from '@ai-sdk/provider-utils';
import { errorText } from './error-text';
import { quotedName, type Translate } from './i18n';

/**
 * Reasoning effort passed to the model. Anthropic expresses it as
 * output_config.effort (the AI SDK surfaces it as
 * providerOptions.anthropic.effort); other providers map it differently (e.g.
 * OpenAI reasoningEffort), which is why the mapping belongs here rather than at
 * the call site. 'ultra' is Codex's level above max (offered in Settings > AI
 * only for a Codex model whose catalog lists it - codex.ts parseCodexModels);
 * every other consumer takes it as 'max' (effortUpToMax).
 */
export type AiEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export const EFFORTS: readonly AiEffort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export function isEffort(v: unknown): v is AiEffort {
  return typeof v === 'string' && (EFFORTS as readonly string[]).includes(v);
}
/**
 * The effort for a consumer whose scale stops at 'max' (Anthropic, Claude
 * Code): 'ultra' -> 'max'.
 */
export type MaxEffort = Exclude<AiEffort, 'ultra'>;

export function effortUpToMax(effort: AiEffort): MaxEffort {
  return effort === 'ultra' ? 'max' : effort;
}

/**
 * Map our 5-step effort scale onto OpenAI's reasoningEffort. OpenAI's reasoning
 * models accept 'low' | 'medium' | 'high' ('high' is the universally-supported
 * top tier), so the two extra-high tiers collapse onto 'high' rather than risk
 * a 400 on a model that lacks a finer level. The value only takes effect on
 * OpenAI REASONING models (o-series, GPT-5): @ai-sdk/openai's Responses path
 * drops it (with a warning) for non-reasoning models, so it never breaks a
 * plain gpt-4o call.
 */
export type OpenAIReasoningEffort = 'low' | 'medium' | 'high';

export function mapEffortToOpenAI(effort: AiEffort | undefined): OpenAIReasoningEffort {
  if (effort === 'low') return 'low';
  if (effort === 'medium') return 'medium';
  // high / xhigh / max / ultra / undefined -> the top tier every OpenAI
  // reasoning model supports.
  return 'high';
}

/**
 * Map our effort scale onto Gemini's thinkingLevel
 * (`thinkingConfig.thinkingLevel`). Gemini 3 accepts 'minimal' | 'low' |
 * 'medium' | 'high'; we never emit 'minimal', and the two extra-high tiers
 * collapse onto 'high'. Only meaningful for models that support thinkingLevel
 * (see geminiSupportsThinkingLevel).
 */
export type GeminiThinkingLevel = 'low' | 'medium' | 'high';

export function mapEffortToGeminiThinkingLevel(effort: AiEffort | undefined): GeminiThinkingLevel {
  if (effort === 'low') return 'low';
  if (effort === 'medium') return 'medium';
  // high / xhigh / max / ultra / undefined -> Gemini's top thinking level.
  return 'high';
}

/**
 * Whether a Gemini model accepts the `thinkingLevel` knob.
 * UNLIKE @ai-sdk/openai (which gates reasoning options on the model
 * internally), @ai-sdk/google forwards `thinkingConfig` RAW to the API, so
 * sending thinkingLevel to a model that lacks it (Gemini 2.5 uses a numeric
 * thinkingBudget; 2.0/1.5 don't think) risks a 400. So we gate it OURSELVES,
 * conservatively: only the Gemini 3.x line takes thinkingLevel.
 * A false negative just means effort is not applied (the model still runs at
 * its default thinking); a false positive would be a hard error, so we stay
 * strict (`gemini-3...` only). Free-text is the override.
 */
export function geminiSupportsThinkingLevel(modelId: string): boolean {
  // Matches a bare "gemini-3..." id or a "models/gemini-3..." full name
  // (@ai-sdk/google takes the bare form, but a user might paste the full name).
  // Excludes gemini-2.5 / 2.0 / 1.5 and gemma.
  return /(^|\/)gemini-3/i.test(String(modelId || '').trim());
}

/**
 * Map our effort scale onto xAI's reasoningEffort. Only grok-3-mini accepts the
 * knob, and only the two values 'low' | 'high' (the SDK enum is wider, but
 * grok-3-mini's API is not), so we collapse to those: low/medium -> 'low',
 * high/xhigh/max/ultra -> 'high' (our default effort is 'high').
 */
export type XaiReasoningEffort = 'low' | 'high';

export function mapEffortToXaiReasoningEffort(effort: AiEffort | undefined): XaiReasoningEffort {
  return effort === 'low' || effort === 'medium' ? 'low' : 'high';
}

/**
 * Whether a Grok model accepts the `reasoningEffort` knob. Like @ai-sdk/google
 * (and UNLIKE @ai-sdk/openai), @ai-sdk/xai forwards `reasoning_effort` RAW, and
 * only grok-3-mini(-fast) accepts it - grok-4 reasons always-on and REJECTS the
 * param, the grok-2 / grok-3 (non-mini) / grok-code lines don't reason. So we
 * gate it OURSELVES, conservatively, to the grok-3-mini line; every other Grok
 * runs at its default. A false negative just drops the effort; a false positive
 * would 400, so we stay strict. Free-text overrides.
 */
export function xaiSupportsReasoningEffort(modelId: string): boolean {
  return /grok-3-mini/i.test(String(modelId || '').trim());
}

/**
 * The providers createModel knows (or will know) how to build. Kept as a wide
 * `string` at the call boundary (the setting is free-text-derived), narrowed
 * here.
 */
export type ProviderId =
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'xai'
  | 'deepseek'
  | 'mistral'
  | 'openai-compatible'
  | 'ollama'
  | 'ollama-cloud'
  | 'lmstudio'
  | 'openrouter'
  | 'zai'
  | 'qwen'
  | 'moonshot'
  | 'opencode';

/**
 * The providers createModel actually builds - the list that validates the
 * stored setting so the UI can never select a dead provider. Native 'openai',
 * 'google', and 'xai' (the first-class @ai-sdk/openai, @ai-sdk/google,
 * and @ai-sdk/xai packages) sit alongside the openai-compatible family; each
 * adds its own proper effort mapping (OpenAI -> reasoningEffort, Gemini ->
 * thinkingLevel, Grok -> reasoningEffort on grok-3-mini; see their cases
 * below). 'deepseek' and 'mistral' are ALSO native
 * (@ai-sdk/deepseek, @ai-sdk/mistral) - their added value over a custom
 * endpoint is correct reasoning-stream parsing (DeepSeek R1's
 * reasoning_content) and each provider's own request quirks; neither exposes a
 * cross-provider effort knob, so they build with empty providerOptions. These
 * providers also work through the generic custom endpoint - the native entries
 * add the SDK-level handling. 'zai' (z.ai's GLM models), 'qwen' (Alibaba's
 * DashScope), and 'moonshot' (Kimi) have no first-party @ai-sdk package and are
 * OpenAI-compatible, so they are PRESETS on the shared openai-compatible path
 * (like openrouter), not native branches. 'opencode' (OpenCode Zen, a curated
 * multi-model coding gateway) is the same kind of preset - OpenAI-compatible at
 * opencode.ai/zen/v1 with live /models discovery.
 */
export const BUILDABLE_PROVIDERS = [
  'anthropic',
  'openai',
  'google',
  'xai',
  'deepseek',
  'mistral',
  'ollama',
  'ollama-cloud',
  'lmstudio',
  'openrouter',
  'zai',
  'qwen',
  'moonshot',
  'opencode',
  'openai-compatible',
] as const;
export type BuildableProvider = (typeof BUILDABLE_PROVIDERS)[number];

export function isProviderId(v: unknown): v is BuildableProvider {
  return typeof v === 'string' && (BUILDABLE_PROVIDERS as readonly string[]).includes(v);
}

/**
 * The subset served over the shared @ai-sdk/openai-compatible path (the
 * openai-compatible family; the native openai/google/xai and Anthropic have
 * their own branches). z.ai's GLM API is OpenAI-compatible, so it rides this
 * path too - just a preset base URL + key, no native package.
 */
const OPENAI_COMPATIBLE = new Set<string>([
  'ollama',
  'ollama-cloud',
  'lmstudio',
  'openrouter',
  'zai',
  'qwen',
  'moonshot',
  'opencode',
  'openai-compatible',
]);

/**
 * Whether a provider runs locally (loopback) - used only to phrase the UI (no
 * key, offline). Both Ollama (local) and LM Studio serve an OpenAI-compatible
 * API on localhost with no auth.
 */
export function isLocalProvider(provider: string): boolean {
  return provider === 'ollama' || provider === 'lmstudio';
}

/**
 * Default endpoint + key policy for the non-Anthropic providers. `baseURL` is
 * the default the Settings UI offers; `keyRequired` says whether an API key
 * must be supplied. Every entry EXCEPT `openai`, `google`, `xai`, `deepseek`,
 * and `mistral` rides the ONE `createOpenAICompatible({ baseURL, apiKey })`
 * path and the same live `/v1/models` discovery; the native providers reuse
 * only the endpoint + key ROUTING here (createModel builds them with their
 * own @ai-sdk package). They differ only in these two fields:
 *   - `openai`       = the OpenAI API (a key; native, effort ->
 *                    reasoningEffort)
 *   - `google`       = the Gemini API (a key; native, effort -> thinkingLevel
 *                    on Gemini 3 models)
 *   - `xai`          = the xAI Grok API (a key; native, effort ->
 *                    reasoningEffort on grok-3-mini)
 *   - `deepseek`     = the DeepSeek API (a key; native @ai-sdk/deepseek, no
 *                    effort knob - R1 reasons always-on; native adds correct
 *                    reasoning_content stream parsing)
 *   - `mistral`      = the Mistral API (a key; native @ai-sdk/mistral, no
 *                    effort knob)
 *   - `ollama`       = the local daemon (offline, no key)
 *   - `ollama-cloud` = Ollama's hosted models (an API key, larger/agent-capable
 *     models, no local GPU)
 *   - `lmstudio`     = LM Studio's local server (offline, no key)
 *   - `openrouter`   = the aggregator (one key -> hundreds of models across
 *                    providers)
 *   - `zai`          = z.ai's GLM models (a key; OpenAI-compatible at api.z.ai,
 *                    chat path is `/chat/completions` appended directly - no
 *                    `/v1` segment)
 *   - `qwen`         = Alibaba's Qwen via DashScope's OpenAI-compatible mode (a
 *                    key; international endpoint - China users can enter the
 *                    `dashscope.aliyuncs.com` base via custom)
 *   - `moonshot`     = Moonshot AI's Kimi models (a key; OpenAI-compatible at
 *                    api.moonshot.ai)
 *   - `opencode`     = OpenCode Zen, a curated multi-model coding gateway (a
 *                    key; OpenAI-compatible at opencode.ai/zen/v1, chat via
 *                    /chat/completions + live /models discovery). Zen also
 *                    exposes Anthropic /messages + OpenAI /responses shapes for
 *                    some families, but the /chat/completions family rides this
 *                    shared path like the other presets.
 */
export interface ProviderPreset {
  id: ProviderId;
  baseURL: string;
  keyRequired: boolean;
}
export const PROVIDER_PRESETS: Record<
  | 'openai'
  | 'google'
  | 'xai'
  | 'deepseek'
  | 'mistral'
  | 'ollama'
  | 'ollama-cloud'
  | 'lmstudio'
  | 'openrouter'
  | 'zai'
  | 'qwen'
  | 'moonshot'
  | 'opencode',
  ProviderPreset
> = {
  openai: { id: 'openai', baseURL: 'https://api.openai.com/v1', keyRequired: true },
  google: {
    id: 'google',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    keyRequired: true,
  },
  xai: { id: 'xai', baseURL: 'https://api.x.ai/v1', keyRequired: true },
  deepseek: { id: 'deepseek', baseURL: 'https://api.deepseek.com/v1', keyRequired: true },
  mistral: { id: 'mistral', baseURL: 'https://api.mistral.ai/v1', keyRequired: true },
  ollama: { id: 'ollama', baseURL: 'http://localhost:11434/v1', keyRequired: false },
  'ollama-cloud': { id: 'ollama-cloud', baseURL: 'https://ollama.com/v1', keyRequired: true },
  lmstudio: { id: 'lmstudio', baseURL: 'http://localhost:1234/v1', keyRequired: false },
  openrouter: { id: 'openrouter', baseURL: 'https://openrouter.ai/api/v1', keyRequired: true },
  /**
   * z.ai's general OpenAI-compatible endpoint (global). Coding-Plan users have
   * a different base (`.../api/coding/paas/v4`) - they can enter it via the
   * custom-endpoint option.
   */
  zai: { id: 'zai', baseURL: 'https://api.z.ai/api/paas/v4', keyRequired: true },
  /**
   * Alibaba's DashScope OpenAI-compatible mode, international endpoint
   * (Singapore). Mainland-China users can enter
   * `https://dashscope.aliyuncs.com/compatible-mode/v1` via the custom option.
   */
  qwen: {
    id: 'qwen',
    baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    keyRequired: true,
  },
  moonshot: { id: 'moonshot', baseURL: 'https://api.moonshot.ai/v1', keyRequired: true },
  /**
   * OpenCode Zen: a curated gateway of coding models. OpenAI-compatible - chat
   * at `{baseURL}/chat/completions`, live discovery at `{baseURL}/models` - so
   * it rides the shared path.
   */
  opencode: { id: 'opencode', baseURL: 'https://opencode.ai/zen/v1', keyRequired: true },
};

/**
 * Normalize a free-text Anthropic model id: strip the harness variant tag
 * ("[1m]"), lowercase (ids are lowercase), and map empty / bare
 * "claude"/"anthropic" to the default model. Anthropic ids are lowercased (so
 * switching models needs no code change); other providers' ids are
 * case-sensitive and handled separately in resolveProviderModel.
 */
export function anthropicModelId(sel: string | undefined): string {
  const lower = String(sel || '')
    .trim()
    .toLowerCase()
    .replace(/\s*\[[^\]]*\]\s*$/, '')
    .trim();
  if (lower === '' || lower === 'claude' || lower === 'anthropic') return 'claude-opus-5-6';
  return lower;
}

/**
 * Claude Code's model FAMILY aliases ("opus", "sonnet", "haiku", "fable" -
 * shell agentModels.ts CLAUDE_CODE_MODEL_ALIASES), each meaning Anthropic's
 * newest model of that family. Claude Code and our own assistant share the one
 * Anthropic model setting, so a user who picked "opus" for Claude Code and then
 * switches to their own API key still has "opus" saved - which the API refuses
 * ("model: opus"). Our assistant resolves such an alias to a real id
 * (assistant.ts resolveModelCall): the newest id of the family in Anthropic's
 * live list (discoverAnthropicModels, newest first), else
 * CLAUDE_FAMILY_FALLBACK.
 */
const CLAUDE_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'] as const;
/**
 * The newest model of each family when the live list cannot be read (offline, a
 * refused key - the chat then shows the API's own error). Pinned ids: move them
 * when Anthropic ships a newer one.
 */
export const CLAUDE_FAMILY_FALLBACK: Readonly<Record<string, string>> = {
  opus: 'claude-opus-5-6',
  sonnet: 'claude-sonnet-5-6',
  haiku: 'claude-haiku-5-5',
  fable: 'claude-fable-5-2',
};

/**
 * The family a model setting names when it is one of Claude Code's aliases
 * (after anthropicModelId's normalizing), else null - a real model id is used
 * as it is.
 */
export function claudeFamilyAlias(model: string): string | null {
  const m = model.trim().toLowerCase();
  return (CLAUDE_FAMILIES as readonly string[]).includes(m) ? m : null;
}

/**
 * The newest model of `family` in Anthropic's list (newest first, as
 * discoverAnthropicModels returns it): the first `claude-<family>-...` id. Null
 * when the list has none.
 */
export function newestClaudeOfFamily(family: string, ids: readonly string[]): string | null {
  const prefix = `claude-${family}-`;
  return ids.find((id) => id.toLowerCase().startsWith(prefix)) ?? null;
}

/**
 * Strip the harness variant tag from a non-Anthropic model id, preserving its
 * case (OpenRouter / Ollama ids like "anthropic/claude-3.5-sonnet" or
 * "llama3.1:8b" are case- and slash-sensitive).
 */
function normalizeModelId(sel: string | undefined): string {
  return String(sel || '')
    .trim()
    .replace(/\s*\[[^\]]*\]\s*$/, '')
    .trim();
}

/**
 * A read-only view of the AI config fields the resolution needs (kept minimal
 * so this module stays decoupled from the full ShellConfig).
 */
export interface AiConfigView {
  aiProvider?: string;
  /**
   * the Anthropic model id
   */
  aiModel?: string;
  /**
   * per-provider model ids (the non-Anthropic providers)
   */
  aiModels?: Record<string, string>;
  /**
   * the stored billing (effectiveBilling reads it): decides whether an empty
   * Google model means the Gemini API's default
   */
  aiBilling?: unknown;
}

/**
 * The provider + model to run: the provider setting (Anthropic when never
 * chosen) and the model from that provider's own slot (per provider, so
 * switching is instant and non-destructive). An empty Google model is the
 * Gemini API's default with an API key only: for the Antigravity terminal it
 * stays empty (= Antigravity's own default; a Gemini API model name there is
 * one Antigravity does not know).
 */
export function resolveProviderModel(cfg: AiConfigView): { provider: string; model: string } {
  const explicit = String(cfg.aiProvider || '')
    .trim()
    .toLowerCase();
  if (!explicit || explicit === 'anthropic')
    return { provider: 'anthropic', model: anthropicModelId(cfg.aiModel) };
  const model = normalizeModelId(cfg.aiModels?.[explicit]);
  if (
    explicit === 'google' &&
    model === '' &&
    effectiveBilling(cfg.aiBilling, 'google') !== 'antigravity'
  ) {
    return { provider: 'google', model: GEMINI_DEFAULT_MODEL };
  }
  return { provider: explicit, model };
}

/**
 * Google Gemini's model when the user has picked none with an API key (the
 * "Connect an AI" screen's free path, or Settings > AI with an empty model):
 * the FREE tier's fast Flash-Lite. Measured on a free key, the newer full
 * Flash models answered a one-word request in 23 s to 3 min, Flash-Lite in
 * seconds, and it made a small change well. A pinned model id: move it when
 * Google retires it.
 */
export const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash-lite';

/**
 * The effective endpoint for one of the openai-compatible providers: the preset
 * base URL for the hosted/local presets, or the user's OWN base URL for the
 * generic 'openai-compatible' (custom) option. Returns null for a provider with
 * no usable endpoint (custom with no URL set yet, or a provider that is not
 * openai-compatible), so the caller can report "set a base URL" / "not
 * available" instead of building a broken model.
 */
export function resolveEndpoint(
  provider: string,
  customBaseURL?: string,
): { baseURL: string; keyRequired: boolean } | null {
  const preset = (PROVIDER_PRESETS as Record<string, ProviderPreset | undefined>)[provider];
  if (preset) return { baseURL: preset.baseURL, keyRequired: preset.keyRequired };
  if (provider === 'openai-compatible') {
    const b = String(customBaseURL || '').trim();
    return b ? { baseURL: b, keyRequired: false } : null;
  }
  return null;
}

/**
 * Whether the assistant has everything it needs to actually run a chat, and if
 * not, why. `reason` is a short plain-language (Markdown) message written for
 * the CHAT context (it points at "Settings > AI", which is where the user is
 * NOT when they hit it mid-chat); `code` is a location-neutral machine tag so a
 * caller ALREADY inside Settings > AI (Test connection) can phrase it for that
 * page instead (readinessSettingsMessage). `ready:false` also drives the
 * "configure the AI first" banner. 'agent-cli' = the user chose to run a
 * vendor's coding-agent CLI in the assistant's terminal instead (Claude Code,
 * Codex): the built-in assistant is off on purpose, so it makes no model calls
 * of its own (the chat, the review summary, change titles) - nothing to set up.
 */
export type AiReadinessCode =
  'ok' | 'no-key' | 'no-model' | 'no-url' | 'provider-unavailable' | 'agent-cli' | 'pro-required';
export interface AiReadiness {
  ready: boolean;
  /**
   * '' when ready
   */
  reason: string;
  code: AiReadinessCode;
}

/**
 * How the Anthropic provider is used: our assistant with the user's API key
 * ('key'), or 'claude-code' = Anthropic's own Claude Code in the assistant's
 * terminal (it signs in by itself, e.g. with a Claude subscription; our
 * assistant is off). With the OpenAI provider: the user's API key, or 'codex' =
 * OpenAI's own Codex CLI in the terminal the same way; with the xAI provider:
 * the key, or 'grok-build' = xAI's own Grok Build CLI; with the Google
 * provider: the Gemini API key, or 'antigravity' = Google's own Antigravity
 * CLI; with the Mistral provider: the key, or 'vibe' = Mistral's own Vibe CLI.
 * One setting; each value means something only with its provider
 * (effectiveBilling).
 */
export type AiBilling = 'key' | 'claude-code' | 'codex' | 'grok-build' | 'antigravity' | 'vibe';

/**
 * The billings that run a terminal agent instead of the built-in assistant
 * (Settings > AI): the provider each belongs to, and the agent's name. One
 * entry per agent - the type wants them all.
 */
export const AGENT_CLI_BILLINGS: Readonly<
  Record<Exclude<AiBilling, 'key'>, { provider: string; name: string }>
> = {
  'claude-code': { provider: 'anthropic', name: 'Claude Code' },
  codex: { provider: 'openai', name: 'Codex' },
  'grok-build': { provider: 'xai', name: 'Grok Build' },
  antigravity: { provider: 'google', name: 'Antigravity' },
  vibe: { provider: 'mistral', name: 'Mistral Vibe' },
};

export function isAiBilling(v: unknown): v is AiBilling {
  return v === 'key' || (typeof v === 'string' && Object.hasOwn(AGENT_CLI_BILLINGS, v));
}

/**
 * The billing actually in force: the stored value, 'key' when unset or unknown.
 * A terminal billing belongs to its agent's provider (AGENT_CLI_BILLINGS):
 * with any other `provider` it reads as 'key'.
 */
export function effectiveBilling(stored: unknown, provider: string): AiBilling {
  const billing: AiBilling = isAiBilling(stored) ? stored : 'key';
  if (billing !== 'key' && AGENT_CLI_BILLINGS[billing].provider !== provider) return 'key';
  return billing;
}

/**
 * Has the user ever chosen an AI? No provider, model or billing ever stored,
 * and no Anthropic key (a key alone, with no provider stored, still counts as a
 * choice) = a fresh install: the panel then shows its "Connect an AI" screen
 * (shell ConnectAi.svelte) instead of a bare "configure the AI" banner. The
 * core makes no silent choice of its own: the user picks, guided.
 */
export function aiChoiceMade(
  cfg: { aiProvider?: string; aiModel?: string; aiBilling?: unknown },
  facts: { hasAnthropicSetup: boolean },
): boolean {
  const stored = (v: unknown) => typeof v === 'string' && v.trim() !== '';
  return (
    stored(cfg.aiProvider) ||
    stored(cfg.aiModel) ||
    stored(cfg.aiBilling) ||
    facts.hasAnthropicSetup
  );
}

/**
 * Decide readiness from the resolved provider config + auth facts. PURE (no
 * electron / no I/O): the live chat path (resolveModelCall) and the readiness
 * check the panel shows on open (checkAiReady) both feed it the SAME resolved
 * pieces, so there is one decision and no drift, and model-factory's unit tests
 * cover every provider / billing / key / model branch. `hasKey` = the active
 * provider has a saved API key; `endpoint` = resolveEndpoint's result (null =>
 * not usable yet).
 */
export function evaluateAiReadiness(
  context: Translate,
  input: {
    provider: string;
    billing: AiBilling;
    model: string;
    hasKey: boolean;
    endpoint: { baseURL: string; keyRequired: boolean } | null;
  },
): AiReadiness {
  const { provider, billing, model, hasKey, endpoint } = input;
  const ok: AiReadiness = { ready: true, reason: '', code: 'ok' };

  // A terminal agent runs instead of our assistant.
  if (billing !== 'key' && AGENT_CLI_BILLINGS[billing].provider === provider) {
    const name = AGENT_CLI_BILLINGS[billing].name;
    return {
      ready: false,
      code: 'agent-cli',
      reason: context.t(
        `The assistant runs **${name}** in its terminal (Settings > AI), so the built-in assistant is off. Pick another option there to use it.`,
        `L'assistant exécute **${name}** dans son terminal (Paramètres > IA), l'assistant intégré est donc désactivé. Choisissez une autre option à cet endroit pour l'utiliser.`,
        `Der Assistent führt **${name}** in seinem Terminal aus (Einstellungen > KI), daher ist der eingebaute Assistent aus. Wähle dort eine andere Option, um ihn zu verwenden.`,
        `El asistente ejecuta **${name}** en su terminal (Ajustes > IA), así que el asistente integrado está desactivado. Elige otra opción allí para usarlo.`,
        `アシスタントはターミナルで**${name}**を実行しているため（設定 > AI）、組み込みのアシスタントはオフです。使うには、そこで別のオプションを選んでください。`,
      ),
    };
  }

  if (provider === 'anthropic') {
    return hasKey
      ? ok
      : {
          ready: false,
          code: 'no-key',
          reason: context.t(
            'No API key saved. Open **Settings** > **AI**, choose "Use my own API key", and paste your key.',
            'Aucune clé API enregistrée. Ouvrez **Paramètres** > **IA**, choisissez « Utiliser ma propre clé API », puis collez votre clé.',
            'Kein API-Schlüssel gespeichert. Öffne **Einstellungen** > **KI**, wähle „Meinen eigenen API-Schlüssel verwenden“ und füge deinen Schlüssel ein.',
            'No hay ninguna clave de API guardada. Abre **Ajustes** > **IA**, elige “Usar mi propia clave de API” y pega tu clave.',
            'APIキーが保存されていません。**設定** > **AI**を開き、「自分のAPIキーを使う」を選んで、キーを貼り付けてください。',
          ),
        };
  }

  // The openai-compatible providers: ollama (local), ollama-cloud, openrouter,
  // lmstudio, custom, ...
  if (!endpoint) {
    return provider === 'openai-compatible'
      ? {
          ready: false,
          code: 'no-url',
          reason: context.t(
            'No server URL set. Open **Settings** > **AI** and enter the base URL of your custom endpoint.',
            "Aucune URL de serveur définie. Ouvrez **Paramètres** > **IA** et saisissez l'URL de base de votre point de terminaison personnalisé.",
            'Keine Server-URL festgelegt. Öffne **Einstellungen** > **KI** und gib die Basis-URL deines eigenen Endpunkts ein.',
            'No hay ninguna URL de servidor. Abre **Ajustes** > **IA** y escribe la URL base de tu endpoint personalizado.',
            'サーバーのURLが設定されていません。**設定** > **AI**を開き、カスタムエンドポイントのベースURLを入力してください。',
          ),
        }
      : {
          ready: false,
          code: 'provider-unavailable',
          reason: context.t(
            `The "${provider}" provider is not available yet. Open **Settings** > **AI** and choose a supported provider.`,
            `Le fournisseur « ${provider} » n'est pas encore disponible. Ouvrez **Paramètres** > **IA** et choisissez un fournisseur pris en charge.`,
            `Der Anbieter „${provider}“ ist noch nicht verfügbar. Öffne **Einstellungen** > **KI** und wähle einen unterstützten Anbieter.`,
            `El proveedor “${provider}” aún no está disponible. Abre **Ajustes** > **IA** y elige un proveedor compatible.`,
            `プロバイダー「${provider}」はまだ利用できません。**設定** > **AI**を開き、サポートされているプロバイダーを選んでください。`,
          ),
        };
  }
  if (endpoint.keyRequired && !hasKey) {
    return {
      ready: false,
      code: 'no-key',
      reason: context.t(
        'The selected AI model is not set up yet. Open **Settings** > **AI** and add an API key for this provider to continue.',
        "Le modèle d'IA sélectionné n'est pas encore configuré. Ouvrez **Paramètres** > **IA** et ajoutez une clé API pour ce fournisseur afin de continuer.",
        'Das ausgewählte KI-Modell ist noch nicht eingerichtet. Öffne **Einstellungen** > **KI** und füge einen API-Schlüssel für diesen Anbieter hinzu, um fortzufahren.',
        'El modelo de IA seleccionado aún no está configurado. Abre **Ajustes** > **IA** y añade una clave de API para este proveedor para continuar.',
        '選択したAIモデルはまだ設定されていません。続けるには、**設定** > **AI**を開いて、このプロバイダーのAPIキーを追加してください。',
      ),
    };
  }
  if (!model) {
    return {
      ready: false,
      code: 'no-model',
      reason: context.t(
        'No model selected. Open **Settings** > **AI** and enter a model id.',
        'Aucun modèle sélectionné. Ouvrez **Paramètres** > **IA** et saisissez un identifiant de modèle.',
        'Kein Modell ausgewählt. Öffne **Einstellungen** > **KI** und gib eine Modell-ID ein.',
        'No hay ningún modelo seleccionado. Abre **Ajustes** > **IA** y escribe un ID de modelo.',
        'モデルが選択されていません。**設定** > **AI**を開き、モデルIDを入力してください。',
      ),
    };
  }
  return ok;
}

/**
 * The chosen AI option needs Tweakable Pro (ai-pro.ts) and no Pro serial
 * unlocks it: the chat's reason (the panel's "configure the AI first" banner).
 * Names the free options so the way out is obvious.
 */
export function aiProRequiredReason(context: Translate): string {
  return context.t(
    'This AI option is a **Tweakable Pro** feature. Without Pro, the assistant can use **OpenAI** (an API key, or the Codex terminal with a ChatGPT plan), **Claude** with an API key, **Google Gemini** (an API key, or the Antigravity terminal with a Google account), **xAI** through the Grok Build terminal with an X Subscription, or **Mistral** through the Mistral Vibe terminal with a Mistral account: pick one in **Settings** > **AI**, or register your Pro serial in **Settings** > **License**.',
    "Cette option d'IA est une fonctionnalité de **Tweakable Pro**. Sans Pro, l'assistant peut utiliser **OpenAI** (une clé API, ou le terminal Codex avec un forfait ChatGPT), **Claude** avec une clé API, **Google Gemini** (une clé API, ou le terminal Antigravity avec un compte Google), **xAI** avec le terminal Grok Build et un abonnement X, ou **Mistral** avec le terminal Mistral Vibe et un compte Mistral : choisissez-en une dans **Paramètres** > **IA**, ou enregistrez votre numéro de série Pro dans **Paramètres** > **Licence**.",
    'Diese KI-Option ist eine Funktion von **Tweakable Pro**. Ohne Pro kann der Assistent **OpenAI** (ein API-Schlüssel oder das Codex-Terminal mit einem ChatGPT-Abo), **Claude** mit einem API-Schlüssel, **Google Gemini** (ein API-Schlüssel oder das Antigravity-Terminal mit einem Google-Konto), **xAI** über das Grok-Build-Terminal mit einem X-Abo oder **Mistral** über das Mistral-Vibe-Terminal mit einem Mistral-Konto verwenden: Wähle eine davon unter **Einstellungen** > **KI** oder registriere deine Pro-Seriennummer unter **Einstellungen** > **Lizenz**.',
    'Esta opción de IA es una función de **Tweakable Pro**. Sin Pro, el asistente puede usar **OpenAI** (una clave de API, o la terminal de Codex con un plan de ChatGPT), **Claude** con una clave de API, **Google Gemini** (una clave de API, o la terminal de Antigravity con una cuenta de Google), **xAI** con la terminal de Grok Build y un plan de X Subscription, o **Mistral** con la terminal de Mistral Vibe y una cuenta de Mistral: elige una en **Ajustes** > **IA**, o registra tu número de serie Pro en **Ajustes** > **Licencia**.',
    'このAIオプションは**Tweakable Pro**の機能です。Proがなくても、アシスタントは**OpenAI**（APIキー、またはChatGPTプランで使うCodexのターミナル）、APIキーで使う**Claude**、**Google Gemini**（APIキー、またはGoogleアカウントで使うAntigravityのターミナル）、X Subscriptionで使うGrok Buildのターミナル経由の**xAI**、Mistralアカウントで使うMistral Vibeのターミナル経由の**Mistral**を使えます。**設定** > **AI**でいずれかを選ぶか、**設定** > **ライセンス**でProのシリアル番号を登録してください。',
  );
}

/**
 * The SAME not-ready state, phrased for someone ALREADY inside Settings > AI
 * (the "Test connection" button). The chat's `reason` says "Open Settings > AI
 * and ..." which is nonsensical on that page, so point at the fields there
 * instead. '' when ready. Pure - unit-tested.
 */
export function readinessSettingsMessage(context: Translate, code: AiReadinessCode): string {
  switch (code) {
    case 'pro-required':
      return context.t(
        'This AI option is a Tweakable Pro feature. Pick OpenAI, Claude with an API key, Google Gemini, the Grok Build terminal or the Mistral Vibe terminal above, or register your Pro serial in the License section.',
        "Cette option d'IA est une fonctionnalité de Tweakable Pro. Choisissez ci-dessus OpenAI, Claude avec une clé API, Google Gemini, le terminal Grok Build ou le terminal Mistral Vibe, ou enregistrez votre numéro de série Pro dans la section Licence.",
        'Diese KI-Option ist eine Funktion von Tweakable Pro. Wähle oben OpenAI, Claude mit einem API-Schlüssel, Google Gemini, das Grok-Build-Terminal oder das Mistral-Vibe-Terminal, oder registriere deine Pro-Seriennummer im Bereich „Lizenz“.',
        'Esta opción de IA es una función de Tweakable Pro. Elige arriba OpenAI, Claude con una clave de API, Google Gemini, la terminal de Grok Build o la terminal de Mistral Vibe, o registra tu número de serie Pro en la sección “Licencia”.',
        'このAIオプションはTweakable Proの機能です。上でOpenAI、APIキーで使うClaude、Google Gemini、Grok Buildのターミナル、Mistral Vibeのターミナルのいずれかを選ぶか、「ライセンス」セクションでProのシリアル番号を登録してください。',
      );
    case 'no-key':
      return context.t(
        'No API key saved for this provider. Enter your key above and click Save key, then test again.',
        'Aucune clé API enregistrée pour ce fournisseur. Saisissez votre clé ci-dessus et cliquez sur « Enregistrer la clé », puis testez de nouveau.',
        'Für diesen Anbieter ist kein API-Schlüssel gespeichert. Gib oben deinen Schlüssel ein, klicke auf „Schlüssel speichern“ und teste dann erneut.',
        'No hay ninguna clave de API guardada para este proveedor. Escribe tu clave arriba, haz clic en “Guardar clave” y vuelve a probar.',
        'このプロバイダーのAPIキーが保存されていません。上でキーを入力して「キーを保存」をクリックしてから、もう一度テストしてください。',
      );
    case 'no-model':
      return context.t(
        'No model selected. Choose or type a model in the Model field above, then test again.',
        'Aucun modèle sélectionné. Choisissez ou saisissez un modèle dans le champ « Modèle » ci-dessus, puis testez de nouveau.',
        'Kein Modell ausgewählt. Wähle oben im Feld „Modell“ ein Modell aus oder gib eines ein, und teste dann erneut.',
        'No hay ningún modelo seleccionado. Elige o escribe un modelo en el campo “Modelo” de arriba y vuelve a probar.',
        'モデルが選択されていません。上の「モデル」欄でモデルを選ぶか入力してから、もう一度テストしてください。',
      );
    case 'no-url':
      return context.t(
        'No server URL set. Enter the base URL above, then test again.',
        "Aucune URL de serveur définie. Saisissez l'URL de base ci-dessus, puis testez de nouveau.",
        'Keine Server-URL festgelegt. Gib oben die Basis-URL ein und teste dann erneut.',
        'No hay ninguna URL de servidor. Escribe la URL base arriba y vuelve a probar.',
        'サーバーのURLが設定されていません。上でベースURLを入力してから、もう一度テストしてください。',
      );
    case 'provider-unavailable':
      return context.t(
        'This provider is not available yet. Pick a supported provider above.',
        "Ce fournisseur n'est pas encore disponible. Choisissez ci-dessus un fournisseur pris en charge.",
        'Dieser Anbieter ist noch nicht verfügbar. Wähle oben einen unterstützten Anbieter.',
        'Este proveedor aún no está disponible. Elige arriba un proveedor compatible.',
        'このプロバイダーはまだ利用できません。上でサポートされているプロバイダーを選んでください。',
      );
    case 'agent-cli':
      return context.t(
        'The coding agent runs in the terminal with its own sign-in - there is nothing to test here.',
        "L'agent de programmation s'exécute dans le terminal avec sa propre connexion - il n'y a rien à tester ici.",
        'Der Coding-Agent läuft im Terminal mit seiner eigenen Anmeldung - hier gibt es nichts zu testen.',
        'El agente de programación se ejecuta en la terminal con su propio inicio de sesión: aquí no hay nada que probar.',
        'コーディングエージェントは独自のサインインでターミナル内で動作するため、ここでテストするものはありません。',
      );
    case 'ok':
    default:
      return '';
  }
}

/**
 * Thrown when createModel is asked for a provider it does not yet build. The
 * callers catch this (or pre-check the provider) and show the user a "not
 * available yet - pick a supported model" message.
 */
export class ProviderNotAvailableError extends Error {
  readonly provider: string;
  constructor(context: Translate, provider: string) {
    super(
      context.t(
        `The "${provider}" provider is not available yet.`,
        `Le fournisseur « ${provider} » n'est pas encore disponible.`,
        `Der Anbieter „${provider}“ ist noch nicht verfügbar.`,
        `El proveedor “${provider}” aún no está disponible.`,
        `プロバイダー「${provider}」はまだ利用できません。`,
      ),
    );
    this.name = 'ProviderNotAvailableError';
    this.provider = provider;
  }
}

export interface CreateModelInput {
  provider: string;
  model: string;
  effort?: AiEffort;
  /**
   * baseURL / apiKey are resolved by the caller (assistant.ts owns the
   * electron-side auth: the stored API key, the endpoint), so this module stays
   * pure.
   */
  baseURL: string;
  apiKey?: string;
}

export interface CreatedModel {
  model: LanguageModel;
  /**
   * Per-provider knobs handed straight to streamText/generateText (e.g.
   * Anthropic effort). Empty for providers with no such knob.
   */
  providerOptions: ProviderOptions;
}

/**
 * Whether the provider's model gets an IMAGE from a tool result (app_repro's
 * screenshots): Anthropic, OpenAI (the Responses API, createModel below) and
 * Gemini map it to an image; the other adapters would send it as a huge JSON
 * text, so they get the page's text instead (agent-tools.ts).
 */
export function toolResultImages(provider: string): boolean {
  return provider === 'anthropic' || provider === 'openai' || provider === 'google';
}

/**
 * A BLANK `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` in the environment (a shell
 * profile exporting it empty) makes the AI SDK's Anthropic + OpenAI packages
 * throw on import: their default instance validates the URL as the module
 * loads, before our own baseURL is ever passed. Blank means unset, so drop it
 * before the first import. A real value is left alone.
 */
export function dropBlankBaseUrlEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of ['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL']) {
    if (env[name] !== undefined && !env[name]!.trim()) delete env[name];
  }
}

/**
 * Whether an Anthropic model has "preserved thinking": its thinking blocks,
 * sent back in a later request, are checked against everything before them
 * (the system prompt, the tools, every earlier message) - Anthropic's "prefix
 * check". Opus / Sonnet / Haiku 5.5 and newer, Fable 5.1 and newer, Mythos
 * (platform.claude.com, preserved-thinking/prefix-checks). A dated id
 * ("claude-sonnet-5-6-20261221") counts as its version.
 */
export function anthropicHasPreservedThinking(modelId: string): boolean {
  // The minor is at most two digits, so a date right after the major
  // ("claude-opus-5-20261201") is not read as one; no minor = .0.
  const m = /^claude-(opus|sonnet|haiku|fable|mythos)(?:-(\d+)(?:-(\d{1,2}))?)?(?:$|-)/.exec(
    modelId,
  );
  if (!m) return false;
  const [family, major, minor] = [m[1], Number(m[2] ?? 0), Number(m[3] ?? 0)];
  if (family === 'mythos') return true;
  const from = family === 'fable' ? 1 : 5;
  return major > 5 || (major === 5 && minor >= from);
}

/**
 * Anthropic's thinking option for those models: adaptive thinking (their
 * default) and `drop_block` when a prefix check fails. Our conversation is not
 * append-only: the system prompt is rebuilt each turn (AGENTS.md, apply mode,
 * grants, language) and an old screenshot goes back as text (assistant.ts
 * startChat). On Opus / Sonnet 5.6 and Fable 5.2 a failed check is a 400 ("The
 * block is bound to a different conversation") - measured on Sonnet 5.6, a turn
 * after a screenshot - on the 5.5 line it may be.
 * `drop_block` makes the API drop the thinking that no longer matches, and the
 * turn goes on (the newest @ai-sdk/anthropic does the same by default for Opus
 * / Sonnet 5.6). The SDK adds the beta header it needs.
 */
const PRESERVED_THINKING_DROP = {
  type: 'adaptive',
  blockBinding: { prefixMismatchBehavior: 'drop_block' },
} as const;

/**
 * Build the AI SDK LanguageModel for the resolved provider + model. One place,
 * one branch per provider family - the extension point for every provider
 * option.
 */
export async function createModel(
  context: Translate,
  input: CreateModelInput,
): Promise<CreatedModel> {
  const { provider } = input;

  if (provider === 'anthropic') {
    dropBlankBaseUrlEnv();
    const { createAnthropic } = await import('@ai-sdk/anthropic');
    const p = createAnthropic({
      baseURL: input.baseURL,
      apiKey: input.apiKey,
    });
    const effort = effortUpToMax(input.effort ?? 'high');
    return {
      model: p(input.model),
      providerOptions: {
        anthropic: anthropicHasPreservedThinking(input.model)
          ? { effort, thinking: PRESERVED_THINKING_DROP }
          : { effort },
      },
    };
  }

  if (provider === 'openai') {
    // Native @ai-sdk/openai (NOT the openai-compatible path): a first-class
    // OpenAI entry whose one added value over a custom endpoint is the proper
    // effort -> reasoningEffort mapping.
    dropBlankBaseUrlEnv();
    const { createOpenAI } = await import('@ai-sdk/openai');
    const p = createOpenAI({
      baseURL: input.baseURL,
      apiKey: input.apiKey,
    });
    // p(id) is the Responses-API model. reasoningEffort applies to reasoning
    // models only - the SDK gates it on the model's capabilities, so a
    // non-reasoning model (e.g. gpt-4o) just ignores it.
    return {
      model: p(input.model),
      providerOptions: { openai: { reasoningEffort: mapEffortToOpenAI(input.effort) } },
    };
  }

  if (provider === 'google') {
    // Native @ai-sdk/google (Gemini): its added value over a custom endpoint is
    // the effort -> thinkingLevel mapping. Because the SDK forwards
    // thinkingConfig raw (no model gating), we apply thinkingLevel ONLY to
    // models that accept it (Gemini 3.x); others run at their default thinking.
    const { createGoogle } = await import('@ai-sdk/google');
    const p = createGoogle({
      baseURL: input.baseURL,
      apiKey: input.apiKey,
    });
    const providerOptions: ProviderOptions = geminiSupportsThinkingLevel(input.model)
      ? {
          google: {
            thinkingConfig: { thinkingLevel: mapEffortToGeminiThinkingLevel(input.effort) },
          },
        }
      : {};
    return { model: p(input.model), providerOptions };
  }

  if (provider === 'xai') {
    // Native @ai-sdk/xai (Grok): over a custom endpoint it adds correct
    // reasoning-stream parsing plus the grok-3-mini effort knob.
    // reasoning_effort is forwarded RAW (no model gate) and only grok-3-mini
    // accepts it, so we gate ourselves; grok-4 (always-on reasoning) + the rest
    // run at their default.
    const { createXai } = await import('@ai-sdk/xai');
    const p = createXai({
      baseURL: input.baseURL,
      apiKey: input.apiKey,
    });
    const providerOptions: ProviderOptions = xaiSupportsReasoningEffort(input.model)
      ? { xai: { reasoningEffort: mapEffortToXaiReasoningEffort(input.effort) } }
      : {};
    return { model: p(input.model), providerOptions };
  }

  if (provider === 'deepseek') {
    // Native @ai-sdk/deepseek: over a plain custom endpoint it adds correct
    // reasoning-stream parsing (deepseek-reasoner / R1 emits its
    // chain-of-thought in a separate `reasoning_content` field the SDK surfaces
    // as reasoning parts). DeepSeek has no reasoning_effort knob (R1 reasons
    // always-on), so there is no effort mapping - empty providerOptions, like
    // the openai-compatible family.
    const { createDeepSeek } = await import('@ai-sdk/deepseek');
    const p = createDeepSeek({
      baseURL: input.baseURL,
      apiKey: input.apiKey,
    });
    return { model: p(input.model), providerOptions: {} };
  }

  if (provider === 'mistral') {
    // Native @ai-sdk/mistral: its added value over a custom endpoint is
    // Mistral's own request/response handling (tool calls, document/OCR content
    // parts). Mistral exposes no cross-provider effort knob, so empty
    // providerOptions.
    const { createMistral } = await import('@ai-sdk/mistral');
    const p = createMistral({
      baseURL: input.baseURL,
      apiKey: input.apiKey,
    });
    return { model: p(input.model), providerOptions: {} };
  }

  if (OPENAI_COMPATIBLE.has(provider)) {
    const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible');
    const p = createOpenAICompatible({
      name: provider,
      baseURL: input.baseURL,
      // Send an Authorization: Bearer header ONLY when there is a key: the
      // hosted providers (ollama-cloud / openrouter) and custom cloud endpoints
      // need it (the caller enforces the key), while local Ollama / LM Studio
      // need none - passing undefined omits the header entirely, which is
      // cleaner than a dummy "Bearer unused" that a no-auth server might
      // reject.
      apiKey: input.apiKey?.trim() || undefined,
    });
    // No cross-provider reasoning-effort knob (Anthropic-shaped `effort` does
    // not map here), so no providerOptions - the effort setting simply does not
    // apply to these providers yet.
    return { model: p(input.model), providerOptions: {} };
  }

  throw new ProviderNotAvailableError(context, provider);
}

/**
 * Live model discovery: GET {baseURL}/models against an OpenAI-compatible
 * endpoint and return the model ids it actually serves - sorted, de-duped, and
 * capped - to populate the Settings model dropdown. Every openai-compatible
 * server (Ollama local + cloud, LM Studio, OpenRouter, most custom endpoints)
 * implements this, so one call covers them all. This is a request to the user's
 * OWN configured provider, issued from the main process. `fetchImpl` is
 * injectable so the parsing is unit-testable without a live server. Throws on a
 * transport error or a non-2xx response so the caller can show a clear
 * "couldn't reach it" message.
 */
const MAX_DISCOVERED_MODELS = 1000;
const DISCOVERY_TIMEOUT_MS = 15000;
/**
 * The Anthropic API version header, required on every api.anthropic.com request
 * (including /v1/models).
 */
const ANTHROPIC_API_VERSION = '2023-06-01';

export async function discoverOpenAICompatibleModels(
  baseURL: string,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const url = baseURL.replace(/\/+$/, '') + '/models';
  const headers: Record<string, string> = { accept: 'application/json' };
  const key = apiKey?.trim();
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
  const ids = Array.isArray(body?.data)
    ? body.data.map((m) => (typeof m?.id === 'string' ? m.id : '')).filter(Boolean)
    : [];
  return Array.from(new Set(ids))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_DISCOVERED_MODELS);
}

/**
 * Live model discovery for ANTHROPIC (the hybrid path: live list merged over
 * the curated catalog): GET {baseURL}/models and return the model ids Anthropic
 * serves, NEWEST FIRST (the API's own order), deduped and capped. Unlike the
 * openai-compatible endpoint this one needs Anthropic's auth, so the caller
 * passes the SAME baseURL / apiKey resolveModelCall built for the chat (sent as
 * `x-api-key`), so whatever authenticates the chat authenticates discovery.
 * `anthropic-version` is required. The order is PRESERVED (not alphabetized,
 * unlike the openai-compatible list) so a freshly-shipped model that predates
 * the curated catalog surfaces at the TOP of the appended tail. Throws on a
 * non-2xx / transport error so the caller can fall back to the offline curated
 * catalog.
 */
export async function discoverAnthropicModels(
  baseURL: string,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  // limit=1000 is Anthropic's max page size; the Claude line-up is ~10 models,
  // so one page covers it with room to spare (no pagination needed).
  const url = baseURL.replace(/\/+$/, '') + '/models?limit=1000';
  const headers: Record<string, string> = {
    accept: 'application/json',
    'anthropic-version': ANTHROPIC_API_VERSION,
  };
  const key = apiKey?.trim();
  if (key) headers['x-api-key'] = key;
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
  const ids = Array.isArray(body?.data)
    ? body.data.map((m) => (typeof m?.id === 'string' ? m.id : '')).filter(Boolean)
    : [];
  // De-dupe but PRESERVE the API's newest-first order (no sort).
  return Array.from(new Set(ids)).slice(0, MAX_DISCOVERED_MODELS);
}

/**
 * Live model discovery for native GOOGLE (Gemini). Google's list endpoint is
 * NOT OpenAI-shaped: it is `GET {baseURL}/models` returning `{ models: [{ name:
 * "models/gemini-2.5-pro", supportedGeneration- Methods: [...] }] }`,
 * authenticated with an `x-goog-api-key` header (the same key @ai-sdk/google
 * uses), not a Bearer token. Keep only the models that support
 * `generateContent` (drops embeddings / other task models), strip the `models/`
 * prefix, de-dupe, and PRESERVE the API's order (newest-ish first) - no
 * alphabetizing, so a freshly-shipped Gemini surfaces near the top. Throws on a
 * non-2xx / transport error so the caller can surface it. One page
 * (pageSize=1000) covers the ~few-dozen Gemini line-up.
 */
export async function discoverGoogleModels(
  baseURL: string,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const url = baseURL.replace(/\/+$/, '') + '/models?pageSize=1000';
  const headers: Record<string, string> = { accept: 'application/json' };
  const key = apiKey?.trim();
  if (key) headers['x-goog-api-key'] = key;
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as {
    models?: Array<{ name?: unknown; supportedGenerationMethods?: unknown }>;
  };
  const ids = Array.isArray(body?.models)
    ? body.models
        .filter((m) => {
          const methods = m?.supportedGenerationMethods;
          // Chat models expose generateContent; if the field is absent, keep it
          // rather than hide a model on an unexpected shape (the free-text
          // field is still the override).
          return !Array.isArray(methods) || methods.includes('generateContent');
        })
        .map((m) => (typeof m?.name === 'string' ? m.name.replace(/^models\//, '') : ''))
        .filter(Boolean)
    : [];
  return Array.from(new Set(ids)).slice(0, MAX_DISCOVERED_MODELS);
}

/**
 * Rewrite a discovered model list into ids that actually RUN on the given
 * provider. Ollama Cloud is the one that needs this: its OpenAI-compatible
 * `https://ollama.com/v1/models` lists the cloud- capable models but under
 * assorted DEFAULT tags (e.g. "gpt-oss:120b", "glm-5.2",
 * "deepseek-v4-flash:0731"), while the cloud only serves them via the
 * "<base>:cloud" routing alias (the suffix is stripped before forwarding
 * upstream; see ollama.com/search?c=cloud). So map each id to "<base>:cloud"
 * and de-dupe - "gpt-oss:120b" -> "gpt-oss:cloud". Every other provider serves
 * exactly what it lists, so they pass through. The Settings free-text field is
 * still the override for any id this heuristic gets wrong.
 */
export function refineDiscoveredModels(provider: string, ids: string[]): string[] {
  if (provider !== 'ollama-cloud') return ids;
  // Strip a trailing ":tag" (a tag has no "/" - that only appears in a
  // registry/namespace prefix), then append ":cloud". A bare base name (no tag)
  // just gains the suffix.
  const cloud = ids.map((id) => id.replace(/:[^:/]*$/, '') + ':cloud');
  return Array.from(new Set(cloud)).sort((a, b) => a.localeCompare(b));
}

/**
 * OpenAI's live `/v1/models` is noisy: it lists embeddings, audio (whisper /
 * tts / transcribe), image (dall-e / gpt-image), moderation, realtime,
 * web-search, and legacy completion models alongside the chat + reasoning
 * models the assistant can actually drive, and the `gpt-live-*` voice models
 * and the `-decision` models (classifiers, no chat). Keep only the families
 * @ai-sdk/openai runs as a chat model - the `gpt-*` line, the
 * `o`-series reasoning models (o1 / o3 / o4 / ...), and the `chatgpt-*`
 * aliases - dropping the non-text-chat variants within them. Used on the OpenAI
 * hybrid path (assistant.listModels) before merging over the curated catalog;
 * the Settings free-text field remains the override for anything this heuristic
 * gets wrong. Pure - unit-tested with no network.
 */
const OPENAI_NON_CHAT =
  /(embedding|whisper|tts|audio|transcribe|realtime|\blive\b|decision|dall-e|image|moderation|search|codex|computer-use|instruct|babbage|davinci|curie)/;

export function filterOpenAiChatModels(ids: string[]): string[] {
  return ids.filter((id) => {
    const s = id.trim().toLowerCase();
    // A chat/reasoning family we support: gpt-*, the o-series (o1/o3/o4/...),
    // or a chatgpt-* alias.
    if (!/^(gpt-|o\d|chatgpt-)/.test(s)) return false;
    return !OPENAI_NON_CHAT.test(s);
  });
}

/**
 * Gemini's live list is noisy too: even after the generateContent filter
 * (discoverGoogleModels) a free key's list holds dozens of ids - text-to-speech
 * (`-tts`), image generation (`-image`, imagen, "nano-banana"), audio / live /
 * native-audio dialog, robotics, computer-use, music (lyria), decision
 * (classifier) models, Gemma (open models, weak at tool calls) and other
 * families. Keep the `gemini-*` chat line
 * (incl. the `-latest` aliases and previews) minus the non-chat variants. Used
 * on the Google path of assistant.listModels; the free-text field remains the
 * override. Pure - unit-tested with no network.
 * Image models also come `gemini-`-prefixed (`gemini-nano-banana-2.1`), and
 * `gemini-3.5-transcribe` is speech-to-text, so the filter is on name parts,
 * not on the prefix alone.
 */
const GEMINI_NON_CHAT =
  /(tts|image|nano-banana|transcribe|audio|live|dialog|robotics|embedding|computer-use|lyria|music|veo|imagen|aqa|deep-research|decision)/;

export function filterGeminiChatModels(ids: string[]): string[] {
  return ids.filter((id) => {
    const s = id
      .trim()
      .toLowerCase()
      .replace(/^models\//, '');
    if (!s.startsWith('gemini-')) return false;
    return !GEMINI_NON_CHAT.test(s);
  });
}

/**
 * One tiny real call that proves an AI setup works: Settings > AI's "Test
 * connection", and the "Connect an AI" screen's Connect (assistant.ts
 * connectWithKey), which tests a key BEFORE saving it. Bounded: a busy free
 * tier can leave a request unanswered for minutes (a free Gemini key can go 2
 * minutes with no answer), and an unbounded wait would leave the panel on
 * "Testing..." with no way out.
 */
export const CONNECTION_TEST_TIMEOUT_MS = 60_000;

export async function probeModel(
  context: Translate,
  input: CreateModelInput,
  timeoutMs: number = CONNECTION_TEST_TIMEOUT_MS,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const { generateText } = await import('ai');
    const { model, providerOptions } = await createModel(context, { ...input, effort: 'low' });
    await generateText({
      model,
      prompt: 'Reply with the word OK.',
      // Tiny + cheap: we only care that the call round-trips, not the content.
      maxOutputTokens: 16,
      providerOptions,
      abortSignal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: probeErrorText(context, err, timeoutMs) };
  }
}

/**
 * The probe's failure, in words a beginner can act on: no answer in time, or a
 * refused key (HTTP 401 / 403, or the provider's own "invalid key" text -
 * Google answers a bad key with a 400). Anything else keeps the provider's own
 * message (errorText).
 */
export function probeErrorText(context: Translate, err: unknown, timeoutMs: number): string {
  const errs = errorChain(err);
  if (errs.some((e) => e.name === 'TimeoutError' || e.name === 'AbortError')) {
    const s = Math.round(timeoutMs / 1000);
    return context.t(
      `The AI did not answer within ${s} seconds. Its service may be busy: try again in a moment, or pick another model.`,
      `L'IA n'a pas répondu dans les ${s} secondes. Son service est peut-être occupé : réessayez dans un instant, ou choisissez un autre modèle.`,
      `Die KI hat nicht innerhalb von ${s} Sekunden geantwortet. Ihr Dienst ist vielleicht ausgelastet: Versuche es gleich noch einmal oder wähle ein anderes Modell.`,
      `La IA no respondió en ${s} segundos. Puede que su servicio esté ocupado: vuelve a intentarlo en un momento o elige otro modelo.`,
      `AIが${s}秒以内に応答しませんでした。サービスが混み合っている可能性があります。しばらくしてからもう一度試すか、別のモデルを選んでください。`,
    );
  }
  const detail = errorText(err);
  const refused =
    errs.some((e) => e.statusCode === 401 || e.statusCode === 403) ||
    /api[ _-]?key (is )?(not valid|invalid)|invalid (x-)?api[ _-]?key|incorrect api key/i.test(
      detail,
    );
  if (refused) {
    return context.t(
      `The AI service refused this key. Check that you copied all of it, then try again. (${detail})`,
      `Le service d'IA a refusé cette clé. Vérifiez que vous l'avez copiée en entier, puis réessayez. (${detail})`,
      `Der KI-Dienst hat diesen Schlüssel abgelehnt. Prüfe, ob du ihn vollständig kopiert hast, und versuche es dann erneut. (${detail})`,
      `El servicio de IA rechazó esta clave. Comprueba que la copiaste entera y vuelve a intentarlo. (${detail})`,
      `AIサービスがこのキーを拒否しました。キー全体をコピーしたか確認してから、もう一度お試しください。（${detail}）`,
    );
  }
  return unknownModelText(context, err) ?? detail;
}

/**
 * A model the AI service does not know (HTTP 404 - Anthropic answers "model:
 * <id>"), in words a beginner can act on; null for any other error. Used by the
 * chat and the connection test.
 */
export function unknownModelText(context: Translate, err: unknown): string | null {
  const notFound = errorChain(err).find((e) => e.statusCode === 404);
  if (!notFound) return null;
  const detail = errorText(notFound.error);
  const m = /\bmodel:\s*(\S+)/i.exec(detail);
  if (!m && !/model/i.test(detail)) return null;
  // The model's id in each language's quotes, when the error names it.
  const name = m ? quotedName(m[1]) : null;
  return context.t(
    `The AI service does not know the model${name ? ` ${name.en}` : ''}. Pick another model in Settings > AI. (${detail})`,
    `Le service d'IA ne connaît pas le modèle${name ? ` ${name.fr}` : ''}. Choisissez un autre modèle dans Paramètres > IA. (${detail})`,
    `Der KI-Dienst kennt das Modell${name ? ` ${name.de}` : ''} nicht. Wähle unter Einstellungen > KI ein anderes Modell. (${detail})`,
    `El servicio de IA no conoce el modelo${name ? ` ${name.es}` : ''}. Elige otro modelo en Ajustes > IA. (${detail})`,
    `AIサービスはモデル${name?.ja ?? ''}を認識していません。設定 > AIで別のモデルを選んでください。（${detail}）`,
  );
}

/**
 * The error and what it wraps (the AI SDK's RetryError keeps the real one in
 * lastError / errors).
 */
function errorChain(err: unknown): { name?: string; statusCode?: number; error: unknown }[] {
  const out: { name?: string; statusCode?: number; error: unknown }[] = [];
  const walk = (v: unknown, depth: number) => {
    if (!v || typeof v !== 'object' || depth > 4) return;
    const o = v as Record<string, unknown>;
    out.push({
      name: typeof o.name === 'string' ? o.name : undefined,
      statusCode: typeof o.statusCode === 'number' ? o.statusCode : undefined,
      error: v,
    });
    walk(o.cause, depth + 1);
    walk(o.lastError, depth + 1);
    if (Array.isArray(o.errors)) for (const e of o.errors) walk(e, depth + 1);
  };
  walk(err, 0);
  return out;
}
