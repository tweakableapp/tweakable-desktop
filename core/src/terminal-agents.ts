// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// terminal-agents.ts - the subscription agents (Claude Code, OpenAI's Codex
// CLI, xAI's Grok Build, Google's Antigravity) in the assistant's terminal:
// installing them and keeping them on their vendor's channel, signing in, and
// launching them in the cage on each OS; the terminal's PTY host, its
// clipboard / file drops and its prompt log.
//==============================================================================

import { app, utilityProcess, clipboard, nativeImage, shell } from 'electron';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { CheckResult } from './agent-check';
import {
  type AgentSessionLockResult,
  agentWinTempDir,
  macAgentDeveloperBin,
  macAgentProfileOpts,
  SIGN_IN_OPEN_INTERVAL_MS,
} from './agent-cli';
import {
  type HookServer,
  startHookServer,
  asarUnpackedPath,
  hookCommand,
  hookExecCommand,
  cmdLauncherScript,
  launcherScript,
  openUrlLauncherScript,
  HOOK_SOCKET_ENV,
} from './agent-hooks';
import { createPromptLog } from './agent-prompts';
import type { TurnSignal } from './agent-turn';
import {
  activeVersion,
  installThenNotify,
  readUpdateState,
  acquireUpdateLock,
  dueForCheck,
  writeUpdateState,
  updateTarget,
  recordUpdateResult,
  pruneInstalls,
  shownLastTest,
} from './agent-updates';
import { tweakableDataRoot } from './app-location';
import { REPRO_CLI_NAME, reproPrompt } from './app-repro';
import {
  buildAntigravityRules,
  buildClaudeCodePrompt,
  buildCodexPrompt,
  buildGrokPrompt,
  uploadMaxMB,
} from './assistant';
import { sendToAssistant } from './assistant-channel';
import { readFileBelow, writeFileBelow } from './atomic-file';
import { type CallbackRelay, startCallbackRelay } from './callback-relay';
import {
  type InstallResult,
  claudeCodePaths,
  findClaudeBinary,
  currentClaudePlatform,
  CLAUDE_CODE_VERSION,
  installClaudeCode,
  CLAUDE_WIN_CAPABILITY,
  CLAUDE_WIN_COMMAND_JOBS_ENV,
  claudeCodeEnv,
  claudeWinCageScope,
  claudeWinCageEnv,
  claudeMacCageScope,
  claudeMacDeveloperBin,
  claudeCageScope,
  claudeConfigWithTrust,
  claudeTrustKey,
  claudeHookSettings,
  bunPreloadOption,
  isClaudeSignInUrl,
  claudeCallbackPort,
  claudeEgressHosts,
  claudeCageEnv,
  parseClaudeAuthStatus,
  proxyEnvAtPort,
  CLAUDE_HOOK_SIGNALS,
  CLAUDE_APPEND_PROMPT_FILENAME,
  claudeLaunchArgs,
  claudeSessionFolders,
} from './claude-code';
import { checkClaudeCode } from './claude-code-check';
import { fetchStableVersion } from './claude-code-updates';
import {
  codexPaths,
  findCodexBinary,
  currentCodexPlatform,
  CODEX_VERSION,
  type CodexModelInfo,
  CODEX_MODELS_ARGS,
  codexEnv,
  parseCodexModels,
  installCodex,
  codexMacCageScope,
  CODEX_HOOK_SIGNALS,
  codexCageScope,
  isCodexSignInUrl,
  codexCallbackPort,
  codexEgressHosts,
  codexCageEnv,
  CODEX_SIGN_IN_PORT,
  codexConfigWithDefaults,
  codexLaunchArgs,
  codexTrustRoot,
} from './codex';
import { checkCodex } from './codex-check';
import { fetchCodexChannelVersion } from './codex-updates';
import {
  GROK_HOOK_SIGNALS,
  GROK_MODELS_ARGS,
  GROK_VERSION,
  currentGrokPlatform,
  findGrokBinary,
  grokCageEnv,
  grokCageScope,
  grokCallbackPort,
  grokEgressHosts,
  grokEnv,
  grokHookHandler,
  grokMacCageScope,
  grokPaths,
  grokTrustFilePath,
  grokTrustedFoldersWithTrust,
  grokUserHome,
  grokWinCageScope,
  isGrokSignInUrl,
  parseGrokModels,
  writeGrokMacZshrc,
  type GrokModels,
  grokHookFilePath,
  grokHookFileText,
  grokLastPromptedSession,
  grokLaunchArgs,
  writeGrokHookFile,
} from './grok';
import { checkGrok } from './grok-check';
import { installGrok } from './grok-install';
import { checkGrokChannel } from './grok-updates';
import {
  ANTIGRAVITY_BIND_PORTS,
  ANTIGRAVITY_CONTEXT_HOOK,
  ANTIGRAVITY_HOOK_SIGNALS,
  ANTIGRAVITY_MODELS_ARGS,
  ANTIGRAVITY_VERSION,
  antigravityCageEnv,
  antigravityCageScope,
  antigravityEgressHosts,
  antigravityEnv,
  antigravityHookCommand,
  antigravityMacCageScope,
  antigravityWinCageScope,
  antigravityMcpServerEntry,
  antigravityPaths,
  currentAntigravityPlatform,
  findAntigravityBinary,
  isAntigravitySignInUrl,
  parseAntigravityModels,
  writeAntigravityMacOpen,
  type AntigravityModel,
  ANTIGRAVITY_RULES_FILE_MAX_BYTES,
  acquireAntigravitySessionLock,
  takeOverAntigravitySession,
  antigravityLaunchArgs,
  writeAntigravityHookFile,
  writeAntigravityMcpFile,
  writeAntigravityRulesFile,
  writeAntigravitySessionRulesFile,
} from './antigravity';
import { checkAntigravity } from './antigravity-check';
import { installAntigravity } from './antigravity-install';
import {
  antigravityChannelDownload,
  checkAntigravityChannel,
  readAntigravityChannel,
} from './antigravity-updates';
import type { ContainmentScope } from './containment';
import { linuxEgressSocketPath } from './egress-actions';
import { start as startEgress } from './egress-broker';
import { errorText } from './error-text';
import { INSTALL_DIR } from './kit-identity';
import { macDeveloperDir } from './linked-git';
import { resolveNodeRuntime, nodeInvocation, execPathEnv } from './node-runtime';
import { type PtyHostClient, createPtyHostClient } from './pty-host-client';
import {
  winGrantAncestors,
  startPipeBridgeForProfile,
  winConfinedArgv,
  macConfinedArgv,
  linuxConfinedArgv,
  windowsPowerShellPath,
  winHelperPath,
  helperNetnsUsable,
  type PipeBridge,
  winCageProfileFor,
  winGrantAncestorsElevated,
  winInboundPath,
  winProfileName,
} from './sandbox';
import { session } from './session-state';
import { appLogFile, logShell } from './shell-log';
import {
  parseClipboardFiles,
  parseFileDropList,
  WIN_FILE_DROP_SCRIPT,
  type StageResult,
  pasteTextForPaths,
  TERMINAL_UPLOADS_DIRNAME,
} from './terminal-attach';
import { terminalOffered, terminalSupported, withPathFirst, terminalEnv } from './terminal-preview';

export function getPtyHost(): PtyHostClient {
  if (!session.ptyHost) {
    session.ptyHost = createPtyHostClient({
      fork: () =>
        utilityProcess.fork(path.join(__dirname, 'pty-host.js'), [], {
          serviceName: 'Tweakable terminal',
          stdio: 'inherit',
        }),
      onHostExit: (code) =>
        logShell(
          'warn',
          'terminal',
          `the terminal host process exited unexpectedly (code ${code})`,
        ),
    });
  }
  return session.ptyHost;
}

/**
 * The per-machine Tweakable data root, shared by every app and Kit on the
 * machine: each agent's private copies live under <dataRoot>/tools/<agent>/
 * <version>, its config folder (or home) beside them.
 */
function agentsDataRoot(): string {
  return tweakableDataRoot(process.platform, process.env, os.homedir());
}

/**
 * An agent's folders: every installed version under `toolsDir`, one in
 * `installDir`, and its config folder (Antigravity: its home).
 */
interface AgentDirs {
  toolsDir: string;
  installDir: string;
  configDir: string;
}

/**
 * What every agent derives the same way from its pinned version, its build for
 * this machine and its folders: `dirs(version)` (by default the version a
 * start uses), `findBinary(installDir)`, `installed(version)`, `active()` (the
 * last tested update, else the pinned one - agent-updates.ts activeVersion),
 * and the AgentUpdater fields these give (`updaterFields`, spread into each
 * updater).
 */
function agentVersions<P>(o: {
  pinned: string;
  platform: () => P | null;
  paths: (dataRoot: string, version: string) => AgentDirs;
  find: (installDir: string, plat: P | null) => string | null;
}) {
  const findBinary = (installDir: string) => o.find(installDir, o.platform());
  const installed = (version: string) =>
    !!findBinary(o.paths(agentsDataRoot(), version).installDir);
  const active = () =>
    activeVersion(
      readUpdateState(o.paths(agentsDataRoot(), o.pinned).toolsDir),
      o.pinned,
      installed,
    );
  const dirs = (version: string = active()) => o.paths(agentsDataRoot(), version);
  return {
    platform: o.platform,
    dirs,
    findBinary,
    installed,
    active,
    updaterFields: {
      pinned: o.pinned,
      supported: () => !!o.platform() && !!resolveNodeRuntime(INSTALL_DIR),
      toolsDir: () => dirs().toolsDir,
      installed,
      active,
      installDir: (version: string) => dirs(version).installDir,
    },
  };
}

/**
 * Claude Code's private install + config folders (<dataRoot>/tools/
 * claude-code/<version>, <dataRoot>/claude-code-config), kept on Anthropic's
 * `stable` tag (claudeUpdater).
 */
const claudeVersions = agentVersions({
  pinned: CLAUDE_CODE_VERSION,
  platform: currentClaudePlatform,
  paths: claudeCodePaths,
  find: findClaudeBinary,
});

// ---- Keeping a terminal agent on its vendor's channel (agent-updates.ts) ----
/**
 * Claude Code follows Anthropic's `stable` tag (claude-code-updates.ts), Codex
 * the newest release out for a week (codex-updates.ts), Grok Build xAI's
 * `stable` pointer once it held a week (grok-updates.ts), Antigravity the
 * release Google's manifest named for a week (antigravity-updates.ts). After a
 * terminal start (at most once a day) or on "Check for updates": read the
 * channel, install a newer version side by side, TEST it in the cage
 * (claude-code-check.ts / codex-check.ts / grok-check.ts /
 * antigravity-check.ts) and make it the one the NEXT start uses - a running
 * session keeps its binary. One run per agent at a time; Settings > AI shows
 * the state (`changedEvent`).
 * TWEAKABLE_CLAUDE_CODE_UPDATES=off / TWEAKABLE_CODEX_UPDATES=off /
 * TWEAKABLE_GROK_UPDATES=off / TWEAKABLE_ANTIGRAVITY_UPDATES=off turn the
 * automatic run off (the e2e suite: no real download).
 */
interface AgentUpdater {
  /**
   * in the log
   */
  name: string;
  /**
   * the core's known-good version (first install + fallback)
   */
  pinned: string;
  autoUpdatesEnv: string;
  /**
   * pushed to the assistant when the state changed
   */
  changedEvent: string;
  supported: () => boolean;
  toolsDir: () => string;
  installed: (version: string) => boolean;
  active: () => string;
  fetchChannel: () => Promise<string>;
  /**
   * npm's output goes to `onOutput` (the panel's consent card for a first
   * install).
   */
  install: (version: string, onOutput?: (text: string) => void) => Promise<InstallResult>;
  test: (installDir: string, binary: string) => Promise<CheckResult>;
  installDir: (version: string) => string;
  /**
   * Why a test cannot run here yet (Windows: the one-time admin permission),
   * else null.
   */
  notReady?: () => Promise<string | null>;
}
const agentUpdateRuns = new Map<string, Promise<void>>();

function notifyAgentChanged(u: AgentUpdater): void {
  sendToAssistant(u.changedEvent);
}

export function agentAutoUpdates(u: AgentUpdater): boolean {
  return process.env[u.autoUpdatesEnv] !== 'off';
}

export function updateAgent(u: AgentUpdater, force: boolean): Promise<void> {
  let run = agentUpdateRuns.get(u.name);
  if (!run) {
    run = runAgentUpdate(u, force)
      .catch((err: unknown) => {
        logShell('warn', 'terminal', `${u.name} update failed: ${String(err)}`);
      })
      .finally(() => {
        agentUpdateRuns.delete(u.name);
        notifyAgentChanged(u);
      });
    agentUpdateRuns.set(u.name, run);
    notifyAgentChanged(u);
  }
  return run;
}

async function runAgentUpdate(u: AgentUpdater, force: boolean): Promise<void> {
  if (!u.supported()) return;
  const toolsDir = u.toolsDir();
  // Every Tweakable core process shares the tools folder: one run on the
  // machine at a time.
  const release = acquireUpdateLock(toolsDir);
  if (!release) {
    logShell(
      'info',
      'terminal',
      `${u.name} update skipped: another Tweakable process is running one`,
    );
    return;
  }
  try {
    await runAgentUpdateLocked(u, toolsDir, force);
  } finally {
    release();
  }
}

async function runAgentUpdateLocked(
  u: AgentUpdater,
  toolsDir: string,
  force: boolean,
): Promise<void> {
  const state = readUpdateState(toolsDir);
  if (!force && !dueForCheck(state, Date.now())) return;
  let channel: string | null = null;
  try {
    channel = await u.fetchChannel();
    state.latestStable = channel;
    state.lastCheckError = null;
  } catch (err) {
    state.lastCheckError = errorText(err);
  }
  state.lastCheckAt = new Date().toISOString();
  writeUpdateState(toolsDir, state);
  const target = updateTarget(state, channel, u.pinned, u.active());
  if (!target) return;
  // A test that cannot run must never mark the version failed: wait.
  const notReady = (await u.notReady?.()) ?? null;
  if (notReady) {
    logShell('info', 'terminal', `${u.name} ${target} is available; it is tested once ${notReady}`);
    return;
  }
  logShell('info', 'terminal', `${u.name} update ${u.active()} -> ${target}: installing`);
  const inst = await u.install(target);
  const result: CheckResult =
    inst.ok && inst.binary
      ? await u.test(u.installDir(target), inst.binary)
      : { ok: false, detail: `the download failed: ${inst.error ?? 'unknown error'}` };
  if (result.notRun) {
    logShell('info', 'terminal', `${u.name} ${target} not tested yet: ${result.detail}`);
    return;
  }
  // Re-read: another core (possibly an older one, without the update lock) may
  // have changed the state meanwhile.
  const before = readUpdateState(toolsDir);
  const next = recordUpdateResult(before, {
    version: target,
    ok: result.ok,
    detail: result.detail,
    at: new Date().toISOString(),
    downloaded: inst.ok,
    active: u.active(),
  });
  if (next === before) {
    logShell(
      'info',
      'terminal',
      `${u.name} ${target} is already in use (installed by another Tweakable process); this run's failure is dropped: ${result.detail}`,
    );
    return;
  }
  writeUpdateState(toolsDir, next);
  // Keep the version now in use and the previous one (the running session's
  // binary is one of them).
  const keep = [u.active(), next.previous].filter((v): v is string => !!v);
  pruneInstalls(toolsDir, keep);
  logShell(
    result.ok ? 'info' : 'warn',
    'terminal',
    `${u.name} ${target} ${result.ok ? 'passed its test - used from the next start' : `failed its test: ${result.detail}`}`,
  );
}

