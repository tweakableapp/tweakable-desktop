// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// vibe.ts - a Tweakable-managed private copy of Mistral's UNMODIFIED Vibe CLI
// for the terminal panel (the same pattern as Claude Code, claude-code.ts,
// Codex, Grok Build and Antigravity, antigravity.ts). The user signs in to
// their OWN Mistral account (the Free plan, or Vibe Pro / Team) through
// Vibe's own flow; the core never reads, stores or forwards that login.
//
// Mistral ships no standalone build of the interactive CLI (its own install is
// a Python package through `uv`). Its GitHub releases carry two standalone
// (PyInstaller) programs per platform that work as a pair, measured with
// 3.2.7: the Rust terminal UI `vibe-rs`, found inside the `vibe-acp` archive,
// and the Python back end `vibe-app-server` it talks to (VIBE_APP_SERVER_BIN).
//
// What this module owns (the download is vibe-install.ts, the hook program
// claude-hook.ts, the update channel vibe-updates.ts, the self-test
// vibe-check.ts):
//   - the PINNED version (vibe-pin.ts, re-exported here: both archives per
//     platform, exact URL + SHA-512) installed into
//     <dataRoot>/tools/vibe/<version>/ - never on PATH, launched by absolute
//     path;
//   - its OWN home, <dataRoot>/vibe-home/ (VIBE_HOME): its config, login,
//     sessions and logs - the user's own ~/.vibe is never read or touched;
//   - its off switches as env vars (VIBE_<KEY> overrides a config key);
//   - its launch flags and its cage scope per platform;
//   - our hooks in its hooks.toml, what their events mean for a turn
//     (vibeForwardedEvent) and our answer for each
//     of its tools (vibeToolDecision);
//   - the device-code page of its sign-in the core may open (isVibeDeviceUrl).
//==============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TurnSignal } from './agent-turn';
import type { ContainmentScope } from './containment';
import {
  agentCageEnv,
  fileOrNull,
  linuxAgentCageScope,
  macAgentCageScope,
  plainHttpsUrl,
  tomlString,
  winAgentCageScope,
  withVendorHosts,
} from './agent-cli';
import { isAgentReleaseVersion } from './agent-download';
import { agentHookCommand } from './agent-hooks';
import { stripTerminalEscapes } from './agent-prompts';
import { writeFileAtomic } from './atomic-file';
import { nearestLevel } from './nearest-level';
import { VIBE_DOWNLOAD_PREFIX, VIBE_VERSION, vibePlatform, type VibePlatform } from './vibe-pin';
import type { NodeInvocation } from './node-runtime';
import type { HelperNetOpts } from './sandbox';

export * from './vibe-pin';

/**
 * A Vibe version as the core installs it: X.Y.Z (the release tag without its
 * `v`, and what `vibe-rs --version` prints).
 */
export function isVibeVersion(v: unknown): v is string {
  return isAgentReleaseVersion(v);
}

/**
 * A release URL the core may download: Mistral's GitHub releases of the
 * mistral-vibe repository, one of the two programs' .zip files.
 */
export function isVibeDownloadUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw.startsWith(VIBE_DOWNLOAD_PREFIX)) return false;
  return /^v\d{1,4}\.\d{1,4}\.\d{1,6}\/vibe-(acp|app-server)-(linux|darwin|windows)-(x86_64|aarch64)-\d{1,4}\.\d{1,4}\.\d{1,6}\.zip$/.test(
    raw.slice(VIBE_DOWNLOAD_PREFIX.length),
  );
}

/**
 * The version `vibe-rs --version` prints (`vibe 3.2.7`), or null.
 */
export function parseVibeVersion(stdout: string): string | null {
  const m = /^vibe (\d{1,4}\.\d{1,4}\.\d{1,6})\s*$/m.exec(String(stdout ?? ''));
  return m ? m[1] : null;
}

// ---- Paths ------------------------------------------------------------------

export interface VibePaths {
  /**
   * <dataRoot>/tools/vibe - every installed version lives under it (removing
   * it = uninstall).
   */
  toolsDir: string;
  /**
   * <toolsDir>/<version> - that version's terminal UI + its back end folder.
   */
  installDir: string;
  /**
   * <dataRoot>/vibe-home - its VIBE_HOME: the login, the sessions, its
   * settings and logs, and what we write for it there.
   */
  homeDir: string;
}

export function vibePaths(dataRoot: string, version: string = VIBE_VERSION): VibePaths {
  const toolsDir = path.join(dataRoot, 'tools', 'vibe');
  return {
    toolsDir,
    installDir: path.join(toolsDir, version),
    homeDir: path.join(dataRoot, 'vibe-home'),
  };
}

/**
 * The folder the back end is unpacked to inside an install (the PyInstaller
 * program + its `_internal` folder, kept whole).
 */
export const VIBE_APP_SERVER_DIR = 'app-server';

/**
 * Where the login lives in its home (VIBE_TOKEN_STORE=file; mode 0600,
 * measured 3.2.7): its presence = "signed in once".
 */
export function vibeTokenFilePath(homeDir: string): string {
  return path.join(homeDir, 'oidc_tokens.json');
}

