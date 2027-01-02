// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// codex.ts - a Tweakable-managed private copy of OpenAI's UNMODIFIED Codex CLI
// for the terminal panel (the same pattern as Claude Code, claude-code.ts).
// The user signs in to their OWN ChatGPT account (or an OpenAI API key) through
// Codex's own flow; the core never reads, stores or forwards that login.
//
// What this module owns:
//   - a PINNED version, installed with the core's bundled npm into
//     <dataRoot>/tools/codex/<version>/ (`--prefix`, never `-g`) - never on
//     PATH. npm's @openai/codex is a thin Node launcher plus one per-platform
//     package holding the native binary (vendor/<target triple>/bin/codex); the
//     core runs that binary directly, by absolute path;
//   - its OWN config folder, <dataRoot>/codex-home/ (CODEX_HOME: login,
//     sessions, its state), so the user's own ~/.codex is never read or
//     touched;
//   - its settings as `-c key=value` overrides on the command line
//     (codexLaunchArgs) - they win over the config.toml in that folder, which
//     the agent itself can write.
//
// Caged on Linux (terminal-agents.ts agentLinuxLaunchCommand: Landlock + its
// own empty netns + the egress broker) and macOS (terminal-agents.ts
// agentMacLaunchCommand: Seatbelt + the egress broker); not offered on Windows
// (codexPlatform: it cannot start in an AppContainer, openai/codex#45871).
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import type { NodeRuntime } from './node-runtime';
import type { TurnSignal } from './agent-turn';
import type { ContainmentScope } from './containment';
import {
  agentCageEnv,
  fileOrNull,
  installAgentPackage,
  linuxAgentCageScope,
  loopbackRedirectPort,
  macAgentCageScope,
  moveLoginFile,
  plainHttpsUrl,
  removeStaleLoginDirs,
  signInPromptKey,
  tomlString,
  withVendorHosts,
  type InstallResult,
} from './agent-cli';
import { normalizeLang, translate, type Translate } from './i18n';

/**
 * The pinned Codex version (an npm `latest` release - OpenAI's stable channel):
 * the first install and the fallback (codex-updates.ts). Bump it here only
 * after testing the new version.
 */
export const CODEX_VERSION = '0.166.0';
export const CODEX_PACKAGE = '@openai/codex';

export interface CodexPaths {
  /**
   * <dataRoot>/tools/codex - every installed version lives under it (removing
   * it = uninstall).
   */
  toolsDir: string;
  /**
   * <toolsDir>/<version> - the npm --prefix of that version.
   */
  installDir: string;
  /**
   * <dataRoot>/codex-home - CODEX_HOME (login, sessions, config, state).
   */
  configDir: string;
}

export function codexPaths(dataRoot: string, version: string = CODEX_VERSION): CodexPaths {
  const toolsDir = path.join(dataRoot, 'tools', 'codex');
  return {
    toolsDir,
    installDir: path.join(toolsDir, version),
    configDir: path.join(dataRoot, 'codex-home'),
  };
}

export interface CodexPlatform {
  /**
   * npm's --os / --cpu for the install.
   */
  os: string;
  cpu: string;
  /**
   * The per-platform package (installed under this name - an npm alias
   * of @openai/codex@<v>-<os>-<cpu>), the Rust target triple of its vendor
   * folder, and the binary's name.
   */
  pkg: string;
  triple: string;
  bin: string;
}

/**
 * The platforms the core OFFERS Codex on: where it runs inside our cage. Not
 * Windows: the unmodified Codex exits at start inside an AppContainer
 * (openai/codex#45871).
 */
export const CODEX_PLATFORMS: readonly NodeJS.Platform[] = ['linux', 'darwin'];

/**
 * The Codex platform package for this machine - the same mapping OpenAI's own
 * launcher uses (bin/codex.js: Linux = static musl builds, on any libc; macOS =
 * Apple-signed builds per arch). Null where the core does not offer it.
 */
