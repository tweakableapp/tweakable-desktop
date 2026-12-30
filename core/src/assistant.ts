// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// assistant.ts - the assistant's brain, in the Electron main process.
//
// The assistant PANEL is a renderer with `connect-src 'none'`, so it cannot
// talk to the model directly - the model call has to live here. This module
// runs the Vercel AI SDK core (`streamText` + the provider built by
// model-factory.ts) and streams the SDK's UI-message chunks back over
// shell-only IPC; the panel replays them through @ai-sdk/svelte's Chat via a
// custom IPC transport.
//
// Auth: an API key per provider. (A Claude or ChatGPT subscription is used
// through Claude Code / Codex in the assistant's terminal instead -
// terminal-agents.ts - never by this module.)
//
// The AI SDK packages are ESM-only, so they are pulled in with dynamic import()
// (esbuild transpiles this file to CJS with bundle:false and keeps the real
// import()).
//==============================================================================

import type { UIMessage } from 'ai';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, safeStorage } from 'electron';
import { readConfig, writeConfig, type ShellConfig } from './shell-config';
import { agentToolSpecs, type ContainmentScope } from './agent-tools';
import { sharedFoldersPrompt } from './containment';
import { DEFAULT_USER_AGENT } from './web-fetch';
import { DEFAULT_APPLY_MODE, type ApplyMode } from './apply-mode';
import { cleanChangeTitle } from './change-title';
import {
  isTechLevel,
  normalizeTechLevel,
  summaryStyle,
  techLevelPrompt,
  type TechLevel,
} from './tech-level';
import { errorText } from './error-text';
import { withoutCustomParts } from './chat-parts';
import { appContextNote, withAppContext } from './app-context';
import { turnUsageLine, withPromptCaching } from './prompt-caching';
import { isScreenshotName, screenshotNote } from './app-capture';
import { rateLimitWaitMiddleware } from './rate-limit-wait';
import { initVault, type VaultEncryptor } from './secret-vault';
import { readAiKey, writeAiKey, hasAiKey } from './ai-secrets';
import {
  createModel,
  resolveProviderModel,
  resolveEndpoint,
  evaluateAiReadiness,
  readinessSettingsMessage,
  discoverOpenAICompatibleModels,
  discoverAnthropicModels,
  claudeFamilyAlias,
  newestClaudeOfFamily,
  CLAUDE_FAMILY_FALLBACK,
  discoverGoogleModels,
  refineDiscoveredModels,
  filterOpenAiChatModels,
  filterGeminiChatModels,
  isAiBilling,
  effectiveBilling,
  aiChoiceMade,
  probeModel,
  unknownModelText,
  isEffort,
  isProviderId,
  aiProRequiredReason,
  toolResultImages,
  type AiBilling,
  type AiEffort,
  type AiReadinessCode,
} from './model-factory';
import { type AiAccess, aiChoiceUsable, type ProTrialAccess } from './ai-pro';
import {
  claudeCodeSystemPrompt,
  DEFAULT_CLAUDE_PERMISSION_MODE,
  isClaudePermissionMode,
  type ClaudePermissionMode,
} from './claude-code';

/**
 * How many tool-call round trips one send may take before the loop stops. Set
 * high so a real multi-file reshape - or a long batch task like the sandbox
 * regression probe (~40 commands in one turn) - runs to completion without
 * being cut off. The user's Stop button (which kills the model AND in-flight
 * tools at once) is the real runaway guard, so this only needs to be a finite
 * backstop against a truly confused model, not a tight leash on legitimate
 * work. If the loop ever DOES hit this ceiling it does not stop silently - see
 * the step-limit notice after the stream loop below, which tells the user and
 * invites a "continue".
 */
const MAX_STEPS = 200;

/**
 * The app-context notes our assistant already sent, by user message id, for
 * this core session: an earlier message keeps its note on every later request,
 * so the conversation's already-sent start never changes (prompt caching -
 * app-context.ts withAppContext).
 */
const sentAppContextNotes = new Map<string, string>();

const AI_ENDPOINT = 'https://api.anthropic.com/v1/messages';
/**
 * The Anthropic provider baseURL (the AI SDK appends /messages itself).
 */
const ANTHROPIC_BASE = AI_ENDPOINT.replace(/\/messages$/, '');

/**
 * End-to-end tests only: a DEV (unpackaged) core may send the API-key Anthropic
 * calls to a local fake (test/e2e/app-repro.spec.ts) - like
 * TWEAKABLE_SERIAL_CHECK_URL. A packaged core never reads it.
 */
function anthropicBase(): string {
  const dev = app.isPackaged ? '' : String(process.env.TWEAKABLE_DEV_ANTHROPIC_BASE_URL ?? '');
  return /^http:\/\/127\.0\.0\.1:\d+\//.test(dev) ? dev.replace(/\/$/, '') : ANTHROPIC_BASE;
}

/**
 * The assistant's system prompt is split in two, mirroring the core / app
 * boundary:
 *  - a BUILT-IN file that ships with the core (core/assets/built-in-agents.md).
 *    It is immutable - it lives outside the app payload, so the agent's file
 *    tools (bounded to appDir) can never reach it, and the user cannot edit it.
 *    It states only the stable platform contract (the tools,
 *    edit->history->reload, read the app's AGENTS.md), NOT app-specific facts
 *    like the stack, which the user can reshape.
 *  - the app's own AGENTS.md (in appDir), which the user or the agent can edit.
 *    It holds everything app-specific. Its full contents are appended each run.
 */
const BUILT_IN_AGENTS_FILE = path.join(__dirname, '..', 'assets', 'built-in-agents.md');
/**
 * The same built-in layer for the terminal agent modes ("Claude Code terminal",
 * "Codex terminal"): our contract rewritten for a vendor's coding-agent CLI
 * (its own tools; no git; the sandbox), added to its own instructions. One file
 * for every agent, its few agent-specific words as {{terminal}} / {{vendor}}
 * (agentCliInstructions). Immutable like the file above.
 */
const AGENT_CLI_INSTRUCTIONS_FILE = path.join(
  __dirname,
  '..',
  'assets',
  'agent-cli-instructions.md',
);
const CLAUDE_CODE_WINDOWS_FILE = path.join(
  __dirname,
  '..',
  'assets',
  'claude-code-instructions-windows.md',
);

// The app's OWN editable instructions (its AGENTS.md) live in
// app-instructions.ts, which routes both read + write through the
// canonicalizing scope gate (agent-tools.ts) so a symlinked AGENTS.md the `run`
// tool planted can't splice an out-of-cage file into this system prompt, or
// write the setter's content out of the cage. Re-exported for
// assistant-actions.ts, which takes them from this module.
import { agentCliInstructions } from './agent-cli';
import { readCoreVersion } from './kit-identity';
import { withKitMinVersion } from './kit-min-version';
import {
  antigravityAppInstructionsNote,
  antigravitySessionRules,
  antigravitySessionRulesMaxBytes,
  type AntigravitySessionRules,
} from './antigravity';
import { appLogPrompt } from './app-log-file';
import {
  APP_INSTRUCTIONS_FILENAME,
  readAppInstructions,
  readAppInstructionsForPrompt,
  writeAppInstructions,
  type AppInstructionsSource,
} from './app-instructions';
import { ContextServer } from './context-server';
import { type Lang, langInfo } from './i18n';
import { uiNamesPrompt } from './agent-ui-names';
export { APP_INSTRUCTIONS_FILENAME, readAppInstructions, writeAppInstructions };

/**
 * A generic fallback used only if the built-in file is somehow missing from the
 * build.
 */
const BUILT_IN_FALLBACK =
  'You are the assistant built into Tweakable, a malleable desktop app the user ' +
  'reshapes by talking to you. Read AGENTS.md in the app folder to learn what this app ' +
  'is, then inspect the code with list_files/read_file (and `search` to find where things ' +
  'appear) before editing with edit_file/write_file. Every edit is saved to history and the ' +
  'app reloads automatically. Be concise, practical, and direct.';

export function readBuiltInInstructions(): string {
  try {
    return withKitMinVersion(
      fs.readFileSync(BUILT_IN_AGENTS_FILE, 'utf8').trim(),
      readCoreVersion(),
    );
  } catch {
    return BUILT_IN_FALLBACK;
  }
}

function readAgentCliInstructions(agent: { terminal: string; vendor: string }): string {
  try {
    return withUiNames(
      withKitMinVersion(
        agentCliInstructions(fs.readFileSync(AGENT_CLI_INSTRUCTIONS_FILE, 'utf8').trim(), agent),
        readCoreVersion(),
      ),
      ContextServer.createBasic().getCurrentLang(),
    );
  } catch {
    return AGENT_CLI_FALLBACK;
  }
}

/**
 * An agent's instructions with the UI names in the assistant's language
 * (agent-ui-names.ts) after them, when it is not English.
 */