// ---- Platforms --------------------------------------------------------------

/**
 * The glibc loader the Linux builds name as their ELF interpreter (measured
 * 3.2.7, x64: /lib64/ld-linux-x86-64.so.2). Mistral ships no musl build:
 * where that loader is missing neither program can start.
 */
function vibeGlibcLoader(arch: string): string | null {
  if (arch === 'x64') return '/lib64/ld-linux-x86-64.so.2';
  if (arch === 'arm64') return '/lib/ld-linux-aarch64.so.1';
  return null;
}

/**
 * The platforms the core OFFERS Vibe on: where its cage launch is built
 * (measured 3.2.7 on all three; Windows with VIBE_WIN_CAGE_ENV).
 */
export const VIBE_PLATFORMS: readonly NodeJS.Platform[] = ['linux', 'darwin', 'win32'];

/**
 * This machine's build, or null where the core does not offer Vibe or
 * Mistral has no build for it. Asked of the machine, not of the running
 * process: the core's bundled node is a musl build that runs on both.
 */
export function currentVibePlatform(
  platform: string = process.platform,
  arch: string = process.arch,
  exists: (p: string) => boolean = fs.existsSync,
): VibePlatform | null {
  if (!(VIBE_PLATFORMS as readonly string[]).includes(platform)) return null;
  const loader = vibeGlibcLoader(arch);
  return vibePlatform(platform, arch, platform !== 'linux' || (!!loader && exists(loader)));
}

/**
 * The terminal UI an install runs.
 */
export function vibeUiPath(installDir: string, plat: VibePlatform): string {
  return path.join(installDir, plat.ui);
}

/**
 * The back end an install runs (VIBE_APP_SERVER_BIN).
 */
export function vibeAppServerPath(installDir: string, plat: VibePlatform): string {
  return path.join(installDir, VIBE_APP_SERVER_DIR, plat.appServer);
}

/**
 * The installed terminal UI when BOTH programs of an install are there (an
 * install missing either is not one), else null.
 */
export function findVibeInstall(installDir: string, plat: VibePlatform): string | null {
  const ui = fileOrNull(vibeUiPath(installDir, plat));
  return ui && fileOrNull(vibeAppServerPath(installDir, plat)) ? ui : null;
}

/**
 * The terminal UI's path INSIDE the `vibe-acp` archive (the only file the
 * install takes from it).
 */
export function vibeUiArchivePath(plat: VibePlatform): string {
  return `_internal/vibe/_bin/${plat.ui}`;
}

// ---- Env --------------------------------------------------------------------
/**
 * Env vars that would change what the core starts, removed from the
 * terminal's base env: VIBE_* (its home, its back end, its config keys - a
 * user's VIBE_DEFAULT_APPROVAL_POLICY would loosen the start), MISTRAL_*
 * (MISTRAL_API_KEY would bill the user's API key instead of their plan - an
 * API key belongs to our own chat) and UV_* (where it looks for its own
 * updater).
 */
export function isVibeOverrideEnv(name: string): boolean {
  const n = name.toUpperCase();
  return ['VIBE_', 'MISTRAL_', 'UV_'].some((p) => n.startsWith(p));
}

/**
 * Vibe features turned OFF by env: VIBE_<KEY> sets the config key <key> (its
 * documented override; the value `false` measured working for telemetry and
 * update checks, 3.2.7). The self-test checks each key is still in its config
 * schema - an unknown key is silently ignored.
 *   ENABLE_TELEMETRY / ENABLE_OTEL: no usage data, crash reports or traces to
 *     Mistral (measured: two hosts gone);
 *   ENABLE_UPDATE_CHECKS: no daily look for a release - the core pins it;
 *   ENABLE_CONNECTORS + the connector experiments: no Le Chat connectors
 *     (the user's other online services, reached from Mistral's side - out of
 *     the cage's sight);
 *   ENABLE_SUBAGENTS / ENABLE_BACKGROUND_PROCESSES: no agents of its own nor
 *     long-lived processes (measured: its `wait` tool goes away with them);
 *   ENABLE_PR_MONITORING / EXPERIMENTAL_ENABLE_PR_AUTO_FIX / AUTO_WORKTREE:
 *     no pull-request watching or worktrees (the app's history is ours);
 *   EXPERIMENTAL_ENABLE_REGISTRY_SKILLS / _REMOTE_PLUGINS: nothing fetched to
 *     run;
 *   EXPERIMENTAL_SHARED_APP_SERVER: one back end per session (a shared one
 *     would outlive the panel);
 *   VOICE_MODE_ENABLED / NARRATOR_ENABLED / KEEP_AWAKE: no microphone, speech
 *     or sleep inhibition;
 *   CURSOR_BLINK: a steady cursor - its blinking one is redrawn about twice a
 *     second even while idle (measured 3.2.7), so the panel's Esc fallback
 *     (agent-turn.ts: the key, then silence) would never see the silence that
 *     ends an interrupted turn.
 */