/**
 * What Settings > AI shows about an agent's version (and the panel's consent
 * card).
 */
export function agentVersionStatus(u: AgentUpdater) {
  const state = readUpdateState(u.toolsDir());
  const version = u.active();
  return {
    supported: u.supported(),
    installed: u.installed(version),
    version,
    pinned: u.pinned,
    previous: state.previous && u.installed(state.previous) ? state.previous : null,
    latestStable: state.latestStable,
    lastCheckAt: state.lastCheckAt,
    lastCheckError: state.lastCheckError,
    lastTest: shownLastTest(state, version),
    // A failed download is retried at the next check; a version that failed its
    // test is skipped.
    lastTestSkipped: !!state.lastTest && state.skipped.includes(state.lastTest.version),
    updating: agentUpdateRuns.has(u.name),
    autoUpdates: agentAutoUpdates(u),
  };
}

/**
 * Roll back to the previous version (used from the next start); the version
 * left is never picked again automatically. Its folder stays until the next
 * update run prunes it (a running session may still use it).
 */
export function rollbackAgent(u: AgentUpdater): { ok: boolean; error?: string } {
  const toolsDir = u.toolsDir();
  const state = readUpdateState(toolsDir);
  const prev = state.previous;
  if (!prev || !u.installed(prev)) return { ok: false, error: 'no previous version' };
  const left = u.active();
  state.skipped = [...new Set([...state.skipped, left])];
  state.current = prev;
  state.previous = null;
  writeUpdateState(toolsDir, state);
  logShell('info', 'terminal', `${u.name} rolled back ${left} -> ${prev} (from the next start)`);
  notifyAgentChanged(u);
  return { ok: true };
}
const claudeUpdater: AgentUpdater = {
  ...claudeVersions.updaterFields,
  name: 'Claude Code',
  autoUpdatesEnv: 'TWEAKABLE_CLAUDE_CODE_UPDATES',
  changedEvent: 'shell:claude-code-changed',
  fetchChannel: () => fetchStableVersion(),
  install: (version, onOutput = () => {}) =>
    installClaudeCode({
      paths: claudeVersions.dirs(version),
      runtime: resolveNodeRuntime(INSTALL_DIR)!,
      plat: currentClaudePlatform()!,
      version,
      onOutput,
    }),
  test: (installDir, binary) => testClaudeVersion(installDir, binary),
  /**
   * Windows: the caged test needs the one-time admin permission like a start
   * does.
   */
  notReady: async () =>
    (await claudeAdminStatus()).needed ? 'the one-time Windows permission is given' : null,
};

/**
 * Test an installed version in the cage (claude-code-check.ts), with a
 * throwaway config + scratch folder (never the user's Claude Code config: no
 * login, no sessions touched).
 */
async function testClaudeVersion(installDir: string, binary: string): Promise<CheckResult> {
  const hooks = await getAgentHooks();
  if (!hooks) return { ok: false, detail: 'the hook channel is unavailable' };
  const scope = session.activeScope;
  const caged = ['linux', 'win32', 'darwin'].includes(process.platform) && !scope?.unconfined;
  if (caged && !scope) return { ok: false, detail: 'the sandbox is not ready yet' };
  const hookDir = hooks.server.dir;
  const checkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-cc-check-'));
  if (process.platform === 'win32' && caged) {
    // Claude Code vets every folder above the files it is given
    // (claudeWinAncestorDirs).
    const g = await winGrantAncestors(INSTALL_DIR, [checkDir, hookDir], CLAUDE_WIN_CAPABILITY);
    if (g.status !== 'ok') {
      fs.rmSync(checkDir, { recursive: true, force: true });
      return g.status === 'needs-admin'
        ? { ok: false, notRun: true, detail: 'the one-time Windows permission is missing' }
        : { ok: false, notRun: true, detail: `could not grant the parent folders: ${g.detail}` };
    }
  }
  const work = path.join(checkDir, 'work');
  fs.mkdirSync(work);
  const tag = crypto.randomBytes(8).toString('hex');
  const appendMarker = `TWEAKABLE-CHECK-INSTRUCTIONS-${tag}`;
  const contextMarker = `TWEAKABLE-CHECK-CONTEXT-${tag}`;
  const appendFile = path.join(checkDir, 'instructions.md');
  fs.writeFileSync(appendFile, `${appendMarker}\n`);
  const events: string[] = [];
  const prompts: string[] = [];
  const reg = hooks.server.register((event, prompt) => {
    events.push(event);
    if (prompt !== undefined) prompts.push(prompt);
    return event === 'UserPromptSubmit' ? contextMarker : undefined;
  });
  // Windows: the realpath fallback must still load in this version (else a
  // caged session spins).
  const preloadMark = hooks.bunPreload ? path.join(checkDir, 'preload-mark') : null;
  try {
    const env = withPathFirst(
      {
        ...claudeCodeEnv(
          terminalEnv(process.env),
          path.join(checkDir, 'config'),
          process.platform,
          hooks.bunPreload,
        ),
        ...(preloadMark ? { TWEAKABLE_PRELOAD_MARK: preloadMark } : {}),
        ...reg.env,
        HOME: checkDir,
        TMPDIR: checkDir,
        CLAUDE_CODE_TMPDIR: checkDir,
        npm_config_ignore_scripts: 'true',
      },
      hooks.pathDirs,
    );
    const result = await checkClaudeCode({
      binary,
      cwd: work,
      settingsFile: hooks.claudeSettingsFile,
      appendFile,
      appendMarker,
      contextMarker,
      env,
      events: () => events,
      prompts: () => prompts,
      launch: async (file, args, e, apiPort) => {
        if (process.platform === 'win32') {
          // Windows: the hook bridge as for a terminal start; in the cage, the
          // fake API (on the host's loopback, out of the cage's reach) through
          // its own pipe bridge + the in-cage forwarder (claude-code-check.ts
          // retries a lost forwarder port), and the shim's job per command as
          // in a session.
          const profile = claudeWinProfile(scope);
          const hookEnv = await claudeWinHookEnv(profile);
          if (!caged || !scope) return { file, args, env: { ...e, ...hookEnv } };
          const cage = claudeWinCageScope(scope, {
            installDir,
            configDir: checkDir,
            extraRead: [hookDir],
          });
          const api = await startPipeBridgeForProfile(INSTALL_DIR, profile, apiPort);
          const inCage = await freeLoopbackPort();
          const confined = winConfinedArgv(INSTALL_DIR, cage, file, args, {
            capName: CLAUDE_WIN_CAPABILITY,
            loopbackProxy: { port: inCage, pipeName: api.pipeName },
          });
          return {
            ...confined,
            env: {
              ...e,
              ...hookEnv,
              ...claudeWinCageEnv(checkDir),
              ...CLAUDE_WIN_COMMAND_JOBS_ENV,
              ANTHROPIC_BASE_URL: `http://127.0.0.1:${inCage}`,
            },
            cleanup: () => api.close(),
          };
        }
        if (!caged || !scope) return { file, args, env: e };
        if (process.platform === 'darwin') {
          const developerDir = macDeveloperDir();
          const cage = claudeMacCageScope(scope, {
            installDir,
            configDir: checkDir,
            extraRead: [hookDir],
            developerDir,
          });
          const confined = macConfinedArgv(
            cage,
            file,
            args,
            macAgentProfileOpts(apiPort, [hookDir]),
          );
          const developerBin = claudeMacDeveloperBin(developerDir);
          return { ...confined, env: developerBin ? withPathFirst(e, [developerBin]) : e };
        }
        const cage = claudeCageScope(scope, {
          installDir,
          configDir: checkDir,
          extraRead: [hookDir],
          isRealDir: (p) => {
            try {
              return fs.lstatSync(p).isDirectory();
            } catch {
              return false;
            }
          },
        });
        const confined = linuxConfinedArgv(INSTALL_DIR, cage, file, args, {
          denyTcp: true,
          allowTcpPorts: [apiPort],
          allowUnix: [hookDir],
        });
        return { ...confined, env: e };
      },
    });
    if (result.ok && preloadMark && !fs.existsSync(preloadMark))
      return {
        ok: false,
        detail: "the Windows realpath fallback did not load (Bun's BUN_OPTIONS)",
      };
    return result;
  } finally {
    reg.unregister();
    fs.rmSync(checkDir, { recursive: true, force: true });
  }
}

// ---- OpenAI's Codex CLI in the terminal (codex.ts) --------------------------
/**
 * Codex's private install + config folders (<dataRoot>/tools/codex/<version>,
 * <dataRoot>/codex-home), kept on its channel like Claude Code (codexUpdater).
 */
const codexVersions = agentVersions({
  pinned: CODEX_VERSION,
  platform: currentCodexPlatform,
  paths: codexPaths,
  find: findCodexBinary,
});
/**
 * Codex's model catalog for Settings > AI's model dropdown (codex.ts
 * CODEX_MODELS_ARGS): the list shipped inside the Codex version in use, read
 * once per version (null = not installed, not offered here, or the read
 * failed - the panel keeps the free-text field). Uncaged, fixed argv, a fresh
 * throwaway CODEX_HOME (also its working folder): nothing the agent can write
 * is read, and the binary's folder is read-only to the agent's cage.
 */
const codexModelsByVersion = new Map<string, Promise<CodexModelInfo[] | null>>();

export function codexModels(): Promise<CodexModelInfo[] | null> {
  const plat = currentCodexPlatform();
  if (!plat) return Promise.resolve(null);
  const version = codexVersions.active();
  const bin = findCodexBinary(codexVersions.dirs(version).installDir, plat);
  if (!bin) return Promise.resolve(null);
  let models = codexModelsByVersion.get(version);
  if (!models) {
    models = readCodexModels(bin);
    codexModelsByVersion.set(version, models);
    // A failed read is retried next time (a slow first start, a transient
    // error).
    void models.then((m) => {
      if (!m) codexModelsByVersion.delete(version);
    });
  }
  return models;
}

function readCodexModels(bin: string): Promise<CodexModelInfo[] | null> {
  let home: string;
  try {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-codex-models-'));
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (models: CodexModelInfo[] | null) => {
      if (settled) return;
      settled = true;
      fs.rmSync(home, { recursive: true, force: true });
      if (!models) logShell('warn', 'terminal', 'could not read the Codex model list');
      resolve(models);
    };
    const cp = spawn(bin, CODEX_MODELS_ARGS, {
      cwd: home,
      env: codexEnv(terminalEnv(process.env), home),
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20000,
    });
    cp.stdout?.on('data', (d: Buffer) => {
      // The catalog is ~650 KB (it carries each model's instructions); anything
      // far larger is not it.
      if (out.length < 8_000_000) out += d.toString('utf8');
    });
    cp.on('error', () => done(null));
    cp.on('close', (code) => done(code === 0 ? parseCodexModels(out) : null));
  });
}
const codexUpdater: AgentUpdater = {
  ...codexVersions.updaterFields,
  name: 'Codex',
  autoUpdatesEnv: 'TWEAKABLE_CODEX_UPDATES',
  changedEvent: 'shell:codex-changed',
  fetchChannel: () => fetchCodexChannelVersion(),
  install: (version, onOutput = () => {}) =>
    installCodex({
      paths: codexVersions.dirs(version),
      runtime: resolveNodeRuntime(INSTALL_DIR)!,
      plat: currentCodexPlatform()!,
      version,
      onOutput,
    }),
  test: (installDir, binary) => testCodexVersion(installDir, binary),
};

/**
 * Test an installed Codex version in the cage (codex-check.ts), with a
 * throwaway config + scratch folder (never the user's codex-home: no login, no
 * sessions touched). Where Codex is offered (codex.ts CODEX_PLATFORMS): the
 * same cage as a start (codexCageScope / codexMacCageScope), all TCP denied but
 * the fake API's port (no netns, no proxy: nothing to reach but loopback), the
 * hook socket's folder reachable.
 */
async function testCodexVersion(installDir: string, binary: string): Promise<CheckResult> {
  const hooks = await getAgentHooks();
  if (!hooks?.posixHookCommand) return { ok: false, detail: 'the hook channel is unavailable' };
  const hookCommandLine = hooks.posixHookCommand;
  const scope = session.activeScope;
  if (!scope) return { ok: false, detail: 'the sandbox is not ready yet' };
  if (process.platform !== 'linux' && process.platform !== 'darwin' && !scope.unconfined) {
    return { ok: false, notRun: true, detail: 'Codex is not available on this system yet' };
  }
  const hookDir = hooks.server.dir;
  const checkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-codex-check-'));
  const work = path.join(checkDir, 'work');
  fs.mkdirSync(work);
  const configDir = path.join(checkDir, 'config');
  fs.mkdirSync(configDir);
  const tag = crypto.randomBytes(8).toString('hex');
  const instructionsMarker = `TWEAKABLE-CHECK-INSTRUCTIONS-${tag}`;
  const contextMarker = `TWEAKABLE-CHECK-CONTEXT-${tag}`;
  const events: string[] = [];
  const prompts: string[] = [];
  const reg = hooks.server.register((event, prompt) => {
    events.push(event);
    if (prompt !== undefined) prompts.push(prompt);
    return event === 'UserPromptSubmit' ? contextMarker : undefined;
  });
  try {
    const env = withPathFirst(
      {
        ...codexEnv(terminalEnv(process.env), configDir),
        ...reg.env,
        HOME: checkDir,
        TMPDIR: checkDir,
        npm_config_ignore_scripts: 'true',
      },
      hooks.pathDirs,
    );
    return await checkCodex({
      binary,
      cwd: work,
      hookCommand: hookCommandLine,
      instructions: `${instructionsMarker}\n`,
      instructionsMarker,
      contextMarker,
      env,
      events: () => events,
      prompts: () => prompts,
      launch: (file, args, e, apiPort) => {
        if (scope.unconfined) return { file, args, env: e };
        // The whole check folder is its config folder for the cage (CODEX_HOME,
        // HOME / TMP, the work folder all live in it).
        if (process.platform === 'darwin') {
          const developerDir = macDeveloperDir();
          const macCage = codexMacCageScope(scope, {
            installDir,
            configDir: checkDir,
            extraRead: [hookDir],
            developerDir,
          });
          const confined = macConfinedArgv(
            macCage,
            file,
            args,
            macAgentProfileOpts(apiPort, [hookDir]),
          );
          const developerBin = macAgentDeveloperBin(developerDir);
          return { ...confined, env: developerBin ? withPathFirst(e, [developerBin]) : e };
        }
        const cage = codexCageScope(scope, {
          installDir,
          configDir: checkDir,
          extraRead: [hookDir],
          isRealDir,
        });
        const confined = linuxConfinedArgv(INSTALL_DIR, cage, file, args, {
          denyTcp: true,
          allowTcpPorts: [apiPort],
          allowUnix: [hookDir],
        });
        return { ...confined, env: e };
      },
    });
  } finally {
    reg.unregister();
    fs.rmSync(checkDir, { recursive: true, force: true });
  }
}

