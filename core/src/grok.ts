// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// grok.ts - a Tweakable-managed private copy of xAI's UNMODIFIED Grok Build
// CLI (`grok`) for the terminal panel (the same pattern as Claude Code,
// claude-code.ts, and Codex, codex.ts). The user signs in to their OWN xAI
// account (an X Subscription plan) through Grok's own flow; the core never
// reads, stores or forwards that login.
//
// What this module owns (pure parts; the download, the hook file, the update
// channel and the self-test live beside it):
//   - a PINNED version, one static binary per platform downloaded from xAI
//     (x.ai/cli, no npm) into <dataRoot>/tools/grok/<version>/ - never on
//     PATH, launched by absolute path;
//   - its OWN config folder, <dataRoot>/grok-home/ (GROK_HOME: login,
//     sessions, config, logs), so the user's own ~/.grok is never read or
//     touched - and a HOME of its own inside it: Grok reads the user's
//     ~/.claude settings + hooks even with its compat switches off (measured,
//     Windows), so HOME / USERPROFILE never point at the user's profile;
//   - its off switches as env vars + command-line flags (grokEnv,
//     grokLaunchArgs) - they win over the config.toml in that folder, which
//     the agent itself can write.
//
// Caged on Linux (terminal-agents.ts: Landlock + its own empty netns + the
// egress broker), macOS (Seatbelt + the egress broker; it signs in OUTSIDE
// the cage there - GROK_LOGIN_ARGS) and Windows (the AppContainer helper + the
// egress broker, as Claude Code; it signs in INSIDE the cage there - a token
// written outside gets an owner-only ACL the cage cannot read - and its temp
// folder must exist first: grokWinTempDir).
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import type { TurnSignal } from './agent-turn';
import type { ContainmentScope } from './containment';
import {
  agentCageEnv,
  linuxAgentCageScope,
  loopbackRedirectPort,
  macAgentCageScope,
  moveLoginFile,
  removeStaleLoginDirs,
} from './agent-cli';
import { stripTerminalEscapes } from './agent-prompts';
import { hookExecCommand } from './agent-hooks';

/**
 * The pinned Grok Build version (xAI's `stable` channel, x.ai/cli/stable): the
 * first install and the fallback. Bump it here only after testing the new
 * version.
 */
export const GROK_VERSION = '1.0.97';

/**
 * The SHA-256 of each GROK_VERSION build (the raw binary, after decompression
 * - the same value for the .zst and .gz downloads), keyed `<os>-<cpu>`. xAI
 * publishes no checksums, so we compute them when we bump the pin (one
 * download per platform) and the install checks them: the pinned version is
 * trusted on these, a version picked up by the update channel on TLS + its
 * caged test. Bump together with GROK_VERSION.
 */
export const GROK_PIN_SHA256: Readonly<Record<string, string>> = {
  'linux-x86_64': '35a69ef3d4d480e5c4cae199fe07c39eaa9610cf7a6b5227d77a22f4a2b50270',
  'linux-aarch64': '0185afc76a8e026bbb886ba031458e22053a836e22920b01ba81a87005e126dd',
  'macos-x86_64': 'da7de5e7f1f1c6bace0b1f1f75b95f889ebd8c4069a1dff1ca7b86d755c6a22b',
  'macos-aarch64': '0b42371fb80db63b310a90cfef4ddcdab960dcaaae8ee6a7d23e7d18e190ecd1',
  'windows-x86_64': 'faa3fc0a18571c490684297a68e5caad0554bb3ce3d2a127ff01106db542cd32',
  'windows-aarch64': '526a12a648ecbc9511b33e03e69d620cbcb47f72314cee9d0f0f3a91f841b3a9',
};

/**
 * A Grok version as the core installs it: X.Y.Z (the `stable` pointer never
 * carries a suffix; alpha / enterprise builds are not followed).
 */
export function isGrokVersion(v: unknown): v is string {
  return typeof v === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(v);
}

export interface GrokPaths {
  /**
   * <dataRoot>/tools/grok - every installed version lives under it (removing
   * it = uninstall).
   */
  toolsDir: string;
  /**
   * <toolsDir>/<version> - that version's binary.
   */
  installDir: string;
  /**
   * <dataRoot>/grok-home - GROK_HOME (login, sessions, config, logs).
   */
  configDir: string;
}

export function grokPaths(dataRoot: string, version: string = GROK_VERSION): GrokPaths {
  const toolsDir = path.join(dataRoot, 'tools', 'grok');
  return {
    toolsDir,
    installDir: path.join(toolsDir, version),
    configDir: path.join(dataRoot, 'grok-home'),
  };
}

/**
 * The HOME (and Windows USERPROFILE) every core-run `grok` gets outside the
 * cage (the cage points them at the run scratch instead): an empty folder of
 * its own inside GROK_HOME, never the user's profile.
 */
export function grokUserHome(configDir: string): string {
  return path.join(configDir, 'home');
}

export interface GrokPlatform {
  /**
   * xAI's names in the artifact file name: grok-<version>-<os>-<cpu>[.exe].
   */
  os: 'linux' | 'macos' | 'windows';
  cpu: 'x86_64' | 'aarch64';
  /**
   * The binary's file name in the install folder.
   */
  bin: 'grok' | 'grok.exe';
}

/**
 * xAI's build for a Node platform + arch: Linux = a static-pie binary (any
 * libc), macOS + Windows per arch. All six exist for every release (measured
 * 1.0.96); null for anything else.
 */