export const VIBE_OFF_ENV: Readonly<Record<string, string>> = {
  VIBE_ENABLE_TELEMETRY: 'false',
  VIBE_ENABLE_OTEL: 'false',
  VIBE_ENABLE_UPDATE_CHECKS: 'false',
  VIBE_ENABLE_CONNECTORS: 'false',
  VIBE_EXPERIMENTAL_ENABLE_MISTRAL_MCP_CONNECTOR: 'false',
  VIBE_EXPERIMENTAL_ENABLE_DOCUMENT_LIBRARY_CONNECTOR: 'false',
  VIBE_ENABLE_SUBAGENTS: 'false',
  VIBE_ENABLE_BACKGROUND_PROCESSES: 'false',
  VIBE_ENABLE_PR_MONITORING: 'false',
  VIBE_EXPERIMENTAL_ENABLE_PR_AUTO_FIX: 'false',
  VIBE_AUTO_WORKTREE: 'false',
  VIBE_EXPERIMENTAL_ENABLE_REGISTRY_SKILLS: 'false',
  VIBE_EXPERIMENTAL_ENABLE_REMOTE_PLUGINS: 'false',
  VIBE_EXPERIMENTAL_SHARED_APP_SERVER: 'false',
  VIBE_VOICE_MODE_ENABLED: 'false',
  VIBE_NARRATOR_ENABLED: 'false',
  VIBE_KEEP_AWAKE: 'false',
  VIBE_CURSOR_BLINK: 'false',
};

/**
 * The config keys VIBE_OFF_ENV sets (lower case, without VIBE_): what the
 * self-test looks for in `vibe-rs config schema`.
 */
export function vibeOffConfigKeys(): string[] {
  return Object.keys(VIBE_OFF_ENV)
    .filter((k) => k.startsWith('VIBE_'))
    .map((k) => k.slice('VIBE_'.length).toLowerCase());
}

/**
 * Windows: its sign-in as a device code. Its default there is the browser
 * flow, which listens on 127.0.0.1:8766 - the AppContainer lets it, but the
 * browser outside cannot reach the cage's loopback and its own browser opening
 * fails silently in the cage, so it would wait for good with no link on screen
 * (measured 3.2.7); the device screen is the one vibeDeviceCodeWatcher reads.
 * Set uncaged too: one sign-in on Windows.
 *
 * And no system keyring at all (the `keyring` package's own "null" backend:
 * every read answers "nothing"). Its login is a file (VIBE_TOKEN_STORE), but
 * its code still LOOKS in the keyring, for API keys and for a login an older
 * version left there: in the AppContainer the Credential Manager refuses
 * ("Access is denied", an error where uncaged says "not found"), and uncaged
 * it would read the user's own entries. (macOS takes another route,
 * /usr/bin/security, which this variable does not reach: refused by the
 * cage there. Linux: no D-Bus in the cage.)
 */
export const VIBE_WIN_ENV: Readonly<Record<string, string>> = {
  VIBE_CLI_OIDC_FLOW: 'device',
  PYTHON_KEYRING_BACKEND: 'keyring.backends.null.Keyring',
};

/**
 * The env Vibe runs with: the terminal's base env (secrets already scrubbed by
 * the caller) minus any override (isVibeOverrideEnv), plus its home, its back
 * end, the login as a file in its home (VIBE_TOKEN_STORE=file: never the
 * system keyring - a start can neither pick up nor overwrite the user's own
 * `vibe` sign-in), VIBE_OFF_ENV and on Windows VIBE_WIN_ENV.
 */
export function vibeEnv(
  base: Record<string, string>,
  homeDir: string,
  appServerPath: string,
  platform: string = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (!isVibeOverrideEnv(k)) env[k] = v;
  return {
    ...env,
    VIBE_HOME: homeDir,
    VIBE_APP_SERVER_BIN: appServerPath,
    VIBE_TOKEN_STORE: 'file',
    ...VIBE_OFF_ENV,
    ...(platform === 'win32' ? VIBE_WIN_ENV : {}),
  };
}

/**
 * The cage's env on top of vibeEnv: the shared agent cage env (HOME + TMPDIR
 * = the run scratch, the broker as the proxy - agent-cli.ts agentCageEnv);
 * VIBE_HOME stays its own home (its whole state lives under it, measured:
 * nothing written to HOME but a dconf cache).
 */
export function vibeCageEnv(
  proxyEnv: Record<string, string>,
  scratchDir: string,
  homeDir: string,
): Record<string, string> {
  return { ...agentCageEnv(proxyEnv, scratchDir), VIBE_HOME: homeDir };
}

// ---- Launch -----------------------------------------------------------------
/**
 * Its approval policy at each start: its own default - file edits pass, a
 * risky command asks in the panel; Tweakable's Review + Apply stays the
 * approval of the app's changes. Passed every time: a policy the user
 * switched to inside Vibe is saved in its config.
 */
export const VIBE_APPROVAL_POLICY = 'accept-edits';

/**
 * Its thinking levels (`--thinking`, 3.2.7 help); '' = the model's own.
 */