// ---- xAI's Grok Build CLI in the terminal (grok.ts) -------------------------
/**
 * Grok Build's private install + config folders (<dataRoot>/tools/grok/
 * <version>, <dataRoot>/grok-home), kept on xAI's `stable` (grokUpdater).
 */
const grokVersions = agentVersions({
  pinned: GROK_VERSION,
  platform: currentGrokPlatform,
  paths: grokPaths,
  find: findGrokBinary,
});

const grokUpdater: AgentUpdater = {
  ...grokVersions.updaterFields,
  name: 'Grok Build',
  autoUpdatesEnv: 'TWEAKABLE_GROK_UPDATES',
  changedEvent: 'shell:grok-build-changed',
  fetchChannel: () => checkGrokChannel(grokVersions.dirs().toolsDir),
  /**
   * A download from xAI, no npm (grok-install.ts): the pinned version is
   * checked against our SHA-256, a channel version first runs in its test.
   */
  install: (version, onOutput = () => {}) =>
    installGrok({
      installDir: grokVersions.dirs(version).installDir,
      plat: currentGrokPlatform()!,
      version,
      onOutput,
    }),
  test: (installDir, binary) => testGrokVersion(installDir, binary),
};

/**
 * Test an installed Grok version in the cage (grok-check.ts) - for a version
 * from the update channel, its FIRST run - with a throwaway GROK_HOME + scratch
 * folder (never the user's grok-home: no login, no sessions touched). The same
 * cage as a start (grokCageScope), all TCP denied but the fake API's port.
 */
async function testGrokVersion(installDir: string, binary: string): Promise<CheckResult> {
  const hooks = await getAgentHooks();
  if (!hooks) return { ok: false, detail: 'the hook channel is unavailable' };
  const scope = session.activeScope;
  if (!scope) return { ok: false, detail: 'the sandbox is not ready yet' };
  if (!['linux', 'darwin', 'win32'].includes(process.platform) && !scope.unconfined) {
    return { ok: false, notRun: true, detail: 'Grok Build is not available on this system' };
  }
  const hookDir = hooks.server.dir;
  const checkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-grok-check-'));
  if (process.platform === 'win32' && !scope.unconfined) {
    // The cage's PowerShell / path lookups see the folders above its work and
    // hook folders (as a terminal start: claudeWinAncestorDirs).
    const g = await winGrantAncestors(INSTALL_DIR, [checkDir, hookDir], CLAUDE_WIN_CAPABILITY);
    if (g.status !== 'ok') {
      fs.rmSync(checkDir, { recursive: true, force: true });
      return g.status === 'needs-admin'
        ? { ok: false, notRun: true, detail: 'the one-time Windows permission is missing' }
        : { ok: false, notRun: true, detail: `could not grant the parent folders: ${g.detail}` };
    }
  }
  const work = path.join(checkDir, 'work');
  fs.mkdirSync(work);
  const configDir = path.join(checkDir, 'grok-home');
  const tag = crypto.randomBytes(8).toString('hex');
  const instructionsMarker = `TWEAKABLE-CHECK-INSTRUCTIONS-${tag}`;
  const contextMarker = `TWEAKABLE-CHECK-CONTEXT-${tag}`;
  const events: string[] = [];
  const prompts: string[] = [];
  const reg = hooks.server.register((event, prompt) => {
    events.push(event);
    if (prompt !== undefined) prompts.push(prompt);
    return event === 'PreToolUse' ? contextMarker : undefined;
  });
  try {
    const env = withPathFirst(
      {
        ...grokEnv(terminalEnv(process.env), configDir),
        ...reg.env,
        HOME: checkDir,
        TMPDIR: checkDir,
        npm_config_ignore_scripts: 'true',
      },
      hooks.pathDirs,
    );
    return await checkGrok({
      binary,
      version: path.basename(installDir),
      cwd: work,
      configDir,
      hookHandler: hooks.grokHookHandler,
      instructions: `${instructionsMarker}\n`,
      instructionsMarker,
      contextMarker,
      env,
      events: () => events,
      prompts: () => prompts,
      launch: async (file, args, e, apiPort) => {
        if (process.platform === 'win32') {
          // Windows: the hook bridge as for a terminal start; in the cage, the
          // fake API (on the host's loopback, out of the cage's reach) through
          // its own pipe bridge + the in-cage forwarder, whose port goes into
          // the check's config.toml (CheckLaunch.apiPort).
          const profile = claudeWinProfile(scope);
          const hookEnv = await claudeWinHookEnv(profile);
          if (scope.unconfined) return { file, args, env: { ...e, ...hookEnv } };
          const cage = grokWinCageScope(scope, {
            installDir,
            configDir: checkDir,
            extraRead: [hookDir],
          });
          fs.mkdirSync(agentWinTempDir(checkDir, winProfileName(cage)), { recursive: true });
          const api = await startPipeBridgeForProfile(INSTALL_DIR, profile, apiPort);
          const inCage = await freeLoopbackPort();
          const confined = winConfinedArgv(INSTALL_DIR, cage, file, args, {
            capName: CLAUDE_WIN_CAPABILITY,
            loopbackProxy: { port: inCage, pipeName: api.pipeName },
          });
          return {
            ...confined,
            env: { ...e, ...hookEnv, ...claudeWinCageEnv(checkDir) },
            apiPort: inCage,
            cleanup: () => api.close(),
          };
        }
        if (scope.unconfined) return { file, args, env: e };
        // The whole check folder is its config folder for the cage
        // (GROK_HOME, HOME / TMP, the work folder all live in it).
        if (process.platform === 'darwin') {
          const developerDir = macDeveloperDir();
          const macCage = grokMacCageScope(scope, {
            installDir,
            configDir: checkDir,
            extraRead: [hookDir],
            developerDir,
          });
          const confined = macConfinedArgv(
            macCage,
            file,
            args,
            macAgentProfileOpts(apiPort, [hookDir]),
          );
          const developerBin = macAgentDeveloperBin(developerDir);
          return { ...confined, env: developerBin ? withPathFirst(e, [developerBin]) : e };
        }
        const cage = grokCageScope(scope, {
          installDir,
          configDir: checkDir,
          extraRead: [hookDir],
          isRealDir,
        });
        const confined = linuxConfinedArgv(INSTALL_DIR, cage, file, args, {
          denyTcp: true,
          allowTcpPorts: [apiPort],
          allowUnix: [hookDir],
        });
        return { ...confined, env: e };
      },
    });
  } finally {
    reg.unregister();
    fs.rmSync(checkDir, { recursive: true, force: true });
  }
}

/**
 * Grok's models for Settings > AI's model dropdown (grok.ts GROK_MODELS_ARGS):
 * the signed-in account's list, so `grok models` runs with the user's
 * grok-home - IN THE CAGE, like a session (the same launch: its broker allows
 * xAI's hosts only). Kept per version once read signed in; a signed-out answer
 * (the built-in list) is read again next time. Null = not installed, no app
 * session yet, or the read failed (the panel keeps the free-text field).
 */
const grokModelsByVersion = new Map<string, GrokModels>();

export async function grokModels(): Promise<GrokModels | null> {
  const plat = currentGrokPlatform();
  if (!plat || !session.activeScope) return null;
  const version = grokVersions.active();
  const cached = grokModelsByVersion.get(version);
  if (cached) return cached;
  const dirs = grokVersions.dirs(version);
  const bin = findGrokBinary(dirs.installDir, plat);
  const hooks = await getAgentHooks();
  if (!bin || !hooks) return null;
  try {
    fs.mkdirSync(grokUserHome(dirs.configDir), { recursive: true });
    const out = await probeAgentOutput(() =>
      grokLaunchCommand(
        bin,
        GROK_MODELS_ARGS,
        grokEnv(terminalEnv(process.env), dirs.configDir),
        dirs.configDir,
        dirs.installDir,
        [],
        [hooks.server.dir],
        path.join(hooks.server.dir, 'grok-models.sock'),
      ),
    );
    const models = out === null ? null : parseGrokModels(out);
    if (!models) logShell('warn', 'terminal', 'could not read the Grok model list');
    else if (models.signedIn) grokModelsByVersion.set(version, models);
    return models;
  } catch (err) {
    logShell('warn', 'terminal', `could not read the Grok model list: ${errorText(err)}`);
    return null;
  }
}

// ---- Google's Antigravity CLI in the terminal (antigravity.ts) --------------
/**
 * Antigravity's private install folder + its home (<dataRoot>/tools/
 * antigravity/<version>, <dataRoot>/antigravity-home - given to it as HOME;
 * `configDir` for the shared start code); the version defaults to the one a
 * start uses (antigravityUpdater).
 */
const antigravityVersions = agentVersions({
  pinned: ANTIGRAVITY_VERSION,
  platform: currentAntigravityPlatform,
  paths: (dataRoot, version) => {
    const p = antigravityPaths(dataRoot, version);
    return { toolsDir: p.toolsDir, installDir: p.installDir, configDir: p.homeDir };
  },
  find: findAntigravityBinary,
});

const antigravityUpdater: AgentUpdater = {
  ...antigravityVersions.updaterFields,
  name: 'Antigravity',
  autoUpdatesEnv: 'TWEAKABLE_ANTIGRAVITY_UPDATES',
  changedEvent: 'shell:antigravity-changed',
  fetchChannel: () =>
    checkAntigravityChannel(antigravityVersions.dirs().toolsDir, currentAntigravityPlatform()!),
  /**
   * A download from Google, no npm (antigravity-install.ts): the pinned
   * version from the core's own pin, a channel version from what the manifest
   * said when the core first saw it (antigravity-updates.ts - the manifest
   * forgets a release once a newer one is out). Checked against its SHA-512
   * and Google's signature (its Developer ID on macOS, its Authenticode
   * signer on Windows); a channel version first runs in its test.
   */
  install: (version, onOutput = () => {}) => {
    const plat = currentAntigravityPlatform()!;
    const dirs = antigravityVersions.dirs(version);
    return installAntigravity({
      installDir: dirs.installDir,
      plat,
      version,
      onOutput,
      download: antigravityChannelDownload(readAntigravityChannel(dirs.toolsDir), version, plat),
    });
  },
  test: (installDir, binary) => testAntigravityVersion(installDir, binary),
};

/**
 * Test an installed Antigravity version in the cage (antigravity-check.ts) -
 * for a version from the update channel, its FIRST run - with a throwaway
 * home, work folder and scratch (never the user's antigravity-home: no login,
 * no conversation touched). The same cage as a start - Linux:
 * antigravityCageScope in its Landlock mode, all TCP denied but the fake API's
 * port (an empty network namespace has no route to it); macOS:
 * antigravityMacCageScope in Seatbelt, with the same two rules a session gets
 * (antigravityLaunchCommand); Windows: antigravityWinCageScope in the
 * AppContainer, the fake API (on the host's loopback, out of the cage's
 * reach) through its own pipe bridge + the in-cage forwarder, as Grok's
 * check. Where the terminal itself is offered.
 */
async function testAntigravityVersion(installDir: string, binary: string): Promise<CheckResult> {
  const hooks = await getAgentHooks();
  if (!hooks) return { ok: false, detail: 'the hook channel is unavailable' };
  const scope = session.activeScope;
  if (!scope) return { ok: false, detail: 'the sandbox is not ready yet' };
  const mac = process.platform === 'darwin';
  const win = process.platform === 'win32';
  if (process.platform !== 'linux' && !mac && !win && !scope.unconfined) {
    return { ok: false, notRun: true, detail: 'Antigravity is not available on this system' };
  }
  const hookDir = hooks.server.dir;
  // Everything of the run lives in this folder: the cage gets it as the
  // agent's home (read + write).
  const checkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-antigravity-check-'));
  if (win && !scope.unconfined) {
    // The cage's path lookups see the folders above its work and hook
    // folders (as a terminal start: claudeWinAncestorDirs).
    const g = await winGrantAncestors(INSTALL_DIR, [checkDir, hookDir], CLAUDE_WIN_CAPABILITY);
    if (g.status !== 'ok') {
      fs.rmSync(checkDir, { recursive: true, force: true });
      return g.status === 'needs-admin'
        ? { ok: false, notRun: true, detail: 'the one-time Windows permission is missing' }
        : { ok: false, notRun: true, detail: `could not grant the parent folders: ${g.detail}` };
    }
  }
  const work = path.join(checkDir, 'work');
  const homeDir = path.join(checkDir, 'home');
  const scratch = path.join(checkDir, 'scratch');
  for (const dir of [work, homeDir, scratch]) fs.mkdirSync(dir);
  const tag = crypto.randomBytes(8).toString('hex');
  const instructionsMarker = `TWEAKABLE-CHECK-INSTRUCTIONS-${tag}`;
  const contextMarker = `TWEAKABLE-CHECK-CONTEXT-${tag}`;
  const events: string[] = [];
  const prompts: string[] = [];
  const reg = hooks.server.register((event, prompt) => {
    events.push(event);
    if (prompt !== undefined) prompts.push(prompt);
    return event === ANTIGRAVITY_CONTEXT_HOOK ? contextMarker : undefined;
  });
  try {
    const env = withPathFirst(
      {
        ...antigravityEnv(terminalEnv(process.env), homeDir),
        ...antigravityCageEnv({}, scratch, homeDir),
        ...reg.env,
        npm_config_ignore_scripts: 'true',
      },
      hooks.pathDirs,
    );
    return await checkAntigravity({
      binary,
      version: path.basename(installDir),
      cwd: work,
      homeDir,
      hookCommand: hooks.antigravityHookCommand,
      mcpEntry: hooks.antigravityMcpEntry({ appDir: work, commandHome: scratch }),
      instructions: `${instructionsMarker}\n`,
      instructionsMarker,
      contextMarker,
      env,
      events: () => events,
      prompts: () => prompts,
      launch: async (file, args, e, apiPort) => {
        if (win) {
          // The hook bridge as for a terminal start; its home stays the
          // check's own (USERPROFILE + APPDATA, after the cage's profile
          // folders - as a start: agentWinLaunchCommand).
          const profile = claudeWinProfile(scope);
          const hookEnv = await claudeWinHookEnv(profile);
          if (scope.unconfined) return { file, args, env: { ...e, ...hookEnv } };
          const cage = antigravityWinCageScope(scope, {
            installDir,
            homeDir: checkDir,
            extraRead: [hookDir],
          });
          fs.mkdirSync(agentWinTempDir(scratch, winProfileName(cage)), { recursive: true });
          const api = await startPipeBridgeForProfile(INSTALL_DIR, profile, apiPort);
          const inCage = await freeLoopbackPort();
          const confined = winConfinedArgv(INSTALL_DIR, cage, file, args, {
            capName: CLAUDE_WIN_CAPABILITY,
            loopbackProxy: { port: inCage, pipeName: api.pipeName },
          });
          return {
            ...confined,
            env: {
              ...e,
              ...hookEnv,
              ...claudeWinCageEnv(scratch),
              ...antigravityCageEnv({}, scratch, homeDir),
            },
            apiPort: inCage,
            cleanup: () => api.close(),
          };
        }
        if (scope.unconfined) return { file, args, env: e };
        if (mac) {
          const developerDir = macDeveloperDir();
          const cage = antigravityMacCageScope(scope, {
            installDir,
            homeDir: checkDir,
            extraRead: [hookDir],
            developerDir,
          });
          const confined = macConfinedArgv(
            cage,
            file,
            args,
            macAgentProfileOpts(apiPort, [hookDir], true),
          );
          const developerBin = macAgentDeveloperBin(developerDir);
          const openDir = writeAntigravityMacOpen(scratch);
          return {
            ...confined,
            env: withPathFirst(e, developerBin ? [openDir, developerBin] : [openDir]),
          };
        }
        const cage = antigravityCageScope(scope, {
          installDir,
          homeDir: checkDir,
          extraRead: [hookDir],
          isRealDir,
        });
        const confined = linuxConfinedArgv(INSTALL_DIR, cage, file, args, {
          denyTcp: true,
          allowTcpPorts: [apiPort],
          allowTcpBindPorts: [...ANTIGRAVITY_BIND_PORTS],
          allowUnix: [hookDir],
        });
        return { ...confined, env: e };
      },
    });
  } finally {
    reg.unregister();
    fs.rmSync(checkDir, { recursive: true, force: true });
  }
}