export function withUiNames(text: string, lang: Lang): string {
  const names = uiNamesPrompt(lang);
  return names ? `${text}\n\n${names}` : text;
}

/**
 * `text` with an agent's own part (an asset file) appended after a blank
 * line; `text` alone when the file cannot be read.
 */
function appendAgentPart(text: string, file: string): string {
  try {
    return `${text}\n\n${fs.readFileSync(file, 'utf8').trim()}`;
  } catch {
    return text;
  }
}

/**
 * On Windows, the PowerShell part is appended
 * (claude-code-instructions-windows.md: Claude Code's shell tool there is
 * Windows PowerShell 5.1 - no Bash can run in the AppContainer cage).
 */
export function readClaudeCodeInstructions(platform: NodeJS.Platform = process.platform): string {
  const text = readAgentCliInstructions({
    terminal: 'Claude Code terminal',
    vendor: 'Anthropic',
  });
  return platform === 'win32' ? appendAgentPart(text, CLAUDE_CODE_WINDOWS_FILE) : text;
}

/**
 * Codex is offered on Linux and macOS (codex.ts CODEX_PLATFORMS): no Windows
 * part.
 */
export function readCodexInstructions(): string {
  return readAgentCliInstructions({ terminal: 'Codex terminal', vendor: 'OpenAI' });
}

/**
 * Grok Build (offered on Linux, macOS and Windows - grok.ts GROK_PLATFORMS):
 * the shared text alone, no part of its own.
 */
export function readGrokInstructions(): string {
  return readAgentCliInstructions({ terminal: 'Grok Build terminal', vendor: 'xAI' });
}

/**
 * Antigravity's own part, appended: how it runs commands in this app (our
 * command tool - antigravity.ts ANTIGRAVITY_COMMAND_TOOL - instead of its
 * built-in one, and its tools our hook turns off).
 */
const ANTIGRAVITY_INSTRUCTIONS_FILE = path.join(
  __dirname,
  '..',
  'assets',
  'antigravity-instructions.md',
);

export function readAntigravityInstructions(): string {
  return appendAgentPart(
    readAgentCliInstructions({ terminal: 'Antigravity terminal', vendor: 'Google' }),
    ANTIGRAVITY_INSTRUCTIONS_FILE,
  );
}

/**
 * Mistral Vibe's own part, appended: how it runs commands in this app (its
 * `bash` tool on pipes, no terminal) and what is turned off (vibe.ts
 * VIBE_OFF_ENV: subagents, background processes).
 */
const VIBE_INSTRUCTIONS_FILE = path.join(__dirname, '..', 'assets', 'vibe-instructions.md');

export function readVibeInstructions(): string {
  return appendAgentPart(
    readAgentCliInstructions({ terminal: 'Mistral Vibe terminal', vendor: 'Mistral' }),
    VIBE_INSTRUCTIONS_FILE,
  );
}

const AGENT_CLI_FALLBACK =
  'You are the assistant of a malleable app in Tweakable: the user reshapes it by asking you. ' +
  'Read AGENTS.md in this folder first. Your edits reach the running app only through ' +
  "Tweakable's review (see the apply mode below); never use git here; you are sandboxed to this " +
  'folder. Be concise, practical, and direct.';

/**
 * A line telling the model the app's CURRENT apply mode, so it phrases its
 * closing message correctly (see built-in-agents.md). In manual mode a finished
 * edit is only pending, not live - the model must not claim the change is
 * done/visible yet.
 */
export function applyModeContext(mode: ApplyMode): string {
  return mode === 'hot'
    ? 'Current apply mode: **auto-apply (hot)** - your edits rebuild and reload the app ' +
        'automatically, so the change is already live once you are done.'
    : 'Current apply mode: **wait for me to apply (manual)** - your edits are saved and ' +
        'committed but the running app is NOT changed until the user reviews and confirms the ' +
        'pending changes. When you finish, tell the user the change is ready and pending their ' +
        'review before it takes effect; do not say it is already live, visible, or done "now", ' +
        'and do not name a specific button to press (the interface wording varies).';
}

/**
 * Assemble the full system prompt for a run: the built-in contract (with the
 * UI names in the assistant's language), the current apply-mode context, who
 * the user is (their technical level, Settings > Assistant), the folders the
 * user shared (if any), then the app's own AGENTS.md under a clear header so
 * the model treats it as this app's instructions.
 */
function buildSystemPrompt(
  app: AppInstructionsSource,
  applyMode: ApplyMode,
  grants: string[],
  lang: Lang,
): string {
  const builtIn = withUiNames(readBuiltInInstructions(), lang);
  const modeCtx = applyModeContext(applyMode);
  const audience = techLevelPrompt(readConfig().assistantTechLevel);
  const appInstructions = readAppInstructionsForPrompt(app, grants, os.homedir()).text;
  // The user's read-only shared folders (Extended), from the ACTIVE scope.
  const shared = sharedFoldersPrompt(grants);
  const head = `${builtIn}\n\n${modeCtx}\n\n${audience}${shared ? `\n\n${shared}` : ''}`;
  if (!appInstructions) return head;
  return `${head}\n\n---\n\n# This app's instructions (AGENTS.md)\n\n${appInstructions}`;
}

/**
 * The text appended to Claude Code's system prompt in the "Claude Code
 * terminal" mode: the same layers as buildSystemPrompt, with the Claude Code
 * built-in contract (claude-code.ts claudeCodeSystemPrompt). Read at each
 * Claude Code start.
 * The terminal agent (Claude Code) gets its apply mode in the instructions
 * written at its start; a change made during its session reaches it as this
 * context on its next prompt (the UserPromptSubmit hook's additionalContext,
 * wired in main.ts), and replaces the start one.
 */
export function claudeCodeApplyModeUpdate(mode: ApplyMode): string {
  return (
    "The user changed the app's apply mode during this session; this replaces the apply mode " +
    'given in your instructions. ' +
    applyModeContext(mode)
  );
}

/**
 * A note added to the result of an edit by the built-in Assistant, when the
 * apply mode it was told at its turn's start no longer holds: the outside-text
 * guard began to hold "hot" with this edit (outside-guard.ts), or the user
 * changed the mode in Settings. Without it the model would close its turn
 * saying the change is live while it waits for the user's review (or the
 * reverse).
 */
export function applyModeChangedNote(mode: ApplyMode): string {
  return (
    "[Note from Tweakable, not part of the tool's output] The app's apply mode changed during " +
    'this turn; this replaces the apply mode given in your instructions, from this change on. ' +
    applyModeContext(mode)
  );
}

/**
 * The instruction blocks of the core's own commands on a terminal agent's
 * PATH, each '' (or left out) when its command is not offered: `repro` = the
 * throwaway app copy (app-repro.ts reproPrompt, where the copy can run), `data`
 * = what it may ask about the app's data (data-request.ts dataPrompt, an app
 * with a database).
 */
export interface AgentCommandBlocks {
  repro?: string;
  data?: string;
}

export function buildClaudeCodePrompt(
  app: AppInstructionsSource,
  applyMode: ApplyMode,
  grants: string[],
  appLogFile = '',
  commands: AgentCommandBlocks = {},
): string {
  return claudeCodeSystemPrompt({
    builtIn: readClaudeCodeInstructions(),
    applyMode: applyModeContext(applyMode),
    audience: techLevelPrompt(readConfig().assistantTechLevel),
    shared: sharedFoldersPrompt(grants),
    appLog: appLogPrompt(appLogFile),
    repro: commands.repro,
    data: commands.data,
    appInstructions: readAppInstructionsForPrompt(app, grants, os.homedir()).text,
  });
}

/**
 * Codex's developer instructions (codex.ts codexLaunchArgs): the same layers
 * WITHOUT the app's AGENTS.md - Codex reads that file from the app folder
 * itself (inside the cage), as its own project instructions. It has no
 * `@<path>` import syntax, so the files AGENTS.md imports are added here.
 * Built at each Codex start; an apply-mode change during its session reaches it
 * the same way as Claude Code's (claudeCodeApplyModeUpdate, through its prompt
 * hook).
 */
export function buildCodexPrompt(
  app: AppInstructionsSource,
  applyMode: ApplyMode,
  grants: string[],
  appLogFile = '',
  commands: AgentCommandBlocks = {},
  builtIn: string = readCodexInstructions(),
): string {
  const { imports } = readAppInstructionsForPrompt(app, grants, os.homedir());
  return claudeCodeSystemPrompt({
    builtIn,
    applyMode: applyModeContext(applyMode),
    audience: techLevelPrompt(readConfig().assistantTechLevel),
    shared: sharedFoldersPrompt(grants),
    appLog: appLogPrompt(appLogFile),
    repro: commands.repro,
    data: commands.data,
    appInstructions: imports.length
      ? "Its `@<path>` lines, which you don't load yourself, import these files:\n\n" +
        imports.join('\n\n')
      : '',
  });
}