export function grokPlatform(platform: string, arch: string): GrokPlatform | null {
  if (arch !== 'x64' && arch !== 'arm64') return null;
  const cpu = arch === 'x64' ? 'x86_64' : 'aarch64';
  if (platform === 'linux') return { os: 'linux', cpu, bin: 'grok' };
  if (platform === 'darwin') return { os: 'macos', cpu, bin: 'grok' };
  if (platform === 'win32') return { os: 'windows', cpu, bin: 'grok.exe' };
  return null;
}

/**
 * The platforms the core OFFERS Grok on: where its cage launch is built (build
 * plan steps 3, 4 and 5).
 */
export const GROK_PLATFORMS: readonly NodeJS.Platform[] = ['linux', 'darwin', 'win32'];

/**
 * This machine's build, or null where the core does not offer Grok (yet).
 */
export function currentGrokPlatform(
  platform: string = process.platform,
  arch: string = process.arch,
): GrokPlatform | null {
  if (!GROK_PLATFORMS.includes(platform as NodeJS.Platform)) return null;
  return grokPlatform(platform, arch);
}

/**
 * The absolute path of the installed binary inside an install dir (no check
 * that it exists).
 */
export function grokBinaryPath(installDir: string, plat: GrokPlatform): string {
  return path.join(installDir, plat.bin);
}

/**
 * The installed binary for this machine, or null when it is not installed.
 */
export function findGrokBinary(installDir: string, plat: GrokPlatform | null): string | null {
  if (!plat) return null;
  const bin = grokBinaryPath(installDir, plat);
  try {
    return fs.statSync(bin).isFile() ? bin : null;
  } catch {
    return null;
  }
}

// ---- Download ---------------------------------------------------------------
/**
 * Where xAI serves the builds: x.ai/cli (what its own installer uses), then
 * the storage bucket behind it as a fallback.
 */
export const GROK_DOWNLOAD_BASES = [
  'https://x.ai/cli',
  'https://storage.googleapis.com/grok-build-public-artifacts/cli',
];

/**
 * The compressed forms xAI serves beside the raw binary (~62 MB .zst / ~75 MB
 * .gz for a 210 MB Linux binary).
 */
export type GrokCompression = 'zst' | 'gz';

/**
 * The artifact URL of one build under a download base.
 */
export function grokDownloadUrl(
  base: string,
  version: string,
  plat: GrokPlatform,
  compression: GrokCompression,
): string {
  if (!isGrokVersion(version)) throw new Error(`not a Grok version: ${version}`);
  const exe = plat.os === 'windows' ? '.exe' : '';
  return `${base}/grok-${version}-${plat.os}-${plat.cpu}${exe}.${compression}`;
}

/**
 * The SHA-256 a download of `version` must have: the pinned build's own, null
 * for any other version (an update-channel version: no checksum exists).
 */
export function grokPinnedSha256(version: string, plat: GrokPlatform): string | null {
  return version === GROK_VERSION ? (GROK_PIN_SHA256[`${plat.os}-${plat.cpu}`] ?? null) : null;
}

/**
 * Whether the first bytes of a download are an executable for that OS (ELF,
 * 64-bit Mach-O, PE "MZ" - measured on all six 1.0.97 builds): an error page
 * or a truncated file is refused before anything else looks at it.
 */
export function grokBinaryMagicOk(plat: GrokPlatform, head: Uint8Array): boolean {
  const starts = (...bytes: number[]) => bytes.every((b, i) => head[i] === b);
  if (plat.os === 'linux') return starts(0x7f, 0x45, 0x4c, 0x46);
  if (plat.os === 'macos') return starts(0xcf, 0xfa, 0xed, 0xfe) || starts(0xca, 0xfe, 0xba, 0xbe);
  return starts(0x4d, 0x5a);
}

/**
 * The version a binary reports (`grok --version` prints "grok 1.0.97
 * (945b2101f8a1)" - on any line: a run's output may hold a warning first), or
 * null when the output has no such line.
 */
export function parseGrokVersion(stdout: string): string | null {
  const m = /^grok (\d+\.\d+\.\d+)(?:\s|$)/m.exec(stdout.trim());
  return m ? m[1] : null;
}

// ---- Env --------------------------------------------------------------------
/**
 * Env vars that would change WHICH account / endpoint / config Grok uses -
 * stripped from the inherited env: any GROK_* (another GROK_HOME, a GROK_CONFIG
 * overlay, GROK_CODE_XAI_API_KEY, a proxy base URL), XAI_* (XAI_API_KEY would
 * bill the user's API key instead of their plan - an API key belongs to our own
 * chat), CURSOR_* (Grok can run on a Cursor login: CURSOR_API_KEY,
 * CURSOR_AUTH_TOKEN).
 */
export function isGrokOverrideEnv(name: string): boolean {
  const n = name.toUpperCase();
  return n.startsWith('GROK_') || n.startsWith('XAI_') || n.startsWith('CURSOR_');
}