/**
 * Antigravity's models for Settings > AI's model dropdown (antigravity.ts
 * ANTIGRAVITY_MODELS_ARGS): the signed-in account's list, so `agy models` runs
 * with the user's antigravity-home - IN THE CAGE, like a session (the same
 * launch: its broker allows Google's hosts only). Kept per version once read;
 * signed out there is no list (asked again next time). Null = not installed,
 * signed out, no app session yet, or the read failed (the panel keeps the
 * free-text field).
 */
const antigravityModelsByVersion = new Map<string, AntigravityModel[]>();

export async function antigravityModels(): Promise<AntigravityModel[] | null> {
  const plat = currentAntigravityPlatform();
  if (!plat || !session.activeScope) return null;
  const version = antigravityVersions.active();
  const cached = antigravityModelsByVersion.get(version);
  if (cached) return cached;
  const dirs = antigravityVersions.dirs(version);
  const bin = findAntigravityBinary(dirs.installDir, plat);
  const hooks = await getAgentHooks();
  if (!bin || !hooks) return null;
  try {
    fs.mkdirSync(dirs.configDir, { recursive: true });
    const out = await probeAgentOutput(() =>
      antigravityLaunchCommand(
        bin,
        ANTIGRAVITY_MODELS_ARGS,
        antigravityEnv(terminalEnv(process.env), dirs.configDir),
        dirs.configDir,
        dirs.installDir,
        [],
        [hooks.server.dir],
        path.join(hooks.server.dir, 'antigravity-models.sock'),
      ),
    );
    const models = out === null ? null : parseAntigravityModels(out);
    if (models) antigravityModelsByVersion.set(version, models);
    return models;
  } catch (err) {
    logShell('warn', 'terminal', `could not read the Antigravity model list: ${errorText(err)}`);
    return null;
  }
}

/**
 * Mark folders trusted in Claude Code's own config file (claude-code.ts
 * claudeConfigWithTrust), only when one is not yet; best-effort - the worst
 * case is its "Trust this folder?" screen.
 */
export function writeClaudeTrust(configDir: string, dirs: string[]): void {
  const file = path.join(configDir, '.claude.json');
  try {
    // (None yet: its first start. The agent can write this folder: a link
    // there is refused, never read through - atomic-file.ts readFileBelow.)
    const text = readFileBelow(configDir, file) ?? '';
    const next = claudeConfigWithTrust(text, [...new Set(dirs.map((d) => claudeTrustKey(d)))]);
    if (next === null) return;
    writeFileBelow(configDir, file, next, 0o600);
  } catch (err) {
    logShell(
      'warn',
      'terminal',
      `cannot pre-trust the app's folders for Claude Code: ${String(err)}`,
    );
  }
}

/**
 * Mark a folder (its real path) trusted in Grok's folder-trust store (grok.ts
 * grokTrustedFoldersWithTrust), only when it is not yet; written atomically
 * (Grok in another app's session may read the same file). Best-effort - the
 * worst case is its "Do you trust the contents of this directory?" screen.
 */
export function writeGrokTrust(configDir: string, dir: string): void {
  const file = grokTrustFilePath(configDir);
  try {
    // (None yet: its first start. The agent can write this folder: a link
    // there is refused, never read through - atomic-file.ts readFileBelow.)
    const text = readFileBelow(configDir, file) ?? '';
    const next = grokTrustedFoldersWithTrust(text, dir, Date.now() / 1000);
    if (next === null) return;
    writeFileBelow(configDir, file, next, 0o600);
  } catch (err) {
    logShell(
      'warn',
      'terminal',
      `cannot pre-trust the app's folder for Grok Build: ${String(err)}`,
    );
  }
}

/**
 * The OS clipboard (Electron's W3C-shaped async API). One read() lists its
 * entries; each standard type ('text/plain', 'image/png', 'text/uri-list' ...)
 * comes back as a Blob, and an OS format with no MIME mapping as `electron
 * application/osclipboard;format="<name>"`. '' / null when absent or
 * unreadable - never throws.
 */
const osClipboardType = (format: string): string =>
  `electron application/osclipboard;format="${format}"`;

export async function clipboardEntries(): Promise<Electron.ClipboardItem[]> {
  try {
    return await clipboard.read();
  } catch {
    return [];
  }
}

async function clipboardBytes(
  entries: Electron.ClipboardItem[],
  type: string,
): Promise<Buffer | null> {
  for (const entry of entries) {
    if (!entry.types.includes(type)) continue;
    try {
      const blob = await entry.getType(type);
      if (blob && typeof (blob as Blob).arrayBuffer === 'function')
        return Buffer.from(await (blob as Blob).arrayBuffer());
    } catch {
      /* gone meanwhile, or not readable here */
    }
  }
  return null;
}

async function clipboardText(entries: Electron.ClipboardItem[], type: string): Promise<string> {
  return (await clipboardBytes(entries, type))?.toString('utf8') ?? '';
}

/**
 * The files a file manager put on the clipboard (copy in Dolphin / Nautilus /
 * Finder / Explorer). Electron maps each OS's "copied files" format (CF_HDROP /
 * NSFilenamesPboardType / text/uri-list) to 'text/uri-list' (file:// URIs, real
 * paths - terminal-attach.ts parseClipboardFiles). The OS formats it does not
 * map stay as fallbacks; Windows keeps PowerShell's reading of the list when
 * Electron's comes back empty (terminal-attach.ts WIN_FILE_DROP_SCRIPT).
 */
export async function clipboardFilePaths(): Promise<string[]> {
  const entries = await clipboardEntries();
  const types = new Set(entries.flatMap((e) => e.types));
  const files = parseClipboardFiles('text/uri-list', await clipboardText(entries, 'text/uri-list'));
  if (files.length) return files;
  if (process.platform === 'win32') {
    return types.has('text/uri-list') ? parseFileDropList(await readWinFileDropList()) : [];
  }
  const formats =
    process.platform === 'darwin'
      ? ['NSFilenamesPboardType', 'public.file-url']
      : ['x-special/gnome-copied-files'];
  for (const format of formats) {
    const type = osClipboardType(format);
    if (!types.has(type)) continue;
    const found = parseClipboardFiles(format, await clipboardText(entries, type));
    if (found.length) return found;
  }
  return [];
}

/**
 * An image on the clipboard, as PNG bytes (a screenshot, an image copied in a
 * browser); null when none.
 */
export async function clipboardImagePng(entries: Electron.ClipboardItem[]): Promise<Buffer | null> {
  const types = entries.flatMap((e) => e.types).filter((t) => t.startsWith('image/'));
  for (const type of types.includes('image/png') ? ['image/png'] : types) {
    const bytes = await clipboardBytes(entries, type);
    if (!bytes?.length) continue;
    const image = nativeImage.createFromBuffer(bytes);
    if (!image.isEmpty()) return type === 'image/png' ? bytes : image.toPNG();
  }
  return null;
}

/**
 * Windows PowerShell's view of the copied files (terminal-attach.ts
 * WIN_FILE_DROP_SCRIPT); '' on any failure or after 5 s.
 */
function readWinFileDropList(): Promise<string> {
  return new Promise((resolve) => {
    const cp = spawn(
      windowsPowerShellPath(),
      ['-NoProfile', '-NonInteractive', '-Command', WIN_FILE_DROP_SCRIPT],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000 },
    );
    let out = '';
    cp.stdout?.setEncoding('utf8');
    cp.stdout?.on('data', (d: string) => (out += d));
    cp.on('error', () => resolve(''));
    cp.on('close', (code) => resolve(code === 0 ? out : ''));
  });
}

export function terminalAttachResult(staged: StageResult) {
  if (staged.paths.length) {
    logShell('info', 'terminal', `attached ${staged.paths.length} file(s) for Claude Code`);
  }
  return {
    kind: 'files' as const,
    text: pasteTextForPaths(staged.paths),
    skipped: staged.skipped,
    maxMB: uploadMaxMB(),
  };
}
/**
 * The terminal agent's prompts since the last Apply, which title its milestone
 * (agent-prompts.ts: the core makes no model call in this mode). Fed on the
 * snapshot chain, so a prompt, the end of its turn and an Apply's HEAD read are
 * seen in order. Survives a New chat (pending changes do), not a core restart.
 */
export const terminalPrompts = createPromptLog();
/**
 * The hook channel (agent-hooks.ts): one socket server per core, created on the
 * first terminal start, plus the Claude Code --settings file that installs our
 * hook command (dist/claude-hook.js on the bundled node). Null when it cannot
 * be set up (no bundled node): the agent then runs without turn hooks - nothing
 * pending until the next src/ edit or Apply. On Windows the server listens on
 * loopback TCP and each caged start fronts it with a pipe bridge for the app's
 * container (the launch sets TWEAKABLE_HOOK_SOCKET to that pipe); the hook is
 * the exec form, $BROWSER the helper copied as open-url.exe, and npm / npx are
 * .cmd launchers beside the bundled node.exe's folder.
 */
interface AgentHookSetup {
  server: HookServer;
  claudeSettingsFile: string;
  /**
   * The hook command as one POSIX command line (Codex's hooks run it through a
   * shell - codex.ts codexHookArgs); null on Windows, where only Claude Code's
   * exec form exists.
   */
  posixHookCommand: string | null;
  /**
   * Put first on the agent's PATH: our node / npm / npx launchers (Windows:
   * npm.cmd / npx.cmd, then the bundled node.exe's own folder).
   */
  pathDirs: string[];
  /**
   * The agent's $BROWSER: asks the core to open a URL (openSignInUrl decides).
   */
  browserLauncher: string;
  /**
   * Windows: BUN_OPTIONS for the realpath fallback preload (claude-code.ts
   * bunPreloadOption), null elsewhere or when its path cannot be given to Bun.
   */
  bunPreload: string | null;
  /**
   * Grok Build's hook (grok.ts grokHookHandler: exec form, `--grok`), written
   * into its hook file at each start.
   */
  grokHookHandler: { command: string; args: string[]; env: Record<string, string> };
  /**
   * Antigravity's hook (antigravity.ts antigravityHookCommand: one shell
   * string, `--antigravity`), written into its hooks.json at each start.
   */
  antigravityHookCommand: string;
  /**
   * Our command tool's server for Antigravity (antigravity.ts
   * antigravityMcpServerEntry: the bundled node on antigravity-mcp.js), written
   * into its mcp_config.json at each start: commands run in `appDir`, with
   * `commandHome` as their HOME.
   */
  antigravityMcpEntry: (opts: {
    appDir: string;
    commandHome: string | null;
  }) => Record<string, unknown>;
}

/**
 * The 8.3 short form of a Windows path (no spaces), or null when the volume has
 * no 8.3 names.
 */
