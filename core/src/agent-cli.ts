// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-cli.ts - what every terminal coding-agent CLI shares: the private npm
// install of a pinned version, the Linux + macOS cage scopes around the whole
// process, its cage env, the sign-in callback port, and TOML strings for config
// overrides. The per-vendor parts live in claude-code.ts (Anthropic's Claude
// Code) and codex.ts (OpenAI's Codex CLI). Electron-free.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { nodeInvocation, type NodeRuntime } from './node-runtime';
import { scrubSecretEnv } from './env-scrub';
import type { ContainmentScope } from './containment';

export interface InstallResult {
  ok: boolean;
  binary?: string;
  error?: string;
}

/**
 * Install one version of an agent CLI with the core's bundled npm (uncaged,
 * like the core's other installs; npm verifies the registry integrity hashes)
 * into `installDir`. Staged into <installDir>.partial-<pid> and renamed into
 * place only once the binary is there, so a cancelled / failed install never
 * looks installed. The staging folder is this process's own: every Tweakable
 * core process shares the tools folder, and a staging (or npm cache) folder
 * shared with another process gets removed under the other's running npm (npm
 * then fails with ENOENT, exit code 254). When another process put the same
 * version in place meanwhile, that install is kept and ours discarded. npm's
 * output is streamed to `onOutput` (the panel shows it) and its error lines end
 * up in the result. The download cache lives inside the staging folder and is
 * removed before the rename (it would otherwise keep a second copy of a few
 * hundred MB).
 */
export function installAgentPackage(opts: {
  installDir: string;
  version: string;
  runtime: NodeRuntime;
  /**
   * npm's argv (after the node / npm-cli prefix) installing into `prefix` with
   * `cacheDir`.
   */
  installArgs: (prefix: string, cacheDir: string) => string[];
  /**
   * The installed binary inside an install folder, or null when it is not
   * there.
   */
  findBinary: (dir: string) => string | null;
  /**
   * Names what is missing when npm succeeded without the binary (e.g.
   * "@scope/pkg-linux-x64").
   */
  missing: string;
  onOutput: (text: string) => void;
}): Promise<InstallResult> {
  const { installDir, runtime, onOutput } = opts;
  const already = opts.findBinary(installDir);
  if (already) return Promise.resolve({ ok: true, binary: already });
  const npm = nodeInvocation(runtime, 'npm');
  if (!npm) return Promise.resolve({ ok: false, error: 'the bundled npm is unavailable' });
  const staging = `${installDir}.partial-${process.pid}`;
  const cacheDir = path.join(staging, NPM_CACHE_DIR);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const env = { ...stringEnv(scrubSecretEnv(process.env)), ...npm.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve) => {
    const child = spawn(npm.file, [...npm.prefixArgs, ...opts.installArgs(staging, cacheDir)], {
      cwd: staging,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    // The tail of npm's output, for its error lines (a failed install prints
    // them last).
    let tail = '';
    const output = (b: Buffer) => {
      const text = b.toString();
      tail = (tail + text).slice(-NPM_OUTPUT_TAIL);
      onOutput(text);
    };
    child.stdout.on('data', output);
    child.stderr.on('data', output);
    const finish = (result: InstallResult) => {
      fs.rmSync(result.ok ? cacheDir : staging, { recursive: true, force: true });
      resolve(result);
    };
    child.on('error', (err) => finish({ ok: false, error: String(err) }));
    child.on('close', (code) => {
      if (code !== 0) {
        const why = npmErrorSummary(tail);
        return finish({ ok: false, error: `npm exited with code ${code}${why ? `: ${why}` : ''}` });
      }
      if (!opts.findBinary(staging)) {
        return finish({ ok: false, error: `npm did not install ${opts.missing}` });
      }
      fs.rmSync(cacheDir, { recursive: true, force: true });
      const other = opts.findBinary(installDir);
      if (other) {
        fs.rmSync(staging, { recursive: true, force: true });
        return resolve({ ok: true, binary: other });
      }
      try {
        fs.rmSync(installDir, { recursive: true, force: true });
        fs.renameSync(staging, installDir);
      } catch (err) {
        return finish({
          ok: false,
          error: `could not move the install into place: ${String(err)}`,
        });
      }
      const binary = opts.findBinary(installDir);
      finish(binary ? { ok: true, binary } : { ok: false, error: `${opts.missing} went missing` });
    });
  });
}

const NPM_CACHE_DIR = '.npm-cache';
const NPM_OUTPUT_TAIL = 16 * 1024;

/**
 * npm's error lines ("npm error code ENOENT", "npm error path ..."; "npm ERR!"
 * before npm 10) from the tail of its output, as one line for the result -
 * without the pointer to its debug log (that log is in the download cache,
 * removed with the failed install). '' when there are none.
 */
export function npmErrorSummary(output: string): string {
  const lines: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^npm (?:error|ERR!)\s+(.*\S)/.exec(line.trim());
    if (!m || /complete log of this run|[\\/]_logs[\\/]/i.test(m[1])) continue;
    if (!lines.includes(m[1])) lines.push(m[1]);
  }
  const text = lines.slice(0, 5).join(' / ');
  return text.length > 400 ? `${text.slice(0, 397)}...` : text;
}