export const VIBE_THINKING_LEVELS: readonly string[] = [
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/**
 * The levels Vibe's `--thinking` takes that Settings > AI offers, lowest
 * first (its `off` is never asked for).
 */
const VIBE_EFFORT_ORDER: readonly string[] = VIBE_THINKING_LEVELS.filter((l) => l !== 'off');

/**
 * The thinking level to start with (pure): `wanted` when the model offers it
 * or nothing is known about the model (`levels` null), else the nearest level
 * it offers BELOW it, else the lowest above; null when it offers none of
 * ours (its catalog's `none` alone) - no --thinking then, its own default.
 * Measured 3.2.7: a level the model lacks starts fine, then EVERY turn fails
 * (HTTP 400 "reasoning effort not supported for this model").
 */
export function vibeThinkingFor(wanted: string, levels: readonly string[] | null): string | null {
  return levels ? nearestLevel(wanted, levels, VIBE_EFFORT_ORDER) : wanted;
}

/**
 * Its model catalog in its home, as Vibe keeps it once signed in (measured
 * 3.2.7): one entry per sign-in, each `{stored_at_timestamp, payload:
 * {models: [{id, label, aliases, parameters: {reasoning: [...]}}]}}`.
 */
export function vibeModelCatalogPath(homeDir: string): string {
  return path.join(homeDir, 'model_catalog_cache.json');
}

/**
 * What its terminal UI last showed (measured 3.2.7, rewritten at each start):
 * `activeModelDisplayName` = the label of the model it runs on - the plan's
 * default when no model was chosen (config.toml holds `active_model` only
 * once /model saved one).
 */
export function vibeUiStartupPath(homeDir: string): string {
  return path.join(homeDir, 'ui_startup_config.json');
}

/**
 * The thinking levels the model of the next start offers, from its home: the
 * catalog entry of `model` (an id or an alias) - or, empty, of the model its
 * terminal UI last ran on; null when unknown (no catalog yet, a model it does
 * not list, any file unreadable). Never throws.
 */
export function vibeModelThinkingLevels(homeDir: string, model: string): string[] | null {
  const read = (file: string): unknown => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    } catch {
      return null;
    }
  };
  type Model = { id?: unknown; label?: unknown; aliases?: unknown; parameters?: unknown };
  const catalog = read(vibeModelCatalogPath(homeDir));
  if (!catalog || typeof catalog !== 'object') return null;
  // The newest sign-in's list.
  let models: Model[] = [];
  let newest = -Infinity;
  for (const entry of Object.values(catalog as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as { stored_at_timestamp?: unknown; payload?: { models?: unknown } };
    const at = typeof e.stored_at_timestamp === 'number' ? e.stored_at_timestamp : 0;
    if (Array.isArray(e.payload?.models) && at >= newest) {
      newest = at;
      models = e.payload.models as Model[];
    }
  }
  const wanted = model.trim();
  let found: Model | undefined;
  if (wanted) {
    found = models.find(
      (m) => m.id === wanted || (Array.isArray(m.aliases) && m.aliases.includes(wanted)),
    );
  } else {
    const ui = read(vibeUiStartupPath(homeDir)) as { activeModelDisplayName?: unknown } | null;
    const label = ui?.activeModelDisplayName;
    if (typeof label === 'string') found = models.find((m) => m.label === label);
  }
  const reasoning = (found?.parameters as { reasoning?: unknown } | undefined)?.reasoning;
  if (!Array.isArray(reasoning)) return null;
  return reasoning.filter((l): l is string => typeof l === 'string');
}

/**
 * A model alias the core may pass to `--model` (from its own list; no flag
 * shapes, no spaces).
 */
function isVibeModelArg(s: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(s);
}

/**
 * A Vibe session id (`--session-id`): eight-four-four-four-twelve hex digits
 * (measured 3.2.7: not always an RFC 4122 version, e.g.
 * c296044a-1e92-d8e7-25fe-cbda5ba48519).
 */
export function isVibeSessionId(s: unknown): s is string {
  return (
    typeof s === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)
  );
}

/**
 * An agent name the core passes to --agent: one of ours (vibeAgentName).
 */
export function isVibeAgentName(s: unknown): s is string {
  return typeof s === 'string' && new RegExp(`^${VIBE_AGENT_PREFIX}[0-9a-f]{16}$`).test(s);
}

/**
 * Vibe's argv: the interactive terminal UI in the app folder, with
 *   --trust: the app folder trusted for this start only (no question, nothing
 *     saved - its project files in .vibe/ load);
 *   --approval-policy: VIBE_APPROVAL_POLICY;
 *   the user's Model + Thinking from Settings > AI (empty = its own default
 *     for the plan: the Free plan picks its model itself, measured) - for a
 *     NEW session only: a resumed one keeps its own, and 3.2.7 refuses to
 *     start with either beside --continue / --resume ("--thinking only
 *     applies to a new session", exit 1 - measured);
 *   `resume` = the assistant's History button: --continue (the folder's last
 *     session);
 *   `sessionId` = --session-id for a NEW session: the self-test's turns only
 *     (vibe-check.ts vibeCheckArgs) - a terminal start passes none;
 *   --agent: this app's agent, whose file carries our instructions
 *     (writeVibeAgentFile);
 * Not flags: our hooks are a file in its home (writeVibeHookFile), its off
 * switches are env (VIBE_OFF_ENV).
 */