function winShortPath(p: string): string | null {
  const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${p}") do @echo %~sI"`], {
    encoding: 'utf8',
    windowsVerbatimArguments: true,
    windowsHide: true,
  });
  const out = r.status === 0 ? r.stdout.trim() : '';
  return out && !/\s/.test(out) && fs.existsSync(out) ? out : null;
}
let agentHookSetup: Promise<AgentHookSetup | null> | null = null;

export function getAgentHooks(): Promise<AgentHookSetup | null> {
  if (!agentHookSetup) {
    agentHookSetup = (async () => {
      const win = process.platform === 'win32';
      const rt = resolveNodeRuntime(INSTALL_DIR);
      const node = rt ? nodeInvocation(rt, 'node') : null;
      if (!rt || !node) throw new Error('the bundled node is unavailable');
      // Private (0700) and short: a unix socket path is limited to ~104 bytes
      // on macOS.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-hooks-'));
      const server = await startHookServer(dir, { tcp: win });
      session.agentHookServer = server;
      const claudeSettingsFile = path.join(dir, 'claude-settings.json');
      // Run by the plain bundled node, so never from inside a packaged core's
      // app.asar.
      const hookScript = asarUnpackedPath(path.join(__dirname, 'claude-hook.js'));
      const posixHookCommand = win ? null : hookCommand(node, hookScript);
      const command = posixHookCommand ?? hookExecCommand(node, hookScript);
      fs.writeFileSync(claudeSettingsFile, JSON.stringify(claudeHookSettings(command), null, 2));
      // The agent's shell gets OUR node / npm / npx (no system Node needed, and
      // they run in the cage).
      const binDir = path.join(dir, 'bin');
      fs.mkdirSync(binDir);
      // Linux: the bin/node launcher doubles as the execPath of the node it
      // starts, so that node's own children (vitest's worker forks, ...) start
      // the bundled node, not the bare musl loader
      // (native/node-execpath-preload.cjs). The launchers run in the cage, as
      // Claude Code does.
      const childEnv = execPathEnv(rt, INSTALL_DIR, path.join(binDir, 'node'));
      for (const program of win ? ['npm', 'npx'] : ['node', 'npm', 'npx']) {
        const base = nodeInvocation(rt, program);
        if (!base) continue;
        const inv = { ...base, env: { ...base.env, ...childEnv } };
        if (win) fs.writeFileSync(path.join(binDir, `${program}.cmd`), cmdLauncherScript(inv));
        else fs.writeFileSync(path.join(binDir, program), launcherScript(inv), { mode: 0o755 });
      }
      // `tweakable-repro`: the throwaway app copy's command (repro-cli.ts over
      // this hook channel).
      // Only where the copy can run (Linux, macOS, Windows - a .cmd there,
      // found through PATHEXT); the agents' prompt names it only then too
      // (reproAvailable), so an agent is never told about a command that is not
      // on its PATH.
      if (process.platform === 'linux' || process.platform === 'darwin' || win) {
        const reproScript = asarUnpackedPath(path.join(__dirname, 'repro-cli.js'));
        const inv = { ...node, prefixArgs: [...node.prefixArgs, reproScript] };
        if (win)
          fs.writeFileSync(path.join(binDir, `${REPRO_CLI_NAME}.cmd`), cmdLauncherScript(inv));
        else
          fs.writeFileSync(path.join(binDir, REPRO_CLI_NAME), launcherScript(inv), { mode: 0o755 });
      }
      // Its $BROWSER (the cage cannot start the user's browser): asks the core
      // over the hook channel.
      // Windows: an .exe (Claude Code cannot start a batch file from the
      // cage) - the helper's own open-url mode, selected by that file name.
      let browserLauncher: string;
      if (win) {
        const helper = winHelperPath(INSTALL_DIR);
        if (!helper || !fs.existsSync(helper))
          throw new Error('the AppContainer helper is missing');
        browserLauncher = path.join(dir, 'open-url.exe');
        fs.copyFileSync(helper, browserLauncher);
      } else {
        browserLauncher = path.join(dir, 'open-url');
        fs.writeFileSync(browserLauncher, openUrlLauncherScript(node, hookScript), { mode: 0o755 });
      }
      // Windows: the realpath fallback Claude Code preloads
      // (assets/claude-code-win-realpath.js - a stop-gap, claude-code.ts
      // claudeCodeEnv). The hook folder is readable in the cage.
      let bunPreload: string | null = null;
      if (win) {
        const preload = path.join(dir, 'realpath-fallback.js');
        fs.writeFileSync(
          preload,
          fs.readFileSync(path.join(__dirname, '..', 'assets', 'claude-code-win-realpath.js')),
        );
        bunPreload = bunPreloadOption(preload) ?? bunPreloadOption(winShortPath(preload) ?? '');
        if (!bunPreload)
          logShell(
            'warn',
            'terminal',
            `no space-free path for Claude Code's realpath fallback (${preload}): it may use a lot of CPU`,
          );
      }
      const pathDirs = win ? [binDir, rt.binDir] : [binDir];
      return {
        server,
        claudeSettingsFile,
        posixHookCommand,
        pathDirs,
        browserLauncher,
        bunPreload,
        grokHookHandler: grokHookHandler(node, hookScript),
        antigravityHookCommand: antigravityHookCommand(node, hookScript),
        // Like the hook program: run by the plain bundled node, never from
        // inside a packaged core's app.asar.
        antigravityMcpEntry: (opts: { appDir: string; commandHome: string | null }) =>
          antigravityMcpServerEntry(
            node,
            asarUnpackedPath(path.join(__dirname, 'antigravity-mcp.js')),
            opts,
          ),
      };
    })().catch((err: unknown) => {
      logShell('warn', 'terminal', `the agent's turn hooks are unavailable: ${String(err)}`);
      return null;
    });
  }
  return agentHookSetup;
}
/**
 * The terminal agent asked (through its $BROWSER) to open a URL in the user's
 * browser. Only its vendor's sign-in page is opened (`signIn`: claude-code.ts
 * isClaudeSignInUrl, codex.ts isCodexSignInUrl - the OAuth redirect then comes
 * back to the agent's callback port, so sign-in is one click), at most once
 * every 3 s; anything else is refused and the agent shows the URL for the user
 * to open themselves. In the empty-netns cage (`inboundSocket` set) that
 * callback port only exists inside the namespace, so the core first listens on
 * the same port on the host and relays it in (callback-relay.ts) - one relay at
 * a time, closed when the session ends; if the port is taken here the browser
 * still opens (the paste-the- code fallback stays). Windows: `inboundSocket` is
 * the cage's inbound pipe, the relay on [::1] only (Claude Code holds
 * 127.0.0.1:<port> in the shared port space).
 */
let lastSignInOpen = 0;
let terminalCallbackRelay: CallbackRelay | null = null;

export function closeTerminalCallbackRelay(): void {
  terminalCallbackRelay?.close();
  terminalCallbackRelay = null;
}
interface SignInPages {
  /**
   * for the log: "Claude", "OpenAI"
   */
  vendor: string;
  isSignInUrl: (url: string) => boolean;
  callbackPort: (url: string) => number | null;
}
const CLAUDE_SIGN_IN: SignInPages = {
  vendor: 'Claude',
  isSignInUrl: isClaudeSignInUrl,
  callbackPort: claudeCallbackPort,
};
const CODEX_SIGN_IN: SignInPages = {
  vendor: 'OpenAI',
  isSignInUrl: isCodexSignInUrl,
  callbackPort: codexCallbackPort,
};
const GROK_SIGN_IN: SignInPages = {
  vendor: 'xAI',
  isSignInUrl: isGrokSignInUrl,
  callbackPort: grokCallbackPort,
};

/**
 * Google's sign-in hands a CODE to paste into the terminal (no loopback
 * callback to relay).
 */
const ANTIGRAVITY_SIGN_IN: SignInPages = {
  vendor: 'Google',
  isSignInUrl: isAntigravitySignInUrl,
  callbackPort: () => null,
};

export function openSignInUrl(
  url: string,
  inboundSocket: string | null,
  signIn: SignInPages,
): boolean {
  if (!signIn.isSignInUrl(url)) {
    logShell(
      'warn',
      'terminal',
      `refused to open a URL for the terminal agent: ${url.slice(0, 200)}`,
    );
    return false;
  }
  const now = Date.now();
  if (now - lastSignInOpen < SIGN_IN_OPEN_INTERVAL_MS) return false;
  lastSignInOpen = now;
  const open = () => {
    logShell('info', 'terminal', `opening the ${signIn.vendor} sign-in page in the browser`);
    void shell.openExternal(url).catch((err: unknown) => {
      logShell('warn', 'terminal', `could not open the browser: ${String(err)}`);
    });
  };
  const port = inboundSocket ? signIn.callbackPort(url) : null;
  if (!inboundSocket || port === null) {
    open();
    return true;
  }
  closeTerminalCallbackRelay();
  void startCallbackRelay(port, inboundSocket, undefined, {
    ipv6Only: process.platform === 'win32',
  })
    .then((relay) => {
      terminalCallbackRelay = relay;
    })
    .catch((err: unknown) => {
      logShell('warn', 'terminal', `sign-in callback relay unavailable: ${String(err)}`);
    })
    .finally(open);
  return true;
}

/**
 * How to launch Claude Code: INSIDE the cage. Linux: agentLinuxLaunchCommand
 * (file scope = claudeCageScope, all TCP denied but the one hole to its broker,
 * which HTTPS_PROXY points at); Windows: claudeWinLaunchCommand (the
 * AppContainer helper); macOS: claudeMacLaunchCommand (Seatbelt).
 * FAIL-CLOSED: a cage that cannot be applied is an error, never an uncaged
 * run - except at the Unconfined containment level, which the user chose with
 * an acknowledgement (like the `run` tool).
 */
async function claudeLaunchCommand(
  bin: string,
  args: string[],
  env: Record<string, string>,
  configDir: string,
  installDir: string,
  // Core-owned folders it must read (the hook folder with our --settings file).
  extraRead: string[],
  // Core-owned unix sockets' folders it may connect to (the hook socket); every
  // other socket the user owns stays out of reach (Landlock ABI >= 9).
  allowUnix: string[],
  // Where the helper creates its inbound socket in the empty-netns mode (the
  // browser's way to the OAuth callback inside the namespace -
  // callback-relay.ts); a short path in a core-owned folder.
  inboundSocket: string | null,
  // macOS: Claude Code is signed out (it cannot reach any model), so its own
  // sign-in may listen on loopback for the OAuth callback - never a signed-in
  // session (sandbox.ts allowLoopbackListen).
  signInCage = false,
): Promise<{
  file: string;
  args: string[];
  env: Record<string, string>;
  caged: boolean;
  /**
   * Set in the empty-netns mode: the inbound socket the helper listens on.
   */
  inboundSocket: string | null;
  /**
   * Windows: the helper's in-cage forwarder may fail to start (exit 8) - the
   * caller retries.
   */
  forwarderRetry?: boolean;
}> {
  const scope = session.activeScope;
  // Its broker (whichever platform) allows Anthropic's hosts on top of the
  // app's.
  session.agentEgressHosts = claudeEgressHosts;
  if (process.platform === 'win32' && !scope?.unconfined) {
    if (!scope) throw new Error('the containment scope is not ready yet');
    return claudeWinLaunchCommand(scope, bin, args, env, configDir, installDir, extraRead);
  }
  if (process.platform === 'win32') {
    // Unconfined (the user's acknowledged choice): uncaged, but its hooks still
    // reach the core.
    const hookEnv = await claudeWinHookEnv(claudeWinProfile(scope));
    return { file: bin, args, env: { ...env, ...hookEnv }, caged: false, inboundSocket: null };
  }
  if (process.platform === 'darwin' && !scope?.unconfined) {
    if (!scope) throw new Error('the containment scope is not ready yet');
    return claudeMacLaunchCommand(
      scope,
      bin,
      args,
      env,
      configDir,
      installDir,
      extraRead,
      allowUnix,
      signInCage,
    );
  }
  if (process.platform !== 'linux' || scope?.unconfined) {
    return { file: bin, args, env, caged: false, inboundSocket: null };
  }
  if (!scope) throw new Error('the containment scope is not ready yet');
  if (!session.runScratchDir) throw new Error('the agent scratch folder is not ready yet');
  const scratch = session.runScratchDir;
  return agentLinuxLaunchCommand({
    name: 'Claude Code',
    bin,
    args,
    env,
    cageScope: claudeCageScope(scope, { installDir, configDir, extraRead, isRealDir }),
    cageEnv: (proxyEnv) => claudeCageEnv(proxyEnv, scratch),
    allowUnix,
    inboundSocket,
    // Ephemeral ports only: Claude Code's sign-in listens for the browser's
    // OAuth callback.
    bindPorts: [0],
  });
}

/**
 * A real folder (not a symlink): the merged-/usr check of the Linux cage scope.
 */
export function isRealDir(p: string): boolean {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Linux: run an agent CLI INSIDE the cage - the Landlock helper execs it with
 * `cageScope` (claude-code.ts claudeCageScope / codex.ts codexCageScope), all
 * TCP denied but the one hole to the agent's broker, which HTTPS_PROXY (in
 * `cageEnv`) points at. `bindPorts` = the ports its own sign-in may listen on.
 */
async function agentLinuxLaunchCommand(o: {
  /**
   * for the log
   */
  name: string;
  bin: string;
  args: string[];
  env: Record<string, string>;
  cageScope: ContainmentScope;
  cageEnv: (proxyEnv: Record<string, string>) => Record<string, string>;
  allowUnix: string[];
  inboundSocket: string | null;
  bindPorts: number[];
}): Promise<{
  file: string;
  args: string[];
  env: Record<string, string>;
  caged: boolean;
  inboundSocket: string | null;
}> {
  if (!session.runScratchDir) throw new Error('the agent scratch folder is not ready yet');
  if (!session.agentBroker) {
    // Also on a unix socket: in the empty-netns mode that is the cage's only
    // way out (the helper's in-namespace forwarder relays 127.0.0.1:<broker
    // port> to it).
    session.agentBroker = await startEgress({
      scope: { hosts: o.cageScope.hosts, unconfined: false },
      unixSocketPath: linuxEgressSocketPath('claude-egress.sock'),
    });
    console.log(
      `[egress] terminal agent broker ready on port ${session.agentBroker.address.port} ` +
        `(allow-list: ${o.cageScope.hosts.join(', ')})`,
    );
  } else {
    session.agentBroker.setHosts(o.cageScope.hosts);
  }
  fs.mkdirSync(session.runScratchDir, { recursive: true });
  // The strong network mode: its OWN empty network namespace - no route to any
  // host, no UDP - where 127.0.0.1:<broker port> (HTTPS_PROXY, unchanged) is
  // the helper's forwarder to the broker's unix socket. Without unprivileged
  // user namespaces (or the broker's socket), the Landlock-only fallback: deny
  // TCP but one connect hole to the broker port (UDP stays open, the hole is
  // address-agnostic). The Landlock TCP rules stay on in both (defense in
  // depth).
  const netns =
    !!session.agentBroker.unixPath && !!o.inboundSocket && helperNetnsUsable(INSTALL_DIR)
      ? {
          proxyPort: session.agentBroker.address.port,
          proxySocket: session.agentBroker.unixPath,
          inboundSocket: o.inboundSocket,
        }
      : undefined;
  if (!netns) {
    logShell(
      'warn',
      'terminal',
      `no empty network namespace here: ${o.name} runs with the TCP-only cage (UDP not blocked)`,
    );
  }
  session.lastAgentNetns = !!netns;
  const confined = linuxConfinedArgv(INSTALL_DIR, o.cageScope, o.bin, o.args, {
    denyTcp: true,
    allowTcpPorts: [session.agentBroker.address.port],
    allowTcpBindPorts: o.bindPorts,
    allowUnix: o.allowUnix,
    netns,
  });
  return {
    file: confined.file,
    args: confined.args,
    env: { ...o.env, ...o.cageEnv({ ...session.agentBroker.proxyEnv() }) },
    caged: true,
    inboundSocket: netns ? o.inboundSocket : null,
  };
}