export function codexPlatform(platform: string, arch: string): CodexPlatform | null {
  if (arch !== 'x64' && arch !== 'arm64') return null;
  if (!CODEX_PLATFORMS.includes(platform as NodeJS.Platform)) return null;
  const cpu = arch === 'x64' ? 'x86_64' : 'aarch64';
  if (platform === 'linux') {
    return {
      os: 'linux',
      cpu: arch,
      pkg: `${CODEX_PACKAGE}-linux-${arch}`,
      triple: `${cpu}-unknown-linux-musl`,
      bin: 'codex',
    };
  }
  if (platform === 'darwin') {
    return {
      os: 'darwin',
      cpu: arch,
      pkg: `${CODEX_PACKAGE}-darwin-${arch}`,
      triple: `${cpu}-apple-darwin`,
      bin: 'codex',
    };
  }
  return null;
}

export function currentCodexPlatform(): CodexPlatform | null {
  return codexPlatform(process.platform, process.arch);
}

/**
 * The absolute path of the installed binary inside an install dir (no check
 * that it exists).
 */
export function codexBinaryPath(installDir: string, plat: CodexPlatform): string {
  return path.join(
    installDir,
    'node_modules',
    ...plat.pkg.split('/'),
    'vendor',
    plat.triple,
    'bin',
    plat.bin,
  );
}

/**
 * The installed binary for this machine, or null when it is not (fully)
 * installed.
 */
export function findCodexBinary(installDir: string, plat: CodexPlatform | null): string | null {
  return plat ? fileOrNull(codexBinaryPath(installDir, plat)) : null;
}

/**
 * The bundled npm's argv for an install of `version` (after the node / npm-cli
 * prefix). --os / --cpu make npm pick only this machine's platform package
 * (~430 MB unpacked on Linux).
 */