export function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') out[k] = v;
  return out;
}

// ---- The Linux cage ---------------------------------------------------------
/**
 * An agent CLI runs INSIDE the per-OS cage as a whole process (its own sandbox,
 * if any, covers its shell commands only, and is off). The cage scope = the
 * app's ACTIVE containment scope (the app folder, the core install, the agent's
 * run scratch = its HOME/TMP, any read-only shared folders) PLUS what the
 * program needs to run at all.
 *
 * A vendor's native binary + its shell tool run the system shell and tools, so
 * the system software is readable: measured under our Landlock helper, Claude
 * Code aborts at startup without read access to /proc and /dev/urandom, needs
 * the system libraries + /etc, and writes /dev/null (Codex, a static musl
 * binary, runs in the same scope). That is system software, not user data: the
 * user's files stay unreadable, and nothing outside the app folder, the run
 * scratch and the agent's own config folder is writable.
 */
export const AGENT_LINUX_SYSTEM_READ = ['/usr', '/etc', '/proc', '/dev/urandom'];
/**
 * Top-level system folders that are REAL folders (not the merged-/usr symlinks)
 * on some distros.
 */
export const AGENT_LINUX_SYSTEM_READ_IF_DIR = [
  '/bin',
  '/sbin',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
];
export const AGENT_LINUX_SYSTEM_WRITE = ['/dev/null'];

/**
 * The Linux cage scope for an agent CLI: the active scope + the system software
 * (read), its install (read), its config folder (read + write), the core-owned
 * folders it must read (`extraRead`: the hook folder, pasted files), and
 * `hosts` = the egress allow-list (the scope's hosts + the vendor's).
 * `isRealDir` is injected so the merged-/usr check is unit-testable.
 */
export function linuxAgentCageScope(
  base: ContainmentScope,
  extra: {
    installDir: string;
    configDir: string;
    extraRead?: string[];
    isRealDir: (p: string) => boolean;
    hosts: string[];
  },
): ContainmentScope {
  const dedupe = (a: string[]) => [...new Set(a)];
  const system = [
    ...AGENT_LINUX_SYSTEM_READ,
    ...AGENT_LINUX_SYSTEM_READ_IF_DIR.filter((p) => extra.isRealDir(p)),
  ];
  return {
    ...base,
    read: dedupe([
      ...base.read,
      ...system,
      extra.installDir,
      extra.configDir,
      ...(extra.extraRead ?? []),
    ]),
    write: dedupe([...base.write, extra.configDir, ...AGENT_LINUX_SYSTEM_WRITE]),
    hosts: extra.hosts,
  };
}

// ---- The macOS cage ---------------------------------------------------------
/**
 * Seatbelt (sandbox.ts macProfile) with the same shape as Linux: the system
 * software readable (the agent's shell tool runs /bin/zsh and the system tools;
 * shells read /etc), the user's files not.
 * Measured with Claude Code and Codex: both start with only /usr/lib, but their
 * shell tools need the rest. Still DENIED there (measured): the user's home +
 * ~/.ssh, the Keychain (system.sb grants none of its services: logins stay in
 * the config folder - like Linux), the clipboard (pbpaste / pbcopy /
 * osascript), `open` + LaunchServices, `launchctl submit`, the ssh-agent
 * socket, direct network (DNS and raw IPs). /private/var/select = the /bin/sh
 * choice.
 */
export const AGENT_MAC_SYSTEM_READ = [
  '/bin',
  '/sbin',
  '/usr',
  '/private/etc',
  '/private/var/select',
];

/**
 * The macOS cage scope for an agent CLI: the Linux shape with the macOS system
 * folders, plus the selected developer folder (`xcode-select -p`: the Command
 * Line Tools or Xcode's) so git & co run from there directly; `hosts` = the
 * egress allow-list (the scope's hosts + the vendor's).
 */
export function macAgentCageScope(
  base: ContainmentScope,
  extra: {
    installDir: string;
    configDir: string;
    extraRead?: string[];
    developerDir?: string | null;
    hosts: string[];
  },
): ContainmentScope {
  const dedupe = (a: string[]) => [...new Set(a)];
  return {
    ...base,
    read: dedupe([
      ...base.read,
      ...AGENT_MAC_SYSTEM_READ,
      ...(extra.developerDir ? [extra.developerDir] : []),
      extra.installDir,
      extra.configDir,
      ...(extra.extraRead ?? []),
    ]),
    write: dedupe([...base.write, extra.configDir]),
    hosts: extra.hosts,
  };
}

/**
 * macOS: the folder to put FIRST on a caged agent's PATH - the developer
 * folder's usr/bin. /usr/bin/git & co are xcrun stubs that write a cache into
 * the user's own temp folder (outside the cage: "couldn't create cache file" on
 * every call, measured); the real tools work caged.
 */