/**
 * How to launch Codex: like Claude Code - Linux: agentLinuxLaunchCommand (scope
 * = codex.ts codexCageScope, its sign-in callback on its FIXED port); macOS:
 * agentMacLaunchCommand (scope = codexMacCageScope, never listening: it signs
 * in OUTSIDE the cage - codex.ts CODEX_LOGIN_ARGS); uncaged only at the
 * Unconfined level (the user's acknowledged choice). Not offered on Windows yet
 * (codex.ts CODEX_PLATFORMS), so a start there is refused rather than run
 * uncaged.
 */
async function codexLaunchCommand(
  bin: string,
  args: string[],
  env: Record<string, string>,
  configDir: string,
  installDir: string,
  extraRead: string[],
  allowUnix: string[],
  inboundSocket: string | null,
): Promise<{
  file: string;
  args: string[];
  env: Record<string, string>;
  caged: boolean;
  inboundSocket: string | null;
  forwarderRetry?: boolean;
}> {
  const scope = session.activeScope;
  if (!scope) throw new Error('the containment scope is not ready yet');
  if (scope.unconfined) return { file: bin, args, env, caged: false, inboundSocket: null };
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    throw new Error('Codex is not available on this system yet');
  }
  if (!session.runScratchDir) throw new Error('the agent scratch folder is not ready yet');
  const scratch = session.runScratchDir;
  session.agentEgressHosts = codexEgressHosts;
  if (process.platform === 'darwin') {
    const developerDir = macDeveloperDir();
    return agentMacLaunchCommand({
      bin,
      args,
      env,
      cageScope: codexMacCageScope(scope, { installDir, configDir, extraRead, developerDir }),
      cageEnv: (proxyEnv) => codexCageEnv(proxyEnv, scratch),
      developerDir,
      allowUnix,
      allowLoopbackListen: false,
    });
  }
  return agentLinuxLaunchCommand({
    name: 'Codex',
    bin,
    args,
    env,
    cageScope: codexCageScope(scope, { installDir, configDir, extraRead, isRealDir }),
    cageEnv: (proxyEnv) => codexCageEnv(proxyEnv, scratch),
    allowUnix,
    inboundSocket,
    bindPorts: [CODEX_SIGN_IN_PORT],
  });
}

/**
 * How to launch Grok Build - Linux: agentLinuxLaunchCommand (scope = grok.ts
 * grokCageScope, its sign-in callback on a RANDOM loopback port like Claude
 * Code's, relayed into the empty netns); macOS: agentMacLaunchCommand (scope =
 * grokMacCageScope, never listening: it signs in OUTSIDE the cage - grok.ts
 * GROK_LOGIN_ARGS; its shell tool's zsh gets the developer tools first through
 * the run scratch's .zshrc - grok.ts GROK_MAC_ZSHRC); Windows:
 * agentWinLaunchCommand (scope = grok.ts grokWinCageScope, the AppContainer
 * temp folder created first - grok.ts grokWinTempDir; it signs in INSIDE the
 * cage there, through its $BROWSER and the forwarder's inbound pipe); uncaged
 * only at the Unconfined level (its env still redirects HOME: grok.ts
 * grokEnv). Elsewhere a start is refused rather than run uncaged.
 */
async function grokLaunchCommand(
  bin: string,
  args: string[],
  env: Record<string, string>,
  configDir: string,
  installDir: string,
  extraRead: string[],
  allowUnix: string[],
  inboundSocket: string | null,
): Promise<{
  file: string;
  args: string[];
  env: Record<string, string>;
  caged: boolean;
  inboundSocket: string | null;
  forwarderRetry?: boolean;
}> {
  const scope = session.activeScope;
  if (!scope) throw new Error('the containment scope is not ready yet');
  if (scope.unconfined) {
    // Windows: its hooks still reach the core (the hook server's pipe bridge).
    const hookEnv =
      process.platform === 'win32' ? await claudeWinHookEnv(claudeWinProfile(scope)) : {};
    return { file: bin, args, env: { ...env, ...hookEnv }, caged: false, inboundSocket: null };
  }
  if (!['linux', 'darwin', 'win32'].includes(process.platform)) {
    throw new Error('Grok Build is not available on this system');
  }
  if (!session.runScratchDir) throw new Error('the agent scratch folder is not ready yet');
  const scratch = session.runScratchDir;
  session.agentEgressHosts = grokEgressHosts;
  if (process.platform === 'win32') {
    const cageScope = grokWinCageScope(scope, { installDir, configDir, extraRead });
    fs.mkdirSync(agentWinTempDir(scratch, winProfileName(cageScope)), { recursive: true });
    return agentWinLaunchCommand({
      name: 'Grok Build',
      bin,
      args,
      env,
      configDir,
      cageScope,
      cageEnv: (proxyEnv, scratchDir) => grokCageEnv(proxyEnv, scratchDir),
    });
  }
  if (process.platform === 'darwin') {
    const developerDir = macDeveloperDir();
    const developerBin = macAgentDeveloperBin(developerDir);
    if (developerBin) writeGrokMacZshrc(scratch, developerBin);
    return agentMacLaunchCommand({
      bin,
      args,
      env,
      cageScope: grokMacCageScope(scope, { installDir, configDir, extraRead, developerDir }),
      cageEnv: (proxyEnv) => grokCageEnv(proxyEnv, scratch),
      developerDir,
      allowUnix,
      allowLoopbackListen: false,
    });
  }
  return agentLinuxLaunchCommand({
    name: 'Grok Build',
    bin,
    args,
    env,
    cageScope: grokCageScope(scope, { installDir, configDir, extraRead, isRealDir }),
    cageEnv: (proxyEnv) => grokCageEnv(proxyEnv, scratch),
    allowUnix,
    inboundSocket,
    // Ephemeral ports only: its browser sign-in listens for the OAuth callback.
    bindPorts: [0],
  });
}

/**
 * How to launch Antigravity. It signs in INSIDE the cage on every OS.
 * - Linux: agentLinuxLaunchCommand (scope = antigravity.ts
 *   antigravityCageScope: its home is the cage's config folder). It listens on
 *   ephemeral loopback ports only, for its own two halves - its sign-in hands
 *   back a code to paste, nothing calls back; it needs no pseudo-terminal of
 *   its own: commands go through our command tool.
 * - macOS: agentMacLaunchCommand (scope = antigravityMacCageScope) with the one
 *   rule no other signed-in agent session gets there: it may LISTEN on
 *   loopback - it exits at once otherwise, and Seatbelt cannot keep that
 *   listener on loopback, which is why the user is warned (antigravity.ts
 *   ANTIGRAVITY_PLATFORMS). Its own `open` comes first on the PATH
 *   (antigravity.ts writeAntigravityMacOpen).
 * - Windows: agentWinLaunchCommand (scope = antigravity.ts
 *   antigravityWinCageScope), USERPROFILE + APPDATA = its home (it has no home
 *   variable of its own: those two move it - measured), the AppContainer's
 *   temp folder created first (as Grok's). Its token goes to a file in its
 *   home (the Credential Manager is out of the cage's reach), and it cannot
 *   open the browser itself: the core opens the link it prints.
 * Uncaged only at the Unconfined level (its env still redirects its home:
 * antigravity.ts antigravityEnv). Elsewhere a start is refused rather than run
 * uncaged.
 */
async function antigravityLaunchCommand(
  bin: string,
  args: string[],
  env: Record<string, string>,
  configDir: string,
  installDir: string,
  extraRead: string[],
  allowUnix: string[],
  inboundSocket: string | null,
): Promise<{
  file: string;
  args: string[];
  env: Record<string, string>;
  caged: boolean;
  inboundSocket: string | null;
  forwarderRetry?: boolean;
}> {
  const scope = session.activeScope;
  if (!scope) throw new Error('the containment scope is not ready yet');
  if (scope.unconfined) {
    // Windows: its hooks still reach the core (the hook server's pipe bridge).
    const hookEnv =
      process.platform === 'win32' ? await claudeWinHookEnv(claudeWinProfile(scope)) : {};
    return { file: bin, args, env: { ...env, ...hookEnv }, caged: false, inboundSocket: null };
  }
  if (!['linux', 'darwin', 'win32'].includes(process.platform)) {
    throw new Error('Antigravity is not available on this system');
  }
  if (!session.runScratchDir) throw new Error('the agent scratch folder is not ready yet');
  const scratch = session.runScratchDir;
  session.agentEgressHosts = antigravityEgressHosts;
  if (process.platform === 'win32') {
    const cageScope = antigravityWinCageScope(scope, {
      installDir,
      homeDir: configDir,
      extraRead,
    });
    fs.mkdirSync(agentWinTempDir(scratch, winProfileName(cageScope)), { recursive: true });
    return agentWinLaunchCommand({
      name: 'Antigravity',
      bin,
      args,
      env,
      configDir,
      cageScope,
      cageEnv: (proxyEnv, scratchDir) => antigravityCageEnv(proxyEnv, scratchDir, configDir),
    });
  }
  if (process.platform === 'darwin') {
    const developerDir = macDeveloperDir();
    const launch = await agentMacLaunchCommand({
      bin,
      args,
      env,
      cageScope: antigravityMacCageScope(scope, {
        installDir,
        homeDir: configDir,
        extraRead,
        developerDir,
      }),
      cageEnv: (proxyEnv) => antigravityCageEnv(proxyEnv, scratch, configDir),
      developerDir,
      allowUnix,
      allowLoopbackListen: true,
    });
    return { ...launch, env: withPathFirst(launch.env, [writeAntigravityMacOpen(scratch)]) };
  }
  return agentLinuxLaunchCommand({
    name: 'Antigravity',
    bin,
    args,
    env,
    cageScope: antigravityCageScope(scope, {
      installDir,
      homeDir: configDir,
      extraRead,
      isRealDir,
    }),
    // HOME stays its own home in the cage (the other agents get the run
    // scratch there): its whole state lives under it.
    cageEnv: (proxyEnv) => antigravityCageEnv(proxyEnv, scratch, configDir),
    allowUnix,
    inboundSocket,
    bindPorts: [...ANTIGRAVITY_BIND_PORTS],
  });
}

/**
 * macOS: Seatbelt around the whole process - scope = claude-code.ts
 * claudeMacCageScope, all network denied but its broker's loopback port and the
 * hook socket's folder. No TCP listening in a signed-in session (Seatbelt
 * cannot keep a listener on loopback); a signed-out Claude Code gets that one
 * rule for its own sign-in (signInCage).
 */
async function claudeMacLaunchCommand(
  scope: ContainmentScope,
  bin: string,
  args: string[],
  env: Record<string, string>,
  configDir: string,
  installDir: string,
  extraRead: string[],
  allowUnix: string[],
  signInCage: boolean,
): Promise<{
  file: string;
  args: string[];
  env: Record<string, string>;
  caged: boolean;
  inboundSocket: string | null;
}> {
  if (!session.runScratchDir) throw new Error('the agent scratch folder is not ready yet');
  const scratch = session.runScratchDir;
  const developerDir = macDeveloperDir();
  return agentMacLaunchCommand({
    bin,
    args,
    env,
    cageScope: claudeMacCageScope(scope, { installDir, configDir, extraRead, developerDir }),
    cageEnv: (proxyEnv) => claudeCageEnv(proxyEnv, scratch),
    developerDir,
    allowUnix,
    allowLoopbackListen: signInCage,
  });
}

/**
 * macOS: run an agent CLI INSIDE Seatbelt (sandbox.ts macProfile) with
 * `cageScope` (agent-cli.ts macAgentCageScope), all network denied but its
 * broker's loopback port (HTTPS_PROXY, in `cageEnv`) and the core's own
 * sockets' folders (`allowUnix`); the developer folder's tools first on its
 * PATH; its processes may signal each other, so it can stop the commands it
 * started (agent-cli.ts macAgentProfileOpts). `allowLoopbackListen`: a
 * signed-out Claude Code's own sign-in, and Antigravity (no other signed-in
 * session; sandbox.ts HelperNetOpts).
 */
async function agentMacLaunchCommand(o: {
  bin: string;
  args: string[];
  env: Record<string, string>;
  cageScope: ContainmentScope;
  cageEnv: (proxyEnv: Record<string, string>) => Record<string, string>;
  developerDir: string | null;
  allowUnix: string[];
  allowLoopbackListen: boolean;
}): Promise<{
  file: string;
  args: string[];
  env: Record<string, string>;
  caged: boolean;
  inboundSocket: string | null;
}> {
  if (!session.runScratchDir) throw new Error('the agent scratch folder is not ready yet');
  if (!session.agentBroker) {
    session.agentBroker = await startEgress({
      scope: { hosts: o.cageScope.hosts, unconfined: false },
    });
    console.log(
      `[egress] terminal agent broker ready on port ${session.agentBroker.address.port} ` +
        `(allow-list: ${o.cageScope.hosts.join(', ')})`,
    );
  } else {
    session.agentBroker.setHosts(o.cageScope.hosts);
  }
  fs.mkdirSync(session.runScratchDir, { recursive: true });
  const confined = macConfinedArgv(
    o.cageScope,
    o.bin,
    o.args,
    macAgentProfileOpts(session.agentBroker.address.port, o.allowUnix, o.allowLoopbackListen),
  );
  const cagedEnv = { ...o.env, ...o.cageEnv({ ...session.agentBroker.proxyEnv() }) };
  const developerBin = macAgentDeveloperBin(o.developerDir);
  return {
    file: confined.file,
    args: confined.args,
    env: developerBin ? withPathFirst(cagedEnv, [developerBin]) : cagedEnv,
    caged: true,
    inboundSocket: null,
  };
}

/**
 * macOS: is the caged Claude Code signed in? `claude auth status` run in the
 * session's own cage (an uncaged run would also see a Keychain login the cage
 * cannot reach). null = no usable answer.
 */
export function claudeSignedIn(launch: {
  file: string;
  args: string[];
  env: Record<string, string>;
}): Promise<boolean | null> {
  return new Promise((resolve) => {
    let out = '';
    const cp = spawn(launch.file, launch.args, {
      cwd: session.appDir || os.homedir(),
      env: launch.env,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20000,
    });
    cp.stdout?.on('data', (d: Buffer) => (out += d.toString('utf8')));
    cp.on('error', () => resolve(null));
    cp.on('close', () => resolve(parseClaudeAuthStatus(out)));
  });
}

/**
 * The output of a short run of an agent that is not the panel's session (its
 * model list), launched as its sessions are. The launch gives the agents'
 * shared egress broker that agent's allow-list; a session running meanwhile
 * keeps its own hosts too, and gets its list back alone once the run is over
 * (unless a new session set its own meanwhile).
 */