export function vibeLaunchArgs(opts: {
  /**
   * This app's agent (vibeAgentName / writeVibeAgentFile).
   */
  agent: string;
  model: string;
  thinking: string;
  resume?: boolean;
  /**
   * The self-test only (see above).
   */
  sessionId?: string | null;
}): string[] {
  const args = ['--trust', '--approval-policy', VIBE_APPROVAL_POLICY];
  if (isVibeAgentName(opts.agent)) args.push('--agent', opts.agent);
  const model = opts.model.trim();
  if (!opts.resume && isVibeModelArg(model)) args.push('--model', model);
  if (!opts.resume && VIBE_THINKING_LEVELS.includes(opts.thinking)) {
    args.push('--thinking', opts.thinking);
  }
  if (opts.resume) args.push('--continue');
  else if (isVibeSessionId(opts.sessionId)) {
    args.push('--session-id', opts.sessionId);
  }
  return args;
}

// ---- Hooks ----------------------------------------------------------------
/**
 * The flag the hook program (claude-hook.ts) takes in Vibe's hooks.toml.
 */
export const VIBE_HOOK_FLAG = '--vibe';

/**
 * Our hooks' names in hooks.toml: `tweakable-<event>`. Any hook of another
 * name is the user's own and is kept.
 */
export const VIBE_HOOK_NAME_PREFIX = 'tweakable-';

/**
 * Each hook's timeout in seconds (Vibe's default: 60): the program answers in
 * well under one, its core-bound part times out after 3 s.
 */
export const VIBE_HOOK_TIMEOUT_S = 10;

/**
 * Vibe's hook events our hooks listen to (measured caged 3.2.7):
 *   session_start: fires at LAUNCH, before any prompt (= the panel's "ready");
 *   pre_agent: a turn starts (once per user message, `prompt` = its text);
 *   post_agent: the turn ended with no tool call pending;
 *   notification: `turn_failed` ends a turn too;
 *   pre_tool: before every tool call - our hook answers vibeToolDecision.
 * Esc fires no hook (measured): an interrupted turn ends through the panel's
 * own fallback, as for Antigravity.
 */
export const VIBE_HOOK_EVENTS: readonly string[] = [
  'session_start',
  'pre_agent',
  'post_agent',
  'notification',
  'pre_tool',
];

/**
 * The name the hook program forwards a Vibe event under (the hook server takes
 * letters only - agent-hooks.ts - and the panel knows Claude Code's names),
 * or null when it forwards nothing (pure; claude-hook.ts keeps a copy, a unit
 * test keeps the two in step):
 *   session_start -> SessionStart (VIBE_READY_HOOK);
 *   pre_agent of a user message -> UserPromptSubmit (the turn's start, with its
 *     prompt; the core's context comes back for that turn);
 *   post_agent -> Stop; a `turn_failed` notification -> StopFailure;
 *   anything from a subagent session (`parent_session_id`) -> nothing.
 */
export function vibeForwardedEvent(hook: Record<string, unknown>): string | null {
  if (hook.parent_session_id !== null && hook.parent_session_id !== undefined) return null;
  const event = hook.hook_event_name;
  if (event === 'session_start') return VIBE_READY_HOOK;
  if (event === 'pre_agent') {
    return hook.input_kind === undefined || hook.input_kind === 'user' ? 'UserPromptSubmit' : null;
  }
  if (event === 'post_agent') return 'Stop';
  if (event === 'notification' && hook.notification_type === 'turn_failed') return 'StopFailure';
  return null;
}

/**
 * The forwarded event that says Vibe is up, past its first-run screens.
 */
export const VIBE_READY_HOOK = 'SessionStart';

/**
 * What a forwarded event means for the turn tracker (agent-turn.ts).
 */
export const VIBE_HOOK_SIGNALS: Readonly<Record<string, TurnSignal>> = {
  UserPromptSubmit: 'turn-start',
  Stop: 'turn-end',
  StopFailure: 'turn-end',
};

/**
 * The hook command: the core's bundled node running the hook program in its
 * Vibe mode. POSIX: one shell-quoted line, as Vibe runs it (`sh -c`).
 * Windows: Vibe runs it in its command shell - Windows PowerShell in the cage
 * (VIBE_WIN_CAGE_ENV), Git Bash uncaged where Git is installed, else
 * PowerShell - so a line all of them read: a bare `node` (the bundled node is
 * first on its PATH: the agents' hook pathDirs) with the script double-quoted,
 * as Antigravity's (agent-hooks.ts agentHookCommand); the node flags keep
 * the module loader off the drive root the cage cannot stat (node-runtime.ts
 * CAGED_REALPATH_FLAGS). A POSIX line fails in PowerShell (`OPENSSL_CONF=...`
 * is not a command - measured 3.2.7).
 */
export function vibeHookCommand(
  node: NodeInvocation,
  script: string,
  platform: string = process.platform,
): string {
  return agentHookCommand(node, script, VIBE_HOOK_FLAG, platform);
}

