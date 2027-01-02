// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// antigravity.ts - a Tweakable-managed private copy of Google's UNMODIFIED
// Antigravity CLI (`agy`) for the terminal panel (the same pattern as Claude
// Code, claude-code.ts, Codex, codex.ts, and Grok Build, grok.ts). The user
// signs in to their OWN Google account (free, or a Google AI plan) through
// Antigravity's own flow; the core never reads, stores or forwards that login.
//
// What this module owns (the download is antigravity-install.ts, the hook
// program claude-hook.ts, the command tool's server antigravity-mcp.ts, the
// update channel antigravity-updates.ts, the self-test antigravity-check.ts):
//   - a PINNED version, one binary per platform downloaded from Google (the
//     exact URL + SHA-512 of its release manifest, no npm) into
//     <dataRoot>/tools/antigravity/<version>/ - never on PATH, launched by
//     absolute path;
//   - its OWN home, <dataRoot>/antigravity-home/. Antigravity has no variable
//     for its config folder: it writes under $HOME (.gemini/, .config/), so
//     the core gives it this folder as HOME (Windows: USERPROFILE + APPDATA) -
//     the user's own ~/.gemini is never read or touched;
//   - its off switches as env vars + per-launch settings (antigravityEnv,
//     antigravityLaunchArgs), and its cage scope per platform;
//   - the files it loads from its home: our hooks, our command tool's MCP
//     server, our instructions (written before each start);
//   - what its hooks mean for us (antigravityTurnSignal) and what our hook
//     answers for each of its tools (antigravityToolDecision);
//   - our instructions as its two global rules files, inside the limits it
//     applies without a word (antigravitySessionRules);
//   - what the panel needs from its sign-in: the link it prints
//     (antigravitySignInLinkWatcher), whether a start opens on its prompt
//     (antigravityOpensOnPrompt) and, if not, when the user has reached it
//     (watchAntigravityReady).
//
// Its built-in command tool cannot run in our cage (Linux and macOS: it needs
// a pseudo-terminal; Windows: it creates a desktop), so our hook denies it and
// a core-owned MCP server offers a command tool that runs on pipes
// (ANTIGRAVITY_COMMAND_TOOL).
//==============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TurnSignal } from './agent-turn';
import type { ContainmentScope } from './containment';
import {
  agentCageEnv,
  type AgentSessionLock,
  type AgentSessionLockResult,
  fileOrNull,
  linuxAgentCageScope,
  macAgentCageScope,
  plainHttpsUrl,
  winAgentCageScope,
  withVendorHosts,
} from './agent-cli';
import { readFileBelow, removeFileBelow, writeFileAtomic, writeFileBelow } from './atomic-file';
import { pidAlive } from './agent-updates';
import { agentHookCommand } from './agent-hooks';
import { executableMagicOk, isAgentReleaseVersion, isSha512Hex } from './agent-download';
import { stripTerminalEscapes } from './agent-prompts';
import { CAGED_REALPATH_FLAGS, type NodeInvocation } from './node-runtime';
import { compareVersions } from './version-compare';

/**
 * The pinned Antigravity version: the first install and the fallback. Bump it
 * here, with ANTIGRAVITY_PIN, only after testing the new version.
 */
export const ANTIGRAVITY_VERSION = '1.5.25';

/**
 * A build of Antigravity as Google's release manifest names it.
 */
export type AntigravityManifestName =
  | 'linux_amd64'
  | 'linux_amd64_musl'
  | 'linux_arm64'
  | 'darwin_arm64'
  | 'darwin_amd64'
  | 'windows_amd64'
  | 'windows_arm64';

export interface AntigravityDownload {
  /**
   * The exact file: a .tar.gz holding the one file `antigravity` (Linux,
   * macOS), a bare .exe (Windows).
   */
  url: string;
  /**
   * The SHA-512 of that file, lower-case hex.
   */
  sha512: string;
}

/**
 * Where Google serves the builds; a download URL anywhere else is refused
 * (isAntigravityDownloadUrl).
 */
export const ANTIGRAVITY_DOWNLOAD_PREFIX =
  'https://storage.googleapis.com/antigravity-public/antigravity-cli/';

const PIN_BASE = `${ANTIGRAVITY_DOWNLOAD_PREFIX}1.5.25-4542227695927296`;

/**
 * The download of each ANTIGRAVITY_VERSION build: the URL + SHA-512 Google's
 * manifest gives for that release, each one checked against a real download.
 * The manifest only names the newest release and the storage bucket cannot be
 * listed, so the pin has to carry the URL itself. Bump together with
 * ANTIGRAVITY_VERSION, all seven.
 */
export const ANTIGRAVITY_PIN: Readonly<Record<AntigravityManifestName, AntigravityDownload>> = {
  linux_amd64: {
    url: `${PIN_BASE}/linux-x64/cli_linux_x64.tar.gz`,
    sha512:
      'b14aeb6be86ba4111ed327e18c6b7b624bb17d34dbf9d72b9e3abb77af7caf11' +
      '08a45fe6f480764f1e95adeb684bc4112642bc0ce4d5a7637a6eef74edf85e0a',
  },
  linux_amd64_musl: {
    url: `${PIN_BASE}/linux-x64-musl/cli_linux_x64_musl.tar.gz`,
    sha512:
      '2b61481376d21aae1bd1f940b23b10a84aa7c123e7fd6c07983b9de1899969ea' +
      'bdc1a19a480d4aa94a30eed02ab7f4a6eefae5922c67f486aea93fb8b5f8820a',
  },
  linux_arm64: {
    url: `${PIN_BASE}/linux-arm/cli_linux_arm64.tar.gz`,
    sha512:
      'dc0b974affde9623b159eec34d72fd48f0d220538a7fa60c68ff78615e65b732' +
      'a3e02069f0c46c3c7d25493a19f9a6da6fe60dd71d35dc3eb1dc5718b747d446',
  },
  darwin_arm64: {
    url: `${PIN_BASE}/darwin-arm/cli_mac_arm64.tar.gz`,
    sha512:
      'e007426b67a3fbff14bd954c1061cb839b3229562731a5a4968448bddcf4a68c' +
      '0d6d55e5ed6de0bbf049673e31a4fd3b50522848b6e0c142996ed79352c2e40a',
  },
  darwin_amd64: {
    url: `${PIN_BASE}/darwin-x64/cli_mac_x64.tar.gz`,
    sha512:
      '243220c0275aa4349300cbbe9e59da3ed0eb60c753d0acaada777aa5bfe5862a' +
      '03cc883df19e2cd126ed3e537d10faf1d38681ec61cb0e4edf278fb6300ccac5',
  },
  windows_amd64: {
    url: `${PIN_BASE}/windows-x64/cli_windows_x64.exe`,
    sha512:
      'e1fed5a7e87a1235822a3714f898481bffa0597be98fa72bc6b1fce7e31930da' +
      'f1b0d47c1d6ba949202d8853862551b3c9ab382d7c935a7af0e1d0bbc646f2e5',
  },
  windows_arm64: {
    url: `${PIN_BASE}/windows-arm/cli_windows_arm64.exe`,
    sha512:
      'c8483184c71401b8dd8aff99e4fa5cefe0b927cc0cae5e872a023ca2628ed6e6' +
      'd886f1884a307dab6e824c4cd4dbe01a36176135d72aebed717d48da15f1d401',
  },
};

/**
 * An Antigravity version as the core installs it: X.Y.Z (what the manifest and
 * `agy --version` give).
 */
export function isAntigravityVersion(v: unknown): v is string {
  return isAgentReleaseVersion(v);
}

export interface AntigravityPaths {
  /**
   * <dataRoot>/tools/antigravity - every installed version lives under it
   * (removing it = uninstall).
   */
  toolsDir: string;
  /**
   * <toolsDir>/<version> - that version's binary.
   */
  installDir: string;
  /**
   * <dataRoot>/antigravity-home - its HOME: the login, the conversations, its
   * settings and logs (.gemini/), and what we write for it there.
   */
  homeDir: string;
}

export function antigravityPaths(
  dataRoot: string,
  version: string = ANTIGRAVITY_VERSION,
): AntigravityPaths {
  const toolsDir = path.join(dataRoot, 'tools', 'antigravity');
  return {
    toolsDir,
    installDir: path.join(toolsDir, version),
    homeDir: path.join(dataRoot, 'antigravity-home'),
  };
}

/**
 * Antigravity's global customization folder in its home (~/.gemini/config):
 * where it loads hooks.json, mcp_config.json and its global rules from.
 */