async function probeAgentOutput(
  launch: () => ReturnType<typeof antigravityLaunchCommand>,
): Promise<string | null> {
  const sessionHosts = session.agentEgressHosts;
  let probeHosts: typeof sessionHosts | null = null;
  try {
    const started = await launch();
    if (session.agentEgressHosts !== sessionHosts) {
      probeHosts = session.agentEgressHosts;
      session.agentEgressHosts = sessionHosts;
      const scopeHosts = session.activeScope?.hosts ?? [];
      session.agentBroker?.setHosts([
        ...new Set([...sessionHosts(scopeHosts), ...probeHosts(scopeHosts)]),
      ]);
    }
    return await agentStatusOutput(started);
  } finally {
    if (probeHosts && session.agentEgressHosts === sessionHosts && session.activeScope) {
      session.agentBroker?.setHosts(sessionHosts(session.activeScope.hosts));
    }
  }
}

/**
 * The output of an agent's command run in its cage (Grok: `grok models`); null
 * when it did not run, failed or timed out.
 */
export function agentStatusOutput(launch: {
  file: string;
  args: string[];
  env: Record<string, string>;
}): Promise<string | null> {
  return new Promise((resolve) => {
    let out = '';
    const cp = spawn(launch.file, launch.args, {
      cwd: session.appDir || os.homedir(),
      env: launch.env,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20000,
    });
    cp.stdout?.on('data', (d: Buffer) => {
      if (out.length < 1_000_000) out += d.toString('utf8');
    });
    cp.on('error', () => resolve(null));
    cp.on('close', (code, signal) => resolve(code === 0 && !signal ? out : null));
  });
}

/**
 * The exit code of an agent's status command run in its cage (Codex: `codex
 * login status`, exit 0 signed in / 1 signed out); null when it did not run or
 * timed out.
 */
export function agentStatusExitCode(launch: {
  file: string;
  args: string[];
  env: Record<string, string>;
}): Promise<number | null> {
  return new Promise((resolve) => {
    const cp = spawn(launch.file, launch.args, {
      cwd: session.appDir || os.homedir(),
      env: launch.env,
      stdio: 'ignore',
      timeout: 20000,
    });
    cp.on('error', () => resolve(null));
    cp.on('close', (code, signal) => resolve(signal ? null : code));
  });
}
/**
 * Windows: the terminal agent's pipe bridges, one per AppContainer (app folder)
 * and target port - in front of its broker, and in front of the hook server
 * (agent-hooks.ts TCP mode). Only the user + that app's container can open
 * them. Kept for the session. The throwaway app copy's cage (its own
 * AppContainer, app-repro.ts reproWinProfile) gets its bridge here too.
 */
export const claudeWinBridges = new Map<string, Promise<PipeBridge>>();

export function claudeWinBridge(profile: string, port: number): Promise<PipeBridge> {
  const key = `${profile}\n${port}`;
  let bridge = claudeWinBridges.get(key);
  if (!bridge) {
    bridge = startPipeBridgeForProfile(INSTALL_DIR, profile, port);
    // A failed start is retried at the next launch.
    bridge.catch(() => claudeWinBridges.delete(key));
    claudeWinBridges.set(key, bridge);
  }
  return bridge;
}

/**
 * The AppContainer profile of the terminal agent's cage (the one
 * winConfinedArgv derives from the scope); at the Unconfined level the app
 * folder's - its hook pipe still needs one.
 */
function claudeWinProfile(scope: ContainmentScope | null): string {
  const dir = scope && !scope.unconfined ? scope.write[0] : undefined;
  return winCageProfileFor(dir ?? (session.appDir || 'tweakable'));
}

/**
 * The hook program's way to the core on Windows: TWEAKABLE_HOOK_SOCKET = the
 * hook server's bridge.
 */
async function claudeWinHookEnv(profile: string): Promise<Record<string, string>> {
  const port = session.agentHookServer?.port;
  return port ? { [HOOK_SOCKET_ENV]: (await claudeWinBridge(profile, port)).pipePath } : {};
}

/**
 * A loopback port free right now. The host and every AppContainer share the
 * port space, so the in-cage forwarder can still lose it before it binds: the
 * helper then exits 8 and the start is retried with another one
 * (createForwarderFailureGate).
 */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}
/**
 * The error a start fails with when the app folder's parent folders still need
 * the one-time admin grant (Settings > AI and the panel ask for it).
 */
const CLAUDE_NEEDS_ADMIN = 'needs-admin';

/**
 * The folders whose parents the Windows cage must be able to see: PowerShell
 * enters the app folder (its working folder), the pasted files and the run
 * scratch (its HOME / TEMP); Claude Code itself refuses a file whose path it
 * cannot vet folder by folder ("Refusing to read a file whose path could not be
 * vetted"), so also its --settings file's folder (the hook folder) and its
 * config folder (the appended instructions). Its own install is not vetted (it
 * runs from an ungranted folder). Grok Build's start grants the same list with
 * its own config folder (both live in the same data folder).
 */
function claudeWinAncestorDirs(configDir: string = claudeVersions.dirs().configDir): string[] {
  return [
    session.appDir,
    terminalUploadsDir(),
    session.runScratchDir,
    session.agentHookServer?.dir ?? '',
    configDir,
  ].filter(Boolean);
}

/**
 * Whether the Claude Code terminal still needs the one-time elevated grant here
 * (Windows, caged): the same idempotent, unprivileged grant a start makes,
 * which lists what needs admin.
 */
export async function claudeAdminStatus(): Promise<{ needed: boolean; folders: string[] }> {
  if (process.platform !== 'win32' || !session.activeScope || session.activeScope.unconfined) {
    return { needed: false, folders: [] };
  }
  const r = await winGrantAncestors(INSTALL_DIR, claudeWinAncestorDirs(), CLAUDE_WIN_CAPABILITY);
  return { needed: r.status === 'needs-admin', folders: r.needsAdmin };
}

/**
 * The user allowed it (Settings > AI / the panel): the same grant as
 * administrator - one UAC prompt.
 */
export async function claudeAdminGrant(): Promise<{
  ok: boolean;
  cancelled?: boolean;
  error?: string;
}> {
  const before = await claudeAdminStatus();
  if (!before.needed) return { ok: true };
  logShell(
    'info',
    'terminal',
    `asking for the one-time admin grant on: ${before.folders.join(', ')}`,
  );
  const r = await winGrantAncestorsElevated(
    INSTALL_DIR,
    claudeWinAncestorDirs(),
    before.folders,
    CLAUDE_WIN_CAPABILITY,
  );
  if (r.status === 'cancelled') {
    logShell('warn', 'terminal', 'the one-time admin grant was declined');
    return { ok: false, cancelled: true };
  }
  if (r.status === 'failed') {
    logShell('warn', 'terminal', `the one-time admin grant failed: ${r.detail}`);
    return { ok: false, error: r.detail };
  }
  const after = await claudeAdminStatus();
  if (after.needed) return { ok: false, error: `still missing on ${after.folders.join(', ')}` };
  logShell('info', 'terminal', 'the one-time admin grant is in place');
  return { ok: true };
}

/**
 * How to launch Claude Code on Windows: INSIDE the AppContainer helper
 * (claudeWinCageScope), with no network capability; its only way out is the
 * helper's in-cage forwarder on 127.0.0.1:<port> (where HTTPS_PROXY points) ->
 * a pipe bridge -> its own broker. The hook program and $BROWSER reach the core
 * through the hook server's pipe bridge (TWEAKABLE_HOOK_SOCKET). The cage
 * carries the tweakableAgentCage capability so PowerShell can enter the app
 * folder; its parent folders get the matching grant here (no admin needed below
 * C:\Users - else the start fails with needs-admin).
 */
function claudeWinLaunchCommand(
  scope: ContainmentScope,
  bin: string,
  args: string[],
  env: Record<string, string>,
  configDir: string,
  installDir: string,
  extraRead: string[],
): ReturnType<typeof agentWinLaunchCommand> {
  return agentWinLaunchCommand({
    name: 'Claude Code',
    bin,
    args,
    env,
    configDir,
    cageScope: claudeWinCageScope(scope, { installDir, configDir, extraRead }),
    cageEnv: claudeCageEnv,
  });
}

/**
 * Windows: run a terminal agent INSIDE the AppContainer helper with `cageScope`
 * (Claude Code: claudeWinCageScope; Grok Build: the same with its hosts), no
 * network capability; its only way out is the helper's in-cage forwarder on
 * 127.0.0.1:<port> (HTTPS_PROXY in `cageEnv`) -> a pipe bridge -> its broker.
 * The hook program and $BROWSER reach the core through the hook server's pipe
 * bridge; the browser's sign-in callback comes in through the forwarder's
 * inbound pipe. The app folder's parent folders get the tweakableAgentCage
 * grant first (claudeWinAncestorDirs with its config folder).
 */
async function agentWinLaunchCommand(opts: {
  name: string;
  bin: string;
  args: string[];
  env: Record<string, string>;
  configDir: string;
  cageScope: ContainmentScope;
  cageEnv: (proxyEnv: Record<string, string>, scratchDir: string) => Record<string, string>;
}): Promise<{
  file: string;
  args: string[];
  env: Record<string, string>;
  caged: boolean;
  inboundSocket: string | null;
  forwarderRetry: boolean;
}> {
  const { bin, args, env, cageScope } = opts;
  if (!session.runScratchDir) throw new Error('the agent scratch folder is not ready yet');
  fs.mkdirSync(session.runScratchDir, { recursive: true });
  const ancestors = await winGrantAncestors(
    INSTALL_DIR,
    claudeWinAncestorDirs(opts.configDir),
    CLAUDE_WIN_CAPABILITY,
  );
  if (ancestors.status === 'needs-admin') {
    logShell(
      'warn',
      'terminal',
      `${opts.name} needs a one-time admin grant on: ${ancestors.needsAdmin.join(', ')}`,
    );
    throw new Error(CLAUDE_NEEDS_ADMIN);
  }
  if (ancestors.status === 'failed') {
    throw new Error(`could not grant the app folder's parent folders: ${ancestors.detail}`);
  }
  if (!session.agentBroker) {
    session.agentBroker = await startEgress({
      scope: { hosts: cageScope.hosts, unconfined: false },
    });
    console.log(
      `[egress] terminal agent broker ready on port ${session.agentBroker.address.port} ` +
        `(allow-list: ${cageScope.hosts.join(', ')})`,
    );
  } else {
    session.agentBroker.setHosts(cageScope.hosts);
  }
  const profile = claudeWinProfile(session.activeScope);
  const egress = await claudeWinBridge(profile, session.agentBroker.address.port);
  const hookEnv = await claudeWinHookEnv(profile);
  const proxyPort = await freeLoopbackPort();
  // The browser's way to its sign-in callback: the forwarder also hosts an
  // in-cage pipe, which the core opens from outside (callback-relay.ts on
  // [::1]). Without its outside path, sign-in keeps the paste-the-code
  // fallback.
  const inboundName = `tweakable-cb-${crypto.randomBytes(8).toString('hex')}`;
  const inboundPath = winInboundPath(INSTALL_DIR, cageScope, inboundName);
  if (!inboundPath) {
    logShell('warn', 'terminal', 'no sign-in callback relay: the in-cage pipe path is unknown');
  }
  const confined = winConfinedArgv(INSTALL_DIR, cageScope, bin, args, {
    capName: CLAUDE_WIN_CAPABILITY,
    loopbackProxy: { port: proxyPort, pipeName: egress.pipeName },
    loopbackInbound: inboundPath ? inboundName : undefined,
  });
  return {
    file: confined.file,
    args: confined.args,
    // The agent's own cage env last: it may keep its home where it is
    // (Antigravity: USERPROFILE + APPDATA = its home, which holds its login);
    // Claude Code's and Grok's set none of claudeWinCageEnv's names.
    env: {
      ...env,
      ...hookEnv,
      ...claudeWinCageEnv(session.runScratchDir),
      ...opts.cageEnv(
        proxyEnvAtPort({ ...session.agentBroker.proxyEnv() }, proxyPort),
        session.runScratchDir,
      ),
    },
    caged: true,
    inboundSocket: inboundPath,
    forwarderRetry: true,
  };
}
/**
 * The files the user pastes / drops into the Claude Code terminal
 * (terminal-attach.ts): one folder per app copy, OUTSIDE uploads/ (its launch
 * reconcile keeps only conversation folders), read-only in the cage. Kept until
 * the user deletes them.
 */
export const terminalUploadsDir = (): string =>
  path.join(session.appStoreDir, TERMINAL_UPLOADS_DIRNAME);

// ---- A start's preparation (main.ts startTerminal) --------------------------
/**
 * What an agent's start is prepared from: its config folder (Antigravity: its
 * home), the hook channel (null when unavailable), the app folder's real path
 * (the agents key their trust on it - a symlink would bring their "Trust this
 * folder?" screen back), Settings > AI's choices, History (`resume`), the
 * uploads folder, and whether the app copy can be offered (app-repro.ts).
 */
export interface TerminalStart {
  configDir: string;
  hooks: AgentHookSetup | null;
  trustFrom: string;
  model: string;
  effort: string;
  claudePermissionMode: Parameters<typeof claudeLaunchArgs>[0]['permissionMode'];
  resume: boolean;
  uploadsDir: string;
  reproAvailable: boolean;
}

/**
 * What every agent's instructions are built from (assistant.ts
 * buildClaudeCodePrompt and its siblings): the app folder, the apply mode, the
 * shared folders, the app log, and the app copy's part when `withRepro`
 * (app-repro.ts reproPrompt).
 */
function instructionArgs(withRepro: boolean) {
  return [
    session.appDir,
    session.applyMode,
    session.activeScope?.grants ?? [],
    appLogFile(),
    reproPrompt(withRepro),
  ] as const;
}

/**
 * Claude Code's start: its trust for the app folder, our instructions
 * appended to its system prompt, and its argv (claude-code.ts
 * claudeLaunchArgs).
 */
function prepareClaudeStart(start: TerminalStart): string[] {
  const {
    configDir,
    hooks,
    trustFrom,
    model,
    effort,
    claudePermissionMode,
    resume,
    uploadsDir,
    reproAvailable,
  } = start;
  // The pasted / dropped files + the run scratch (the repro screenshots,
  // the app log): both read without its "allow?" prompt (--add-dir).
  // Run-scratch is already in the agent's write cage.
  const folders = claudeSessionFolders({
    appDir: trustFrom,
    trustRoot: codexTrustRoot(trustFrom),
    readDirs: [uploadsDir, session.runScratchDir],
  });
  // The app folder, the git root above it (which Claude Code may key the
  // trust on) and those read folders, trusted in its .claude.json
  // (claude-code.ts claudeSessionFolders, claudeConfigWithTrust). Written
  // atomically: Claude Code in another app's session may read the same
  // file.
  writeClaudeTrust(configDir, folders.trusted);
  // Our instructions for Claude Code's system prompt (appended, never
  // replacing its own): the Claude Code built-in contract + apply mode +
  // technical level + shared folders + the app's AGENTS.md (read through
  // the symlink-safe gate). Rewritten at every start.
  const appendFile = path.join(configDir, CLAUDE_APPEND_PROMPT_FILENAME);
  fs.writeFileSync(
    appendFile,
    buildClaudeCodePrompt(...instructionArgs(reproAvailable && !!hooks)),
  );
  return claudeLaunchArgs({
    settingsFile: hooks?.claudeSettingsFile ?? null,
    appendPromptFile: appendFile,
    model,
    effort,
    permissionMode: claudePermissionMode,
    resume,
    addDirs: folders.addDirs,
  });
}

