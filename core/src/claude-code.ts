// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// claude-code.ts - a Tweakable-managed private copy of Anthropic's UNMODIFIED
// Claude Code, for the "Claude Code terminal" mode (the user's own Claude plan,
// through the vendor's coding-agent CLI). The user signs in to their OWN Claude
// account through Claude Code's own flow; the core never reads, stores or
// forwards that login.
//
// What this module owns:
//   - a PINNED version, installed with the core's bundled npm into
//     <dataRoot>/tools/claude-code/<version>/ (`--prefix`, never `-g`) - never
//     on PATH, launched by absolute path from its per-platform package
//     (`--ignore-scripts`: Anthropic's postinstall would only copy that same
//     binary over the wrapper's bin/; we skip it and run the platform binary);
//   - its OWN config folder, <dataRoot>/claude-code-config/
//     (CLAUDE_CONFIG_DIR), so the user's own ~/.claude and ~/.claude.json are
//     never read or touched (verified: CLAUDE_CONFIG_DIR captures .claude.json
//     too);
//   - its OWN updater DISABLED (DISABLE_UPDATES: blocks background updates,
//     `claude update` and `claude install` - documented for distributing Claude
//     Code through your own channels): the core updates it instead, to
//     Anthropic's stable channel, testing each version before use
//     (claude-code-updates.ts + claude-code-check.ts).
//
// Caged on every OS (terminal-agents.ts claudeLaunchCommand: Linux = Landlock +
// its own empty netns
// + egress broker; macOS and Windows = their own cages, below), so a packaged
//   core offers it on all
// three (terminal-preview.ts terminalOffered).
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { CAGED_REALPATH_FLAGS, type NodeRuntime } from './node-runtime';
import type { TurnSignal } from './agent-turn';
import {
  AGENT_LINUX_SYSTEM_READ,
  AGENT_LINUX_SYSTEM_READ_IF_DIR,
  AGENT_LINUX_SYSTEM_WRITE,
  AGENT_MAC_SYSTEM_READ,
  agentCageEnv,
  fileOrNull,
  installAgentPackage,
  linuxAgentCageScope,
  loopbackRedirectPort,
  macAgentCageScope,
  macAgentDeveloperBin,
  plainHttpsUrl,
  winAgentCageScope,
  withVendorHosts,
  type InstallResult,
} from './agent-cli';
import { stripTerminalEscapes } from './agent-prompts';
import type { ContainmentScope } from './containment';

/**
 * The pinned Claude Code version (an npm `stable` release): the first install
 * and the fallback. Newer `stable` versions are installed + tested + used on
 * top of it automatically (claude-code-updates.ts). Bump it here only after
 * testing the new version.
 */
export const CLAUDE_CODE_VERSION = '2.1.285';
export const CLAUDE_CODE_PACKAGE = '@anthropic-ai/claude-code';

export interface ClaudeCodePaths {
  /**
   * <dataRoot>/tools/claude-code - every installed version lives under it
   * (removing it = uninstall).
   */
  toolsDir: string;
  /**
   * <toolsDir>/<version> - the npm --prefix of that version (the pinned one by
   * default).
   */
  installDir: string;
  /**
   * <dataRoot>/claude-code-config - CLAUDE_CONFIG_DIR (login, sessions,
   * settings, .claude.json).
   */
  configDir: string;
}

export function claudeCodePaths(
  dataRoot: string,
  version: string = CLAUDE_CODE_VERSION,
): ClaudeCodePaths {
  const toolsDir = path.join(dataRoot, 'tools', 'claude-code');
  return {
    toolsDir,
    installDir: path.join(toolsDir, version),
    configDir: path.join(dataRoot, 'claude-code-config'),
  };
}

export interface ClaudePlatform {
  /**
   * npm's --os / --cpu / --libc for the install (libc only on Linux).
   */
  os: string;
  cpu: string;
  libc: 'glibc' | 'musl' | null;
  /**
   * The per-platform package that carries the native binary, and the binary's
   * name in it.
   */
  pkg: string;
  bin: string;
}

/**
 * The Claude Code platform package for this machine - the same key Anthropic's
 * own wrapper computes (cli-wrapper.cjs: linux-<arch>[-musl], darwin-<arch>,
 * win32-<arch> with claude.exe). `musl` is whether the CORE's own process runs
 * on musl (Electron on a glibc distro reports a glibc runtime).
 * Null for an unsupported platform / arch.
 */
export function claudePlatform(
  platform: string,
  arch: string,
  musl: boolean,
): ClaudePlatform | null {
  if (arch !== 'x64' && arch !== 'arm64') return null;
  if (platform === 'linux') {
    const libc = musl ? 'musl' : 'glibc';
    return {
      os: 'linux',
      cpu: arch,
      libc,
      pkg: `${CLAUDE_CODE_PACKAGE}-linux-${arch}${musl ? '-musl' : ''}`,
      bin: 'claude',
    };
  }
  if (platform === 'darwin') {
    return {
      os: 'darwin',
      cpu: arch,
      libc: null,
      pkg: `${CLAUDE_CODE_PACKAGE}-darwin-${arch}`,
      bin: 'claude',
    };
  }
  if (platform === 'win32') {
    return {
      os: 'win32',
      cpu: arch,
      libc: null,
      pkg: `${CLAUDE_CODE_PACKAGE}-win32-${arch}`,
      bin: 'claude.exe',
    };
  }
  return null;
}

/**
 * Does THIS process run on musl? (No glibc runtime in the process report =
 * musl, Anthropic's test.)
 */
export function processIsMusl(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } };
    return report?.header?.glibcVersionRuntime === undefined;
  } catch {
    return false;
  }
}

export function currentClaudePlatform(): ClaudePlatform | null {
  return claudePlatform(process.platform, process.arch, processIsMusl());
}

/**
 * The absolute path of the installed binary inside an install dir (no check
 * that it exists).
 */