/**
 * Grok features turned OFF by env (Grok's precedence: GROK_* env wins over
 * every config.toml layer; docs/grok-build-terminal.md section 4). Every name
 * is checked against the binary in the version test - a rename would
 * otherwise go unnoticed (grok inspect reads back only the compat switches).
 *   GROK_{CLAUDE,CURSOR,CODEX}_*_ENABLED=0: it would load Claude Code's,
 *     Cursor's and Codex's agents / hooks / MCP servers / rules / skills, and
 *     list their sessions (on by default). Not enough on its own: the HOME
 *     redirect is what keeps ~/.claude out;
 *   GROK_DISABLE_AUTOUPDATER: the core pins the version (its install folder
 *     is read-only in the cage anyway);
 *   GROK_SHARED_DAEMON=0: no shared leader daemon outliving the session (also
 *     blocks a remote rollout of it; --no-leader too);
 *   telemetry, trace upload, error reports, external OpenTelemetry, feedback;
 *   GROK_DISABLE_EXPERIMENTS, GROK_CAMPAIGNS=0: no remote config;
 *   GROK_CHANGELOG_OFFLINE: the TUI fetches its changelog from x.ai at start
 *     otherwise (measured; the broker would refuse it);
 *   GROK_OFFICIAL_MARKETPLACE_AUTO_REGISTER=0 (undocumented, found in the
 *     binary): no auto-registered xAI plugin marketplace cloned from github.com
 *     at the first start;
 *   GROK_MEMORY=0: no cross-session memory (also --no-memory) - the History
 *     and the app's AGENTS.md are the memory;
 *   GROK_SANDBOX=off: no nested sandbox of its own - it runs in OUR cage (also
 *     --sandbox off);
 *   GROK_CLOUD_AGENTS=0, GROK_CLOUD_AGENT_SESSIONS=0: no cloud agents / cloud
 *     workspaces (on by default) - they send the app folder or a session to
 *     xAI's cloud and run it there, outside our cage and review (the broker
 *     refuses their hosts anyway).
 */
export const GROK_OFF_ENV: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    ['CLAUDE', 'CURSOR', 'CODEX'].flatMap((vendor) =>
      ['AGENTS', 'HOOKS', 'MCPS', 'RULES', 'SKILLS', 'SESSIONS'].map((surface) => [
        `GROK_${vendor}_${surface}_ENABLED`,
        '0',
      ]),
    ),
  ),
  GROK_DISABLE_AUTOUPDATER: '1',
  GROK_SHARED_DAEMON: '0',
  GROK_TELEMETRY_ENABLED: '0',
  GROK_TELEMETRY_TRACE_UPLOAD: '0',
  GROK_ERROR_REPORTING: '0',
  DISABLE_ERROR_REPORTING: '1',
  GROK_EXTERNAL_OTEL: '0',
  GROK_FEEDBACK_ENABLED: '0',
  GROK_DISABLE_EXPERIMENTS: '1',
  GROK_CAMPAIGNS: '0',
  GROK_CHANGELOG_OFFLINE: '1',
  GROK_OFFICIAL_MARKETPLACE_AUTO_REGISTER: '0',
  GROK_MEMORY: '0',
  GROK_SANDBOX: 'off',
  GROK_CLOUD_AGENTS: '0',
  GROK_CLOUD_AGENT_SESSIONS: '0',
};

/**
 * The env Grok runs with: the terminal's base env (secrets already scrubbed by
 * the caller) minus any Grok / xAI / Cursor override, plus its config folder,
 * HOME (and USERPROFILE on Windows) = grokUserHome, and GROK_OFF_ENV. In the
 * cage, the cage env then points HOME / USERPROFILE at the run scratch.
 */
export function grokEnv(
  base: Record<string, string>,
  configDir: string,
  platform: string = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (!isGrokOverrideEnv(k)) out[k] = v;
  out.GROK_HOME = configDir;
  const home = grokUserHome(configDir);
  out.HOME = home;
  if (platform === 'win32') out.USERPROFILE = home;
  return { ...out, ...GROK_OFF_ENV };
}

// ---- Hooks ------------------------------------------------------------------
/**
 * Grok's hook events the core listens to (agent-hooks.ts), and the turn signal
 * each one means (agent-turn.ts): a turn ends on Stop (a completion),
 * StopCancelled (Esc / Ctrl+C, a declined prompt, max turns) or StopFailure
 * (an API error). Grok also fires a second Stop at session end, without a
 * promptId - the hook program drops that one (it is not a turn).
 */
export const GROK_HOOK_SIGNALS: Readonly<Record<string, TurnSignal>> = {
  UserPromptSubmit: 'turn-start',
  Stop: 'turn-end',
  StopCancelled: 'turn-end',
  StopFailure: 'turn-end',
};

/**
 * The hook that carries the turn's context to the model: a UserPromptSubmit
 * hook's output is discarded in Grok, a PreToolUse hook's additionalContext
 * reaches the model with the tool's result (measured) - so the context built
 * at the prompt is handed out on the turn's first tool call, before any edit.
 */
export const GROK_CONTEXT_HOOK = 'PreToolUse';

/**
 * The hook that says Grok's prompt is up, so a request may be pasted straight
 * in (TerminalPanel `ready`): SessionStart fires ~0.1 s after a start, and
 * only once Grok is past its sign-in and its folder-trust screen (measured
 * 1.0.97: none while the trust screen shows, one right after its "y"). Not a
 * turn signal. Claude Code's twin: claude-code.ts CLAUDE_READY_HOOK.
 */
export const GROK_READY_HOOK = 'SessionStart';

/**
 * The events our hook is registered on: the turn signals, the context hook and
 * the ready hook.
 */
export const GROK_HOOK_EVENTS: readonly string[] = [
  ...Object.keys(GROK_HOOK_SIGNALS),
  GROK_CONTEXT_HOOK,
  GROK_READY_HOOK,
];

/**
 * The argument that tells the hook program (claude-hook.ts) it runs for Grok:
 * it then drops the session-end Stop and answers PreToolUse with the context.
 */
export const GROK_HOOK_FLAG = '--grok';

/**
 * Seconds Grok waits for our hook (the program gives up after 3 s itself).
 */
