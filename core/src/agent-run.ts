// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-run.ts - the confined `run` tool's executor. This is where the
// filesystem cage (sandbox.ts) + the egress broker (egress-broker.ts) actually
// confine something: the agent's `run` tool spawns a program THROUGH
// spawnConfined with
//   - the active containment scope (so it can only touch the app folder + the
//     read-only core), and
//   - a NETWORK MODE (sandbox.resolveRunNetMode, chosen per call): normally
//     'broker' (`--deny-tcp` + a single `--allow-tcp-connect <broker port>`
//     hole, so the egress broker is the child's ONLY web path). On a kernel too
//     old for Landlock TCP rules (ABI < 4) it is instead 'none' (an empty
//     network namespace = NO network, the safe default), 'open' (host network,
//     after the user approved unconfined access), or 'refuse' (can't do either
//     safely).
//
// What it can run: the bundled toolbox (toolbox.ts) - the model names a bare
// command (`ls`, `grep`, `sed`, `find`, `tar`, ...) and we exec the matching
// bundled binary - AND the bundled `node` / `npm` / `npx` runtime
// (node-runtime.ts), so the agent can install dependencies and run scripts for
// the app it edits. Both live in the read-only core, so they run inside the
// cage with only their own dirs in scope; npm reaches the registry ONLY through
// the egress broker (deny-tcp + the broker's proxy env). A command containing a
// path separator is refused (no arbitrary on-disk executables, no shell).
//
// Trust split: this module owns the child-process machinery + the network
// wiring; agent-tools.ts only declares the tool schema and delegates here.
// main.ts injects the live scope, install dir, and a getter for the current
// broker port + proxy env.
//==============================================================================