export function antigravityConfigDir(homeDir: string): string {
  return path.join(homeDir, '.gemini', 'config');
}

/**
 * Our hooks: ~/.gemini/config/hooks.json (Antigravity loads no hook from its
 * settings file, and has no flag for one).
 */
export function antigravityHookFilePath(homeDir: string): string {
  return path.join(antigravityConfigDir(homeDir), 'hooks.json');
}

/**
 * Its MCP servers: ~/.gemini/config/mcp_config.json - where the core
 * registers its command tool's server.
 */
export function antigravityMcpFilePath(homeDir: string): string {
  return path.join(antigravityConfigDir(homeDir), 'mcp_config.json');
}

/**
 * Our contract: ~/.gemini/config/AGENTS.md, a global rules file - it goes
 * into the model's system instruction (measured 1.5.25, as does the app's own
 * AGENTS.md, which Antigravity finds itself by walking up from the working
 * folder). Antigravity has no flag that appends a prompt. Its limits:
 * ANTIGRAVITY_RULES_FILE_MAX_BYTES per file, ANTIGRAVITY_RULES_BUDGET_CHARS
 * for all of them.
 */
export function antigravityRulesFilePath(homeDir: string): string {
  return path.join(antigravityConfigDir(homeDir), 'AGENTS.md');
}

/**
 * What changes from one start to the next (the apply mode, who the user is,
 * the shared folders...): ~/.gemini/config/GEMINI.md, a second global rules
 * file - it comes right after the contract in the system instruction
 * (measured 1.5.25; a third one, ~/.gemini/GEMINI.md, comes before both).
 */
export function antigravitySessionRulesFilePath(homeDir: string): string {
  return path.join(antigravityConfigDir(homeDir), 'GEMINI.md');
}

/**
 * Written by Antigravity once its first-run screens are done (its terms, with
 * the Interactions-data box): ~/.gemini/antigravity-cli/cache/onboarding.json,
 * `{"onboardingComplete": true, ...}` (measured 1.5.25: there in a signed-in
 * home, absent in a signed-out one).
 */
export function antigravityOnboardingFilePath(homeDir: string): string {
  return path.join(homeDir, '.gemini', 'antigravity-cli', 'cache', 'onboarding.json');
}

/**
 * The file Antigravity keeps its login in when the keyring is off
 * (ANTIGRAVITY_OFF_ENV): ~/.gemini/antigravity-cli/antigravity-oauth-token,
 * 0600. The core only checks that it exists - it never reads it.
 */
export function antigravityTokenFilePath(homeDir: string): string {
  return path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
}

// ---- Platform ---------------------------------------------------------------
/**
 * One of Google's builds, as the install needs to know it.
 */
export interface AntigravityPlatform {
  /**
   * Google's manifest name for the build.
   */
  manifest: AntigravityManifestName;
  /**
   * What the download is: an archive holding the one binary, or the binary.
   */
  archive: 'tar.gz' | 'exe';
  /**
   * The binary's file name in the install folder (the archive's own name for
   * it; the Windows download is saved under this name).
   */
  bin: 'antigravity' | 'antigravity.exe';
}

/**
 * The C library a Linux build must be made for. Google's default Linux builds
 * are linked to glibc; a separate musl build exists for x64 only.
 */
export type AntigravityLibc = 'glibc' | 'musl';

/**
 * The glibc loader a default Linux build names as its ELF interpreter
 * (measured 1.5.25, x64: /lib64/ld-linux-x86-64.so.2). Where that file is
 * missing the default build cannot start at all.
 */
export function antigravityGlibcLoader(arch: string): string | null {
  if (arch === 'x64') return '/lib64/ld-linux-x86-64.so.2';
  if (arch === 'arm64') return '/lib/ld-linux-aarch64.so.1';
  return null;
}

/**
 * This Linux machine's C library, for picking the build: glibc when the
 * default build's loader is there. Asked of the machine, not of the running
 * process - the core's bundled node is a musl build that runs on both.
 */
export function antigravityHostLibc(
  arch: string = process.arch,
  exists: (p: string) => boolean = fs.existsSync,
): AntigravityLibc {
  const loader = antigravityGlibcLoader(arch);
  return loader && exists(loader) ? 'glibc' : 'musl';
}

/**
 * Google's build for a Node platform + arch (+ the C library on Linux); null
 * where it has none (Linux arm64 on musl, any other system).
 */
export function antigravityPlatform(
  platform: string,
  arch: string,
  libc: AntigravityLibc = 'glibc',
): AntigravityPlatform | null {
  if (arch !== 'x64' && arch !== 'arm64') return null;
  if (platform === 'linux') {
    if (libc === 'musl') {
      if (arch !== 'x64') return null;
      return { manifest: 'linux_amd64_musl', archive: 'tar.gz', bin: 'antigravity' };
    }
    return {
      manifest: arch === 'x64' ? 'linux_amd64' : 'linux_arm64',
      archive: 'tar.gz',
      bin: 'antigravity',
    };
  }
  if (platform === 'darwin') {
    return {
      manifest: arch === 'x64' ? 'darwin_amd64' : 'darwin_arm64',
      archive: 'tar.gz',
      bin: 'antigravity',
    };
  }
  if (platform === 'win32') {
    return {
      manifest: arch === 'x64' ? 'windows_amd64' : 'windows_arm64',
      archive: 'exe',
      bin: 'antigravity.exe',
    };
  }
  return null;
}

/**
 * The platforms the core OFFERS Antigravity on: where its cage launch is
 * built. Linux, macOS and Windows (the AppContainer, its own command tool
 * replaced by ours there too - antigravity-mcp.ts).
 * macOS comes with one known gap (measured, 1.5.25): Antigravity exits at
 * every start unless it may listen on two loopback ports, it has no option
 * for that, and the only Seatbelt rule that lets it listen admits every local
 * address, for every program of the cage (sandbox.ts allowLoopbackListen). So
 * its sessions are the one place a caged agent may listen on macOS - a
 * command it runs could accept a connection from the local network - and the
 * Assistant says so before the user picks it there (shell ai-text.ts
 * antigravityMacWarning, in AiSettings.svelte and TerminalPanel.svelte).
 */
export const ANTIGRAVITY_PLATFORMS: readonly NodeJS.Platform[] = ['linux', 'darwin', 'win32'];

/**
 * This machine's build, or null where the core does not offer Antigravity or
 * Google has no build for it.
 */
export function currentAntigravityPlatform(
  platform: string = process.platform,
  arch: string = process.arch,
  libc: AntigravityLibc = platform === 'linux' ? antigravityHostLibc(arch) : 'glibc',
): AntigravityPlatform | null {
  if (!ANTIGRAVITY_PLATFORMS.includes(platform as NodeJS.Platform)) return null;
  return antigravityPlatform(platform, arch, libc);
}

/**
 * The absolute path of the installed binary inside an install dir (no check
 * that it exists).
 */
export function antigravityBinaryPath(installDir: string, plat: AntigravityPlatform): string {
  return path.join(installDir, plat.bin);
}

/**
 * The installed binary for this machine, or null when it is not installed.
 */
export function findAntigravityBinary(
  installDir: string,
  plat: AntigravityPlatform | null,
): string | null {
  return plat ? fileOrNull(antigravityBinaryPath(installDir, plat)) : null;
}

// ---- Download ---------------------------------------------------------------
/**
 * Google's release manifests, one small JSON per build, no sign-in:
 * `{version, url, sha512}` of the NEWEST release only (what its own installer
 * reads).
 */
export const ANTIGRAVITY_MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';

export function antigravityManifestUrl(plat: AntigravityPlatform): string {
  return `${ANTIGRAVITY_MANIFEST_BASE}/${plat.manifest}.json`;
}

/**
 * Whether a URL is one of Google's Antigravity downloads: https, in its
 * public bucket, a plain path (no query, no "..").
 */
export function isAntigravityDownloadUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 400) return false;
  if (!raw.startsWith(ANTIGRAVITY_DOWNLOAD_PREFIX)) return false;
  const rest = raw.slice(ANTIGRAVITY_DOWNLOAD_PREFIX.length);
  return /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)+$/.test(rest) && !rest.includes('..');
}

export interface AntigravityManifest extends AntigravityDownload {
  version: string;
}

/**
 * Parse a release manifest; null for anything that is not a well-formed one
 * (a version we can install, a download in Google's bucket, a SHA-512).
 */