/**
 * Codex's start: the app folder trusted in its config file, and its argv -
 * our instructions as its developer instructions (codex.ts codexLaunchArgs).
 */
function prepareCodexStart(start: TerminalStart): string[] {
  const { configDir, hooks, trustFrom, model, effort, resume, reproAvailable } = start;
  // Its config file gets what Codex reads nowhere else: the app folder
  // trusted (codex.ts codexConfigWithDefaults - only added when missing).
  // (None yet: its first start. The agent can write this folder: a link
  // there is refused, never read or written through - atomic-file.ts.)
  const configFile = path.join(configDir, 'config.toml');
  const configText = readFileBelow(configDir, configFile) ?? '';
  const withDefaults = codexConfigWithDefaults(configText, codexTrustRoot(trustFrom));
  if (withDefaults !== configText) writeFileBelow(configDir, configFile, withDefaults);
  // Codex: our instructions as its developer instructions (it reads the
  // app's AGENTS.md itself), the hooks + its settings as command-line
  // overrides (codex.ts codexLaunchArgs).
  return codexLaunchArgs({
    hookCommand: hooks?.posixHookCommand ?? null,
    instructions: buildCodexPrompt(...instructionArgs(reproAvailable && !!hooks)),
    model,
    effort,
    resume,
  });
}

/**
 * Grok Build's start: our hook file, its own HOME, the app folder trusted, and
 * its argv - our rules added with --rules (grok.ts grokLaunchArgs).
 */
function prepareGrokStart(start: TerminalStart): string[] {
  const { configDir, hooks, trustFrom, model, effort, resume, reproAvailable } = start;
  // Grok loads hooks only from files: ours is rewritten at every start
  // (grok.ts writeGrokHookFile); without the hook channel, no stale one is
  // left to run. Its HOME of its own (grok.ts grokUserHome) must exist at
  // the Unconfined level too.
  if (hooks) writeGrokHookFile(configDir, grokHookFileText(hooks.grokHookHandler));
  else fs.rmSync(grokHookFilePath(configDir), { force: true });
  fs.mkdirSync(grokUserHome(configDir), { recursive: true });
  // The app folder trusted in its own store (no "Do you trust the contents
  // of this directory?" screen - it is caged anyway; an untrusted folder
  // would also hold our hooks back): keyed on the real path, as Grok does.
  writeGrokTrust(configDir, trustFrom);
  // Our rules appended to Grok's prompt (--rules; it reads the app's
  // AGENTS.md itself), its off switches + the removed tools as flags
  // (grok.ts grokLaunchArgs).
  return grokLaunchArgs({
    instructions: buildGrokPrompt(...instructionArgs(reproAvailable && !!hooks)),
    model,
    effort,
    resume,
    // History: the folder's last conversation, not an empty session
    // (grok.ts grokLastPromptedSession).
    resumeSession: resume ? grokLastPromptedSession(configDir, [session.appDir, trustFrom]) : null,
  });
}

/**
 * Antigravity's start: our hook, command tool and rules written into its home
 * (it loads them only from there), and its argv (antigravity.ts
 * antigravityLaunchArgs).
 */
function prepareAntigravityStart(start: TerminalStart): string[] {
  const { configDir, hooks, trustFrom, model, effort, resume, reproAvailable } = start;
  // Antigravity loads its hooks, its MCP servers and its rules only from
  // files in its home: ours are rewritten at every start (antigravity.ts).
  // It does not start without the hook channel: our hook is what answers
  // every tool call (its own command tool cannot run in the cage - ours
  // takes its place), and the command tool's server runs on the bundled
  // node, as the hook program does.
  if (!hooks) {
    throw new Error("Antigravity needs the Assistant's hook channel, which is unavailable");
  }
  writeAntigravityHookFile(configDir, hooks.antigravityHookCommand);
  // Commands run in the app folder, with the run scratch as their HOME
  // (never Antigravity's own home, where its login is).
  writeAntigravityMcpFile(
    configDir,
    hooks.antigravityMcpEntry({
      appDir: trustFrom,
      commandHome: session.runScratchDir || null,
    }),
  );
  // Our instructions as its two global rules files (it has no flag for
  // them, and reads the app's AGENTS.md itself), fitted to the sizes it
  // cuts at without a word (assistant.ts buildAntigravityRules).
  const rules = buildAntigravityRules(...instructionArgs(reproAvailable));
  writeAntigravityRulesFile(configDir, rules.contract);
  writeAntigravitySessionRulesFile(configDir, rules.session.text);
  if (Buffer.byteLength(rules.contract, 'utf8') > ANTIGRAVITY_RULES_FILE_MAX_BYTES) {
    logShell(
      'warn',
      'terminal',
      `the Antigravity contract is over ${ANTIGRAVITY_RULES_FILE_MAX_BYTES} bytes: Antigravity cuts its end`,
    );
  }
  if (rules.session.blocksLeftOut || rules.session.importsLeftOut.length) {
    logShell(
      'warn',
      'terminal',
      `Antigravity's rules are full: ${rules.session.blocksLeftOut} part(s) left out, ` +
        `${rules.session.importsLeftOut.length} imported file(s) only named for it to read`,
    );
  }
  // The app folder trusted for this launch (no "Do you trust the contents
  // of this project?" question - it is caged anyway), its off settings,
  // the Model / Effort; History = its own "continue", which resumes this
  // FOLDER's last conversation (antigravity.ts antigravityLaunchArgs).
  return antigravityLaunchArgs({ appDir: trustFrom, model, effort, resume });
}

/**
 * The coding-agent CLIs of the terminal, as data: what the IPC handlers and the
 * terminal start look up by the panel's `agent` id, the preparation of each
 * start included (`prepare`). Their sign-in flows, ready states and Claude
 * Code's Windows console restart differ in behaviour, so the start handler
 * (main.ts startTerminal) keeps those as explicit branches.
 */
export type TerminalAgentId = 'claude-code' | 'codex' | 'grok-build' | 'antigravity';
export interface TerminalAgent {
  /**
   * also the prefix of its IPC channels (shell:<id>-status, shell:<id>-install,
   * ...)
   */
  id: TerminalAgentId;
  name: string;
  /**
   * Its AI choice in Settings > AI (ai-pro.ts: Claude Code is a Pro choice,
   * Codex, Grok Build and Antigravity are free).
   */
  provider: 'anthropic' | 'openai' | 'xai' | 'google';
  billing: 'claude-code' | 'codex' | 'grok-build' | 'antigravity';
  updater: AgentUpdater;
  signIn: SignInPages;
  hookSignals: Readonly<Record<string, TurnSignal>>;
  /**
   * What it installs on this machine, for the install log (its npm package,
   * Grok's or Antigravity's build name), undefined where it is not offered.
   */
  pkg: () => string | undefined;
  /**
   * Not offered here "yet" (Codex on Windows waits for an upstream fix) rather
   * than not at all: only the wording of the "not available" install error.
   */
  notYet: boolean;
  dirs: () => { installDir: string; configDir: string };
  findBinary: (installDir: string) => string | null;
  /**
   * The env it runs with: the terminal's base env minus its overrides, plus its
   * own settings (`winPreload`: Claude Code on Windows, claudeCodeEnv).
   */
  env: (
    base: Record<string, string>,
    configDir: string,
    winPreload: string | null,
  ) => Record<string, string>;
  /**
   * Its caged launch (only Claude Code has a sign-in cage, on macOS: the
   * others ignore the last argument).
   */
  launchCommand: typeof claudeLaunchCommand;
  /**
   * Write what it reads at its start (its config, hooks, trust, our
   * instructions) and give its argv.
   */
  prepare: (start: TerminalStart) => string[];
  /**
   * One session of it on the machine at a time: the lock for the app `app`,
   * or who holds it (Antigravity: antigravity.ts
   * acquireAntigravitySessionLock). Absent = no limit.
   */
  sessionLock?: (app: string) => AgentSessionLockResult;
  /**
   * The user asked to stop it in the app that runs it and start it here: ask
   * that app's core for the session and wait for its lock to go (`cancelled`
   * = this start was dropped meanwhile); `sessionLock` then tells whether it
   * did (Antigravity: antigravity.ts takeOverAntigravitySession).
   */
  sessionTakeover?: (app: string, cancelled: () => boolean) => Promise<void>;
  /**
   * Its start waits (a few seconds at most) for the previous session's
   * process to be gone.
   */
  waitsForPreviousExit?: boolean;
}
export const TERMINAL_AGENTS: Readonly<Record<TerminalAgentId, TerminalAgent>> = {
  'claude-code': {
    id: 'claude-code',
    name: 'Claude Code',
    provider: 'anthropic',
    billing: 'claude-code',
    updater: claudeUpdater,
    signIn: CLAUDE_SIGN_IN,
    hookSignals: CLAUDE_HOOK_SIGNALS,
    pkg: () => currentClaudePlatform()?.pkg,
    notYet: false,
    dirs: () => claudeVersions.dirs(),
    findBinary: claudeVersions.findBinary,
    env: (base, configDir, winPreload) =>
      claudeCodeEnv(base, configDir, process.platform, winPreload),
    launchCommand: claudeLaunchCommand,
    prepare: prepareClaudeStart,
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    provider: 'openai',
    billing: 'codex',
    updater: codexUpdater,
    signIn: CODEX_SIGN_IN,
    hookSignals: CODEX_HOOK_SIGNALS,
    pkg: () => currentCodexPlatform()?.pkg,
    notYet: true,
    dirs: () => codexVersions.dirs(),
    findBinary: codexVersions.findBinary,
    env: (base, configDir) => codexEnv(base, configDir),
    launchCommand: codexLaunchCommand,
    prepare: prepareCodexStart,
  },
  'grok-build': {
    id: 'grok-build',
    name: 'Grok Build',
    provider: 'xai',
    billing: 'grok-build',
    updater: grokUpdater,
    signIn: GROK_SIGN_IN,
    hookSignals: GROK_HOOK_SIGNALS,
    /**
     * Not an npm package: xAI's build for this machine (grok-install.ts).
     */
    pkg: () => {
      const plat = currentGrokPlatform();
      return plat ? `grok-${plat.os}-${plat.cpu}` : undefined;
    },
    notYet: false,
    dirs: () => grokVersions.dirs(),
    findBinary: grokVersions.findBinary,
    env: (base, configDir) => grokEnv(base, configDir),
    launchCommand: grokLaunchCommand,
    prepare: prepareGrokStart,
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    provider: 'google',
    billing: 'antigravity',
    updater: antigravityUpdater,
    signIn: ANTIGRAVITY_SIGN_IN,
    hookSignals: ANTIGRAVITY_HOOK_SIGNALS,
    /**
     * Not an npm package: Google's build for this machine
     * (antigravity-install.ts).
     */
    pkg: () => {
      const plat = currentAntigravityPlatform();
      return plat ? `antigravity-${plat.manifest}` : undefined;
    },
    notYet: false,
    dirs: () => antigravityVersions.dirs(),
    findBinary: antigravityVersions.findBinary,
    env: (base, configDir) => antigravityEnv(base, configDir),
    launchCommand: antigravityLaunchCommand,
    prepare: prepareAntigravityStart,
    /**
     * Every app's core shares its home, whose rules it reads again for every
     * request: another app's start would rewrite them under a running
     * session.
     */
    sessionLock: (app) => acquireAntigravitySessionLock(antigravityVersions.dirs().toolsDir, app),
    sessionTakeover: (app, cancelled) =>
      takeOverAntigravitySession(antigravityVersions.dirs().toolsDir, app, { cancelled }),
    /**
     * It keeps a lock on a conversation while its process lives, and warns
     * ("Conversation already open in another CLI instance") when a new one
     * opens it meanwhile (measured with its 1.5.25: History right after a
     * stop).
     */
    waitsForPreviousExit: true,
  },
};

/**
 * The agent the panel asked for, or null for an unknown id.
 */
export function terminalAgent(id: unknown): TerminalAgent | null {
  return id === 'claude-code' || id === 'codex' || id === 'grok-build' || id === 'antigravity'
    ? TERMINAL_AGENTS[id]
    : null;
}

/**
 * One install at a time per agent: a second click (or a second panel) joins the
 * running one.
 */
const agentInstalls = new Map<TerminalAgentId, Promise<InstallResult>>();

/**
 * Install the version the next start uses (Settings' consent card), npm's
 * output streamed to `onOutput`.
 */
export function installTerminalAgent(
  a: TerminalAgent,
  onOutput: (text: string) => void,
): Promise<InstallResult> {
  const pkg = a.pkg();
  if (!pkg || !resolveNodeRuntime(INSTALL_DIR)) {
    const where = `${process.platform}-${process.arch}`;
    return Promise.resolve({
      ok: false,
      error: `${a.name} is not available for ${where}${a.notYet ? ' yet' : ''}`,
    });
  }
  let run = agentInstalls.get(a.id);
  if (!run) {
    const version = a.updater.active();
    logShell('info', 'terminal', `installing ${a.name} ${version} (${pkg})`);
    run = installThenNotify(
      () => a.updater.install(version, onOutput),
      () => notifyAgentChanged(a.updater),
    ).finally(() => agentInstalls.delete(a.id));
    agentInstalls.set(a.id, run);
  }
  return run;
}

/**
 * The embedded agent terminal (terminal-preview.ts): a real pty in the app's
 * work tree, streamed to the assistant's xterm.js panel, running a coding-agent
 * CLI - Anthropic's unmodified Claude Code (claude-code.ts: a private copy on
 * its stable channel, tested before use, own config folder) or OpenAI's
 * unmodified Codex (codex.ts: a private copy on its channel, tested before
 * use - Linux + macOS) or xAI's unmodified Grok Build (grok.ts: the same
 * pattern, a download instead of npm - Linux, macOS + Windows) or Google's
 * unmodified Antigravity (antigravity.ts: the same pattern - Linux, macOS +
 * Windows), inside the agent's cage (TERMINAL_AGENTS); the `agent` id says
 * which. Never a plain shell. A packaged core offers it only where that cage
 * exists (terminalOffered); elsewhere it answers "unavailable" and starts
 * nothing.
 */
export const terminalAvailable = (): boolean =>
  terminalOffered({
    packaged: app.isPackaged,
    platform: process.platform,
    supported: terminalSupported,
  });