export function codexInstallArgs(
  prefix: string,
  cacheDir: string,
  plat: CodexPlatform,
  version: string = CODEX_VERSION,
): string[] {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a Codex version: ${version}`);
  return [
    'install',
    `${CODEX_PACKAGE}@${version}`,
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
}

export function installCodex(opts: {
  paths: CodexPaths;
  runtime: NodeRuntime;
  plat: CodexPlatform;
  version?: string;
  onOutput: (text: string) => void;
  /**
   * The language of the failure the user sees.
   */
  tr: Translate;
}): Promise<InstallResult> {
  const { paths, plat } = opts;
  const version = opts.version ?? CODEX_VERSION;
  return installAgentPackage({
    installDir: paths.installDir,
    version,
    runtime: opts.runtime,
    installArgs: (prefix, cacheDir) => codexInstallArgs(prefix, cacheDir, plat, version),
    findBinary: (dir) => findCodexBinary(dir, plat),
    missing: `${plat.pkg} (no ${plat.bin})`,
    onOutput: opts.onOutput,
    tr: opts.tr,
  });
}

/**
 * Env vars that would change WHICH account / endpoint / config Codex uses -
 * stripped from the inherited env (a user's OPENAI_API_KEY or OPENAI_BASE_URL,
 * another CODEX_HOME, the npm launcher's CODEX_MANAGED_BY_* markers).
 */
export function isCodexOverrideEnv(name: string): boolean {
  const n = name.toUpperCase();
  return n.startsWith('CODEX_') || n.startsWith('OPENAI_');
}

/**
 * macOS: the root certificates Codex verifies TLS with. By default it loads the
 * system roots through the Security framework / Keychain, which the cage
 * denies - so without this every chatgpt.com request fails caged ("workspace
 * routing discovery failed") although the broker passes each tunnel. macOS's
 * own bundle (Apple-maintained) is readable in the cage; Codex honours
 * SSL_CERT_FILE. (Roots a user added to the Keychain - corporate TLS
 * inspection - are not in it.)
 */
export const CODEX_MAC_CA_FILE = '/etc/ssl/cert.pem';

/**
 * The env Codex runs with: the terminal's base env (secrets already scrubbed by
 * the caller) minus any Codex / OpenAI override, plus its own config folder
 * (and on macOS the root certificates file).
 */
export function codexEnv(
  base: Record<string, string>,
  configDir: string,
  platform: string = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (!isCodexOverrideEnv(k)) out[k] = v;
  out.CODEX_HOME = configDir;
  if (platform === 'darwin') out.SSL_CERT_FILE = CODEX_MAC_CA_FILE;
  return out;
}

/**
 * Codex's hook events the core listens to (agent-hooks.ts), and the turn signal
 * each one means (agent-turn.ts). Unlike Claude Code, an interrupt (Esc) fires
 * a hook of its own.
 */
export const CODEX_HOOK_SIGNALS: Readonly<Record<string, TurnSignal>> = {
  UserPromptSubmit: 'turn-start',
  Stop: 'turn-end',
  Interrupt: 'turn-end',
};

/**
 * Codex caps the Interrupt hook's timeout at 3 s (it warns and clamps anything
 * longer).
 */
const HOOK_TIMEOUT_S: Readonly<Record<string, number>> = { Interrupt: 3 };

/**
 * The `-c hooks.<Event>=[...]` overrides that install our hook `command`
 * (agent-hooks.ts hookCommand: a POSIX command line, which Codex runs through a
 * shell) on those events. A command-line layer (Codex calls it "session
 * flags"), so it holds even if the agent edits Codex's config folder; it needs
 * --dangerously-bypass-hook-trust, as Codex otherwise skips a hook nobody
 * reviewed in its /hooks.
 */
export function codexHookArgs(command: string): string[] {
  const args: string[] = [];
  for (const event of Object.keys(CODEX_HOOK_SIGNALS)) {
    const timeout = HOOK_TIMEOUT_S[event] ?? 10;
    const handler = `{type="command",command=${tomlString(command)},timeout=${timeout}}`;
    args.push('-c', `hooks.${event}=[{hooks=[${handler}]}]`);
  }
  return args;
}

/**
 * A model for Codex's -m: a model name (e.g. "gpt-6-luna"). One argv element
 * (no shell), but it comes from settings, so anything else is dropped rather
 * than passed through.
 */
export function isCodexModelArg(model: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(model);
}

// ---- Its model catalog (Settings > AI's Codex model dropdown) ---------------
/**
 * `codex debug models --bundled` prints the catalog shipped INSIDE this Codex
 * binary as JSON: each model's id, display name, one-line description, sort
 * order, list/hide visibility and the reasoning levels it supports. Codex's own
 * list, not ours - it moves with every Codex update (agent-updates.ts), so the
 * core keeps no model catalog. --bundled = no network and no login: run OUTSIDE
 * the cage like the macOS sign-in (CODEX_LOGIN_ARGS), with a fresh core-owned
 * CODEX_HOME as its working folder too, so nothing the agent can write is read.
 * (Without --bundled a signed-in Codex refreshes the list for the account -
 * that would need the agent's codex-home, so the cage.)
 */
export const CODEX_MODELS_ARGS = [
  '-c',
  'check_for_update_on_startup=false',
  '-c',
  'features.plugins=false',
  '-c',
  'analytics.enabled=false',
  '-c',
  'feedback.enabled=false',
  'debug',
  'models',
  '--bundled',
];

/**
 * The reasoning levels Settings > AI can store (model-factory.ts EFFORTS), in
 * order; a level Codex lists outside them is not offered.
 */
export const CODEX_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type CodexEffort = (typeof CODEX_EFFORT_LEVELS)[number];

export interface CodexModelInfo {
  /**
   * The -m value (isCodexModelArg).
   */
  id: string;
  /**
   * Its display name ("GPT-6.1-Sol") + Codex's one-line description of it.
   */
  name: string;
  description: string;
  /**
   * The levels it supports, in CODEX_EFFORT_LEVELS order, and its own default
   * among them (null when Codex names none of ours).
   */
  efforts: CodexEffort[];
  defaultEffort: CodexEffort | null;
}

/**
 * The models Codex itself lists to users (visibility "list"), in its order
 * (priority, lowest first); hidden / internal ones and anything malformed are
 * left out. Null when the output is not a catalog (a Codex whose `debug models`
 * changed shape) - the panel then keeps the free-text field only.
 */
export function parseCodexModels(stdout: string): CodexModelInfo[] | null {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  const raw = (data as { models?: unknown } | null)?.models;
  if (!Array.isArray(raw)) return null;
  const isLevel = (v: unknown): v is CodexEffort =>
    typeof v === 'string' && (CODEX_EFFORT_LEVELS as readonly string[]).includes(v);
  const text = (v: unknown, max: number) =>
    typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
  const out: { model: CodexModelInfo; priority: number; index: number }[] = [];
  raw.forEach((m: unknown, index) => {
    if (!m || typeof m !== 'object') return;
    const r = m as Record<string, unknown>;
    if (r.visibility !== 'list') return;
    const id = typeof r.slug === 'string' ? r.slug : '';
    if (!isCodexModelArg(id)) return;
    const levels = Array.isArray(r.supported_reasoning_levels)
      ? r.supported_reasoning_levels.map((l: unknown) => (l as { effort?: unknown } | null)?.effort)
      : [];
    const efforts = CODEX_EFFORT_LEVELS.filter((e) => levels.includes(e));
    const def = r.default_reasoning_level;
    out.push({
      model: {
        id,
        name: text(r.display_name, 60) || id,
        description: text(r.description, 160),
        efforts,
        defaultEffort: isLevel(def) && efforts.includes(def) ? def : null,
      },
      priority:
        typeof r.priority === 'number' && Number.isFinite(r.priority) ? r.priority : Infinity,
      index,
    });
  });
  out.sort((a, b) => a.priority - b.priority || a.index - b.index);
  return out.map((o) => o.model);
}

/**
 * Codex's argv: the interactive TUI in the app folder, with what it needs to
 * run in our cage:
 *   --no-daemon: no shared app-server daemon (it would copy Codex into its
 *     folder and keep running after the session, with a control socket outside
 *     the cage);
 *   --dangerously-bypass-approvals-and-sandbox: its own sandbox + approval
 *     prompts off - it runs in OUR cage (Codex: "intended solely for ...
 *     externally sandboxed" use) and Tweakable's review + Apply is the
 *     approval;
 *   no self-update check (the core pins it), credentials in a file (no keyring
 *     in the cage), the CODEX_OFF_FEATURES off (plugins, ChatGPT apps, the
 *     daemon), no welcome tooltips, analytics and feedback off, web search on
 *     Codex's default (cached: without its sandbox it would switch to live).
 *     (It still fetches an announcement from raw.githubusercontent.com at every
 *     start - no setting stops it, measured - and the broker refuses it: one
 *     log line, nothing leaves.)
 *   allow_login_shell=false: its shell tool runs a plain (non-login) shell - a
 *     login shell re-reads the system profile, which on macOS puts /usr/bin
 *     back before the developer folder (the xcrun stubs fail in the cage) and
 *     adds the user's own login PATH (measured);
 *   no TUI tool server (CODEX_TUI_TOOL_SERVERS): the TUI starts a loopback MCP
 *     server it talks to itself, offering git-worktree tools (+ task tools
 *     from 0.167.0) - the cage cannot listen, so it would be present uncaged
 *     only; off = the same tools everywhere;
 *   project_root_markers=[]: the app folder is the project (Codex would
 *     otherwise look for a .git up the tree and read every AGENTS.md on the
 *     way);
 *   our instructions as developer_instructions (ADDED to Codex's own -
 *     model_instructions_file would REPLACE them); it reads the app's AGENTS.md
 *     itself;
 *   our turn hooks (codexHookArgs), the user's Model + Effort from Settings >
 *     AI (an empty model = Codex's own default, which suits a ChatGPT plan).
 * The TUI's own tool server has no off switch any more:
 * `features.worktrees=false` did it up to 0.162.1 and is `removed` from 0.166.0
 * (the server always starts, measured). What still keeps it off is Codex's own
 * guard: when a configured MCP server already has the server's name, the TUI
 * does not start it (tui/src/app_server_session.rs, "a user-configured MCP
 * server already owns the TUI tools namespace" - a log line, nothing on
 * screen). So we pass one such entry per name, DISABLED (never started; its
 * command is never run): `codex_worktrees` (0.166.0, the embedded app server of
 * --no-daemon) and `codex_tui` (0.167.0; up to 0.166.0 the name of the daemon's
 * variant). Measured on 0.162.1, 0.166.0 and 0.167.0, uncaged and caged: the
 * same 9 tools. A rename of the server would bring it back uncaged only: check
 * these names on every Codex version bump.
 * Without the server, 0.167.0 still lists a deferred `codex_tui` namespace
 * (list / read its own sessions), caged or not.
 */
export const CODEX_TUI_TOOL_SERVERS = ['codex_worktrees', 'codex_tui'];
export const CODEX_PLACEHOLDER_MCP_SERVER = '{command="false",enabled=false}';

/**
 * Codex features we turn off (`-c features.<name>=false`; `codex features list`
 * names them, with their stage and EFFECTIVE value). Off before they break, as
 * for Claude Code (claude-code.ts claudeCodeEnv):
 *   plugins: plugin fetches - even with another provider it called
 *     chatgpt.com's featured plugins and cloned a plugin marketplace from
 *     GitHub (measured);
 *   apps: ChatGPT apps / connectors (the user's account services as tools,
 *     reached through chatgpt.com - an allowed host - so they would WORK in the
 *     cage, past the app; Claude Code's claude.ai connectors are off too);
 *   remote_plugin, plugin_sharing: the remote plugin catalog and sharing;
 *   daemon_auto_start: the shared local daemon - --no-daemon already keeps it
 *   off (a second guard);
 *   external_agent_memory_import: brings other agents' memory files into
 *     Codex's - it reads outside the app folder (0.166.0 lists it "under
 *     development", off; 0.180.0 has it stable and ON).
 * NOT here: computer_use, browser_use*, in_app_* and browser_annotation_api -
 * permission gates of OpenAI's desktop apps, set by admin requirements, "not
 * user config" (Codex's source), unread by the CLI (0.166.0); image_generation
 * (kept: an OpenAI tool on paid plans, through the provider, its PNG saved
 * under CODEX_HOME); multi_agent (kept: Codex's subagents, as Claude Code's);
 * plugin_discovery_prefetch (the plugin catalog's prefetch at start, only
 * with plugins on - it was a second guard here, then Codex 0.169.0 marked it
 * `removed`, and the self-test refuses a removed switch, so every newer Codex
 * failed it and users stayed on 0.168.0).
 */
export const CODEX_OFF_FEATURES = [
  'plugins',
  'apps',
  'remote_plugin',
  'plugin_sharing',
  'daemon_auto_start',
  'external_agent_memory_import',
];

/**
 * `resume` = the assistant's History button: `codex resume` opens Codex's OWN
 * picker of its sessions.
 */
export function codexLaunchArgs(opts: {
  hookCommand: string | null;
  instructions: string;
  model: string;
  effort: string;
  resume?: boolean;
}): string[] {
  const args = ['--no-daemon', '--dangerously-bypass-approvals-and-sandbox'];
  if (opts.hookCommand) args.push('--dangerously-bypass-hook-trust');
  const config: [string, string][] = [
    ['check_for_update_on_startup', 'false'],
    ['cli_auth_credentials_store', '"file"'],
    ...CODEX_OFF_FEATURES.map((name): [string, string] => [`features.${name}`, 'false']),
    ['tui.show_tooltips', 'false'],
    ['analytics.enabled', 'false'],
    ['feedback.enabled', 'false'],
    ['web_search', '"cached"'],
    ['allow_login_shell', 'false'],
    ...CODEX_TUI_TOOL_SERVERS.map((name): [string, string] => [
      `mcp_servers.${name}`,
      CODEX_PLACEHOLDER_MCP_SERVER,
    ]),
    ['project_root_markers', '[]'],
  ];
  for (const [k, v] of config) args.push('-c', `${k}=${v}`);
  if (opts.instructions.trim()) {
    args.push('-c', `developer_instructions=${tomlString(opts.instructions)}`);
  }
  if (opts.hookCommand) args.push(...codexHookArgs(opts.hookCommand));
  const model = opts.model.trim();
  if (model && isCodexModelArg(model)) args.push('-m', model);
  if (['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(opts.effort)) {
    args.push('-c', `model_reasoning_effort=${tomlString(opts.effort)}`);
  }
  if (opts.resume) args.push('resume');
  return args;
}

// ---- Its own config file (CODEX_HOME/config.toml) ---------------------------
/**
 * The folder trust is read only from that file, not from a `-c` override:
 * without `[projects."<root>"] trust_level = "trusted"` Codex opens on a "Trust
 * this folder?" screen (and on an "Open restricted" one for "untrusted"). The
 * core answers it the way the user's "Trust and continue" would - the folder is
 * caged anyway. <root> = the git root above the app folder (Codex keys the
 * trust on it - a dev checkout can sit inside a parent repo), else the app
 * folder (codexTrustRoot).
 * The file is Codex's own (it writes trust, tooltips state, hook trust there):
 * the core only ADDS the entry when there is none for that folder, and never
 * rewrites a line - a table added twice would stop Codex from starting. An
 * existing entry (whatever its level) is kept.
 */
export function codexConfigWithDefaults(text: string, trustRoot: string): string {
  const quotedRoot = tomlString(trustRoot);
  const hasTrust = text.split('\n').some((l) => {
    const t = l.trim();
    return t.startsWith('[projects.') && (t.includes(quotedRoot) || t.includes(trustRoot));
  });
  if (hasTrust) return text;
  const out = text.length && !text.endsWith('\n') ? `${text}\n` : text;
  return `${out}\n[projects.${quotedRoot}]\ntrust_level = "trusted"\n`;
}

/**
 * The folder Codex keys its trust on: the nearest folder at or above `dir`
 * holding a `.git` (a folder, or a worktree's file), else `dir` itself.
 */
export function codexTrustRoot(
  dir: string,
  exists: (p: string) => boolean = fs.existsSync,
): string {
  let d = path.resolve(dir);
  for (;;) {
    if (exists(path.join(d, '.git'))) return d;
    const up = path.dirname(d);
    if (up === d) return path.resolve(dir);
    d = up;
  }
}

// ---- The cage (Linux) -------------------------------------------------------
/**
 * The hosts Codex itself needs through the egress broker: ChatGPT (a plan's
 * model traffic - a WebSocket inside the broker's CONNECT tunnel), OpenAI's
 * sign-in + token refresh, and the API (an API-key login). Added to the scope's
 * own hosts (e.g. the npm registry) for the commands it runs.
 */
export const CODEX_EGRESS_HOSTS = ['chatgpt.com', 'auth.openai.com', 'api.openai.com'];

export function codexEgressHosts(scopeHosts: readonly string[]): string[] {
  return withVendorHosts(scopeHosts, CODEX_EGRESS_HOSTS);
}

/**
 * Codex's sign-in callback listens on this FIXED loopback port (redirect_uri
 * http://127.0.0.1:1455/auth/callback); the cage allows binding it (Claude
 * Code's is ephemeral).
 */
export const CODEX_SIGN_IN_PORT = 1455;

export function codexCageScope(
  base: ContainmentScope,
  extra: {
    installDir: string;
    configDir: string;
    extraRead?: string[];
    isRealDir: (p: string) => boolean;
  },
): ContainmentScope {
  return linuxAgentCageScope(base, { ...extra, hosts: codexEgressHosts(base.hosts) });
}

/**
 * The macOS cage scope (agent-cli.ts macAgentCageScope) with the same hosts.
 */
export function codexMacCageScope(
  base: ContainmentScope,
  extra: {
    installDir: string;
    configDir: string;
    extraRead?: string[];
    developerDir?: string | null;
  },
): ContainmentScope {
  return macAgentCageScope(base, { ...extra, hosts: codexEgressHosts(base.hosts) });
}

export function codexCageEnv(
  proxyEnv: Record<string, string>,
  scratchDir: string,
): Record<string, string> {
  return agentCageEnv(proxyEnv, scratchDir);
}

/**
 * The ONE kind of URL the caged Codex may ask the core to open in the user's
 * browser (its $BROWSER is our launcher, agent-hooks.ts openUrlLauncherScript):
 * OpenAI's OAuth sign-in page. Its redirect comes back to Codex's callback
 * port, so sign-in is one click. Anything else is refused (an "open any URL"
 * tool would let the agent send data out of the cage through the browser).
 */
export function isCodexSignInUrl(raw: string): boolean {
  const u = plainHttpsUrl(raw);
  return !!u && u.hostname === 'auth.openai.com' && u.pathname === '/oauth/authorize';
}

export function codexCallbackPort(signInUrl: string): number | null {
  return isCodexSignInUrl(signInUrl) ? loopbackRedirectPort(signInUrl) : null;
}

// ---- Signing in OUTSIDE the cage (macOS) ------------------------------------
// Codex ignores $BROWSER on macOS and opens the browser itself through
// LaunchServices, which crashes it inside the cage (SIGSEGV in
// webbrowser::open_browser) - and opening LaunchServices to the cage would let
// anything in it open any URL. So when the caged Codex is signed out, the core
// runs Codex's OWN `codex login` UNCAGED - fixed argv, a FRESH core-owned
// CODEX_HOME (nothing the agent could have written is read) as its working
// folder too - and then MOVES the `auth.json` it wrote into the agent's
// codex-home (never reading it).

/**
 * `codex login status`: exit 0 signed in, 1 signed out (measured ~30 ms in the
 * cage).
 */
export const CODEX_LOGIN_STATUS_ARGS = [
  '-c',
  'cli_auth_credentials_store="file"',
  'login',
  'status',
];

/**
 * The uncaged sign-in run: OpenAI's browser sign-in (its callback on
 * 127.0.0.1:1455), credentials in a file, nothing else fetched or reported.
 */
export const CODEX_LOGIN_ARGS = [
  '-c',
  'cli_auth_credentials_store="file"',
  '-c',
  'check_for_update_on_startup=false',
  '-c',
  'features.plugins=false',
  '-c',
  'analytics.enabled=false',
  '-c',
  'feedback.enabled=false',
  'login',
];

/**
 * The file Codex keeps a file-store login in (CODEX_HOME/auth.json).
 */
export const CODEX_AUTH_FILE = 'auth.json';

export function codexSignedIn(statusExitCode: number | null): boolean | null {
  if (statusExitCode === 0) return true;
  if (statusExitCode === 1) return false;
  return null;
}

/**
 * How long after the Enter that leaves Codex's "Signed in" screen the panel
 * waits before it takes Codex as on its prompt (drawn right after the Enter;
 * Codex 0.162.1 already keeps a paste 0.2 s after a signed-in start).
 */
export const CODEX_READY_AFTER_ENTER_MS = 1000;

/**
 * What watchCodexSignInEnd returns.
 */
export interface CodexSignInEndWatch {
  /**
   * Each piece the user types into the panel, as sent to Codex.
   */
  key: (data: string) => void;
  /**
   * Stops it (the session ended, or it was ready another way).
   */
  stop: () => void;
}

/**
 * A start that was signed OUT, with Codex's own sign-in screen in the panel
 * (Linux, and macOS Unconfined - the caged macOS start signs in outside the
 * cage, then starts again signed in): tells, once, when the user has left that
 * screen, so a request sent from then on goes straight into its prompt
 * (TerminalPanel `ready`). Codex has no event for it, and its login file comes
 * BEFORE the end: once signed in it shows "Signed in with your ChatGPT
 * account" until Enter, and drops a paste meanwhile (its source, 0.166.0
 * tui/src/onboarding/auth.rs: ChatGptSuccessMessage). So: an Enter typed while
 * its login file is there (only looked for, never read), then a short wait.
 * (An API key typed on that screen: the Enter that saves it comes before the
 * file - ready from the next Enter, its first prompt.)
 */
export function watchCodexSignInEnd(
  configDir: string,
  onReady: () => void,
  exists: (file: string) => boolean = fs.existsSync,
  delayMs: number = CODEX_READY_AFTER_ENTER_MS,
): CodexSignInEndWatch {
  const authFile = path.join(configDir, CODEX_AUTH_FILE);
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  return {
    key: (data) => {
      if (stopped || timer || data !== '\r' || !exists(authFile)) return;
      timer = setTimeout(() => {
        timer = null;
        stopped = true;
        onReady();
      }, delayMs);
      // Never what keeps the core alive.
      timer.unref();
    },
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

/**
 * Before the sign-in run, the panel asks first (it opens the browser at once):
 * Enter starts it, Ctrl+C ends the session (no browser pops up just because the
 * panel started by itself).
 */
export function codexSignInPrompt(lang: string): string {
  const text = translate(
    normalizeLang(lang),
    'Codex needs you to sign in to ChatGPT. Press Enter to open the sign-in page in your browser (Ctrl+C to cancel).',
    'Codex a besoin que vous vous connectiez à ChatGPT. Appuyez sur Entrée pour ouvrir la page de connexion dans votre navigateur (Ctrl+C pour annuler).',
    'Codex möchte, dass du dich bei ChatGPT anmeldest. Drücke Enter, um die Anmeldeseite in deinem Browser zu öffnen (Ctrl+C zum Abbrechen).',
    'Codex necesita que inicies sesión en ChatGPT. Pulsa Enter para abrir la página de inicio de sesión en tu navegador (Ctrl+C para cancelar).',
    'CodexではChatGPTへのサインインが必要です。Enterを押すとブラウザーでサインインページが開きます（Ctrl+Cでキャンセル）。',
  );
  return `\x1b[1m${text}\x1b[0m\r\n`;
}

/**
 * What a keystroke means at that prompt: 'go' (Enter), 'cancel' (Ctrl+C), else
 * null (ignored).
 */
export function codexSignInKey(data: string): 'go' | 'cancel' | null {
  return signInPromptKey(data);
}

/**
 * The sign-in runs' folders are <dataRoot>/codex-login-*; one left behind when
 * the core quit during a sign-in is removed before the next run - only past
 * `maxAgeMs`, so another core's (sharing the data root) running sign-in is
 * never touched. Returns the folders removed.
 */
export const CODEX_LOGIN_DIR_PREFIX = 'codex-login-';

export function removeStaleCodexLogins(
  dataRoot: string,
  now: number = Date.now(),
  maxAgeMs: number = 60 * 60 * 1000,
): string[] {
  return removeStaleLoginDirs(dataRoot, CODEX_LOGIN_DIR_PREFIX, now, maxAgeMs);
}

/**
 * Move a finished sign-in into the agent's codex-home: true when there was one.
 * The core never reads the file; an older login there is replaced. `loginHome`
 * is removed either way.
 */
export function moveCodexLogin(loginHome: string, configDir: string): boolean {
  return moveLoginFile(loginHome, configDir, CODEX_AUTH_FILE);
}