export function macAgentDeveloperBin(developerDir: string | null | undefined): string | null {
  return developerDir ? path.join(developerDir, 'usr', 'bin') : null;
}

// ---- Signing in OUTSIDE the cage (macOS) ------------------------------------
// Codex and Grok open the browser themselves through LaunchServices, which
// crashes them inside the cage (SIGSEGV - measured with both). So a caged agent
// that is signed out first runs its OWN sign-in command UNCAGED, in a fresh
// core-owned folder (<dataRoot>/<prefix>*: nothing the agent could have written
// is read), and the core then MOVES the login file it wrote into the agent's
// config folder (never reading it). codex.ts / grok.ts hold each one's command.

/**
 * Remove the sign-in folders (<dataRoot>/<prefix>*) a core left behind when it
 * quit during a sign-in - only past `maxAgeMs`, so another core's (sharing the
 * data root) running sign-in is never touched. Returns the folders removed.
 */
export function removeStaleLoginDirs(
  dataRoot: string,
  prefix: string,
  now: number = Date.now(),
  maxAgeMs: number = 60 * 60 * 1000,
): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dataRoot);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const dir = path.join(dataRoot, name);
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || now - st.mtimeMs < maxAgeMs) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch {
      /* gone meanwhile */
    }
  }
  return removed;
}

/**
 * Move a finished sign-in's login file (`fileName` in `loginHome`) into the
 * agent's config folder: true when there was one (a plain file - a symlink or
 * nothing = no move). The core never reads it; an older login there is
 * replaced; owner-only. `loginHome` is removed either way.
 */
export function moveLoginFile(loginHome: string, configDir: string, fileName: string): boolean {
  const from = path.join(loginHome, fileName);
  try {
    if (!fs.lstatSync(from).isFile()) return false;
    fs.mkdirSync(configDir, { recursive: true });
    const to = path.join(configDir, fileName);
    try {
      fs.renameSync(from, to);
    } catch {
      // Another volume: copy, then drop the original.
      fs.copyFileSync(from, to);
    }
    fs.chmodSync(to, 0o600);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(loginHome, { recursive: true, force: true });
  }
}

/**
 * What a keystroke means at the panel's "Press Enter to sign in" prompt (the
 * sign-in opens the browser at once, so the panel asks first): 'go' (Enter),
 * 'cancel' (Ctrl+C), else null (ignored).
 */
export function signInPromptKey(data: string): 'go' | 'cancel' | null {
  if (data.includes('\x03')) return 'cancel';
  if (/[\r\n]/.test(data)) return 'go';
  return null;
}

/**
 * The env additions for a caged agent CLI: the egress broker's proxy vars (its
 * only network path), the agent's run scratch as HOME / TMP (the user's home is
 * outside the cage), and npm lifecycle scripts off for the commands it runs -
 * the same rule as the `run` tool (agent-run.ts childEnv): unreviewed install
 * scripts do not run in the agent's cage; the full install runs at Apply.
 */
export function agentCageEnv(
  proxyEnv: Record<string, string>,
  scratchDir: string,
): Record<string, string> {
  return {
    ...proxyEnv,
    HOME: scratchDir,
    TMPDIR: scratchDir,
    npm_config_ignore_scripts: 'true',
  };
}

/**
 * The local port a sign-in URL sends the browser back to (the agent's OAuth
 * callback listener: redirect_uri=http://localhost:<port>/... or
 * http://127.0.0.1:<port>/...), or null when the URL has no loopback http
 * redirect (e.g. the vendor's own paste-the-code page). The caller first checks
 * that the URL is the vendor's sign-in page. In the empty-netns cage the core
 * relays that port into the namespace (callback-relay.ts).
 */
export function loopbackRedirectPort(signInUrl: string): number | null {
  let redirect: string | null;
  try {
    redirect = new URL(signInUrl).searchParams.get('redirect_uri');
  } catch {
    return null;
  }
  if (!redirect) return null;
  let r: URL;
  try {
    r = new URL(redirect);
  } catch {
    return null;
  }
  if (r.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(r.hostname)) return null;
  const port = Number(r.port);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/**
 * A TOML basic string ("...") holding `s` exactly, for a config override on an
 * agent's command line (Codex's `-c key=value` parses the value as TOML).
 * JSON's string escapes are valid TOML, except that TOML also forbids a raw DEL
 * (U+007F), which JSON leaves as is.
 */
export function tomlString(s: string): string {
  return JSON.stringify(s).replace(/\u007f/g, '\\u007F');
}

/**
 * The terminal agents' contract (assets/agent-cli-instructions.md) for one
 * agent: `terminal` = the mode's name in Settings > AI, `vendor` = whose hosts
 * its network reaches.
 */
export function agentCliInstructions(
  template: string,
  agent: { terminal: string; vendor: string },
): string {
  return template
    .replace(/\{\{terminal\}\}/g, agent.terminal)
    .replace(/\{\{vendor\}\}/g, agent.vendor);
}