export const GROK_HOOK_TIMEOUT_S = 10;

/**
 * Our hook file: $GROK_HOME/hooks/tweakable.json. Grok has no flag or env var
 * that adds a hook (its GROK_CONFIG overlay "cannot spawn commands"), so the
 * core writes this file before each start - the agent can edit or delete it
 * (our hooks are guidance; the gate is git-based). Global hooks load without a
 * trust prompt (measured, caged), and only at start or on a manual reload in
 * Grok's Hooks tab - rewriting it never touches another app's running session.
 */
export const GROK_HOOK_FILE = 'tweakable.json';

export function grokHookFilePath(configDir: string): string {
  return path.join(configDir, 'hooks', GROK_HOOK_FILE);
}

type NodeInvocationLike = { file: string; prefixArgs: string[]; env: Record<string, string> };

/**
 * One handler of the hook file: the bundled node running the hook program, in
 * Grok's EXEC form (`command` + `args`: started directly, no shell, on every
 * OS - measured on Linux and in the Windows cage). Windows: the same form as
 * Claude Code's (agent-hooks.ts hookExecCommand: node.exe first, its flags
 * that keep the module loader off the drive root). Elsewhere the invocation as
 * it is (on Linux the musl loader takes its own arguments first) with the
 * bundled node's env in the handler's `env`.
 */
export function grokHookHandler(
  node: NodeInvocationLike,
  script: string,
  platform: string = process.platform,
): { command: string; args: string[]; env: Record<string, string> } {
  if (platform === 'win32') {
    const exec = hookExecCommand(node, script);
    return { ...exec, args: [...exec.args, GROK_HOOK_FLAG], env: {} };
  }
  return {
    command: node.file,
    args: [...node.prefixArgs, script, GROK_HOOK_FLAG],
    env: { ...node.env },
  };
}

/**
 * The hook file's text: the handler on every GROK_HOOK_EVENTS event (no
 * matcher: PreToolUse fires for every tool).
 */
export function grokHookFileText(handler: {
  command: string;
  args: string[];
  env: Record<string, string>;
}): string {
  const entry = {
    type: 'command',
    command: handler.command,
    args: handler.args,
    ...(Object.keys(handler.env).length ? { env: handler.env } : {}),
    timeout: GROK_HOOK_TIMEOUT_S,
  };
  const hooks = Object.fromEntries(GROK_HOOK_EVENTS.map((e) => [e, [{ hooks: [entry] }]]));
  return `${JSON.stringify({ hooks }, null, 2)}\n`;
}

/**
 * Write the hook file (whole, replacing any edit), through a temporary file so
 * a Grok starting meanwhile never reads half of it.
 */
export function writeGrokHookFile(configDir: string, text: string): string {
  const file = grokHookFilePath(configDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, file);
  return file;
}

// ---- Folder trust -----------------------------------------------------------
/**
 * Grok's folder-trust store: $GROK_HOME/trusted_folders.toml. Grok asks "Do
 * you trust the contents of this directory?" in every folder not in it, and
 * an untrusted folder also holds back our global hooks in an interactive
 * session (its docs, 10-hooks.md) - so the core trusts the app folder there
 * before each start (it is caged anyway), as it does in Codex's config.toml.
 * Grok's own answer, measured (1.0.97, Linux): a table per folder, keyed on
 * its real path -
 *
 *   [folders."/home/u/apps/notes"]
 *   trusted = true
 *   decided_at = 1796150001
 *
 * written 0600 (decided_at = seconds since the epoch).
 */
export const GROK_TRUST_FILE = 'trusted_folders.toml';

export function grokTrustFilePath(configDir: string): string {
  return path.join(configDir, GROK_TRUST_FILE);
}

/**
 * A TOML basic string (what Grok's writer emits for a path): `"` and `\`
 * escaped, control characters as \uXXXX.
 */
export function tomlBasicString(s: string): string {
  const escaped = [...s].map((c) => {
    if (c === '\\' || c === '"') return `\\${c}`;
    const code = c.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? `\\u${code.toString(16).padStart(4, '0')}` : c;
  });
  return `"${escaped.join('')}"`;
}

/**
 * The trust store's text with `dir` (a real path) trusted, or null when it
 * already is (nothing to write). An entry for `dir` that is not trusted (the
 * user once answered "No, quit") is turned into a trusted one - its other keys
 * kept; every other folder's entry is left as it is.
 */