import { spawn, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { spawnConfined, netnsAvailable, type RunNetMode, type HelperNetOpts } from './sandbox';
import { resolveToolboxCommand, toolboxDir } from './toolbox';
import {
  resolveNodeRuntime,
  nodeInvocation,
  NODE_PROGRAMS,
  CAGED_REALPATH_FLAGS,
} from './node-runtime';
import type { ContainmentScope } from './containment';
import { errorText } from './error-text';

/**
 * cap combined stdout+stderr so one run can't flood context
 */
const OUTPUT_CAP = 16 * 1024;
/**
 * kill a runaway command after this
 */
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_ARGS = 128;

/**
 * The network facts the runner needs at spawn time, fetched fresh per call
 * because the broker is per-launch (its port + token change between runs).
 * `proxyEnv` is the set of HTTP(S)_PROXY vars a proxy-aware child uses to reach
 * the broker; `brokerPort` is the single TCP-connect hole the cage opens. Both
 * null/empty when no broker is running.
 */
export interface RunNetwork {
  proxyEnv: Record<string, string>;
  brokerPort: number | null;
  /**
   * win32 only: the \\.\pipe\... path of the egress pipe bridge (sandbox.ts
   * startPipeBridge). AppContainers cannot reach loopback TCP, so the
   * node-proxy preload redials the broker's host:port to this pipe instead.
   * Null elsewhere / when no bridge.
   */
  brokerPipe: string | null;
  /**
   * linux only: the unix-domain-socket path the egress broker also listens on.
   * In broker mode the confined child runs in an EMPTY network namespace (no
   * direct TCP/UDP to any host), so the node-proxy preload redials the broker's
   * host:port to this socket - the same mechanism as the Windows pipe bridge.
   * Null when unavailable (then the child uses the Landlock deny-tcp +
   * broker-port hole path instead).
   */
  brokerUnix: string | null;
}

export interface RunnerDeps {
  installDir: string;
  appDir: string;
  /**
   * A shell-owned scratch dir OUTSIDE the app payload (in the cage's write
   * scope). The child's HOME/TMPDIR point here so npm/node caches, logs and
   * temp files land here, not in the movable app folder. Falls back to appDir
   * if empty.
   */
  scratchDir: string;
  /**
   * The ACTIVE scope (from containment.computeScope). `unconfined` -> run
   * without the cage (the user explicitly opted out); otherwise spawnConfined
   * enforces it.
   */
  scope: () => ContainmentScope | null;
  network: () => RunNetwork;
  /**
   * The network MODE for the confined child, resolved fresh per call (it reads
   * the per-app "approved unconfined network" setting + the machine's Landlock
   * ABI / userns support):
   *   'broker' - confine to the egress broker (the normal case, ABI>=4 / mac /
   *              win)
   *   'none'   - no network at all (empty netns), the safe default on an old
   *              kernel (ABI<4)
   *   'open'   - unconfined network (host network, no broker), after the user
   *              approved it
   *   'refuse' - can't confine and can't do "no network" and not approved ->
   *              refuse to run
   * See sandbox.resolveRunNetMode. Defaults to 'broker' when the getter is
   * absent.
   */
  netMode?: () => RunNetMode;
  /**
   * Resolves once the cage is ready to spawn into. On Windows that is the
   * launch-time grant reconcile (containment-actions.ts
   * reconcileWinCageGrants): a confined spawn waits for it, so a folder that
   * left the scope is revoked BEFORE any caged command runs. Absent = ready.
   */
  ready?: () => Promise<void>;
  /**
   * Kill a command after this long (default DEFAULT_TIMEOUT_MS). The throwaway
   * app copy's `npm ci` (app-repro.ts) needs longer than one agent command.
   */
  timeoutMs?: number;
}

export interface RunResult {
  ok: boolean;
  text: string;
}

/**
 * Validate the model's `command`. It must be a bare command name - a bundled
 * toybox applet (ls / grep / sed / find / tar / ...) or `node` / `npm` / `npx`
 * from the bundled runtime. A path separator would mean an arbitrary on-disk
 * executable, which we refuse (this tool offers no shell, and only the bundled
 * tools are provisioned in scope; on macOS and Windows a started program can
 * still exec a system one, inside the same cage - see sandbox.ts macProfile).
 */
function checkCommand(command: string): string | null {
  const c = command.trim();
  if (!c) return 'run needs a "command" (e.g. "grep", "find", or "npm").';
  if (c.includes('/') || c.includes('\\')) {
    return `"${c}" looks like a path. run takes a bare command name - a bundled toolbox command (ls, grep, sed, find, tar, ...) or node / npm / npx - not a path.`;
  }
  if (c.startsWith('-')) return `"${c}" is not a valid command name.`;
  return null;
}

/**
 * Guard against a SILENT toybox/uutils gotcha. The bundled toolbox is toybox
 * (Linux) / uutils (Windows + macOS), NOT GNU. In toybox's default basic regex,
 * GNU's `\|` alternation is a LITERAL pipe: `grep 'Globe\|cobe'` matches the
 * literal text "Globe|cobe", finds nothing, and exits 1.
 * That false negative reads as "no matches", which can lead the agent to delete
 * code and dependencies it wrongly believes unused. Rather than run it and
 * mislead, REFUSE a grep/sed whose pattern uses `\|` without an extended/perl
 * flag, and teach the correct form. This only refuses + coaches; it never
 * rewrites the user's regex semantics. `-E`/`-P` (or a combined short flag
 * containing E/P, e.g. `-rE`) opt into a dialect where `|` is real alternation,
 * so the guard steps aside for those.
 */
export function checkToyboxRegex(command: string, args: string[]): string | null {
  if (command !== 'grep' && command !== 'sed') return null;
  const extended = args.some(
    (a) => a === '--extended-regexp' || a === '--perl-regexp' || /^-[A-Za-z]*[EP]/.test(a),
  );
  if (extended) return null;
  if (!args.some((a) => a.includes('\\|'))) return null;
  return (
    `run: refused - this sandbox's \`${command}\` is toybox (Linux) / uutils (Windows + macOS), not GNU, so ` +
    '`\\|` is a LITERAL pipe here (it would match nothing and exit non-zero, silently). Use extended ' +
    'regex for alternation instead: `grep -E "a|b"` (or `grep -E` with your pattern). This is a ' +
    'general toolbox difference - the bundled grep/sed/find are not GNU.'
  );
}

/**
 * What to actually exec for a command, resolved to something inside the cage:
 * `node` / `npm` / `npx` come from the bundled node runtime (launched through
 * its musl loader); any other bare name is a bundled toolbox applet
 * (toolbox.ts). `prefixArgs` sits before the user's args (the npm cli.js, or
 * the applet name); `extraEnv` is anything the target needs (OPENSSL_CONF for
 * node). Returns an error string if the needed tool is not installed for this
 * machine.
 */
interface RunTarget {
  file: string;
  prefixArgs: string[];
  extraEnv: Record<string, string>;
}

function resolveTarget(command: string, installDir: string): RunTarget | { error: string } {
  if (NODE_PROGRAMS.has(command)) {
    const rt = resolveNodeRuntime(installDir);
    if (!rt) {
      return {
        error: `\`${command}\` needs the bundled node runtime, which is not installed for this machine/arch (see native/node/BUILD.md).`,
      };
    }
    const inv = nodeInvocation(rt, command);
    if (!inv) return { error: `\`${command}\` is not available.` };
    return { file: inv.file, prefixArgs: inv.prefixArgs, extraEnv: inv.env };
  }
  const tb = resolveToolboxCommand(installDir, command);
  if ('error' in tb) {
    return { error: `The command toolbox is not available on this machine - ${tb.error}` };
  }
  return { file: tb.file, prefixArgs: tb.prefixArgs, extraEnv: {} };
}

/**
 * Build the child environment. Deliberately does NOT inherit the core process's
 * env - that would leak the user's OAuth token / API key / host secrets into
 * the confined child. It gets only a minimal, predictable env plus the broker's
 * proxy vars, so a proxy-aware tool routes through the broker and nothing else.
 *
 * HOME + TMPDIR point at the shell-owned scratch dir (outside the payload), so
 * npm's cache (~/.npm), node's compile cache ($TMPDIR/node-compile-cache), logs
 * and temp all land there - the app folder only ever receives the real install
 * (node_modules + package-lock.json). PWD/cwd stay the app folder so `npm
 * install` writes deps there.
 *
 * win32 (checked by tools/verify-win-cage): CreateProcess into an AppContainer
 * fails with ERROR_ENVVAR_NOT_FOUND (0xCB) unless the machine basics AND the
 * per-user profile vars are present - Windows derives the container's profile
 * dirs from them. The passthrough keys are non-secret machine facts; the
 * profile/temp/cache set is REDIRECTED to the scratch dir (Windows npm keys its
 * cache off %LOCALAPPDATA%/%USERPROFILE%, not HOME, so without this its cache
 * would point outside the cage and every write would be refused).
 * PATH is set explicitly, never inherited: libuv copies the parent's PATH into
 * a Windows child env that lacks one, and a program the toolbox starts by bare
 * name (`xargs grep`, `find -exec sed`) would then pick whatever the user's
 * PATH holds first (e.g. Git's MSYS grep, which cannot run in the cage). The
 * toolbox folder first resolves those names to the bundled binaries. darwin:
 * the same toolbox-first PATH, then the folders a PATH-less exec searches
 * (/usr/bin:/bin), so `xargs grep` starts the bundled grep, not the system one
 * (the cage confines both alike).
 */
const WIN_PASSTHROUGH_KEYS = [
  'SystemRoot',
  'windir',
  'SystemDrive',
  'COMSPEC',
  'PATHEXT',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
] as const;

export function childEnv(
  installDir: string,
  appDir: string,
  scratchDir: string,
  proxyEnv: Record<string, string>,
): NodeJS.ProcessEnv {
  const home = scratchDir || appDir;
  const env: NodeJS.ProcessEnv = {
    ...proxyEnv,
    HOME: home,
    PWD: appDir,
    TMPDIR: home,
    LANG: 'C',
    LC_ALL: 'C',
    // Skip npm lifecycle scripts under the cage (all platforms). A package's
    // install/postinstall spawns a shell (`sh -c ...`) that the sandbox
    // deliberately has no binary for, so a script-y dep (e.g. esbuild)
    // otherwise fails the whole `npm install` with a cryptic "sh: Operation not
    // permitted". More importantly, running UNREVIEWED postinstall code inside
    // the agent's cage is exactly what the approval gate exists to prevent.
    // Skipping loses nothing: the dep still records in package.json + the
    // lockfile and its JS is fetched (so import works), and the FULL,
    // script-running install happens UNCONFINED at Apply (app-build.ts `npm
    // ci`, separate dist tree), so the built app is unaffected. Consistent with
    // the cage having no shell (`npm run` cannot work here either). An
    // npm_config_* env var so it needs no rewrite of the agent's command.
    npm_config_ignore_scripts: 'true',
  };
  if (process.platform === 'win32') {
    for (const k of WIN_PASSTHROUGH_KEYS) if (process.env[k]) env[k] = process.env[k];
    env.USERPROFILE = home;
    env.APPDATA = path.join(home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
    env.TEMP = home;
    env.TMP = home;
    env.npm_config_cache = path.join(home, 'npm-cache');
    const root = process.env.SystemRoot;
    env.PATH = [toolboxDir(installDir), root && path.join(root, 'System32'), root]
      .filter(Boolean)
      .join(';');
  } else if (process.platform === 'darwin') {
    env.PATH = [toolboxDir(installDir), '/usr/bin', '/bin'].filter(Boolean).join(':');
  }
  return env;
}

/**
 * Extra env for node/npm/npx so the bundled node's global fetch() routes
 * through the egress broker (NODE_OPTIONS --require the proxy preload, which
 * sets undici's global dispatcher from the proxy env). Node's fetch/undici
 * ignores HTTP(S)_PROXY otherwise, so a `node -e "fetch(...)"` inside the cage
 * would hit a direct socket the Landlock cage denies. Only the preload path is
 * added (undici is required by absolute path inside it, so no NODE_PATH
 * pollution). Returns {} if the preload isn't present, so nothing breaks.
 */
export function nodeProxyEnv(installDir: string): Record<string, string> {
  const preload = path.join(installDir, 'native', 'node-proxy-preload.cjs');
  if (!fs.existsSync(preload)) return {};
  // Quote the path so an install dir with spaces still parses in NODE_OPTIONS.
  // win32 + darwin: ALSO disable the module loader's realpath. Node's JS
  // realpath lstats every ancestor from the root down, and NEITHER a Windows
  // AppContainer (cannot stat C:\) nor the macOS Seatbelt cage (cannot stat
  // /Users, /) grants those ancestors - so npm's main-module resolution dies
  // with EPERM (e.g. `lstat '/Users'`).
  // Internal modules capture fs.realpathSync at bootstrap, BEFORE any preload
  // could patch it, so only these flags reach the loader; the preload shims the
  // RUNTIME fs.realpath side on the same two OSes.
  // Linux needs neither: Landlock does not gate stat, so ancestor lstat just
  // succeeds there.
  const flags =
    process.platform === 'win32' || process.platform === 'darwin'
      ? ` ${CAGED_REALPATH_FLAGS.join(' ')}`
      : '';
  return { NODE_OPTIONS: `--require ${JSON.stringify(preload)}${flags}` };
}

/**
 * Format the captured result into the string the model sees. Shows the command
 * line, the (capped) combined output, and the exit status - enough for the
 * model to react to a failure and try again.
 */
function formatResult(opts: {
  display: string;
  confined: boolean;
  out: string;
  truncated: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  timeoutMs: number;
}): string {
  const { display, confined, out, truncated, code, signal, timedOut, timeoutMs } = opts;
  const head = `$ ${display}${confined ? '' : '   [UNCONFINED - the sandbox is off]'}`;
  const body = out.trim() ? out.trimEnd() : '(no output)';
  const tail = timedOut
    ? `[timed out after ${timeoutMs / 1000}s - killed]`
    : signal
      ? `[killed by ${signal}]`
      : `[exit ${code ?? '?'}]`;
  const note = truncated ? `\n… (output truncated at ${OUTPUT_CAP} bytes)` : '';
  return `${head}\n${body}${note}\n${tail}`;
}

/**
 * Run one child to completion, capping output and enforcing a timeout. Never
 * rejects - spawn errors are folded into the returned text so the model can
 * self-correct.
 */
function runChild(
  child: ReturnType<typeof spawn>,
  display: string,
  confined: boolean,
  abortSignal?: AbortSignal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<RunResult> {
  return new Promise((resolve) => {
    let out = '';
    let truncated = false;
    let settled = false;
    let aborted = false;
    const add = (buf: Buffer): void => {
      if (truncated) return;
      const room = OUTPUT_CAP - out.length;
      if (buf.length > room) {
        out += buf.subarray(0, room).toString('utf8');
        truncated = true;
        child.kill('SIGKILL'); // stop a firehose from running on after we stop reading
      } else {
        out += buf.toString('utf8');
      }
    };
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    // Stop-now: when the user aborts the turn (the Stop button), kill this
    // child at once - using the SAME SIGKILL the timeout/output-cap already
    // use - so a long-running command does not keep executing after Stop.
    // Registered once; removed in finish() so a completed run leaves no
    // listener on the turn's signal.
    const onAbort = (): void => {
      aborted = true;
      child.kill('SIGKILL');
    };
    if (abortSignal) {
      if (abortSignal.aborted) onAbort();
      else abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    const finish = (r: RunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort);
      resolve(r);
    };

    child.on('error', (e: NodeJS.ErrnoException) => {
      // ENOENT/EACCES here means the confined exec was refused or the toolbox
      // is missing.
      finish({ ok: false, text: `${display}: could not run (${e.code || e.message}).` });
    });
    child.on('close', (code, signal) => {
      finish({
        ok: !timedOut && !aborted && code === 0,
        text: aborted
          ? `${display}: stopped.`
          : formatResult({ display, confined, out, truncated, code, signal, timedOut, timeoutMs }),
      });
    });
  });
}

/**
 * Build the `run` implementation bound to one app + its live scope/network.
 * Returns the function agent-tools.ts wires as the `run` tool's execute().
 */
export function makeConfinedRunner(
  deps: RunnerDeps,
): (command: string, args: string[], signal?: AbortSignal) => Promise<string> {
  return async (command, rawArgs, signal) => {
    // The user already hit Stop before this call ran - do not spawn anything.
    if (signal?.aborted) return `${command}: stopped.`;
    const badCmd = checkCommand(command);
    if (badCmd) return badCmd;
    const args = (Array.isArray(rawArgs) ? rawArgs : []).map((a) => String(a));
    if (args.length > MAX_ARGS) return `run: too many arguments (max ${MAX_ARGS}).`;
    const badRegex = checkToyboxRegex(command, args);
    if (badRegex) return badRegex;

    const target = resolveTarget(command, deps.installDir);
    if ('error' in target) return target.error;

    const scope = deps.scope();
    const { proxyEnv, brokerPort, brokerPipe, brokerUnix } = deps.network();
    const display = `${command}${args.length ? ' ' + args.join(' ') : ''}`;
    const argv = [...target.prefixArgs, ...args];

    // Unconfined LEVEL: the user explicitly turned the whole cage off (with an
    // ack). Run direct and label the output UNCONFINED honestly. This is the
    // containment LEVEL - checked BEFORE, and distinct from, the network MODE
    // below (which only governs how a CONFINED run reaches the network). It
    // still gets the broker proxy env so a proxy-aware tool routes through it.
    if (!scope || scope.unconfined) {
      const env = {
        ...childEnv(deps.installDir, deps.appDir, deps.scratchDir, proxyEnv),
        ...target.extraEnv,
        ...(brokerPipe ? { TWEAKABLE_BROKER_PIPE: brokerPipe } : {}),
        ...(NODE_PROGRAMS.has(command) ? nodeProxyEnv(deps.installDir) : {}),
      };
      const child = spawn(target.file, argv, {
        cwd: deps.appDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return (await runChild(child, display, false, signal, deps.timeoutMs)).text;
    }

    // Confined/extended: wait for the cage to be ready (Windows grant
    // reconcile) before spawning.
    if (deps.ready) {
      await deps.ready();
      if (signal?.aborted) return `${display}: stopped.`;
    }

    // Confined/extended: pick the network MODE (fresh per call: reads the
    // per-app approval + machine facts). 'refuse' = an old kernel that can
    // neither confine network nor do "no network", and the user has not
    // approved unconfined access - fail closed with an actionable message.
    const mode: RunNetMode = deps.netMode ? deps.netMode() : 'broker';
    if (mode === 'refuse') {
      return (
        "run: refused - this kernel (Linux < 6.7) cannot confine the sandbox's network, and the " +
        '"no network" fallback is unavailable (unprivileged user namespaces are disabled on this ' +
        "system). Update the kernel, or approve unconfined network for this app in the assistant's " +
        'Containment settings (that lets `run` reach any host; the file cage still applies).'
      );
    }
    // Only 'broker' mode routes the child through the egress proxy. 'none' has
    // no network at all (empty netns), and 'open' is direct host network (the
    // user approved unconfined), so neither gets the proxy vars (they would
    // just point at an unreachable/irrelevant broker).
    const useBroker = mode === 'broker';

    // Decide the confined network MECHANISM (before building env, which needs
    // the bridge path):
    //   - broker + Linux with a unix bridge + usable netns: run in an EMPTY
    //     network namespace (no direct TCP/UDP to ANY host) and reach the
    //     broker over its unix socket. This closes two holes the Landlock
    //     deny-tcp + port-hole path leaves open on Linux - Landlock is TCP-only
    //     so UDP egress stays open, and its port hole is address-agnostic so
    //     the child could raw-TCP any host on the broker's (env-readable) port.
    //   - broker otherwise (macOS/Windows, or Linux without a usable
    //     netns/bridge): Landlock deny-tcp + a single broker-port hole (mac's
    //     profile hole is address-scoped; Windows reaches the broker over the
    //     pipe bridge). The fallback still confines the filesystem.
    //   - none: an empty netns with NO bridge (no network at all).
    //   open/other: no cage net rules.
    let netnsToolbox: string | null = null;
    let helperNet: HelperNetOpts = {};
    // The path the node-proxy preload redials the broker host:port to (win pipe
    // / linux unix).
    let bridgePath: string | null = brokerPipe;
    if (useBroker) {
      helperNet = { denyTcp: true, allowTcpPorts: brokerPort ? [brokerPort] : [] };
      if (process.platform === 'linux' && brokerUnix) {
        const tb = resolveToolboxCommand(deps.installDir, 'unshare');
        if (!('error' in tb) && netnsAvailable(tb.file)) {
          netnsToolbox = tb.file; // wrap the whole confined invocation in an empty netns
          // netns blocks every IP socket, so no Landlock TCP rules (or hole);
          // the broker's unix socket is the one outside socket the cage may
          // connect to (Landlock ABI >= 9).
          helperNet = { allowUnix: [path.dirname(brokerUnix)] };
          bridgePath = brokerUnix; // preload redials the broker host:port to this unix socket
        }
      }
    } else if (mode === 'none') {
      const tb = resolveToolboxCommand(deps.installDir, 'unshare');
      if ('error' in tb) {
        return `run: refused - the "no network" sandbox needs the bundled toolbox, which is unavailable: ${tb.error}`;
      }
      netnsToolbox = tb.file;
    }

    const env = {
      ...childEnv(deps.installDir, deps.appDir, deps.scratchDir, useBroker ? proxyEnv : {}),
      ...target.extraEnv,
      // Tell the node-proxy preload to redial the broker's host:port to the
      // bridge path: a \\.\pipe\... on Windows, or the broker's unix socket on
      // Linux (empty-netns broker mode). A caged child otherwise has no way to
      // reach the broker's loopback TCP port.
      ...(useBroker && bridgePath ? { TWEAKABLE_BROKER_PIPE: bridgePath } : {}),
      // node/npm/npx: make global fetch() proxy-aware (routes through the
      // broker).
      ...(useBroker && NODE_PROGRAMS.has(command) ? nodeProxyEnv(deps.installDir) : {}),
    };
    const spawnOpts: SpawnOptions = {
      cwd: deps.appDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    };

    // exec THROUGH the cage. The network side depends on the mechanism chosen
    // above:
    //   broker (Linux, netns bridge) -> empty netns, broker reached over its
    //                                   unix socket
    //   broker (mac/win or fallback)  -> deny-TCP + a single hole to the egress
    //                                    broker
    //   none   -> an empty network namespace: NO network at all (old kernel,
    //             not approved)
    //   open   -> host network, no broker (old kernel, user approved
    //             unconfined); file cage stays
    try {
      const child = spawnConfined(
        deps.installDir,
        scope,
        target.file,
        argv,
        spawnOpts,
        helperNet,
        netnsToolbox,
      );
      return (await runChild(child, display, true, signal, deps.timeoutMs)).text;
    } catch (e) {
      // spawnConfined throws fail-closed (no cage backend / missing helper).
      // Never fall back to an unconfined run - report why instead.
      return `run: refused - the sandbox could not be applied: ${errorText(e)}`;
    }
  };
}