/**
 * Our hooks as hooks.toml tables: one per VIBE_HOOK_EVENTS event, each running
 * `command` (pre_tool on every tool: no `match`).
 */
export function vibeHookTables(command: string): string {
  return VIBE_HOOK_EVENTS.map((event) =>
    [
      '[[hooks]]',
      `name = ${tomlString(VIBE_HOOK_NAME_PREFIX + event.replace(/_/g, '-'))}`,
      `type = ${tomlString(event)}`,
      `command = ${tomlString(command)}`,
      `timeout = ${VIBE_HOOK_TIMEOUT_S}.0`,
      '',
    ].join('\n'),
  ).join('\n');
}

/**
 * `existing` hooks.toml with our tables in place of the previous ones (pure):
 * every `[[hooks]]` table whose name starts with VIBE_HOOK_NAME_PREFIX is
 * dropped, the rest of the file (the user's own hooks, comments) kept as it
 * was, ours appended - none when `command` is null (a start without the hook
 * channel: no stale hook of ours is left to run).
 */
export function vibeHooksWithOurs(existing: string | null, command: string | null): string {
  const kept: string[] = [];
  let table: string[] | null = null;
  const flush = () => {
    if (!table) return;
    const ours = table.some((l) =>
      new RegExp(`^\\s*name\\s*=\\s*["']${VIBE_HOOK_NAME_PREFIX}`).test(l),
    );
    if (!ours) kept.push(...table);
    table = null;
  };
  for (const line of (existing ?? '').split('\n')) {
    if (/^\s*\[\[?[^\]]*\]\]?\s*(#.*)?$/.test(line)) {
      flush();
      if (/^\s*\[\[\s*hooks\s*\]\]/.test(line)) {
        table = [line];
        continue;
      }
    }
    if (table) table.push(line);
    else kept.push(line);
  }
  flush();
  const rest = kept.join('\n').replace(/\s+$/, '');
  if (command === null) return rest ? `${rest}\n` : '';
  return (rest ? `${rest}\n\n` : '') + vibeHookTables(command);
}

/**
 * Its hooks file in its home.
 */
export function vibeHookFilePath(homeDir: string): string {
  return path.join(homeDir, 'hooks.toml');
}

/**
 * Write our hooks into its hooks.toml before a start (vibeHooksWithOurs; null
 * = take ours out); returns the file.
 */
export function writeVibeHookFile(homeDir: string, command: string | null): string {
  const file = vibeHookFilePath(homeDir);
  let existing: string | null = null;
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch {
    // None yet.
  }
  fs.mkdirSync(homeDir, { recursive: true });
  writeFileAtomic(file, vibeHooksWithOurs(existing, command));
  return file;
}

// ---- Our instructions -----------------------------------------------------
/**
 * Our instructions go in a custom AGENT file of its home, one per app, and
 * the start names it (--agent): measured caged 3.2.7, an agent's
 * `instructions` are APPENDED to Vibe's own system prompt (never replacing
 * it), read once when it starts - not again on /clear, unlike
 * $VIBE_HOME/AGENTS.md - and the main agent's have no length limit. One file
 * per app: two apps' sessions never read each other's (no session lock
 * needed). Vibe reads the app's own AGENTS.md itself.
 */
const VIBE_AGENT_PREFIX = 'tweakable-';

/**
 * The agent name for an app folder: VIBE_AGENT_PREFIX + 16 hex digits of the
 * SHA-256 of its path (pure, stable across starts).
 */
export function vibeAgentName(appDir: string): string {
  const id = crypto.createHash('sha256').update(appDir).digest('hex').slice(0, 16);
  return `${VIBE_AGENT_PREFIX}${id}`;
}

/**
 * Where an agent's file lives in its home.
 */
export function vibeAgentFilePath(homeDir: string, agent: string): string {
  return path.join(homeDir, 'agents', `${agent}.toml`);
}

/**
 * The agent file's text (pure): a display name, a description, and our
 * instructions.
 */
export function vibeAgentFile(instructions: string): string {
  return [
    `display_name = ${tomlString('Tweakable')}`,
    `description = ${tomlString('Reshapes this Tweakable app, behind its review.')}`,
    `instructions = ${tomlString(instructions)}`,
    '',
  ].join('\n');
}

/**
 * Write this app's agent file before a start; returns its agent name.
 */
export function writeVibeAgentFile(homeDir: string, appDir: string, instructions: string): string {
  const agent = vibeAgentName(appDir);
  const file = vibeAgentFilePath(homeDir, agent);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, vibeAgentFile(instructions));
  return agent;
}

/**
 * Vibe's own tools our hook denies (the kinds Antigravity's hook denies):
 * `task` (subagents) and `wait` (waits on them) - both also gone with
 * VIBE_OFF_ENV. Matched on the name's last part: Vibe reports a tool to hooks
 * with its group (`file_system.bash`).
 * ALLOWED: `run_typescript` (scripts on its own interpreter that call the
 * other tools) and `search_tool_functions` (finds the tools a script may
 * call). Measured 3.2.7: no setting removes them,
 * their calls never reach a hook, and `web_search` is reachable ONLY through
 * them - while every tool a script calls goes through our hook like a direct
 * call (a denied one fails inside the script with our reason). Kept: its file
 * tools, `bash`, web fetch / search, `todo`, skills.
 */