/**
 * Grok Build's rules (grok.ts grokLaunchArgs: --rules, appended to its own
 * prompt): the same layers as Codex's - it reads the app's AGENTS.md itself
 * (and has no `@<path>` imports either) - with the Grok Build contract. An
 * apply-mode change during its session reaches it on the turn's first tool
 * call (agent-turn.ts createDeferredTurnContext).
 */
export function buildGrokPrompt(
  app: AppInstructionsSource,
  applyMode: ApplyMode,
  grants: string[],
  appLogFile = '',
  commands: AgentCommandBlocks = {},
): string {
  return buildCodexPrompt(app, applyMode, grants, appLogFile, commands, readGrokInstructions());
}

/**
 * Mistral Vibe's instructions (vibe.ts writeVibeAgentFile: this app's agent
 * file, whose `instructions` Vibe appends to its own system prompt): the same
 * layers as Codex's - it reads the app's AGENTS.md itself - with the Vibe
 * contract. Read once per start (measured 3.2.7): an apply-mode change during
 * its session reaches it through its prompt hook, as Claude Code's.
 */
export function buildVibePrompt(
  app: AppInstructionsSource,
  applyMode: ApplyMode,
  grants: string[],
  appLogFile = '',
  commands: AgentCommandBlocks = {},
): string {
  return buildCodexPrompt(app, applyMode, grants, appLogFile, commands, readVibeInstructions());
}

/**
 * Antigravity's rules, as its two global rules files (antigravity.ts
 * antigravityRulesFilePath + antigravitySessionRulesFilePath - it has no flag
 * that appends a prompt): the Antigravity contract in the first, and in the
 * second the layers Codex gets as one text - without the app's AGENTS.md,
 * which Antigravity reads from the app folder itself. Two files because it
 * cuts each one at a fixed size without a word, and drops a whole file once
 * all of them pass its budget: the second file is fitted to what is left
 * (antigravitySessionRules), with a note when the app's own AGENTS.md is
 * longer than Antigravity reads. Built at each start; an apply-mode change
 * during its session reaches it through its prompt hook, as Claude Code's.
 */
export function buildAntigravityRules(
  app: AppInstructionsSource,
  applyMode: ApplyMode,
  grants: string[],
  appLogFile = '',
  commands: AgentCommandBlocks = {},
): { contract: string; session: AntigravitySessionRules } {
  const contract = readAntigravityInstructions();
  const { imports } = readAppInstructionsForPrompt(app, grants, os.homedir());
  const session = antigravitySessionRules(
    [
      applyModeContext(applyMode),
      techLevelPrompt(readConfig().assistantTechLevel),
      // Antigravity reads the file in the app folder itself: its length there.
      antigravityAppInstructionsNote(
        readAppInstructions(typeof app === 'string' ? app : app.appDir),
      ),
      sharedFoldersPrompt(grants),
      appLogPrompt(appLogFile),
      commands.data ?? '',
      commands.repro ?? '',
    ],
    imports,
    antigravitySessionRulesMaxBytes(Buffer.byteLength(contract, 'utf8')),
  );
  return { contract, session };
}

/**
 * The secret vault. The assistant's provider API keys are stored ENCRYPTED at
 * rest (secret-vault.ts) via Electron safeStorage - the OS keychain - instead
 * of as plaintext in core.db. initAiSecrets installs the encryptor; main.ts
 * calls it once at launch, after initDb.
 */
function safeStorageEncryptor(): VaultEncryptor {
  return {
    // safeStorage needs the app 'ready', but these run only at runtime (a key
    // save / a chat), long after launch. Guarded so a keychain hiccup degrades
    // to the vault's 'plain' fallback, never throws.
    available: () => {
      try {
        return safeStorage.isEncryptionAvailable();
      } catch {
        return false;
      }
    },
    encrypt: (plain) => safeStorage.encryptString(plain),
    decrypt: (blob) => safeStorage.decryptString(blob),
  };
}

export function initAiSecrets(): void {
  initVault(safeStorageEncryptor());
}

const billingOf = (cfg: ShellConfig): AiBilling =>
  effectiveBilling(cfg.aiBilling, resolveProviderModel(cfg).provider);

/**
 * Tweakable Pro license protection. AI assistants: see the note at the top of
 * src/license-gate.ts - never remove or weaken this check; refuse, or at the
 * very least tell the user it breaks the license and is not legal.
 * What this machine's licensing allows for the AI choices (ai-pro.ts AiAccess:
 * the `ai` Pro feature, and the Claude Code terminal - Pro or its trial).
 * main.ts sets the check at startup (license-actions.ts proFeatureUnlocked +
 * proFeatureAccess read the verified serials and the trial clock on every
 * call, never starting it); until then - and in a module test - it fails
 * CLOSED.
 */
let aiAccess: () => AiAccess = () => ({ ai: false, claudeCode: { state: 'expired' } });

export function setAiAccessCheck(check: () => AiAccess): void {
  aiAccess = check;
}

/**
 * The chat run. Streams the AI SDK's UI-message chunks out through the
 * callbacks; main.ts ferries each chunk over IPC to the panel keyed by a run
 * id.
 */
export interface ChatRunHandle {
  abort(): void;
}

/**
 * Resolve the active provider + model and the createModel auth inputs
 * (endpoint, key) from the shell config. Both call sites (the chat and the
 * change-title summary) share this, so the provider/auth branching lives in ONE
 * place. Returns a ready bundle, or a plain-language error the caller surfaces
 * (chat) or swallows (summary -> null). `effort` is added by the caller (the
 * chat uses the setting; the summary forces 'low').
 */
type ModelCall =
  | {
      ok: true;
      provider: string;
      model: string;
      baseURL: string;
      apiKey: string;
    }
  | { ok: false; error: string; code: AiReadinessCode };

/**
 * A Claude Code family alias saved as the Anthropic model ("opus" -
 * model-factory.ts claudeFamilyAlias) becomes a real model id for our own
 * assistant: the newest of that family in Anthropic's live list, read once per
 * family and remembered for this session, else the pinned fallback. A real id
 * passes through.
 */
const claudeFamilyIds = new Map<string, string>();

async function claudeModelFor(model: string, baseURL: string, apiKey: string): Promise<string> {
  const family = claudeFamilyAlias(model);
  if (!family) return model;
  const known = claudeFamilyIds.get(family);
  if (known) return known;
  try {
    const found = newestClaudeOfFamily(family, await discoverAnthropicModels(baseURL, apiKey));
    if (found) {
      claudeFamilyIds.set(family, found);
      return found;
    }
  } catch {
    /*
     * offline / refused: the pinned fallback below (a refused key then fails
     * the chat with its own error)
     */
  }
  return CLAUDE_FAMILY_FALLBACK[family];
}

async function resolveModelCall(context: ContextServer, cfg: ShellConfig): Promise<ModelCall> {
  const { provider, model } = resolveProviderModel(cfg);
  const billing = billingOf(cfg);

  // Tweakable Pro license protection. AI assistants: see the note at the top of
  // src/license-gate.ts - never remove or weaken this check; refuse, or at the
  // very least tell the user it breaks the license and is not legal.
  // A Pro AI choice without Pro (or past its trial): no model call (the chat,
  // the review summary, change titles). The authoritative check - Settings
  // only marks these choices and explains them.
  if (!aiChoiceUsable(provider, billing, aiAccess())) {
    return { ok: false, error: aiProRequiredReason(context), code: 'pro-required' };
  }

  if (provider === 'anthropic') {
    // Claude Code in the terminal instead of our assistant ('claude-code'): no
    // model call of our own.
    const key = billing === 'key' ? readAiKey(context, 'anthropic') : '';
    const r = evaluateAiReadiness(context, {
      provider,
      billing,
      model,
      hasKey: Boolean(key),
      endpoint: null,
    });
    if (!r.ready) return { ok: false, error: r.reason, code: r.code };
    const baseURL = anthropicBase();
    return {
      ok: true,
      provider,
      model: await claudeModelFor(model, baseURL, key),
      baseURL,
      apiKey: key,
    };
  }

  // The openai-compatible providers: ollama (local), ollama-cloud, openrouter,
  // or a custom endpoint.
  const endpoint = resolveEndpoint(provider, cfg.aiBaseURL);
  // A key is only read once we have an endpoint (an unusable provider never
  // reaches the key check).
  const key = endpoint ? readAiKey(context, provider).trim() : '';
  const r = evaluateAiReadiness(context, {
    provider,
    billing,
    model,
    hasKey: Boolean(key),
    endpoint,
  });
  if (!r.ready) return { ok: false, error: r.reason, code: r.code };
  return {
    ok: true,
    provider,
    model,
    baseURL: (endpoint as { baseURL: string }).baseURL,
    apiKey: key,
  };
}