export function claudeBinaryPath(installDir: string, plat: ClaudePlatform): string {
  return path.join(installDir, 'node_modules', ...plat.pkg.split('/'), plat.bin);
}

/**
 * The installed binary for this machine, or null when it is not (fully)
 * installed.
 */
export function findClaudeBinary(installDir: string, plat: ClaudePlatform | null): string | null {
  return plat ? fileOrNull(claudeBinaryPath(installDir, plat)) : null;
}

/**
 * The bundled npm's argv for an install of `version` (after the node / npm-cli
 * prefix).
 */
export function claudeInstallArgs(
  prefix: string,
  cacheDir: string,
  plat: ClaudePlatform,
  version: string = CLAUDE_CODE_VERSION,
): string[] {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a Claude Code version: ${version}`);
  const args = [
    'install',
    `${CLAUDE_CODE_PACKAGE}@${version}`,
    '--prefix',
    prefix,
    '--cache',
    cacheDir,
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--no-update-notifier',
    `--os=${plat.os}`,
    `--cpu=${plat.cpu}`,
  ];
  if (plat.libc) args.push(`--libc=${plat.libc}`);
  return args;
}

export type { InstallResult } from './agent-cli';

/**
 * Install a version (paths.installDir is its folder - claudeCodePaths(dataRoot,
 * version)) with the core's bundled npm (agent-cli.ts installAgentPackage:
 * staged, then moved into place; the download cache is removed - it would
 * otherwise keep a second ~240 MB copy).
 */
export function installClaudeCode(opts: {
  paths: ClaudeCodePaths;
  runtime: NodeRuntime;
  plat: ClaudePlatform;
  version?: string;
  onOutput: (text: string) => void;
}): Promise<InstallResult> {
  const { paths, plat } = opts;
  const version = opts.version ?? CLAUDE_CODE_VERSION;
  return installAgentPackage({
    installDir: paths.installDir,
    version,
    runtime: opts.runtime,
    installArgs: (prefix, cacheDir) => claudeInstallArgs(prefix, cacheDir, plat, version),
    findBinary: (dir) => findClaudeBinary(dir, plat),
    missing: `${plat.pkg} (no ${plat.bin})`,
    onOutput: opts.onOutput,
  });
}

/**
 * Env vars that would change WHICH account / endpoint / config Claude Code
 * uses, or make it think it runs nested inside another Claude Code session -
 * stripped from the inherited env. (A user's ANTHROPIC_API_KEY would silently
 * win over their subscription login; ANTHROPIC_BASE_URL would redirect it;
 * CLAUDECODE / CLAUDE_CODE_* leak in when the core itself is started from
 * Claude Code.)
 */
export function isClaudeOverrideEnv(name: string): boolean {
  const n = name.toUpperCase();
  return n === 'CLAUDECODE' || n.startsWith('CLAUDE_') || n.startsWith('ANTHROPIC_');
}

/**
 * The env Claude Code runs with: the terminal's base env (secrets already
 * scrubbed by the caller) minus any Claude / Anthropic override, plus OUR fixed
 * settings. On Windows its shell tool is PowerShell, never Bash: Claude Code
 * would otherwise pick Git Bash when Git is installed, and no MSYS2 program can
 * start in an AppContainer (its DLL needs a fixed base the cage's mandatory
 * ASLR refuses); launched with --disallowedTools Bash (claudeLaunchArgs).
 */
export function claudeCodeEnv(
  base: Record<string, string>,
  configDir: string,
  platform: NodeJS.Platform = process.platform,
  // Windows: Bun's --preload option for the realpath fallback
  // (bunPreloadOption), null = none.
  winPreload: string | null = null,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (!isClaudeOverrideEnv(k)) out[k] = v;
  out.CLAUDE_CONFIG_DIR = configDir;
  // Pinned + frozen: no background update, no `claude update` / `claude
  // install`.
  out.DISABLE_UPDATES = '1';
  out.DISABLE_AUTOUPDATER = '1';
  // No optional telemetry / error-reporting traffic, no claude.ai MCP
  // connectors.
  out.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  out.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
  // No cross-session messaging (a server-gated unix-socket inbox through which
  // any local process that reaches it injects user messages into the session -
  // a channel around the person at the terminal, and between the apps' cages,
  // which share this config folder). Its gate reads this variable first, at
  // startup and on every later flag refresh. Without it a caged start warns
  // "Cross-session messaging is off: its socket directory could not be set up"
  // (the cage grants neither $XDG_RUNTIME_DIR nor /tmp). An undocumented name:
  // if a release renames it, that warning returns and the inbox still cannot
  // bind in the cage.
  out.CLAUDE_CODE_HARBOR_KITE = '0';
  // No agent view / background sessions (`claude agents`, `--bg`, /background,
  // and the on-demand daemon they start). That daemon outlives the session and
  // binds its control socket in /tmp/cc-socks or $XDG_RUNTIME_DIR/cc-socks,
  // which the cage grants neither: a caged session that moved to the background
  // failed with "Couldn't reach the background service ... bg manager failed to
  // start" (2.1.311+). Claude Code's own documented switch (also its
  // managed-settings key).
  out.CLAUDE_CODE_DISABLE_AGENT_VIEW = '1';
  // Features turned off BEFORE they break: a feature the cage cannot host, or
  // one that works around the panel and its Apply gate, is off by default. Env
  // first where Claude Code has one - an env var cannot void the --settings
  // layer (one key of the wrong type there drops the WHOLE file, our hooks
  // included); CLAUDE_OFF_SETTINGS adds the settings keys. The update trial
  // checks these still bite (claude-code-check.ts).
  // The Artifact tool: publishes pages (app content, the user's own data) to
  // the user's claude.ai account - out of the app, past the Apply gate. Off.
  out.CLAUDE_CODE_DISABLE_ARTIFACT = '1';
  // Workflows: multi-agent runs that can spend a whole plan's usage on one
  // prompt, and isolate their agents in git worktrees of the app's repo, which
  // our change history is built on. Off.
  out.CLAUDE_CODE_DISABLE_WORKFLOWS = '1';
  // Scheduled tasks (CronCreate...): prompts that fire later without the user,
  // durable ones from a file the session leaves behind.
  out.CLAUDE_CODE_DISABLE_CRON = '1';
  if (platform === 'win32') {
    out.CLAUDE_CODE_USE_POWERSHELL_TOOL = '1';
    // Its PowerShell commands otherwise go through a `cmd.exe /c "chcp 65001
    // >nul & powershell ... > out 2>&1"` launcher, and cmd.exe crashes
    // (0xC0000005) on any redirect in an AppContainer - after the work is done,
    // so every command would report "Exit code 5".
    // Claude Code's own opt-out: powershell.exe spawned directly.
    out.CLAUDE_CODE_DISABLE_WINDOWS_SHELL_LAUNCHER = '1';
    // Its IDE detection (`cmd /c "tasklist | findstr ..."`, run at startup by
    // the "connect your IDE" tip and by /ide) never ends in an AppContainer,
    // and claude.exe then spins at 100% CPU.
    // Both callers skip the probe when it believes it runs in an IDE's terminal
    // (FORCE_CODE_TERMINAL); its other uses are IDE-integration UI, and
    // auto-connecting stays off (spinnerTipsEnabled does not stop the startup
    // tip prewarm).
    out.FORCE_CODE_TERMINAL = '1';
    out.CLAUDE_CODE_AUTO_CONNECT_IDE = 'false';
    // STOP-GAP until upstream fixes it: Bun's native realpath always fails in
    // the AppContainer (it needs the volume mount manager), and Claude Code's
    // bundled chokidar then re-adds the drive root forever (100% CPU) -
    // assets/claude-code-win-realpath.js falls back to a JS realpath.
    if (winPreload) out.BUN_OPTIONS = winPreload;
  }
  return out;
}