export const VIBE_DENIED_TOOLS: readonly string[] = ['task', 'wait'];

/**
 * What a pre_tool hook answers. Vibe has no "approve" answer: an allowed tool
 * still meets its own approval policy.
 */
export interface VibeToolDecision {
  decision: 'allow' | 'deny';
  /**
   * For a denial: handed to the model word for word.
   */
  reason?: string;
}

/**
 * Our answer for a tool call: VIBE_DENIED_TOOLS denied, anything else allowed
 * - also a file outside the app folder: the cage decides what can be read.
 */
export function vibeToolDecision(toolName: unknown): VibeToolDecision {
  if (typeof toolName === 'string') {
    const name = toolName.split('.').pop() ?? '';
    if (VIBE_DENIED_TOOLS.includes(name)) {
      return { decision: 'deny', reason: `${name} is turned off in this app.` };
    }
  }
  return { decision: 'allow' };
}

// ---- Sign-in ----------------------------------------------------------------
/**
 * The device-code page its sign-in prints (measured 3.2.7, caged: in the cage
 * it cannot listen for the browser's answer, so it offers the device code):
 * https://auth.mistral.ai/oauth2/device/verify, with `?user_code=<code>` in
 * its direct link. The only page the core opens for the user.
 */
export const VIBE_DEVICE_URL = 'https://auth.mistral.ai/oauth2/device/verify';

/**
 * Whether `raw` is that page (with or only a `user_code` query: nothing else).
 */
export function isVibeDeviceUrl(raw: string): boolean {
  const u = plainHttpsUrl(raw);
  if (!u || `${u.origin}${u.pathname}` !== VIBE_DEVICE_URL || u.hash) return false;
  const keys = [...u.searchParams.keys()];
  if (keys.length === 0) return true;
  return (
    keys.length === 1 &&
    keys[0] === 'user_code' &&
    /^[A-Za-z0-9-]{4,32}$/.test(u.searchParams.get('user_code') ?? '')
  );
}

/**
 * Feed it the terminal's output as it comes: it answers the device page's
 * direct link once per code shown (a new sign-in = a new code), else null.
 * Vibe never opens the browser itself, nor asks $BROWSER (measured 3.2.7,
 * caged): its sign-in screen prints "Or open directly:" and the page with
 * `?user_code=<code>`. Keeps only the end of the raw output (a link may
 * arrive in two chunks), read without the TUI's escape sequences, a cursor
 * move read as a line break, and only once its code is complete. A link the
 * panel's width wrapped is not found: the user still sees it.
 */