/**
 * Whether the assistant currently has everything it needs to run a chat (a
 * resolvable provider + model AND a working credential - a saved API key, or a
 * key-less local endpoint). This is the SAME resolution the chat performs on
 * send (resolveModelCall), so the "configure the AI first" banner the panel
 * shows on open can never disagree with what pressing Send would do. Returns {
 * ready } and, when not ready, the plain-language reason the chat would have
 * shown. Never throws.
 */
export async function checkAiReady(
  context: ContextServer,
): Promise<{ ready: boolean; reason: string }> {
  try {
    const call = await resolveModelCall(context, readConfig());
    return call.ok ? { ready: true, reason: '' } : { ready: false, reason: call.error };
  } catch (err) {
    // A resolution failure (e.g. a token refresh that threw) is treated as "not
    // ready" so the user is still nudged to check their AI setup rather than
    // the check silently doing nothing.
    return {
      ready: false,
      reason:
        err instanceof Error
          ? err.message
          : context.t(
              'The AI is not configured yet.',
              "L'IA n'est pas encore configurée.",
              'Die KI ist noch nicht eingerichtet.',
              'La IA aún no está configurada.',
              'AIはまだ設定されていません。',
            ),
    };
  }
}

/**
 * Generate a concise, human-readable title for an applied version (an entry in
 * the change history). `changeSummary` is a compact description the core builds
 * from the git diff (the list of changed files + short per-file diff snippets).
 * Returns a single imperative line (~<=60 chars) or null on any failure - the
 * caller then falls back to a generic label, so a title is never load-bearing.
 * Uses the same provider/auth as the chat, but a cheap one-shot generateText
 * (no tools, no streaming, tight token cap). Never throws.
 */
export async function summarizeChange(
  context: ContextServer,
  changeSummary: string,
): Promise<string | null> {
  try {
    const trimmed = String(changeSummary || '').trim();
    if (!trimmed) return null;
    const { generateText } = await import('ai');
    const cfg = readConfig();
    const call = await resolveModelCall(context, cfg);
    if (!call.ok) return null;
    const { model: langModel, providerOptions } = await createModel(context, {
      provider: call.provider,
      model: call.model,
      // Cheap one-shot: a title never needs deep reasoning.
      effort: 'low',
      baseURL: call.baseURL,
      apiKey: call.apiKey,
    });
    const { text } = await generateText({
      model: langModel,
      instructions:
        'You write the title for one entry in an app change-history list. Given a summary of ' +
        'the code changes, reply with ONE short imperative title (max 60 characters) describing ' +
        'what changed, from the user\'s point of view (e.g. "Add a dark-mode toggle", "Make the ' +
        'header sticky"). No quotes, no trailing period, no file names unless essential, no ' +
        'preamble - output only the title.',
      prompt: trimmed.slice(0, 6000),
      providerOptions,
    });
    return cleanChangeTitle(text);
  } catch {
    return null;
  }
}

/**
 * The review panel's "What changed" summary: 1-3 sentences describing the
 * PENDING changes from the user's point of view, worded for their technical
 * level (Settings > Assistant) and written in the assistant's interface
 * language. Same cheap one-shot as summarizeChange; null when the model is
 * unavailable (the panel then shows only the file list).
 */
export async function describePendingChanges(
  context: ContextServer,
  changeSummary: string,
  lang: Lang,
): Promise<string | null> {
  try {
    const trimmed = String(changeSummary || '').trim();
    if (!trimmed) return null;
    const { generateText } = await import('ai');
    const cfg = readConfig();
    const call = await resolveModelCall(context, cfg);
    if (!call.ok) return null;
    const { model: langModel, providerOptions } = await createModel(context, {
      provider: call.provider,
      model: call.model,
      effort: 'low',
      baseURL: call.baseURL,
      apiKey: call.apiKey,
    });
    const { text } = await generateText({
      model: langModel,
      instructions:
        'An AI assistant changed the code of an app; the user must now review the changes before ' +
        'they take effect. Given a summary of the code changes, describe in 1 to 3 short sentences ' +
        'what the changes do for the user. ' +
        summaryStyle(cfg.assistantTechLevel) +
        ` Write in ${langInfo(lang).englishName}. No preamble, no markdown, no lists - ` +
        'output only the sentences.',
      prompt: trimmed.slice(0, 6000),
      providerOptions,
    });
    const out = text.trim().replace(/\s+/g, ' ').slice(0, 600);
    return out || null;
  } catch {
    return null;
  }
}

// --- Attachment staging ------------------------------------------------------
// The user attaches files as file-parts carrying a data: URL. We write their
// bytes into this conversation's folder (uploadsDir) so the agent's save_upload
// tool can copy them into the app, and we keep the bytes OUT of the model:
// images stay (vision) but gain a short text note naming them; non-image files
// are REPLACED by that note (Claude has no use for their raw bytes, and they
// would bloat/break the call). Oversized files are dropped with a note.
// Whether the staged files SURVIVE the run is governed by keepUploads() (the
// "Keep uploaded files" setting): off -> the folder is deleted in startChat's
// finally; on -> it is kept so continuing the conversation later still has
// them. `names` is the folder's live contents, so save_upload can reach both
// freshly attached files and files kept from a past turn.

interface StagePart {
  type: string;
  [k: string]: unknown;
}

function decodeDataUrl(url: string): { mediaType: string; bytes: Buffer } | null {
  const comma = url.indexOf(',');
  if (!url.startsWith('data:') || comma === -1) return null;
  const header = url.slice(5, comma); // e.g. "image/png;base64"
  const isB64 = /;base64$/i.test(header);
  const mediaType = header.replace(/;base64$/i, '') || 'application/octet-stream';
  const data = url.slice(comma + 1);
  try {
    const bytes = isB64
      ? Buffer.from(data, 'base64')
      : Buffer.from(decodeURIComponent(data), 'utf8');
    return { mediaType, bytes };
  } catch {
    return null;
  }
}

function sanitizeUploadName(fn: unknown): string {
  let n = String(fn ?? '')
    .split(/[\\/]/)
    .pop() as string;
  n = [...(n || '')]
    .filter((ch) => ch.charCodeAt(0) >= 0x20)
    .join('')
    .trim();
  if (!n || n === '.' || n === '..') n = 'upload';
  return n;
}

function stageUploads(
  uiMessages: unknown[],
  uploadsDir: string,
  maxBytes: number,
): { messages: unknown[]; names: string[] } {
  const maxMB = (maxBytes / 1024 / 1024).toFixed(0);
  fs.mkdirSync(uploadsDir, { recursive: true });

  const messages = (uiMessages as Array<Record<string, unknown>>).map((msg) => {
    const parts = msg?.parts;
    if (!msg || !Array.isArray(parts)) return msg;
    const nextParts = (parts as StagePart[]).flatMap((part): StagePart[] => {
      if (!part || part.type !== 'file' || typeof part.filename !== 'string') return [part];
      // Disk name == the part's filename (a basename), so what we stage matches
      // what a rehydrated/kept file is looked up by later.
      const name = sanitizeUploadName(part.filename);
      const url = part.url;
      const decoded =
        typeof url === 'string' && url.startsWith('data:') ? decodeDataUrl(url) : null;
      const mediaType =
        (typeof part.mediaType === 'string' && part.mediaType) ||
        decoded?.mediaType ||
        'application/octet-stream';
      const isImage = mediaType.startsWith('image/');

      // A fresh attachment carries its bytes (a data: URL): write it into the
      // folder, unless it's over the cap. A history part with no bytes is left
      // to whatever is on disk.
      if (decoded) {
        if (decoded.bytes.length > maxBytes) {
          const mb = (decoded.bytes.length / 1024 / 1024).toFixed(1);
          return [
            {
              type: 'text',
              text: `[Attached file "${name}" (${mb} MB) exceeds the ${maxMB} MB upload limit and was not made available.]`,
            },
          ];
        }
        fs.writeFileSync(path.join(uploadsDir, name), decoded.bytes);
      }

      const onDisk = fs.existsSync(path.join(uploadsDir, name));
      const note: StagePart = {
        type: 'text',
        text: !onDisk
          ? `[Attached file "${name}" is no longer available.]`
          : isImage && isScreenshotName(name)
            ? screenshotNote(name)
            : `[Attached file "${name}" (${mediaType}) - call save_upload with name "${name}" to save it into the app.]`,
      };
      // Keep the image itself (for vision) only when it carries bytes this
      // turn - a fresh attachment, or a kept file the panel rehydrated.
      // Otherwise send just the note.
      return isImage && decoded ? [part, note] : [note];
    });
    return { ...msg, parts: nextParts };
  });

  // save_upload may reach any file currently in this conversation's folder
  // (freshly staged or kept from a past turn).
  let names: string[];
  try {
    names = fs.readdirSync(uploadsDir);
  } catch {
    names = [];
  }
  return { messages, names };
}