/**
 * Bun's `--preload <file>` for BUN_OPTIONS, or null when Bun cannot take that
 * path: it splits BUN_OPTIONS on spaces with no quoting (a quoted path is
 * silently ignored) and drops backslashes, so the path must be space-free and
 * use forward slashes (the caller passes the 8.3 short path of a folder with
 * spaces).
 */
export function bunPreloadOption(file: string): string | null {
  if (!path.win32.isAbsolute(file) || /[\s"']/.test(file)) return null;
  return `--preload ${file.replace(/\\/g, '/')}`;
}

/**
 * Claude Code's hook events the core listens to (agent-hooks.ts), and the turn
 * signal each one means (agent-turn.ts). A turn starts when the user submits a
 * prompt and ends with Stop - or StopFailure when an API error ends it. (A user
 * interrupt fires neither - the turn tracker covers it.)
 */
export const CLAUDE_HOOK_SIGNALS: Readonly<Record<string, TurnSignal>> = {
  UserPromptSubmit: 'turn-start',
  Stop: 'turn-end',
  StopFailure: 'turn-end',
};

/**
 * The hook event that says Claude Code's session is up, past its first-run
 * screens: SessionStart fires only once its prompt is ready (~0.2 s after a
 * plain start, right after "Yes, I trust this folder"), never while the theme /
 * sign-in / trust screens show, and a paste sent then arrives whole (multi-line
 * too, not submitted). Also fires after /clear, a resume, a compaction.
 * Not a turn signal: it tells the panel it may paste a request straight in
 * (TerminalPanel `ready`).
 */
export const CLAUDE_READY_HOOK = 'SessionStart';

/**
 * The documented settings keys of the features we keep off (see claudeCodeEnv -
 * its env vars come first, these add the switches that have no env var). Exact
 * schema types, read from the binary (2.1.311 + 2.1.321): ONE key of the wrong
 * type makes Claude Code drop the whole --settings file, our hooks with it (the
 * update trial then fails: the version is skipped, nothing breaks); an unknown
 * key is ignored. The --settings layer outranks the user's settings in our
 * config folder, so /config cannot turn these back on (only Anthropic's managed
 * settings rank higher).
 */
export const CLAUDE_OFF_SETTINGS = {
  /**
   * Agent view / background sessions (with CLAUDE_CODE_DISABLE_AGENT_VIEW).
   */
  disableAgentView: true,
  /**
   * Remote Control: claude.ai drives the session (`claude remote-control`,
   * --rc, auto-start, the in-session toggle) - a path around the panel, and a
   * bridge the egress broker does not allow.
   */
  disableRemoteControl: true,
  /**
   * The Artifact tool (with CLAUDE_CODE_DISABLE_ARTIFACT; `disableArtifact` is
   * deprecated).
   */
  enableArtifact: false,
  /**
   * Workflows (with CLAUDE_CODE_DISABLE_WORKFLOWS).
   */
  disableWorkflows: true,
  /**
   * No claude-cli:// protocol handler registered with the OS (a write outside
   * the cage). Its type is the string "disable", not a boolean.
   */
  disableDeepLinkRegistration: 'disable',
  /**
   * Voice dictation: needs the microphone, which the cage does not grant.
   */
  voiceEnabled: false,
  /**
   * Channels: MCP servers pushing inbound messages into the session.
   */
  channelsEnabled: false,
} as const;

/**
 * The --settings JSON that installs our hook `command` on those events (+
 * CLAUDE_READY_HOOK): a POSIX command line (agent-hooks.ts hookCommand - Linux
 * / macOS, run by Claude Code's shell) or, on Windows, the exec form {command,
 * args} (hookExecCommand - spawned with no shell). Passed as an extra settings
 * layer, so the user's own settings in our config folder still apply. On
 * Windows the layer also sends the commands the user types after `!` to
 * PowerShell (`defaultShell`, which needs the PowerShell tool - claudeCodeEnv):
 * CLAUDE_CODE_USE_POWERSHELL_TOOL alone moves only the model's tool, and
 * without `defaultShell` a `!` command goes through Git Bash, which cannot
 * start in the cage (it prints "(No output)" and runs nothing). The layer also
 * carries CLAUDE_OFF_SETTINGS (on every platform).
 */
export function claudeHookSettings(
  command: string | { command: string; args: string[] },
  platform: NodeJS.Platform = process.platform,
): {
  hooks: Record<
    string,
    { hooks: { type: 'command'; command: string; args?: string[]; timeout: number }[] }[]
  >;
  defaultShell?: 'powershell';
} & typeof CLAUDE_OFF_SETTINGS {
  const exec = typeof command === 'string' ? { command } : command;
  const entry = [{ hooks: [{ type: 'command' as const, ...exec, timeout: 10 }] }];
  return {
    hooks: Object.fromEntries(
      [...Object.keys(CLAUDE_HOOK_SIGNALS), CLAUDE_READY_HOOK].map((e) => [e, entry]),
    ),
    ...(platform === 'win32' ? { defaultShell: 'powershell' as const } : {}),
    ...CLAUDE_OFF_SETTINGS,
  };
}

/**
 * A model for Claude Code's --model: an alias ("opus", "sonnet", "fable") or a
 * full model name (e.g. "claude-opus-5-5", "claude-opus-5-5[1m]"). It is one
 * argv element (no shell), but it comes from settings, so anything else is
 * dropped rather than passed through.
 */
export function isClaudeModelArg(model: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}(\[[A-Za-z0-9]{1,16}\])?$/.test(model);
}

/**
 * The permission mode Claude Code STARTS in (Settings > AI): our own stored
 * names, mapped to its --permission-mode flag in claudeLaunchArgs.
 * 'acceptEdits' (default) = file edits without its per-edit prompt (Tweakable's
 * review + Apply is the approval), shell commands still ask; 'auto' = its auto
 * mode (a classifier decides what still needs a prompt); 'ask' = its own
 * default, asks for every edit + command (NO flag is passed, so it never
 * depends on that mode's name in a given version); 'bypass' = never asks. None
 * of them is the security boundary - the cage (files + egress broker) and the
 * Apply gate hold in every mode - so even 'bypass' is a user choice. Inside
 * Claude Code the user can still switch modes (Shift+Tab).
 */
export const CLAUDE_PERMISSION_MODES = ['acceptEdits', 'auto', 'ask', 'bypass'] as const;
export type ClaudePermissionMode = (typeof CLAUDE_PERMISSION_MODES)[number];
export const DEFAULT_CLAUDE_PERMISSION_MODE: ClaudePermissionMode = 'acceptEdits';

export function isClaudePermissionMode(v: unknown): v is ClaudePermissionMode {
  return typeof v === 'string' && (CLAUDE_PERMISSION_MODES as readonly string[]).includes(v);
}

/**
 * Claude Code's --permission-mode value for a stored mode (null = pass no
 * flag). An unknown / absent value falls back to the default, never to a wider
 * mode.
 */
export function claudePermissionModeArg(mode: unknown): string | null {
  const m = isClaudePermissionMode(mode) ? mode : DEFAULT_CLAUDE_PERMISSION_MODE;
  if (m === 'ask') return null;
  if (m === 'bypass') return 'bypassPermissions';
  return m;
}

/**
 * The tools Claude Code never offers here (--disallowedTools): its git worktree
 * tools - they create worktrees of the app's repo, which our change history and
 * pending changes are built on, and the switch to another tree would take the
 * session out of the app folder the panel shows (blocked: Claude Code has no
 * setting for them). Windows also blocks Bash
 * (claudeLaunchArgs). Claude Code exits 1 on a name it does not know
 * ("Permission deny rule ... matches no known tool"), so a release that renames
 * one fails the update trial instead of running with the tool back. Not covered
 * (no switch, no tool to deny): a subagent's `isolation: worktree`.
 */
export const CLAUDE_DISALLOWED_TOOLS = ['EnterWorktree', 'ExitWorktree'] as const;

/**
 * The tools each off switch removes (claudeCodeEnv, CLAUDE_OFF_SETTINGS,
 * CLAUDE_DISALLOWED_TOOLS), by the switch the update trial names when one is
 * offered again (claude-code-check.ts judgeOffTools). The Artifact tool is only
 * offered to a claude.ai account, so a trial run (dummy API key) may never see
 * it; the others show in its request.
 */
export const CLAUDE_OFF_TOOLS: Readonly<Record<string, string>> = {
  Workflow: 'CLAUDE_CODE_DISABLE_WORKFLOWS',
  CronCreate: 'CLAUDE_CODE_DISABLE_CRON',
  CronDelete: 'CLAUDE_CODE_DISABLE_CRON',
  CronList: 'CLAUDE_CODE_DISABLE_CRON',
  Artifact: 'CLAUDE_CODE_DISABLE_ARTIFACT',
  ...Object.fromEntries(CLAUDE_DISALLOWED_TOOLS.map((t) => [t, '--disallowedTools'])),
};

/**
 * The agent view refusal the update trial expects (claude-code-check.ts):
 * `claude --bg <task>` must exit non-zero naming our switch, never start a
 * background session.
 */
export const CLAUDE_AGENT_VIEW_PROBE = ['--bg', 'Tweakable update check'] as const;
export const CLAUDE_AGENT_VIEW_SWITCH = 'CLAUDE_CODE_DISABLE_AGENT_VIEW';

/**
 * Claude Code's argv: our hook settings layer (when the hook channel is up)
 * plus the user's Model + Effort from Settings > AI (Claude Code's own --model
 * / --effort take the same effort levels). These apply when Claude Code starts;
 * inside it the user can still change them (/model, /effort). `resume` = the
 * assistant's History button: --resume with no id opens Claude Code's OWN
 * picker of its past sessions in this folder (a launch flag, not keystrokes
 * typed into it).
 *
 * `--setting-sources user`: only OUR config folder's settings (+ the --settings
 * flag layer, which Claude Code always keeps) - never the project / local
 * `.claude/settings*.json` it would otherwise look up from the app folder (a
 * dev checkout's app can sit inside a parent git repo, whose settings the cage
 * rightly refuses to read -> a "Settings Error" dialog at every start), so the
 * agent-writable app folder cannot reconfigure Claude Code (permissions, hooks)
 * either. It also turns off CLAUDE.md loading - the app folder's AND every
 * parent folder's (in a dev checkout, a parent repo's CLAUDE.md) - so the app's
 * own instructions come through `appendPromptFile` instead
 * (CLAUDE_APPEND_PROMPT_FILENAME: its AGENTS.md among the layers, read by the
 * core).
 */
export function claudeLaunchArgs(opts: {
  settingsFile: string | null;
  appendPromptFile?: string | null;
  model: string;
  effort: string;
  resume?: boolean;
  /**
   * The mode it starts in (Settings > AI, CLAUDE_PERMISSION_MODES); absent =
   * the default (acceptEdits).
   */
  permissionMode?: string;
  /**
   * Extra folders it may read without asking: the files the user pasted /
   * dropped into the panel (terminal-attach.ts) and the run scratch (the repro
   * screenshots, the app log). Without them, its Read tool asks before opening
   * a file outside the app.
   */
  addDirs?: string[];
  /**
   * Windows: no Bash tool (its PowerShell tool instead - claudeCodeEnv) - with
   * CLAUDE_DISALLOWED_TOOLS everywhere.
   */
  platform?: NodeJS.Platform;
}): string[] {
  const args: string[] = [];
  if (opts.settingsFile) args.push('--settings', opts.settingsFile);
  args.push('--setting-sources', 'user');
  // ONE argv element (`=` form): the flag takes a variable number of values, so
  // a separate value would also swallow a prompt argument placed right after
  // it.
  const disallowed = [
    ...((opts.platform ?? process.platform) === 'win32' ? ['Bash'] : []),
    ...CLAUDE_DISALLOWED_TOOLS,
  ];
  args.push(`--disallowedTools=${disallowed.join(',')}`);
  if (opts.appendPromptFile) args.push('--append-system-prompt-file', opts.appendPromptFile);
  for (const dir of opts.addDirs ?? []) args.push('--add-dir', dir);
  // The mode it starts in (Settings > AI; default = file edits without Claude
  // Code's own per-edit prompt, as Tweakable's review + Apply is the approval).
  // The user can switch modes inside it.
  const permissionMode = claudePermissionModeArg(opts.permissionMode);
  if (permissionMode) args.push('--permission-mode', permissionMode);
  if (opts.resume) args.push('--resume');
  const model = opts.model.trim();
  if (isClaudeModelArg(model)) args.push('--model', model);
  // Its scale stops at max: Codex's 'ultra' (one shared Effort setting) runs as
  // max.
  const effort = opts.effort === 'ultra' ? 'max' : opts.effort;
  if (['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
    args.push('--effort', effort);
  }
  return args;
}

// ---- The cage ---------------------------------------------------------------
/**
 * Claude Code runs INSIDE the per-OS cage as a whole process (its own sandbox
 * covers shell commands only, and is off). The cage scope = the app's ACTIVE
 * containment scope (the app folder, the core install, the agent's run scratch
 * = its HOME/TMP, any read-only shared folders) PLUS what this program needs to
 * run at all.
 *
 * Unlike our bundled tools (musl, self-contained), Claude Code is a
 * glibc-linked native binary whose Bash tool runs the system shell + tools, so
 * the system software is readable: under our Landlock helper it aborts at
 * startup without read access to /proc and /dev/urandom, needs the system
 * libraries + /etc, and writes /dev/null. That is system software, not user
 * data: the user's files stay unreadable, and nothing outside the app folder,
 * the run scratch and Claude Code's own config folder is writable. (The lists
 * are shared with every agent CLI: agent-cli.ts.)
 */
export const CLAUDE_LINUX_SYSTEM_READ = AGENT_LINUX_SYSTEM_READ;
/**
 * Top-level system folders that are REAL folders (not the merged-/usr symlinks)
 * on some distros.
 */
export const CLAUDE_LINUX_SYSTEM_READ_IF_DIR = AGENT_LINUX_SYSTEM_READ_IF_DIR;
export const CLAUDE_LINUX_SYSTEM_WRITE = AGENT_LINUX_SYSTEM_WRITE;

/**
 * The hosts Claude Code itself needs through the egress broker (Anthropic's
 * network requirements): the API, sign-in (claude.ai / claude.com) and the
 * OAuth token exchange + refresh. Added to the scope's own hosts (e.g. the npm
 * registry) for the commands Claude Code runs.
 */
export const CLAUDE_EGRESS_HOSTS = [
  'api.anthropic.com',
  'claude.ai',
  'claude.com',
  'platform.claude.com',
];

export function claudeEgressHosts(scopeHosts: readonly string[]): string[] {
  return withVendorHosts(scopeHosts, CLAUDE_EGRESS_HOSTS);
}

/**
 * The ONE kind of URL the caged Claude Code may ask the core to open in the
 * user's browser (its $BROWSER is our launcher, agent-hooks.ts
 * openUrlLauncherScript): Anthropic's own OAuth sign-in page - Claude Code's
 * "claude.ai" login (/cai/oauth/authorize) or its Console login
 * (/oauth/authorize). Its redirect goes back to Claude Code's callback port
 * (the cage allows an ephemeral bind for it), so sign-in completes with one
 * click. Anything else is refused: an "open any URL" tool would let the agent
 * send data out of the cage through the browser. (Anthropic's hosts are already
 * reachable through its broker, so this adds no new way out.)
 */
const CLAUDE_SIGN_IN_HOSTS = new Set(['claude.com', 'claude.ai', 'platform.claude.com']);
const CLAUDE_SIGN_IN_PATH = /^\/(?:cai\/)?oauth\/authorize$/;

export function isClaudeSignInUrl(raw: string): boolean {
  const u = plainHttpsUrl(raw);
  return !!u && CLAUDE_SIGN_IN_HOSTS.has(u.hostname) && CLAUDE_SIGN_IN_PATH.test(u.pathname);
}

/**
 * The local port a sign-in URL sends the browser back to (Claude Code's OAuth
 * callback listener: redirect_uri=http://localhost:<port>/callback), or null
 * when it uses Anthropic's own code page (the paste-the-code flow). Only a
 * loopback http redirect counts. In the empty-netns cage the core relays that
 * port into the namespace (callback-relay.ts).
 */
export function claudeCallbackPort(signInUrl: string): number | null {
  return isClaudeSignInUrl(signInUrl) ? loopbackRedirectPort(signInUrl) : null;
}

/**
 * The Linux cage scope for Claude Code (see above). `extraRead` = core-owned
 * folders it must read, e.g. the hook folder holding our --settings file
 * (agent-hooks.ts; its socket needs no grant to connect). `isRealDir` is
 * injected so the merged-/usr check is unit-testable.
 */
export function claudeCageScope(
  base: ContainmentScope,
  extra: {
    installDir: string;
    configDir: string;
    extraRead?: string[];
    isRealDir: (p: string) => boolean;
  },
): ContainmentScope {
  return linuxAgentCageScope(base, { ...extra, hosts: claudeEgressHosts(base.hosts) });
}

/**
 * ---- The macOS cage (shared with Codex: agent-cli.ts macAgentCageScope) -----
 */
export const CLAUDE_MAC_SYSTEM_READ = AGENT_MAC_SYSTEM_READ;

/**
 * The macOS cage scope: agent-cli.ts macAgentCageScope with Anthropic's hosts.
 */
export function claudeMacCageScope(
  base: ContainmentScope,
  extra: {
    installDir: string;
    configDir: string;
    extraRead?: string[];
    developerDir?: string | null;
  },
): ContainmentScope {
  return macAgentCageScope(base, { ...extra, hosts: claudeEgressHosts(base.hosts) });
}

/**
 * macOS: the folder to put FIRST on the caged Claude Code's PATH (agent-cli.ts
 * macAgentDeveloperBin).
 */
export const claudeMacDeveloperBin = macAgentDeveloperBin;

/**
 * macOS: an agent session's cage never listens on TCP (sandbox.ts HelperNetOpts
 * allowLoopbackListen), so Claude Code's own sign-in cannot start its OAuth
 * callback there ("Failed to start OAuth callback server", no paste-the-code
 * fallback). Signed out, Claude Code cannot reach any model (claudeCodeEnv
 * strips every ANTHROPIC_* / CLAUDE_* override), so while it is signed out - or
 * its onboarding, whose login step is always shown, is not done - the core runs
 * it with loopback listening allowed, then restarts it in the strict cage once
 * it is signed in with onboarding done (the user sees only Claude Code's own
 * screens, no separate login run). The state = `claude auth status --json` run
 * in the strict cage (exit 1 when signed out) + its .claude.json.
 */
export const CLAUDE_AUTH_STATUS_ARGS = ['auth', 'status', '--json'];

export function parseClaudeAuthStatus(stdout: string): boolean | null {
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  try {
    const status = JSON.parse(stdout.slice(start, end + 1)) as { loggedIn?: unknown };
    return typeof status.loggedIn === 'boolean' ? status.loggedIn : null;
  } catch {
    return null;
  }
}

/**
 * Its onboarding is done (hasCompletedOnboarding in <configDir>/.claude.json;
 * /logout resets it).
 */
export function claudeOnboardingDone(
  configDir: string,
  readFile: (p: string) => string = (p) => fs.readFileSync(p, 'utf8'),
): boolean {
  try {
    const config = JSON.parse(readFile(path.join(configDir, '.claude.json'))) as {
      hasCompletedOnboarding?: unknown;
    };
    return config.hasCompletedOnboarding === true;
  } catch {
    return false;
  }
}

// ---- The folder trust (<configDir>/.claude.json) ----------------------------
/**
 * Without it Claude Code opens on a "Trust this folder?" screen for every new
 * app folder (and a request pasted while that screen shows is swallowed by its
 * menu). It reads the trust from `projects[<folder>].hasTrustDialogAccepted`,
 * for the git root above the working folder or the folder itself and its
 * parents, keyed on the real path with `/` separators on Windows. The core
 * answers it the way the user's "Yes, I trust this folder" would - the agent is
 * caged anyway, as for Codex (codex.ts codexConfigWithDefaults). The file is
 * Claude Code's own: only the trust flag of those folders is set, every other
 * field kept. Its project entries default to `false` (an entry it made itself,
 * not a "no" - declining just exits), so anything but `true` is set. null =
 * nothing to write (already trusted, or a file that does not parse - never
 * overwritten).
 */
export function claudeTrustKey(dir: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? dir.replace(/\\/g, '/') : dir;
}

export function claudeConfigWithTrust(text: string, keys: readonly string[]): string | null {
  let config: Record<string, unknown> = {};
  if (text.trim()) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      config = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  const isObject = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  const projects = isObject(config.projects) ? { ...config.projects } : {};
  let changed = false;
  for (const key of keys) {
    const entry = projects[key];
    if (isObject(entry) && entry.hasTrustDialogAccepted === true) continue;
    projects[key] = { ...(isObject(entry) ? entry : {}), hasTrustDialogAccepted: true };
    changed = true;
  }
  return changed ? `${JSON.stringify({ ...config, projects }, null, 2)}\n` : null;
}

/**
 * The folders a session hands Claude Code (`--add-dir`: it reads them without
 * asking) and the folders to find already trusted in its .claude.json, from
 * ONE list. Since Claude Code 2.1.326 an untrusted `--add-dir` folder opens an
 * "Adding a new directory" screen at the start (a request pasted then is
 * swallowed by its menu, and on Windows the terminal's answer to its
 * device-attributes query shows on it as raw text). Those folders - the
 * uploads, the run scratch - are not under the app folder (on Windows
 * %APPDATA% vs %LOCALAPPDATA%), so the app's trust does not cover them: each
 * is trusted as given and by its real path (the app folder's trust is keyed on
 * the real path; a link would bring the screen back).
 */
export function claudeSessionFolders(opts: {
  /**
   * The app folder, real path.
   */
  appDir: string;
  /**
   * The git root above it (or the folder itself), which Claude Code may key
   * the trust on.
   */
  trustRoot: string;
  /**
   * The extra folders it reads (the `--add-dir` ones).
   */
  readDirs: string[];
  realpath?: (p: string) => string;
}): { addDirs: string[]; trusted: string[] } {
  const real = (p: string): string => {
    try {
      return (opts.realpath ?? fs.realpathSync)(p);
    } catch {
      return p;
    }
  };
  const trusted = [opts.appDir, opts.trustRoot];
  for (const dir of opts.readDirs) trusted.push(dir, real(dir));
  return { addDirs: [...opts.readDirs], trusted: [...new Set(trusted)] };
}

/**
 * A login is stored in the config folder (<configDir>/.credentials.json - where
 * Claude Code keeps it when the cage keeps the Keychain closed). A cheap hint
 * only: the core confirms with `auth status`.
 */
export function claudeCredentialsPresent(
  configDir: string,
  readFile: (p: string) => string = (p) => fs.readFileSync(p, 'utf8'),
): boolean {
  try {
    const creds = JSON.parse(readFile(path.join(configDir, '.credentials.json'))) as unknown;
    return !!creds && typeof creds === 'object' && Object.keys(creds).length > 0;
  } catch {
    return false;
  }
}

/**
 * Does Claude Code need the sign-in cage (loopback listening)? Signed out, or
 * signed in with its onboarding (and its login step) still ahead. An unknown
 * sign-in state = the strict cage: never listen while it may be signed in.
 */
export function claudeNeedsSignInCage(signedIn: boolean | null, onboardingDone: boolean): boolean {
  return signedIn === false || (signedIn === true && !onboardingDone);
}

/**
 * The env additions for a caged Claude Code: every agent's (agent-cli.ts
 * agentCageEnv: the broker's proxy vars, the run scratch as HOME / TMP, npm
 * install scripts off) plus its own temp folder, and on Windows the switch for
 * a job per command (CLAUDE_WIN_COMMAND_JOBS_ENV).
 */
export function claudeCageEnv(
  proxyEnv: Record<string, string>,
  scratchDir: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  return {
    ...agentCageEnv(proxyEnv, scratchDir),
    CLAUDE_CODE_TMPDIR: scratchDir,
    ...(platform === 'win32' ? CLAUDE_WIN_COMMAND_JOBS_ENV : {}),
  };
}

/**
 * Windows: asks the cage-pipe-shim for a job object per command Claude Code
 * starts (native/cage-pipe-shim "A job per command"). Claude Code stops a
 * command - Esc, its tool time-out, Stop Task - only with `taskkill /PID <pid>
 * /T /F`, which an AppContainer refuses: the whole tree then ran on while
 * Claude Code reported it stopped. With the switch, the shim ends the command's
 * job when Claude Code makes that call. Also set for the update self-test, so
 * a version that cannot start its commands this way fails there.
 */
export const CLAUDE_WIN_COMMAND_JOBS_ENV: Readonly<Record<string, string>> = {
  CAGE_SHIM_COMMAND_JOBS: '1',
};

// ---- The Windows cage -------------------------------------------------------
// The AppContainer helper runs claude.exe (and everything it starts) with the
// per-app container SID, no network capability, and the custom capability
// below. System32 (PowerShell, cmd) is readable by every AppContainer already,
// so the scope adds only Claude Code's own folders.

/**
 * The capability the Claude Code cage carries; the app folder's ancestors carry
 * one read-attributes ACE for it (sandbox.ts winGrantAncestors) so PowerShell
 * can Set-Location into the app folder.
 */
export const CLAUDE_WIN_CAPABILITY = 'tweakableAgentCage';

/**
 * The Windows cage scope: the active scope + Claude Code's install (read), its
 * config folder (read + write) and the core-owned folders it must read (the
 * hook folder, pasted files).
 */
export function claudeWinCageScope(
  base: ContainmentScope,
  extra: { installDir: string; configDir: string; extraRead?: string[] },
): ContainmentScope {
  return winAgentCageScope(base, { ...extra, hosts: claudeEgressHosts(base.hosts) });
}

/**
 * The env additions for Claude Code in the Windows cage, on top of
 * claudeCageEnv: the profile folders Windows tools (npm's cache, temp files,
 * PowerShell) derive from USERPROFILE / APPDATA / LOCALAPPDATA / TEMP point
 * into the run scratch (the user's profile is outside the cage), and the
 * bundled node's module loader stays off the drive root it cannot stat
 * (CAGED_REALPATH_FLAGS - also for a plain `node script.js` the agent runs).
 */
export function claudeWinCageEnv(scratchDir: string): Record<string, string> {
  return {
    USERPROFILE: scratchDir,
    APPDATA: path.join(scratchDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(scratchDir, 'AppData', 'Local'),
    TEMP: scratchDir,
    TMP: scratchDir,
    npm_config_cache: path.join(scratchDir, 'npm-cache'),
    NODE_OPTIONS: CAGED_REALPATH_FLAGS.join(' '),
  };
}

/**
 * The broker's proxy env pointed at another loopback port (the in-cage
 * forwarder's: in the AppContainer, 127.0.0.1:<forwarder port> is the way to
 * the broker), token and scheme unchanged.
 */
export function proxyEnvAtPort(
  proxyEnv: Record<string, string>,
  port: number,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(proxyEnv)) {
    if (!/^(https?|all)_proxy$/i.test(k)) {
      out[k] = v;
      continue;
    }
    const u = new URL(v);
    u.port = String(port);
    out[k] = u.toString().replace(/\/$/, '');
  }
  return out;
}

/**
 * The helper's own line when its in-cage forwarder could not start (exit 8 -
 * most likely the loopback port got taken in the meantime): printed on the
 * terminal before Claude Code starts.
 */
export const WIN_FORWARDER_FAILURE = 'sandbox-helper: loopback forwarder:';

/**
 * Holds a caged start's first output back while it may still be the helper's
 * forwarder failure, so a retry with another port is invisible: push() returns
 * what to show now ('' while holding); once the output is anything else,
 * everything held is released and the gate stays open. failed() = the held
 * output is that failure (the start exited 8 before the agent ran).
 */
export function createForwarderFailureGate(): {
  push(data: string): string;
  failed(): boolean;
  release(): string;
} {
  let held = '';
  let open = false;
  const text = () => stripTerminalEscapes(held).replace(/^\s+/, '');
  return {
    push(data) {
      if (open) return data;
      held += data;
      const t = text();
      if (t.includes(WIN_FORWARDER_FAILURE) || WIN_FORWARDER_FAILURE.startsWith(t)) return '';
      open = true;
      const out = held;
      held = '';
      return out;
    },
    failed: () => !open && text().includes(WIN_FORWARDER_FAILURE),
    release() {
      open = true;
      const out = held;
      held = '';
      return out;
    },
  };
}

/**
 * Windows, caged: Claude Code leaves its first-run screens (theme, sign-in,
 * security notes, "trust this folder") by turning raw mode off and on again,
 * and inside an AppContainer Bun's libuv cannot finish that switch (it wakes
 * the pending console read with WriteConsoleInputW, which an AppContainer is
 * denied, so uv_tty_set_mode fails before SetConsoleMode): the console stays in
 * LINE mode and keys only arrive at Enter. A fresh start - the trust and the
 * sign-in now saved - shows no such screen and stays raw. This watches the
 * agent's output for that off/on pair (bracketed paste ESC[?2004l, then
 * ESC[?2004h) BEFORE the session's first prompt and says, once, when to restart
 * it. Raw mode turned off later (its exit, anything after a prompt) never
 * triggers.
 */
// eslint-disable-next-line no-control-regex
const BRACKETED_PASTE_MODE = /\x1b\[\?2004([hl])/g;
// eslint-disable-next-line no-control-regex
const BRACKETED_PASTE_PREFIX = /^\x1b(\[(\?(2(0(0(4)?)?)?)?)?)?$/;

export function createOnboardingRestartWatch(): {
  output(data: string): boolean;
  promptSubmitted(): void;
} {
  let state: 'start' | 'raw' | 'off' | 'done' = 'start';
  let tail = '';
  return {
    output(data) {
      if (state === 'done') return false;
      const text = tail + data;
      // Keep only an unfinished `ESC[?2004` at the end for the next chunk (a
      // complete one is matched now).
      const cut = text.lastIndexOf('\x1b');
      tail =
        cut >= text.length - 7 && BRACKETED_PASTE_PREFIX.test(text.slice(cut))
          ? text.slice(cut)
          : '';
      for (const m of text.matchAll(BRACKETED_PASTE_MODE)) {
        if (m[1] === 'h') {
          if (state === 'off') {
            state = 'done';
            return true;
          }
          state = 'raw';
        } else if (state === 'raw') {
          state = 'off';
        }
      }
      return false;
    },
    promptSubmitted() {
      state = 'done';
    },
  };
}

/**
 * The text appended to Claude Code's system prompt
 * (--append-system-prompt-file) - never replacing its own. The same layers as
 * our own assistant's prompt (assistant.ts buildSystemPrompt), except the
 * first: OUR built-in contract for the terminal agents
 * (assets/agent-cli-instructions.md, shared with Codex: the malleable-app role,
 * the review gate, no git, the sandbox, the hard rules), then the current apply
 * mode, who the user is (their technical level), the folders they shared
 * read-only, where the running app's log is, how to run a throwaway copy of the
 * app, and the app's own AGENTS.md. Empty parts are left out.
 */
export function claudeCodeSystemPrompt(parts: {
  builtIn: string;
  applyMode: string;
  audience: string;
  shared: string;
  /**
   * The running app's log file block (app-log-file.ts appLogPrompt); optional,
   * '' = none.
   */
  appLog?: string;
  /**
   * The throwaway app copy's `tweakable-repro` block (app-repro.ts
   * reproPrompt); optional, '' = none.
   */
  repro?: string;
  appInstructions: string;
}): string {
  const head = [
    parts.builtIn,
    parts.applyMode,
    parts.audience,
    parts.shared,
    parts.appLog ?? '',
    parts.repro ?? '',
  ]
    .map((p) => p.trim())
    .filter(Boolean)
    .join('\n\n');
  const app = parts.appInstructions.trim();
  return (app ? `${head}\n\n---\n\n# This app's instructions (AGENTS.md)\n\n${app}` : head) + '\n';
}

/**
 * Where the core writes that text for Claude Code to read: in its config folder
 * (readable in the cage), rewritten at every start - so a changed setting /
 * AGENTS.md applies at the next start.
 */
export const CLAUDE_APPEND_PROMPT_FILENAME = 'tweakable-app-instructions.md';