export function vibeDeviceCodeWatcher(): (data: string) => string | null {
  const KEEP = 4096;
  let raw = '';
  const seen = new Set<string>();
  const page = VIBE_DEVICE_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${page}\\?user_code=([A-Za-z0-9-]{4,32})(?=\\s)`, 'g');
  return (data) => {
    raw = (raw + String(data)).slice(-KEEP);
    let found: string | null = null;
    // A cursor move or an erased line ends the text before it (else the code
    // runs on into the next line's text once the escapes are gone); a code is
    // read only once something follows it (a chunk may end inside it).
    // eslint-disable-next-line no-control-regex
    const text = stripTerminalEscapes(raw.replace(/\x1b\[[0-9;?]*[A-HJKdf]/g, '\n'));
    // (A link of this form always passes isVibeDeviceUrl.)
    for (const m of text.matchAll(re)) {
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      found = `${VIBE_DEVICE_URL}?user_code=${m[1]}`;
    }
    return found;
  };
}

// ---- The cage ---------------------------------------------------------------
/**
 * The hosts Vibe itself needs through the egress broker (measured, Linux, a
 * Free account, telemetry off): the API (api.mistral.ai), the sign-in + the
 * hourly token refresh (auth.mistral.ai), its `vibe_base` (chat.mistral.ai)
 * and the console (console.mistral.ai, once per terminal session). A headless
 * turn needs only the first two.
 */
export const VIBE_EGRESS_HOSTS: readonly string[] = [
  'api.mistral.ai',
  'auth.mistral.ai',
  'chat.mistral.ai',
  'console.mistral.ai',
];

/**
 * Its egress allow-list: the active scope's hosts + Mistral's.
 */
export function vibeEgressHosts(scopeHosts: readonly string[]): string[] {
  return withVendorHosts(scopeHosts, VIBE_EGRESS_HOSTS);
}

/**
 * The Linux cage scope (agent-cli.ts linuxAgentCageScope): the active scope +
 * the system software (read), its install (read - read-only: measured
 * working), its home (read + write), and Mistral's hosts.
 */
export function vibeCageScope(
  base: ContainmentScope,
  extra: {
    installDir: string;
    homeDir: string;
    extraRead?: string[];
    isRealDir: (p: string) => boolean;
  },
): ContainmentScope {
  return linuxAgentCageScope(base, {
    installDir: extra.installDir,
    configDir: extra.homeDir,
    extraRead: extra.extraRead,
    isRealDir: extra.isRealDir,
    hosts: vibeEgressHosts(base.hosts),
  });
}

/**
 * The macOS cage scope (agent-cli.ts macAgentCageScope): the same shape;
 * Seatbelt adds VIBE_MAC_PROFILE_OPTS.
 */
export function vibeMacCageScope(
  base: ContainmentScope,
  extra: {
    installDir: string;
    homeDir: string;
    extraRead?: string[];
    developerDir?: string | null;
  },
): ContainmentScope {
  return macAgentCageScope(base, {
    installDir: extra.installDir,
    configDir: extra.homeDir,
    extraRead: extra.extraRead,
    developerDir: extra.developerDir,
    hosts: vibeEgressHosts(base.hosts),
  });
}

/**
 * macOS: what Vibe's Seatbelt profile adds to every caged agent's
 * (agent-cli.ts macAgentProfileOpts), session or self-test: the OS version
 * file - its back end's Python dies at its start without it (a PyInstaller
 * startup hook calls `platform.mac_ver()`, measured 3.2.7).
 */
export const VIBE_MAC_PROFILE_OPTS: Readonly<Pick<HelperNetOpts, 'macOsVersionFile'>> = {
  macOsVersionFile: true,
};

/**
 * Remove a folder Vibe wrote in (a self-test's throwaway home). Vibe writes
 * its bundled plugins READ-ONLY (`logs/session/plugins/packages/...`: folders
 * r-x, files r--, measured 3.2.7), so a plain recursive removal fails on them
 * for any user but root: the owner gets write access to every folder and
 * file first (links are left as they are), then it goes.
 */
export function removeVibeTree(dir: string): void {
  const writable = (p: string) => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    try {
      fs.chmodSync(p, (st.mode & 0o7777) | (st.isDirectory() ? 0o700 : 0o600));
    } catch {
      // (The removal below reports what still fails.)
    }
    if (!st.isDirectory()) return;
    for (const name of fs.readdirSync(p)) writable(path.join(p, name));
  };
  writable(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * The Windows cage's own env on top of vibeCageEnv (measured 3.2.7, the cage
 * shim's opt-in switches - native/sandbox-helper/BUILD.md "The
 * cage-pipe-shim"):
 *   CAGE_SHIM_HIDE_NAMES: Vibe runs its commands AND hooks in Git Bash
 *     whenever it finds a bash.exe (the PATH, beside git.exe,
 *     %ProgramFiles%\Git - which no env hides: Windows resets %ProgramFiles%
 *     in every process), else in PowerShell (pwsh.exe, then powershell.exe);
 *     no MSYS2 program starts in an AppContainer (0xC0000142). Both names
 *     hidden = Windows PowerShell 5.1 on every PC, the shell of our other
 *     Windows terminals (PowerShell 7 was never measured in the cage);
 *   CAGE_SHIM_COMMAND_JOBS: its Esc / time limit ends a command with
 *     `taskkill /F /T /PID`, which the AppContainer refuses (the command
 *     and what it started ran on); its commands and that taskkill come from
 *     vibe-app-server.exe, so that program holds a job per command and the
 *     shim ends the job in taskkill's place;
 *   CAGE_SHIM_PRIVATE_ACL: Python makes its private folders (os.mkdir mode
 *     0o700: pending-callbacks, its temp folders) and lock files (the
 *     filelock package, mode 0o600: the lock of oidc_tokens.json) with a
 *     protected permission list for SYSTEM, Administrators and the owner. An
 *     AppContainer process needs its container named too, so Vibe could not
 *     open what it had just made: a renewed login (every 15 minutes) was
 *     never saved, Mistral refused the next renewal ("Your Mistral sign-in
 *     has expired" within the hour), and no approval was recorded. The shim
 *     adds this container, with Modify, to such a list - it stays closed to
 *     everyone else.
 * All three are compatibility switches - they grant nothing - to drop once
 * Vibe offers a shell setting of its own (the first two) and Python's
 * private lists admit the AppContainer that makes them (the third).
 */
export const VIBE_WIN_CAGE_ENV: Readonly<Record<string, string>> = {
  CAGE_SHIM_HIDE_NAMES: 'bash.exe|pwsh.exe',
  CAGE_SHIM_COMMAND_JOBS: 'vibe-app-server.exe',
  CAGE_SHIM_PRIVATE_ACL: '1',
};

/**
 * The Windows cage scope (agent-cli.ts winAgentCageScope): the same shape -
 * its install read-only, its home read + write, Mistral's hosts.
 */
export function vibeWinCageScope(
  base: ContainmentScope,
  extra: { installDir: string; homeDir: string; extraRead?: string[] },
): ContainmentScope {
  return winAgentCageScope(base, {
    installDir: extra.installDir,
    configDir: extra.homeDir,
    extraRead: extra.extraRead,
    hosts: vibeEgressHosts(base.hosts),
  });
}