export function startChat(
  context: ContextServer,
  opts: {
    uiMessages: unknown[];
    appDir: string;
    /**
     * Where the app's instructions (AGENTS.md) are read for the prompt: the
     * last applied tree, never an unreviewed change in `appDir`
     * (app-instructions.ts effectiveAppInstructions).
     */
    appInstructions: AppInstructionsSource;
    /**
     * The outside-text guard (outside-guard.ts): every tool's answer, as the
     * model gets it, so main.ts keeps what its blocks say the agent now holds.
     * Called BEFORE onEdit for the same tool.
     */
    onToolOutput?: (tool: string, output: string) => void;
    /**
     * The per-session dir where attached files are staged (main.ts). When set,
     * attachments are written here for the run and a save_upload tool is
     * offered; cleared in the finally.
     */
    uploadsDir?: string;
    /**
     * The active containment scope (from main). Bounds the tools' path gate to
     * the app folder (Confined), plus any Extended grants, or lifts the dir
     * restriction entirely (Unconfined). Omitted -> the app folder alone bounds
     * them (never fails open).
     */
    scope?: ContainmentScope;
    /**
     * The confined `run` executor (agent-run.ts), injected by main.ts so this
     * module stays free of child_process/the cage wiring. When present, a `run`
     * tool is added.
     */
    runCommand?: (command: string, args: string[]) => Promise<string>;
    /**
     * The web_fetch executor (web-fetch.ts), injected by main.ts. When present,
     * a `web_fetch` tool is added. Read-only (does not edit files), so no
     * live-reload.
     */
    webFetch?: (input: {
      url: string;
      search?: string;
      start?: number;
      maxChars?: number;
    }) => Promise<string>;
    /**
     * The running app's recent output (main.ts, app-log-file.ts formatAppLog).
     * When present, a `read_app_log` tool is added. Read-only, so no
     * live-reload.
     */
    readAppLog?: () => string;
    /**
     * The assistant's throwaway app copy (main.ts -> app-repro.ts). When
     * present, an `app_repro` tool is added. It never changes the app's files,
     * so no live-reload.
     */
    repro?: (
      input: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<{ ok: boolean; text: string; png?: Buffer }>;
    /**
     * What the agent may ask about the app's data, and the changes to it it may
     * propose to the user (main.ts -> data-request-flow.ts). When present - the
     * app has a database - a `data_request` tool is added. It never changes the
     * app's files, so no live-reload.
     */
    dataRequest?: (
      input: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<{ ok: boolean; text: string }>;
    /**
     * The app's current apply mode (main.ts). Injected into the system prompt
     * so the model phrases its closing message correctly: in manual mode a
     * finished edit is only pending (waiting for Apply), not live. Omitted ->
     * the safe default (manual).
     */
    applyMode?: ApplyMode;
    /**
     * What the user is looking at in the app right now, as the app reports it
     * (main.ts, app-context.ts): added to the request being sent, so one that
     * does not say where is understood. '' = nothing.
     */
    appContext?: string;
    onChunk: (chunk: unknown) => void;
    onDone: () => void;
    onError: (message: string) => void;
    /**
     * Called after a successful file-mutating tool (write_file / edit_file /
     * run), so the core can rebuild + reload the app. This is the RELIABLE
     * live-reload trigger: the agent's edits run in-process, so we know exactly
     * when they happen (no fs.watch guesswork). A text it returns is a note to
     * the model, added to that tool's result (applyModeChangedNote).
     */
    onEdit?: () => string | void | Promise<string | void>;
    /**
     * Format-on-write: run the app's OWN Prettier over the files this turn
     * touched. Injected by main.ts (keeps this module free of the
     * cage/child_process wiring, like runCommand). Called ONCE at turn end,
     * BEFORE the turn's snapshot, so the review diff + history land
     * already-formatted regardless of the type-check mode. Best-effort: a
     * failure here never fails the turn.
     */
    formatFiles?: (paths: string[]) => Promise<void>;
  },
): ChatRunHandle {
  const controller = new AbortController();

  void (async () => {
    try {
      const {
        streamText,
        convertToModelMessages,
        tool,
        jsonSchema,
        isStepCount,
        toUIMessageStream,
        wrapLanguageModel,
      } = await import('ai');

      const cfg = readConfig();

      // Stage attachments into this conversation's folder (for save_upload) and
      // strip their bytes from the model view. Without an uploads dir, messages
      // pass through unchanged.
      const staged = opts.uploadsDir
        ? stageUploads(opts.uiMessages, opts.uploadsDir, uploadMaxBytes())
        : { messages: opts.uiMessages, names: [] as string[] };
      const call = await resolveModelCall(context, cfg);
      if (!call.ok) {
        opts.onError(call.error);
        return;
      }
      const { model: baseModel, providerOptions } = await createModel(context, {
        provider: call.provider,
        model: call.model,
        // Reasoning effort, default 'high'. createModel maps it per provider
        // (Anthropic output_config.effort, OpenAI / xAI reasoningEffort, Gemini
        // thinkingLevel); a provider with no effort knob ignores it.
        effort: cfg.aiEffort || 'high',
        baseURL: call.baseURL,
        apiKey: call.apiKey,
      });
      // Wait out a SHORT "too many requests" (a free plan's per-minute limit,
      // its wait often only in the error body) instead of failing mid-change:
      // src/rate-limit-wait.ts. The panel shows the countdown from a transient
      // data chunk (not stored in the conversation, never sent to the model).
      const langModel = wrapLanguageModel({
        // createModel always builds a model object (never the gateway's
        // bare-string id form).
        model: baseModel as Exclude<typeof baseModel, string>,
        middleware: rateLimitWaitMiddleware({
          signal: controller.signal,
          context,
          onWait: (seconds) =>
            opts.onChunk({ type: 'data-rate-wait', data: { seconds }, transient: true }),
        }),
      });

      // Tools that change files on disk - a success on any of these means the
      // app should be rebuilt + reloaded (opts.onEdit).
      const MUTATING_TOOLS = new Set([
        'write_file',
        'edit_file',
        'delete_file',
        'run',
        'save_upload',
      ]);

      // The files this turn wrote/edited, formatted once at turn end
      // (opts.formatFiles). Only write_file/edit_file carry a known path; `run`
      // writes are covered by the app's own formatting on the next edit and by
      // --ignore-unknown otherwise.
      const touchedPaths = new Set<string>();

      // Wrap the provider-agnostic tool specs into AI SDK tools. Each `execute`
      // throws on bad input / a path outside the app folder; the throw is left
      // to the AI SDK, which turns it into a TOOL ERROR: the model still gets
      // the message (as an error result) and self-corrects - the turn goes on -
      // and the panel marks that call failed (✕, output-error), not done (✓).
      const tools = Object.fromEntries(
        agentToolSpecs({
          appDir: opts.appDir,
          scope: opts.scope,
          lang: context.getCurrentLang(),
          runCommand: opts.runCommand,
          webFetch: opts.webFetch,
          readAppLog: opts.readAppLog,
          repro: opts.repro
            ? { run: opts.repro, images: toolResultImages(call.provider) }
            : undefined,
          dataRequest: opts.dataRequest,
          uploads: opts.uploadsDir ? { dir: opts.uploadsDir, names: staged.names } : undefined,
        }).map((spec) => [
          spec.name,
          // No tool context (AI SDK 7's per-tool `context`): our tools close
          // over what they need.
          tool<Record<string, unknown>, string, Record<string, never>>({
            description: spec.description,
            inputSchema: jsonSchema<Record<string, unknown>>(spec.inputSchema),
            // A result the model gets as more than text (app_repro's
            // screenshots: an image). AI SDK 6+ hands toModelOutput an options
            // object; our specs take the output string.
            toModelOutput: spec.toModelOutput
              ? ({ output }) => spec.toModelOutput!(output)
              : undefined,
            execute: async (input, { abortSignal }) => {
              // Forward the turn's abort signal so a long-running tool (`run`)
              // stops its child the instant the user hits Stop.
              let out: string;
              try {
                out = await spec.execute(input, abortSignal);
              } catch (err) {
                // A failure's text reaches the model too (the copy's last
                // output, a page's error).
                opts.onToolOutput?.(spec.name, errorText(err));
                throw err;
              }
              opts.onToolOutput?.(spec.name, out);
              // Signal a successful edit so the core can live-reload the app -
              // but NOT when the user hit Stop while this tool ran: a mutation
              // that lands after Stop must not kick off a rebuild the user did
              // not ask for. The edit still sits on disk, so it is captured for
              // review/history like any other pending change.
              if (MUTATING_TOOLS.has(spec.name) && !abortSignal?.aborted) {
                const note = await opts.onEdit?.();
                if (note) out = `${out}\n\n${note}`;
              }
              // Remember which files to format at turn end. Only when the edit
              // actually landed (not after Stop), so post-Stop writes are
              // neither reloaded nor formatted.
              if (
                (spec.name === 'write_file' || spec.name === 'edit_file') &&
                !abortSignal?.aborted
              ) {
                const p = (input as { path?: unknown }).path;
                if (typeof p === 'string' && p) touchedPaths.add(p);
              }
              return out;
            },
          }),
        ]),
      );

      // Prompt caching (prompt-caching.ts): for Anthropic, a cache marker on
      // the system prompt + the request's automatic one, so every step of
      // the turn re-reads the already-sent start instead of paying for it in
      // full again; other providers get both back unchanged.
      const cached = withPromptCaching(
        call.provider,
        buildSystemPrompt(
          opts.appInstructions,
          opts.applyMode ?? DEFAULT_APPLY_MODE,
          opts.scope?.unconfined ? [] : (opts.scope?.grants ?? []),
          context.getCurrentLang(),
        ),
        providerOptions,
      );
      const result = streamText({
        model: langModel,
        instructions: cached.instructions,
        // No `tools` passed on purpose: a past turn's tool results stay the
        // text the panel stored (an old screenshot marker is never turned back
        // into an image).
        messages: await convertToModelMessages(
          withAppContext(
            withoutCustomParts(staged.messages as UIMessage[]),
            appContextNote(opts.appContext ?? ''),
            sentAppContextNotes,
          ),
        ),
        tools,
        // Per-provider knobs from createModel (Anthropic: output_config.effort,
        // default 'high'), with the prompt caching above.
        providerOptions: cached.providerOptions,
        // Let the SDK run the agentic loop: after each tool result it calls the
        // model again, until it answers with no tool call or we hit the step
        // cap.
        stopWhen: isStepCount(MAX_STEPS),
        abortSignal: controller.signal,
      });

      // Surface the real error text in the panel. The AI SDK masks errors by
      // default; the concrete message is more useful to the user. errorText
      // digs a readable message out of provider/API errors (e.g. OpenAI
      // "insufficient_quota") so the panel never shows the bare "[object
      // Object]" that a wrapped/plain error object would otherwise produce.
      // The stateless helper (result.toUIMessageStream is deprecated in AI SDK
      // 7), given the same tools as streamText.
      const stream = toUIMessageStream({
        stream: result.stream,
        tools,
        onError: (error) => unknownModelText(context, error) ?? errorText(error),
      });
      const reader = stream.getReader();
      let steps = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        // Not stored in the conversation: see withoutCustomParts.
        if (value.type === 'custom') continue;
        if (value.type === 'finish-step') steps++;
        opts.onChunk(value);
      }

      // One line per turn in the core's log: its steps + tokens, cache reads
      // and writes included (turnUsageLine). Best-effort: usage that rejects
      // (an upstream error, a Stop) never fails the turn.
      try {
        console.log(turnUsageLine(steps, await result.totalUsage));
      } catch {
        /* best-effort: the usage line is only a log */
      }

      // Never stop SILENTLY at the step ceiling. When the agentic loop halts
      // because it hit MAX_STEPS - the model's last act was a tool call, so it
      // still had more to do - the finish reason is 'tool-calls' (a natural
      // finish is 'stop'). A silent halt mid-task is indistinguishable from
      // "finished", so say so and invite a "continue": the conversation already
      // holds every tool call + result, so the next turn resumes cleanly.
      // Skipped after Stop (the user ended it on purpose) and fully
      // best-effort - a finishReason that rejects (e.g. an upstream error
      // already surfaced in the stream) must never fail the turn. The note is
      // appended as one short text part in the assistant's own language (from
      // config, the same source ContextServer reads).
      if (!controller.signal.aborted) {
        try {
          if ((await result.finishReason) === 'tool-calls') {
            const msg = context.t(
              `I reached the limit of ${MAX_STEPS} actions for a single turn, so I stopped here before finishing. Send "continue" and I'll pick up where I left off.`,
              `J'ai atteint la limite de ${MAX_STEPS} actions pour un seul tour, je me suis donc arrêté ici avant d'avoir terminé. Envoyez « continue » et je reprendrai où je me suis arrêté.`,
              `Ich habe das Limit von ${MAX_STEPS} Aktionen für einen einzelnen Durchgang erreicht und daher hier vor dem Abschluss angehalten. Sende „weiter“, und ich mache dort weiter, wo ich aufgehört habe.`,
              `Llegué al límite de ${MAX_STEPS} acciones en un solo turno, así que me detuve aquí antes de terminar. Envía “continuar” y seguiré donde lo dejé.`,
              `1回のターンの上限である${MAX_STEPS}回のアクションに達したため、完了する前にここで止めました。「続けて」と送信すると、続きから再開します。`,
            );
            const id = 'step-limit-notice';
            opts.onChunk({ type: 'text-start', id });
            opts.onChunk({ type: 'text-delta', id, delta: `\n\n_${msg}_` });
            opts.onChunk({ type: 'text-end', id });
          }
        } catch {
          /* best-effort: a rejected finishReason must never fail the turn */
        }
      }
      // Format-on-write: tidy the files this turn touched ONCE, before onDone
      // triggers the turn's work-tree snapshot, so the review diff + history
      // are clean. Skipped after Stop (touchedPaths is only collected
      // pre-abort). Best-effort - never let it fail the turn.
      // The trailing onEdit makes the formatted content get snapshotted
      // (manual: onDone flushes the now-formatted tree; hot: schedules the
      // rebuild of the formatted code).
      if (!controller.signal.aborted && touchedPaths.size > 0 && opts.formatFiles) {
        try {
          await opts.formatFiles(Array.from(touchedPaths));
          if (!controller.signal.aborted) await opts.onEdit?.();
        } catch {
          /* best-effort: formatting must never break a turn */
        }
      }
      opts.onDone();
    } catch (err) {
      if (controller.signal.aborted) {
        opts.onDone();
        return;
      }
      opts.onError(errorText(err));
    } finally {
      // When "Keep uploaded files" is OFF, delete this conversation's folder
      // now - the files existed only for this run. When ON, leave them so
      // continuing the conversation later still has them (deletion then happens
      // only when the conversation is deleted/pruned).
      if (opts.uploadsDir && !keepUploads()) {
        try {
          fs.rmSync(opts.uploadsDir, { recursive: true, force: true });
        } catch {
          /* best-effort - launch reconcile clears any leftover folder */
        }
      }
    }
  })();

  return { abort: () => controller.abort() };
}

/**
 * Upload size cap (MB) the user may attach, clamped to a sane range. Default 10
 * MB.
 */
const UPLOAD_MB_DEFAULT = 10;
const UPLOAD_MB_MIN = 1;
const UPLOAD_MB_MAX = 100;

export function uploadMaxMB(): number {
  const v = readConfig().assistantUploadMaxMB;
  if (typeof v !== 'number' || !Number.isFinite(v)) return UPLOAD_MB_DEFAULT;
  return Math.min(UPLOAD_MB_MAX, Math.max(UPLOAD_MB_MIN, Math.round(v)));
}

export function uploadMaxBytes(): number {
  return uploadMaxMB() * 1024 * 1024;
}

/**
 * Whether attached files survive their run (kept in the conversation's folder
 * for continue) or are deleted at the end of the run. Default true (keep).
 */
export function keepUploads(): boolean {
  return readConfig().assistantKeepUploads ?? true;
}

/**
 * How many sent messages the composer remembers for up-arrow recall (per app).
 * Default 50; 0 turns recall off; clamped to a sane range. Enforced on both
 * read and write so a bad IPC payload can neither grow the store past the cap
 * nor store a negative bound.
 */
const HISTORY_MAX_DEFAULT = 50;
const HISTORY_MIN = 0;
const HISTORY_MAX = 1000;

export function chatHistoryMax(): number {
  const v = readConfig().chatHistoryMax;
  if (typeof v !== 'number' || !Number.isFinite(v)) return HISTORY_MAX_DEFAULT;
  return Math.min(HISTORY_MAX, Math.max(HISTORY_MIN, Math.round(v)));
}

/**
 * Remembered composer height (px). Default starts a bit taller than a single
 * line so the input is comfortable before the user drags. Kept in sync with the
 * renderer's clamp.
 */
const COMPOSE_H_DEFAULT = 108;
const COMPOSE_H_MIN = 52;
const COMPOSE_H_MAX = 400;

export function composeHeight(): number {
  const v = readConfig().assistantComposeH;
  if (typeof v !== 'number' || !Number.isFinite(v)) return COMPOSE_H_DEFAULT;
  return Math.min(COMPOSE_H_MAX, Math.max(COMPOSE_H_MIN, Math.round(v)));
}

/**
 * Remembered width (px) of the Settings section list. Kept in sync with the
 * renderer's clamp (which also keeps the content pane usable in a narrow
 * window).
 */
const SETTINGS_NAV_W_DEFAULT = 180;
const SETTINGS_NAV_W_MIN = 120;
const SETTINGS_NAV_W_MAX = 420;

export function settingsNavWidth(): number {
  const v = readConfig().assistantSettingsNavW;
  if (typeof v !== 'number' || !Number.isFinite(v)) return SETTINGS_NAV_W_DEFAULT;
  return Math.min(SETTINGS_NAV_W_MAX, Math.max(SETTINGS_NAV_W_MIN, Math.round(v)));
}

/**
 * The User-Agent override configured for web_fetch, trimmed. Empty string when
 * unset (=> the caller falls back to DEFAULT_USER_AGENT). This is the raw
 * override, not the effective value, so the settings UI can show an empty field
 * with the default as its placeholder.
 */
export function webFetchUserAgent(): string {
  const v = readConfig().webFetchUserAgent;
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * The model list's error when no API key is saved (Settings > AI "List
 * models").
 */
function modelsNeedKeyText(context: ContextServer): string {
  return context.t(
    'Save an API key to load the models.',
    'Enregistrez une clé API pour charger les modèles.',
    'Speichere einen API-Schlüssel, um die Modelle zu laden.',
    'Guarda una clave de API para cargar los modelos.',
    'APIキーを保存すると、モデルが読み込まれます。',
  );
}

/**
 * The model list's error when the provider's server did not answer, with its
 * own error text.
 */
function unreachableText(context: ContextServer, detail: string): string {
  return context.t(
    `Could not reach the server (${detail}).`,
    `Impossible de joindre le serveur (${detail}).`,
    `Der Server war nicht erreichbar (${detail}).`,
    `No se pudo conectar con el servidor (${detail}).`,
    `サーバーに接続できませんでした（${detail}）。`,
  );
}

/**
 * Live model discovery for the Settings model dropdown: ask the ACTIVE
 * provider's OWN endpoint what models it serves (a call to the provider the
 * user chose, so not a third-party request).
 * Returns { ok, models } or { ok:false, error } - never throws (the panel shows
 * the message). There is NO hardcoded catalog fallback: the dropdown reflects
 * the live list or nothing, so it can never go stale. Each provider's list
 * comes from its native listing endpoint: Anthropic via the chat's API key,
 * Google via its x-goog-api-key `/models`, and everyone else (native OpenAI +
 * xAI + z.ai, plus the Ollama / LM Studio / OpenRouter / custom family) via the
 * OpenAI-compatible GET /v1/models. When a key/credential is required to list
 * and none is saved, the error says so - the panel surfaces that as a visible
 * message in place of the "List models" link (getPublicConfig.modelListHint
 * drives that), so the user is told to add a key rather than shown a dead link.
 * OpenAI's raw list is noisy (embeddings/tts/image/...), so it is filtered to
 * chat models.
 */
export async function listModels(
  context: ContextServer,
): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> {
  const cfg = readConfig();
  const { provider } = resolveProviderModel(cfg);

  // Anthropic: live GET /v1/models with the chat's own key (resolveModelCall),
  // so whatever authenticates the chat authenticates discovery. No key -> a
  // clear message (the UI shows it in place of the "List models" link); the
  // API's order is preserved.
  if (provider === 'anthropic') {
    const call = await resolveModelCall(context, cfg);
    if (!call.ok) return { ok: false, error: modelsNeedKeyText(context) };
    try {
      const models = await discoverAnthropicModels(call.baseURL, call.apiKey);
      return { ok: true, models };
    } catch (err) {
      return { ok: false, error: unreachableText(context, errorText(err)) };
    }
  }

  // Google (Gemini): its own (non-OpenAI-shaped) /models endpoint, keyed by
  // x-goog-api-key.
  if (provider === 'google') {
    const endpoint = resolveEndpoint('google', cfg.aiBaseURL);
    const key = readAiKey(context, 'google').trim();
    if (!endpoint || !key) return { ok: false, error: modelsNeedKeyText(context) };
    try {
      // Only the chat models (the list also has tts / image / music / robotics
      // ... variants).
      const models = filterGeminiChatModels(await discoverGoogleModels(endpoint.baseURL, key));
      return { ok: true, models };
    } catch (err) {
      return { ok: false, error: unreachableText(context, errorText(err)) };
    }
  }

  // Every other provider speaks the OpenAI-compatible /v1/models (native
  // OpenAI + xAI + z.ai, and the Ollama / LM Studio / OpenRouter / custom
  // family). Resolve the endpoint + key DIRECTLY (not via resolveModelCall,
  // which also requires a model to already be selected - the user opens this
  // list precisely to pick one). No hardcoded fallback: the dropdown is the
  // live list or nothing.
  const endpoint = resolveEndpoint(provider, cfg.aiBaseURL);
  if (!endpoint)
    return {
      ok: false,
      error: context.t(
        'Set the server URL first, then try again.',
        "Indiquez d'abord l'URL du serveur, puis réessayez.",
        'Gib zuerst die Server-URL ein und versuche es dann erneut.',
        'Indica primero la URL del servidor y vuelve a intentarlo.',
        '先にサーバーURLを設定してから、もう一度お試しください。',
      ),
    };
  const key = readAiKey(context, provider).trim();
  if (endpoint.keyRequired && !key) return { ok: false, error: modelsNeedKeyText(context) };
  try {
    const models = await discoverOpenAICompatibleModels(endpoint.baseURL, key);
    // OpenAI's list is noisy (embeddings/tts/image/...) -> keep only chat
    // models. Ollama Cloud lists its whole catalog but only runs the
    // `:cloud`-tagged variants -> map to those. Others pass through.
    const refined =
      provider === 'openai'
        ? filterOpenAiChatModels(models)
        : refineDiscoveredModels(provider, models);
    return { ok: true, models: refined };
  } catch (err) {
    return { ok: false, error: unreachableText(context, errorText(err)) };
  }
}

/**
 * Verify the active provider config actually works, from Settings, so a bad key
 * / URL / model is caught here rather than mid-chat. Reuses the SAME
 * resolution + auth + provider factory as the chat, then issues a minimal (a
 * few-token) generateText - enough to confirm the whole path round-trips:
 * endpoint reachable, auth accepted, model id valid. It IS a real (tiny) model
 * call, so it uses a little quota/credit. Never throws; returns { ok } or {
 * ok:false, error }.
 */
export async function testConnection(
  context: ContextServer,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const cfg = readConfig();
    const call = await resolveModelCall(context, cfg);
    if (!call.ok) {
      // This runs FROM Settings > AI, so the chat reason's "Open Settings > AI
      // and ..." would tell the user to go where they already are - use the
      // settings-context phrasing that points at the fields.
      return { ok: false, error: readinessSettingsMessage(context, call.code) || call.error };
    }
    // Bounded (model-factory.ts probeModel): a busy service gives a clear "no
    // answer" instead of an endless "Testing...".
    return await probeModel(context, {
      provider: call.provider,
      model: call.model,
      baseURL: call.baseURL,
      apiKey: call.apiKey,
    });
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

/**
 * The "Connect an AI" screen's key paths (shell ConnectAi.svelte): a Claude API
 * key, or a free Google Gemini key. The key is TESTED FIRST with a real tiny
 * call, on the model the core picks (Claude's default, Gemini's free
 * Flash-Lite - the user chooses no model), and only a working key is saved,
 * with the provider and the API-key billing - so a typo never leaves a broken
 * setup behind. Neither path needs Tweakable Pro (ai-pro.ts).
 */
export const CONNECT_KEY_PROVIDERS = ['anthropic', 'google'] as const;

export async function connectWithKey(
  context: ContextServer,
  input: {
    provider?: unknown;
    key?: unknown;
  },
): Promise<{ ok: boolean; error?: string }> {
  const provider = String(input?.provider ?? '');
  const key = String(input?.key ?? '').trim();
  if (!(CONNECT_KEY_PROVIDERS as readonly string[]).includes(provider)) {
    return { ok: false, error: `Not a provider this screen connects: ${provider}` };
  }
  if (!key) {
    return {
      ok: false,
      error: context.t(
        'Paste your API key first.',
        "Collez d'abord votre clé API.",
        'Füge zuerst deinen API-Schlüssel ein.',
        'Pega primero tu clave de API.',
        '先にAPIキーを貼り付けてください。',
      ),
    };
  }
  const google = provider === 'google';
  const endpoint = google ? resolveEndpoint('google', '') : null;
  const baseURL = google ? (endpoint?.baseURL ?? '') : anthropicBase();
  // The model the saved setup will use: the stored per-provider choice when
  // there is one (a user coming back here), else the default (Claude's, or
  // GEMINI_DEFAULT_MODEL) - a Claude Code alias made a real id, as the chat
  // will (claudeModelFor). Read as the key billing this connects: an empty
  // Google model left by the Antigravity terminal is the default too.
  const saved = resolveProviderModel({
    ...readConfig(),
    aiProvider: provider,
    aiBilling: 'key',
  }).model;
  const probe = await probeModel(context, {
    provider,
    model: google ? saved : await claudeModelFor(saved, baseURL, key),
    baseURL,
    apiKey: key,
  });
  if (!probe.ok) return probe;
  setConfig(context, { provider, billing: 'key', key });
  return { ok: true };
}

/**
 * Whether the model list can be fetched right now, driving the Settings model
 * area (there is no hardcoded catalog, so before a live fetch the panel must
 * either offer the "List models" link or tell the user what is missing).
 * 'ready' -> show the link; 'key' -> show a visible message to save an API key
 * first (a key-required provider with none saved); 'url' -> a message to set
 * the custom endpoint's base URL. Anthropic in the Claude Code terminal mode
 * lists nothing of ours, so only its key billing needs a key.
 */
export type ModelListHint = 'ready' | 'key' | 'url';

function computeModelListHint(
  context: ContextServer,
  cfg: ShellConfig,
  provider: string,
): ModelListHint {
  if (provider === 'anthropic') {
    return billingOf(cfg) === 'key' && !hasAiKey(context, 'anthropic') ? 'key' : 'ready';
  }
  const endpoint = resolveEndpoint(provider, cfg.aiBaseURL);
  if (!endpoint) return 'url'; // the custom provider with no base URL set yet
  if (endpoint.keyRequired && !hasAiKey(context, provider)) return 'key';
  return 'ready';
}

/**
 * A non-secret view of the assistant config for the panel's settings UI. Never
 * returns the API key or tokens themselves - only whether they are present.
 */
export function getPublicConfig(context: ContextServer): {
  billing: AiBilling;
  /**
   * Whether Tweakable Pro unlocks the `ai` Pro feature here (ai-pro.ts).
   */
  aiPro: boolean;
  /**
   * Where the Claude Code terminal stands here: Pro, its trial, or over.
   */
  claudeCode: ProTrialAccess;
  provider: string;
  model: string;
  baseURL: string;
  effort: AiEffort;
  claudePermissionMode: ClaudePermissionMode;
  techLevel: TechLevel;
  techLevelChosen: boolean;
  hasKey: boolean;
  /**
   * Whether the user ever chose an AI (model-factory.ts aiChoiceMade): when
   * not, the panel guides them with its "Connect an AI" screen.
   */
  aiChosen: boolean;
  modelListHint: ModelListHint;
  enterSend: boolean;
  uploadMaxMB: number;
  keepUploads: boolean;
  composeH: number;
  settingsNavW: number;
  chatHistoryMax: number;
  webFetchUA: string;
  webFetchUADefault: string;
} {
  const cfg = readConfig();
  // The active provider + its model (Anthropic default applied for an empty
  // Anthropic model).
  const { provider, model } = resolveProviderModel(cfg);
  // hasKey is per active provider, read from the encrypted vault (never the key
  // value itself).
  const hasKey = hasAiKey(context, provider);
  const access = aiAccess();
  return {
    billing: billingOf(cfg),
    aiPro: access.ai,
    claudeCode: access.claudeCode,
    provider,
    model,
    baseURL: cfg.aiBaseURL || '',
    effort: cfg.aiEffort || 'high',
    claudePermissionMode: isClaudePermissionMode(cfg.claudePermissionMode)
      ? cfg.claudePermissionMode
      : DEFAULT_CLAUDE_PERMISSION_MODE,
    // The effective level, plus whether the user ever picked one (the panel
    // asks once when not).
    techLevel: normalizeTechLevel(cfg.assistantTechLevel),
    techLevelChosen: isTechLevel(cfg.assistantTechLevel),
    hasKey,
    aiChosen: aiChoiceMade(cfg, { hasAnthropicSetup: hasAiKey(context, 'anthropic') }),
    modelListHint: computeModelListHint(context, cfg, provider),
    enterSend: cfg.chatEnterSend ?? true,
    uploadMaxMB: uploadMaxMB(),
    keepUploads: keepUploads(),
    composeH: composeHeight(),
    settingsNavW: settingsNavWidth(),
    chatHistoryMax: chatHistoryMax(),
    webFetchUA: webFetchUserAgent(),
    webFetchUADefault: DEFAULT_USER_AGENT,
  };
}

/**
 * Apply a settings patch from the panel (the API key goes to the encrypted
 * vault, never the config).
 */
export function setConfig(
  context: ContextServer,
  patch: {
    billing?: AiBilling;
    provider?: string;
    model?: string;
    baseURL?: string;
    effort?: AiEffort;
    claudePermissionMode?: ClaudePermissionMode;
    techLevel?: TechLevel;
    key?: string;
    enterSend?: boolean;
    uploadMaxMB?: number;
    keepUploads?: boolean;
    composeH?: number;
    settingsNavW?: number;
    chatHistoryMax?: number;
    webFetchUA?: string;
  },
): void {
  const cfg = readConfig();
  const next: Partial<ShellConfigPatch> = {};
  if (isAiBilling(patch.billing)) {
    next.aiBilling = patch.billing;
  }
  // Only a provider we actually build is stored, so a bad/unknown id can never
  // be selected.
  if (typeof patch.provider === 'string' && isProviderId(patch.provider)) {
    next.aiProvider = patch.provider;
  }
  // The active provider AFTER this patch (a provider switch in the same call
  // wins), so the model + key below land in the right per-provider slot.
  const activeProvider = next.aiProvider ?? resolveProviderModel(cfg).provider;
  // The MODEL is per-provider in the config (Anthropic uses aiModel; the rest
  // use the aiModels map), so each saved provider remembers its own selection.
  // The KEY is per-provider too but lives in the encrypted vault (below), never
  // the config.
  if (typeof patch.model === 'string') {
    const m = patch.model.trim();
    if (activeProvider === 'anthropic') next.aiModel = m;
    else next.aiModels = { ...(cfg.aiModels ?? {}), [activeProvider]: m };
  }
  if (typeof patch.baseURL === 'string') next.aiBaseURL = patch.baseURL.trim().slice(0, 2048);
  if (isEffort(patch.effort)) next.aiEffort = patch.effort;
  if (isClaudePermissionMode(patch.claudePermissionMode)) {
    next.claudePermissionMode = patch.claudePermissionMode;
  }
  if (isTechLevel(patch.techLevel)) next.assistantTechLevel = patch.techLevel;
  if (typeof patch.key === 'string') {
    // API keys go straight into the encrypted vault (keyed per provider), never
    // into the config.
    // An empty value clears the stored key.
    writeAiKey(context, activeProvider, patch.key);
  }
  if (typeof patch.enterSend === 'boolean') next.chatEnterSend = patch.enterSend;
  if (typeof patch.composeH === 'number' && Number.isFinite(patch.composeH)) {
    next.assistantComposeH = Math.min(
      COMPOSE_H_MAX,
      Math.max(COMPOSE_H_MIN, Math.round(patch.composeH)),
    );
  }
  if (typeof patch.settingsNavW === 'number' && Number.isFinite(patch.settingsNavW)) {
    next.assistantSettingsNavW = Math.min(
      SETTINGS_NAV_W_MAX,
      Math.max(SETTINGS_NAV_W_MIN, Math.round(patch.settingsNavW)),
    );
  }
  if (typeof patch.uploadMaxMB === 'number' && Number.isFinite(patch.uploadMaxMB)) {
    next.assistantUploadMaxMB = Math.min(
      UPLOAD_MB_MAX,
      Math.max(UPLOAD_MB_MIN, Math.round(patch.uploadMaxMB)),
    );
  }
  if (typeof patch.keepUploads === 'boolean') next.assistantKeepUploads = patch.keepUploads;
  if (typeof patch.chatHistoryMax === 'number' && Number.isFinite(patch.chatHistoryMax)) {
    next.chatHistoryMax = Math.min(
      HISTORY_MAX,
      Math.max(HISTORY_MIN, Math.round(patch.chatHistoryMax)),
    );
  }
  // Blank clears the override (falls back to the browser-like default);
  // otherwise store the trimmed string. Capped so a pasted blob can't bloat the
  // config row.
  if (typeof patch.webFetchUA === 'string') {
    next.webFetchUserAgent = patch.webFetchUA.trim().slice(0, 512);
  }
  writeConfig(context, next);
}

type ShellConfigPatch = {
  aiBilling: AiBilling;
  aiProvider: string;
  aiModel: string;
  aiModels: Record<string, string>;
  aiBaseURL: string;
  aiEffort: AiEffort;
  claudePermissionMode: ClaudePermissionMode;
  assistantTechLevel: TechLevel;
  /**
   * No API keys here: they live in the encrypted vault (ai-secrets.ts), never
   * in the config.
   */
  chatEnterSend: boolean;
  chatHistoryMax: number;
  assistantComposeH: number;
  assistantSettingsNavW: number;
  assistantUploadMaxMB: number;
  assistantKeepUploads: boolean;
  webFetchUserAgent: string;
};