export function grokTrustedFoldersWithTrust(
  text: string,
  dir: string,
  nowSeconds: number,
): string | null {
  const header = `[folders.${tomlBasicString(dir)}]`;
  const ours = ['trusted = true', `decided_at = ${Math.floor(nowSeconds)}`];
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trim() === header);
  if (at < 0) {
    const base = text.replace(/\n*$/, '');
    return `${base ? `${base}\n\n` : ''}${header}\n${ours.join('\n')}\n`;
  }
  let end = at + 1;
  while (end < lines.length && !lines[end].trim().startsWith('[')) end++;
  const body = lines.slice(at + 1, end);
  if (body.some((l) => /^\s*trusted\s*=\s*true\s*(#.*)?$/.test(l))) return null;
  const kept = body.filter((l) => !/^\s*(trusted|decided_at)\s*=/.test(l));
  return [...lines.slice(0, at + 1), ...ours, ...kept, ...lines.slice(end)].join('\n');
}

// ---- Launch -----------------------------------------------------------------
/**
 * Grok's own tools removed from what the model sees (--disallowed-tools,
 * measured: gone from the request), as Claude Code's workflows + cron are
 * off: `workflow` (background multi-subagent jobs),
 * `scheduler_*` (prompts re-run on an interval), and the two video tools
 * (heavy on the plan's shared weekly pool). Kept: image_gen + image_edit (as
 * Codex's image generation), subagents, plan mode, web search.
 */
export const GROK_DISALLOWED_TOOLS = [
  'workflow',
  'scheduler_create',
  'scheduler_delete',
  'scheduler_list',
  'image_to_video',
  'reference_to_video',
] as const;

/**
 * A model for Grok's -m: a model name (e.g. "grok-4.7"). One argv element (no
 * shell), but it comes from settings, so anything else is dropped rather than
 * passed through.
 */
export function isGrokModelArg(model: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(model);
}

/**
 * Grok's reasoning levels (its canonical names, from --reasoning-effort's
 * docs). Any other value makes it exit at start ("unknown effort level",
 * measured), so only these are passed.
 */
export const GROK_EFFORT_LEVELS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type GrokEffort = (typeof GROK_EFFORT_LEVELS)[number];

/**
 * The --reasoning-effort value for a Settings > AI effort: Grok's own name;
 * our `max` and `ultra` as `xhigh` - the plan models' top level (measured
 * 1.0.97: none has max; given max, Grok warns "unknown effort level" and runs
 * the model's default, high). Settings offers the plan's levels only
 * (agentModels.ts GROK_PLAN_EFFORT_LEVELS); this covers an effort saved
 * before. null = none passed.
 */
export function grokEffortArg(effort: string): GrokEffort | null {
  const e = effort === 'ultra' || effort === 'max' ? 'xhigh' : effort;
  return (GROK_EFFORT_LEVELS as readonly string[]).includes(e) ? (e as GrokEffort) : null;
}

/**
 * Grok's argv: the interactive TUI in the app folder, with what it needs to
 * run in our cage:
 *   --permission-mode bypassPermissions: its own approval prompts off - our
 *     cage is the security and Tweakable's review + Apply is the approval
 *     (deny rules and hooks still apply);
 *   --sandbox off: no nested sandbox (GROK_SANDBOX too);
 *   --no-memory, --no-leader: no cross-session memory, no shared leader
 *     daemon (GROK_OFF_ENV too);
 *   --disallowed-tools: GROK_DISALLOWED_TOOLS, one comma-separated element;
 *   our instructions with --rules (APPENDED to Grok's prompt in a
 *     <human_rules> block - --system-prompt would REPLACE it); Grok reads the
 *     app's AGENTS.md itself;
 *   the user's Model + Effort from Settings > AI (an empty model = Grok's own
 *     default for the plan);
 *   `resume` = the assistant's History button: --resume <resumeSession>
 *     when the core found the folder's last conversation
 *     (grokLastPromptedSession), else --continue, the most recent session in
 *     this folder - which may be an EMPTY one: Grok keeps a session started
 *     without a prompt (measured, 1.0.97). Grok's /resume opens its own picker
 *     there.
 * Our hooks are not flags: Grok loads them from $GROK_HOME/hooks/ only
 * (writeGrokHookFile).
 */
export function grokLaunchArgs(opts: {
  instructions: string;
  model: string;
  effort: string;
  resume?: boolean;
  resumeSession?: string | null;
}): string[] {
  const args = [
    '--permission-mode',
    'bypassPermissions',
    '--sandbox',
    'off',
    '--no-memory',
    '--no-leader',
    '--disallowed-tools',
    GROK_DISALLOWED_TOOLS.join(','),
  ];
  if (opts.instructions.trim()) args.push('--rules', opts.instructions);
  const model = opts.model.trim();
  if (model && isGrokModelArg(model)) args.push('-m', model);
  const effort = grokEffortArg(opts.effort);
  if (effort) args.push('--reasoning-effort', effort);
  if (opts.resume) {
    const id = opts.resumeSession;
    if (id && isGrokSessionId(id)) args.push('--resume', id);
    else args.push('--continue');
  }
  return args;
}

// ---- The cage (Linux, macOS) ------------------------------------------------
/**
 * The hosts Grok itself needs through the egress broker: the plan's model
 * traffic (cli-chat-proxy.grok.com - the ONLY host of a signed-in turn,
 * measured), xAI's sign-in + token refresh (auth.x.ai) and the API
 * (api.x.ai). Refused on purpose: telemetry, x.ai/cli (its updater),
 * github.com (the plugin marketplace). accounts.x.ai (the device-code page) is
 * opened by the user's browser, not by Grok. Added to the scope's own hosts
 * (e.g. the npm registry) for the commands it runs.
 */
export const GROK_EGRESS_HOSTS = ['cli-chat-proxy.grok.com', 'auth.x.ai', 'api.x.ai'];

export function grokEgressHosts(scopeHosts: readonly string[]): string[] {
  return [...new Set([...scopeHosts, ...GROK_EGRESS_HOSTS])];
}

export function grokCageScope(
  base: ContainmentScope,
  extra: {
    installDir: string;
    configDir: string;
    extraRead?: string[];
    isRealDir: (p: string) => boolean;
  },
): ContainmentScope {
  return linuxAgentCageScope(base, { ...extra, hosts: grokEgressHosts(base.hosts) });
}

/**
 * The Windows cage scope (the shape of claude-code.ts claudeWinCageScope): the
 * active scope + its install (read), its config folder (read + write), the
 * core-owned folders it must read, and xAI's hosts.
 */
export function grokWinCageScope(
  base: ContainmentScope,
  extra: { installDir: string; configDir: string; extraRead?: string[] },
): ContainmentScope {
  const dedupe = (a: string[]) => [...new Set(a)];
  return {
    ...base,
    read: dedupe([...base.read, extra.installDir, extra.configDir, ...(extra.extraRead ?? [])]),
    write: dedupe([...base.write, extra.configDir]),
    hosts: grokEgressHosts(base.hosts),
  };
}

/**
 * Windows: the temp folder Grok uses in the AppContainer. Its per-session
 * folder is a hard-coded /tmp\sessions\<id> (the drive root: denied in the
 * cage), so it falls back to the system temp folder, which in an AppContainer
 * is %LOCALAPPDATA%\Packages\<profile>\AC\Temp - and the cage points
 * LOCALAPPDATA into the run scratch, where it does not exist: then EVERY tool
 * call fails ("workspace session not found"; measured 1.0.96 + 1.0.97). The
 * core creates it before each start (`profile` = sandbox.ts winProfileName of
 * the cage scope).
 */
export function grokWinTempDir(scratchDir: string, profile: string): string {
  return path.join(scratchDir, 'AppData', 'Local', 'Packages', profile, 'AC', 'Temp');
}

/**
 * The macOS cage scope (agent-cli.ts macAgentCageScope) with the same hosts.
 */
export function grokMacCageScope(
  base: ContainmentScope,
  extra: {
    installDir: string;
    configDir: string;
    extraRead?: string[];
    developerDir?: string | null;
  },
): ContainmentScope {
  return macAgentCageScope(base, { ...extra, hosts: grokEgressHosts(base.hosts) });
}

/**
 * The shell Grok's shell tool runs on macOS (its SHELL in the cage): zsh, the
 * system's, whatever the user's own login shell - in the cage it reads no file
 * of the user's anyway, only GROK_MAC_ZSHRC.
 */
export const GROK_MAC_SHELL = '/bin/zsh';

/**
 * macOS: Grok's shell tool first runs a LOGIN shell to capture its environment
 * (`/etc/zprofile`, then $HOME's .zprofile + .zshrc - HOME = the run scratch in
 * the cage) and runs every command with it. `/etc/zprofile`'s path_helper puts
 * /usr/bin first, whose git & co are xcrun stubs that fail in the cage
 * ("couldn't create cache file" - measured, 1.0.97). Its
 * `toolset.bash.login_shell_capture = false` changes nothing (measured: in the
 * GROK_CONFIG overlay and in config.toml). So the core writes this .zshrc into
 * the run scratch before each start: the developer folder's tools first again
 * (agent-cli.ts macAgentDeveloperBin). The agent may edit it: it only changes
 * its own PATH.
 */
export const GROK_MAC_ZSHRC = '.zshrc';

export function grokMacZshrc(developerBin: string): string {
  return (
    '# Written by Tweakable before each Grok Build start: the developer\n' +
    "# folder's tools (git & co) first - /usr/bin's are stubs that fail here.\n" +
    `export PATH=${shellSingleQuote(developerBin)}:"$PATH"\n`
  );
}

/**
 * Write GROK_MAC_ZSHRC into the run scratch (the caged Grok's HOME); returns
 * its path.
 */
export function writeGrokMacZshrc(scratchDir: string, developerBin: string): string {
  fs.mkdirSync(scratchDir, { recursive: true });
  const file = path.join(scratchDir, GROK_MAC_ZSHRC);
  fs.writeFileSync(file, grokMacZshrc(developerBin));
  return file;
}

function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * macOS: Grok copies (its /copy, its [Copy] buttons) through the system
 * clipboard only, which the cage denies - it then just saves the text to
 * $GROK_HOME/last-copy.txt. It also sends the text as OSC 52 (which the panel
 * hands to the clipboard, as on Linux) only where it sees SSH, a container or
 * Linux; a local SSH_CONNECTION is enough (measured, 1.0.97: "Copied to
 * clipboard", the payload in the OSC 52 sequence; SSH_TTY alone too).
 */
export const GROK_MAC_SSH_HINT = '127.0.0.1 0 127.0.0.1 0';

/**
 * The env additions in the cage (agent-cli.ts agentCageEnv); on macOS also
 * GROK_MAC_SHELL as its SHELL and GROK_MAC_SSH_HINT as its SSH_CONNECTION.
 */
export function grokCageEnv(
  proxyEnv: Record<string, string>,
  scratchDir: string,
  platform: string = process.platform,
): Record<string, string> {
  const env = agentCageEnv(proxyEnv, scratchDir);
  if (platform === 'darwin') {
    env.SHELL = GROK_MAC_SHELL;
    env.SSH_CONNECTION = GROK_MAC_SSH_HINT;
  }
  return env;
}

// ---- Sign-in ----------------------------------------------------------------
/**
 * The ONE kind of URL the caged Grok may ask the core to open in the user's
 * browser (its $BROWSER is our launcher, agent-hooks.ts openUrlLauncherScript
 * - Grok honours it on Linux, measured; not on macOS, where it signs in outside
 * the cage - GROK_LOGIN_ARGS): xAI's own sign-in pages - the browser sign-in
 * (auth.x.ai/oauth2/authorize, its redirect back to Grok's callback on a
 * random 127.0.0.1 port) and the device-code page
 * (accounts.x.ai/oauth2/device?user_code=...). Anything else is refused (an
 * "open any URL" tool would let the agent send data out of the cage through
 * the browser).
 */
export function isGrokSignInUrl(raw: string): boolean {
  if (typeof raw !== 'string' || raw.length > 4000) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port !== '') return false;
  return (
    (u.hostname === 'auth.x.ai' && u.pathname === '/oauth2/authorize') ||
    (u.hostname === 'accounts.x.ai' && u.pathname === '/oauth2/device')
  );
}

/**
 * Windows: Grok ignores $BROWSER there and opens no browser from the cage
 * (measured 1.0.97): its sign-in screen shows only the device code, after this
 * line ("Approve in your browser to finish signing in." then e.g. 4M4X-KBKQ),
 * the URL only behind its "Show full URL". So the core reads the code off the
 * panel's output and opens xAI's device page itself - the page its $BROWSER
 * opens on Linux (grokDeviceCodeWatcher). Another wording in a later Grok just
 * leaves the user its own "Click to copy sign-in URL".
 */
export const GROK_DEVICE_PROMPT = 'Approve in your browser to finish signing in.';

/**
 * xAI's device page for a code (isGrokSignInUrl accepts it).
 */
export function grokDeviceUrl(code: string): string {
  return `https://accounts.x.ai/oauth2/device?user_code=${encodeURIComponent(code)}`;
}

/**
 * Feed it the terminal's output as it comes: it answers xAI's device page once
 * per code shown after GROK_DEVICE_PROMPT (a new sign-in = a new code), else
 * null. Keeps only the end of the raw output (a prompt and its code, or one
 * escape sequence, may arrive in different chunks), read without the TUI's
 * escape sequences - so its text can come glued together ("signing
 * in.4M4X-KBKQMake sure", measured).
 */
export function grokDeviceCodeWatcher(): (data: string) => string | null {
  const KEEP = 4096;
  let raw = '';
  const seen = new Set<string>();
  const re =
    /Approve in your browser to finish signing in\.[^A-Za-z0-9]{0,40}([A-Z0-9]{4}-[A-Z0-9]{4})/g;
  return (data) => {
    raw = (raw + String(data)).slice(-KEEP);
    let found: string | null = null;
    for (const m of stripTerminalEscapes(raw).matchAll(re)) {
      if (!seen.has(m[1])) {
        seen.add(m[1]);
        found = m[1];
      }
    }
    return found ? grokDeviceUrl(found) : null;
  };
}

/**
 * The browser sign-in's callback port (redirect_uri
 * http://127.0.0.1:<random>/callback), relayed into the empty-netns cage;
 * null for the device-code page (no callback).
 */
export function grokCallbackPort(signInUrl: string): number | null {
  return isGrokSignInUrl(signInUrl) ? loopbackRedirectPort(signInUrl) : null;
}

// ---- Its model list (Settings > AI's Grok model dropdown) -------------------
/**
 * `grok models` prints the models of the signed-in account (Grok's own list:
 * the plan decides it), or a built-in one with "You are not authenticated."
 * when signed out (no network then, measured). Text only (no JSON flag):
 *
 *   You are not authenticated.
 *
 *   Default model: grok-4.6
 *
 *   Available models:
 *     * grok-4.6 (default)
 *     - grok-4.5
 *
 * The account's list needs its grok-home, so the core runs it in the cage.
 */
export const GROK_MODELS_ARGS = ['models'];

export interface GrokModels {
  /**
   * false when Grok said it is not signed in (its list is then the built-in
   * one, not the plan's).
   */
  signedIn: boolean;
  /**
   * The -m values, in Grok's order (isGrokModelArg), and its default among
   * them (null when it names none of them).
   */
  models: string[];
  defaultModel: string | null;
}

/**
 * Parse `grok models`; null when the output has no model list (a Grok whose
 * output changed shape - the panel then keeps the free-text field only).
 */
export function parseGrokModels(stdout: string): GrokModels | null {
  const lines = stripTerminalEscapes(stdout).split(/\r?\n/);
  const signedIn = !lines.some((l) => /not authenticated|not signed in/i.test(l));
  const listAt = lines.findIndex((l) => /^\s*available models:\s*$/i.test(l));
  if (listAt < 0) return null;
  const models: string[] = [];
  let marked: string | null = null;
  for (const line of lines.slice(listAt + 1)) {
    const m = /^\s*([*-])\s+(\S+)(.*)$/.exec(line);
    if (!m) {
      if (line.trim()) break;
      continue;
    }
    const id = m[2];
    if (!isGrokModelArg(id) || models.includes(id)) continue;
    models.push(id);
    if (m[1] === '*' || /\(default\)/i.test(m[3])) marked ??= id;
  }
  if (!models.length) return null;
  const named = /^\s*default model:\s*(\S+)\s*$/im.exec(lines.join('\n'))?.[1] ?? null;
  const defaultModel = named && models.includes(named) ? named : marked;
  return { signedIn, models, defaultModel };
}

// ---- Signing in OUTSIDE the cage (macOS) ------------------------------------
// Grok ignores $BROWSER on macOS and opens the browser itself through
// LaunchServices, which crashes it inside the cage (SIGSEGV in CoreFoundation's
// bundle scan - measured, 1.0.97: `grok login --device-auth` and the signed-out
// TUI alike, right after printing the code; SSH_* / BROWSER=none do not avoid
// it). So, as for Codex (agent-cli.ts moveLoginFile): the core runs Grok's OWN
// device-code sign-in UNCAGED in a fresh core-owned GROK_HOME, then MOVES the
// auth.json it wrote into grok-home (never reading it). Measured: the caged
// Grok reads that file and refreshes it through auth.x.ai.

/**
 * The uncaged sign-in run: xAI's device code (no loopback listener; Grok opens
 * the browser on the code's page itself and prints the URL + code in the
 * panel). Its env = grokEnv with the fresh folder: every off switch, HOME
 * redirected.
 */
export const GROK_LOGIN_ARGS = ['login', '--device-auth'];

/**
 * The file Grok keeps its login in (GROK_HOME/auth.json, 0600).
 */
export const GROK_AUTH_FILE = 'auth.json';

/**
 * The sign-in runs' folders: <dataRoot>/grok-login-*.
 */
export const GROK_LOGIN_DIR_PREFIX = 'grok-login-';

/**
 * Signed in? From a caged `grok models` (GROK_MODELS_ARGS - it says "You are
 * not authenticated." when signed out, with no network; exit 0 either way).
 * null = no usable answer (it did not run, or printed no model list).
 */
export function grokSignedInFromModels(stdout: string | null): boolean | null {
  if (stdout === null) return null;
  return parseGrokModels(stdout)?.signedIn ?? null;
}

/**
 * Signed in, for the macOS sign-in gate: `grok models` once, and once more
 * when it says "not authenticated" while a login file is there. An expired
 * token is renewed IN that first run, after it printed its starting state
 * (measured 1.0.97, installed Kit 1.1.0: "not authenticated", then the silent
 * refresh wrote a fresh auth.json 0.3 s later) - so a second run tells a
 * renewed login from a real sign-out. `run` = one caged `grok models` (its
 * stdout, null when it did not run).
 */
export async function grokSignedInRenewed(
  run: () => Promise<string | null>,
  hasLoginFile: () => boolean,
): Promise<boolean | null> {
  const first = grokSignedInFromModels(await run());
  if (first !== false || !hasLoginFile()) return first;
  return grokSignedInFromModels(await run());
}

/**
 * Before the sign-in run, the panel asks first (it opens the browser at once):
 * Enter starts it, Ctrl+C ends the session (agent-cli.ts signInPromptKey).
 */
export function grokSignInPrompt(lang: string): string {
  const text =
    lang === 'fr'
      ? 'Grok Build a besoin que vous vous connectiez à votre compte xAI. Appuyez sur Entrée pour ouvrir la page de connexion dans votre navigateur (Ctrl+C pour annuler).'
      : 'Grok Build needs you to sign in to your xAI account. Press Enter to open the sign-in page in your browser (Ctrl+C to cancel).';
  return `\x1b[1m${text}\x1b[0m\r\n`;
}

/**
 * Remove the sign-in folders a core left behind (agent-cli.ts
 * removeStaleLoginDirs).
 */
export function removeStaleGrokLogins(
  dataRoot: string,
  now: number = Date.now(),
  maxAgeMs: number = 60 * 60 * 1000,
): string[] {
  return removeStaleLoginDirs(dataRoot, GROK_LOGIN_DIR_PREFIX, now, maxAgeMs);
}

/**
 * Move a finished sign-in into grok-home (agent-cli.ts moveLoginFile).
 */
export function moveGrokLogin(loginHome: string, configDir: string): boolean {
  return moveLoginFile(loginHome, configDir, GROK_AUTH_FILE);
}

// ---- History: the folder's last conversation --------------------------------
// Grok keeps every session it starts, even one where no prompt was typed, so
// `--continue` (the most recent session in the folder) can reopen an EMPTY one
// (measured, 1.0.97: Start, then History). It records each prompt with its
// session id in $GROK_HOME/sessions/<folder, percent-encoded>/
// prompt_history.jsonl - the History button resumes the session of the last
// one there.

/**
 * Grok's sessions folder in GROK_HOME and its per-folder prompt record.
 */
export const GROK_SESSIONS_DIR = 'sessions';

export const GROK_PROMPT_HISTORY = 'prompt_history.jsonl';

/**
 * A Grok session id (a UUID, as `--resume` takes it).
 */
export function isGrokSessionId(s: unknown): s is string {
  return (
    typeof s === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)
  );
}

/**
 * The read cap of a prompt record (its END is read: the last prompts).
 */
const PROMPT_HISTORY_TAIL_BYTES = 256 * 1024;

/**
 * The session of the last prompt typed in one of `folders` (the app folder,
 * as given and as its real path - Grok keys the record on the path it runs
 * in), whose session folder still exists; null when there is none (then
 * --continue). The record is agent-writable: only a well-formed session id
 * comes out.
 */
export function grokLastPromptedSession(configDir: string, folders: string[]): string | null {
  const sessions = path.join(configDir, GROK_SESSIONS_DIR);
  const wanted = new Set(folders.filter(Boolean));
  let names: string[];
  try {
    names = fs.readdirSync(sessions);
  } catch {
    return null;
  }
  let best: { at: string; id: string } | null = null;
  for (const name of names) {
    let folder: string;
    try {
      folder = decodeURIComponent(name);
    } catch {
      continue;
    }
    if (!wanted.has(folder)) continue;
    const dir = path.join(sessions, name);
    for (const line of readTail(path.join(dir, GROK_PROMPT_HISTORY)).split('\n').reverse()) {
      let rec: { session_id?: unknown; timestamp?: unknown };
      try {
        rec = JSON.parse(line) as typeof rec;
      } catch {
        continue;
      }
      const id = rec?.session_id;
      if (!isGrokSessionId(id)) continue;
      if (!fs.existsSync(path.join(dir, id))) continue;
      const at = typeof rec.timestamp === 'string' ? rec.timestamp : '';
      if (!best || at > best.at) best = { at, id };
      break;
    }
  }
  return best?.id ?? null;
}

function readTail(file: string): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, PROMPT_HISTORY_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}