export function parseAntigravityManifest(text: string): AntigravityManifest | null {
  try {
    return asAntigravityManifest(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * A parsed value as a release (only its three fields, checked as
 * parseAntigravityManifest says), or null. Also how the update channel reads
 * back the releases it recorded (antigravity-updates.ts).
 */
export function asAntigravityManifest(value: unknown): AntigravityManifest | null {
  const m = value as { version?: unknown; url?: unknown; sha512?: unknown } | null;
  if (!m || typeof m !== 'object') return null;
  if (!isAntigravityVersion(m.version) || !isAntigravityDownloadUrl(m.url)) return null;
  if (typeof m.sha512 !== 'string' || !isSha512Hex(m.sha512)) return null;
  return { version: m.version, url: m.url, sha512: m.sha512 };
}

/**
 * The download of the pinned version for a build; null for any other version
 * (an update-channel version comes with its own manifest).
 */
export function antigravityPinnedDownload(
  version: string,
  plat: AntigravityPlatform,
): AntigravityDownload | null {
  return version === ANTIGRAVITY_VERSION ? (ANTIGRAVITY_PIN[plat.manifest] ?? null) : null;
}

/**
 * Whether the first bytes of a DOWNLOAD are what that build's file is: gzip
 * for the archives, PE "MZ" for the Windows binary (measured on all seven
 * 1.5.25 downloads) - an error page is refused before anything else looks at
 * it.
 */
export function antigravityDownloadMagicOk(plat: AntigravityPlatform, head: Uint8Array): boolean {
  if (plat.archive === 'tar.gz') return head[0] === 0x1f && head[1] === 0x8b;
  return head[0] === 0x4d && head[1] === 0x5a;
}

/**
 * Whether the first bytes of an installed BINARY are an executable for that
 * build's system (ELF, 64-bit Mach-O, PE "MZ"): what came out of an archive is
 * checked again before it is put in place.
 */
export function antigravityBinaryMagicOk(plat: AntigravityPlatform, head: Uint8Array): boolean {
  const m = plat.manifest;
  return executableMagicOk(
    m.startsWith('linux') ? 'linux' : m.startsWith('darwin') ? 'macos' : 'windows',
    head,
  );
}

/**
 * The version a binary reports (`agy --version` prints the bare version,
 * "1.5.25" - on any line: a run's output may hold a warning first), or null
 * when the output has no such line.
 */
export function parseAntigravityVersion(stdout: string): string | null {
  const m = /^(\d+\.\d+\.\d+)\s*$/m.exec(stdout.trim());
  return m ? m[1] : null;
}

// ---- Env --------------------------------------------------------------------
/**
 * Env vars that would change WHICH account / endpoint / config Antigravity
 * uses - stripped from the inherited env: AGY_* (AGY_ADC_AUTH, its gateway
 * and theme switches), ANTIGRAVITY_*, GEMINI_* (GEMINI_API_KEY would bill
 * the user's API key instead of their account - an API key belongs to our
 * own chat), GOOGLE_* (GOOGLE_GEMINI_BASE_URL sends the model traffic
 * elsewhere; the Google Cloud credentials and project variables) and
 * CLOUD_CODE_*.
 */
export function isAntigravityOverrideEnv(name: string): boolean {
  const n = name.toUpperCase();
  return ['AGY_', 'ANTIGRAVITY_', 'GEMINI_', 'GOOGLE_', 'CLOUD_CODE_'].some((p) => n.startsWith(p));
}

/**
 * Antigravity features turned OFF by env (both measured, Linux + Windows; the
 * self-test, antigravity-check.ts, checks each name is still in the binary -
 * an unknown env var is silently ignored):
 *   AGY_CLI_DISABLE_AUTO_UPDATE=true: no background self-update at each start
 *     - the core pins the version (its install folder is read-only in the cage
 *     anyway). The value must be the word `true`: `1` is ignored;
 *   AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true: the login is a file in its home,
 *     never the system keyring - so a start can neither pick up nor overwrite
 *     the user's own `agy` sign-in.
 */
export const ANTIGRAVITY_OFF_ENV: Readonly<Record<string, string>> = {
  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
};

/**
 * The variables that make `homeDir` Antigravity's home on a platform: HOME
 * and, so nothing aims at the user's real ~/.config, the XDG folders inside
 * it; Windows: USERPROFILE + APPDATA (measured there: with both moved it
 * writes nowhere else) and HOME.
 */
export function antigravityHomeEnv(
  homeDir: string,
  platform: string = process.platform,
): Record<string, string> {
  if (platform === 'win32') {
    return {
      HOME: homeDir,
      USERPROFILE: homeDir,
      APPDATA: path.win32.join(homeDir, 'AppData', 'Roaming'),
    };
  }
  return {
    HOME: homeDir,
    XDG_CONFIG_HOME: path.posix.join(homeDir, '.config'),
    XDG_DATA_HOME: path.posix.join(homeDir, '.local', 'share'),
    XDG_STATE_HOME: path.posix.join(homeDir, '.local', 'state'),
    XDG_CACHE_HOME: path.posix.join(homeDir, '.cache'),
  };
}

/**
 * The env Antigravity runs with: the terminal's base env (secrets already
 * scrubbed by the caller) minus any override, plus its home
 * (antigravityHomeEnv) and ANTIGRAVITY_OFF_ENV.
 */
export function antigravityEnv(
  base: Record<string, string>,
  homeDir: string,
  platform: string = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (!isAntigravityOverrideEnv(k)) out[k] = v;
  return { ...out, ...antigravityHomeEnv(homeDir, platform), ...ANTIGRAVITY_OFF_ENV };
}

/**
 * Windows, in the cage: Antigravity must not start the browser itself. It
 * does with `rundll32 url.dll,FileProtocolHandler <url>` after "Google OAuth",
 * and from the cage that WORKS when Edge is the default browser (measured
 * 1.5.25): an Edge with the cage's token, which cannot load anything - a
 * gray, empty window beside the real page the core opens
 * (antigravitySignInLinkWatcher). With Chrome as the default nothing opens.
 * With SSH_CONNECTION set it takes the session for SSH (`ssh=true` in its log)
 * and opens no browser, but prints the same link (measured).
 */
export const ANTIGRAVITY_WIN_NO_BROWSER_ENV: Readonly<Record<string, string>> = {
  SSH_CONNECTION: '127.0.0.1 50000 127.0.0.1 22',
};

/**
 * The env additions in the cage: agent-cli.ts agentCageEnv (the proxy, the
 * run scratch as TMPDIR), but its HOME stays Antigravity's own home - the
 * other terminal agents get the run scratch as HOME there; this one keeps its
 * whole state under HOME. Windows: ANTIGRAVITY_WIN_NO_BROWSER_ENV too.
 */
export function antigravityCageEnv(
  proxyEnv: Record<string, string>,
  scratchDir: string,
  homeDir: string,
  platform: string = process.platform,
): Record<string, string> {
  return {
    ...agentCageEnv(proxyEnv, scratchDir),
    ...antigravityHomeEnv(homeDir, platform),
    ...(platform === 'win32' ? ANTIGRAVITY_WIN_NO_BROWSER_ENV : {}),
  };
}

// ---- Hooks ------------------------------------------------------------------
/**
 * Antigravity's hook events the core listens to (agent-hooks.ts):
 *   PreInvocation: before each model call of a turn - the first one
 *     (`invocationNum` 0) is the turn's start, and where the turn's context is
 *     injected;
 *   Stop: the turn ended;
 *   PreToolUse: before every tool call - our hook must answer a decision.
 * Not listened to: SessionStart (it fires with the first PROMPT of a new
 * conversation, not when the program is up, and never for a resumed one - so
 * it says nothing PreInvocation does not), PostToolUse, PostInvocation.
 * Esc / Ctrl+C fire no hook at all (measured 1.5.25): an interrupted turn ends
 * through the panel's own fallback, as for Claude Code.
 */
export const ANTIGRAVITY_HOOK_EVENTS: readonly string[] = ['PreInvocation', 'Stop', 'PreToolUse'];

/**
 * The hook that can hand the turn's context to the model: a PreInvocation
 * hook's `injectSteps` system message reaches it before the call (measured).
 * The message stays in the conversation, so it is sent only when it changed.
 */
export const ANTIGRAVITY_CONTEXT_HOOK = 'PreInvocation';

/**
 * The argument that tells the hook program (claude-hook.ts) it runs for
 * Antigravity: other event names, and a decision owed on every PreToolUse.
 */
export const ANTIGRAVITY_HOOK_FLAG = '--antigravity';

/**
 * Seconds Antigravity waits for our hook (the hook program gives up after
 * 3 s itself).
 */
export const ANTIGRAVITY_HOOK_TIMEOUT_S = 10;

/**
 * What a forwarded hook event means for the turn, for the core's turn tracking
 * (terminal-agents.ts TERMINAL_AGENTS `hookSignals`): a turn starts on its
 * first model call and ends on Stop. The hook program forwards only a turn's
 * FIRST PreInvocation (`invocationNum` 0; the later ones follow its tool
 * calls) and its Stop (claude-hook.ts), so each forwarded event is one signal.
 */
export const ANTIGRAVITY_HOOK_SIGNALS: Readonly<Record<string, TurnSignal>> = {
  PreInvocation: 'turn-start',
  Stop: 'turn-end',
};

/**
 * The name our hooks carry in hooks.json (a file of NAMED hooks: ours is
 * replaced at each start, any other name is left alone).
 */
export const ANTIGRAVITY_HOOK_NAME = 'tweakable';

/**
 * The hook's command: the bundled node running the hook program with
 * ANTIGRAVITY_HOOK_FLAG. Antigravity has no exec form - it runs the string
 * through a shell, `sh -c` (Linux, macOS) or `cmd /s /c` (Windows):
 *   POSIX: the quoted invocation (agent-hooks.ts hookCommand: on Linux the
 *     musl loader first, the bundled node's env set inline);
 *   Windows: a BARE `node` - in the AppContainer cmd.exe cannot start a
 *     program named by its full path under the user's folders ("Access is
 *     denied", measured), a PATH lookup works: the bundled node's folder is
 *     first on the agent's PATH. The script's own path is only an argument.
 */
export function antigravityHookCommand(
  node: NodeInvocation,
  script: string,
  platform: string = process.platform,
): string {
  return agentHookCommand(node, script, ANTIGRAVITY_HOOK_FLAG, platform);
}

/**
 * Our named hook: the command on every ANTIGRAVITY_HOOK_EVENTS event.
 * PreToolUse entries are grouped under a matcher ("*" = every tool); the
 * other events take the handler directly.
 */
export function antigravityHookEntry(command: string): Record<string, unknown> {
  const handler = { type: 'command', command, timeout: ANTIGRAVITY_HOOK_TIMEOUT_S };
  return Object.fromEntries(
    ANTIGRAVITY_HOOK_EVENTS.map((event) => [
      event,
      event === 'PreToolUse' ? [{ matcher: '*', hooks: [handler] }] : [handler],
    ]),
  );
}

/**
 * The object a JSON file's text holds; an unreadable or non-object text (or no
 * file: null) starts again from an empty object.
 */
function jsonObjectOf(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* not JSON: replaced */
  }
  return {};
}

/**
 * hooks.json's text with our named hook in it: `existing` (the file's text,
 * null when there is none) keeps its other named hooks (the user's own, made
 * in Antigravity); ours is replaced whole.
 */
export function antigravityHooksWithOurs(existing: string | null, command: string): string {
  const hooks = jsonObjectOf(existing);
  hooks[ANTIGRAVITY_HOOK_NAME] = antigravityHookEntry(command);
  return `${JSON.stringify(hooks, null, 2)}\n`;
}

/**
 * Write a file of its home whole (writeFileBelow: the agent can write there,
 * so a link on the way is refused; replaced in one step, so an Antigravity
 * starting meanwhile never reads half of it). Returns the file.
 */
function writeHomeFile(homeDir: string, file: string, text: string): string {
  writeFileBelow(homeDir, file, text);
  return file;
}

/**
 * A file of its home, to keep its other entries: null when it is not there,
 * or is not a plain file (a link: never read through - the write that
 * follows replaces it).
 */
function readHomeFile(homeDir: string, file: string): string | null {
  try {
    return readFileBelow(homeDir, file);
  } catch {
    return null;
  }
}

/**
 * Put our hook into hooks.json (antigravityHooksWithOurs); returns the file.
 * Before each start: Antigravity has no flag or env var that adds a hook, and
 * the agent can edit the file (our hooks are guidance; the gate is git-based).
 */
export function writeAntigravityHookFile(homeDir: string, command: string): string {
  const file = antigravityHookFilePath(homeDir);
  return writeHomeFile(
    homeDir,
    file,
    antigravityHooksWithOurs(readHomeFile(homeDir, file), command),
  );
}

function writeRulesFile(homeDir: string, file: string, text: string): string {
  if (!text.trim()) {
    removeFileBelow(homeDir, file);
    return file;
  }
  return writeHomeFile(homeDir, file, `${text.trimEnd()}\n`);
}

/**
 * Write our contract as its global rules file (antigravityRulesFilePath),
 * whole; none = the file removed. Returns the file.
 */
export function writeAntigravityRulesFile(homeDir: string, instructions: string): string {
  return writeRulesFile(homeDir, antigravityRulesFilePath(homeDir), instructions);
}

/**
 * Write this start's rules (antigravitySessionRulesFilePath), whole; none =
 * the file removed. Returns the file.
 */
export function writeAntigravitySessionRulesFile(homeDir: string, rules: string): string {
  return writeRulesFile(homeDir, antigravitySessionRulesFilePath(homeDir), rules);
}

// ---- Its limits on rules ----------------------------------------------------
/**
 * Antigravity cuts a rules file after this many bytes, without a word
 * (measured 1.5.25: of a 30,000-byte file the model gets the first 24,000;
 * its built-in docs name the limit). The app's own AGENTS.md included.
 */
export const ANTIGRAVITY_RULES_FILE_MAX_BYTES = 24_000;

/**
 * What all rules files may hold together (its docs: 20,000 tokens; measured
 * 1.5.25: 59,800 characters load, 63,800 do not). Past it a WHOLE file is
 * dropped, again without a word - and not always the last one: in one
 * measurement it was our contract.
 */
export const ANTIGRAVITY_RULES_BUDGET_CHARS = 60_000;

/**
 * Kept free in that budget: the tags Antigravity wraps each file in, and what
 * a different way of counting could cost.
 */
const RULES_BUDGET_MARGIN = 2_000;

const utf8Bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

/**
 * How many bytes this start's rules may take beside a contract of
 * `contractBytes`: what the budget leaves once the app's own AGENTS.md has
 * its full share (one file's limit - Antigravity cuts it there), and never
 * more than one file holds. The full share whatever the file's size today:
 * Antigravity reads it live and the agent may grow it during the session -
 * over the budget, a whole file would be dropped, maybe our contract.
 */
export function antigravitySessionRulesMaxBytes(contractBytes: number): number {
  const left =
    ANTIGRAVITY_RULES_BUDGET_CHARS -
    RULES_BUDGET_MARGIN -
    ANTIGRAVITY_RULES_FILE_MAX_BYTES -
    Math.min(contractBytes, ANTIGRAVITY_RULES_FILE_MAX_BYTES);
  return Math.max(0, Math.min(ANTIGRAVITY_RULES_FILE_MAX_BYTES, left));
}

/**
 * The note for an app whose AGENTS.md is longer than Antigravity reads, ''
 * when it fits: the model can read the rest itself, so it is told to, from
 * the line the cut falls in.
 */
export function antigravityAppInstructionsNote(appInstructions: string): string {
  const bytes = utf8Bytes(appInstructions);
  if (bytes <= ANTIGRAVITY_RULES_FILE_MAX_BYTES) return '';
  const given = Buffer.from(appInstructions, 'utf8')
    .subarray(0, ANTIGRAVITY_RULES_FILE_MAX_BYTES)
    .toString('utf8');
  const line = given.split('\n').length;
  return (
    `**This app's \`AGENTS.md\` is longer than what you were given.** You have only its first ` +
    `${ANTIGRAVITY_RULES_FILE_MAX_BYTES} bytes; the file is ${bytes} bytes long. Before you ` +
    `change anything, read the rest of \`AGENTS.md\` in the app folder with your file tool, ` +
    `from line ${line} to its end: it is part of your instructions.`
  );
}

export interface AntigravitySessionRules {
  /**
   * The text of antigravitySessionRulesFilePath.
   */
  text: string;
  /**
   * The imported files left out of it for want of room (the model is told to
   * read them itself), and whether fixed blocks had to go too.
   */
  importsLeftOut: string[];
  blocksLeftOut: number;
}

/**
 * The file an import block names (app-instructions.ts: "[Imported from
 * `<file>` - ..."), or null.
 */
function importedFile(block: string): string | null {
  return /^\[Imported from `([^`]+)`/.exec(block)?.[1] ?? null;
}

/**
 * This start's rules, fitted to `maxBytes` (pure): the fixed `blocks` in
 * order (assistant.ts buildAntigravityRules: the apply mode, who the user is,
 * the AGENTS.md note, the shared folders, the app's log, the app copy's
 * command - empty ones skipped), then the files the app's AGENTS.md imports
 * with `@<path>` (Antigravity does not load those itself). An import that
 * does not fit is not cut: it is named in a closing line telling the model to
 * read it. A fixed block that does not fit is left out (never cut either) -
 * the caller logs it.
 */
export function antigravitySessionRules(
  blocks: readonly string[],
  imports: readonly string[],
  maxBytes: number,
): AntigravitySessionRules {
  const parts: string[] = [];
  let used = 0;
  const fits = (text: string) => used + utf8Bytes(text) + 2 <= maxBytes;
  const add = (text: string) => {
    parts.push(text);
    used += utf8Bytes(text) + 2;
  };
  let blocksLeftOut = 0;
  for (const block of blocks.map((b) => b.trim()).filter(Boolean)) {
    if (fits(block)) add(block);
    else blocksLeftOut++;
  }
  const importsLeftOut: string[] = [];
  const wanted = imports.map((i) => i.trim()).filter(Boolean);
  if (wanted.length) {
    const intro =
      "This app's `AGENTS.md` has `@<path>` lines: each one imports a file, which you do not " +
      'load yourself. The imported files:';
    // Room is kept for the closing line that names what did not fit.
    const named = wanted.map((i) => importedFile(i) ?? 'a file AGENTS.md names');
    const closing = (files: string[]) =>
      'These imported files did not fit here. Read each of them with your file tool before ' +
      `you change anything - they are part of your instructions:\n${files.map((f) => `- \`${f}\``).join('\n')}`;
    const reserve = utf8Bytes(closing(named)) + 2;
    const included: string[] = [];
    let size = utf8Bytes(intro) + 2;
    wanted.forEach((text, i) => {
      const cost = utf8Bytes(text) + 2;
      if (used + size + cost + reserve <= maxBytes) {
        included.push(text);
        size += cost;
      } else {
        importsLeftOut.push(named[i]);
      }
    });
    if (included.length) add([intro, ...included].join('\n\n'));
    if (importsLeftOut.length) {
      const text = closing(importsLeftOut);
      if (fits(text)) add(text);
      else blocksLeftOut++;
    }
  }
  return { text: parts.join('\n\n'), importsLeftOut, blocksLeftOut };
}

// ---- Its tools --------------------------------------------------------------
/**
 * Antigravity's built-in command tool. It cannot run in our cage (Linux and
 * macOS: every command gets a pseudo-terminal, which the cage refuses;
 * Windows: it creates a desktop, which an AppContainer may not), and no
 * setting changes how it runs - so our hook denies it and names
 * ANTIGRAVITY_COMMAND_TOOL.
 */
export const ANTIGRAVITY_BUILTIN_COMMAND_TOOL = 'run_command';

/**
 * Our command tool, served by a core-owned MCP server registered in its
 * mcp_config.json: commands run on pipes, inside the same cage. Antigravity
 * names an MCP tool `mcp_<server>_<tool>` for the model and for hooks
 * (measured: with these names the model picks it by itself).
 */
export const ANTIGRAVITY_MCP_SERVER = 'shell';

export const ANTIGRAVITY_MCP_TOOL = 'run';

export const ANTIGRAVITY_COMMAND_TOOL = `mcp_${ANTIGRAVITY_MCP_SERVER}_${ANTIGRAVITY_MCP_TOOL}`;

/**
 * The env vars our command tool's server reads (antigravity-mcp.ts): the
 * folder commands run in (the app folder), and the HOME they get (the run
 * scratch, as the other agents' commands - not Antigravity's own home, where
 * its login is).
 */
export const ANTIGRAVITY_MCP_CWD_ENV = 'TWEAKABLE_COMMAND_CWD';

export const ANTIGRAVITY_MCP_HOME_ENV = 'TWEAKABLE_COMMAND_HOME';

/**
 * Our server's entry in mcp_config.json: the bundled node running the server
 * program over stdio. Antigravity starts it itself, with no shell (so the full
 * path to node is fine, also in the Windows cage - measured), as its own child:
 * inside the same cage. `tools.<tool>.eager` puts the tool in what the model
 * is offered from the first request.
 */
export function antigravityMcpServerEntry(
  node: NodeInvocation,
  script: string,
  opts: { appDir: string; commandHome: string | null },
  platform: string = process.platform,
): Record<string, unknown> {
  const flags = platform === 'win32' ? [...CAGED_REALPATH_FLAGS] : [];
  return {
    command: node.file,
    args: [...flags, ...node.prefixArgs, script],
    env: {
      ...node.env,
      [ANTIGRAVITY_MCP_CWD_ENV]: opts.appDir,
      ...(opts.commandHome ? { [ANTIGRAVITY_MCP_HOME_ENV]: opts.commandHome } : {}),
    },
    tools: { [ANTIGRAVITY_MCP_TOOL]: { eager: true } },
  };
}

/**
 * mcp_config.json's text with our server in it: `existing` (the file's text,
 * null when there is none) keeps its other servers (the user's own, added
 * with `agy mcp add`); ours is replaced whole.
 */
export function antigravityMcpConfigWithOurs(
  existing: string | null,
  entry: Record<string, unknown>,
): string {
  const config = jsonObjectOf(existing);
  const servers = config.mcpServers;
  config.mcpServers = {
    ...(servers && typeof servers === 'object' && !Array.isArray(servers) ? servers : {}),
    [ANTIGRAVITY_MCP_SERVER]: entry,
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * Put our server into mcp_config.json (antigravityMcpConfigWithOurs), before
 * each start; returns the file.
 */
export function writeAntigravityMcpFile(homeDir: string, entry: Record<string, unknown>): string {
  const file = antigravityMcpFilePath(homeDir);
  return writeHomeFile(
    homeDir,
    file,
    antigravityMcpConfigWithOurs(readHomeFile(homeDir, file), entry),
  );
}

/**
 * Antigravity's own tools our hook denies, as Claude Code's workflows + cron
 * and Grok's workflow + scheduler are off: `schedule` (prompts re-run later),
 * `swarm` and the subagent tools (parallel agents of its own), `run_workflow`
 * (scripts on its embedded interpreter). They stay in what the model is
 * offered - only a hook can refuse them: the swarm plugin's switch and its
 * permission rules remove nothing (measured 1.5.25). Kept: web search.
 */
export const ANTIGRAVITY_DENIED_TOOLS: readonly string[] = [
  'schedule',
  'swarm',
  'run_workflow',
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
];

/**
 * What a PreToolUse hook answers. `auto_approve` runs the tool with no
 * prompt of Antigravity's own, also where it cannot ask (a headless run).
 */
export interface AntigravityToolDecision {
  decision: 'allow' | 'deny' | 'auto_approve';
  /**
   * For a denial: handed to the model word for word.
   */
  reason?: string;
}

/**
 * Our answer for a tool call. Antigravity REQUIRES a decision: a hook that
 * answers none denies the tool, a hook that fails to run lets it through
 * (measured) - the cage is the wall, this is the steering.
 *   its built-in command tool: denied, the reason names ours;
 *   our command tool: `auto_approve` - Antigravity's own prompt would hide the
 *     command line, and Tweakable's review + Apply is the approval;
 *   ANTIGRAVITY_DENIED_TOOLS: denied;
 *   anything else (its file tools, web search): allowed, also for a file
 *     outside the app folder - the cage decides what can be read.
 */
export function antigravityToolDecision(toolName: unknown): AntigravityToolDecision {
  if (toolName === ANTIGRAVITY_BUILTIN_COMMAND_TOOL) {
    return {
      decision: 'deny',
      reason:
        `${ANTIGRAVITY_BUILTIN_COMMAND_TOOL} is not available in this app. ` +
        `Use the ${ANTIGRAVITY_COMMAND_TOOL} tool to run shell commands.`,
    };
  }
  if (toolName === ANTIGRAVITY_COMMAND_TOOL) return { decision: 'auto_approve' };
  if (typeof toolName === 'string' && ANTIGRAVITY_DENIED_TOOLS.includes(toolName)) {
    return { decision: 'deny', reason: `${toolName} is turned off in this app.` };
  }
  return { decision: 'allow' };
}

// ---- One session on the machine --------------------------------------------
/**
 * Every app's core gives Antigravity the SAME home, and each start writes this
 * app's session rules and its command tool's folder there (the files above).
 * Antigravity reads its rules files again for EVERY request, and its
 * mcp_config.json again whenever the command tool's server starts (measured
 * with 1.5.25): a second app starting Antigravity would turn a running
 * session's instructions - and, once its server restarts, its command folder -
 * into the other app's. So one
 * Antigravity session on the machine at a time: a lock file in its tools
 * folder (outside the home, which the caged agent can write), held by the
 * core whose panel runs it, `{pid, token, app, at, yields}`.
 *
 * The user of the other app may take the session for it ("Stop it there and
 * start it here"): that core writes a request beside the lock, naming the
 * lock's token and its own app; the holder, which looks for one every second,
 * stops its session - like its user's own Stop - and so releases the lock.
 * `yields` in the lock says its holder does that (a core from before the
 * request does not: its lock is never taken by force, the rules above would
 * mix again). The caged agent cannot write either file.
 */
export const ANTIGRAVITY_SESSION_LOCK_FILE = 'session.lock';
/**
 * How often the holder refreshes the lock's `at` while its session runs.
 */
const ANTIGRAVITY_SESSION_LOCK_REFRESH_MS = 30 * 1000;
/**
 * A lock not refreshed for this long is stale whatever its pid (a crashed
 * core's pid can be reused by another process).
 */
export const ANTIGRAVITY_SESSION_LOCK_STALE_MS = 2 * 60 * 1000;
/**
 * Another app's request for the session, beside the lock: `{token, id, app,
 * at}` - `token` = the lock it asks for, `id` = this request (its writer
 * withdraws only its own).
 */
export const ANTIGRAVITY_SESSION_REQUEST_FILE = 'session.request';
/**
 * How often the holder looks for a request while its session runs.
 */
const ANTIGRAVITY_SESSION_REQUEST_CHECK_MS = 1000;
/**
 * How long the asking app waits for the lock to go: the holder's check, then
 * its agent's exit (a few seconds on Windows).
 */
const ANTIGRAVITY_SESSION_TAKEOVER_WAIT_MS = 20 * 1000;
/**
 * A request older than this is ignored by the holder: the app that wrote it
 * has stopped waiting (above), so the session would end for nothing. As long
 * as that wait, so that a holder still starting its session when the request
 * came honors it once it runs.
 */
export const ANTIGRAVITY_SESSION_REQUEST_VALID_MS = ANTIGRAVITY_SESSION_TAKEOVER_WAIT_MS;

interface SessionLockRecord {
  pid?: unknown;
  token?: unknown;
  app?: unknown;
  at?: unknown;
  yields?: unknown;
}

interface SessionRequestRecord {
  token?: unknown;
  id?: unknown;
  app?: unknown;
  at?: unknown;
}

function readSessionRecord(file: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Whether a record found in the lock file is another core's live session
 * (pure): its pid alive and not ours, refreshed within
 * ANTIGRAVITY_SESSION_LOCK_STALE_MS. Our own pid = a session of this core still
 * ending (a restart): ours to take over.
 */
export function antigravitySessionLockLive(
  held: SessionLockRecord | null,
  opts: { pid: number; now: number; isAlive: (pid: number) => boolean },
): boolean {
  return (
    !!held &&
    typeof held.pid === 'number' &&
    held.pid !== opts.pid &&
    typeof held.at === 'number' &&
    opts.now - held.at < ANTIGRAVITY_SESSION_LOCK_STALE_MS &&
    opts.now >= held.at - ANTIGRAVITY_SESSION_LOCK_STALE_MS &&
    opts.isAlive(held.pid)
  );
}

/**
 * The app a request asks the session for, when it names the lock `token` and
 * is recent (pure): '' = that app's name is unknown, null = no such request.
 */
export function antigravitySessionRequestedBy(
  request: SessionRequestRecord | null,
  token: string,
  now: number,
): string | null {
  if (!request || request.token !== token || typeof request.at !== 'number') return null;
  if (Math.abs(now - request.at) >= ANTIGRAVITY_SESSION_REQUEST_VALID_MS) return null;
  return typeof request.app === 'string' ? request.app : '';
}

/**
 * Take the machine's Antigravity session lock for `app` (its name, shown to
 * the user of another app that tries to start Antigravity meanwhile). The file
 * appears whole or not at all: written beside it, then hard-linked into place
 * (a link fails if the name exists). A stale record is removed and the link
 * tried once more.
 */
export function acquireAntigravitySessionLock(
  toolsDir: string,
  app: string,
  opts: { pid?: number; now?: number; isAlive?: (pid: number) => boolean } = {},
): AgentSessionLockResult {
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? pidAlive;
  const file = path.join(toolsDir, ANTIGRAVITY_SESSION_LOCK_FILE);
  const requestFile = path.join(toolsDir, ANTIGRAVITY_SESSION_REQUEST_FILE);
  const token = crypto.randomBytes(16).toString('hex');
  const record = (at: number) => JSON.stringify({ pid, token, app, at, yields: true });
  const temp = `${file}.${pid}-${token}`;
  const ours = () => readSessionRecord(file)?.token === token;
  fs.mkdirSync(toolsDir, { recursive: true });
  let held: SessionLockRecord | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    fs.writeFileSync(temp, record(opts.now ?? Date.now()));
    let linked = false;
    try {
      fs.linkSync(temp, file);
      linked = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    } finally {
      // Linked, `temp` is a second name of the lock itself: it goes, so a
      // refresh writes a new file and renames it over the lock.
      fs.rmSync(temp, { force: true });
    }
    if (linked) {
      // Its token tells this acquisition's file from a later holder's.
      const lock: AgentSessionLock = {
        refreshEveryMs: ANTIGRAVITY_SESSION_LOCK_REFRESH_MS,
        refresh: (now = Date.now()) => {
          if (!ours()) return;
          // Replaced whole (a rename), never read half-written.
          fs.writeFileSync(temp, record(now));
          fs.renameSync(temp, file);
        },
        release: () => {
          // A request for this lock is answered (or moot) once it goes.
          if (readSessionRecord(requestFile)?.token === token) {
            fs.rmSync(requestFile, { force: true });
          }
          if (ours()) fs.rmSync(file, { force: true });
        },
        requestCheckEveryMs: ANTIGRAVITY_SESSION_REQUEST_CHECK_MS,
        requestedBy: (now = Date.now()) =>
          antigravitySessionRequestedBy(readSessionRecord(requestFile), token, now),
      };
      return { lock };
    }
    held = readSessionRecord(file);
    const now = opts.now ?? Date.now();
    if (antigravitySessionLockLive(held, { pid, now, isAlive })) break;
    fs.rmSync(file, { force: true });
  }
  return {
    heldBy: typeof held?.app === 'string' ? held.app : '',
    yields: held?.yields === true,
  };
}

/**
 * Ask the core that runs Antigravity to give the session to `app` (its user
 * clicked "Stop it there and start it here"), then wait for its lock to go:
 * resolves once it is gone or no longer live, when `cancelled` says the start
 * was dropped, or after the wait - the caller then takes the lock the usual
 * way (acquireAntigravitySessionLock), which tells whether it worked. Nothing
 * is asked of a holder that does not yield, and no lock is removed here.
 */
export async function takeOverAntigravitySession(
  toolsDir: string,
  app: string,
  opts: {
    pid?: number;
    isAlive?: (pid: number) => boolean;
    cancelled?: () => boolean;
    waitMs?: number;
    pollMs?: number;
  } = {},
): Promise<void> {
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? pidAlive;
  const file = path.join(toolsDir, ANTIGRAVITY_SESSION_LOCK_FILE);
  const requestFile = path.join(toolsDir, ANTIGRAVITY_SESSION_REQUEST_FILE);
  // The holder to wait for: the same live lock, by its token.
  const holder = (): SessionLockRecord | null => {
    const held: SessionLockRecord | null = readSessionRecord(file);
    return antigravitySessionLockLive(held, { pid, now: Date.now(), isAlive }) ? held : null;
  };
  const held = holder();
  if (!held || held.yields !== true || typeof held.token !== 'string') return;
  const id = crypto.randomBytes(16).toString('hex');
  // Replaced whole, never read half-written.
  writeFileAtomic(requestFile, JSON.stringify({ token: held.token, id, app, at: Date.now() }));
  try {
    const until = Date.now() + (opts.waitMs ?? ANTIGRAVITY_SESSION_TAKEOVER_WAIT_MS);
    while (Date.now() < until && !opts.cancelled?.() && holder()?.token === held.token) {
      await new Promise<void>((resolve) => setTimeout(resolve, opts.pollMs ?? 200));
    }
  } finally {
    // Still ours (the holder removes it with its lock): withdrawn, so a holder
    // that answers late keeps its session.
    if (readSessionRecord(requestFile)?.id === id) fs.rmSync(requestFile, { force: true });
  }
}

// ---- Launch -----------------------------------------------------------------
/**
 * A model for --model: a model's id ("gemini-4-hydrogen", what Settings > AI
 * saves) or a row of `agy models`, which names a level too
 * ("gemini-4-hydrogen-high"). One argv element (no shell), but it comes from
 * settings, so anything else is dropped rather than passed through.
 */
export function isAntigravityModelArg(model: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(model);
}

/**
 * Does this --model value name its own level (a row of `agy models`)? Then no
 * --effort goes beside it. Measured 1.5.25: another level there is refused -
 * "--model gemini-4-hydrogen-high conflicts with --effort=low", a warning and
 * its default model in the TUI, exit 1 headless - while the id without a level
 * takes any level the model has.
 */
export function antigravityModelNamesEffort(model: string): boolean {
  return /-(low|medium|high|xhigh|max)$/.test(model);
}

/**
 * Antigravity's reasoning levels (--effort's own list).
 */
export const ANTIGRAVITY_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AntigravityEffort = (typeof ANTIGRAVITY_EFFORT_LEVELS)[number];

/**
 * The --effort value for a Settings > AI effort: Antigravity's own name, our
 * `ultra` as its top level `max`. null = none passed (the model's own).
 */
export function antigravityEffortArg(effort: string): AntigravityEffort | null {
  const e = effort === 'ultra' ? 'max' : effort;
  return (ANTIGRAVITY_EFFORT_LEVELS as readonly string[]).includes(e)
    ? (e as AntigravityEffort)
    : null;
}

/**
 * An Antigravity conversation id (a UUID, as --conversation takes it and as
 * every hook event carries it).
 */
export function isAntigravityConversationId(s: unknown): s is string {
  return (
    typeof s === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)
  );
}

/**
 * The settings of ONE launch (--settings: this session only, never saved - the
 * settings file in its home stays the user's own /config choices):
 *   trustedWorkspaces: the app folder - no "Do you trust the contents of this
 *     project?" question (it is caged anyway);
 *   enableTerminalSandbox false: no nested sandbox of its own (it could not
 *     start in our cage);
 *   useG1Credits false: never the account's paid AI credits once the plan's
 *     quota is used up;
 *   showFeedbackSurvey false: no survey from Google in our panel.
 * Measured 1.5.25: --settings takes each of these keys, and refuses an unknown
 * one at start.
 */
export function antigravityLaunchSettings(appDir: string): Record<string, unknown> {
  return {
    trustedWorkspaces: [appDir],
    enableTerminalSandbox: false,
    useG1Credits: false,
    showFeedbackSurvey: false,
  };
}

/**
 * The first Antigravity known to have `--no-server`. Since 1.6.7 (the first
 * release seen after 1.5.25 - Google publishes only its newest) it starts a
 * SHARED local CLI server by default, kept alive across sessions for its Agent
 * View (`agy server start|status|stop|restart|run`, `--server` to attach):
 * background work that outlives the panel, which our rule turns off (the Linux
 * and Windows cages end it with the session anyway; macOS has no such
 * containment). 1.5.25 refuses the flag ("flags provided but not defined"), so
 * a version before this one gets none (measured). A version between 1.5.25 and
 * this one keeps the start it had, and the channel moves it on.
 */
export const ANTIGRAVITY_NO_SERVER_FROM = '1.6.7';

/**
 * Whether Antigravity `version` takes `--no-server`
 * (ANTIGRAVITY_NO_SERVER_FROM or newer).
 */
export function antigravityHasNoServerFlag(version: string): boolean {
  return compareVersions(version, ANTIGRAVITY_NO_SERVER_FROM) >= 0;
}

/**
 * Antigravity's argv: the interactive TUI in the app folder, with what it
 * needs to run in our cage:
 *   --mode accept-edits: edits apply without asking (Tweakable's review +
 *     Apply is the approval). Its default, `auto`, needs its own sandbox;
 *   --settings: antigravityLaunchSettings;
 *   the user's Model + Effort from Settings > AI (an empty model = its own
 *     default for the account; no --effort beside a model that names its
 *     level - antigravityModelNamesEffort);
 *   `resume` = the assistant's History button: --conversation <id> when the
 *     core knows the folder's last conversation, else --continue.
 *   --no-server, from the version that has it (antigravityHasNoServerFlag):
 *     its embedded language server, never the shared one it starts by default.
 * Not flags: our hooks, our command tool's server and our instructions are
 * files in its home (antigravityHookFilePath, antigravityMcpFilePath,
 * antigravityRulesFilePath).
 */
export function antigravityLaunchArgs(opts: {
  appDir: string;
  model: string;
  effort: string;
  /**
   * The version that runs (terminal-agents.ts: the active one; the check: the
   * one it tests).
   */
  version: string;
  resume?: boolean;
  resumeConversation?: string | null;
}): string[] {
  const args = [
    '--mode',
    'accept-edits',
    ...(antigravityHasNoServerFlag(opts.version) ? ['--no-server'] : []),
    '--settings',
    JSON.stringify(antigravityLaunchSettings(opts.appDir)),
  ];
  const model = isAntigravityModelArg(opts.model.trim()) ? opts.model.trim() : '';
  if (model) args.push('--model', model);
  const effort = antigravityEffortArg(opts.effort);
  if (effort && !antigravityModelNamesEffort(model)) args.push('--effort', effort);
  if (opts.resume) {
    const id = opts.resumeConversation;
    if (id && isAntigravityConversationId(id)) args.push('--conversation', id);
    else args.push('--continue');
  }
  return args;
}

// ---- The cage ---------------------------------------------------------------
/**
 * The hosts Antigravity itself needs through the egress broker, in EVERY
 * session (measured, Linux + Windows): the model API
 * (daily-cloudcode-pa.googleapis.com), the account's profile
 * (www.googleapis.com), the sign-in's code exchange + the hourly token
 * refresh (oauth2.googleapis.com - refused, a signed-in user looks signed
 * out) and its logging host (play.googleapis.com - refused, a Google AI Pro
 * account new to Antigravity gets "NOT_FOUND (code 404)" a few model calls
 * into every turn until it has reached that host once; measured with Gemini 4
 * Neon). Refused on purpose, and not needed: the profile picture,
 * aicode.googleapis.com, www.gstatic.com. accounts.google.com (the sign-in
 * page) is opened by the user's browser, not by Antigravity. Added to the
 * scope's own hosts (e.g. the npm registry) for the commands it runs.
 */
export const ANTIGRAVITY_EGRESS_HOSTS = [
  'daily-cloudcode-pa.googleapis.com',
  'www.googleapis.com',
  'oauth2.googleapis.com',
  'play.googleapis.com',
];

export function antigravityEgressHosts(scopeHosts: readonly string[]): string[] {
  return withVendorHosts(scopeHosts, ANTIGRAVITY_EGRESS_HOSTS);
}

/**
 * The Linux cage scope (agent-cli.ts linuxAgentCageScope): the active scope +
 * the system software (read), its install (read - which also turns its
 * self-update off), its home (read + write), and Google's hosts.
 */
export function antigravityCageScope(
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
    hosts: antigravityEgressHosts(base.hosts),
  });
}

/**
 * The macOS cage scope (agent-cli.ts macAgentCageScope): the same shape - the
 * system software and the developer folder's tools (read), its install
 * (read), its home (read + write), and Google's hosts.
 */
export function antigravityMacCageScope(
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
    hosts: antigravityEgressHosts(base.hosts),
  });
}

/**
 * The Windows cage scope (the AppContainer; the shape of grok.ts
 * grokWinCageScope): the active scope + its install (read - read-only, which
 * also turns its self-update off: measured), its home (read + write: its
 * sign-in is made INSIDE the cage there, and its token file lives there -
 * the user's own Credential Manager is out of the cage's reach) and the
 * extra folders (read), with Google's hosts.
 */
export function antigravityWinCageScope(
  base: ContainmentScope,
  extra: { installDir: string; homeDir: string; extraRead?: string[] },
): ContainmentScope {
  return winAgentCageScope(base, {
    installDir: extra.installDir,
    configDir: extra.homeDir,
    extraRead: extra.extraRead,
    hosts: antigravityEgressHosts(base.hosts),
  });
}

/**
 * macOS: the `open` a caged Antigravity finds FIRST on its PATH. It opens its
 * sign-in page by running `open <url>` (measured, 1.5.25); in the cage the
 * system's /usr/bin/open crashes (SIGSEGV in its bundle scan) and macOS files
 * a crash report in the user's Library at every sign-in screen. This one only
 * says no (Antigravity carries on either way - the core opens the link it
 * prints: antigravitySignInLinkWatcher). The commands the agent runs find it
 * too: `open` cannot work in the cage anyway.
 */
export const ANTIGRAVITY_MAC_OPEN_SCRIPT =
  '#!/bin/sh\n' + 'echo "open: not available in the Assistant\'s sandbox" >&2\n' + 'exit 1\n';

/**
 * Write that `open` into the run scratch (rewritten at each start: the agent
 * can write there) and return its folder, for the head of the PATH.
 */
export function writeAntigravityMacOpen(scratchDir: string): string {
  const dir = path.join(scratchDir, 'antigravity-bin');
  writeFileBelow(scratchDir, path.join(dir, 'open'), ANTIGRAVITY_MAC_OPEN_SCRIPT, 0o755);
  return dir;
}

/**
 * Loopback ports the caged Antigravity may listen on: ephemeral ones only
 * (0) - its "language server" half listens on two random 127.0.0.1 ports that
 * its own TUI connects to.
 */
export const ANTIGRAVITY_BIND_PORTS: readonly number[] = [0];

// ---- Sign-in ----------------------------------------------------------------
/**
 * Where Google's sign-in sends the browser back: Antigravity's own page, which
 * shows a code the user pastes into the terminal (no loopback callback).
 */
export const ANTIGRAVITY_OAUTH_REDIRECT = 'https://antigravity.google/oauth-callback';

/**
 * The ONLY kinds of URL the core opens in the user's browser for the caged
 * Antigravity (it cannot open one itself from the cage; it prints the link in
 * the panel): Google's sign-in for Antigravity (accounts.google.com
 * /o/oauth2/auth, sending the browser back to ANTIGRAVITY_OAUTH_REDIRECT) and
 * Google's "Verify your info" page some accounts get after it
 * (accounts.google.com/v3/signin/continue). Anything else is refused (an "open
 * any URL" path would let the agent send data out of the cage through the
 * browser).
 */
export function isAntigravitySignInUrl(raw: string): boolean {
  const u = plainHttpsUrl(raw);
  if (!u) return false;
  if (u.hostname !== 'accounts.google.com') return false;
  if (u.pathname === '/o/oauth2/auth') {
    return u.searchParams.get('redirect_uri') === ANTIGRAVITY_OAUTH_REDIRECT;
  }
  return u.pathname === '/v3/signin/continue';
}

/**
 * Feed it the terminal's output as it comes: it answers Google's sign-in page
 * when Antigravity prints its link, once per link (the TUI redraws the same
 * one many times; a new sign-in = a new link), else null. Antigravity does
 * not use $BROWSER (measured 1.5.25: after "Google OAuth" in its sign-in menu
 * it prints "Your browser should open automatically. If not: <URL>" and the
 * terminal hyperlink "Click here to authenticate"; on Windows, where
 * ANTIGRAVITY_WIN_NO_BROWSER_ENV keeps it from starting a browser, "After
 * authenticating, copy the code..." and the same link). In the cage nothing
 * usable opens from Antigravity itself, so the core opens the page, through
 * its guarded opener. The URL is read from the hyperlink's escape sequence
 * (OSC 8), where it is in one piece - on the screen it is wrapped over
 * several lines. Keeps only the end of the raw output (a sequence may arrive
 * in two chunks).
 */
export function antigravitySignInLinkWatcher(): (data: string) => string | null {
  const KEEP = 8192;
  let raw = '';
  let last = '';
  // OSC 8 ; params ; URI, ended by BEL or ESC \.
  // eslint-disable-next-line no-control-regex
  const re = /\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]+)(?:\x07|\x1b\\)/g;
  return (data) => {
    raw = (raw + String(data)).slice(-KEEP);
    // The newest link in what is kept: older ones are earlier frames.
    let newest: string | null = null;
    for (const m of raw.matchAll(re)) if (isAntigravitySignInUrl(m[1])) newest = m[1];
    if (!newest || newest === last) return null;
    last = newest;
    return newest;
  };
}

/**
 * Whether a start opens straight on Antigravity's prompt, so a request can be
 * pasted into it at once (TerminalPanel `ready`): it is signed in (its token
 * file is there - only looked for, never read) and its first-run screens are
 * done (antigravityOnboardingFilePath). Antigravity has no hook for "ready":
 * its SessionStart comes with the first PROMPT. Anything else - signed out, a
 * file of another shape - is "not yet": the first prompt then says so, and a
 * request pasted too early would land in its sign-in or terms screen.
 */
export function antigravityOpensOnPrompt(
  homeDir: string,
  readFile: (file: string) => string = (file) => fs.readFileSync(file, 'utf8'),
  exists: (file: string) => boolean = fs.existsSync,
): boolean {
  if (!exists(antigravityTokenFilePath(homeDir))) return false;
  try {
    const state = JSON.parse(readFile(antigravityOnboardingFilePath(homeDir))) as {
      onboardingComplete?: unknown;
    } | null;
    return state?.onboardingComplete === true;
  } catch {
    return false;
  }
}

/**
 * How often a start that is not on its prompt yet is looked at again
 * (watchAntigravityReady).
 */
export const ANTIGRAVITY_READY_POLL_MS = 1000;

/**
 * A start that did NOT open on its prompt (signed out, or its first-run
 * screens to go through): tells, once, when the user has got through them in
 * the panel, so a request sent from then on goes straight into its prompt.
 * Looks at the same two files as antigravityOpensOnPrompt, every second (they
 * sit several folders deep, in folders that are not there yet, so there is
 * nothing to watch), and wants them there on two looks in a row: the record
 * is written when the last screen is confirmed, and the prompt is drawn right
 * after. Returns what stops it (the session ended, or a prompt came first).
 */
export function watchAntigravityReady(
  homeDir: string,
  onReady: () => void,
  opensOnPrompt: (homeDir: string) => boolean = antigravityOpensOnPrompt,
): () => void {
  let seen = 0;
  let timer: NodeJS.Timeout | null = null;
  const stop = (): void => {
    if (timer) clearInterval(timer);
    timer = null;
  };
  timer = setInterval(() => {
    seen = opensOnPrompt(homeDir) ? seen + 1 : 0;
    if (seen < 2) return;
    stop();
    onReady();
  }, ANTIGRAVITY_READY_POLL_MS);
  // Never what keeps the core alive.
  timer.unref();
  return stop;
}

// ---- Its model list (Settings > AI's model dropdown) ------------------------
/**
 * `agy models` prints the models of the signed-in account, one per line as
 * `<id>\t<label>` (measured 1.5.25: "gemini-4-hydrogen-high\tGemini 4
 * Hydrogen (High)"), after a "Fetching available models..." line on stderr.
 * Signed out: nothing on stdout, exit 1. The list needs the account, so the
 * core runs it in the cage with its home.
 */
export const ANTIGRAVITY_MODELS_ARGS = ['models'];

export interface AntigravityModel {
  /**
   * The --model value (isAntigravityModelArg).
   */
  id: string;
  /**
   * Google's name for it, as its own picker shows it.
   */
  label: string;
}

/**
 * Parse `agy models`' stdout; null when it holds no model line (signed out,
 * or an output that changed shape - the panel then keeps the free-text field
 * only).
 */
export function parseAntigravityModels(stdout: string): AntigravityModel[] | null {
  const models: AntigravityModel[] = [];
  for (const line of stripTerminalEscapes(stdout).split(/\r?\n/)) {
    const m = /^([^\t]+)\t(.+)$/.exec(line);
    if (!m) continue;
    const id = m[1].trim();
    const label = m[2].trim();
    if (!isAntigravityModelArg(id) || !label || models.some((x) => x.id === id)) continue;
    models.push({ id, label });
  }
  return models.length ? models : null;
}
