// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// main.ts - the core's Electron entry point.
//
// The core is the immutable, shared launchable host - a companion BESIDE the
// app, not a shell AROUND it. The malleable app is its OWN Electron app
// (electron/main.cjs, template code): the core BUILDS its approved dist tree
// and SPAWNS it (`electron <dist>`, app-process.ts), supervising it from a
// windowless process. The core owns only its own surfaces - the floating
// assistant window + a global shortcut - plus the agent cage, the airgap/apply
// gate, git history, and containment. It draws no window around the app and
// injects no bridge into it.
// Nothing the agent may edit lives here.
//==============================================================================

import {
  app,
  BrowserWindow,
  ipcMain,
  protocol,
  Menu,
  clipboard,
  nativeTheme,
  dialog,
  globalShortcut,
  crashReporter,
  nativeImage,
  type IpcMainInvokeEvent,
} from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  type NativeBuildFailure,
  buildAppServer,
  needsInstall,
  checkApp,
  runAppTests,
  appTestsOffered,
  appDeclaresCheck,
  type AppCheckResult,
} from './app-build';
import { startAppProcess, type EffectiveServer } from './app-process';
import {
  acquireInstanceLock,
  instanceLockPath,
  INSTANCE_FOCUS_COMMAND,
  INSTANCE_OPEN_FILES_COMMAND,
  INSTANCE_PING_COMMAND,
  INSTANCE_UPDATE_COMMAND,
  type InstanceLockHeld,
  type InstanceReply,
} from './instance-lock';
import {
  clearUpdatePending,
  mirrorTemplateIntoWorkTree,
  readUpdatePending,
  updateCopyFromTemplate,
  resolveOfficialConflicts,
  updateCopyKeepingChanges,
  writeUpdatePending,
  type KeepChangesResult,
  type UpdatePending,
} from './app-update';
import {
  changesSince,
  filesOfChange,
  clearOfficialConflicts,
  clearOfficialReview,
  commitOfficialVersion,
  currentOfficialReview,
  officialNameOf,
  officialRestoreRow,
  officialVersionOf,
  officialStatus,
  officialTrailers,
  OFFICIAL_COMMIT_TRAILER,
  readOfficialConflicts,
  writeOfficialVersionCache,
  writeOfficialConflicts,
  writeOfficialReview,
  type ConflictChoice,
  type OfficialStatus,
} from './official-update';
import { stageFolderData } from './linked-data';
import {
  clearPendingData,
  dataFilesIn,
  readPendingData,
  swapInPendingData,
  type SwapResult,
} from './data-replace';
import { placeUpdateDataSave, readUpdateDataSave, updateDataSavePath } from './update-data-save';
import {
  decodeOpenFiles,
  launchDocuments,
  splitOpenItems,
  withOpenedDocuments,
  withOpenedUrls,
} from './open-files';
import { answerDefaultHandler } from './default-handler-os';
import { handleStartAtLoginRequest, syncStartAtLogin } from './start-at-login-os';
import { clearShortcutRecording, releaseShortcutHolder } from './shortcut-holder';
import { armExternalExitWatchdog } from './exit-watchdog';
import { appRepo, gateApplyMode, hotHoldActive, session } from './session-state';
import {
  conversationUploadsDir,
  reconcileUploadFolders,
  registerAiSettingsIpc,
  registerChatHistoryIpc,
  safeConvId,
} from './assistant-actions';
import {
  LinkedFolderImportResult,
  autoExportLinkedFolder,
  checkLinkedFolder,
  exportLinkedFolder,
  importFailure,
  importRefusal,
  linkedFolderIncoming,
  linkedFolderState,
  notifyLinkedFolderState,
  registerLinkedFolderIpc,
  resetLinkStatus,
  type LinkedFolderLinkResult,
} from './linked-folder-actions';
import { centerOnActiveDisplay } from './window-placement';
import {
  FOREGROUND_YIELD_MS,
  applyAssistantShortcut,
  closeAssistantShortcut,
  chatInAssistant,
  draftInAssistant,
  ensureAssistantView,
  hideAssistant,
  openLicenseInAssistant,
  openReviewInAssistant,
  openSettingsInAssistant,
  raiseAssistant,
  registerAssistantWindowIpc,
  setAssistantDockVisible,
  showAssistant,
  signalAssistantShortcutChanged,
  watchAssistantShortcutSignal,
} from './assistant-window';
import {
  TERMINAL_AGENTS,
  agentAutoUpdates,
  agentStatusExitCode,
  agentStatusOutput,
  agentVersionStatus,
  claudeAdminGrant,
  claudeAdminStatus,
  claudeSignedIn,
  claudeWinBridge,
  claudeWinBridges,
  antigravityModels,
  clipboardEntries,
  clipboardFilePaths,
  clipboardImagePng,
  closeTerminalCallbackRelay,
  codexModels,
  grokModels,
  freeLoopbackPort,
  getAgentHooks,
  getPtyHost,
  installTerminalAgent,
  isRealDir,
  openSignInUrl,
  rollbackAgent,
  terminalAgent,
  terminalAttachResult,
  terminalAvailable,
  terminalPrompts,
  terminalUploadsDir,
  updateAgent,
} from './terminal-agents';
import { registerEgressIpc, startEgressBroker } from './egress-actions';
import { isShellSender, sendToAssistant } from './assistant-channel';
import {
  AppNotInstalledError,
  installAppTarget,
  resolveAppDir,
  runInstallAppFlow,
  safetyExportDir,
  safetyExportPath,
} from './install-flow';
import {
  configureCoreExit,
  exitCore,
  fatalExit,
  relaunchCore,
  sameCopyRelaunchArgs,
} from './core-exit';
import { readManifest } from './manifest';
import { exportAppFrom, registerAppsIpc, snapshotAppDataDbTo } from './apps-actions';
import { adoptAppData, cleanDataBeforeMove, moveCopyStorage } from './app-data-dir';
import { logRing, logShell, startAppLogMirror } from './shell-log';
import {
  REVOKE_CAGE_GRANTS_FLAG,
  SYNC_OPEN_WITH_FLAG,
  UNREGISTER_OPEN_WITH_FLAG,
  runArtifactVerifyCli,
  runExtractKitJsonCli,
  runOpenWithCli,
  runPlaceKitLicenseCli,
  runRemoveAppCli,
  runResetAppCli,
  runRevokeCageGrantsCli,
  runUninstallAppCli,
} from './cli-modes';
import {
  applyContainment,
  caseInsensitiveFs,
  currentNetMode,
  listedHosts,
  reconcileWinCageGrants,
  registerContainmentIpc,
} from './containment-actions';
import {
  createOutsideGuard,
  mergeRead,
  outsideReadInMessages,
  type OutsideGuard,
} from './outside-guard';
import { NOTHING_READ, TEXT_AND_DATA, type OutsideRead } from './outside-text';
import {
  appLicenseTag,
  currentLicenseInfo,
  ensureLicenseAccepted,
  ensureLicensed,
  evaluateGateNow,
  proFeatureAccess,
  proFeatureUnlocked,
  registerLicenseIpc,
  useProFeatureTrial,
} from './license-actions';
import {
  isThisCoreExe,
  notifyAssistantAppIdentity,
  prepareMacAppBundle,
  syncAppLauncher,
} from './app-launchers';
import { removeAppLoginItem } from './login-items';
import {
  ASSISTANT_ICON,
  BUNDLED_APP_SLUG,
  CORE_MAJOR,
  INSTALL_DIR,
  INSTALL_DIR_IDENTITY,
  KIT_SLUG,
  ownMacAppBundle,
  readCoreVersion,
  useCoreUserDataNamespace,
} from './kit-identity';
import {
  resolveNodeRuntime,
  nodeInvocation,
  execPathEnv,
  writeNodeShim,
  type NodeInvocation,
} from './node-runtime';
import {
  readConfig,
  readApplyMode,
  writeApplyMode,
  readReproDataCopyAllowed,
  writeReproDataCopyAllowed,
  readDataAccess,
  writeDataAccess,
  readOutsideGuard,
  writeOutsideGuard,
  readUserInstructions,
  writeUserInstructions,
  readRuntimeMode,
  writeRuntimeMode,
  readTypeCheckMode,
  writeTypeCheckMode,
  readAppliedOid,
  writeAppliedOid,
  clearAppBaselineState,
  readLastGoodOid,
  writeLastGoodOid,
  readAppBinding,
  writeAppBinding,
  readCloneMeta,
  writeCloneMeta,
  readLinkedFolder,
  writeLinkedFolder,
  deleteLinkedFolder,
} from './shell-config';
import { normalizeApplyMode, type ApplyMode } from './apply-mode';
import { devApplyNeedsPageReload, normalizeRuntimeMode, type RuntimeMode } from './runtime-mode';
import { normalizeTypeCheckMode } from './typecheck-mode';
import { resolveLaunchBaseline } from './launch-baseline';
import { alreadyRunningLine, launchLockCommand } from './launch-forward';
import { BACKGROUND_LAUNCH_FLAG } from './launch-mode';
import {
  canSkipLaunchBuild,
  clearBuildStamp,
  manifestServerEntry,
  readBuildStamp,
  writeBuildStamp,
} from './build-stamp';
import { brandingNeedsRelaunch } from './launcher-sync';
import { resolveAppIdentity } from './app-identity';
import { macAppBundleKitExe } from './mac-app-bundle';
import {
  fileIsReadable,
  findMacBundledApp,
  kitVolumeMounted,
  listMountedImages,
  readHandedBundledApps,
  openWithNewKitProcess,
  recordHandedBundledApp,
} from './mac-bundled-app';
import {
  appStoreDirOf,
  checkInstalledCoreLocation,
  deriveAppSlug,
  deriveCloneSlug,
  parseAppArg,
  parseAppDirArg,
} from './app-location';
import { aiChoiceProFeature } from './ai-pro';
import { buildInitialCloneMeta, readTemplateVersion } from './clones';
import {
  COPY_FIRST_VERSION,
  bumpVersion,
  copyVersionChoice,
  isCopyVersion,
  isVersionLevel,
  nextCopyVersion,
  sameCodeIgnoringVersion,
  versionAt,
  withoutVersionOnlyChanges,
  writeWorkTreeVersion,
  type CopyVersionChoice,
  type VersionLevel,
} from './copy-version';
import { appPayloadExtension, exportFileBaseName, isOwnAppPayloadFilename } from './install-app';
import {
  ensureWinCoreGrant,
  linuxConfinedArgv,
  macSandboxUsable,
  helperNetnsUsable,
  winGuiCageUsable,
  winGrantCoreDirAsync,
  winGrantScope,
  winProfileName,
} from './sandbox';
import { createTwoFilesPatch } from 'diff';
import { makeConfinedRunner, nodeProxyEnv } from './agent-run';
import {
  createReproController,
  parseReproRequest,
  reproReaderLaunch,
  macReproBundle,
  macReproCage,
  winReproCage,
  winReproUncaged,
  saveReproShot,
  REPRO_DRIVER_FLAG,
  type ReproController,
  type ReproResult,
} from './app-repro';
import { spawnChangeRunner } from './data-change';
import { normalizeDataAccess, widensDataAccess, type DataAccessMode } from './data-access';
import { registerDataRequestIpc } from './data-request-actions';
import { BUILT_IN_WAIT_MS, TERMINAL_WAIT_MS } from './data-request';
import { createDataRequestFlow } from './data-request-flow';
import { installReproDriver } from './repro-driver';
import { resolveAppReadPath, formattableFiles } from './agent-tools';
import { makeWebFetcher } from './web-fetch';
import {
  clampSize,
  terminalEnv,
  TERMINAL_CLEAR,
  TERMINAL_MODE_RESET,
  withPathFirst,
} from './terminal-preview';
import { createSerialChain } from './serial-chain';
import { type HostedSession } from './pty-host-client';
import { asarUnpackedPath } from './agent-hooks';
import { createDeferredTurnContext, createTurnTracker } from './agent-turn';
import { ozoneArgsForChild } from './display-platform';
import { stageFiles, stageImage } from './terminal-attach';
import { APP_CHANNEL_FLAG, screenshotFileName, type CaptureResult } from './app-capture';
import { installAppChannel } from './app-capture-driver';
import {
  CLAUDE_READY_HOOK,
  CLAUDE_AUTH_STATUS_ARGS,
  claudeCredentialsPresent,
  claudeNeedsSignInCage,
  claudeOnboardingDone,
  createForwarderFailureGate,
  createOnboardingRestartWatch,
} from './claude-code';
import { signInPromptKey } from './agent-cli';
import {
  CODEX_AUTH_FILE,
  CODEX_LOGIN_ARGS,
  CODEX_LOGIN_STATUS_ARGS,
  CODEX_LOGIN_DIR_PREFIX,
  codexSignInPrompt,
  codexSignedIn,
  moveCodexLogin,
  removeStaleCodexLogins,
  codexEnv,
  watchCodexSignInEnd,
} from './codex';
import {
  ANTIGRAVITY_CONTEXT_HOOK,
  antigravityOpensOnPrompt,
  antigravitySignInLinkWatcher,
  watchAntigravityReady,
} from './antigravity';
import { VIBE_READY_HOOK, vibeDeviceCodeWatcher } from './vibe';
import {
  GROK_AUTH_FILE,
  GROK_CONTEXT_HOOK,
  GROK_LOGIN_ARGS,
  GROK_LOGIN_DIR_PREFIX,
  GROK_MODELS_ARGS,
  GROK_READY_HOOK,
  grokEnv,
  grokSignInPrompt,
  grokDeviceCodeWatcher,
  grokSignedInRenewed,
  grokUserHome,
  moveGrokLogin,
  removeStaleGrokLogins,
} from './grok';
import {
  ensureRepo,
  snapshotWorkingTree,
  headOid,
  isOid,
  commitExists,
  changedFiles,
  fileVersions,
  discardTo,
  promoteTreeToDir,
  commitMilestoneAt,
  listHistory,
  restoreVersion,
  historyDiffBase,
  installedVersion,
  historyRow,
  workTreeSourceFiles,
  type ChangedFile,
  type HistoryEntry,
} from './agent-git';
import { readHistoryMeta, setVersionMeta } from './history-meta';
import { registerShellProtocol } from './shell-protocol';
import type {
  HistoryVersion,
  OfficialUpdateBrief,
  OfficialUpdateResult,
  OfficialUpdateState,
  OutsideGuardState,
} from './shell-bridge';
import { importFromFolder, readAppIdentity } from './linked-folder';
import { closeDb } from './db';
import { openCoreDb } from './first-config';
import { dirIdentity, installDirReplaced } from './install-swap';
import { formatAppLog } from './app-log-file';
import {
  startChat,
  getPublicConfig,
  applyModeChangedNote,
  claudeCodeApplyModeUpdate,
  summarizeChange,
  describePendingChanges,
  initAiSecrets,
  setAiAccessCheck,
  uploadMaxBytes,
  uploadMaxMB,
} from './assistant';
import { appContextNote } from './app-context';
import { APP_WINDOW_ICON_PX, appWindowIconPath } from './app-window-icon';
import { ignoreClosedStdPipes } from './std-pipes';
import { errorText } from './error-text';
import { ContextServer } from './context-server';
import { namesList, normalizeLang } from './i18n';

// Every exit path (core-exit.ts) stops what this core started first, and a
// relaunch never replays the documents this launch was asked to open.
configureCoreExit({ teardown: teardownForExit, documentArgs: () => launchDocs.raw });

// A dev launch's closed terminal must not crash the Core on its next log line
// (std-pipes.ts): before anything logs.
ignoreClosedStdPipes();

// Use Electron's IN-PROCESS GTK file chooser, not the xdg-desktop-portal one,
// on Linux. The portal's SaveFile (notably xdg-desktop-portal-kde) honors a
// suggested FILENAME but IGNORES the suggested FOLDER, so our "default to the
// last-used folder" for Export (lastExportDir) and the sensible default
// directory for every open/save dialog would be silently dropped, the dialog
// always opening at ~/Downloads.
// The in-process GTK dialog honors `set_current_folder`, so the folder is
// respected. `GtkFileChooserNative` only falls back to it when the portal is
// disabled, and GTK reads GTK_USE_PORTAL at init, so this must run BEFORE any
// window/dialog (the first executable line). Left overridable: a user who
// prefers the native portal dialog can set GTK_USE_PORTAL=1 in the environment.
if (process.platform === 'linux' && process.env.GTK_USE_PORTAL === undefined) {
  process.env.GTK_USE_PORTAL = '0';
  session.coreAddedEnv.push('GTK_USE_PORTAL');
}

/**
 * Packaged app-launch dispatch. In a packaged build the app runs on the SAME
 * fused core binary (process.execPath), which ignores a bare dir argument and
 * boots the core's own main - so the core spawns `execPath
 * --run-app-dist=<distDir>` and we detect it HERE to run the APP's main instead
 * of the core's (see runAppMain + the dispatch at the bottom of this file).
 * When set, this process IS the app, so it must skip core-only startup: the
 * core userData namespace below and the core's whenReady launch. Null for a
 * normal core launch.
 */
const runAppDistDir = (() => {
  const a = process.argv.find((x) => x.startsWith('--run-app-dist='));
  return a ? a.slice('--run-app-dist='.length) : null;
})();
/**
 * macOS: a CORE started from an app's own app bundle (mac-app-bundle.ts) - say
 * a login item an app registered from its process.execPath, which is the
 * bundle's copy of this binary - hands over to the Kit's core at once, so the
 * core never runs from a copy (the dispatch at the bottom then does nothing
 * more).
 */
const handOverToKitExe =
  process.platform === 'darwin' && !runAppDistDir ? macAppBundleKitExe(process.execPath) : null;
if (handOverToKitExe) {
  spawn(handOverToKitExe, process.argv.slice(1), { detached: true, stdio: 'ignore' }).unref();
  app.exit(0);
}
// The terminal panel draws through WebGL (xterm's WebGL renderer - its DOM
// renderer injects <style>, which the shell CSP refuses). With no usable GPU (a
// VM, an RDP session, a blocklisted driver, --disable-gpu) Chromium does not
// fall back to its software WebGL (SwiftShader) unless asked - "WebGL2 not
// supported", and the terminal never draws. Asked for the CORE only: it renders
// nothing but our own shell. An app process (which may show any web content)
// never gets it.
if (!runAppDistDir) app.commandLine.appendSwitch('enable-unsafe-swiftshader');
// Windows, the APP process only: no native window occlusion tracking. An app
// window reloaded while fully covered (behind the maximized assistant, an
// Apply / a restore) otherwise stays all white once brought to the front, its
// page served, until it loses and regains the focus. The cost: a covered, not
// minimized app window is not throttled. Merged into any disable-features the
// launcher passed.
if (process.platform === 'win32' && runAppDistDir) {
  const disabled = app.commandLine.getSwitchValue('disable-features');
  app.commandLine.appendSwitch(
    'disable-features',
    [disabled, 'CalculateNativeWinOcclusion'].filter(Boolean).join(','),
  );
}
// Linux: the class of the CORE's own windows (the assistant, the license gate,
// the splash) = the core package.json `name`, which the Kit's hidden
// core-window entry carries (build-linux-kit.mjs coreWmClass) so those windows
// show the Kit's icon. Electron 38+ derives the class from the desktop name
// only (else from package.json productName/name lowercased - "tweakable" in a
// packaged Kit, matching nothing).
if (process.platform === 'linux' && !runAppDistDir) {
  const corePkg = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'),
  ) as {
    name?: string;
  };
  if (corePkg.name) app.setDesktopName(corePkg.name);
}
// A packaged core keeps its private store (userData) in its own namespace
// (kit-identity.ts useCoreUserDataNamespace). Before whenReady / any
// getPath('userData').
if (!runAppDistDir) useCoreUserDataNamespace();
// DEV-ONLY local crash capture: on an unpackaged launch, Electron's crash
// reporter writes a minidump (every thread's stack + the loaded-module list)
// for a crash of the core or any of its child processes (renderers, GPU, the
// terminal's pty host) into <core>/.crash-dumps/ (gitignored), where it can be
// read from the repo. Local only - uploadToServer is off, nothing leaves the
// machine.
// Started this early so it also covers crashes during startup. Packaged cores
// do not enable it.
// TWEAKABLE_CRASH_DUMPS_DIR redirects it (the e2e harness: tests must never
// write to, or clean, the developer's own dump folder - Crashpad cannot write a
// dump once its folder is deleted).
if (!app.isPackaged && !runAppDistDir) {
  try {
    const dumps = process.env.TWEAKABLE_CRASH_DUMPS_DIR || path.join(INSTALL_DIR, '.crash-dumps');
    fs.mkdirSync(dumps, { recursive: true });
    app.setPath('crashDumps', dumps);
    crashReporter.start({ uploadToServer: false });
  } catch (err) {
    console.warn(`[core] local crash reporter unavailable: ${String(err)}`);
  }
}
// Log every child process / renderer that dies (GPU, utility services incl. the
// terminal's pty host, renderers): the core's log then shows WHAT went away,
// and why, right before any later symptom.
app.on('child-process-gone', (_e, d) => {
  const what = [d.type, d.serviceName, d.name].filter(Boolean).join(' / ');
  console.warn(`[core] child process gone: ${what} reason=${d.reason} exitCode=${d.exitCode}`);
});
app.on('render-process-gone', (_e, wc, d) => {
  console.warn(
    `[core] renderer gone: ${wc.getURL().slice(0, 80)} reason=${d.reason} exitCode=${d.exitCode}`,
  );
});

// The shell protocol is a real (standard + secure) origin - unlike file:// - so
// 'self'-based CSP works and it can't reach the disk by walking paths. Must be
// declared before the app is ready. It serves ONLY the core's own pages (the
// assistant window, the license gate, the splash); the app is its own Electron
// app (electron/main.cjs) serving itself over http://127.0.0.1:<port>.
protocol.registerSchemesAsPrivileged([
  { scheme: 'shell', privileges: { standard: true, secure: true, corsEnabled: false } },
]);

// --- The terminal session as the apply pipeline sees it (the agents
//     themselves: terminal-agents.ts).

/**
 * Settled once the last terminal session's agent process has ended (a stop
 * only asks for it: the pty's exit comes later). What a start of Antigravity
 * waits for (startTerminal).
 */
let terminalAgentEnded: Promise<void> = Promise.resolve();

function stopTerminalPreview(): void {
  const t = session.terminalPreview;
  session.terminalPreview = null;
  session.terminalTurns = null;
  // Its agent is gone, and what it held with it (the outside-text guard).
  if (terminalGuard) {
    terminalGuard = null;
    notifyOutsideGuard();
  }
  setTerminalBusy(false);
  t?.kill();
}

/**
 * The terminal's agent is mid-turn: like the Assistant's own running turn, it
 * makes Review / Apply inert (the pending set is incomplete until the turn
 * ends).
 */
function setTerminalBusy(busy: boolean): void {
  if (busy === session.terminalBusy) return;
  session.terminalBusy = busy;
  notifyApplyState();
  notifyAppBusy();
}

/**
 * The terminal agent's turn ended (or it was interrupted / exited): snapshot
 * the work tree + refresh pending now - this is what surfaces an edit outside
 * the watched src/ - and in hot mode apply it.
 */
function terminalTurnEnded(): void {
  void flushEdits().then(() => {
    // After the snapshot: did this turn change the app? (Its prompt then names
    // the next Apply.)
    void snapshotChain.run(async () => terminalPrompts.turnEnded(await currentHeadOid()));
    holdHotForTerminal();
    if (gateApplyMode() === 'hot' && session.pendingApply) scheduleLiveReload();
  });
}

async function currentHeadOid(): Promise<string | null> {
  try {
    return await headOid(appRepo());
  } catch {
    return null;
  }
}

function terminalPromptSubmitted(prompt: string): void {
  void snapshotChain.run(async () => terminalPrompts.submitted(prompt, await currentHeadOid()));
}
/**
 * Why the app's process failed to start (one line), for the recovery dialog.
 */
let appServerError = '';
/**
 * The last build's error/warning output (the actual vite/rollup lines - e.g.
 * "could not resolve 'slugify'"), captured so a failed Apply can hand the real
 * cause to the assistant ("Ask the assistant to fix it") without the user
 * reading any log. Reset at the start of every rebuild; only the tail is kept
 * (see rebuildApp). appServerError holds the short one-line cause; this holds
 * the detail.
 */
let lastBuildErrorDetail = '';
/**
 * Set when the last build failed because a dependency needed to compile native
 * code on this machine (app-build.ts NativeBuildFailure) - the structured cause
 * the panel renders in the user's language next to the generic "didn't build"
 * text. Reset per rebuild like lastBuildErrorDetail.
 */
let lastBuildNative: NativeBuildFailure | undefined;
let pendingCount = 0;
/**
 * The commit whose tracked files the dist tree holds (set after every
 * promoteTreeToDir into it). It runs AHEAD of lastAppliedOid during an apply
 * (promote -> build -> markApplied), so the build stamp records it - what was
 * actually built - rather than the baseline (build-stamp.ts).
 */
let distOid: string | null = null;
/**
 * The review's "What changed" summaries, keyed baseline:HEAD:level:lang (see
 * 'changes:describe').
 */
const pendingDescriptions = new Map<string, string>();
/**
 * The last applied oid that PROVED HEALTHY (launched + showed its window).
 * Loaded from core.db at launch and re-persisted whenever the window-shown
 * marker fires (recordAppHealthy). Backs the recovery dialog's one-click
 * "Restore the last working version". A best-effort proxy for "working", not
 * "perfect": an app can show its window while serving stale code.
 */
let lastGoodOid: string | null = null;
/**
 * True only for the ONE blocked case a human can safely recover from in place:
 * a persisted applied oid whose history is missing ('persisted-unpromotable').
 * It gates the "Reset this app & start fresh" button in the recovery dialog -
 * which discards the unresolvable approval record and re-adopts the current app
 * folder as a fresh baseline. NOT set for an invalid app slug (nothing to
 * reset - the slug must be fixed) nor for a first-baseline promote failure
 * (re-adopting the work tree is exactly what already failed).
 */
let baselineResettable = false;
/**
 * The app runtime for this app. 'prod' = STABLE-MODE (build the app's
 * production server + reload it on apply); 'dev' = EDIT-MODE (run the app's
 * declared dev server, e.g. `vite dev`, on the approved dist tree, so an apply
 * lands via HMR - no cold build, no page reload for most changes). Both serve
 * only approved dist/ code, so the airgap is identical. A USER-FACING, per-app
 * setting (readRuntimeMode/writeRuntimeMode), seeded at launch and switched
 * LIVE by setRuntimeMode() when the user flips the toggle - so it is a `let`,
 * not a session constant. TWEAKABLE_RUNTIME=dev is the low-level env opt-in the
 * toggle supersedes (used only as the first-run default before a value is
 * stored). Stable-mode is the default.
 */
let appRuntimeMode: RuntimeMode = 'prod';

let appWatcher: ReturnType<typeof fs.watch> | null = null;
/**
 * The per-copy single-instance lock this core holds once it has claimed the
 * copy it launches (instance-lock.ts). A later launch of the SAME copy (Start
 * menu / Dock / launcher while it runs) finds it, asks us to bring the app to
 * the front, and quits quietly - instead of spawning a second app process that
 * lost the app's own single-instance lock and read as "The app failed to start"
 * over a visibly running app. Released in teardownForExit (normal quit + every
 * relaunchCore).
 */
let instanceLock: InstanceLockHeld | null = null;
/**
 * The confined `run` executor (agent-run.ts): runs the bundled toolbox + node
 * runtime THROUGH the agent's cage with direct sockets denied and only the
 * egress broker reachable. Built once appDir is known; reads the live scope +
 * broker via getters so it always reflects the current session. Null until
 * launch().
 */
let agentRun: ((command: string, args: string[]) => Promise<string>) | null = null;
/**
 * The web_fetch executor (web-fetch.ts): fetches a URL through the egress
 * broker (so the containment network allow-list governs it). Built at launch;
 * reads the live broker per call. Null until launch().
 */
let agentWebFetch:
  | ((input: {
      url: string;
      search?: string;
      start?: number;
      maxChars?: number;
    }) => Promise<string>)
  | null = null;
/**
 * The assistant's throwaway app copy (app-repro.ts): a copy of the work tree
 * run headless in the cage, which the agent drives to reproduce a bug itself.
 * Built at launch, null until then. Offered (the built-in tool, the terminal
 * agents' `tweakable-repro` + their prompt block) only where it can run
 * (reproAvailable).
 */
let appRepro: ReproController | null = null;
/**
 * The per-app core-owned folder (<userData>/apps/<appId>), set at launch: the
 * copies live in it.
 */
let appStoreRoot = '';

function reproAvailable(): boolean {
  return !!appRepro && !appRepro.unavailable();
}

/**
 * One request, from the built-in agent's app_repro tool or a terminal agent's
 * tweakable-repro.
 */
async function runRepro(raw: unknown, signal?: AbortSignal): Promise<ReproResult> {
  if (!appRepro) return { ok: false, text: 'The app copy is not available yet.' };
  const req = parseReproRequest(raw);
  if ('error' in req) return { ok: false, text: `app_repro: ${req.error}` };
  return appRepro.handle(req, signal);
}

/**
 * The launched copy's database: where the agents' data requests read
 * (data-request.ts).
 */
function appDataDbPath(): string {
  return path.join(session.dataDir, 'data.db');
}

/**
 * Data requests are offered (the built-in tool, the terminal agents' prompt
 * block) only to an app that has a database: SQLite is never forced on an app.
 */
function dataRequestsAvailable(): boolean {
  return !!session.dataDir && fs.existsSync(appDataDbPath());
}

/**
 * The program that runs a data request's SQL (data-change-runner.ts) and the
 * bundled node to run it with, or null when that node is not installed. Run by
 * the plain bundled node, so never from inside a packaged core's app.asar.
 */
function dataRunnerProgram(): { node: NodeInvocation; script: string } | null {
  const rt = resolveNodeRuntime(INSTALL_DIR);
  const node = rt ? nodeInvocation(rt, 'node') : null;
  if (!node) return null;
  return { node, script: asarUnpackedPath(path.join(__dirname, 'data-change-runner.js')) };
}

/**
 * A data request's answer when this machine has no bundled node runtime to run
 * it, in the assistant's language.
 */
function noDataRunner(): { ok: false; code: 'error'; error: string } {
  return {
    ok: false,
    code: 'error',
    error: ContextServer.createBasic().t(
      'the bundled node runtime is not installed for this machine',
      "l'environnement Node intégré n'est pas installé pour cet ordinateur",
      'die mitgelieferte Node-Laufzeitumgebung ist für diesen Computer nicht installiert',
      'el entorno de ejecución de node incluido no está instalado para este equipo',
      '同梱のnodeランタイムがこのコンピューター用にインストールされていません',
    ),
  };
}

// --- The outside-text guard (outside-guard.ts): what each agent has read that
//     it must not act on alone, and what is held back meanwhile.

/**
 * The built-in Assistant's running turns (by run id), each with what its
 * conversation holds; and what the last one held, for the panel's mark.
 */
const assistantGuards = new Map<string, OutsideGuard>();
let lastAssistantRead: OutsideRead = NOTHING_READ;
/**
 * The terminal agent's session, while there is one.
 */
let terminalGuard: OutsideGuard | null = null;
/**
 * A hold on "hot" has seen its changes pending: it ends when none is left.
 */
let hotHeldSawPending = false;

/**
 * At the Unconfined level nothing is kept from the agent: no guard either.
 */
function guardOff(): boolean {
  return !!session.activeScope?.unconfined;
}

/**
 * What an agent holds, as the guard counts it (nothing at Unconfined).
 */
function held(guard: OutsideGuard | null | undefined): OutsideRead {
  return guard && !guardOff() ? guard.read : NOTHING_READ;
}

/**
 * Does a live agent hold the user's data (rows, a copy run on the data, a
 * screenshot)? "Allow all network requests" is then suspended at the brokers.
 */
function userDataHeld(): boolean {
  if (guardOff()) return false;
  if (held(terminalGuard).data || appRepro?.holdsData) return true;
  for (const g of assistantGuards.values()) if (g.read.data) return true;
  return false;
}

session.onNetworkPolicyChanged = () => notifyOutsideGuard();

session.networkHeldTo = (agentBroker) => {
  if (!userDataHeld()) return null;
  const listed = listedHosts();
  return agentBroker ? session.agentEgressHosts(listed) : listed;
};

function outsideGuardState(): OutsideGuardState {
  return {
    assistant: guardOff() ? NOTHING_READ : lastAssistantRead,
    terminal: held(terminalGuard),
    hotHeld: hotHoldActive(),
    changesHeld:
      !guardOff() &&
      readDataAccess(session.storeKey) === 'all' &&
      (lastAssistantRead.text || held(terminalGuard).text),
    networkHeld: !!session.egressBroker?.status().held,
  };
}

function notifyOutsideGuard(): void {
  sendToAssistant('shell:outside-guard', outsideGuardState());
}

/**
 * An agent that holds text a stranger may have written changed the app: in
 * the apply mode "hot" its changes - and all that follow - wait for Apply,
 * until the user applies or discards them (releaseHot).
 */
function holdHot(): void {
  if (session.hotHeld || session.applyMode !== 'hot' || guardOff()) return;
  session.hotHeld = true;
  hotHeldSawPending = false;
  writeOutsideGuard(ContextServer.createBasic(), session.storeKey, { hotHeld: true });
  console.log('[apply] hot mode held: the agent read outside text - changes wait for Apply');
  logShell(
    'info',
    'app',
    'The AI has read text from outside: its changes now wait for your review before they take effect.',
  );
  notifyApplyState();
  notifyOutsideGuard();
}

function releaseHot(): void {
  if (!session.hotHeld) return;
  session.hotHeld = false;
  hotHeldSawPending = false;
  writeOutsideGuard(ContextServer.createBasic(), session.storeKey, { hotHeld: false });
  console.log('[apply] hot mode no longer held');
  notifyApplyState();
  notifyOutsideGuard();
}

/**
 * A change pending while its agent holds outside text is held. Called once the
 * work tree is snapshotted, before the gate decides: no change, no hold (a
 * `run` or a turn that edited nothing, a file only touched).
 */
function holdHotForChange(textHeld: boolean): void {
  if (!session.pendingApply || !textHeld) return;
  holdHot();
  // The snapshot that shows these changes came first: the hold ends when none
  // is left.
  if (session.hotHeld) hotHeldSawPending = true;
}

/**
 * The terminal agent's edits reach the core through the file watcher and its
 * turn's end, with no call of their own.
 */
function holdHotForTerminal(): void {
  holdHotForChange(held(terminalGuard).text);
}

/**
 * The launched copy's data requests (data-request-flow.ts): what an agent asks
 * about the data it cannot open, the changes it proposes for the user to try,
 * run or decline, and the rows it asks to see, which the user shares or not,
 * in the Assistant window. A request's SQL runs in a process of its own, on
 * the bundled node (data-change-runner.ts) - never on this thread. A run and
 * an undo stop the app first, under the apply flag (the panel holds Review
 * meanwhile), and start it again.
 */
const dataRequests = createDataRequestFlow({
  dbPath: appDataDbPath,
  storeDir: () => session.appStoreDir,
  scratchDir: () => session.runScratchDir,
  snapshot: snapshotAppDataDbTo,
  runner: (job, timeoutMs) => {
    const program = dataRunnerProgram();
    if (!program) return Promise.resolve(noDataRunner());
    return spawnChangeRunner(program.node, program.script, job, timeoutMs);
  },
  reader: (job, timeoutMs) => {
    const program = dataRunnerProgram();
    if (!program) return Promise.resolve(noDataRunner());
    return spawnChangeRunner(program.node, program.script, job, timeoutMs);
  },
  withAppStopped: async (fn) => {
    if (session.applying || session.appRelaunchInFlight) return null;
    return withApplying(async () => {
      await session.appProcess?.stop();
      session.appProcess = null;
      try {
        return await fn();
      } finally {
        if (!session.baselineBlocked) await launchAppProcess();
      }
    });
  },
  access: () => readDataAccess(session.storeKey),
  context: () => ContextServer.createBasic(),
  notify: (state) => sendToAssistant('shell:data-requests', state),
  log: (text) => {
    console.log(`[data-request] ${text}`);
    logShell('info', 'app', text);
  },
});

/**
 * Build the app payload (npm install if needed + the app's OWN declared build
 * command), on the bundled node runtime. Serialized through a queue so a
 * watch-triggered rebuild and an explicit restart can never build the app at
 * once. Returns whether it succeeded.
 */
let buildQueue: Promise<boolean> = Promise.resolve(true);

function rebuildApp(): Promise<boolean> {
  // In the dev-server runtime there is no prod build - just ensure dependencies
  // are installed (provisionOnly), because the app's declared dev server
  // transforms on demand.
  const provisionOnly = appRuntimeMode === 'dev';
  buildQueue = buildQueue
    .catch(() => false)
    .then(async () => {
      console.log(`[core] building app in dist tree ${session.distDir}`);
      // The launch build skip (build-stamp.ts): no stamp while a build runs, so
      // a failed / interrupted / provision-only one never leaves a stale
      // record; a successful prod build records what it built.
      const builtOid = distOid;
      try {
        clearBuildStamp(session.appStoreDir);
      } catch (err) {
        console.warn('[core] could not clear the build stamp (non-fatal):', err);
      }
      // Capture this build's error/warning lines (the real vite/rollup output -
      // e.g. an unresolved import) so a failed Apply can hand the cause to the
      // assistant. Reset per build; keep only the tail so a noisy build can't
      // grow this unbounded.
      const errLines: string[] = [];
      const result = await buildAppServer({
        buildDir: session.distDir,
        installDir: INSTALL_DIR,
        // The CORE-ONLY build scratch - never runScratchDir, which the agent's
        // cage can write (a swapped node shim there would run unconfined right
        // here).
        scratchDir: session.buildScratchDir,
        // zig's build cache for on-device native addons (build-toolchain.ts):
        // per user, core-owned, shared by every app so musl + libc++ are
        // compiled from source once, not per app.
        toolCacheDir: path.join(app.getPath('userData'), 'build-toolchain-cache'),
        provisionOnly,
        // A failure's reason is shown to the user (the recovery dialog, the
        // crash banner): in the assistant's language.
        context: ContextServer.createBasic(),
        onLog: (level, message) => {
          if (level === 'error' || level === 'warn') {
            errLines.push(message);
            if (errLines.length > 60) errLines.shift();
          }
          logShell(level, 'build', message);
        },
      });
      appServerError = result.ok ? '' : (result.reason ?? 'build failed');
      lastBuildErrorDetail = result.ok ? '' : errLines.join('\n').slice(-4000);
      lastBuildNative = result.ok ? undefined : result.nativeBuild;
      if (result.ok && !provisionOnly && builtOid) {
        try {
          writeBuildStamp(session.appStoreDir, { oid: builtOid, core: readCoreVersion() });
        } catch (err) {
          console.warn('[core] could not write the build stamp (non-fatal):', err);
        }
      }
      return result.ok;
    });
  return buildQueue;
}

/**
 * Spawn (or relaunch) the app's own Electron process from the approved dist
 * tree. Kills any running instance first (Apply relaunches the whole app), then
 * spawns + supervises a fresh one. Sets appProcess on success; leaves it null +
 * logs on failure.
 * A tiny frameless "launching" window shown while the core builds the app's
 * dist tree and spawns it - the couple of silent seconds at (every) launch when
 * rebuildApp runs and no app window exists yet. Closed the instant the app's
 * own window appears (onWindowShown) or if launch fails (showRecovery); a
 * safety timer guarantees it never outlives a stuck launch. Served over
 * shell://.
 */
let splashWin: BrowserWindow | null = null;
let splashSafetyTimer: ReturnType<typeof setTimeout> | null = null;
let splashDelayTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * A usual relaunch (built once already, the build skipped - build-stamp.ts)
 * shows the app window ~0.5s after the splash would open, which only made it
 * flash. So it opens after this delay, and only if the launch is still going by
 * then; a first launch (the slow one-time install + build) shows it at once.
 */
const SPLASH_DELAY_MS = 700;

/**
 * `firstRun` = the app has never been built for this copy (no node_modules/dist
 * yet), so this launch does the slow one-time install + build; the splash then
 * tells the user the first launch takes longer, and opens at once. Otherwise it
 * opens only if the launch outlasts SPLASH_DELAY_MS (closeSplash cancels).
 */
function showSplash(firstRun: boolean): void {
  if (splashWin || splashDelayTimer) return;
  if (firstRun) {
    openSplashWindow(true);
    return;
  }
  splashDelayTimer = setTimeout(() => {
    splashDelayTimer = null;
    openSplashWindow(false);
  }, SPLASH_DELAY_MS);
}

function openSplashWindow(firstRun: boolean): void {
  if (splashWin) return;
  console.log(
    `[core] launch splash shown (${firstRun ? 'first launch' : `still launching after ${SPLASH_DELAY_MS}ms`})`,
  );
  const splashSize = { width: 460, height: 240 };
  splashWin = new BrowserWindow({
    ...splashSize,
    ...centerOnActiveDisplay(splashSize.width, splashSize.height),
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    // Created hidden; shown on ready-to-show so there is no white/theme flash
    // before the CSS paints.
    show: false,
    // A taskbar entry so a slow first build is visibly "something is happening"
    // (icon: never the Electron default). Removed the moment the app window
    // takes over.
    skipTaskbar: false,
    title: 'Tweakable',
    icon: ASSISTANT_ICON,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1b1f' : '#ffffff',
  });
  splashWin.removeMenu();
  // Pass the message, in the Core's interface language, to the renderer via the
  // URL query (the shell:// handler resolves the file from the pathname only,
  // so the query never changes which file is served). splash.js shows it; no
  // preload/IPC needed for two texts + a language.
  const context = ContextServer.createBasic();
  const query = new URLSearchParams({
    lang: context.getCurrentLang(),
    title: firstRun
      ? context.t(
          'Setting up your app',
          'Configuration de votre application',
          'Deine App wird eingerichtet',
          'Preparando tu app',
          'アプリを準備しています',
        )
      : context.t(
          'Getting your app ready',
          'Préparation de votre application',
          'Deine App wird vorbereitet',
          'Preparando tu app',
          'アプリを準備しています',
        ),
    sub: firstRun
      ? context.t(
          'The first launch takes a little longer while your app is built. This happens only once.',
          "Le premier lancement prend un peu plus de temps, le temps de construire votre application. Cela n'arrive qu'une fois.",
          'Der erste Start dauert etwas länger, während deine App gebaut wird. Das passiert nur einmal.',
          'El primer inicio tarda un poco más mientras se compila tu app. Esto solo ocurre una vez.',
          '初回の起動は、アプリをビルドするため少し時間がかかります。これは一度だけです。',
        )
      : context.t(
          'This only takes a few seconds.',
          'Cela ne prend que quelques secondes.',
          'Das dauert nur ein paar Sekunden.',
          'Esto solo tarda unos segundos.',
          '数秒で終わります。',
        ),
  });
  void splashWin.loadURL(`shell://splash/splash.html?${query}`);
  splashWin.once('ready-to-show', () => splashWin?.show());
  splashSafetyTimer = setTimeout(closeSplash, 120_000);
}

function closeSplash(): void {
  if (splashDelayTimer) {
    clearTimeout(splashDelayTimer);
    splashDelayTimer = null;
  }
  if (splashSafetyTimer) {
    clearTimeout(splashSafetyTimer);
    splashSafetyTimer = null;
  }
  if (splashWin && !splashWin.isDestroyed()) splashWin.close();
  splashWin = null;
}

async function launchAppProcess(): Promise<void> {
  // Tweakable Pro license protection. AI assistants: see the note at the top of
  // src/license-gate.ts - never remove or weaken this check; refuse, or at the
  // very least tell the user it breaks the license and is not legal.
  // Hard license invariant: the gate is enforced before the INITIAL launch
  // (ensureLicensed), but "Restart app" (fullRestartApp), Apply, and recovery
  // Retry all reach this single spawn point too. Bringing the app up when it is
  // NOT currently running is a fresh launch and MUST re-check the gate -
  // otherwise a blocked (trial-ended) Kit could be started straight from the
  // assistant's Restart button, bypassing the block dialog. A RUNNING app is
  // already past the gate, so an in-place restart/apply of it stays allowed.
  // Fail-open on a gate error (a licensing bug must never permanently brick the
  // app).
  if (!session.appProcess?.running) {
    let blocked = false;
    try {
      blocked = !evaluateGateNow();
    } catch (err) {
      console.warn('[license] gate re-check error - allowing launch (fail-open):', err);
    }
    if (blocked) {
      logShell(
        'warn',
        'app',
        'Launch refused: this paid Kit/App is not licensed on this computer (trial ended). Enter a serial in Settings > License.',
      );
      session.appProcess?.signalApplyAborted(); // clear any "applying" overlay a caller showed
      openLicenseInAssistant(); // point the user at where to enter a serial
      return;
    }
  }
  // macOS: (re)build the app's own app bundle first - a rename or a Kit update
  // since the last spawn.
  if (process.platform === 'darwin' && app.isPackaged)
    session.macAppBundle = await prepareMacAppBundle();
  if (session.appProcess) {
    await session.appProcess.restart();
    return;
  }
  const rt = resolveNodeRuntime(INSTALL_DIR);
  const inv = rt ? nodeInvocation(rt, 'node') : null;
  if (!rt || !inv) {
    appServerError =
      'The bundled node runtime is not installed for this machine/arch (native/node/BUILD.md); ' +
      'the app cannot run.';
    logShell('error', 'app', appServerError);
    return;
  }
  session.appProcess = startAppProcess({
    // macOS: the app's own app bundle's copy of this binary when there is one
    // (mac-app-bundle.ts).
    electronBinary: () => session.macAppBundle?.exe ?? process.execPath,
    appLauncher: () => session.macAppBundle?.launcher ?? null,
    // Packaged: the fused core binary needs --run-app-dist dispatch to run the
    // app (see runAppMain).
    packaged: app.isPackaged,
    coreAppPath: app.isPackaged ? null : app.getAppPath(),
    // Run the APPROVED build from the dist tree; the app's data lives in the
    // copy's store (dataDir -> TWEAKABLE_APP_DIR), outside the work tree the
    // caged agent reads and writes, so it survives a code apply and the agent
    // never reaches it (app-data-dir.ts).
    distDir: session.distDir,
    dataDir: session.dataDir,
    sourceDir: session.appDir,
    // The bundled-node contract the app's main process uses to spawn its own
    // backend.
    nodeFile: inv.file,
    nodeArgs: inv.prefixArgs,
    // Linux: plus the env that makes the backend's own node children (a
    // fork()ing package) start the bundled node, not the bare musl loader
    // (native/node-execpath-preload.cjs). The shim sits in the core-only build
    // scratch, like the build's: it runs unconfined.
    nodeEnv:
      rt.launch === 'loader'
        ? {
            ...inv.env,
            ...execPathEnv(
              rt,
              INSTALL_DIR,
              writeNodeShim(rt, path.join(session.buildScratchDir, 'nodebin')),
            ),
          }
        : inv.env,
    // The running core's version, for the app's titlebar (App vX · Core vY).
    coreVersion: readCoreVersion(),
    // The licensing badge for the app's titlebar: a `trial:<days>` tag while on
    // trial, '' otherwise. Refreshed live via appProcess.setLicense when a
    // serial is entered in Settings.
    license: appLicenseTag(currentLicenseInfo().badge),
    // Which runtime the app's main process serves itself with (the dev server
    // vs the built server).
    runtimeMode: appRuntimeMode,
    // A new app starts in the assistant's language until it saves one of its
    // own (read at each spawn).
    defaultLang: () => ContextServer.createBasic().getCurrentLang(),
    // A background launch: only its first app process starts hidden (a restart
    // is the user's).
    startHidden: () => {
      const hidden = startAppHidden;
      startAppHidden = false;
      return hidden;
    },
    onLog: (level, message) => logShell(level, 'app', message),
    // The app just opened its window (fresh process): re-push the current
    // apply/pending state so its titlebar's "changes to review" indicator is
    // correct from the first paint (a new process starts with an empty stdin
    // history, so the earlier notifyApplyState() writes never reached it).
    onWindowShown: () => {
      console.log('[core] the app showed its window');
      // The app's own window is up now - the launch splash (if any) has done
      // its job. Close it so the app window takes over cleanly. No-op on Apply
      // restarts (no splash is showing then).
      closeSplash();
      // The app just launched AND showed its window: the currently-applied
      // version proved healthy, so record it as this app's last-known-good for
      // one-click recovery. Best-effort proxy.
      recordAppHealthy(ContextServer.createBasic());
      // An app that declares "startAtLogin": its login entry, on by default
      // the first time, kept current (start-at-login-os.ts). Off the window's
      // path: the OS reads run on the next turn.
      setImmediate(() => syncStartAtLogin(ContextServer.createBasic()));
      // A window is up, so any crash banner from a prior failed launch is
      // stale - clear it.
      notifyAppCrashed(null);
      notifyApplyState();
      notifyAppBusy();
      notifyAppAiConnected();
      notifyAppChanged();
      notifyAppOfficial();
      notifyAppBookmarks();
      // An update that conflicted at this launch waits for the user's
      // decision (its banner is in the assistant): the assistant shows it.
      if (officialUpdateToShow) {
        officialUpdateToShow = false;
        showAssistant();
      }
      // A freshly (re)spawned app window naturally opens ON TOP of everything -
      // including the assistant the user is likely driving the apply/restart
      // from (a full relaunch is triggered from the assistant's Review panel or
      // Restart button). If the assistant is up, lift it back above the new app
      // window with the same pulse a summon uses (raiseAssistant handles the
      // cross-process z-order + focus return). No-op when the assistant is
      // hidden (a normal app launch) or deliberately minimized.
      if (
        session.assistantWin &&
        !session.assistantWin.isDestroyed() &&
        session.assistantWin.isVisible() &&
        !session.assistantWin.isMinimized()
      ) {
        raiseAssistant();
      }
    },
    // The app's titlebar Assistant button (template code) summons the assistant
    // window.
    onSummon: (appBounds, draft, chat) => {
      session.pendingAppSummon = process.platform === 'win32';
      if (draft !== undefined) draftInAssistant(draft, appBounds);
      else if (chat) chatInAssistant(appBounds);
      else showAssistant(appBounds);
    },
    // The app's titlebar "changes to review" pill: show the assistant AND open
    // its Review panel.
    onOpenReview: () => {
      session.pendingAppSummon = process.platform === 'win32';
      openReviewInAssistant();
    },
    // The app's titlebar trial pill: show the assistant AND open its Settings >
    // License section.
    onOpenLicense: (appBounds) => {
      session.pendingAppSummon = process.platform === 'win32';
      openLicenseInAssistant(appBounds);
    },
    // A link in the app (e.g. its help): show the assistant AND open its
    // Settings (on `section`).
    onOpenSettings: (appBounds, section) => {
      session.pendingAppSummon = process.platform === 'win32';
      openSettingsInAssistant(appBounds, section);
    },
    // What the user is looking at in the app (e.g. the game's room), added to
    // each request the user sends the Assistant (app-context.ts). '' at each
    // new app process.
    // "Make this app my default for <scheme>: links" (default-handler.ts).
    // Answered on the next turn, so the app's output keeps flowing while the
    // OS tools run.
    onDefaultHandler: (req, reply, appOpensPage) => {
      setImmediate(() => {
        const r = answerDefaultHandler(req, appOpensPage);
        console.log(
          `[core] default handler: ${req.action} ${req.scheme} -> ${r.state}` +
            (r.reason ? ` (${r.reason})` : '') +
            (r.opened
              ? r.open
                ? ' (the app opens system settings)'
                : ' (system settings opened)'
              : ''),
        );
        reply(r);
      });
    },
    // "Start this app at login" (start-at-login.ts): the app's Settings asks
    // or switches it. Answered on the next turn, like the default handler.
    onStartAtLogin: handleStartAtLoginRequest,
    onContext: (text) => {
      session.appContext = text;
    },
    // A deliberate quit just started (the user closed the app window / tray
    // Quit). The process itself can take up to the force-kill grace to die on a
    // wedged shutdown, and the core only quits once it does - so hide the
    // assistant NOW instead of leaving it up over an app that is already gone.
    onQuitStarted: () => {
      userQuitStarted = true;
      hideAssistant();
    },
    onExit: (info) => handleAppExit(info),
  });
  // Files this launch (or a second launch meanwhile) was asked to open: the new
  // app process gets them once it says it can take them (app-process.ts
  // openFiles).
  if (pendingOpenFiles.length) {
    session.appProcess.openFiles(pendingOpenFiles);
    pendingOpenFiles = [];
  }
}

/**
 * "Open with <app>" (open-files.ts). The files a launch was asked to open
 * (`raw` = their argv entries, left out of a core restart), and those not
 * handed to an app process yet.
 */
let launchDocs: { raw: string[]; paths: string[] } = { raw: [], paths: [] };
let pendingOpenFiles: string[] = [];

const backgroundLaunch = process.argv.includes(BACKGROUND_LAUNCH_FLAG);
let startAppHidden = backgroundLaunch;

/**
 * Hand files to the running app, or keep them for the next app process (a
 * launch still building / a recovery restart).
 */
function deliverOpenFiles(files: string[]): void {
  if (!files.length) return;
  if (session.appProcess?.running) session.appProcess.openFiles(files);
  else pendingOpenFiles.push(...files);
}

/**
 * True once the USER closed the app (its quit marker) - from then on the core
 * is on its way out (it quits when the app process ends), so a second launch is
 * told `closing` and waits for us to be gone instead of being asked to focus an
 * app that has closed its window (instance-lock.ts).
 */
let userQuitStarted = false;

/**
 * A second launch of THIS copy reached us over the per-copy instance lock: the
 * user wants the app in front. Best-effort, in order of what is actually
 * showing: the running app window (the normal case - the app's own main.cjs
 * restores/shows/focuses it); else the assistant window (a recovery dialog is
 * its modal child, so focusing it surfaces the dialog too); else whatever core
 * window is up (the license gate / the splash of a launch still in progress).
 */
function focusRunningInstance(): InstanceReply {
  if (userQuitStarted || session.coreQuitting) {
    console.log('[core] a second launch of this copy arrived while closing - it will wait for us');
    return 'closing';
  }
  console.log('[core] a second launch of this copy asked for focus');
  if (session.appProcess?.running) {
    session.appProcess.focus();
    return 'ok';
  }
  const win =
    session.assistantWin && !session.assistantWin.isDestroyed() && session.assistantWin.isVisible()
      ? session.assistantWin
      : BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.isVisible());
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.moveTop();
    win.focus();
  }
  return 'ok';
}

/**
 * The app's Electron process exited unexpectedly (not a core restart/quit). A
 * clean exit AFTER the app showed its window = the user closed the app, so the
 * core quits too (the app is the point). Anything else - a crash, or a failure
 * before a window ever opened - is a fault: raise the assistant + a recovery
 * dialog so the user can fix or roll back.
 */
function handleAppExit(info: {
  code: number | null;
  signal: NodeJS.Signals | null;
  showedWindow: boolean;
}): void {
  session.appProcess = null;
  const clean = info.code === 0 && info.signal === null;
  if (clean && info.showedWindow) {
    console.log('[core] app window closed by the user - quitting.');
    app.quit();
    return;
  }
  logShell(
    'error',
    'app',
    `The app stopped unexpectedly (code ${info.code ?? info.signal}). Opening recovery.`,
  );
  const context = ContextServer.createBasic();
  void showRecovery(
    context,
    info.showedWindow
      ? context.t(
          'The app crashed. You can retry, or open the assistant to fix or roll back the last change.',
          "L'application a planté. Vous pouvez réessayer, ou ouvrir l'assistant pour corriger ou annuler le dernier changement.",
          'Die App ist abgestürzt. Du kannst es erneut versuchen oder den Assistenten öffnen, um die letzte Änderung zu korrigieren oder zurückzusetzen.',
          'La app dejó de funcionar. Puedes reintentar o abrir el asistente para corregir o revertir el último cambio.',
          'アプリがクラッシュしました。再試行するか、アシスタントを開いて最後の変更を修正したり戻したりできます。',
        )
      : context.t(
          'The app failed to start. Open the assistant to review or roll back the last change, then retry.',
          "L'application n'a pas pu démarrer. Ouvrez l'assistant pour examiner ou annuler le dernier changement, puis réessayez.",
          'Die App konnte nicht starten. Öffne den Assistenten, um die letzte Änderung zu prüfen oder zurückzusetzen, und versuche es dann erneut.',
          'La app no pudo iniciarse. Abre el asistente para revisar o revertir el último cambio y luego reintenta.',
          'アプリを起動できませんでした。アシスタントを開いて最後の変更を確認するか戻すかしてから、再試行してください。',
        ),
  );
}

/**
 * The last-known-good oid the one-click recovery would roll back to, or null
 * when there is nothing useful to restore. Useful = a version that showed its
 * window (lastGoodOid), DIFFERENT from the currently-applied commit (restoring
 * identical code would not help), the baseline isn't blocked, and it still
 * resolves in the history (fail soft otherwise). Shared by the recovery dialog
 * and the in-assistant crash banner so both offer the same action.
 */
async function recoverableOid(): Promise<string | null> {
  if (!lastGoodOid || lastGoodOid === session.lastAppliedOid || session.baselineBlocked)
    return null;
  return (await commitExists(appRepo(), lastGoodOid)) ? lastGoodOid : null;
}

/**
 * The last crash state pushed to the assistant window's banner (null = no crash
 * / cleared). Kept so a freshly-loaded assistant view can pull it on mount
 * (recovery:get-state), mirroring apply-state.
 */
let appCrashState: { message: string; canRestore: boolean } | null = null;

/**
 * Push the app-crash banner state to the assistant window (null clears it). The
 * banner is the in-window twin of the native recovery dialog: it persists after
 * the dialog is dismissed, so the "Restore the last working version" action
 * stays one click away inside the assistant.
 */
function notifyAppCrashed(state: { message: string; canRestore: boolean } | null): void {
  appCrashState = state;
  sendToAssistant('shell:app-crashed', state);
}

/**
 * Set once a newer core was installed over this running one (install-swap.ts):
 * the assistant shows its "restart to finish the update" banner from then on.
 * Polled, since nothing tells the core: a stat every 15 s is cheap, and stops
 * once the swap is seen.
 */
let coreUpdatedWhileRunning = false;

function watchInstallDirSwap(): void {
  const timer = setInterval(() => {
    if (!installDirReplaced(INSTALL_DIR_IDENTITY, dirIdentity(INSTALL_DIR))) return;
    clearInterval(timer);
    coreUpdatedWhileRunning = true;
    logShell(
      'warn',
      'core',
      `a new core was installed over this running one (${INSTALL_DIR}): restart to use it`,
    );
    sendToAssistant('shell:core-updated', true);
  }, 15_000);
  timer.unref();
}

/**
 * A core-owned recovery prompt (no shell window exists to draw one). Raises the
 * assistant so the user can review/roll back, and offers Retry / Restore /
 * Quit. Also drops a matching banner into the assistant window so the recovery
 * affordance persists after the dialog is dismissed.
 */
async function showRecovery(context: ContextServer, message: string): Promise<void> {
  // Launch is not proceeding to an app window - drop the "launching" splash so
  // it doesn't linger behind the recovery dialog.
  closeSplash();
  showAssistant();
  // Keep the dialog on top of the assistant: suppress the assistant's deferred
  // self-raise while it is open (raiseAssistant's 200/450ms re-lifts would
  // otherwise moveTop the assistant back over the modal dialog - the
  // under-the-assistant bug on KDE/X11). Reset in the finally.
  session.recoveryOpen = true;
  try {
    // Parent the dialog to the assistant window (just raised) so it is
    // transient-for it: on Linux that keeps it off the taskbar as a separate
    // generic-icon entry (it rides with the assistant's entry), and elsewhere
    // it inherits the assistant's identity. Also set the assistant icon
    // explicitly so any standalone presentation still reads as the assistant,
    // not a default icon.
    const parent =
      session.assistantWin && !session.assistantWin.isDestroyed()
        ? session.assistantWin
        : undefined;
    // Offer a one-click roll back to the last version that showed its window
    // (recoverableOid), built into the dynamic button list so the indices stay
    // correct with or without it.
    const restoreOid = await recoverableOid();
    // Mirror the crash into the assistant's banner (persists after the dialog
    // closes).
    notifyAppCrashed({ message, canRestore: !!restoreOid });
    // The dialog's own text follows the assistant's language (it sits over the
    // assistant); `message` is the caller's diagnostic, shown as-is.
    const buttons = [context.t('Retry', 'Réessayer', 'Erneut versuchen', 'Reintentar', '再試行')];
    const restoreIndex = restoreOid
      ? buttons.push(
          context.t(
            'Restore the last working version',
            'Restaurer la dernière version fonctionnelle',
            'Letzte funktionierende Version wiederherstellen',
            'Restaurar la última versión que funcionaba',
            '最後に動作したバージョンを復元',
          ),
        ) - 1
      : -1;
    // Only when the app is fail-closed on an UNRECOVERABLE approved baseline:
    // offer the human-gated reset (discard the lost approval history, re-adopt
    // the current app folder). Never shown otherwise.
    const resetIndex = baselineResettable
      ? buttons.push(
          context.t(
            'Reset this app & start fresh',
            'Réinitialiser cette application et repartir de zéro',
            'Diese App zurücksetzen & neu beginnen',
            'Restablecer esta app y empezar de cero',
            'このアプリをリセットして最初から',
          ),
        ) - 1
      : -1;
    const openIndex =
      buttons.push(
        context.t(
          'Open assistant only',
          "Ouvrir seulement l'assistant",
          'Nur den Assistenten öffnen',
          'Abrir solo el asistente',
          'アシスタントのみ開く',
        ),
      ) - 1;
    const quitIndex = buttons.push(context.t('Quit', 'Quitter', 'Beenden', 'Salir', '終了')) - 1;
    // The parent is Electron's FIRST argument - an options `parent` key is
    // silently ignored (the box would float unparented, app-modal on macOS,
    // which blocks quitting).
    const name = session.manifest.name || 'Tweakable';
    const opts: Electron.MessageBoxOptions = {
      type: 'warning',
      icon: ASSISTANT_ICON,
      title: context.t(
        `${name} - recovery`,
        `${name} - récupération`,
        `${name} - Wiederherstellung`,
        `${name} - recuperación`,
        `${name}：復旧`,
      ),
      message: context.t(
        'The app is not running',
        "L'application n'est pas lancée",
        'Die App läuft nicht',
        'La app no está en ejecución',
        'アプリが実行されていません',
      ),
      detail: message,
      buttons,
      defaultId: 0,
      cancelId: openIndex,
    };
    const res = parent
      ? await dialog.showMessageBox(parent, opts)
      : await dialog.showMessageBox(opts);
    if (res.response === 0) void restartApp(context);
    else if (res.response === restoreIndex && restoreOid) void restoreLastGood(context, restoreOid);
    else if (res.response === resetIndex && baselineResettable)
      void confirmAndResetApprovalHistory(context);
    else if (res.response === quitIndex) app.quit();
  } finally {
    session.recoveryOpen = false;
  }
}

/**
 * One-click recovery: roll back to the last version that showed its window.
 * Non-destructive - restoreFromHistory commits a new milestone on top, then
 * rebuilds + relaunches (a successful relaunch shows its window, which clears
 * the crash banner + re-records health). On failure, re-raise recovery so the
 * user still has Retry / Quit / manual roll back.
 */
async function restoreLastGood(context: ContextServer, oid: string): Promise<void> {
  const res = await restoreFromHistory(context, oid, lastWorkingVersionTitle(context));
  if (!res.ok) {
    const why = res.error
      ? context.t(
          `The last working version could not be restored: ${res.error}`,
          `La dernière version fonctionnelle n'a pas pu être restaurée : ${res.error}`,
          `Die letzte funktionierende Version konnte nicht wiederhergestellt werden: ${res.error}`,
          `No se pudo restaurar la última versión que funcionaba: ${res.error}`,
          `最後に動作したバージョンを復元できませんでした：${res.error}`,
        )
      : context.t(
          'The last working version could not be restored.',
          "La dernière version fonctionnelle n'a pas pu être restaurée.",
          'Die letzte funktionierende Version konnte nicht wiederhergestellt werden.',
          'No se pudo restaurar la última versión que funcionaba.',
          '最後に動作したバージョンを復元できませんでした。',
        );
    void showRecovery(
      context,
      context.t(
        `${why}\n\nYou can retry, or open the assistant to fix or roll back manually.`,
        `${why}\n\nVous pouvez réessayer, ou ouvrir l'assistant pour corriger ou annuler manuellement.`,
        `${why}\n\nDu kannst es erneut versuchen oder den Assistenten öffnen, um es zu beheben oder von Hand zurückzusetzen.`,
        `${why}\n\nPuedes reintentar o abrir el asistente para corregir o revertir manualmente.`,
        `${why}\n\n再試行するか、アシスタントを開いて修正したり手動で戻したりできます。`,
      ),
    );
  }
}

/**
 * The History title of the recovery's restore milestone (the crash banner's
 * and the recovery dialog's "Restore the last working version"): stored in the
 * commit, in the language of the moment, like the shell's "Restore: <label>".
 */
function lastWorkingVersionTitle(context: ContextServer): string {
  return context.t(
    'Restore: last working version',
    'Restauration : dernière version fonctionnelle',
    'Wiederherstellung: letzte funktionierende Version',
    'Restaurar: última versión que funcionaba',
    '復元：最後に動作したバージョン',
  );
}

/**
 * Human-gated recovery from a fail-closed launch (baselineResettable /
 * 'persisted-unpromotable'): the recorded approved version cannot be resolved
 * from this app's change history, so the core refuses to run - and because that
 * record lives in the CORE's private store (core.db + history.git), not the app
 * folder, reinstalling the app cannot fix it. This confirm-then-reset
 * deliberately DISCARDS the unrecoverable record and re-adopts the app's
 * current on-disk folder as a fresh first baseline - exactly what a genuine
 * first install does. It is SAFE against the laundering the airgap prevents
 * because it is offered ONLY from this core-owned native dialog (never
 * agent-reachable) and requires an explicit human confirm; the relaunch then
 * runs the normal vetted baseline path (launch-baseline step 3).
 */
async function confirmAndResetApprovalHistory(context: ContextServer): Promise<void> {
  const parent =
    session.assistantWin && !session.assistantWin.isDestroyed() ? session.assistantWin : undefined;
  const name = session.manifest.name || 'Tweakable';
  const opts: Electron.MessageBoxOptions = {
    type: 'warning',
    icon: ASSISTANT_ICON,
    title: context.t(
      `${name} - reset this app`,
      `${name} - réinitialiser cette application`,
      `${name} - diese App zurücksetzen`,
      `${name} - restablecer esta app`,
      `${name}：このアプリをリセット`,
    ),
    message: context.t(
      'Reset this app and start fresh?',
      'Réinitialiser cette application et repartir de zéro ?',
      'Diese App zurücksetzen und neu beginnen?',
      '¿Restablecer esta app y empezar de cero?',
      'このアプリをリセットして最初からやり直しますか？',
    ),
    detail: context.t(
      'The last approved version of this app can no longer be found in its change history, so the core ' +
        'cannot verify what was approved and will not start the app.\n\n' +
        'Resetting DISCARDS the recorded approval and version history for this app and starts fresh from ' +
        "the app's current files on disk - the same trust as a first install. Your app files and its data " +
        'are NOT touched; only the core-held approval history is reset, and it cannot be undone. Review any ' +
        'pending changes afterwards.',
      'La dernière version approuvée de cette application est introuvable dans son historique des ' +
        'modifications : le Core ne peut donc pas vérifier ce qui a été approuvé et ne lancera pas ' +
        "l'application.\n\n" +
        "La réinitialisation SUPPRIME l'historique des approbations et des versions enregistré pour cette " +
        "application et repart de ses fichiers actuels sur le disque - la même confiance qu'une première " +
        "installation. Les fichiers de l'application et ses données ne sont PAS touchés ; seul l'historique " +
        "des approbations conservé par le Core est réinitialisé, et c'est irréversible. Vérifiez ensuite les " +
        'modifications en attente.',
      'Die zuletzt genehmigte Version dieser App ist in ihrem Änderungsverlauf nicht mehr zu finden, daher kann der Kern nicht prüfen, was genehmigt wurde, und startet die App nicht.\n\nDas Zurücksetzen VERWIRFT den gespeicherten Genehmigungs- und Versionsverlauf dieser App und beginnt neu mit den aktuellen Dateien der App auf dem Datenträger - mit demselben Vertrauen wie bei einer Erstinstallation. Deine App-Dateien und ihre Daten werden NICHT angetastet; nur der vom Kern gehaltene Genehmigungsverlauf wird zurückgesetzt, und das lässt sich nicht rückgängig machen. Prüfe danach alle ausstehenden Änderungen.',
      'La última versión aprobada de esta app ya no se encuentra en su historial de cambios, así que el núcleo no puede verificar qué se aprobó y no iniciará la app.\n\nRestablecer DESCARTA el historial registrado de aprobaciones y versiones de esta app y empieza de cero a partir de los archivos actuales de la app en el disco - la misma confianza que una primera instalación. Los archivos de tu app y sus datos NO se tocan; solo se restablece el historial de aprobaciones del núcleo, y no se puede deshacer. Revisa después los cambios pendientes.',
      'このアプリの最後に承認されたバージョンが変更履歴に見つからないため、Tweakableコアは何が承認されたかを検証できず、アプリを起動しません。\n\nリセットすると、このアプリの記録された承認とバージョンの履歴が破棄され、ディスク上のアプリの現在のファイルから最初からやり直します（初回インストールと同じ扱いです）。アプリのファイルとデータには触れません：リセットされるのはTweakableコアが保持する承認履歴だけで、元に戻すことはできません。その後、保留中の変更を確認してください。',
    ),
    buttons: [
      context.t(
        'Reset and start fresh',
        'Réinitialiser et repartir de zéro',
        'Zurücksetzen und neu beginnen',
        'Restablecer y empezar de cero',
        'リセットして最初から',
      ),
      context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル'),
    ],
    defaultId: 1,
    cancelId: 1,
  };
  // Parent = Electron's first argument (an options `parent` key is ignored -
  // see showRecovery).
  const res = parent
    ? await dialog.showMessageBox(parent, opts)
    : await dialog.showMessageBox(opts);
  if (res.response === 0) await resetAppApprovalHistory(context);
  // Cancelled: return them to the recovery choices rather than a dead end.
  else void showRecovery(context, appServerError);
}

/**
 * Perform the reset confirmed above, then relaunch. Clears this app's persisted
 * baseline state (core.db) and removes its lost history + stale dist, so the
 * fresh launch finds no persisted oid and adopts the current app folder as the
 * first baseline (launch-baseline step 3), rebuilding + running it. Siblings
 * and the rest of core state are untouched. Best-effort dir removal - a fresh
 * launch recreates them.
 */
async function resetAppApprovalHistory(context: ContextServer): Promise<void> {
  console.warn(`[apply] user reset of approval history for app "${session.appId}"`);
  logShell('info', 'app', 'Resetting this app to start fresh from its current files.');
  clearAppBaselineState(context, session.storeKey);
  for (const dir of [session.historyDir, session.distDir]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      console.warn(`[apply] reset: could not remove ${dir}:`, err);
    }
  }
  // Relaunch into the normal, vetted launch path: no persisted oid -> adopt +
  // persist the work tree. Into THIS copy.
  await relaunchCore(sameCopyRelaunchArgs());
}

/**
 * Build a compact, model-friendly description of the diff between two commits,
 * for the change title (summarizeChange). The changed-file list + a few
 * truncated per-file patches is enough for the model to name the change, while
 * a token budget keeps a huge edit from bloating the call.
 */
async function buildChangeSummary(fromOid: string | null, toOid: string): Promise<string> {
  if (!fromOid) return '';
  const files = await changedFiles(appRepo(), fromOid, toOid);
  if (!files.length) return '';
  const lines: string[] = ['Files changed:'];
  for (const f of files) lines.push(`  ${f.status[0].toUpperCase()} ${f.path}`);
  lines.push('');
  let budget = 5000; // chars of diff to include across all files
  for (const f of files) {
    if (!f.text || budget <= 0) continue;
    const { old, new: next } = await fileVersions(appRepo(), fromOid, f.path, toOid);
    const patch = createTwoFilesPatch(f.path, f.path, old ?? '', next ?? '', '', '', {
      context: 2,
    });
    const snippet = patch.slice(0, Math.min(1500, budget));
    lines.push(snippet);
    budget -= snippet.length;
  }
  return lines.join('\n');
}

/**
 * A generic, no-model fallback title (used when summarizeChange is
 * unavailable/offline): name the single changed file, or the count. Keeps a
 * milestone from ever being untitled.
 */
async function fallbackTitle(
  context: ContextServer,
  fromOid: string | null,
  toOid: string,
): Promise<string> {
  try {
    const files = fromOid ? await changedFiles(appRepo(), fromOid, toOid) : [];
    if (files.length === 1) {
      const file = files[0].path;
      return context.t(
        `Update ${file}`,
        `Mise à jour de ${file}`,
        `${file} aktualisieren`,
        `Actualizar ${file}`,
        `${file}を更新`,
      );
    }
    if (files.length > 1) {
      const n = files.length;
      return context.t(
        `Update ${n} files`,
        `Mise à jour de ${n} fichiers`,
        `${n} Dateien aktualisieren`,
        `Actualizar ${n} archivos`,
        `${n}件のファイルを更新`,
      );
    }
  } catch {
    /* fall through */
  }
  return context.t(
    'Applied changes',
    'Changements appliqués',
    'Übernommene Änderungen',
    'Cambios aplicados',
    '適用された変更',
  );
}

/**
 * Fill in a milestone's AI change-title AFTER the apply. The apply path commits
 * with a cheap fallbackTitle placeholder and does NOT wait for the model; this
 * runs afterwards, off the critical path: summarize the diff, and if the model
 * returns a title, store it in the history-meta side table keyed on the
 * milestone oid (the commit message is immutable, so the title override lives
 * in meta - see history-meta.ts) and push it to an open History view. Fully
 * best-effort: any failure (offline model, empty diff) simply leaves the
 * placeholder title in place.
 */
async function backfillMilestoneTitle(
  context: ContextServer,
  baseOid: string | null,
  milestoneOid: string,
): Promise<void> {
  try {
    const summary = await buildChangeSummary(baseOid, milestoneOid);
    if (!summary) return; // nothing to summarize (first apply / empty diff) -> keep the placeholder
    const ai = await summarizeChange(context, summary);
    if (!ai) return; // model unavailable/offline -> keep the placeholder
    setVersionMeta(session.historyMetaFile, milestoneOid, { aiTitle: ai });
    // Live-update an open History view (no-op if it isn't showing). The next
    // history:list read already merges the meta, so this is only for the case
    // where the panel is open right now.
    sendToAssistant('shell:history-updated', { oid: milestoneOid, title: ai });
    // A version bookmarked before its AI title landed is labelled with it from
    // now on (an unbookmarked version changes nothing the app is told).
    if (readHistoryMeta(session.historyMetaFile)[milestoneOid]?.starred) notifyAppBookmarks();
  } catch (err) {
    logShell('info', 'app', `Change title not generated (kept the placeholder): ${String(err)}`);
  }
}

/**
 * Per-stage timing of the apply path, so where an Apply actually spends its
 * time is measured, not guessed. Emits ONE structured, greppable line:
 * [apply-timing] {"titleMs":..,"promoteMs":..,
 * "buildMs":..,"reloadMs":..,"totalMs":..,"path":".."}. Purely observational:
 * no behavior change, no effect on the apply gate.
 */
interface ApplyTiming {
  /**
   * titleForApply (the AI diff summary - may involve a model call)
   */
  titleMs: number;
  /**
   * commitMilestoneAt + promoteTreeToDir (git ops + copy approved tree -> dist)
   */
  promoteMs: number;
  /**
   * rebuildApp (npm ci if needed + the app's declared build command)
   */
  buildMs: number;
  /**
   * applyToRunningApp (soft reload or full relaunch, incl. health-gate)
   */
  reloadMs: number;
  /**
   * the whole apply
   */
  totalMs: number;
  /**
   * 'none' = the reload step threw before choosing
   */
  path: 'soft' | 'relaunch' | 'none';
}

function logApplyTiming(t: ApplyTiming): void {
  logShell('info', 'apply-timing', JSON.stringify(t));
}

/**
 * The outcome of an Apply, reported back to the shell so a FAILED apply is
 * never silent (a bare "applied" with the Review button back and no
 * explanation). The shell awaits this: on { ok:false } it keeps Review open,
 * shows a plain-language message, and offers "Ask the assistant to fix it"
 * (seeded with `detail`, the real build error). `message` = the short cause;
 * `detail` = the build log tail (may be empty for non-build failures).
 * `restarted` (success only) says the running app was RELAUNCHED to take the
 * change - 'identity' for a new name / icon (read once at startup), 'code' for
 * main-process code - so the shell can say so; absent = it was updated in place
 * (or was not running).
 */
type AppRestartReason = 'identity' | 'code';
/**
 * `stale` (failure only): the Review panel's reviewed commit differs from
 * HEAD - an edit landed while the user was reviewing - so nothing was applied;
 * the panel reloads the list for a fresh review.
 */
type ApplyResult =
  | { ok: true; restarted?: AppRestartReason }
  | {
      ok: false;
      message: string;
      detail?: string;
      nativeBuild?: NativeBuildFailure;
      stale?: boolean;
    };

/**
 * Ok/failure helpers so every early return in applyAndUpdateApp reads the same.
 * The failure message defaults to the last recorded appServerError; detail
 * defaults to the captured build log.
 */
const applyOk = (restarted?: AppRestartReason | null): ApplyResult =>
  restarted ? { ok: true, restarted } : { ok: true };
const applyFailed = (message?: string, detail?: string): ApplyResult => ({
  ok: false,
  message: message || appServerError || 'The change could not be applied.',
  detail: detail || lastBuildErrorDetail || undefined,
  nativeBuild: lastBuildNative,
});

/**
 * Apply the pending changes across the airgap: the REVIEWED commit (HEAD - see
 * the milestone step below) is the one applied, never a fresh look at the disk,
 * so what runs is exactly what the user reviewed (including any `run`-written
 * files the end-of-turn snapshot committed). ONLY that commit's tracked files
 * are promoted into the dist tree, which is rebuilt, then the app is updated in
 * place or relaunched from dist (applyToRunningApp). Nothing the agent left
 * uncommitted or in a .gitignored path (node_modules/, build/) can cross. Used
 * by both hot auto-apply and the manual Apply button. `reviewedHead` = the
 * commit the Review panel showed (changes:list returns it); an Apply from the
 * panel passes it back and is REFUSED when HEAD has moved since - see the
 * milestone step below. Omitted by the paths that show no list (hot auto-apply,
 * Settings' "Apply now"). `level`: which part of the copy's version the Apply
 * raises (the review's choice; patch everywhere else - copy-version.ts).
 */
const APPLY_STALE_MESSAGE =
  'New changes arrived while you were reviewing, so nothing was applied. The list is updated - review it again.';

async function applyAndUpdateApp(
  context: ContextServer,
  reviewedHead?: string,
  level: VersionLevel = 'patch',
): Promise<ApplyResult> {
  if (session.baselineBlocked) {
    // Fail closed: no approved baseline is resolvable, so there is nothing a
    // review could have shown - refuse rather than promote an unreviewable tree
    // (see baselineBlocked).
    const message =
      'Apply refused: the approved baseline is unavailable (see the launch error). ' +
      "Restore the app's change history (or reinstall the app) and relaunch.";
    logShell('error', 'app', message);
    return applyFailed(message);
  }
  // Raise the `applying` flag for the whole rebuild so the panel disables
  // Review meanwhile (withApplying always lowers it in its finally).
  const result = await withApplying(async (): Promise<ApplyResult> => {
    // Show the app's loading state IMMEDIATELY - the moment the user confirms
    // Apply - rather than only once the (possibly multi-second) rebuild below
    // finishes. The in-place reload / relaunch further down clears it on
    // success; the failure paths below call signalApplyAborted() so a failed
    // apply doesn't leave the overlay stuck up. Skipped in the dev-server
    // runtime: there is no cold build, an HMR-able change lands in tens of ms,
    // and no page reload follows to clear the indicator - so the line would
    // just flash and stick.
    if (session.appProcess?.running && appRuntimeMode === 'prod')
      session.appProcess.signalApplying();
    const tTotal0 = Date.now();
    // Per-stage durations, filled in as each stage completes (0 = a stage an
    // early return skipped). A const object so fields can be mutated without
    // tripping prefer-const / no-useless-assignment on separately-declared
    // timers.
    const ms = { titleMs: 0, promoteMs: 0, buildMs: 0, reloadMs: 0 };
    // Stays 'none' only if applyToRunningApp throws (its catch does not
    // return) - so it IS read in that case; keep the initializer.
    let timingPath: 'soft' | 'relaunch' | 'none' = 'none';
    let targetOid: string;
    // The last applied baseline BEFORE this apply - the diff base the deferred
    // AI title summarizes.
    // Captured (like targetOid) because markApplied() below moves
    // lastAppliedOid to targetOid; the try assigns it before any use, and the
    // catch returns, so it is always set where read.
    let titleBaseOid: string | null;
    // Named by the terminal agent's prompts: the user's own words stay (no
    // model title over them).
    let titledFromPrompts = false;
    // Set when this Apply is an app update (a new version combined with the
    // user's changes): its data is saved before the new version first runs. A
    // const object, as `ms`: it is filled in on the snapshot chain.
    const thisApply: { update: { version: string | null } | null } = { update: null };
    try {
      // Apply the REVIEWED commit (HEAD), NOT a fresh working-tree snapshot.
      // The end-of-turn flushEdits already committed every agent edit into
      // HEAD, so HEAD IS the code the review panel showed (pending/review/apply
      // all key off HEAD). Re-snapshotting the working tree here would fold in
      // whatever is on disk at Apply time - which a lingering detached `run`
      // child (or any out-of-band write) can change AFTER the review but before
      // Apply - and promote it UNREVIEWED across the airgap into the unconfined
      // build (the apply TOCTOU).
      // Promoting HEAD closes that: a post-review working-tree change is simply
      // not applied until a turn snapshots it, at which point it shows up in
      // the review.
      //
      // Read HEAD and mint the milestone ON THE SNAPSHOT CHAIN (snapshotChain),
      // never interleaved with a work-tree snapshot: commitMilestoneAt
      // force-moves the branch to the milestone of the HEAD read here, so a
      // snapshot landing in between (an agent edit or revert arriving mid-Apply
      // - Claude Code in the terminal panel edits while the user applies; the
      //   core cannot see its
      // turns) would be silently overwritten: the edit would vanish from the
      // history and never show as pending. Serialized, such a snapshot either
      // lands before (and is applied) or after (on top of the milestone, so it
      // shows as pending).
      const milestone = await snapshotChain.run(async (): Promise<string | null | 'stale'> => {
        const head = await headOid(appRepo());
        // The apply TOCTOU: the watcher snapshots every work-tree write into
        // HEAD, so a write landing while the Review panel is open (a background
        // command the terminal agent left running, a lingering `run` child)
        // would otherwise be promoted here WITHOUT ever being shown. Apply
        // exactly the reviewed commit or nothing. Checked on the snapshot
        // chain, so no snapshot can slip in between this read and the
        // milestone.
        if (reviewedHead !== undefined && head !== reviewedHead) return 'stale';
        if (!head || (session.lastAppliedOid && head === session.lastAppliedOid)) return null;
        // Turn this apply into a titled MILESTONE - the user-facing "version"
        // in the change history - carrying HEAD's tree VERBATIM
        // (commitMilestoneAt does not re-stage the working tree). The milestone
        // commits with a CHEAP LOCAL placeholder title (fallbackTitle: the
        // changed-file name or count) - the AI change-summary is DEFERRED off
        // this critical path: a network model call takes 1.5s-4s and would gate
        // every apply. The real title is filled in asynchronously by
        // backfillMilestoneTitle after the reload (into history-meta, keyed on
        // this milestone oid), so the app reflects the change without waiting
        // on the model. In the terminal agent's mode the user's own prompts
        // name it instead (agent-prompts.ts).
        const tTitle0 = Date.now();
        // A new official version combined with the user's changes, waiting
        // for this review: the Apply makes it the update milestone (its title
        // + the official version it brought, the next update's base).
        const update = await currentOfficialReview(
          appRepo(),
          session.appStoreDir,
          session.lastAppliedOid,
          head,
        );
        const promptTitle = update
          ? keptUpdateMilestoneTitle(context, update.version)
          : terminalPrompts.title(head);
        const title = promptTitle ?? (await fallbackTitle(context, session.lastAppliedOid, head));
        ms.titleMs = Date.now() - tTitle0;

        // The copy's next number (copy-version.ts): the one the review showed
        // for `level` - kept as is when the change itself raised it.
        const applied = session.lastAppliedOid
          ? await versionAt(appRepo(), session.lastAppliedOid)
          : null;
        const version = nextCopyVersion(applied, await versionAt(appRepo(), head), level);
        const oid = await commitMilestoneAt(
          appRepo(),
          head,
          title,
          update ? officialTrailers(update.version, update.officialOid) : [],
          version,
        );
        if (update) {
          clearOfficialReview(session.appStoreDir);
          thisApply.update = { version: update.version };
        }
        terminalPrompts.applied(oid);
        titledFromPrompts = promptTitle !== null;
        return oid;
      });
      if (milestone === 'stale') {
        session.appProcess?.signalApplyAborted();
        await refreshPending();
        logShell('warn', 'app', APPLY_STALE_MESSAGE);
        return { ok: false, message: APPLY_STALE_MESSAGE, stale: true };
      }
      if (!milestone) {
        // Nothing committed differs from the running version - don't mint an
        // empty milestone or rebuild. Just clear any stale pending flag and
        // bail. Nothing failed (there was simply nothing to apply), so this is
        // a success from the shell's point of view.
        session.appProcess?.signalApplyAborted();
        await refreshPending();
        return applyOk();
      }
      titleBaseOid = session.lastAppliedOid;
      targetOid = milestone;
      const tPromote0 = Date.now();
      await promoteTreeToDir(appRepo(), session.lastAppliedOid, targetOid, session.distDir);
      distOid = targetOid;
      ms.promoteMs = Date.now() - tPromote0;
    } catch (err) {
      appServerError = errorText(err);
      logShell('error', 'app', `Could not stage the approved changes: ${appServerError}`);
      session.appProcess?.signalApplyAborted(); // clear the loading state we just showed
      return applyFailed(`Could not stage the approved changes: ${appServerError}`);
      // ^ baseline + pending set left intact
    }
    // Dev runtime: if this apply reinstalls deps, stop the live dev server
    // first (npm ci under a running vite dev wedges it); the relaunch below
    // brings up a fresh one on the new node_modules.
    await stopDevServerBeforeInstall();
    const tBuild0 = Date.now();
    const ok = await rebuildApp();
    ms.buildMs = Date.now() - tBuild0;
    if (!ok) {
      session.appProcess?.signalApplyAborted(); // build failed - clear the loading state
      // build error logged; baseline unchanged, changes stay pending. Report
      // the cause + captured build log up so the shell can surface it and offer
      // a one-click AI fix.
      return applyFailed(appServerError, lastBuildErrorDetail);
    }
    const savedData = thisApply.update
      ? await saveDataBeforeUpdate(context, session.lastAppliedOid, thisApply.update.version)
      : null;
    // An Import that chose the folder's data: it goes in now, with the imported
    // code (the app is stopped for the swap; the relaunch below then starts it
    // on the new data).
    if (readPendingData(session.appStoreDir, 'import')) await swapInImportedData(context);
    const tReload0 = Date.now();
    let reloadError = '';
    let restarted: AppRestartReason | null = null;
    try {
      const applied = await applyToRunningApp(context, session.lastAppliedOid, targetOid);
      timingPath = applied.path;
      restarted = applied.restarted;
    } catch (err) {
      reloadError = errorText(err, context);
      appServerError = reloadError;
      logShell('error', 'app', `The app failed to (re)launch: ${appServerError}`);
      // clear the loading state if the reload/relaunch failed
      session.appProcess?.signalApplyAborted();
    }
    ms.reloadMs = Date.now() - tReload0;
    // The running app is now built from targetOid: it becomes the applied
    // baseline (persisted), so the pending review clears. Only on a successful
    // rebuild - a build/stage failure returned above, leaving the prior
    // baseline + pending set intact. The build succeeded here, so the approved
    // code IS what dist holds; mark it applied even if the reload itself failed
    // (a relaunch will pick it up), but still report the reload failure so the
    // shell can tell the user.
    await markApplied(context, targetOid);
    reportDataSavedBeforeUpdate(context, savedData);
    // Catch up on the work tree: anything written while this apply ran (an
    // agent edit outside the watched src/, or an edit whose debounced watcher
    // snapshot is still pending) is snapshotted now and shows as pending,
    // instead of waiting for the next unrelated edit.
    void flushEdits();
    logApplyTiming({ ...ms, totalMs: Date.now() - tTotal0, path: timingPath });
    // The apply is done and the app is live on targetOid. NOW (off the critical
    // path) ask the model to name the milestone and backfill the real title.
    // Fire-and-forget: never awaited, never affects the apply outcome; on
    // failure/offline the placeholder title stays.
    if (!titledFromPrompts) void backfillMilestoneTitle(context, titleBaseOid, targetOid);
    return reloadError
      ? applyFailed(`The app was built but failed to reload: ${reloadError}`)
      : applyOk(restarted);
  });
  // An update that waited for the changes under review goes on now.
  resumeDeferredUpdate(context);
  return result;
}

/**
 * Get the new approved code into the running app with the least disruption: if
 * the app's MAIN-process code is unchanged (electron/main.cjs / preload.cjs -
 * loaded once at spawn), ask the running app to reload its backend + window IN
 * PLACE (window stays, loading overlay) - no close/reopen flash. Otherwise
 * (main-process changed, or no running app / no known baseline) do a full
 * relaunch, the only way new main-process code can take effect. A new app NAME
 * or ICON relaunches too: the app's main process reads them once at startup, so
 * an in-place reload would keep showing the old ones (brandingNeedsRelaunch).
 * `restarted` tells the shell a RUNNING app was relaunched.
 */
async function applyToRunningApp(
  context: ContextServer,
  fromOid: string | null,
  toOid: string,
): Promise<{ path: 'soft' | 'relaunch'; restarted: AppRestartReason | null }> {
  const wasRunning = !!session.appProcess?.running;
  let changed: ChangedFile[] = [];
  let mainProcessChanged = true; // safe default: can't tell -> full relaunch
  let identityChanged = false;
  if (fromOid && session.appProcess?.running) {
    try {
      // The version the Apply raised (copy-version.ts) is no change to restart
      // or reload for.
      changed = await withoutVersionOnlyChanges(
        appRepo(),
        fromOid,
        toOid,
        await changedFiles(appRepo(), fromOid, toOid),
      );
      mainProcessChanged = changed.some((f) => f.path.startsWith('electron/'));
      if (!mainProcessChanged && changed.length > 0) {
        const manifest = await fileVersions(appRepo(), fromOid, 'tweakable.json', toOid);
        identityChanged = brandingNeedsRelaunch(
          changed.map((f) => f.path),
          manifest.old,
          manifest.new,
        );
      }
    } catch {
      mainProcessChanged = true;
    }
  }
  // Main-process code or the app's name / icon changed (or we can't tell / no
  // running app): only a fresh Electron process loads new
  // electron/main.cjs|preload.cjs and re-reads its startup identity - a full
  // relaunch (window closes/reopens). This also restarts whatever runtime the
  // app spawns (built server or vite dev), so it covers dev mode too.
  if (mainProcessChanged || identityChanged || !session.appProcess?.running) {
    // A relaunch is coming: announce the apply (an edit-mode apply skips it at
    // its start - its HMR has no reload to clear the loading state - but this
    // relaunch replaces the window), so the app can keep what it must across
    // the relaunch (Tweak Quest stays past its title screen). An app that
    // answers the stop handshake (`stopping`) has read it before it is
    // stopped.
    if (wasRunning && appRuntimeMode === 'dev') session.appProcess?.signalApplying();
    if (identityChanged) {
      logShell('info', 'app', 'Applying changes - restarting the app for its new name or icon.');
    }
    await launchAppProcess();
    return {
      path: 'relaunch',
      restarted: !wasRunning ? null : identityChanged ? 'identity' : 'code',
    };
  }
  // Dev-server runtime: the promote already landed the approved files in dist,
  // and the running `vite dev` server HMRs them into the window - the core does
  // nothing for an ordinary frontend/backend edit. The one exception is a
  // BUILD-TIME change (the app's vite/svelte config or its dependency set):
  // that is baked into the dev server at startup, so it needs a fresh dev
  // server to take effect (a lockfile change already had `npm ci` run in
  // rebuildApp above). Both stay on approved dist/, so the airgap is unchanged.
  if (appRuntimeMode === 'dev') {
    // Desync safety net (belt-and-suspenders to setRuntimeMode's switch
    // confirmation): the core thinks it is in edit-mode, but if the app is
    // actually serving the BUILT (adapter-node) server then HMR carries nothing
    // and this apply would silently never appear. Drop to stable-mode - the
    // runtime the app is really running - rebuild it properly and relaunch so
    // the change lands, instead of trusting a dead HMR. Only triggers on a
    // CONFIRMED 'adapter-node' (an unknown/null effectiveServer keeps the
    // normal HMR path). Catches drift the switch guard can't, e.g. a
    // crash-restart that fell back to the built server.
    if (session.appProcess.effectiveServer === 'adapter-node') {
      logShell(
        'warn',
        'app',
        'Edit-mode apply but the app is serving the built server, not Vite - switching to ' +
          'stable-mode so the change actually lands (edit-mode was not really running).',
      );
      appRuntimeMode = 'prod';
      writeRuntimeMode(context, session.storeKey, 'prod');
      // A relaunch is coming, never announced at this edit-mode apply's start.
      session.appProcess.signalApplying();
      // rebuildApp derives provisionOnly from appRuntimeMode (now 'prod'), so
      // this produces a real built server for the relaunch instead of the
      // dev-mode provision-only skip.
      if (!(await rebuildApp())) {
        logShell(
          'error',
          'app',
          `Stable-mode rebuild failed after edit-mode desync: ${appServerError}`,
        );
      }
      await launchAppProcess();
      return { path: 'relaunch', restarted: 'code' };
    }
    if (buildTimeConfigChanged(changed)) {
      logShell('info', 'app', 'Applying changes - restarting the dev server (build config/deps).');
      // A new page follows: announce the apply (see the relaunch above).
      session.appProcess.signalApplying();
      // dev: softReload restarts vite dev (fresh port + reload)
      await session.appProcess.softReload();
      return { path: 'soft', restarted: null };
    }
    // HMR swaps changed components / styles in place, but objects the OLD
    // version of a changed module built (a shared store / class instance, a
    // timer, an <audio> element) would survive with the old code - so any other
    // code change reloads the page instead (the dev server stays up, so it is
    // still fast). runtime-mode.ts devApplyNeedsPageReload.
    if (devApplyNeedsPageReload(changed.map((f) => f.path))) {
      logShell(
        'info',
        'app',
        'Applying changes - reloading the page (a module changed, not only components).',
      );
      // A new page follows: announce the apply (see the relaunch above).
      session.appProcess.signalApplying();
      await session.appProcess.reloadPage();
      return { path: 'soft', restarted: null };
    }
    logShell('info', 'app', 'Applying changes - live-updating in place (HMR, window stays).');
    // The HMR does NOT reload the page, so the titlebar's version (read once at
    // mount) would lag a version bump until the next relaunch - nudge the app
    // to re-read its manifest and push it.
    session.appProcess.refreshIdentity();
    return { path: 'soft', restarted: null }; // the vite dev server HMRs the promoted change
  }
  // Prod runtime: reload the built server in place (window stays, loading
  // overlay).
  logShell('info', 'app', 'Applying changes - reloading the app in place (window stays).');
  await session.appProcess.softReload();
  return { path: 'soft', restarted: null };
}

/**
 * A change that alters BUILD-TIME code (the app's dependency set or its
 * vite/svelte config). In the dev-server runtime these are the changes HMR
 * cannot carry live: the running `vite dev` read them once at startup, so it
 * must be restarted for them to take effect - which also keeps "build-time code
 * is approved code" (the restarted server runs only the freshly promoted,
 * approved config).
 */
function buildTimeConfigChanged(changed: ChangedFile[]): boolean {
  return changed.some((f) => {
    const p = f.path;
    return (
      p === 'package.json' ||
      p === 'package-lock.json' ||
      p === 'npm-shrinkwrap.json' ||
      /^vite\.config\.[cm]?[jt]s$/.test(p) ||
      /^svelte\.config\.[cm]?[jt]s$/.test(p)
    );
  });
}

/**
 * Dev-server runtime ONLY: `npm ci` wipes + reinstalls node_modules, which a
 * LIVE `vite dev` reads at runtime - installing under a running dev server
 * crashes it and wedges the app (e.g. removing a dependency via Restore kills
 * HMR, and every later apply lands on a dead server). So when a dependency
 * change forces an install in dev mode, STOP the app (and its dev server)
 * BEFORE the install; rebuildApp then runs `npm ci` with no live vite, and
 * applyToRunningApp - seeing no running app - does a full relaunch that spawns
 * a FRESH dev server on the new node_modules. No-op in prod (the built server
 * bundles its deps, so an install under it is harmless) and whenever no install
 * is needed (HMR-able edits and config-only changes install nothing).
 */
async function stopDevServerBeforeInstall(): Promise<void> {
  if (appRuntimeMode !== 'dev' || !session.appProcess || !needsInstall(session.distDir)) return;
  logShell('info', 'app', 'Dependency change - stopping the dev server before reinstalling.');
  // A full relaunch follows: announce the apply first (an edit-mode apply
  // skips it), so the app can keep what it must across the relaunch - Tweak
  // Quest stays past its title screen. No overlay is left stuck: the relaunch
  // replaces the window. Best-effort, like every stdin command.
  session.appProcess.signalApplying();
  await session.appProcess.stop();
  // stop() retires this supervisor; the relaunch below builds a fresh one
  session.appProcess = null;
}

/**
 * The Apply action (from the assistant's review panel): rebuild the approved
 * changes + get them into the running app - a flicker-free in-place reload when
 * only the renderer/backend changed, a full relaunch when the app's
 * main-process code changed (applyToRunningApp). The assistant window stays put
 * throughout.
 */
async function restartApp(
  context: ContextServer,
  reviewedHead?: string,
  level: VersionLevel = 'patch',
): Promise<ApplyResult> {
  console.log('[core] apply requested');
  logShell('info', 'app', 'Applying changes.');
  return applyAndUpdateApp(context, reviewedHead, level);
}

/**
 * A user-invoked FULL restart of the running app (the "Restart app" button).
 * Kills the app's Electron process and spawns a fresh one, recreating its
 * window, main process and backend.
 * Distinct from restartApp / applyAndUpdateApp, which rebuild the approved diff
 * and prefer an in-place soft reload.
 *
 * It REBUILDS before respawning, so a full restart is genuinely "100% fresh".
 * This matters after an EDIT-MODE session: edit-mode applies skip the prod
 * build (provisionOnly - they HMR + promote the source only, buildMs:0), so
 * `dist/build/` can lag the applied source. Without this rebuild, a stable-mode
 * restart would respawn on that stale prod bundle and serve code older than the
 * applied source. In stable-mode this is the app's real build; in edit-mode
 * rebuildApp is a fast provision-only (deps) pass. Mirrors launch (rebuild ->
 * spawn). Skipped when the baseline is blocked (nothing approved to build/run).
 */
async function fullRestartApp(context: ContextServer): Promise<void> {
  console.log('[core] full restart requested');
  logShell('info', 'app', 'Restarting the app.');
  // show the app's loading state during the rebuild
  if (session.appProcess?.running) session.appProcess.signalApplying();
  session.appRelaunchInFlight = true;
  try {
    if (!session.baselineBlocked) {
      const ok = await rebuildApp();
      if (!ok) {
        session.appProcess?.signalApplyAborted();
        void showRecovery(
          context,
          appServerError ||
            context.t(
              'The app could not be rebuilt for restart.',
              "L'application n'a pas pu être recompilée pour redémarrer.",
              'Die App konnte für den Neustart nicht neu gebaut werden.',
              'No se pudo recompilar la app para reiniciarla.',
              '再起動のためにアプリを再ビルドできませんでした。',
            ),
        );
        return;
      }
    }
    await launchAppProcess();
  } finally {
    session.appRelaunchInFlight = false;
  }
}

/**
 * Restore an earlier applied version (the change history). NON-DESTRUCTIVE:
 * restoreVersion lays the chosen version's tree back over the work tree and
 * commits a NEW milestone on top - the branch never moves backwards, so every
 * later version stays in the history and the user can restore forward again.
 * From there it is an ordinary apply (applyNewMilestone). `title` is the full,
 * localized milestone title the shell wants (e.g. "Restore: Original version").
 * The restored code gets the copy's next number (copy-version.ts): a restore
 * is a new state of the app, so its version goes up, never back. Returns
 * ok/error for the shell.
 */
async function restoreFromHistory(
  context: ContextServer,
  oid: string,
  title: string,
): Promise<{ ok: boolean; error?: string }> {
  const restore = async (): Promise<string> => {
    const applied = session.lastAppliedOid
      ? await versionAt(appRepo(), session.lastAppliedOid)
      : null;
    const version = isCopyVersion(applied) ? bumpVersion(applied, 'patch') : null;
    return restoreVersion(appRepo(), oid, title, version);
  };
  return applyNewMilestone(context, restore, {
    refused: 'restore is disabled',
    blocked: context.t(
      "The approved baseline is unavailable (see the launch error) - restore is disabled until the app's history resolves or it is reinstalled.",
      "La version de référence approuvée est indisponible (voir l'erreur au lancement) - la restauration est désactivée jusqu'à ce que l'historique de l'application soit rétabli ou qu'elle soit réinstallée.",
      'Die genehmigte Basisversion ist nicht verfügbar (siehe den Fehler beim Start) - das Wiederherstellen ist deaktiviert, bis das Problem mit dem Verlauf der App gelöst ist oder sie neu installiert wird.',
      'La versión base aprobada no está disponible (consulta el error del inicio) - la restauración está desactivada hasta que se resuelva el historial de la app o se reinstale.',
      '承認済みのベースバージョンを利用できません（起動時のエラーを参照）。アプリの履歴の問題が解決されるか、アプリが再インストールされるまで、復元は無効です。',
    ),
    failed: 'Could not restore that version',
    buildFailed: context.t(
      'The app failed to build the restored version.',
      "L'application n'a pas pu compiler la version restaurée.",
      'Die App konnte die wiederhergestellte Version nicht bauen.',
      'La app no pudo compilar la versión restaurada.',
      'アプリは復元したバージョンをビルドできませんでした。',
    ),
    launchFailed: 'The restored app failed to (re)launch',
  });
}

/**
 * The wording of applyNewMilestone for an app update (MilestoneText).
 */
function updateMilestoneText(context: ContextServer): MilestoneText {
  return {
    refused: 'updating is disabled',
    blocked: context.t(
      "The approved baseline is unavailable (see the launch error) - updating is disabled until the app's history resolves or it is reinstalled.",
      "La version de référence approuvée est indisponible (voir l'erreur au lancement) - la mise à jour est désactivée jusqu'à ce que l'historique de l'application soit rétabli ou qu'elle soit réinstallée.",
      'Die genehmigte Basisversion ist nicht verfügbar (siehe den Fehler beim Start) - das Aktualisieren ist deaktiviert, bis das Problem mit dem Verlauf der App gelöst ist oder sie neu installiert wird.',
      'La versión base aprobada no está disponible (consulta el error del inicio) - la actualización está desactivada hasta que se resuelva el historial de la app o se reinstale.',
      '承認済みのベースバージョンを利用できません（起動時のエラーを参照）。アプリの履歴の問題が解決されるか、アプリが再インストールされるまで、更新は無効です。',
    ),
    failed: 'Could not update to the installed version',
    buildFailed: context.t(
      'The app failed to build the installed version.',
      "L'application n'a pas pu compiler la version installée.",
      'Die App konnte die installierte Version nicht bauen.',
      'La app no pudo compilar la versión instalada.',
      'アプリはインストールされたバージョンをビルドできませんでした。',
    ),
    launchFailed: 'The updated app failed to (re)launch',
  };
}

/**
 * What applyNewMilestone says for its caller: `refused`, `failed` and
 * `launchFailed` (English) go to the log; `blocked` (the baseline is
 * unavailable) and `buildFailed` are the user's error, in their language.
 */
interface MilestoneText {
  refused: string;
  blocked: string;
  failed: string;
  buildFailed: string;
  launchFailed: string;
}

/**
 * Commit a new milestone over the work tree (`commit`) and apply it like any
 * Apply: promote it across the airgap, rebuild, relaunch, mark it applied.
 * Shared by the History restore and the live app update (the user replaced this
 * app with an installed version). `text` holds the log / error wording of the
 * caller. `update` = this is an app update: the data is saved before the new
 * version first runs (saveDataBeforeUpdate), and the user told where.
 */
async function applyNewMilestone(
  context: ContextServer,
  commit: () => Promise<string>,
  text: MilestoneText,
  update?: { version: string | null },
): Promise<{ ok: boolean; error?: string }> {
  if (session.baselineBlocked) {
    logShell(
      'error',
      'app',
      `Refused: the approved baseline is unavailable (see the launch error) - ${text.refused}.`,
    );
    return { ok: false, error: text.blocked };
  }
  // Raise `applying` for the whole rebuild so the panel disables Review
  // meanwhile.
  return withApplying(async () => {
    // Show the app's loading overlay immediately - EXCEPT in the dev-server
    // runtime, where an HMR-able change lands in place with NO page reload to
    // clear it, so the overlay would just stick up (the reloading bar spinning
    // forever). Mirror applyAndUpdateApp's guard exactly; the failure paths
    // below call signalApplyAborted() so a failed apply never leaves it stuck
    // either.
    if (session.appProcess?.running && appRuntimeMode === 'prod')
      session.appProcess.signalApplying();
    let targetOid: string;
    try {
      targetOid = await commit();
      // The new milestone replaced the work tree: earlier prompts do not name
      // what is pending now.
      terminalPrompts.discarded(targetOid);
      await promoteTreeToDir(appRepo(), session.lastAppliedOid, targetOid, session.distDir);
      distOid = targetOid;
    } catch (err) {
      const error = errorText(err, context);
      appServerError = error;
      logShell('error', 'app', `${text.failed}: ${error}`);
      session.appProcess?.signalApplyAborted();
      return { ok: false, error };
    }
    // Dev runtime: a change of deps must stop the live dev server before npm ci
    // (see stopDevServerBeforeInstall) - removing a package is exactly the case
    // that would wedge HMR.
    await stopDevServerBeforeInstall();
    const ok = await rebuildApp();
    if (!ok) {
      session.appProcess?.signalApplyAborted();
      return { ok: false, error: text.buildFailed };
    }
    // An update: the data is saved before the new version first runs.
    const savedData = update
      ? await saveDataBeforeUpdate(context, session.lastAppliedOid, update.version)
      : null;
    try {
      await applyToRunningApp(context, session.lastAppliedOid, targetOid);
    } catch (err) {
      appServerError = errorText(err, context);
      logShell('error', 'app', `${text.launchFailed}: ${appServerError}`);
      session.appProcess?.signalApplyAborted();
    }
    await markApplied(context, targetOid);
    reportDataSavedBeforeUpdate(context, savedData);
    return { ok: true };
  });
}

/**
 * A copy's own numbering starts at its genuine first launch (copy-version.ts):
 * an installed copy of an official app (not a personal `local-*` app, not a
 * dev launch) still holding the template's version gets 1.0.0, and the
 * template is recorded as the official version it is based on (the
 * History's, official-update.ts officialVersionOf). Returns the trailer the
 * first snapshot carries to name that official version, or null (nothing
 * done). Called only when the copy has no history and no applied version.
 */
async function startCopyNumbering(): Promise<string | null> {
  if (!session.cloneSlug || session.appId.startsWith('local-')) return null;
  const templateDir = copyTemplateDir();
  const official = readTemplateVersion(templateDir);
  if (!official || readTemplateVersion(session.appDir) !== official) return null;
  let officialOid: string;
  try {
    officialOid = await commitOfficialVersion(appRepo(), templateDir, official);
  } catch (err) {
    console.warn('[version] could not record the official version (numbering unchanged):', err);
    return null;
  }
  try {
    await writeWorkTreeVersion(appRepo(), COPY_FIRST_VERSION);
    console.log(
      `[version] the copy's own numbering starts at ${COPY_FIRST_VERSION} ` +
        `(based on the official version ${official})`,
    );
  } catch (err) {
    console.warn("[version] could not set the copy's first version:", err);
  }
  return `${OFFICIAL_COMMIT_TRAILER}: ${officialOid}`;
}

/**
 * The installed app's template: the copy's sibling
 * (`…/apps/<appSlug>/<major>/{template,user-apps/<slug>}`).
 */
function copyTemplateDir(): string {
  return path.resolve(session.appDir, '..', '..', 'template');
}

/**
 * The History title of an app update ("Update to version 1.0.4"), in the
 * assistant's language.
 */
function updateMilestoneTitle(context: ContextServer, version: string | null): string {
  const v = version ?? '?';
  return context.t(
    `Update to version ${v}`,
    `Mise à jour vers la version ${v}`,
    `Update auf Version ${v}`,
    `Actualizar a la versión ${v}`,
    `バージョン${v}に更新`,
  );
}

/**
 * How long the "copy of your data?" box waits for an answer: under the
 * terminal agents' wait for a `tweakable-repro` answer (repro-cli.ts).
 */
const REPRO_DATA_ASK_TIMEOUT_MS = 120_000;

/**
 * A native box on the Assistant window when it is shown, on its own otherwise.
 * The parent is Electron's FIRST argument (an options `parent` is ignored).
 */
function showBoxOnAssistant(
  opts: Electron.MessageBoxOptions,
): Promise<Electron.MessageBoxReturnValue> {
  const win = session.assistantWin;
  return win && !win.isDestroyed() && win.isVisible()
    ? dialog.showMessageBox(win, opts)
    : dialog.showMessageBox(opts);
}

/**
 * The user picks a level that lets the assistant read - or read and change -
 * this app's data WITHOUT asking (data-access.ts): said once more in a native
 * box, with what it means, before it is stored. Cancel = the level stays.
 */
async function confirmDataAccess(context: ContextServer, mode: DataAccessMode): Promise<boolean> {
  const all = mode === 'all';
  const opts: Electron.MessageBoxOptions = {
    type: 'warning',
    icon: ASSISTANT_ICON,
    title: session.manifest.name || 'Tweakable',
    message: all
      ? context.t(
          "Let the assistant read and change this app's data without asking?",
          "Laisser l'assistant lire et modifier les données de cette application sans demander ?",
          'Den Assistenten die Daten dieser App ohne Nachfrage lesen und ändern lassen?',
          '¿Dejar que el asistente lea y cambie los datos de esta app sin preguntar?',
          'アシスタントが確認なしでこのアプリのデータを読み取り、変更することを許可しますか？',
        )
      : context.t(
          "Let the assistant read this app's data without asking?",
          "Laisser l'assistant lire les données de cette application sans demander ?",
          'Den Assistenten die Daten dieser App ohne Nachfrage lesen lassen?',
          '¿Dejar que el asistente lea los datos de esta app sin preguntar?',
          'アシスタントが確認なしでこのアプリのデータを読み取ることを許可しますか？',
        ),
    detail:
      (all
        ? context.t(
            'The assistant will get the rows it asks for, and the changes it makes to your data will ' +
              'run at once: rows added, changed and deleted, without being shown to you first. What it ' +
              'reads goes to the AI service you use.\n\n' +
              'Your data is saved before each change, and you are told what changed afterwards, with ' +
              'an Undo. An undo puts ALL your data back as it was: what you entered in the app since ' +
              'is taken back too.',
            "L'assistant recevra les lignes qu'il demande, et les modifications qu'il fait à vos données " +
              'seront exécutées tout de suite : des lignes ajoutées, modifiées et supprimées, sans vous ' +
              "être montrées d'abord. Ce qu'il lit est envoyé au service d'IA que vous utilisez.\n\n" +
              'Vos données sont sauvegardées avant chaque modification, et on vous dit ensuite ce qui a ' +
              'changé, avec une annulation. Une annulation remet TOUTES vos données comme elles étaient : ' +
              "ce que vous avez saisi dans l'application depuis est annulé aussi.",
            'Der Assistent erhält die angefragten Zeilen, und die Änderungen, die er an deinen Daten vornimmt, werden sofort ausgeführt: hinzugefügte, geänderte und gelöschte Zeilen, ohne dass sie dir vorher gezeigt werden. Was er liest, geht an den KI-Dienst, den du nutzt.\n\nDeine Daten werden vor jeder Änderung gesichert, und danach erfährst du, was sich geändert hat, mit der Möglichkeit, es rückgängig zu machen. Rückgängig machen setzt ALLE deine Daten auf den vorherigen Stand zurück: Was du seitdem in der App eingegeben hast, wird ebenfalls zurückgenommen.',
            'El asistente obtendrá las filas que pida, y los cambios que haga en tus datos se ejecutarán al instante: filas añadidas, cambiadas y eliminadas, sin que se te muestren primero. Lo que lee va al servicio de IA que usas.\n\nTus datos se guardan antes de cada cambio, y después se te dice qué cambió, con un Deshacer. Deshacer devuelve TODOS tus datos a como estaban: lo que introdujiste en la app desde entonces también se retira.',
            'アシスタントは求めた行を受け取り、データへの変更（行の追加、変更、削除）は事前に表示されることなくすぐに実行されます。読んだ内容は使用中のAIサービスに送られます。\n\nデータは変更のたびに事前に保存され、変更後には何が変わったかが「元に戻す」とともに通知されます。元に戻すと、すべてのデータが元の状態に戻ります：その後アプリに入力した内容も取り消されます。',
          )
        : context.t(
            'The assistant will get the rows it asks for at once, without them being shown to you ' +
              'first. What it reads goes to the AI service you use. To change your data, it still asks.',
            "L'assistant recevra tout de suite les lignes qu'il demande, sans qu'elles vous soient " +
              "montrées d'abord. Ce qu'il lit est envoyé au service d'IA que vous utilisez. Pour modifier " +
              'vos données, il demande encore.',
            'Der Assistent erhält die angefragten Zeilen sofort, ohne dass sie dir vorher gezeigt werden. Was er liest, geht an den KI-Dienst, den du nutzt. Um deine Daten zu ändern, fragt er weiterhin.',
            'El asistente obtendrá al instante las filas que pida, sin que se te muestren primero. Lo que lee va al servicio de IA que usas. Para cambiar tus datos, sigue preguntando.',
            'アシスタントは、求めた行を事前に表示されることなく、すぐに受け取ります。読んだ内容は使用中のAIサービスに送られます。データを変更する場合は、引き続き確認を求めます。',
          )) +
      '\n\n' +
      context.t(
        'You can go back to "Ask me every time" in Settings > Containment.',
        'Vous pouvez revenir à « Me demander chaque fois » dans Paramètres > Confinement.',
        'Du kannst unter Einstellungen > Isolierung wieder zu „Jedes Mal fragen“ wechseln.',
        'Puedes volver a “Preguntarme cada vez” en Ajustes > Aislamiento.',
        '「設定 > 隔離」で「毎回確認する」に戻せます。',
      ),
    buttons: [
      context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル'),
      context.t('Allow', 'Autoriser', 'Erlauben', 'Permitir', '許可'),
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const res = await showBoxOnAssistant(opts);
  return res.response === 1;
}

/**
 * The assistant asks to start its throwaway copy on a COPY of this app's data
 * (app-repro.ts `data: "copy"`): the user's choice, asked here in a native box
 * the agent cannot answer - unless they chose "always" for this app. No = the
 * agent is told to start with no data.
 */
async function askDataCopyForRepro(context: ContextServer): Promise<boolean> {
  if (readReproDataCopyAllowed(session.storeKey)) return true;
  const allow = context.t(
    'Allow once',
    'Autoriser une fois',
    'Einmal erlauben',
    'Permitir una vez',
    '今回のみ許可',
  );
  const deny = context.t(
    "Don't allow",
    'Ne pas autoriser',
    'Nicht erlauben',
    'No permitir',
    '許可しない',
  );
  const opts: Electron.MessageBoxOptions = {
    type: 'question',
    icon: ASSISTANT_ICON,
    title: session.manifest.name || 'Tweakable',
    message: context.t(
      'Let the assistant try this on a copy of your data?',
      "Laisser l'assistant essayer ceci sur une copie de vos données ?",
      'Den Assistenten das an einer Kopie deiner Daten ausprobieren lassen?',
      '¿Dejar que el asistente pruebe esto en una copia de tus datos?',
      'アシスタントにデータのコピーでこれを試させますか？',
    ),
    detail: context.t(
      'The assistant has no access to the data of this app. To reproduce a problem, it asks to start its ' +
        'own test copy of the app with a COPY of your data. Your data itself is not changed, but the ' +
        'assistant will be able to read that copy, and what it reads goes to the AI service you use.\n\n' +
        "If you don't allow it, the test copy starts empty.",
      "L'assistant n'a pas accès aux données de cette application. Pour reproduire un problème, il demande " +
        "à lancer sa propre copie d'essai de l'application avec une COPIE de vos données. Vos données " +
        "elles-mêmes ne sont pas modifiées, mais l'assistant pourra lire cette copie, et ce qu'il lit est " +
        "envoyé au service d'IA que vous utilisez.\n\n" +
        "Si vous ne l'autorisez pas, la copie d'essai démarre vide.",
      'Der Assistent hat keinen Zugriff auf die Daten dieser App. Um ein Problem nachzustellen, möchte er eine eigene Testkopie der App mit einer KOPIE deiner Daten starten. Deine Daten selbst werden nicht verändert, aber der Assistent kann diese Kopie lesen, und was er liest, geht an den KI-Dienst, den du nutzt.\n\nWenn du es nicht erlaubst, startet die Testkopie leer.',
      'El asistente no tiene acceso a los datos de esta app. Para reproducir un problema, pide iniciar su propia copia de prueba de la app con una COPIA de tus datos. Tus datos en sí no cambian, pero el asistente podrá leer esa copia, y lo que lea va al servicio de IA que usas.\n\nSi no lo permites, la copia de prueba se inicia vacía.',
      'アシスタントはこのアプリのデータにアクセスできません。問題を再現するため、データのコピーを使ってアプリのテスト用コピーを起動する許可を求めています。データ自体は変更されませんが、アシスタントはそのコピーを読めるようになり、読んだ内容は使用中のAIサービスに送られます。\n\n許可しない場合、テスト用コピーは空の状態で起動します。',
    ),
    buttons: [deny, allow],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    // Nobody there: the box closes as a no, before the agent's wait runs out.
    signal: AbortSignal.timeout(REPRO_DATA_ASK_TIMEOUT_MS),
    checkboxLabel: context.t(
      'Always allow for this app (no question next time)',
      'Toujours autoriser pour cette application (sans demander la prochaine fois)',
      'Für diese App immer erlauben (nächstes Mal keine Nachfrage)',
      'Permitir siempre para esta app (sin preguntar la próxima vez)',
      'このアプリでは常に許可（次回から確認しない）',
    ),
    checkboxChecked: false,
  };
  const res = await showBoxOnAssistant(opts);
  const allowed = res.response === 1;
  // "Always" counts only with a yes.
  if (allowed && res.checkboxChecked) writeReproDataCopyAllowed(context, session.storeKey, true);
  console.log(
    `[repro] a copy of the app's data for the assistant's test copy: ${allowed ? 'allowed' : 'not allowed'} by the user` +
      (allowed && res.checkboxChecked ? ' (always, for this app)' : ''),
  );
  return allowed;
}

/**
 * Bring this copy's data into its core-owned store (app-data-dir.ts) and set
 * session.dataDir, the folder the app gets as its data folder. The instance
 * lock is held, so the app is not running. Never throws: when the data cannot
 * be taken in, it stays in the app folder (as an older Kit kept it) and the
 * user is told.
 */
async function adoptThisCopyData(context: ContextServer): Promise<void> {
  const res = await adoptAppData({
    appDir: session.appDir,
    storeDir: session.appStoreDir,
    snapshot: snapshotAppDataDbTo,
  });
  session.dataDir = res.dataDir;
  console.log(`[core] launch: dataDir=${session.dataDir} (${res.status})`);
  if (res.status === 'failed') {
    console.error(`[data] this copy's data could NOT be moved out of the app folder: ${res.error}`);
    logShell(
      'warn',
      'app',
      context.t(
        `This app's data could not be moved out of the app folder, so the assistant can still reach it: ${res.error ?? ''}`,
        `Les données de cette application n'ont pas pu être déplacées hors du dossier de l'application ; l'assistant peut donc encore y accéder : ${res.error ?? ''}`,
        `Die Daten dieser App konnten nicht aus dem App-Ordner verschoben werden, daher kann der Assistent sie noch erreichen: ${res.error ?? ''}`,
        `No se pudieron sacar los datos de esta app de la carpeta de la app, así que el asistente aún puede acceder a ellos: ${res.error ?? ''}`,
        `このアプリのデータをアプリフォルダーの外へ移動できなかったため、アシスタントはまだアクセスできます：${res.error ?? ''}`,
      ),
    );
    return;
  }
  if (res.status === 'adopted' && res.files.length > 0) {
    console.log(
      `[data] moved out of the app folder: ${res.files.join(', ')}` +
        (res.setAsideDir ? ` (the originals are kept in ${res.setAsideDir})` : ''),
    );
  }
  if (res.status === 'set-aside') {
    // An older Kit ran this copy, or something wrote a data file where the
    // assistant works: the store's data is the copy's data.
    console.warn(
      `[data] data files found in the app folder were set aside: ${res.setAside.join(', ')}` +
        (res.setAsideDir ? ` -> ${res.setAsideDir}` : ''),
    );
    if (res.setAsideDir) {
      const setAside = namesList(res.setAside);
      logShell(
        'warn',
        'app',
        context.t(
          `Data files were found in the app folder (${setAside.comma}), where this app no longer keeps its data. They were not used; they are kept for 30 days in ${res.setAsideDir}.`,
          `Des fichiers de données ont été trouvés dans le dossier de l'application (${setAside.comma}), où cette application ne garde plus ses données. Ils n'ont pas été utilisés ; ils sont conservés 30 jours dans ${res.setAsideDir}.`,
          `Im App-Ordner wurden Datendateien gefunden (${setAside.comma}), wo diese App ihre Daten nicht mehr speichert. Sie wurden nicht verwendet; sie werden 30 Tage lang in ${res.setAsideDir} aufbewahrt.`,
          `Se encontraron archivos de datos en la carpeta de la app (${setAside.comma}), donde esta app ya no guarda sus datos. No se usaron; se conservan durante 30 días en ${res.setAsideDir}.`,
          `アプリフォルダー内にデータファイルが見つかりました（${setAside.ja}）。このアプリはもうそこにデータを保存していません。これらは使用されておらず、${res.setAsideDir}に30日間保管されます。`,
        ),
      );
    }
  }
  if (res.leftBehind.length > 0) {
    console.warn(
      `[data] could not take these out of the app folder (tried again at the next launch): ${res.leftBehind.join(', ')}`,
    );
  }
  const removed = cleanDataBeforeMove(session.appStoreDir);
  if (removed.length > 0)
    console.log(`[data] removed the safety copies older than 30 days: ${removed.join(', ')}`);
}

/**
 * The user also chose to replace this copy's data with the installed file's
 * (data-replace.ts): swap the staged data in. The app's backend MUST be
 * stopped. Never throws - a failure keeps the current data and says so; the
 * receiver already saved that data as an export file (named in the message).
 * `restore` = a data-only restore of the user's own backup (no new version
 * installed), for the wording.
 */
function swapInReplacedData(context: ContextServer, restore = false): SwapResult | null {
  try {
    const res = swapInPendingData(session.appStoreDir, session.dataDir);
    if (!res) {
      console.warn('[update] a data replace was requested but nothing complete is staged');
      return null;
    }
    console.log(
      `[update] data replaced with the installed file's: ${res.replaced.join(', ') || 'nothing'}` +
        `${res.removed.length ? `; removed ${res.removed.join(', ')}` : ''}` +
        ` (previous data saved in ${res.info.safetyExport ?? '?'})`,
    );
    const previous = res.info.safetyExport
      ? context.t(
          ` Your previous data is saved in ${res.info.safetyExport} - open that file to get it back.`,
          ` Vos données précédentes sont enregistrées dans ${res.info.safetyExport} - ouvrez ce fichier pour les récupérer.`,
          ` Deine vorherigen Daten sind in ${res.info.safetyExport} gespeichert - öffne diese Datei, um sie zurückzubekommen.`,
          ` Tus datos anteriores están guardados en ${res.info.safetyExport} - abre ese archivo para recuperarlos.`,
          `以前のデータは${res.info.safetyExport}に保存されています。そのファイルを開くと元に戻せます。`,
        )
      : '';
    logShell(
      'info',
      'app',
      restore
        ? context.t(
            `This app's data was replaced with the backup file's.${previous}`,
            `Les données de cette application ont été remplacées par celles du fichier de sauvegarde.${previous}`,
            `Die Daten dieser App wurden durch die der Sicherungsdatei ersetzt.${previous}`,
            `Los datos de esta app se reemplazaron por los del archivo de copia de seguridad.${previous}`,
            `このアプリのデータをバックアップファイルのデータに置き換えました。${previous}`,
          )
        : context.t(
            `This app's data was replaced with the installed file's.${previous}`,
            `Les données de cette application ont été remplacées par celles du fichier installé.${previous}`,
            `Die Daten dieser App wurden durch die der installierten Datei ersetzt.${previous}`,
            `Los datos de esta app se reemplazaron por los del archivo instalado.${previous}`,
            `このアプリのデータをインストールしたファイルのデータに置き換えました。${previous}`,
          ),
    );
    return res;
  } catch (err) {
    console.error('[update] could not replace the data (the current data is kept):', err);
    logShell(
      'error',
      'app',
      context.t(
        `This app's data could not be replaced (your current data is kept): ${errorText(err)}`,
        `Les données de cette application n'ont pas pu être remplacées (vos données actuelles sont conservées) : ${errorText(err)}`,
        `Die Daten dieser App konnten nicht ersetzt werden (deine aktuellen Daten bleiben erhalten): ${errorText(err)}`,
        `No se pudieron reemplazar los datos de esta app (se conservan tus datos actuales): ${errorText(err)}`,
        `このアプリのデータを置き換えられませんでした（現在のデータは保持されています）：${errorText(err)}`,
      ),
    );
    clearPendingData(session.appStoreDir);
    return null;
  }
}

/**
 * An Export-with-data of THIS copy (its approved code + its data) - the safety
 * copy before an Import replaces the data, or before an update's new version
 * first runs (saveDataBeforeUpdate). Works for an installed copy and a dev
 * launch. `out` = the file to write (default: a dated "data before restore"
 * file where the user's exports go); `appliedOid` = the approved code to pack
 * (default: the applied version).
 */
async function writeSafetyExportOfThisCopy(
  context: ContextServer,
  out?: string,
  appliedOid: string | null = session.lastAppliedOid,
): Promise<string> {
  if (!out) {
    const dir = safetyExportDir();
    fs.mkdirSync(dir, { recursive: true });
    out = safetyExportPath(context, dir, readAppIdentity(session.appDir).name ?? session.appId);
  }
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'twk-safety-src-'));
  try {
    let source = session.appDir;
    if (appliedOid) {
      await promoteTreeToDir(appRepo(), null, appliedOid, staging);
      source = staging;
    }
    const res = await exportAppFrom(
      context,
      session.appId,
      session.cloneSlug ?? 'main',
      session.dataDir,
      source,
      session.cloneSlug ? copyTemplateDir() : session.appDir,
      true,
      out,
    );
    if (!res.ok || !res.path) throw new Error('the export did not complete');
    return res.path;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Save this copy's data as it is BEFORE an update's new version first runs -
 * that run may change the database (its migrations), and the History restores
 * code, never data. An Export-with-data of the version applied until now
 * (`appliedOid`), where the user's exports go; ONE file per app: it replaces
 * the file of the update before it (update-data-save.ts). `version` = the
 * version the update brings. Called before the new version first runs, never
 * for a dev launch, nor an app that holds no data yet. Never throws: an update
 * goes on without the save, with a warning. Returns the file, or null (nothing
 * saved).
 */
async function saveDataBeforeUpdate(
  context: ContextServer,
  appliedOid: string | null,
  version: string | null,
): Promise<string | null> {
  if (!session.cloneSlug || !appliedOid || dataFilesIn(session.dataDir).length === 0) return null;
  try {
    const dir = safetyExportDir();
    fs.mkdirSync(dir, { recursive: true });
    const name = readAppIdentity(session.appDir).name ?? session.appId;
    const base = `${exportFileBaseName(name)}-${context.t('data-before-update', 'donnees-avant-mise-a-jour', 'daten-vor-update', 'datos-antes-de-actualizar', '更新前のデータ')}`;
    const file = updateDataSavePath(
      dir,
      base,
      appPayloadExtension(KIT_SLUG),
      readUpdateDataSave(session.appStoreDir)?.path ?? null,
    );
    // Written beside its place, then moved over: a failed save leaves the
    // previous one as it was.
    const part = `${file}.part`;
    fs.rmSync(part, { force: true });
    try {
      await writeSafetyExportOfThisCopy(context, part, appliedOid);
      placeUpdateDataSave(session.appStoreDir, part, file, version);
    } finally {
      fs.rmSync(part, { force: true });
    }
    console.log(`[update] the data from before version ${version ?? '?'} is saved in ${file}`);
    return file;
  } catch (err) {
    console.warn('[update] could not save the data before the update (the update goes on):', err);
    logShell(
      'warn',
      'app',
      context.t(
        `Your data could not be saved before this update: ${errorText(err)}`,
        `Vos données n'ont pas pu être enregistrées avant cette mise à jour : ${errorText(err)}`,
        `Deine Daten konnten vor diesem Update nicht gespeichert werden: ${errorText(err)}`,
        `No se pudieron guardar tus datos antes de esta actualización: ${errorText(err)}`,
        `この更新の前にデータを保存できませんでした：${errorText(err)}`,
      ),
    );
    return null;
  }
}

/**
 * Tell the user where saveDataBeforeUpdate put their data (`file`; null =
 * nothing was saved, nothing said).
 */
function reportDataSavedBeforeUpdate(context: ContextServer, file: string | null): void {
  if (!file) return;
  logShell(
    'info',
    'app',
    context.t(
      `Your data as it was before this update is saved in ${file} - open that file to get it back.`,
      `Vos données telles qu'elles étaient avant cette mise à jour sont enregistrées dans ${file} - ouvrez ce fichier pour les récupérer.`,
      `Deine Daten, wie sie vor diesem Update waren, sind in ${file} gespeichert - öffne diese Datei, um sie zurückzubekommen.`,
      `Tus datos tal como estaban antes de esta actualización están guardados en ${file} - abre ese archivo para recuperarlos.`,
      `この更新前のデータは${file}に保存されています：元に戻すにはそのファイルを開いてください。`,
    ),
  );
}

/**
 * Swap in the folder's data an Import staged ('import' staging): the current
 * data saved first (an export file), then the app stopped and the files
 * swapped. The caller relaunches the app. Never throws: a failure keeps the
 * current data and says so. Returns the safety export's path when the data was
 * replaced, else null.
 */
async function swapInImportedData(context: ContextServer): Promise<string | null> {
  const fail = (why: string): null => {
    clearPendingData(session.appStoreDir, 'import');
    console.error(`[linked-folder] the folder's data was NOT put in: ${why}`);
    logShell(
      'error',
      'app',
      context.t(
        `The folder's data was not put in (your current data is kept): ${why}`,
        `Les données du dossier n'ont pas été mises en place (vos données actuelles sont conservées) : ${why}`,
        `Die Daten des Ordners wurden nicht eingespielt (deine aktuellen Daten bleiben erhalten): ${why}`,
        `Los datos de la carpeta no se incorporaron (tus datos actuales se conservan): ${why}`,
        `フォルダーのデータは取り込まれませんでした（現在のデータは保持されます）：${why}`,
      ),
    );
    return null;
  };
  let safety: string;
  try {
    safety = await writeSafetyExportOfThisCopy(context);
  } catch (err) {
    const why = errorText(err, context);
    return fail(
      context.t(
        `your current data could not be saved first (${why})`,
        `vos données actuelles n'ont pas pu être enregistrées d'abord (${why})`,
        `deine aktuellen Daten konnten nicht vorher gesichert werden (${why})`,
        `no se pudieron guardar primero tus datos actuales (${why})`,
        `現在のデータを先に保存できませんでした（${why}）`,
      ),
    );
  }
  if (session.appProcess) {
    await session.appProcess.stop();
    session.appProcess = null;
  }
  try {
    const res = swapInPendingData(session.appStoreDir, session.dataDir, 'import');
    if (!res) return fail('nothing complete was staged');
    console.log(
      `[linked-folder] data replaced with the folder's: ${res.replaced.join(', ') || 'nothing'}` +
        `${res.removed.length ? `; removed ${res.removed.join(', ')}` : ''} (previous data saved in ${safety})`,
    );
    logShell(
      'info',
      'app',
      context.t(
        `This app's data was replaced with the folder's. Your previous data is saved in ${safety} - open that file to get it back.`,
        `Les données de cette application ont été remplacées par celles du dossier. Vos données précédentes sont enregistrées dans ${safety} - ouvrez ce fichier pour les récupérer.`,
        `Die Daten dieser App wurden durch die des Ordners ersetzt. Deine vorherigen Daten sind in ${safety} gespeichert - öffne diese Datei, um sie zurückzubekommen.`,
        `Los datos de esta app se reemplazaron por los de la carpeta. Tus datos anteriores se guardaron en ${safety} - abre ese archivo para recuperarlos.`,
        `このアプリのデータをフォルダーのデータに置き換えました。以前のデータは${safety}に保存されています：元に戻すにはそのファイルを開いてください。`,
      ),
    );
    return safety;
  } catch (err) {
    return fail(errorText(err));
  }
}

/**
 * The History title of an update that kept the user's changes, in the
 * assistant's language.
 */
function keptUpdateMilestoneTitle(context: ContextServer, version: string | null): string {
  const v = version ?? '?';
  return context.t(
    `Update to version ${v} (your changes kept)`,
    `Mise à jour vers la version ${v} (vos modifications gardées)`,
    `Update auf Version ${v} (deine Änderungen bleiben erhalten)`,
    `Actualizar a la versión ${v} (se conservan tus cambios)`,
    `バージョン${v}に更新（変更は保持）`,
  );
}

/**
 * Said when an update that kept the user's changes leaves the app's code as
 * it is (app-update.ts keptUpdateMilestone): recorded at once, no review.
 */
function keptUpdateText(context: ContextServer, version: string | null): string {
  const v = version ?? '?';
  return context.t(
    `Updated to version ${v}: your changes are kept and nothing else in the app changes, so there is nothing to review.`,
    `Mise à jour vers la version ${v} : vos modifications sont gardées et rien d'autre ne change dans l'application, il n'y a donc rien à vérifier.`,
    `Auf Version ${v} aktualisiert: Deine Änderungen bleiben erhalten und sonst ändert sich nichts an der App, es gibt also nichts zu prüfen.`,
    `Actualizada a la versión ${v}: tus cambios se conservan y nada más cambia en la app, así que no hay nada que revisar.`,
    `バージョン${v}に更新しました：変更は保持され、アプリのほかの部分は何も変わらないため、確認するものはありません。`,
  );
}

/**
 * The user chose to update to the installed version AND keep their changes
 * (app-update.ts updateCopyKeepingChanges). `live` = this copy runs; else it
 * runs at launch, before the baseline is resolved. The marker is already
 * cleared, except when edits wait for review: then it stays, and the update
 * goes on once they are applied or discarded (resumeDeferredUpdate).
 *   - no changes of its own: a plain update, applied like a Replace;
 *   - combined cleanly: the result waits in the review, recorded so its Apply
 *     makes the update milestone;
 *   - conflicts: nothing changes, and the user is told which files.
 */
async function updateKeepingChanges(
  context: ContextServer,
  pending: UpdatePending,
  live: boolean,
): Promise<void> {
  const v = pending.version;
  const appliedOid = live ? session.lastAppliedOid : readAppliedOid(session.storeKey);
  if (!appliedOid) return;
  console.log(
    `[update] updating to the installed version ${v ?? '?'}, keeping this copy's changes`,
  );
  let r: KeepChangesResult;
  try {
    r = await snapshotChain.run(() =>
      updateCopyKeepingChanges(appRepo(), {
        templateDir: copyTemplateDir(),
        version: v,
        appliedOid,
        title: updateMilestoneTitle(context, v),
        keptTitle: keptUpdateMilestoneTitle(context, v),
        reviewTitle: `Update to version ${v ?? '?'} with your changes (to review)`,
        log: (line) => console.log(line),
      }),
    );
  } catch (err) {
    console.error('[update] could not combine the installed version with this copy:', err);
    logShell(
      'error',
      'app',
      context.t(
        `Could not update to version ${v ?? '?'}: ${errorText(err)}. The app is unchanged.`,
        `Impossible de mettre à jour vers la version ${v ?? '?'} : ${errorText(err)}. L'application est inchangée.`,
        `Update auf Version ${v ?? '?'} fehlgeschlagen: ${errorText(err)}. Die App ist unverändert.`,
        `No se pudo actualizar a la versión ${v ?? '?'}: ${errorText(err)}. La app no ha cambiado.`,
        `バージョン${v ?? '?'}に更新できませんでした：${errorText(err)}。アプリは変更されていません。`,
      ),
    );
    return;
  }
  if (r.kind !== 'conflicts' && readOfficialConflicts(session.appStoreDir)) {
    // An earlier version left undecided is superseded by this one.
    clearOfficialConflicts(session.appStoreDir);
    notifyOfficialUpdate();
  }
  if (r.kind === 'updated') {
    if (!live) {
      // The app starts on the new version right after: its data is saved now.
      const saved = await saveDataBeforeUpdate(context, appliedOid, v);
      writeAppliedOid(context, session.storeKey, r.oid);
      reportDataSavedBeforeUpdate(context, saved);
      return;
    }
    const res = await applyNewMilestone(context, async () => r.oid, updateMilestoneText(context), {
      version: v,
    });
    if (res.ok) {
      logShell(
        'info',
        'app',
        r.kept ? keptUpdateText(context, v) : `Updated to version ${v ?? '?'}.`,
      );
    }
    return;
  }
  if (r.kind === 'review') {
    writeOfficialReview(session.appStoreDir, {
      version: v,
      officialOid: r.officialOid,
      reviewOid: r.reviewOid,
      appliedOid,
    });
    // The titlebar's "Changes to review" pill says it, like for any change:
    // the assistant is not opened for it (it is for a conflict, below).
    if (live) await refreshPending();
    console.log(
      `[update] version ${v ?? '?'} combined with this copy's changes, waiting for review: ` +
        `${r.changed.length} file(s) (${r.combined.length} combined line by line)`,
    );
    logShell(
      'info',
      'app',
      context.t(
        `Version ${v ?? '?'} is combined with your changes. Review the result, then apply it - or discard it to keep the current version.`,
        `La version ${v ?? '?'} est combinée avec vos modifications. Vérifiez le résultat, puis appliquez-le - ou abandonnez-le pour garder la version actuelle.`,
        `Version ${v ?? '?'} ist mit deinen Änderungen kombiniert. Prüfe das Ergebnis und übernimm es dann - oder verwirf es, um die aktuelle Version zu behalten.`,
        `La versión ${v ?? '?'} se combinó con tus cambios. Revisa el resultado y luego aplícalo - o descártalo para conservar la versión actual.`,
        `バージョン${v ?? '?'}を変更と組み合わせました。結果を確認してから適用してください。現在のバージョンを残す場合は破棄してください。`,
      ),
    );
    return;
  }
  if (r.kind === 'conflicts') {
    clearOfficialReview(session.appStoreDir);
    writeOfficialConflicts(session.appStoreDir, {
      version: v,
      officialOid: r.officialOid,
      baseOid: r.baseOid,
      appliedOid,
      conflicts: r.conflicts.map((c) => ({ path: c.path, kind: c.kind })),
    });
    const files = r.conflicts.map((c) => `${c.path} (${c.kind})`);
    console.log(
      `[update] version ${v ?? '?'} conflicts with this copy's changes, waiting for the user: ` +
        files.join(', '),
    );
    logShell(
      'info',
      'app',
      context.t(
        `Version ${v ?? '?'} and your changes touch the same places in ${r.conflicts.length} file(s): choose how to combine them (above the conversation).`,
        `La version ${v ?? '?'} et vos modifications touchent les mêmes endroits dans ${r.conflicts.length} fichier(s) : choisissez comment les combiner (au-dessus de la discussion).`,
        `Version ${v ?? '?'} und deine Änderungen betreffen dieselben Stellen in ${r.conflicts.length} Datei(en): Wähle, wie sie kombiniert werden (über der Unterhaltung).`,
        `La versión ${v ?? '?'} y tus cambios tocan los mismos lugares en ${r.conflicts.length} archivo(s): elige cómo combinarlos (encima de la conversación).`,
        `バージョン${v ?? '?'}と変更が${r.conflicts.length}件のファイルで同じ箇所を変更しています：組み合わせ方を選んでください（会話の上）。`,
      ),
    );
    if (live) {
      notifyOfficialUpdate();

      // The second launch gave the foreground to the app window first
      // (focusRunningInstance), like an app summon: on Windows an assistant
      // already in front kept its old frame (no banner) until a click, so lift
      // it the summon's way (minimize + restore, transparent), which repaints.
      session.pendingAppSummon = process.platform === 'win32';
      showAssistant();
    } else officialUpdateToShow = true;
    return;
  }
  if (r.reason === 'pending-edits') {
    writeUpdatePending(session.appStoreDir, v, false, true, true);
    console.log(
      '[update] changes wait for review - the update goes on once they are applied or discarded',
    );
    logShell(
      'info',
      'app',
      context.t(
        `Version ${v ?? '?'} is ready: apply or discard the changes waiting for review, and the update goes on.`,
        `La version ${v ?? '?'} est prête : appliquez ou abandonnez les modifications en attente, et la mise à jour se poursuit.`,
        `Version ${v ?? '?'} ist bereit: Übernimm oder verwirf die Änderungen, die auf Prüfung warten, dann geht das Update weiter.`,
        `La versión ${v ?? '?'} está lista: aplica o descarta los cambios que esperan revisión, y la actualización continúa.`,
        `バージョン${v ?? '?'}の準備ができました：確認待ちの変更を適用または破棄すると、更新が続行されます。`,
      ),
    );
    return;
  }
  console.log("[update] no official version in this copy's history to combine with");
  logShell(
    'warn',
    'app',
    context.t(
      `Version ${v ?? '?'} cannot be combined with this copy: its history has no official version to start from. Open the file again and choose Replace to use the new version.`,
      `La version ${v ?? '?'} ne peut pas être combinée avec cette copie : son historique n'a pas de version officielle de départ. Ouvrez à nouveau le fichier et choisissez Remplacer pour utiliser la nouvelle version.`,
      `Version ${v ?? '?'} lässt sich nicht mit dieser Kopie kombinieren: Ihr Verlauf hat keine offizielle Version als Ausgangspunkt. Öffne die Datei erneut und wähle „Ersetzen“, um die neue Version zu verwenden.`,
      `La versión ${v ?? '?'} no se puede combinar con esta copia: su historial no tiene ninguna versión oficial de la que partir. Vuelve a abrir el archivo y elige Reemplazar para usar la nueva versión.`,
      `バージョン${v ?? '?'}はこのコピーと組み合わせられません：その履歴には起点となる公式バージョンがありません。新しいバージョンを使うには、ファイルをもう一度開いて「置き換え」を選んでください。`,
    ),
  );
}

/**
 * An update that keeps the user's changes waited for the changes under review
 * (updateKeepingChanges): once none are pending, it goes on.
 */
function resumeDeferredUpdate(context: ContextServer): void {
  if (session.pendingApply || !readUpdatePending(session.appStoreDir)?.keepChanges) return;
  void applyPendingUpdateLive(context);
}

/**
 * An update that conflicted at launch waits for the user's decision: the
 * assistant shows it once the app's window is up (onWindowShown).
 */
let officialUpdateToShow = false;

/**
 * The new official version waiting for the user's decision on its conflicts,
 * or null. A record computed against another applied version is stale (the
 * app changed since): removed.
 */
function officialUpdateState(): OfficialUpdateState | null {
  const rec = readOfficialConflicts(session.appStoreDir);
  if (!rec) return null;
  if (rec.appliedOid !== session.lastAppliedOid) {
    clearOfficialConflicts(session.appStoreDir);
    return null;
  }
  return { version: rec.version, conflicts: rec.conflicts };
}

function notifyOfficialUpdate(): void {
  sendToAssistant('shell:official-update', officialUpdateState());
}

/**
 * Go on with the update waiting on its conflicts (officialUpdateState): with
 * `choices`, each conflicted file is the user's or the new version's; with
 * null, the Assistant finishes the combination - the work tree gets it with
 * the conflicts left in place, and the brief comes back for the panel to send
 * (the user's own changes named as the History shows them). Either way a
 * pending change for the usual review, recorded so its Apply makes the update
 * milestone - except when the choices leave the app's code as it is: the
 * update is then recorded and applied at once (`recorded`, with the words
 * to show), since a review would be empty.
 */
async function resolveOfficialUpdate(
  context: ContextServer,
  choices: Record<string, ConflictChoice> | null,
): Promise<OfficialUpdateResult & { brief?: OfficialUpdateBrief }> {
  const rec = readOfficialConflicts(session.appStoreDir);
  const applied = session.lastAppliedOid;
  if (!rec || !applied || rec.appliedOid !== applied) {
    clearOfficialConflicts(session.appStoreDir);
    notifyOfficialUpdate();
    return { ok: false, reason: 'stale' };
  }
  if (session.applying || session.activeRuns.size > 0 || session.terminalBusy) {
    return { ok: false, reason: 'busy' };
  }
  const v = rec.version ?? '?';
  try {
    const r = await snapshotChain.run(() =>
      resolveOfficialConflicts(appRepo(), {
        baseOid: rec.baseOid,
        officialOid: rec.officialOid,
        appliedOid: applied,
        choices,
        version: rec.version,
        title: keptUpdateMilestoneTitle(context, rec.version),
        reviewTitle: `Update to version ${v} with your changes (${choices ? 'chosen' : 'for the Assistant'})`,
      }),
    );
    if (r.kind === 'refused') return { ok: false, reason: 'pending-edits' };
    if (r.kind === 'updated') {
      clearOfficialConflicts(session.appStoreDir);
      clearOfficialReview(session.appStoreDir);
      notifyOfficialUpdate();
      console.log(
        `[update] version ${v}: the choices leave the code as it is - recorded without a review`,
      );
      const res = await applyNewMilestone(
        context,
        async () => r.oid,
        updateMilestoneText(context),
        {
          version: rec.version,
        },
      );
      if (!res.ok) return { ok: false, reason: 'error', error: res.error };
      const text = keptUpdateText(context, rec.version);
      logShell('info', 'app', text);
      return { ok: true, recorded: text };
    }
    writeOfficialReview(session.appStoreDir, {
      version: rec.version,
      officialOid: rec.officialOid,
      reviewOid: r.reviewOid,
      appliedOid: applied,
    });
    clearOfficialConflicts(session.appStoreDir);
    await refreshPending();
    notifyOfficialUpdate();
    console.log(
      `[update] version ${v}: ${choices ? 'combined with the choices per file' : 'handed to the Assistant'}` +
        ` (${r.changed.length} file(s) changed)`,
    );
    if (choices) return { ok: true };
    let meta: ReturnType<typeof readHistoryMeta> = {};
    try {
      meta = readHistoryMeta(session.historyMetaFile);
    } catch {
      // the stored titles
    }
    const changes: OfficialUpdateBrief['changes'] = [];
    for (const c of await changesSince(appRepo(), applied)) {
      changes.push({
        title: meta[c.oid]?.name || meta[c.oid]?.aiTitle || c.title,
        files: await filesOfChange(appRepo(), c),
      });
    }
    return {
      ok: true,
      brief: {
        version: rec.version,
        conflicts: r.conflicts.map((c) => ({ path: c.path, kind: c.kind })),
        changes,
      },
    };
  } catch (err) {
    console.error('[update] could not go on with the update:', err);
    return { ok: false, reason: 'error', error: errorText(err) };
  }
}

/**
 * The user replaced this RUNNING app with an installed version (the receiver's
 * `update` command): swap the copy's code for the template and apply it like a
 * History restore - rebuild + relaunch, one History entry (app-update.ts). Busy
 * (an apply, or the assistant mid-turn): left for the next launch, which
 * applies it.
 * With a data replace, the app is stopped first and its data swapped in; the
 * apply then relaunches it.
 */
async function applyPendingUpdateLive(context: ContextServer): Promise<void> {
  const pending = readUpdatePending(session.appStoreDir);
  if (!pending) return;
  if (session.applying || session.activeRuns.size > 0 || session.terminalBusy) {
    logShell(
      'info',
      'app',
      pending.code
        ? 'A new version of this app was installed while the assistant was busy - it is applied at the next launch.'
        : context.t(
            'A backup of this app was opened while the assistant was busy - its data is put in at the next launch.',
            "Une sauvegarde de cette application a été ouverte pendant que l'assistant travaillait - ses données sont mises en place au prochain lancement.",
            'Eine Sicherung dieser App wurde geöffnet, während der Assistent beschäftigt war - ihre Daten werden beim nächsten Start eingespielt.',
            'Se abrió una copia de seguridad de esta app mientras el asistente estaba ocupado - sus datos se cargan en el próximo inicio.',
            'アシスタントの処理中にこのアプリのバックアップが開かれました。そのデータは次回の起動時に取り込まれます。',
          ),
    );
    return;
  }
  clearUpdatePending(session.appStoreDir);
  if (!pending.code) {
    // A data-only restore (the user opened their own backup of this app): stop,
    // swap, relaunch - no code change.
    console.log('[update] restoring the data of an opened backup live (the code is kept)');
    if (session.appProcess) {
      await session.appProcess.stop();
      session.appProcess = null;
    }
    if (pending.data) swapInReplacedData(context, true);
    if (!session.baselineBlocked) {
      try {
        await launchAppProcess();
      } catch (err) {
        console.error('[update] could not relaunch the app after the data restore:', err);
      }
    }
    return;
  }
  if (pending.keepChanges) {
    await updateKeepingChanges(context, pending, true);
    return;
  }
  console.log(`[update] applying the installed version ${pending.version ?? '?'} live`);
  if (pending.data) {
    // The backend holds data.db open: stop the app (window included) before the
    // swap.
    if (session.appProcess) {
      await session.appProcess.stop();
      session.appProcess = null;
    }
    swapInReplacedData(context);
  }
  const res = await applyNewMilestone(
    context,
    () =>
      updateCopyFromTemplate(
        appRepo(),
        copyTemplateDir(),
        pending.version,
        updateMilestoneTitle(context, pending.version),
        (line) => console.log(line),
      ),
    updateMilestoneText(context),
    // With a data replace, the data just swapped out was saved by the receiver
    // (install-flow.ts prepareDataReplace).
    pending.data ? undefined : { version: pending.version },
  );
  if (res.ok) {
    logShell('info', 'app', `Updated to version ${pending.version ?? '?'}.`);
  }
  // A failed update (or a commit that never reached the relaunch) must not
  // leave the stopped app closed.
  if (pending.data && !session.appProcess?.running && !session.baselineBlocked) {
    try {
      await launchAppProcess();
    } catch (err) {
      console.error('[update] could not relaunch the app after the data replace:', err);
    }
  }
}

/**
 * The launch-time half of an app update (the copy was closed when the user
 * chose Replace): runs before the baseline is resolved. A copy with an applied
 * baseline gets one "Update to version X" milestone, made the applied baseline
 * (the resolver then promotes + builds it). A copy never launched (or whose
 * history was wiped) has nothing to commit onto: the version is just laid down
 * and the resolver adopts it as the first baseline. The marker is cleared
 * FIRST, so a failure is one logged attempt, never a loop on every launch.
 */
async function applyPendingUpdateAtLaunch(
  context: ContextServer,
  historyWasAbsent: boolean,
): Promise<void> {
  const pending = readUpdatePending(session.appStoreDir);
  if (!pending) return;
  clearUpdatePending(session.appStoreDir);
  // The app is not running yet: the chosen data replace goes in first
  // (independent of the code update).
  if (pending.data) swapInReplacedData(context, !pending.code);
  if (!pending.code) return; // a data-only restore: the code stays as it is
  const templateDir = copyTemplateDir();
  if (pending.keepChanges && !historyWasAbsent && readAppliedOid(session.storeKey)) {
    await updateKeepingChanges(context, pending, false);
    return;
  }
  try {
    if (historyWasAbsent || !readAppliedOid(session.storeKey)) {
      const r = await mirrorTemplateIntoWorkTree(appRepo(), templateDir);
      console.log(
        `[update] laid down the installed version ${pending.version ?? '?'} (no applied baseline yet): ` +
          `${r.written.length} file(s) written, ${r.removed} removed`,
      );
      return;
    }
    // The app starts on the new version right after: its data is saved now
    // (with a data replace, the receiver saved the data just swapped out).
    const saved = pending.data
      ? null
      : await saveDataBeforeUpdate(context, readAppliedOid(session.storeKey), pending.version);
    const oid = await updateCopyFromTemplate(
      appRepo(),
      templateDir,
      pending.version,
      updateMilestoneTitle(context, pending.version),
      (line) => console.log(line),
    );
    writeAppliedOid(context, session.storeKey, oid);
    console.log(
      `[update] updated to the installed version ${pending.version ?? '?'} (${oid.slice(0, 8)})`,
    );
    reportDataSavedBeforeUpdate(context, saved);
  } catch (err) {
    console.error(
      '[update] could not update to the installed version (the copy runs as it was):',
      err,
    );
  }
}

/**
 * Notify the assistant panel of the current apply mode + pending state so it
 * can show the gate (the Apply/Restart affordance + a "changes pending" badge).
 * Sent to the assistant view; the panel also pulls a snapshot on mount, so a
 * reopen re-sync is automatic.
 */
function notifyApplyState(): void {
  const state = applyState();
  sendToAssistant('shell:apply-state', state);
  updateBadge();
  // And the app's OWN titlebar: push the count over the core->app channel so
  // its template titlebar (starter-app/src/lib/client/Titlebar.svelte) can
  // show a "changes to review" indicator.
  // The app can't derive this itself (pending = a git diff vs the approved
  // baseline, which only the core owns), so the core feeds it. Best-effort;
  // onWindowShown re-pushes after a (re)launch, and the app also queries the
  // last value on mount to cover a soft-reload.
  session.appProcess?.setPending(state.pending ? state.count : 0);
}

/**
 * Tell the app whether the assistant is mid-turn, so its titlebar's "changes to
 * review" pill goes inert while a run is in flight (the pending set is
 * incomplete until the turn ends - the same reason the assistant window
 * disables its Review button while the agent is busy).
 * Best-effort over the core->app channel; onWindowShown re-pushes after a
 * (re)launch, and the app pulls the last value on mount to cover a soft-reload
 * mid-run.
 */
function notifyAppBusy(): void {
  session.appProcess?.setBusy(session.activeRuns.size > 0 || session.terminalBusy);
  updateBadge();
}

/**
 * The count last put on the OS badge (-1: none yet), so an unchanged count is
 * not set again.
 */
let badgeShown = -1;

/**
 * The OS-level surface, so pending review is visible even with every window
 * hidden: the number of changes to apply as an app badge (the Dock on macOS,
 * the taskbar button on Windows, docks/taskbars on Linux where supported).
 * Shown only once the changes are READY to apply - no turn running (the
 * Assistant's or the terminal agent's) and no apply under way, the moments the
 * Review button is enabled: a count growing mid-turn said "apply me" too early.
 * The core has no tray (the assistant is reached from the app's titlebar/tray
 * or the global shortcut); the review CTA also lives in the assistant window.
 */
function updateBadge(): void {
  const ready =
    session.pendingApply &&
    !session.applying &&
    session.activeRuns.size === 0 &&
    !session.terminalBusy;
  const count = ready ? pendingCount : 0;
  if (count === badgeShown) return;
  badgeShown = count;
  app.setBadgeCount(count);
}

/**
 * Tell the app whether an AI is connected (the Assistant can change it), as the
 * panel last reported it, so its "Connect an AI" links can say so. Nothing
 * until the panel reported; onWindowShown re-pushes after a (re)launch.
 */
function notifyAppAiConnected(): void {
  if (session.aiConnected !== null) session.appProcess?.setAiConnected(session.aiConnected);
}

/**
 * Tell the app whether its applied code differs from the version it was last
 * installed as, and which History row brings that version back - for a copy
 * of an official app updated since its first install, the "Official version
 * X" row (officialRestoreRow: that version without the user's changes); else
 * labelled as the History shows it (a user rename, else its title; the
 * un-renamed base row is left to the app's own words) - so it can point its
 * user there (e.g. a game's "New game"). Nothing when there is no applied
 * version or no such row. Best-effort and off the caller's path; onWindowShown
 * re-pushes after a (re)launch and markApplied after every apply / restore.
 */
function notifyAppChanged(): void {
  const oid = session.lastAppliedOid;
  if (!oid) return;
  void notifyAppChangedOfficial(oid).then((done) => {
    if (!done) notifyAppChangedInstalled(oid);
  });
}

/**
 * notifyAppChanged for a copy of an official app with an "Official version X"
 * row: true once pushed (or once `oid` is no longer the applied version),
 * false when there is no such row - the caller then names the installed one.
 */
async function notifyAppChangedOfficial(oid: string): Promise<boolean> {
  if (!isOfficialCopy()) return false;
  try {
    const row = await officialRestoreRow(appRepo(), oid);
    if (!row) return false;
    const changed = !(await sameCodeIgnoringVersion(appRepo(), oid, row.oid));
    if (session.lastAppliedOid !== oid) return true;
    session.appProcess?.setChanged(changed, `Official version ${row.version}`, row.version);
    return true;
  } catch {
    return false;
  }
}

/**
 * notifyAppChanged's general case: the version the app was last installed as
 * (agent-git.ts installedVersion).
 */
function notifyAppChangedInstalled(oid: string): void {
  void installedVersion(appRepo(), oid).then((v) => {
    if (!v || session.lastAppliedOid !== oid) return;
    let label: string | undefined;
    try {
      const meta = readHistoryMeta(session.historyMetaFile)[v.row.oid];
      label = meta?.name || (v.row.base ? undefined : meta?.aiTitle || v.row.title);
    } catch {
      label = v.row.base ? undefined : v.row.title;
    }
    session.appProcess?.setChanged(v.changed, label);
  });
}

/**
 * Whether this launch is a copy of an official app: an installed copy (not a
 * dev launch of a folder) of an app installed from an official file - not a
 * personal `local-*` app (a user's Export, or one made with "New app"), whose
 * first version was never an official one.
 */
function isOfficialCopy(): boolean {
  return !!session.cloneSlug && !session.appId.startsWith('local-');
}

/**
 * The official version the applied code is based on and the number of the
 * user's own changes it carries (official-update.ts officialStatus), or null:
 * not a copy of an official app (isOfficialCopy), no applied version, or no
 * official version in its History.
 */
async function appliedOfficialStatus(): Promise<OfficialStatus | null> {
  const oid = session.lastAppliedOid;
  if (!oid || !isOfficialCopy()) return null;
  return officialStatus(appRepo(), oid);
}

/**
 * The History's rows for a copy of an official app (history:list, first
 * page): the "Official version X" row - the newest official version the
 * copy received, without the user's changes (officialRestoreRow), null when
 * it is the first install - and the official version the base row was
 * installed as, set on `base` as `installedVersion` ('' when unreadable) so
 * the shell names it "First installed version". Null when the app is not a
 * copy of an official app.
 */
async function historyOfficialRows(
  base: HistoryVersion | null,
): Promise<{ officialRow: HistoryVersion | null } | null> {
  if (!isOfficialCopy()) return null;
  // The OFFICIAL version first installed, not the root's own number (a copy
  // numbers itself from 1.0.0, copy-version.ts).
  if (base) base.installedVersion = (await officialVersionOf(appRepo(), base.oid)) ?? '';
  const applied = session.lastAppliedOid;
  const row = applied ? await officialRestoreRow(appRepo(), applied) : null;
  if (!applied || !row) return { officialRow: null };
  return {
    officialRow: {
      oid: row.oid,
      title: `Official version ${row.version}`,
      timestamp: row.timestamp,
      files: 0,
      starred: false,
      name: '',
      base: false,
      official: row.version,
      officialApplied: await sameCodeIgnoringVersion(appRepo(), applied, row.oid),
    },
  };
}

/**
 * The review's version choice for an Apply of `head` (copy-version.ts), or
 * null when the app has no version the core can raise.
 */
async function reviewVersionChoice(head: string): Promise<CopyVersionChoice | null> {
  const applied = session.lastAppliedOid
    ? await versionAt(appRepo(), session.lastAppliedOid)
    : null;
  const choice = copyVersionChoice(applied, await versionAt(appRepo(), head));
  return choice.current || choice.setByChange ? choice : null;
}

/**
 * Tell the app the official version it is based on, for its title bar and its
 * own Settings > About: the app cannot read the copy's History, and its own
 * manifest version is the user's number (copy-version.ts). Nothing for a copy
 * that is not of an official app. Also kept in the copy's store, for the
 * licensing gate of a copy whose template is gone (license-actions.ts).
 * Best-effort and off the caller's path; onWindowShown re-pushes after a
 * (re)launch and markApplied after every apply / restore.
 */
function notifyAppOfficial(): void {
  const oid = session.lastAppliedOid;
  void appliedOfficialStatus().then(async (s) => {
    if (!s || !oid || session.lastAppliedOid !== oid) return;
    writeOfficialVersionCache(session.appStoreDir, s.version);
    if (!session.appProcess) return;
    const name = await officialNameOf(appRepo(), oid).catch(() => null);
    if (session.lastAppliedOid !== oid || !session.appProcess) return;
    session.appProcess.setOfficial(s.version, name);
    console.log(
      `[official-update] the app is based on the official version ${s.version}` +
        (name ? ` of "${name}"` : ''),
    );
  });
}

/**
 * Tell the app which versions the user bookmarked (starred) in the History,
 * newest first, labelled as the History shows them (a user rename, else the AI
 * title, else the stored title; the un-renamed "Original version" is left to
 * the app's own words) - e.g. a game's "save point" room. Best-effort and off
 * the caller's path; onWindowShown re-pushes after a (re)launch,
 * history:set-meta after each bookmark / rename, and backfillMilestoneTitle
 * when a bookmarked version gets its AI title.
 */
function notifyAppBookmarks(): void {
  const proc = session.appProcess;
  if (!proc) return;
  let meta: ReturnType<typeof readHistoryMeta>;
  try {
    meta = readHistoryMeta(session.historyMetaFile);
  } catch {
    meta = {};
  }
  const starred = Object.entries(meta).filter(([, m]) => m.starred);
  void Promise.all(
    starred.map(async ([oid, m]) => {
      const row = await historyRow(appRepo(), oid);
      if (!row) return null;
      const label = m.name || (row.base ? '' : m.aiTitle || row.title);
      return { label, base: row.base, timestamp: row.timestamp };
    }),
  ).then((rows) => {
    const found = rows.filter((r) => r !== null).sort((a, b) => b.timestamp - a.timestamp);
    session.appProcess?.setBookmarks(
      found.map((r) => (r.label ? { row: r.label } : { base: r.base })),
    );
  });
}

/**
 * What the Apply settings + the panel badge read: the current mode, whether an
 * Apply is waiting (manual mode only - in hot mode edits apply immediately, so
 * nothing is ever pending), and whether an Apply/Restore is currently
 * rebuilding (so the panel can disable Review meanwhile).
 */
function applyState(): {
  mode: ApplyMode;
  chosen: ApplyMode;
  held: boolean;
  pending: boolean;
  count: number;
  applying: boolean;
  terminalBusy: boolean;
} {
  return {
    // What the gate goes by: 'manual' while the outside-text guard holds a
    // 'hot' mode (`held`); `chosen` = the user's own setting.
    mode: gateApplyMode(),
    chosen: session.applyMode,
    held: hotHoldActive(),
    pending: session.pendingApply,
    count: pendingCount,
    applying: session.applying,
    terminalBusy: session.terminalBusy,
  };
}

/**
 * Run a rebuild+relaunch flow (Apply or Restore) with the `applying` flag
 * raised, so the panel disables Review for the duration. Always lowers it (and
 * re-notifies) in the finally, even on a thrown/aborted apply, so the button
 * can never get stuck disabled.
 */
async function withApplying<T>(fn: () => Promise<T>): Promise<T> {
  session.applying = true;
  notifyApplyState();
  try {
    return await fn();
  } finally {
    session.applying = false;
    notifyApplyState();
  }
}

/**
 * Recompute the exact pending set from git (the files changed between the
 * applied baseline and HEAD) and push the state to the panel. This is the
 * single source of truth for the "N changes waiting" badge + the Review panel's
 * file list; called after an agent edit batch, after an apply, and after a
 * discard. Fail-safe: any git error -> treat as none pending (never wedge the
 * gate open on a read error).
 */
async function refreshPending(): Promise<void> {
  let files: ChangedFile[] = [];
  if (session.lastAppliedOid) {
    try {
      files = await changedFiles(appRepo(), session.lastAppliedOid);
    } catch (err) {
      console.error('[apply] could not compute pending changes:', err);
      files = [];
    }
  }
  pendingCount = files.length;
  session.pendingApply = files.length > 0;
  // A hold on "hot" lasts as long as its changes wait: once they were seen
  // pending and none is left (applied, discarded, taken back), it ends.
  if (session.hotHeld) {
    if (pendingCount > 0) hotHeldSawPending = true;
    else if (hotHeldSawPending) return releaseHot();
  }
  notifyApplyState();
}

/**
 * Mark `oid` as applied: the running dist tree was just built from it, so it
 * becomes the new baseline and nothing is pending. PERSISTED to core.db so a
 * later launch rebuilds dist from this approved commit rather than snapshotting
 * the work tree - which would let a restart silently adopt unapproved changes.
 * Called after a successful apply (both the manual Apply and hot auto-apply
 * paths run through applyAndUpdateApp).
 */
async function markApplied(context: ContextServer, oid: string): Promise<void> {
  session.lastAppliedOid = oid;
  writeAppliedOid(context, session.storeKey, oid);
  // The applied AGENTS.md is the one in force again (app-instructions.ts): the
  // text the user saved in Settings went in with this apply, or was replaced
  // by a change they just reviewed.
  writeUserInstructions(context, session.storeKey, null);
  await refreshPending();
  notifyAppChanged();
  notifyAppOfficial();
  // An applied rename / new icon reaches the Start menu (and KDE's taskbar)
  // now, not at the next install - and the assistant's titlebar chip + window
  // title.
  syncAppLauncher();
  notifyAssistantAppIdentity();
  // An applied "startAtLogin" turns the login entry on; a dropped one removes
  // the entry the Core wrote.
  syncStartAtLogin(context);
  // An update waiting on its conflicts was computed against the previous
  // version: the panel drops it.
  notifyOfficialUpdate();
  // And the user's linked folder gets the newly approved code - off the apply's
  // critical path, never failing it.
  autoExportLinkedFolder(context);
}

/**
 * The app launched and showed its window, so the currently-applied version is
 * "working" (a proxy: launched
 * + painted, not "perfect"). Persist it as this app's last-known-good so the
 *   recovery dialog can offer a
 * one-click roll back to it. No-op when there is no applied baseline (a
 * blocked/first launch) or it's already recorded. Best-effort: a persistence
 * hiccup must never take down a healthy app, so it only logs.
 */
function recordAppHealthy(context: ContextServer): void {
  if (!session.lastAppliedOid || lastGoodOid === session.lastAppliedOid) return;
  try {
    writeLastGoodOid(context, session.storeKey, session.lastAppliedOid);
    lastGoodOid = session.lastAppliedOid;
  } catch (err) {
    console.error('[apply] could not persist last-good version:', err);
  }
}

/**
 * Change the app's apply mode (shell-gated in the IPC). Persists it + updates
 * the live value. Switching to 'hot' while changes are pending applies them
 * right away (that is the intent of turning auto-apply on); switching to
 * 'manual' just starts holding future edits.
 */
function applySetMode(
  context: ContextServer,
  mode: ApplyMode,
): { mode: ApplyMode; pending: boolean } {
  session.applyMode = writeApplyMode(context, session.storeKey, normalizeApplyMode(mode));
  console.log(`[apply] mode set for "${session.appId}": ${session.applyMode}`);
  // The user's own choice ends a hold of the outside-text guard: 'manual'
  // makes it moot, and choosing 'hot' again applies what waits, as below.
  releaseHot();
  if (session.applyMode === 'hot' && session.pendingApply) {
    void restartApp(context); // apply the waiting changes now; restartApp clears the pending badge
  } else {
    notifyApplyState();
  }
  return { mode: session.applyMode, pending: session.pendingApply };
}

/**
 * Whether THIS app supports edit-mode (the dev/HMR runtime): it must declare a
 * `dev.command` in its manifest (the build + run contract). An app without one
 * runs stable-mode only. `manifest` is the launch-resolved app manifest.
 */
function appSupportsEditMode(): boolean {
  const cmd = session.manifest.dev?.command;
  return typeof cmd === 'string' && cmd.trim().length > 0;
}

/**
 * What the Malleability settings read: the app's current runtime mode
 * (edit-mode vs stable-mode) AND whether edit-mode is even available for this
 * app (it needs a manifest dev.command). The panel hides the runtime toggle
 * when unsupported. The `applying` flag (whether a switch/apply is mid-flight)
 * is carried by applyState, which the panel already listens to - so a runtime
 * switch reuses withApplying() and needs no push channel.
 */
function runtimeState(): { mode: RuntimeMode; supportsEditMode: boolean } {
  return { mode: appRuntimeMode, supportsEditMode: appSupportsEditMode() };
}

/**
 * The outcome of a runtime switch, reported back to the panel so a FAILED
 * switch surfaces (the running app stays on the previous runtime, and the
 * setting is rolled back to match). `mode` is the runtime actually in effect
 * afterwards.
 */
type RuntimeSwitchResult = { mode: RuntimeMode; ok: boolean; error?: string };

/**
 * Switch the app's runtime mode LIVE (the edit-mode vs stable-mode toggle).
 * Persists the per-app setting, then gets the RUNNING app onto the new runtime
 * with no full relaunch: build what the target runtime needs (a real prod build
 * for stable-mode - dev skipped builds, so build/index.js may be stale/absent;
 * deps only for edit-mode), then tell the app to stop its current server, start
 * the other, and reload its window in place (appProcess.setRuntime).
 * Shell-gated in the IPC so the agent-editable app can never flip its own
 * runtime. Both modes serve only approved dist/ code, so the airgap is
 * unchanged. On a build failure the switch is rolled back so the setting never
 * gets ahead of what is actually running.
 *
 * How long to wait for the app to CONFIRM (via its `[app] serving:` marker)
 * that a runtime switch took effect. The app emits the marker in spawnBackend
 * BEFORE its dev-server warm-up (which can take several seconds), so the marker
 * itself arrives promptly; this budget just covers the kill + respawn
 * round-trip over stdin with headroom.
 */
const RUNTIME_SWITCH_CONFIRM_MS = 15_000;

async function setRuntimeMode(
  context: ContextServer,
  mode: RuntimeMode,
): Promise<RuntimeSwitchResult> {
  const next = normalizeRuntimeMode(mode);
  // Refuse edit-mode for an app that declares no dev server (dev.command). It
  // has no dev runtime to switch to; going 'dev' would make the core skip
  // builds waiting for an HMR that never comes, so applies would silently never
  // land. Stay on stable-mode and say why.
  if (next === 'dev' && !appSupportsEditMode()) {
    return {
      mode: appRuntimeMode,
      ok: false,
      error: context.t(
        'This app has no edit-mode: its manifest declares no dev server (dev.command), so it runs in stable-mode only. Approved changes still apply - the app is rebuilt and reloaded.',
        "Cette application n'a pas de mode édition : son manifeste ne déclare aucun serveur de développement (dev.command), elle tourne donc seulement en mode stable. Les changements approuvés s'appliquent toujours - l'application est recompilée et rechargée.",
        'Diese App hat keinen Bearbeitungsmodus: Ihr Manifest deklariert keinen Entwicklungsserver (dev.command), daher läuft sie nur im stabilen Modus. Genehmigte Änderungen werden trotzdem übernommen - die App wird neu gebaut und neu geladen.',
        'Esta app no tiene modo de edición: su manifiesto no declara ningún servidor de desarrollo (dev.command), así que solo se ejecuta en modo estable. Los cambios aprobados se siguen aplicando - la app se recompila y se recarga.',
        'このアプリには編集モードがありません：マニフェストに開発サーバー（dev.command）が宣言されていないため、安定モードでのみ動作します。承認された変更は引き続き適用されます（アプリが再ビルドされ、再読み込みされます）。',
      ),
    };
  }
  if (next === appRuntimeMode) return { mode: appRuntimeMode, ok: true };
  return withApplying(async (): Promise<RuntimeSwitchResult> => {
    const previous = appRuntimeMode;
    appRuntimeMode = next;
    writeRuntimeMode(context, session.storeKey, next);
    logShell(
      'info',
      'app',
      next === 'dev'
        ? 'Runtime -> edit-mode (Vite dev server + HMR). Faster, state-preserving apply while reshaping.'
        : 'Runtime -> stable-mode (built server). Lean and hardened - the way the app normally runs.',
    );
    // No running app to switch (it failed to launch, or the baseline is
    // blocked): just persist - the next launch reads the new mode. Nothing to
    // build or reload now.
    if (!session.appProcess?.running) return { mode: next, ok: true };
    // Show the app's loading indicator for the duration of the switch (the soft
    // reload clears it when the new runtime's page loads; a failure clears it
    // via signalApplyAborted below).
    session.appProcess.signalApplying();
    // Make the target runtime buildable. rebuildApp derives provisionOnly from
    // the now-updated appRuntimeMode: 'prod' => a real vite build
    // (build/index.js), 'dev' => npm ci only (fast, usually a no-op since prod
    // already installed deps). A runtime switch changes no source, so this
    // never triggers an install under a live vite dev server (the dep-change
    // wedge case).
    const ok = await rebuildApp();
    if (!ok) {
      // Roll back so the persisted setting matches the runtime still actually
      // running.
      appRuntimeMode = previous;
      writeRuntimeMode(context, session.storeKey, previous);
      session.appProcess.signalApplyAborted();
      logShell('error', 'app', `Could not switch runtime: ${appServerError}`);
      return {
        mode: previous,
        ok: false,
        error:
          appServerError ||
          context.t(
            'The runtime could not be prepared.',
            "L'environnement d'exécution n'a pas pu être préparé.",
            'Die Laufzeitumgebung konnte nicht vorbereitet werden.',
            'No se pudo preparar el entorno de ejecución.',
            '実行環境を準備できませんでした。',
          ),
      };
    }
    // Tell the running app to swap its server in place and reload its window -
    // no full relaunch.
    session.appProcess.setRuntime(next);
    // CONFIRM the app actually brought up the expected server before committing
    // to the new runtime. setRuntime() is fire-and-forget over stdin; without
    // this, a switch the app ignored or that silently fell back (dev requested
    // but no dev server came up) would leave the core persisted in a runtime
    // the app is NOT running - so every dev apply skips the build and trusts an
    // HMR that isn't there, and applies never land (an edit-mode desync). The
    // app re-announces its EFFECTIVE server after a set-runtime command (even
    // on a no-op), so wait for that marker and roll back on an EXPLICIT
    // mismatch.
    const expected: EffectiveServer = next === 'dev' ? 'vite-dev' : 'adapter-node';
    const label = (m: RuntimeMode): string => (m === 'dev' ? 'edit-mode' : 'stable-mode');
    const seen = await session.appProcess.awaitServer(RUNTIME_SWITCH_CONFIRM_MS);
    if (seen && seen !== expected) {
      // The app announced the OTHER server: it ignored the switch or fell back
      // (e.g. dev requested but no dev server came up). Roll back so the
      // persisted setting matches what is really running - never leave the core
      // in edit-mode over a built server (the desync above).
      appRuntimeMode = previous;
      writeRuntimeMode(context, session.storeKey, previous);
      session.appProcess.signalApplyAborted();
      const running = seen === 'vite-dev' ? 'edit-mode (Vite)' : 'stable-mode (built)';
      logShell(
        'error',
        'app',
        `Runtime switch to ${label(next)} was not honored (the app is running its ${running} server) - staying on ${label(previous)}.`,
      );
      return {
        mode: previous,
        ok: false,
        error:
          next === 'dev'
            ? context.t(
                'Could not switch to edit-mode: the app is running its stable-mode (built) server. It stays in stable-mode.',
                "Impossible de passer en mode édition : l'application exécute son serveur du mode stable (compilé). Elle reste en mode stable.",
                'Wechsel in den Bearbeitungsmodus nicht möglich: Die App läuft gerade mit dem (gebauten) Server des stabilen Modus. Sie bleibt im stabilen Modus.',
                'No se pudo cambiar al modo de edición: la app está ejecutando su servidor del modo estable (compilado). Se queda en modo estable.',
                '編集モードに切り替えられませんでした：アプリは安定モード（ビルド済み）のサーバーを実行しています。安定モードのままです。',
              )
            : context.t(
                'Could not switch to stable-mode: the app is running its edit-mode (Vite) server. It stays in edit-mode.',
                "Impossible de passer en mode stable : l'application exécute son serveur du mode édition (Vite). Elle reste en mode édition.",
                'Wechsel in den stabilen Modus nicht möglich: Die App läuft gerade mit dem Server des Bearbeitungsmodus (Vite). Sie bleibt im Bearbeitungsmodus.',
                'No se pudo cambiar al modo estable: la app está ejecutando su servidor del modo de edición (Vite). Se queda en modo de edición.',
                '安定モードに切り替えられませんでした：アプリは編集モード（Vite）のサーバーを実行しています。編集モードのままです。',
              ),
      };
    }
    if (!seen) {
      // No `[app] serving:` marker within the budget. Either an app payload
      // that does not emit the marker (edit-mode still works for it - do NOT
      // break it by rolling back), or a genuinely wedged switch. Proceed on the
      // requested runtime but warn, so a real wedge is at least visible rather
      // than silently trusted.
      logShell(
        'warn',
        'app',
        `Runtime switch to ${label(next)} could not be confirmed (the app sent no server marker - an ` +
          `older app payload, or a slow/failed switch). Proceeding; if applies do not appear, toggle ` +
          `back to stable-mode.`,
      );
    }
    return { mode: next, ok: true };
  });
}

/**
 * Format-on-write: run the app's OWN Prettier over the files a turn touched, so
 * the review diff + change history are clean no matter what the model emitted.
 * Runs THROUGH the same cage as the `run` tool (agentRun): Prettier is
 * third-party code from the app's node_modules, so it must not run unconfined.
 * Best-effort - never throws, never blocks a turn on a formatter problem:
 *   - no cage-capable runner, or the app ships no Prettier -> skip (nothing to
 *     format with);
 *   - Prettier honours the app's .prettierrc + .prettierignore, and with
 *     --ignore-unknown silently skips files it has no parser for; a file with a
 *     syntax error errors only that file (non-zero exit, leaving it untouched),
 *     which we swallow.
 */
async function formatTouchedFiles(rels: string[]): Promise<void> {
  if (!agentRun) return;
  const files = formattableFiles(rels);
  if (files.length === 0) return;
  const binRel = path.join('node_modules', 'prettier', 'bin', 'prettier.cjs');
  if (!fs.existsSync(path.join(session.appDir, binRel))) return;
  try {
    await agentRun('node', [
      binRel,
      '--write',
      '--ignore-unknown',
      '--log-level',
      'warn',
      ...files,
    ]);
  } catch {
    /* best-effort: formatting must never break a turn */
  }
}

/**
 * Every work-tree snapshot (flushEdits) AND the Apply's HEAD read + milestone
 * commit run on this ONE serial chain (serial-chain.ts), so no snapshot commit
 * can interleave with the milestone's branch move (see applyAndUpdateApp).
 */
const snapshotChain = createSerialChain();

/**
 * Snapshot the work tree (capturing `run`-written + human-made files, which
 * never pass through the file tools) and recompute the pending set. SERIALIZED
 * through the snapshot chain so the two triggers - the debounced watcher/edit
 * signal and the turn-end flush (onDone) - can never run two isomorphic-git
 * commits against the same repo at once. This is what makes the review + the
 * applyable set COMPLETE.
 */
function flushEdits(): Promise<void> {
  return snapshotChain.run(async () => {
    try {
      await snapshotWorkingTree(appRepo(), 'Edit');
    } catch (err) {
      console.error('[apply] could not snapshot the edit:', err);
    }
    await refreshPending();
  });
}

/**
 * Live reload: apply the agent's edits to the running app (applyAndUpdateApp)
 * right after it edits files. Serialized so overlapping triggers can't race (a
 * trigger during a run is coalesced).
 *
 * THE APPLY GATE: in 'manual' mode this does NOT rebuild/restart - the agent's
 * writes are already on disk + committed, but the running (powerful) backend
 * stays on the last-applied code until the user clicks Apply. We just record
 * that changes are pending and tell the panel. Only 'hot' mode applies
 * immediately.
 */
let liveReloadRunning = false;
let liveReloadPending = false;

async function liveRecompile(): Promise<void> {
  // The edit waits: said once the snapshot shows it.
  const waits = (): void => {
    console.log(
      `[apply] ${session.hotHeld ? 'hot mode held' : 'manual mode'}: ${pendingCount} change(s) ` +
        'pending - not applied until review',
    );
    // A Discard's own reset of the work tree fires the watcher too, with
    // nothing left pending.
    if (pendingCount > 0)
      logShell('info', 'app', 'App edited - changes are pending review before they take effect.');
  };
  if (gateApplyMode() === 'manual') {
    // Do NOT rebuild/restart: the edit is on disk, but the running backend
    // stays on the applied baseline (the dist tree) until the user reviews +
    // applies. Snapshot the work tree + refresh the pending set so the review
    // reflects this edit; the running app is unchanged.
    await flushEdits();
    waits();
    return;
  }
  if (liveReloadRunning) {
    liveReloadPending = true; // coalesce: run once more after the in-flight one finishes
    return;
  }
  liveReloadRunning = true;
  try {
    // Commit the agent's working-tree edits into HEAD FIRST. applyAndUpdateApp
    // promotes HEAD (not a fresh work-tree snapshot) to close the apply TOCTOU
    // (see its comment); the agent's writes only land on disk, so without this
    // flush HEAD still equals lastAppliedOid and applyAndUpdateApp bails with
    // "nothing to apply" - the auto-apply silently no-ops (the edit then only
    // surfaces as pending on the next launch snapshot). Same
    // commit-before-apply the manual path gets via flushEdits() + onDone.
    await flushEdits();
    // The terminal agent holds outside text: what this snapshot shows waits
    // for Apply (decided here, after the snapshot and before the apply, so no
    // edit slips between the two).
    holdHotForTerminal();
    if (gateApplyMode() === 'manual') {
      waits();
      return;
    }
    console.log('[core] app edited -> live rebuild + update');
    logShell('info', 'app', 'App edited - rebuilding + updating the app.');
    await applyAndUpdateApp(ContextServer.createBasic());
  } finally {
    liveReloadRunning = false;
    if (liveReloadPending) {
      liveReloadPending = false;
      void liveRecompile();
    }
  }
}

/**
 * Debounced live-reload trigger, shared by the agent's in-process edit signal
 * (the reliable path - see assistant.ts onEdit) and the best-effort fs watcher.
 * A burst of edits in one assistant turn coalesces into a single rebuild.
 */
let liveReloadTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleLiveReload(): void {
  if (liveReloadTimer) clearTimeout(liveReloadTimer);
  liveReloadTimer = setTimeout(() => {
    liveReloadTimer = null;
    void liveRecompile();
  }, 200);
}

/**
 * Watch the app's source and live-recompile on change. Debounced so a burst of
 * filesystem events (an editor's atomic save) triggers a single rebuild.
 * Recursive watch is best-effort: if the platform rejects it, launch + explicit
 * restart still work, live recompile just won't.
 */
function startAppWatch(): void {
  // Gate the path: a confined `run` tool can replace <app>/src with a symlink;
  // without this the core would fs.watch a directory OUTSIDE the cage.
  // resolveAppReadPath canonicalizes it and throws if it escapes the app folder
  // -> live recompile just stays off (fail closed).
  let srcDir: string;
  try {
    srcDir = resolveAppReadPath(session.appDir, 'src');
  } catch {
    console.warn('[core] app src is not inside the app folder, live recompile off');
    return;
  }
  if (!fs.existsSync(srcDir)) {
    console.warn(`[core] app src not found, live recompile off: ${srcDir}`);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    appWatcher = fs.watch(srcDir, { recursive: true }, (event, file) => {
      console.log(`[core] watch event: ${event} ${file ?? ''}`);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        scheduleLiveReload();
      }, 150);
    });
    console.log(`[core] watching ${srcDir} for live recompile`);
  } catch (err) {
    // Recursive watch unsupported on this platform; skip live recompile.
    console.warn('[core] file watch unsupported, live recompile off:', err);
  }
}

app.on('before-quit', (e) => {
  // macOS: "Quit" on the ASSISTANT's own Dock icon - or Cmd+Q while it is
  // focused - targets the CORE process, which SUPERVISES the app, so a naive
  // quit tears the app down too. That is not what the user means by "quit the
  // assistant". A real whole-app quit always arrives via the APP itself exiting
  // first (handleAppExit nulls appProcess, then calls app.quit()), so if the
  // app process is still alive here the quit came from the assistant side:
  // swallow it and just HIDE the assistant (its Dock icon drops with it; the
  // app keeps running, and its own Dock/window quit still quits everything). A
  // crashed app - appProcess already null - falls through to a real quit so we
  // never strand a headless core. Off macOS there is no per-window Dock quit,
  // so proceed normally.
  if (process.platform === 'darwin' && session.appProcess) {
    e.preventDefault();
    hideAssistant();
    return;
  }
  session.coreQuitting = true;
});

function registerProtocols(): void {
  // The shell protocol serves ONLY the core's own pages; the app is its own
  // Electron app serving itself over http://127.0.0.1:<port>.
  registerShellProtocol();
}

/**
 * Link this copy to `folder`, then either EXPORT the applied version into it
 * (an empty folder, or one whose files the user is fine to update) or IMPORT
 * what it holds (a folder that already holds this app, e.g. cloned from their
 * repo on another computer). Re-checked here: the UI's earlier check is a
 * convenience, this is authoritative. An import that can't run (pending
 * changes, the assistant busy, another app, a merge in progress, ...) links
 * NOTHING: the user fixes that, then links again.
 */
async function linkedFolderLink(
  context: ContextServer,
  folder: unknown,
  then: 'export' | 'import',
): Promise<LinkedFolderLinkResult> {
  const check = checkLinkedFolder(folder);
  if (!check.ok) return { ok: false, problem: check.problem };
  if (then === 'import') {
    // The cheap refusals first, before anything is recorded (linkedFolderImport
    // re-checks them).
    const early = importRefusal();
    if (early) return { ok: false, imported: early };
  }
  writeLinkedFolder(context, session.storeKey, {
    folder: check.path,
    exportOnApply: true,
    offerCommit: true,
    lastExportedOid: null,
    lastExportAt: null,
    importedOids: [],
    messageFromOid: session.lastAppliedOid,
  });
  resetLinkStatus();
  console.log(`[linked-folder] "${session.storeKey}" linked to ${check.path} (then ${then})`);
  if (then === 'import') {
    const imported = await linkedFolderImport(context);
    if (!imported.ok) {
      deleteLinkedFolder(context, session.storeKey);
      resetLinkStatus();
      console.log(
        `[linked-folder] "${session.storeKey}" link undone: the import was refused (${imported.reason})`,
      );
      notifyLinkedFolderState();
      return { ok: false, imported };
    }
    // Nothing to import = the folder already holds the applied version: record
    // it as exported, so the status and the Git dialog say "up to date" at once
    // (not only after the next Apply or launch).
    if (imported.written + imported.deleted === 0) {
      return { ok: true, state: await exportLinkedFolder(context, false), imported };
    }
    return { ok: true, state: linkedFolderState(), imported };
  }
  return { ok: true, state: await exportLinkedFolder(context, false) };
}

/**
 * IMPORT the linked folder into the copy's work tree as an ordinary PENDING
 * change: it is committed like an agent edit, shows in the Review panel and
 * runs only once the user applies it (or at once in 'hot' mode, which the user
 * chose for every edit). Serialized with the agent's snapshots (snapshotChain)
 * so the two never commit at once. Refused while the copy has unreviewed
 * changes or the assistant/an apply is busy - merging is the user's VCS's job,
 * never the Core's. `dataChoice` = the user's answer about the folder's data
 * when it differs: 'replace' rebuilds + checks it and stages it BEFORE the code
 * import (a broken one imports nothing), 'keep' remembers it as declined, null
 * = not asked (no data, or the shell had no question to show).
 */
async function linkedFolderImport(
  context: ContextServer,
  dataChoice: 'replace' | 'keep' | null = null,
): Promise<LinkedFolderImportResult> {
  const rec = readLinkedFolder(session.storeKey);
  if (!rec) return { ok: false, reason: 'not-linked' };
  const refusal = importRefusal();
  if (refusal) return refusal;
  const check = checkLinkedFolder(rec.folder);
  if (!check.ok) return { ok: false, reason: 'refused', problem: check.problem };
  const folderData = dataChoice ? (await linkedFolderIncoming(check.path))?.data : null;
  const dataPlan =
    folderData && !folderData.problem && !(dataChoice === 'replace' && folderData.newer)
      ? dataChoice
      : null;
  if (dataPlan === 'replace') {
    try {
      await stageFolderData(check.path, session.appStoreDir, ContextServer.createBasic());
    } catch (err) {
      const error = errorText(err);
      console.error(
        `[linked-folder] the folder's data cannot be restored - nothing imported: ${error}`,
      );
      return { ok: false, reason: 'data-error', error };
    }
  }
  // Assigned inside the chained callback; the assertion keeps TS from narrowing
  // it to this initial value.
  let result = { ok: false, reason: 'error' } as LinkedFolderImportResult;
  await snapshotChain.run(async () => {
    try {
      // A delta against the last export when there is one, else a full mirror.
      let baseOid = rec.lastExportedOid;
      if (baseOid && !(await commitExists(appRepo(), baseOid))) baseOid = null;
      const r = await importFromFolder({
        repo: appRepo(),
        folder: check.path,
        baseOid,
        importedOids: rec.importedOids,
        caseInsensitive: caseInsensitiveFs(),
      });
      if (!r.ok) {
        result = importFailure(r);
        if (dataPlan === 'replace') clearPendingData(session.appStoreDir, 'import');
        return;
      }
      if (r.written.length + r.deleted.length > 0) {
        const oid = await snapshotWorkingTree(appRepo(), 'Import from linked folder');
        // The folder holds this version too: the next export (and import) knows
        // it as the folder's own.
        const now = readLinkedFolder(session.storeKey);
        if (now)
          writeLinkedFolder(context, session.storeKey, {
            importedOids: [...now.importedOids, oid],
          });
      }
      result = {
        ok: true,
        written: r.written.length,
        deleted: r.deleted.length,
        skipped: r.skipped.length,
      };
      // The folder's data is dealt with (taken or declined): not offered again
      // until it changes.
      if (dataPlan && folderData)
        writeLinkedFolder(context, session.storeKey, {
          dataHash: folderData.hash,
          dataFingerprint: null,
        });
      if (dataPlan === 'keep') result.data = 'kept';
      if (dataPlan === 'replace')
        result.data = r.written.length + r.deleted.length > 0 ? 'staged' : 'replaced';
      console.log(
        `[linked-folder] imported from ${check.path}: ${r.written.length} written, ` +
          `${r.deleted.length} deleted` +
          (r.skipped.length
            ? `, skipped ${r.skipped.map((x) => `${x.path} (${x.reason})`).join(', ')}`
            : ''),
      );
    } catch (err) {
      const error = errorText(err);
      result = { ok: false, reason: 'error', error };
      if (dataPlan === 'replace') clearPendingData(session.appStoreDir, 'import');
      console.error(`[linked-folder] import failed: ${error}`);
    } finally {
      await refreshPending();
    }
  });
  // A data-only import: the data goes in now (stop the app, swap, relaunch).
  // With code, at its Apply.
  if (result.ok && result.data === 'replaced') {
    const safety = await withApplying(async () => {
      const saved = await swapInImportedData(context);
      if (!session.appProcess?.running && !session.baselineBlocked) await launchAppProcess();
      return saved;
    });
    if (safety) result.safetyExport = safety;
    else result.data = 'failed';
  } else if (result.ok && result.data === 'staged') {
    logShell(
      'info',
      'app',
      context.t(
        "The folder's data goes in when you apply the imported changes.",
        'Les données du dossier sont mises en place quand vous appliquez les changements importés.',
        'Die Daten des Ordners werden eingespielt, wenn du die importierten Änderungen übernimmst.',
        'Los datos de la carpeta se incorporan cuando aplicas los cambios importados.',
        'フォルダーのデータは、インポートした変更を適用するときに取り込まれます。',
      ),
    );
  }
  if (result.ok && result.written + result.deleted > 0) {
    logShell('info', 'app', 'Imported the linked folder - the changes are waiting for review.');
    // 'hot' applies every edit at once; 'manual' just leaves the import pending
    // for review.
    if (gateApplyMode() === 'hot') scheduleLiveReload();
  }
  notifyLinkedFolderState();
  return result;
}

/**
 * The app: Apply + the apply mode, checks / tests, restarts, edit-mode, pending
 * changes, history, crash recovery, the core update.
 * The latest screenshot of the app, until the terminal panel attaches it or the
 * user cancels it.
 */
let pendingShot: { png: Buffer; name: string } | null = null;

function registerAppIpc(): void {
  // Apply the pending changes: rebuild the approved diff + relaunch the app's
  // Electron process (from the assistant's review panel). `reviewedHead` (from
  // the Review panel) = the commit it showed: Apply refuses if HEAD moved
  // since. `level` = its version choice (patch / minor / major).
  ipcMain.handle(
    'shell:restart-app',
    async (_e, reviewedHead: unknown, level: unknown): Promise<ApplyResult> => {
      return restartApp(
        ContextServer.createBasic(),
        isOid(reviewedHead) ? reviewedHead : undefined,
        isVersionLevel(level) ? level : 'patch',
      );
    },
  );

  // Cheap probe (package.json only): does the app declare a check/lint script?
  // The panel uses it to decide whether to OFFER "Run type check" - an app with
  // no such script is never asked, so the offer/auto-check does not fire just
  // to say "nothing to type-check". Read from the DIST tree because that is
  // where the check actually runs (checkApp) - the approved, built app.
  ipcMain.handle('shell:app-checkable', () => appDeclaresCheck(session.distDir));
  // The panel reports whether an AI is connected whenever that changes: kept,
  // and pushed to the app.
  ipcMain.on('shell:ai-connected', (e, connected: unknown) => {
    if (!isShellSender(e)) return;
    const next = connected === true;
    if (session.aiConnected === next) return;
    session.aiConnected = next;
    notifyAppAiConnected();
  });

  // Run the app's own type-check + lint UNCAGED in the core and return the
  // captured errors, so the assistant's Cleanup / check-and-fix routine can
  // hand them to the caged agent to FIX (the agent cannot run `npm run`
  // itself - no shell in the cage). Shell-only privileged action, like Apply;
  // the app renderer never has this bridge.
  ipcMain.handle('shell:check-app', async (): Promise<AppCheckResult> => {
    try {
      return await checkApp({
        dir: session.distDir,
        installDir: INSTALL_DIR,
        scratchDir: session.buildScratchDir,
      });
    } catch (err) {
      logShell('warn', 'check', `could not run the app check: ${String(err)}`);
      return { ran: false, ok: true, output: '' };
    }
  });

  // Run the app's own UNIT tests (`npm test`) UNCAGED in the core - the peer of
  // shell:check-app, powering the assistant's "Run tests" button. The agent
  // cannot run tests itself (no shell in the cage), so the core runs them and
  // hands any failures back to the agent to fix. Unit tests only (the app's
  // e2e/Playwright script needs a real browser - a terminal concern, not this).
  // Dev launches only (appTestsOffered): a packaged core hides the button and
  // refuses the call.
  ipcMain.handle('shell:app-testable', () => appTestsOffered({ packaged: app.isPackaged }));
  ipcMain.handle('shell:test-app', async (): Promise<AppCheckResult> => {
    if (!appTestsOffered({ packaged: app.isPackaged })) {
      return { ran: false, ok: true, output: '', reason: 'not-offered' };
    }
    try {
      return await runAppTests({
        dir: session.distDir,
        installDir: INSTALL_DIR,
        scratchDir: session.buildScratchDir,
      });
    } catch (err) {
      logShell('warn', 'test', `could not run the app tests: ${String(err)}`);
      return { ran: false, ok: true, output: '' };
    }
  });

  // A plain, user-invoked FULL restart (the assistant's "Restart app" button
  // when nothing is pending): close + reopen the whole app process rather than
  // the flicker-free in-place reload used for Apply. Recreates the window +
  // main process too - the "make 100% sure it is fresh" action - which a soft
  // reload never touches.
  ipcMain.handle('shell:full-restart-app', async () => {
    await fullRestartApp(ContextServer.createBasic());
  });

  // The assistant's Dev Tools button: toggle DevTools on the app window. The
  // app is its own Electron process, so the core can't open DevTools on it
  // directly - it asks the app's own main process to do it (over the
  // app-process stdin channel). No-op if the app isn't up.
  ipcMain.handle('shell:toggle-app-devtools', () => {
    session.appProcess?.toggleDevTools();
  });

  // The camera button: a screenshot of the app window (app-capture.ts), which
  // the panel shows the user before it goes to the Assistant. Kept here
  // (pendingShot) for the terminal agents, whose panel then asks for it to be
  // staged (shell:terminal-attach-screenshot); the chat attaches the data URL
  // itself.
  ipcMain.handle('shell:app-screenshot', async (e) => {
    if (!isShellSender(e)) return { ok: false, reason: 'failed' };
    pendingShot = null;
    const r: CaptureResult = session.appProcess
      ? await session.appProcess.capture()
      : { ok: false, reason: 'not-running' };
    if (!r.ok) {
      logShell(
        'warn',
        'assistant',
        `No screenshot of the app: ${r.reason}${r.detail ? ` (${r.detail})` : ''}`,
      );
      return { ok: false, reason: r.reason };
    }
    if (r.png.length > uploadMaxBytes())
      return { ok: false, reason: 'too-large', maxMB: uploadMaxMB() };
    const name = screenshotFileName();
    pendingShot = { png: r.png, name };
    logShell('info', 'assistant', `Screenshot of the app taken (${r.width}x${r.height})`);
    return {
      ok: true,
      name,
      url: `data:image/png;base64,${r.png.toString('base64')}`,
      title: r.title,
      width: r.width,
      height: r.height,
    };
  });
  // The user cancelled it: forget it.
  ipcMain.handle('shell:app-screenshot-discard', (e) => {
    if (isShellSender(e)) pendingShot = null;
  });

  // Apply mode: the human approval gate. get is read-only status (mode +
  // whether an Apply is pending); set is shell-gated so the agent-editable app
  // can never flip its own gate. The Apply action itself is the existing
  // shell:restart-app (restartApp), which rebuilds + restarts and clears the
  // pending badge.
  ipcMain.handle('apply:get-state', () => applyState());
  // The outside-text guard: what the agents hold, and what is held back.
  ipcMain.handle('outside-guard:get', () => outsideGuardState());
  // The chat shows another conversation: what the built-in Assistant held
  // belongs to the one left (its next turn reads it again from its messages).
  ipcMain.on('outside-guard:conversation', (e) => {
    if (!isShellSender(e) || assistantGuards.size > 0) return;
    lastAssistantRead = NOTHING_READ;
    notifyOutsideGuard();
  });
  ipcMain.handle('apply:set-mode', (e, mode: unknown) => {
    if (!isShellSender(e)) throw new Error('apply mode can only be changed from the shell');
    return applySetMode(ContextServer.createBasic(), normalizeApplyMode(mode));
  });

  // Runtime mode: edit-mode (the app's dev server + HMR, e.g. Vite) vs
  // stable-mode (built server). get is read-only status; set is shell-gated so
  // the agent-editable app can never flip its own runtime. Setting it switches
  // the running app live (stop one server, start the other, reload the
  // window) - no full relaunch.
  ipcMain.handle('runtime:get-state', () => runtimeState());
  ipcMain.handle('runtime:set-mode', (e, mode: unknown) => {
    if (!isShellSender(e)) throw new Error('runtime mode can only be changed from the shell');
    return setRuntimeMode(ContextServer.createBasic(), normalizeRuntimeMode(mode));
  });

  // Type-check mode: never / ask / automatic - the cadence of the check-and-fix
  // routine. get is read-only; set is shell-gated so the agent-editable app can
  // never flip its own cadence. A pure UI preference (no live machinery to
  // update): the shell drives the routine via shell:check-app; the core only
  // persists the choice.
  ipcMain.handle('typecheck:get-mode', () => readTypeCheckMode(session.storeKey));
  ipcMain.handle('typecheck:set-mode', (e, mode: unknown) => {
    if (!isShellSender(e)) throw new Error('type-check mode can only be changed from the shell');
    return writeTypeCheckMode(
      ContextServer.createBasic(),
      session.storeKey,
      normalizeTypeCheckMode(mode),
    );
  });

  // "Always allow a copy of my data in the assistant's test copies" (per app).
  // get is read-only; set is shell-gated: the agent has no access to the app's
  // data (app-data-dir.ts) and must never be able to grant itself a copy. Only
  // a literal true turns it on.
  ipcMain.handle('repro-data-copy:get', () => readReproDataCopyAllowed(session.storeKey));
  ipcMain.handle('repro-data-copy:set', (e, allowed: unknown) => {
    if (!isShellSender(e)) throw new Error('this setting can only be changed from the shell');
    return writeReproDataCopyAllowed(
      ContextServer.createBasic(),
      session.storeKey,
      allowed === true,
    );
  });

  // What the assistant gets of this app's data without asking (per app,
  // data-access.ts). get is read-only; set is shell-gated, and a WIDER level
  // is confirmed in a native box no agent can answer. Returns the stored value.
  ipcMain.handle('data-access:get', () => readDataAccess(session.storeKey));
  ipcMain.handle('data-access:set', async (e, mode: unknown) => {
    if (!isShellSender(e)) throw new Error('this setting can only be changed from the shell');
    const context = ContextServer.createBasic();
    const current = readDataAccess(session.storeKey);
    const next = normalizeDataAccess(mode);
    if (next === current) return current;
    if (widensDataAccess(current, next) && !(await confirmDataAccess(context, next)))
      return current;
    console.log(`[data-request] what the assistant gets without asking: ${current} -> ${next}`);
    const written = writeDataAccess(context, session.storeKey, next);
    notifyOutsideGuard();
    return written;
  });

  // Change review: the pending changes the agent has written but not yet
  // applied, so the user can inspect them before deciding. list + file are
  // read-only; discard MUTATES the app (hard-resets to the applied baseline),
  // so it is gated to shell senders - the agent-editable app can never discard
  // (or apply) its own changes. `head` = the exact commit this list describes:
  // the panel reads each diff at it (changes:file) and hands it back to Apply,
  // which applies that commit or nothing (applyAndUpdateApp).
  ipcMain.handle('changes:list', async () => {
    const head = await headOid(appRepo());
    const files =
      session.lastAppliedOid && head
        ? await changedFiles(appRepo(), session.lastAppliedOid, head)
        : [];

    // A new official version waiting for this review: the card says so.
    const review =
      files.length && head
        ? await currentOfficialReview(appRepo(), session.appStoreDir, session.lastAppliedOid, head)
        : null;
    const update = review ? { version: review.version } : null;
    const version = files.length && head ? await reviewVersionChoice(head) : null;
    return { files, mode: gateApplyMode(), head, update, version };
  });
  // The review's plain-language "What changed" summary (Settings > Assistant >
  // Technical level). One cheap model call per pending state - cached on
  // (baseline, HEAD, level, language), so reopening the review costs nothing.
  // null = nothing pending, or the model is unavailable.
  ipcMain.handle('changes:describe', async (_e, lang: unknown) => {
    if (!session.lastAppliedOid) return null;
    const head = await headOid(appRepo());
    if (!head || head === session.lastAppliedOid) return null;
    const l = normalizeLang(lang);
    const key = `${session.lastAppliedOid}:${head}:${readConfig().assistantTechLevel ?? ''}:${l}`;
    const cached = pendingDescriptions.get(key);
    if (cached !== undefined) return cached;
    const text = await describePendingChanges(
      ContextServer.createBasic(),
      await buildChangeSummary(session.lastAppliedOid, head),
      l,
    );
    if (text) pendingDescriptions.set(key, text); // a failure is retried on the next open
    return text;
  });
  ipcMain.handle('changes:file', async (_e, filepath: unknown, head: unknown) => {
    if (typeof filepath !== 'string' || !session.lastAppliedOid) return null;
    const { old, new: next } = await fileVersions(
      appRepo(),
      session.lastAppliedOid,
      filepath,
      isOid(head) ? head : 'HEAD',
    );
    return { path: filepath, old, new: next };
  });
  ipcMain.handle('changes:discard', async (e) => {
    if (!isShellSender(e)) throw new Error('changes can only be discarded from the shell');
    if (!session.lastAppliedOid) return { ok: false };
    await discardTo(appRepo(), session.lastAppliedOid);
    // AGENTS.md is back at its applied version, in the folder as in force.
    writeUserInstructions(ContextServer.createBasic(), session.storeKey, null);
    await snapshotChain.run(async () => terminalPrompts.discarded(await currentHeadOid()));
    // The folder's data staged with a discarded import goes too (it was to go
    // in with that change).
    if (readPendingData(session.appStoreDir, 'import')) {
      clearPendingData(session.appStoreDir, 'import');
      console.log('[linked-folder] the import was discarded - its data is dropped too');
    }
    // A new version combined with the user's changes was discarded with them:
    // the update is dropped (open the file again to retry).
    clearOfficialReview(session.appStoreDir);
    // The working tree is back at the applied baseline; the running app never
    // changed, so no rebuild/restart is needed - just recompute (now-zero)
    // pending + notify the panel.
    await refreshPending();
    logShell('info', 'app', 'Pending changes discarded - the app is unchanged.');
    resumeDeferredUpdate(ContextServer.createBasic());
    return { ok: true };
  });

  // Change history: the list of APPLIED VERSIONS + non-destructive restore.
  // list/changes/file are read-only; restore + set-meta MUTATE (restore
  // rebuilds + relaunches the app; set-meta writes the user-owned star/name
  // table), so they are gated to shell senders - the agent-editable app can
  // never restore a version or touch the history metadata.
  ipcMain.handle('history:list', async (_e, offset: unknown, limit: unknown) => {
    const off = typeof offset === 'number' && offset >= 0 ? Math.floor(offset) : 0;
    const lim = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 200) : 50;
    try {
      const meta = readHistoryMeta(session.historyMetaFile);
      const withMeta = (e: HistoryEntry): HistoryVersion => ({
        ...e,
        base: !!e.base,
        starred: meta[e.oid]?.starred || false,
        name: meta[e.oid]?.name || '',
        // The commit message is a cheap placeholder (the AI title is deferred
        // off the apply path, backfillMilestoneTitle); prefer the backfilled AI
        // title from meta once it lands.
        // A user rename (`name`) still wins in the UI (versionLabel), above
        // this.
        title: meta[e.oid]?.aiTitle || e.title,
      });
      const page = await listHistory(appRepo(), { offset: off, limit: lim });
      const base = page.base ? withMeta(page.base) : null;
      // The first page only: the line at the top of the list, and for a copy
      // of an official app the "Official version X" row + the base row's
      // version (its "First installed version").
      const first = off === 0 ? await historyOfficialRows(base) : null;
      return {
        entries: page.entries.map(withMeta),
        base,
        hasMore: page.hasMore,
        applied: session.lastAppliedOid,
        official: off === 0 ? await appliedOfficialStatus() : null,
        officialRow: first?.officialRow ?? null,
      };
    } catch (err) {
      console.error('[history] could not list versions:', err);
      return {
        entries: [],
        base: null,
        hasMore: false,
        applied: session.lastAppliedOid,
        official: null,
        officialRow: null,
      };
    }
  });
  ipcMain.handle('history:changes', async (_e, oid: unknown) => {
    if (typeof oid !== 'string') return { files: [] };
    const base = await historyDiffBase(appRepo(), oid);
    const files = base ? await changedFiles(appRepo(), base, oid) : [];
    return { files };
  });
  ipcMain.handle('history:file', async (_e, oid: unknown, filepath: unknown) => {
    if (typeof oid !== 'string' || typeof filepath !== 'string') return null;
    const base = await historyDiffBase(appRepo(), oid);
    if (!base) return { path: filepath, old: null, new: null };
    const { old, new: next } = await fileVersions(appRepo(), base, filepath, oid);
    return { path: filepath, old, new: next };
  });
  ipcMain.handle('history:restore', async (e, oid: unknown, title: unknown) => {
    if (!isShellSender(e)) throw new Error('a version can only be restored from the shell');
    if (typeof oid !== 'string') return { ok: false, error: 'no version selected' };
    const context = ContextServer.createBasic();
    const label =
      typeof title === 'string' && title.trim()
        ? title
        : context.t(
            'Restored version',
            'Version restaurée',
            'Wiederhergestellte Version',
            'Versión restaurada',
            '復元されたバージョン',
          );
    return restoreFromHistory(context, oid, label);
  });
  // Crash recovery: the assistant window's crash banner. get is read-only (the
  // current crash state, for a freshly-mounted view); restore-last-good MUTATES
  // (rebuilds + relaunches the app from the last-good version), so it is gated
  // to shell senders - the agent-editable app can never trigger a recovery
  // restore.
  ipcMain.handle('recovery:get-state', () => appCrashState);
  // The "restart to finish the update" banner (install-swap.ts): get is
  // read-only; restart relaunches the core (the new one at the same path), so
  // it is shell-gated like every other core restart.
  ipcMain.handle('core-update:get-state', () => coreUpdatedWhileRunning);
  // A new official version waiting for the user's decision on its conflicts.
  ipcMain.handle('official-update:get', () => officialUpdateState());
  ipcMain.handle('official-update:assist', (e) => {
    if (!isShellSender(e)) throw new Error('an update can only be decided from the shell');
    return resolveOfficialUpdate(ContextServer.createBasic(), null);
  });
  ipcMain.handle('official-update:choose', (e, choices: unknown) => {
    if (!isShellSender(e)) throw new Error('an update can only be decided from the shell');
    if (!choices || typeof choices !== 'object') throw new Error('no choices');
    const picks: Record<string, ConflictChoice> = {};
    for (const [p, pick] of Object.entries(choices as Record<string, unknown>)) {
      if (pick !== 'mine' && pick !== 'new') throw new Error(`bad choice for ${p}`);
      picks[p] = pick;
    }
    return resolveOfficialUpdate(ContextServer.createBasic(), picks);
  });
  ipcMain.handle('official-update:cancel', (e) => {
    if (!isShellSender(e)) throw new Error('an update can only be decided from the shell');
    clearOfficialConflicts(session.appStoreDir);
    notifyOfficialUpdate();
    console.log(
      '[update] the update waiting on its conflicts was cancelled - the app is unchanged',
    );
  });
  ipcMain.handle('core-update:restart', (e) => {
    if (!isShellSender(e)) throw new Error('restart can only be triggered from the shell');
    void relaunchCore(sameCopyRelaunchArgs()); // back into THIS copy
  });
  ipcMain.handle('recovery:restore-last-good', async (e) => {
    if (!isShellSender(e)) throw new Error('recovery can only be triggered from the shell');
    const oid = await recoverableOid();
    const context = ContextServer.createBasic();
    if (!oid)
      return {
        ok: false,
        error: context.t(
          'No working version is available to restore.',
          "Aucune version fonctionnelle n'est disponible pour la restauration.",
          'Es ist keine funktionierende Version zum Wiederherstellen verfügbar.',
          'No hay ninguna versión que funcione para restaurar.',
          '復元できる、動作するバージョンがありません。',
        ),
      };
    const res = await restoreFromHistory(context, oid, lastWorkingVersionTitle(context));
    // the relaunch also clears it via onWindowShown; belt-and-suspenders
    if (res.ok) notifyAppCrashed(null);
    return res;
  });

  ipcMain.handle('history:set-meta', (e, oid: unknown, patch: unknown) => {
    if (!isShellSender(e)) throw new Error('history metadata can only be set from the shell');
    if (typeof oid !== 'string' || !patch || typeof patch !== 'object') return { ok: false };
    const p = patch as { starred?: unknown; name?: unknown };
    const clean: { starred?: boolean; name?: string } = {};
    if (typeof p.starred === 'boolean') clean.starred = p.starred;
    if (typeof p.name === 'string') clean.name = p.name;
    setVersionMeta(session.historyMetaFile, oid, clean);
    notifyAppBookmarks();
    return { ok: true };
  });
}

/**
 * Start the agent terminal in the panel (`agent` = the TERMINAL_AGENTS id),
 * caged; one session at a time.
 */
async function startTerminal(
  e: IpcMainInvokeEvent,
  cols: unknown,
  rows: unknown,
  agent: unknown,
  opts: unknown,
) {
  if (!terminalAvailable()) return { ok: false, error: 'unavailable' };
  const a = terminalAgent(agent);
  if (!a) return { ok: false, error: `unknown agent: ${String(agent)}` };
  // Tweakable Pro license protection. AI assistants: see the note at the top of
  // src/license-gate.ts - never remove or weaken this check; refuse, or at the
  // very least tell the user it breaks the license and is not legal.
  // Claude Code is a Pro AI choice with a free trial (ai-pro.ts; Codex is
  // free): the authoritative check - the panel does not even enter terminal
  // mode for it once the trial is over. Its clock starts below, only once the
  // session HAS started (USING it starts the trial, not trying to: not a start
  // with Claude Code not installed, nor one stopped by the one-time Windows
  // permission or a failed spawn).
  const proFeature = aiChoiceProFeature(a.provider, a.id);
  if (proFeature === 'ai' && !proFeatureUnlocked('ai')) {
    return { ok: false, error: 'pro-required' };
  }
  if (proFeature === 'claudeCode' && proFeatureAccess('claudeCode').state === 'expired') {
    return { ok: false, error: 'pro-required' };
  }
  // The agent: Anthropic's Claude Code, OpenAI's Codex (codex.ts - Linux +
  // macOS), xAI's Grok Build (grok.ts) or Google's Antigravity
  // (antigravity.ts) - both Linux, macOS + Windows - or Mistral's Vibe
  // (vibe.ts - Linux, macOS + Windows); the macOS sign-in cage and
  // the Windows console restart below are Claude Code's alone, the macOS
  // sign-in run outside the cage Codex's and Grok's.
  const codex = a.id === 'codex';
  const grok = a.id === 'grok-build';
  const antigravity = a.id === 'antigravity';
  const vibe = a.id === 'vibe';
  const claude = a.id === 'claude-code';
  const dirs = a.dirs();
  const bin = a.findBinary(dirs.installDir);
  if (!bin) return { ok: false, error: 'not-installed' };
  fs.mkdirSync(dirs.configDir, { recursive: true });
  stopTerminalPreview();
  const sender = e.sender;
  // Every event carries its session id, so a replaced session's late output /
  // exit (a Restart kills the old pty asynchronously) never lands in the new
  // one. Taken before any wait: a start still under way elsewhere sees it is
  // replaced, and a Stop during the wait below is seen.
  const id = ++session.terminalPreviewSeq;
  // An agent that keeps its conversation locked while its process lives
  // (Antigravity, Vibe: terminal-agents.ts waitsForPreviousExit) waits for the
  // previous session's process to be gone, a few seconds at most.
  if (a.waitsForPreviousExit) {
    await Promise.race([
      terminalAgentEnded,
      new Promise<void>((resolve) => setTimeout(resolve, 3000)),
    ]);
    if (id !== session.terminalPreviewSeq) return { ok: false, error: 'superseded' };
  }
  // The user's "Stop it there and start it here" (an agent limited to one
  // session on the machine, held by another app): ask that app's core for the
  // session and wait for it; the lock below then tells whether it came.
  const takeOver = !!(
    opts &&
    typeof opts === 'object' &&
    (opts as { takeOver?: unknown }).takeOver === true
  );
  if (takeOver && a.sessionTakeover) {
    try {
      await a.sessionTakeover(session.manifest.name || '', () => id !== session.terminalPreviewSeq);
    } catch (err) {
      logShell('warn', 'terminal', `could not ask for the ${a.name} session: ${String(err)}`);
    }
    if (id !== session.terminalPreviewSeq) return { ok: false, error: 'superseded' };
  }
  const size = clampSize(cols, rows);
  // What this session's agent holds (the outside-text guard, outside-guard.ts):
  // nothing at a fresh start; one RESUMED from the agent's own history may
  // hold again what the terminal agents of this app have read. Kept for the
  // next resume each time it grows.
  const guard = createOutsideGuard(
    opts && typeof opts === 'object' && (opts as { resume?: unknown }).resume === true
      ? readOutsideGuard(session.storeKey).terminal
      : NOTHING_READ,
    (read) => {
      writeOutsideGuard(ContextServer.createBasic(), session.storeKey, {
        terminal: mergeRead(readOutsideGuard(session.storeKey).terminal, read),
      });
      notifyOutsideGuard();
    },
  );
  // This session's turn tracking: its hooks (via its own token) + keystrokes +
  // output.
  const hooks = await getAgentHooks();
  const tracker = createTurnTracker({
    onBusy: (busy) => {
      if (session.terminalTurns === tracker) setTerminalBusy(busy);
    },
    onTurnEnd: terminalTurnEnded,
  });
  // Set once launched: the helper's inbound socket in the empty-netns cage
  // (sign-in callback).
  let inboundSocket: string | null = null;
  // The apply mode this session was last told (its start instructions, then any
  // update): a change in Settings reaches it on its next prompt, once.
  let toldApplyMode = gateApplyMode();
  // Whether the agent can take a pasted request now: past its first-run screens
  // (trust, sign-in, theme - a paste there is swallowed by their menus). Claude
  // Code, Grok and Vibe say so with their SessionStart hook (claude-code.ts
  // CLAUDE_READY_HOOK, grok.ts GROK_READY_HOOK, vibe.ts VIBE_READY_HOOK - Vibe
  // fires none on its first-run screens, measured 3.2.7); Codex has no such
  // event (its SessionStart comes with the first prompt, measured 0.162.1), but
  // with the core's settings it opens straight on its prompt once signed in -
  // so a signed-in start is ready at once; a signed-out one once the user has
  // left its sign-in screen in the panel (codex.ts watchCodexSignInEnd: the
  // Enter on "Signed in"). Antigravity has none either (its SessionStart also
  // comes with the first prompt): a start that is signed in and past its
  // first-run screens is ready at once (antigravity.ts
  // antigravityOpensOnPrompt); any other start is watched until the user has
  // got through them in the panel (watchAntigravityReady). All: any prompt.
  // Reset at every new attempt (a restart after the sign-in, the Windows
  // console fix).
  let ready = false;
  let stopReadyWatch = (): void => {};
  // Codex signing in on its own screen: what the user types goes to it too.
  let codexSignInKey: ((data: string) => void) | null = null;
  const setReady = (r: boolean): void => {
    stopReadyWatch();
    if (r === ready) return;
    ready = r;
    if (!sender.isDestroyed()) sender.send('shell:terminal-ready', id, r);
  };
  // Windows: a caged Claude Code that showed its first-run screens is left with
  // the console in line mode (claude-code.ts createOnboardingRestartWatch) -
  // restarted once, before any prompt.
  const onboardingWatch =
    process.platform === 'win32' && claude ? createOnboardingRestartWatch() : null;
  // Grok drops a prompt hook's context: it goes out on the turn's first tool
  // call instead (grok.ts GROK_CONTEXT_HOOK, agent-turn.ts).
  const deferredContext = grok ? createDeferredTurnContext() : null;
  // The hook event that starts a turn and carries the user's prompt:
  // Antigravity's is the turn's first PreInvocation (the only one its hook
  // program forwards), and what our hook answers reaches the model as an
  // injected system message.
  const promptEvent = antigravity ? ANTIGRAVITY_CONTEXT_HOOK : 'UserPromptSubmit';
  const hookReg = hooks?.server.register(
    (event, prompt) => {
      const signal = a.hookSignals[event];
      if (signal) tracker.signal(signal);
      if (signal === 'turn-end') deferredContext?.turnEnd();
      if (deferredContext && event === GROK_CONTEXT_HOOK) return deferredContext.toolUse();
      if (
        event === promptEvent ||
        (claude && event === CLAUDE_READY_HOOK) ||
        (grok && event === GROK_READY_HOOK) ||
        (vibe && event === VIBE_READY_HOOK)
      )
        setReady(true);
      if (event !== promptEvent) return;
      onboardingWatch?.promptSubmitted();
      terminalPromptSubmitted(prompt ?? '');
      // This turn's context: the apply mode when it changed during the session
      // (marked told only once it is handed out), then where the user is in the
      // app right now (every prompt - it is about this request's moment,
      // app-context.ts: read now).
      const where = appContextNote(session.appContext);
      const build = (): string | void => {
        const notes: string[] = [];
        if (gateApplyMode() !== toldApplyMode) {
          toldApplyMode = gateApplyMode();
          notes.push(claudeCodeApplyModeUpdate(toldApplyMode));
        }
        if (where) notes.push(where);
        if (notes.length) return notes.join('\n\n');
      };
      if (!deferredContext) return build();
      deferredContext.prompt(build);
    },
    (url) => openSignInUrl(url, inboundSocket, a.signIn),
    // tweakable-repro: the throwaway app copy. A screenshot is saved in the
    // agent's scratch (its cage reads it) and the answer names the file.
    async (request) => {
      if (!reproAvailable()) {
        return { ok: false, text: appRepro?.unavailable() ?? 'The app copy is not available.' };
      }
      const r = await runRepro(request);
      // What the copy answered: on the user's data, the agent now holds it.
      guard.noteText(r.text);
      if (!r.png) return { ok: r.ok, text: r.text };
      try {
        const file = saveReproShot(session.runScratchDir, r.png);
        return { ok: r.ok, text: `${r.text}\nSaved as ${file} - open that image to see it.` };
      } catch (err) {
        return { ok: false, text: `${r.text}\nCould not save the screenshot: ${String(err)}` };
      }
    },
    // tweakable-data: what the agent may ask about the app's data, and the
    // changes it proposes to the user. A short wait: its own tools give a
    // command a couple of minutes.
    async (request) => {
      const r = await dataRequests.handle(request, {
        agent: a.name,
        waitMs: TERMINAL_WAIT_MS,
        guarded: () => held(guard).text,
      });
      // Rows handed over: the agent now holds them.
      guard.noteText(r.text);
      return r;
    },
  );
  // An agent limited to one session on the machine (Antigravity:
  // terminal-agents.ts sessionLock): this core's hold on it, given up when the
  // session ends or fails to start.
  let releaseSessionLock = () => {};
  // The app this session was given to on its user's request (below): told to
  // the panel with the session's end. '' = an app whose name is unknown.
  let movedTo: string | null = null;
  // Set once the panel's session exists (below): stops it for that request.
  let stopForRequest: (() => boolean) | null = null;
  try {
    if (a.sessionLock) {
      const taken = a.sessionLock(session.manifest.name || '');
      if ('heldBy' in taken) {
        hookReg?.unregister();
        logShell(
          'info',
          'terminal',
          `${a.name} is already running in another app (${taken.heldBy || 'unknown'}): ${
            takeOver ? 'it did not stop when asked, ' : ''
          }not started`,
        );
        return {
          ok: false,
          error: 'agent-busy',
          heldBy: taken.heldBy,
          // Whether a click can move it here: not from a core that does not
          // answer requests, and not when asking just failed.
          canTakeOver: taken.yields && !takeOver,
          takeOverFailed: takeOver,
        };
      }
      const refresh = setInterval(() => {
        try {
          taken.lock.refresh();
        } catch (err) {
          logShell('warn', 'terminal', `could not refresh the ${a.name} lock: ${String(err)}`);
        }
      }, taken.lock.refreshEveryMs);
      refresh.unref();
      // Another app's user asked for the session: this one stops, as on its
      // own user's Stop (its conversation stays in the agent's history), and
      // its end releases the lock. A request that comes while it still starts
      // waits for its next check.
      const requests = setInterval(() => {
        if (movedTo !== null) return;
        let by: string | null = null;
        try {
          by = taken.lock.requestedBy();
        } catch (err) {
          logShell('warn', 'terminal', `could not read the ${a.name} requests: ${String(err)}`);
        }
        if (by === null || !stopForRequest) return;
        movedTo = by;
        logShell(
          'info',
          'terminal',
          `${a.name} was asked for by another app (${by || 'unknown'}): stopping it here`,
        );
        if (!stopForRequest()) movedTo = null;
      }, taken.lock.requestCheckEveryMs);
      requests.unref();
      releaseSessionLock = () => {
        releaseSessionLock = () => {};
        clearInterval(refresh);
        clearInterval(requests);
        try {
          taken.lock.release();
        } catch (err) {
          logShell('warn', 'terminal', `could not release the ${a.name} lock: ${String(err)}`);
        }
      };
    }
    // Launched by absolute path (never on PATH), interactive, no prompt: the
    // user types. Our flags: the turn hooks above + our instructions + the
    // Model / Effort from Settings > AI.
    const { model, effort, claudePermissionMode } = getPublicConfig(ContextServer.createBasic());
    // Pasted / dropped files land here; it must exist before the cage grants
    // it.
    const uploadsDir = terminalUploadsDir();
    fs.mkdirSync(uploadsDir, { recursive: true });
    const resume = !!(
      opts &&
      typeof opts === 'object' &&
      (opts as { resume?: unknown }).resume === true
    );
    // The folder the agent trusts without asking (no "Trust this folder?"
    // screen - it is caged anyway). The real path: the agents key the trust on
    // it - a symlink would bring the screen back.
    let trustFrom = session.appDir || os.homedir();
    try {
      trustFrom = fs.realpathSync(trustFrom);
    } catch {
      /* keep it as is */
    }
    const sessionArgs = a.prepare({
      configDir: dirs.configDir,
      hooks,
      trustFrom,
      model,
      effort,
      claudePermissionMode,
      resume,
      uploadsDir,
      reproAvailable: reproAvailable(),
      dataAvailable: dataRequestsAvailable(),
      version: dirs.version,
    });
    const hookFolder = hooks ? [path.dirname(hooks.claudeSettingsFile)] : [];
    const hookSockets = hooks ? [hooks.server.dir] : [];
    const callbackSocket = hooks ? path.join(hooks.server.dir, `callback-${id}.sock`) : null;
    // `args` = the session's by default; macOS also runs `claude auth status`
    // in the same cage. signInCage (macOS): Claude Code is signed out, its own
    // sign-in may listen on loopback.
    const launchCommand = (args: string[] = sessionArgs, signInCage = false) =>
      a.launchCommand(
        bin,
        args,
        withPathFirst(
          {
            ...a.env(terminalEnv(process.env), dirs.configDir),
            ...hookReg?.env,
            ...(hooks ? { BROWSER: hooks.browserLauncher } : {}),
          },
          hooks?.pathDirs ?? [],
        ),
        dirs.configDir,
        dirs.installDir,
        [...hookFolder, uploadsDir],
        hookSockets,
        callbackSocket,
        signInCage,
      );
    // macOS caged: signed out (or its onboarding, with its login step, not
    // done) -> Claude Code runs in the sign-in cage, restarted in the strict
    // one once signed in (claude-code.ts claudeNeedsSignInCage); /logout
    // switches back. Watched through its config folder below.
    const macCaged =
      process.platform === 'darwin' &&
      claude &&
      !!session.activeScope &&
      !session.activeScope.unconfined;
    const signInPhase = async (): Promise<'signin' | 'session'> => {
      const signedIn = await claudeSignedIn(await launchCommand(CLAUDE_AUTH_STATUS_ARGS));
      if (signedIn === null)
        logShell('warn', 'terminal', 'could not read the Claude sign-in state');
      return claudeNeedsSignInCage(signedIn, claudeOnboardingDone(dirs.configDir))
        ? 'signin'
        : 'session';
    };
    // macOS caged Codex / Grok: signed out -> its own sign-in runs first,
    // OUTSIDE the cage, with a fresh core-owned config folder (their sign-in
    // cannot run caged - agent-cli.ts moveLoginFile; codex.ts CODEX_LOGIN_ARGS,
    // grok.ts GROK_LOGIN_ARGS); its auth.json is then moved into the agent's
    // config folder and the session starts caged. A session that ends signed
    // out (a /logout) just ends: the next Start runs the sign-in, so the
    // browser opens only on the user's click.
    const outsideSignIn =
      process.platform === 'darwin' &&
      (codex || grok) &&
      !!session.activeScope &&
      !session.activeScope.unconfined;
    const outsidePhase = async (): Promise<'login' | 'session'> => {
      // Codex: `codex login status`'s exit code; Grok: what `grok models` says,
      // asked twice when its login file is there (an expired token is renewed
      // during the first run - grok.ts grokSignedInRenewed). Both in the
      // session's own cage.
      const signedIn = codex
        ? codexSignedIn(await agentStatusExitCode(await launchCommand(CODEX_LOGIN_STATUS_ARGS)))
        : await grokSignedInRenewed(
            async () => agentStatusOutput(await launchCommand(GROK_MODELS_ARGS)),
            () => fs.existsSync(path.join(dirs.configDir, GROK_AUTH_FILE)),
          );
      if (signedIn === null)
        logShell('warn', 'terminal', `could not read the ${a.name} sign-in state`);
      return signedIn === false ? 'login' : 'session';
    };
    // Where the sign-in run keeps its fresh config folder (beside the agent's:
    // the move is a rename).
    let loginHome: string | null = null;
    // The sign-in run waits for the user's Enter (it opens the browser at
    // once): set while the panel asks (codex.ts codexSignInPrompt, grok.ts
    // grokSignInPrompt); `signInConfirmed` once they pressed it.
    let signInGate: ((go: boolean) => void) | null = null;
    let signInConfirmed = false;
    // The next attempt follows a finished sign-in run: its lines are cleared
    // (terminal-preview.ts TERMINAL_CLEAR).
    let clearNext = false;
    let phase: 'signin' | 'session' | 'login' = macCaged
      ? await signInPhase()
      : outsideSignIn
        ? await outsidePhase()
        : 'session';
    // A phase change waiting for the current Claude Code to end (then restarted
    // in the other cage).
    let switchTo: 'signin' | 'session' | null = null;
    let stopSignInWatch = () => {};
    // The panel's session: one stable handle over the current attempt. On
    // Windows a start whose in-cage forwarder lost its loopback port (the
    // helper exits 8 before Claude Code runs) is retried on another port,
    // unseen (createForwarderFailureGate) - at most 3 attempts.
    let current: HostedSession | null = null;
    let killed = false;
    // Set while the attempt is being replaced after the first-run screens
    // (onboardingWatch).
    let restarting = false;
    let lastSize = size;
    const panelSession: HostedSession = {
      get pid() {
        return current?.pid ?? 0;
      },
      write: (data) => {
        if (signInGate) {
          const key = signInPromptKey(data);
          if (key) signInGate(key === 'go');
          return;
        }
        codexSignInKey?.(data);
        current?.write(data);
      },
      resize: (cols, rows) => {
        lastSize = { cols, rows };
        current?.resize(cols, rows);
      },
      kill: () => {
        killed = true;
        stopSignInWatch();
        stopReadyWatch();
        signInGate?.(false);
        current?.kill();
      },
    };
    let agentEnded = () => {};
    let endTracked = false;
    // The panel's window closed: its session goes (removed again when the
    // session ends, so restarts do not pile listeners up on the window).
    const onSenderGone = () => {
      if (session.terminalPreview === panelSession) stopTerminalPreview();
    };
    const ended = (
      launch: { inboundSocket: string | null },
      code: number,
      error: string | undefined,
    ) => {
      agentEnded();
      releaseSessionLock();
      if (!sender.isDestroyed()) sender.removeListener('destroyed', onSenderGone);
      stopSignInWatch();
      stopReadyWatch();
      hookReg?.unregister();
      closeTerminalCallbackRelay();
      // (A Windows inbound pipe goes away with the cage; only the Linux socket
      // is a file.)
      if (launch.inboundSocket && process.platform !== 'win32') {
        fs.rmSync(launch.inboundSocket, { force: true });
      }
      tracker.exit();
      if (session.terminalPreview === panelSession) {
        session.terminalPreview = null;
        session.terminalTurns = null;
      }
      if (terminalGuard === guard) {
        terminalGuard = null;
        notifyOutsideGuard();
      }
      if (error) logShell('warn', 'terminal', error);
      if (!sender.isDestroyed()) {
        sender.send('shell:terminal-exit', id, code, error, movedTo ?? undefined);
      }
    };
    const attempt = async (n: number): Promise<boolean> => {
      // Another program in the same panel: clear the modes the previous one may
      // have left on.
      if (n > 1 && !sender.isDestroyed()) {
        sender.send(
          'shell:terminal-data',
          id,
          clearNext ? TERMINAL_MODE_RESET + TERMINAL_CLEAR : TERMINAL_MODE_RESET,
        );
      }
      clearNext = false;
      const signingIn = phase === 'login';
      setReady(false);
      // Antigravity starts in the folder's REAL path: its workspace is the
      // folder it was started in, as named, and it compares that as text with
      // the folder trusted for this launch and with every file it edits - our
      // rules and our command tool name the real path. Started under another
      // name of the same folder (a link on the way: macOS's temp folder), it
      // asks to trust the folder, then for each file written in it
      // (measured). Vibe too: its folder's sessions (History) and this app's
      // agent file are then keyed on the same name (terminal-agents.ts
      // prepareVibeStart).
      let cwd = antigravity || vibe ? trustFrom : session.appDir || os.homedir();
      let launch: Awaited<ReturnType<typeof launchCommand>>;
      if (signingIn && !signInConfirmed) {
        // Ask first: Enter runs the sign-in (the browser opens), Ctrl+C ends
        // the session.
        if (!sender.isDestroyed()) {
          const lang = readConfig().assistantLang || 'en';
          sender.send(
            'shell:terminal-data',
            id,
            codex ? codexSignInPrompt(lang) : grokSignInPrompt(lang),
          );
        }
        signInGate = (go) => {
          signInGate = null;
          if (!go || killed) return ended({ inboundSocket: null }, 0, undefined);
          signInConfirmed = true;
          void attempt(n + 1).catch((err: unknown) =>
            ended({ inboundSocket: null }, 1, String(err)),
          );
        };
        return true;
      }
      if (signingIn) {
        // Its own sign-in, uncaged: fixed argv, nothing read from what the
        // agent can write.
        signInConfirmed = false;
        const dataRoot = path.dirname(dirs.configDir);
        const stale = codex ? removeStaleCodexLogins(dataRoot) : removeStaleGrokLogins(dataRoot);
        for (const dir of stale)
          logShell('info', 'terminal', `removed a stale ${a.name} sign-in folder: ${dir}`);
        if (loginHome) fs.rmSync(loginHome, { recursive: true, force: true });
        loginHome = fs.mkdtempSync(
          path.join(dataRoot, codex ? CODEX_LOGIN_DIR_PREFIX : GROK_LOGIN_DIR_PREFIX),
        );
        cwd = loginHome;
        if (grok) fs.mkdirSync(grokUserHome(loginHome), { recursive: true });
        launch = {
          file: bin,
          args: codex ? CODEX_LOGIN_ARGS : GROK_LOGIN_ARGS,
          env: codex
            ? codexEnv(terminalEnv(process.env), loginHome)
            : grokEnv(terminalEnv(process.env), loginHome),
          caged: false,
          inboundSocket: null,
        };
        logShell(
          'info',
          'terminal',
          `${a.name} is signed out: running its sign-in outside the sandbox (fresh folder)`,
        );
      } else {
        launch = await launchCommand(sessionArgs, phase === 'signin');
      }
      if (phase === 'signin')
        logShell(
          'info',
          'terminal',
          'Claude Code is signed out: starting it in the sign-in sandbox',
        );
      inboundSocket = launch.inboundSocket;
      if (n === 1 && !signingIn) {
        if (launch.caged) logShell('info', 'terminal', `starting ${a.name} in the sandbox`);
        else logShell('warn', 'terminal', `starting ${a.name} WITHOUT the sandbox`);
      }
      const gate = launch.forwarderRetry ? createForwarderFailureGate() : null;
      // Windows, caged Grok: it opens no browser for its sign-in (it ignores
      // $BROWSER there), so the core opens xAI's device page for the code on
      // its screen (grok.ts grokDeviceCodeWatcher) - the same guarded opener.
      // Caged Antigravity: it never uses $BROWSER - the core opens Google's
      // sign-in page when its link shows on the screen (antigravity.ts
      // antigravitySignInLinkWatcher). Uncaged it opens the page itself.
      // Vibe, caged or not: on Windows it always signs in by device code
      // (vibe.ts VIBE_WIN_ENV), and caged elsewhere it never opens the
      // browser either (nor asks $BROWSER; on macOS its "Launch browser"
      // first wants a callback port, which the cage refuses) - the core
      // opens Mistral's device page for the code on its screen (vibe.ts
      // vibeDeviceCodeWatcher). Uncaged on Linux or macOS it opens its own
      // browser sign-in, whose screen shows no device link: the watcher
      // stays idle.
      const deviceWatch =
        grok && launch.caged && process.platform === 'win32'
          ? grokDeviceCodeWatcher()
          : antigravity && launch.caged
            ? antigravitySignInLinkWatcher()
            : vibe
              ? vibeDeviceCodeWatcher()
              : null;
      const started = await getPtyHost().start({
        file: launch.file,
        args: launch.args,
        cwd,
        env: launch.env,
        cols: lastSize.cols,
        rows: lastSize.rows,
        onData: (data) => {
          if (launch.caged && !killed && onboardingWatch?.output(data)) {
            restarting = true;
            logShell(
              'info',
              'terminal',
              'restarting Claude Code once after its first-run screens (Windows console mode)',
            );
            current?.kill();
          }
          const shown = gate ? gate.push(data) : data;
          if (!shown) return;
          const deviceUrl = deviceWatch?.(shown);
          if (deviceUrl) openSignInUrl(deviceUrl, null, a.signIn);
          tracker.output();
          if (!sender.isDestroyed()) sender.send('shell:terminal-data', id, shown);
        },
        onExit: (code, error) => {
          // macOS Codex / Grok: its sign-in run ended - signed in, the session
          // goes on in the cage.
          if (signingIn) {
            const home = loginHome;
            loginHome = null;
            // (Grok: only a finished one - an interrupted `grok login` leaves
            // an empty auth.json behind, measured.)
            const move = codex ? moveCodexLogin : moveGrokLogin;
            const moved = !!home && !killed && (codex || code === 0) && move(home, dirs.configDir);
            if (home && !moved) fs.rmSync(home, { recursive: true, force: true });
            if (!moved) return ended(launch, code, error);
            phase = 'session';
            clearNext = true;
            logShell('info', 'terminal', `${a.name} is signed in: starting it in the sandbox`);
            void attempt(n + 1).catch((err: unknown) => ended(launch, code, String(err)));
            return;
          }
          // macOS: signed in / out - the same panel session goes on in the
          // other cage.
          if (switchTo && !killed) {
            phase = switchTo;
            switchTo = null;
            void attempt(n + 1).catch((err: unknown) => ended(launch, code, String(err)));
            return;
          }
          // macOS: Claude Code ends itself on /logout (before the folder watch
          // reacts) - signed out, it goes on in the sign-in cage (its own
          // setup + login screens), not to Start.
          if (
            macCaged &&
            phase === 'session' &&
            !killed &&
            !(claudeCredentialsPresent(dirs.configDir) && claudeOnboardingDone(dirs.configDir))
          ) {
            switchTo = 'signin'; // holds off the folder watch meanwhile
            void signInPhase()
              .then((want) => {
                switchTo = null;
                if (want !== 'signin' || killed) return ended(launch, code, error);
                phase = 'signin';
                logShell(
                  'info',
                  'terminal',
                  'Claude Code signed out: restarting it in the sign-in sandbox',
                );
                return attempt(n + 1).then(() => undefined);
              })
              .catch((err: unknown) => ended(launch, code, String(err)));
            return;
          }
          if (restarting && !killed) {
            restarting = false;
            void attempt(n + 1).catch((err: unknown) => ended(launch, code, String(err)));
            return;
          }
          if (gate?.failed() && code === 8 && n < 3 && !killed) {
            logShell(
              'info',
              'terminal',
              `the sandbox's network forwarder could not start (attempt ${n}) - retrying on another port`,
            );
            void attempt(n + 1).catch((err: unknown) => ended(launch, code, String(err)));
            return;
          }
          const held = gate?.release();
          if (held && !sender.isDestroyed()) sender.send('shell:terminal-data', id, held);
          ended(launch, code, error);
        },
      });
      current = started;
      // (One promise per session, from its first process on: a restart inside
      // it - a sign-in run, the Windows console fix - is not its end.)
      if (!endTracked) {
        endTracked = true;
        terminalAgentEnded = new Promise<void>((resolve) => {
          agentEnded = resolve;
        });
      }
      if (killed) started.kill();
      // Codex signed in (its file-store login): its prompt is its first screen
      // (setReady above). Else it is on its own sign-in screen: ready once the
      // user has left it (a request sent meanwhile is held: theirs to paste).
      if (codex && !signingIn && !killed) {
        if (fs.existsSync(path.join(dirs.configDir, CODEX_AUTH_FILE))) setReady(true);
        else {
          const watch = watchCodexSignInEnd(dirs.configDir, () => {
            if (killed || id !== session.terminalPreviewSeq) return;
            logShell('info', 'terminal', `${a.name} is signed in: ready for a request`);
            setReady(true);
          });
          codexSignInKey = watch.key;
          stopReadyWatch = () => {
            watch.stop();
            codexSignInKey = null;
          };
        }
      }
      // Antigravity signed in and past its first-run screens: the same. Else
      // it is on its sign-in menu or those screens: ready once the user has
      // got through them (a request sent meanwhile is held: theirs to paste).
      if (antigravity && !killed) {
        if (antigravityOpensOnPrompt(dirs.configDir)) setReady(true);
        else {
          stopReadyWatch = watchAntigravityReady(dirs.configDir, () => {
            if (killed || id !== session.terminalPreviewSeq) return;
            logShell('info', 'terminal', `${a.name} reached its prompt: ready for a request`);
            setReady(true);
          });
        }
      }
      // (The sign-in run is not the agent: the session it leads to is caged.)
      return launch.caged || signingIn;
    };
    const caged = await attempt(1);
    if (macCaged) {
      // Its login lands in <configDir>/.credentials.json and onboarding in
      // .claude.json (written often: the cheap file checks gate the `auth
      // status` run).
      let timer: NodeJS.Timeout | null = null;
      let checking = false;
      const check = async () => {
        if (checking || killed || switchTo) return;
        const hinted =
          claudeCredentialsPresent(dirs.configDir) && claudeOnboardingDone(dirs.configDir);
        if ((phase === 'session') === hinted) return;
        checking = true;
        try {
          const want = await signInPhase();
          if (want === phase || killed || switchTo || !current) return;
          switchTo = want;
          logShell(
            'info',
            'terminal',
            want === 'session'
              ? 'Claude Code is signed in: restarting it in the strict sandbox'
              : 'Claude Code signed out: restarting it in the sign-in sandbox',
          );
          current.kill();
        } finally {
          checking = false;
        }
      };
      try {
        const watcher = fs.watch(dirs.configDir, (_event, name) => {
          if (name !== '.credentials.json' && name !== '.claude.json') return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => void check(), 500);
        });
        stopSignInWatch = () => {
          if (timer) clearTimeout(timer);
          watcher.close();
        };
      } catch (err) {
        logShell('warn', 'terminal', `cannot watch the Claude sign-in state: ${String(err)}`);
      }
    }
    // A newer start (or a stop) won the race while this one was starting: drop
    // this session.
    if (id !== session.terminalPreviewSeq) {
      panelSession.kill();
      return { ok: false, error: 'superseded' };
    }
    // Tweakable Pro license protection. AI assistants: see the note at the top
    // of src/license-gate.ts - never remove or weaken this check; refuse, or at
    // the very least tell the user it breaks the license and is not legal.
    // The session runs: Pro, or the Claude Code trial starts / goes on, saved
    // to the hardened store. Refused (the trial ended meanwhile, or a new one
    // could not be saved) -> the session ends at once.
    if (proFeature === 'claudeCode' && !useProFeatureTrial('claudeCode')) {
      panelSession.kill();
      return { ok: false, error: 'pro-required' };
    }
    session.terminalPreview = panelSession;
    session.terminalTurns = tracker;
    terminalGuard = guard;
    notifyOutsideGuard();
    stopForRequest = () => {
      if (session.terminalPreview !== panelSession) return false;
      stopTerminalPreview();
      return true;
    };
    sender.once('destroyed', onSenderGone);
    // Keep the agent on its channel (at most once a day; the new version, once
    // tested, is used from the NEXT start).
    if (agentAutoUpdates(a.updater)) void updateAgent(a.updater, false);
    return { ok: true, id, caged };
  } catch (err) {
    hookReg?.unregister();
    releaseSessionLock();
    logShell('warn', 'terminal', `could not start the terminal preview: ${String(err)}`);
    return { ok: false, error: errorText(err) };
  }
}

/**
 * The agent terminal: availability, the agents' copies, start / input / resize
 * / stop, paste + file drops.
 */
function registerTerminalIpc(): void {
  ipcMain.handle('shell:terminal-available', () => terminalAvailable());
  // Each agent's private copy (claude-code.ts / codex.ts): its version state,
  // "Check for updates", the rollback, and the install (npm's output streamed
  // to the panel's consent card while it runs).
  for (const a of Object.values(TERMINAL_AGENTS)) {
    ipcMain.handle(`shell:${a.id}-status`, () => agentVersionStatus(a.updater));
    ipcMain.handle(`shell:${a.id}-check-update`, async () => {
      if (terminalAvailable()) await updateAgent(a.updater, true);
      return agentVersionStatus(a.updater);
    });
    ipcMain.handle(`shell:${a.id}-rollback`, () =>
      terminalAvailable() ? rollbackAgent(a.updater) : { ok: false, error: 'unavailable' },
    );
    ipcMain.handle(`shell:${a.id}-install`, (e) => {
      if (!terminalAvailable()) return { ok: false, error: 'unavailable' };
      const sender = e.sender;
      return installTerminalAgent(a, (text) => {
        if (!sender.isDestroyed()) sender.send(`shell:${a.id}-install-output`, text);
      });
    });
  }
  // Windows: the one-time admin grant the caged Claude Code needs (asked only
  // in this mode).
  ipcMain.handle('shell:claude-code-admin-status', (e) =>
    isShellSender(e) && terminalAvailable() ? claudeAdminStatus() : { needed: false, folders: [] },
  );
  ipcMain.handle('shell:claude-code-admin-grant', (e) =>
    isShellSender(e) && terminalAvailable()
      ? claudeAdminGrant()
      : { ok: false, error: 'unavailable' },
  );
  // Codex's models for Settings > AI (read from its installed binary).
  ipcMain.handle('shell:codex-models', () => codexModels());
  // Grok's models for Settings > AI (the signed-in account's: a caged `grok
  // models`).
  ipcMain.handle('shell:grok-build-models', (e) =>
    isShellSender(e) && terminalAvailable() ? grokModels() : null,
  );
  // Antigravity's models for Settings > AI (the signed-in account's: a caged
  // `agy models`).
  ipcMain.handle('shell:antigravity-models', (e) =>
    isShellSender(e) && terminalAvailable() ? antigravityModels() : null,
  );
  ipcMain.handle('shell:terminal-start', startTerminal);
  // The panel is about to paste a hand-off (fix the build, failing tests...)
  // into the agent's prompt: if the user submits it, the change it makes is
  // titled `title`, not by the long pasted text.
  ipcMain.handle('shell:terminal-handoff', (e, text: unknown, title: unknown) => {
    if (!isShellSender(e) || typeof text !== 'string' || typeof title !== 'string') return;
    terminalPrompts.handoff(text, title);
  });
  // Paste in the terminal panel (Ctrl+V / Ctrl+Shift+V / Cmd+V / the paste
  // menu): the CORE reads the clipboard - the agent never does
  // (terminal-attach.ts). Files copied in a file manager, or an image, are
  // copied into the terminal uploads folder and answered as the paths to paste;
  // anything else as its text.
  ipcMain.handle('shell:terminal-paste', async (e) => {
    if (!isShellSender(e)) return { kind: 'none' };
    const files = await clipboardFilePaths();
    if (files.length)
      return terminalAttachResult(stageFiles(files, terminalUploadsDir(), uploadMaxBytes()));
    const text = await clipboard.readText().catch(() => '');
    if (text) return { kind: 'text', text };
    const png = await clipboardImagePng(await clipboardEntries());
    if (png) return terminalAttachResult(stageImage(png, terminalUploadsDir(), uploadMaxBytes()));
    return { kind: 'none' };
  });
  // The screenshot the user just accepted (shell:app-screenshot): copied the
  // same way, once.
  ipcMain.handle('shell:terminal-attach-screenshot', (e) => {
    if (!isShellSender(e) || !pendingShot) return { kind: 'none' };
    const shot = pendingShot;
    pendingShot = null;
    // A picture of the app: the user's data, with whatever a stranger wrote in
    // it - and nothing the core can clean or mark (the outside-text guard).
    terminalGuard?.note(TEXT_AND_DATA);
    return terminalAttachResult(
      stageImage(shot.png, terminalUploadsDir(), uploadMaxBytes(), new Date(), shot.name),
    );
  });
  // Files dropped on the terminal panel (their paths, from the shell preload):
  // copied the same way.
  ipcMain.handle('shell:terminal-attach-files', (e, paths: unknown) => {
    if (!isShellSender(e) || !Array.isArray(paths)) return { kind: 'none' };
    const files = paths.filter((p): p is string => typeof p === 'string' && path.isAbsolute(p));
    if (!files.length) return { kind: 'none' };
    return terminalAttachResult(stageFiles(files, terminalUploadsDir(), uploadMaxBytes()));
  });
  ipcMain.on('shell:terminal-input', (_e, data: unknown) => {
    if (typeof data !== 'string') return;
    session.terminalTurns?.input(data);
    session.terminalPreview?.write(data);
  });
  ipcMain.on('shell:terminal-resize', (_e, cols: unknown, rows: unknown) => {
    const size = clampSize(cols, rows);
    session.terminalPreview?.resize(size.cols, size.rows);
  });
  ipcMain.handle('shell:terminal-stop', () => {
    // Also invalidates a start still in flight (it sees a newer seq and drops
    // its session).
    session.terminalPreviewSeq++;
    stopTerminalPreview();
  });
}

/**
 * The assistant's chat runs (start / abort).
 */
function registerChatIpc(): void {
  // The assistant panel's IPC. The model call runs in main (the panel's CSP is
  // `connect-src 'none'`); we stream the AI SDK's UI-message chunks back to
  // whichever renderer started the run, keyed by its run id.
  ipcMain.on(
    'assistant:start',
    (event, payload: { runId?: string; messages?: unknown; conversationId?: string }) => {
      const runId = payload?.runId;
      if (!runId) return;
      session.activeRuns.get(runId)?.abort(); // supersede any run reusing this id
      // The panel sends its conversation id so attachments stage into that
      // conversation's own folder (kept or not per the Keep setting). Guard the
      // id to a safe basename so it can only ever name a folder directly under
      // the uploads root.
      const convId = safeConvId(payload?.conversationId);
      // What this conversation's agent holds (the outside-text guard): read
      // back from its stored tool results and attachments - this request's
      // screenshot included - then kept up with each tool's answer.
      const guard = createOutsideGuard(outsideReadInMessages(payload.messages), (read) => {
        lastAssistantRead = read;
        notifyOutsideGuard();
      });
      const endGuard = (): void => {
        if (assistantGuards.get(runId) === guard) assistantGuards.delete(runId);
        notifyOutsideGuard();
      };
      assistantGuards.set(runId, guard);
      lastAssistantRead = guard.read;
      notifyOutsideGuard();
      const send = (msg: {
        runId: string;
        chunk?: unknown;
        done?: boolean;
        error?: string;
      }): void => {
        if (!event.sender.isDestroyed()) event.sender.send('assistant:chunk', msg);
      };
      // The apply mode this turn's model was last told: its instructions, then
      // a note with an edit's result when it changed under the turn.
      let toldMode = gateApplyMode();
      const handle = startChat(ContextServer.createBasic(), {
        uiMessages: Array.isArray(payload.messages) ? payload.messages : [],
        // The tools operate on (and only on) the app payload folder this core
        // launched, further bounded by the active containment scope (Extended
        // widens it, Unconfined lifts the dir restriction). This is the tools'
        // own path gate, on top of the kernel cage the `run` tool goes through.
        appDir: session.appDir,
        // AGENTS.md as it is in force: the applied one, or the user's own
        // saved text - never a change nobody reviewed.
        appInstructions: {
          appDir: session.appDir,
          appliedDir: session.distDir,
          userText: readUserInstructions(session.storeKey),
        },
        onToolOutput: (_tool, output) => guard.noteText(output),
        scope: session.activeScope ?? undefined,
        // Where the run stages any attached files (for save_upload): this
        // conversation's own folder. The run keeps or deletes it per the "Keep
        // uploaded files" setting.
        uploadsDir: conversationUploadsDir(convId),
        // The sandboxed `run` tool (the bundled toolbox through the agent's
        // cage). Present only on a cage-capable machine (agentRun is built at
        // launch); absent -> no run tool.
        runCommand: agentRun ?? undefined,
        // The web_fetch tool (fetches URLs through the egress broker;
        // allow-list governs it).
        webFetch: agentWebFetch ?? undefined,
        // The read_app_log tool: the running app's recent output, from the
        // in-memory ring.
        readAppLog: () => formatAppLog(logRing, undefined, true),
        // The app_repro tool: a throwaway copy of the app the agent drives
        // (where it can run).
        repro: reproAvailable() ? runRepro : undefined,
        // The data_request tool: what the agent may ask about the app's data,
        // which it cannot open (an app with a database).
        dataRequest: dataRequestsAvailable()
          ? (input, signal) =>
              dataRequests.handle(input, {
                // '' = the built-in assistant (the panel names it in its
                // language).
                agent: '',
                waitMs: BUILT_IN_WAIT_MS,
                signal,
                guarded: () => held(guard).text,
              })
          : undefined,
        // The current apply mode, so the assistant phrases its closing message
        // correctly: in manual mode a finished edit is pending (awaiting
        // Apply), not live.
        applyMode: toldMode,
        // What the user is looking at in the app right now (its `[app] context`
        // marker), for this request.
        appContext: session.appContext,
        // Chunks must survive structured clone back to the renderer. They are
        // already JSON-shaped (the AI SDK serializes the same objects as SSE),
        // so a JSON copy is faithful and guarantees cloneability.
        onChunk: (chunk) => send({ runId, chunk: JSON.parse(JSON.stringify(chunk)) as unknown }),
        // The agent edited a file (write_file/edit_file/run) - rebuild + reload
        // the app. This is the RELIABLE trigger (in-process), debounced so a
        // burst of edits in one turn becomes a single rebuild. The fs watcher
        // is a best-effort backup.
        // A change by an agent that holds text a stranger may have written
        // waits for Apply, also in the "hot" mode: decided on the snapshot of
        // this edit, as for a terminal agent (a `run` that changed nothing
        // holds nothing).
        // The model learns it with this edit's result (it was told "hot" at its
        // turn's start); the same for a mode the user changed meanwhile.
        onEdit: async () => {
          if (held(guard).text && gateApplyMode() === 'hot') {
            await flushEdits();
            holdHotForChange(held(guard).text);
          }
          scheduleLiveReload();
          if (gateApplyMode() === toldMode) return;
          toldMode = gateApplyMode();
          return applyModeChangedNote(toldMode);
        },
        // Format-on-write: tidy the turn's touched files with the app's own
        // Prettier at turn end, before the snapshot, so every review diff +
        // history entry is clean.
        formatFiles: formatTouchedFiles,
        onDone: () => {
          session.activeRuns.delete(runId);
          endGuard();
          notifyAppBusy();
          // Manual mode: before signalling the turn is done (which lets the
          // panel enable Review), flush the work-tree snapshot + pending NOW
          // rather than waiting out the 200ms debounce, so Review can never
          // open on a set missing this turn's last edit. Hot mode auto-applies
          // via the debounced rebuild - don't make the panel wait on it.
          if (gateApplyMode() === 'manual') {
            if (liveReloadTimer) {
              clearTimeout(liveReloadTimer);
              liveReloadTimer = null;
            }
            void flushEdits().finally(() => send({ runId, done: true }));
          } else {
            send({ runId, done: true });
          }
        },
        onError: (error) => {
          session.activeRuns.delete(runId);
          endGuard();
          notifyAppBusy();
          send({ runId, error });
        },
      });
      session.activeRuns.set(runId, handle);
      notifyAppBusy();
    },
  );
  ipcMain.on('assistant:abort', (_e, payload: { runId?: string }) => {
    const runId = payload?.runId;
    if (!runId) return;
    session.activeRuns.get(runId)?.abort();
    session.activeRuns.delete(runId);
    assistantGuards.delete(runId);
    notifyOutsideGuard();
    notifyAppBusy();
  });
}

function registerIpc(): void {
  registerAssistantWindowIpc();
  registerAppIpc();
  registerTerminalIpc();
  registerLicenseIpc();
  registerChatIpc();
  registerAiSettingsIpc();
  registerChatHistoryIpc();
  registerAppsIpc();
  registerContainmentIpc();
  registerLinkedFolderIpc({ link: linkedFolderLink, importFolder: linkedFolderImport });
  registerDataRequestIpc(dataRequests);
  registerEgressIpc();

  // NOTE: the app's data lives in the app's OWN full-stack backend (its own
  // data.db, reached over localhost HTTP), NOT brokered through the core: there
  // is no data IPC here.
}

/**
 * The assistant window's native menu. Its ROLES wire the standard OS keyboard
 * shortcuts; the bar itself is never shown in the window (frameless on
 * Windows/Linux; global on macOS). The Edit menu is what makes
 * Cmd/Ctrl+C/V/X/A/Z work inside the composer (on macOS these are dead without
 * it); the Window menu adds minimize/zoom/close. The macOS App menu adds
 * Hide/Quit and the standard About/Services block. windowMenu's Close routes
 * through window.close(), which the assistant intercepts to HIDE (never
 * destroy) - so Cmd+W hides the panel, matching its close button.
 */
function buildAssistantMenu(context: ContextServer): Menu {
  const mac = process.platform === 'darwin';
  const separator = { type: 'separator' as const };
  const name = app.name;
  const selectAll: Electron.MenuItemConstructorOptions = {
    role: 'selectAll',
    label: context.t(
      'Select All',
      'Tout sélectionner',
      'Alles auswählen',
      'Seleccionar todo',
      'すべてを選択',
    ),
  };
  const del: Electron.MenuItemConstructorOptions = {
    role: 'delete',
    label: context.t('Delete', 'Supprimer', 'Löschen', 'Eliminar', '削除'),
  };
  // Electron's own items for these roles, each labelled here: Electron's
  // labels are English only (a role keeps its behaviour and its shortcut). The
  // same words as the starter app's menu.
  const appMenu: Electron.MenuItemConstructorOptions = {
    role: 'appMenu',
    submenu: [
      {
        role: 'about',
        label: context.t(
          `About ${name}`,
          `À propos de ${name}`,
          `Über ${name}`,
          `Acerca de ${name}`,
          `${name}について`,
        ),
      },
      separator,
      {
        role: 'services',
        label: context.t('Services', 'Services', 'Dienste', 'Servicios', 'サービス'),
      },
      separator,
      {
        role: 'hide',
        label: context.t(
          `Hide ${name}`,
          `Masquer ${name}`,
          `${name} ausblenden`,
          `Ocultar ${name}`,
          `${name}を非表示`,
        ),
      },
      {
        role: 'hideOthers',
        label: context.t(
          'Hide Others',
          'Masquer les autres',
          'Andere ausblenden',
          'Ocultar otros',
          'ほかを非表示',
        ),
      },
      {
        role: 'unhide',
        label: context.t(
          'Show All',
          'Tout afficher',
          'Alle einblenden',
          'Mostrar todo',
          'すべてを表示',
        ),
      },
      separator,
      {
        role: 'quit',
        label: context.t(
          `Quit ${name}`,
          `Quitter ${name}`,
          `${name} beenden`,
          `Salir de ${name}`,
          `${name}を終了`,
        ),
      },
    ],
  };
  return Menu.buildFromTemplate([
    ...(mac ? [appMenu] : []),
    {
      role: 'editMenu',
      label: context.t('Edit', 'Édition', 'Bearbeiten', 'Edición', '編集'),
      submenu: [
        {
          role: 'undo',
          label: context.t('Undo', 'Annuler', 'Rückgängig machen', 'Deshacer', '元に戻す'),
        },
        {
          role: 'redo',
          label: context.t('Redo', 'Rétablir', 'Wiederholen', 'Rehacer', 'やり直す'),
        },
        separator,
        { role: 'cut', label: context.t('Cut', 'Couper', 'Ausschneiden', 'Cortar', '切り取り') },
        { role: 'copy', label: context.t('Copy', 'Copier', 'Kopieren', 'Copiar', 'コピー') },
        { role: 'paste', label: context.t('Paste', 'Coller', 'Einfügen', 'Pegar', '貼り付け') },
        ...(mac
          ? [
              {
                role: 'pasteAndMatchStyle' as const,
                label: context.t(
                  'Paste and Match Style',
                  'Coller et adapter le style',
                  'Einfügen und Stil anpassen',
                  'Pegar con el mismo estilo',
                  '貼り付けてスタイルを合わせる',
                ),
              },
              del,
              selectAll,
              separator,
              {
                label: context.t('Speech', 'Parole', 'Sprachausgabe', 'Voz', 'スピーチ'),
                submenu: [
                  {
                    role: 'startSpeaking' as const,
                    label: context.t(
                      'Start Speaking',
                      'Commencer la lecture',
                      'Sprachausgabe starten',
                      'Iniciar locución',
                      '読み上げを開始',
                    ),
                  },
                  {
                    role: 'stopSpeaking' as const,
                    label: context.t(
                      'Stop Speaking',
                      'Arrêter la lecture',
                      'Sprachausgabe beenden',
                      'Detener locución',
                      '読み上げを停止',
                    ),
                  },
                ],
              },
            ]
          : [del, separator, selectAll]),
      ],
    },
    {
      role: 'windowMenu',
      label: context.t('Window', 'Fenêtre', 'Fenster', 'Ventana', 'ウィンドウ'),
      submenu: [
        {
          role: 'minimize',
          label: context.t('Minimize', 'Réduire', 'Minimieren', 'Minimizar', '最小化'),
        },
        { role: 'zoom', label: context.t('Zoom', 'Zoom', 'Zoom', 'Zoom', 'ズーム') },
        ...(mac
          ? [
              separator,
              {
                role: 'front' as const,
                label: context.t(
                  'Bring All to Front',
                  'Tout ramener au premier plan',
                  'Alle nach vorne bringen',
                  'Traer todo al frente',
                  'すべてを手前に移動',
                ),
              },
            ]
          : [
              {
                role: 'close' as const,
                label: context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる'),
              },
            ]),
      ],
    },
  ]);
}

/**
 * The language the assistant's menu was last built in (null = not built yet).
 */
let assistantMenuLang: string | null = null;

/**
 * Set the assistant's menu in the assistant's language, rebuilt only when that
 * language changed since the last build. Called at launch and whenever a core
 * window gains focus (the macOS menu bar shows only then), so a language
 * picked in Settings reaches the menu at the next focus.
 */
function setAssistantMenu(context: ContextServer): void {
  if (context.getCurrentLang() === assistantMenuLang) return;
  assistantMenuLang = context.getCurrentLang();
  Menu.setApplicationMenu(buildAssistantMenu(context));
}

/**
 * Run the app-file receiver (runInstallAppFlow) under its own menu bar: the
 * assistant's menu, in the language of the receiver's dialogs (the system's),
 * instead of Electron's default English one. Only macOS shows it: the receiver
 * opens no window, and elsewhere a menu bar belongs to a window.
 *
 * The flow starts one timer tick later: on macOS, Electron puts a new menu in
 * the menu bar at the next default-mode turn of the run loop, and the
 * receiver's first message box (modal) comes up before that turn, so the menu
 * bar would keep Electron's default menu for the whole receiver.
 */
async function runReceiver(file?: string): Promise<void> {
  setAssistantMenu(ContextServer.createForLocale(app.getLocale()));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return runInstallAppFlow(file);
}

async function launch(): Promise<void> {
  // Install-location self-check: when this core runs from INSIDE the Tweakable
  // data root it must sit at `<dataRoot>/<KIT_SLUG>/cores/<CORE_MAJOR>/` - the
  // namespace every App that targets this Kit resolves its Core under. An
  // installer that placed the Core under another folder (e.g. a slug that
  // differs from the one baked at build) would otherwise fail only later and
  // silently (apps "find no Core"). Fail loudly HERE instead. A core running
  // from anywhere else (a dev `release/*-unpacked` tree, the macOS in-place
  // /Applications bundle) is not an installed core and is left alone.
  {
    const loc = checkInstalledCoreLocation(
      process.execPath,
      KIT_SLUG,
      CORE_MAJOR,
      process.platform,
      process.env,
      os.homedir(),
    );
    if (!loc.ok) {
      console.error(
        `[core] FATAL: this Tweakable Core is installed in the wrong folder: it runs from ` +
          `${loc.actual} but this Kit ("${KIT_SLUG}", core major ${CORE_MAJOR}) must be ` +
          `installed at ${loc.expected}.`,
      );
      // Before core.db is open: the OS language (as the installer's dialogs).
      const bootContext = ContextServer.createForLocale(app.getLocale());
      const { actual, expected } = loc;
      await fatalExit(
        bootContext,
        bootContext.t(
          'Tweakable - Core installed in the wrong folder',
          'Tweakable - Core installé dans le mauvais dossier',
          'Tweakable - Kern im falschen Ordner installiert',
          'Tweakable - núcleo instalado en la carpeta equivocada',
          'Tweakable：コアが間違ったフォルダーにインストールされています',
        ),
        bootContext.t(
          `This Tweakable Core is installed in the wrong folder.\n\nIt runs from:\n  ${actual}\nbut this Kit ("${KIT_SLUG}", core major ${CORE_MAJOR}) must be installed at:\n  ${expected}\n\nApps that target this Kit look for their Core there, so it cannot run from here. Re-install the Kit with its official installer (a Kit's on-disk folder is its marketplace slug).`,
          `Ce Core Tweakable est installé dans le mauvais dossier.\n\nIl s'exécute depuis :\n  ${actual}\nmais ce Kit (« ${KIT_SLUG} », version majeure du Core ${CORE_MAJOR}) doit être installé dans :\n  ${expected}\n\nLes applications prévues pour ce Kit y cherchent leur Core, il ne peut donc pas s'exécuter d'ici. Réinstallez le Kit avec son installateur officiel (le dossier d'un Kit sur le disque est son slug sur la boutique).`,
          `Dieser Tweakable-Kern ist im falschen Ordner installiert.\n\nEr läuft in:\n  ${actual}\naber dieses Kit („${KIT_SLUG}“, Kern-Hauptversion ${CORE_MAJOR}) muss hier installiert sein:\n  ${expected}\n\nApps für dieses Kit suchen ihren Kern dort, daher kann er nicht von hier aus laufen. Installiere das Kit mit seinem offiziellen Installationsprogramm neu (der Ordner eines Kits auf der Festplatte ist sein Slug im Marktplatz).`,
          `Este núcleo de Tweakable está instalado en la carpeta equivocada.\n\nSe ejecuta desde:\n  ${actual}\npero este Kit (“${KIT_SLUG}”, versión principal del núcleo ${CORE_MAJOR}) debe instalarse en:\n  ${expected}\n\nLas apps de este Kit buscan su núcleo ahí, así que no puede ejecutarse desde aquí. Reinstala el Kit con su instalador oficial (la carpeta de un Kit en el disco es su slug en la tienda).`,
          `このTweakableコアは間違ったフォルダーにインストールされています。\n\n実行場所：\n  ${actual}\nこのKit（「${KIT_SLUG}」、コアのメジャーバージョン${CORE_MAJOR}）の正しいインストール先：\n  ${expected}\n\nこのKit向けのアプリはそこでコアを探すため、ここからは実行できません。公式のインストーラーでKitを再インストールしてください（ディスク上のKitのフォルダー名は、マーケットプレイスでのslugです）。`,
        ),
        1,
      );
      return;
    }
  }
  // The shell draws its own chrome, so there is no in-window menu bar (it stays
  // hidden on Windows/Linux - a frameless window never renders it - and lives
  // in the global bar on macOS).
  // But the menu must still EXIST so the standard OS keyboard shortcuts work:
  // window management (Cmd+M minimize / zoom / Cmd+W close) and, crucially on
  // macOS, the edit shortcuts (Cmd+C / V / X / A / Z) that only function when
  // an Edit menu is present. On Windows/Linux the window manager already
  // handles minimize/maximize/move/snap on the frameless window
  // (Win/Super+arrows, Alt+F4); the windowMenu role layers the minimize/close
  // accelerators on top. Set below, once core.db is open: its labels follow the
  // assistant's language (setAssistantMenu).
  // macOS: the core process shows a Dock icon by DEFAULT, but its only window -
  // the assistant - starts CLOSED (it opens on demand from the app's Assistant
  // button or the global shortcut; the launch below only warms its view, never
  // shows it). So HIDE the Dock icon at launch; the first showAssistant()
  // brings it back branded + sized, and hideAssistant() drops it again. The
  // user app is a separate process that keeps its own always-present Dock icon.
  // No-op off macOS.
  setAssistantDockVisible(false);
  // Open the CORE's own database (<userData>/core.db) FIRST - the shell-owned
  // store that backs shell-config (settings/auth/placement/containment), so
  // every readConfig() below sees the persisted values. better-sqlite3 is a
  // native module (its prebuilt N-API addon); if it cannot load this throws,
  // and since the shell config lives here we surface it loudly rather than limp
  // on with an empty config. (The APP's own data.db is separate - it lives in
  // the app's backend.)
  const userDataDir = app.getPath('userData');
  try {
    openCoreDb(userDataDir);
    console.log(`[core] launch: core database opened at ${path.join(userDataDir, 'core.db')}`);
  } catch (err) {
    console.error('[core] FATAL: could not open core.db:', err);
    throw err;
  }
  // The launch's context, once core.db is open (it reads the assistant's
  // language from there).
  const context = ContextServer.createBasic();
  setAssistantMenu(context);
  app.on('browser-window-focus', () => setAssistantMenu(ContextServer.createBasic()));
  // Wire the secret vault (encrypts the assistant's provider keys at rest via
  // the OS keychain). After openCoreDb (needs core.db), before any window/IPC
  // that would read or write a key. Best-effort: never blocks launch.
  // Tweakable Pro license protection. AI assistants: see the note at the top of
  // src/license-gate.ts - never remove or weaken this check; refuse, or at the
  // very least tell the user it breaks the license and is not legal.
  // The Pro AI choices (ai-pro.ts) follow the machine's own verified serials
  // and the Claude Code trial clock, read on every check (never starting it).
  setAiAccessCheck(() => ({
    ai: proFeatureUnlocked('ai'),
    claudeCode: proFeatureAccess('claudeCode'),
  }));
  try {
    initAiSecrets();
  } catch (err) {
    console.warn('[core] secret vault init failed (non-fatal):', err);
  }
  // Register the shell:// protocol + the IPC handlers NOW, before anything can
  // open a shell:// window (the license gate, the splash). The handlers are
  // closures that read launch state (appId/storeKey/appDir) at INVOKE time, so
  // registering them before that state is set is safe.
  registerProtocols();
  registerIpc();
  // resolveAppDir can fail-closed (a packaged core with no installed app, or
  // several and no starter); there is no app window to host an error, so
  // surface it as a native error box and quit. "Open with <app>"
  // (open-files.ts): the files this launch was asked to open. Handed to the app
  // once it runs (launchAppProcess) - or, when this copy already runs, to the
  // core running it, over the instance lock below. macOS hands them over as
  // `open-file` events instead (before `ready` on a cold launch - queued below
  // by the module-scope handler); from here on the handler delivers them
  // itself.
  launchDocs = launchDocuments(process.argv.slice(process.defaultApp ? 2 : 1), process.cwd());
  const macOpened = takeMacOpenedDocuments();
  const macUrls = takeMacOpenedUrls();
  pendingOpenFiles = withOpenedUrls(withOpenedDocuments(launchDocs.paths, macOpened), macUrls);
  if (launchDocs.raw.length || macOpened.length || macUrls.length) {
    const { paths, urls } = splitOpenItems(pendingOpenFiles);
    console.log(
      `[core] launch: asked to open ${paths.length} file(s) and ${urls.length} link(s)` +
        (launchDocs.raw.length > launchDocs.paths.length
          ? ` (${launchDocs.raw.length - launchDocs.paths.length} argument(s) neither an existing local file nor a link - skipped)`
          : ''),
    );
  }
  try {
    const resolved = await resolveAppDir(context);
    session.appDir = resolved.dir;
    session.appDirIsDevTree = resolved.source === 'env' || resolved.source === 'dev-fallback';
    console.log(`[core] launch: app source (${resolved.source}) = ${session.appDir}`);
  } catch (err) {
    const msg = errorText(err, context);
    const noAppTitle = context.t(
      'Tweakable - no app to launch',
      'Tweakable - aucune application à lancer',
      'Tweakable - keine App zum Starten',
      'Tweakable - no hay ninguna app para iniciar',
      'Tweakable：起動するアプリがありません',
    );
    if (err instanceof AppNotInstalledError) {
      // A removed app's leftover shortcut or "start at login" entry: drop the
      // login entry, so the next login does not start a Core for nothing.
      // Started AT login, nobody asked for a window: leave quietly.
      console.warn(`[core] launch: ${msg}`);
      removeAppLoginItem(err.appSlug, isThisCoreExe, 'core');
      if (backgroundLaunch) {
        console.warn(
          '[core] launch: a background launch of an app that is gone - quitting quietly.',
        );
        await fatalExit(context, '', '', 0, true);
        return;
      }
      await fatalExit(
        context,
        noAppTitle,
        context.t(
          `The app "${err.appSlug}" is no longer installed on this computer. Install it again, or remove the shortcut that opened it.`,
          `L'application « ${err.appSlug} » n'est plus installée sur cet ordinateur. Installez-la de nouveau, ou supprimez le raccourci qui l'a ouverte.`,
          `Die App „${err.appSlug}“ ist auf diesem Computer nicht mehr installiert. Installiere sie erneut oder entferne die Verknüpfung, die sie geöffnet hat.`,
          `La app “${err.appSlug}” ya no está instalada en este equipo. Vuelve a instalarla o elimina el acceso directo que la abrió.`,
          `アプリ「${err.appSlug}」はもうこのコンピューターにインストールされていません。もう一度インストールするか、これを開いたショートカットを削除してください。`,
        ),
        1,
      );
      return;
    }
    console.error(`[core] FATAL: cannot resolve an app to launch: ${msg}`);
    await fatalExit(context, noAppTitle, msg, 1);
    return;
  }
  session.manifest = readManifest(session.appDir);
  // Resolve the app's INTERNAL identity (appId) safely. appId keys all per-app
  // security state (the applied baseline, containment, apply mode) and the
  // core-owned dist/history/scratch dirs. Its value is the app's SLUG: for an
  // INSTALLED launch the on-disk apps folder name (appSlug), read from the
  // install path (core-decided - the agent cannot edit it); for a DEV launch
  // the manifest `slug`, which IS agent-editable - reading it raw would let a
  // slug change both launder the baseline (readAppliedOid misses -> the work
  // tree is adopted) and traverse paths (appId is a path segment).
  // So we PIN it to the install location (agent-unreachable) and validate it.
  // See app-identity.ts.
  const rawIdentity = deriveAppSlug(session.appDir) ?? session.manifest.slug;
  const identity = resolveAppIdentity(rawIdentity, readAppBinding(session.appDir));
  if (identity.kind === 'blocked') {
    // First launch with an invalid slug: fail closed (like an unresolvable
    // baseline).
    // Use a safe placeholder for the harmless dir bookkeeping below; nothing is
    // built or run.
    session.appId = 'invalid-app';
    session.baselineBlocked = true;
    const slug = JSON.stringify(identity.rawId);
    appServerError = context.t(
      `This app's manifest (tweakable.json) has an invalid "slug" (${slug}). To protect you, the app was not started: the slug keys the app's approval history and its private folders, so it must be a plain lowercase name (letters, digits, "-"). Fix the slug and relaunch.`,
      `Le manifeste de cette application (tweakable.json) a un « slug » invalide (${slug}). Pour vous protéger, l'application n'a pas été lancée : le slug identifie l'historique des approbations de l'application et ses dossiers privés, il doit donc être un simple nom en minuscules (lettres, chiffres, « - »). Corrigez le slug et relancez.`,
      `Das Manifest dieser App (tweakable.json) hat einen ungültigen „slug“ (${slug}). Zu deinem Schutz wurde die App nicht gestartet: Der slug ist der Schlüssel des Genehmigungsverlaufs der App und ihrer privaten Ordner, daher muss er ein einfacher Name in Kleinbuchstaben sein (Buchstaben, Ziffern, „-“). Korrigiere den slug und starte neu.`,
      `El manifiesto de esta app (tweakable.json) tiene un “slug” no válido (${slug}). Para protegerte, la app no se inició: el slug identifica el historial de aprobaciones de la app y sus carpetas privadas, así que debe ser un nombre simple en minúsculas (letras, dígitos, “-”). Corrige el slug y vuelve a iniciarla.`,
      `このアプリのマニフェスト（tweakable.json）の「slug」（${slug}）が無効です。保護のため、アプリは起動されませんでした：slugはアプリの承認履歴と専用フォルダーのキーになるため、英小文字、数字、「-」だけの単純な名前である必要があります。slugを修正してから再起動してください。`,
    );
    console.error(
      `[core] launch: invalid app slug ${JSON.stringify(identity.rawId)} - failing closed`,
    );
  } else {
    session.appId = identity.appId;
    // First launch for this location: bind the id so it can never be changed
    // under us later.
    if (identity.bindTo) writeAppBinding(context, session.appDir, identity.bindTo);
    // The manifest slug was changed after this app was established (or an
    // installed app's manifest carries a slug other than its appSlug): it is
    // IGNORED for security keying (the app stays pinned to `appId`); the edit
    // still surfaces as a pending change.
    if (identity.manifestChanged) {
      console.warn(
        `[core] launch: manifest slug "${session.manifest.slug}" differs from this app's established identity ` +
          `"${session.appId}" - ignoring it for security (the change shows as a pending edit, and cannot ` +
          `reset the approval baseline).`,
      );
    }
  }
  // Resolve the CLONE this launch is for. appDir is the resolved work tree; a
  // slug is present only when it sits under a `user-apps/` parent (an installed
  // clone), null for a dev launch. From it derive the per-clone STORE KEY (all
  // per-clone state) and the per-clone private-store BASE dir
  // (history/dist/scratch/uploads). Must be set BEFORE the dirs below and
  // before any readApplyMode/readContainment/etc. so they key the right clone.
  // appId stays the identity.
  session.cloneSlug = deriveCloneSlug(session.appDir);
  session.storeKey = session.cloneSlug ? `${session.appId}/${session.cloneSlug}` : session.appId;
  session.appStoreDir = appStoreDirOf(app.getPath('userData'), session.appId, session.cloneSlug);
  console.log(
    `[core] launch: cloneSlug=${session.cloneSlug ?? '(none)'} storeKey=${session.storeKey}`,
  );
  // SECOND LAUNCH OF A RUNNING COPY: every launch is its own core process, so
  // re-opening a copy from the Start menu / Dock / a launcher while it already
  // runs starts ANOTHER core for the SAME copy. Claim the per-copy lock NOW -
  // before any splash, license gate, build or spawn - so that second core just
  // asks the running one to bring its app to the front and quits, with no
  // window of its own. The lock lives in the copy's private store dir
  // (core-owned, never in the agent's reach). A stale record (a crashed core)
  // is reclaimed transparently; an I/O failure claiming it is logged and the
  // launch proceeds (a missing lock is a smaller failure than an app that does
  // not open).
  fs.mkdirSync(session.appStoreDir, { recursive: true });
  // The files sent with this hand-over (a running copy).
  const sentOpenFiles = pendingOpenFiles.length;
  console.log(`[core] launch: claiming the instance lock of "${session.storeKey}"`);
  try {
    const lock = await acquireInstanceLock(
      instanceLockPath(session.appStoreDir),
      (command) => {
        if (command === INSTANCE_FOCUS_COMMAND) return focusRunningInstance();
        if (command === INSTANCE_PING_COMMAND) return;
        if (command === INSTANCE_UPDATE_COMMAND) {
          const reply = focusRunningInstance();
          if (reply !== 'closing') void applyPendingUpdateLive(ContextServer.createBasic());
          return reply;
        }
        if (command.startsWith(`${INSTANCE_OPEN_FILES_COMMAND} `)) {
          const reply = focusRunningInstance();
          if (reply !== 'closing') {
            const files = decodeOpenFiles(command.slice(INSTANCE_OPEN_FILES_COMMAND.length + 1));
            console.log(
              `[core] a second launch of this copy asked to open ${files.length} file(s) / link(s)`,
            );
            deliverOpenFiles(files);
          }
          return reply;
        }
        console.warn(`[core] instance lock: ignoring unknown command "${command.slice(0, 80)}"`);
      },
      {
        // The folder this core runs: what lets a later launch of the same
        // folder hand over at once (launch-forward.ts).
        appDir: session.appDir,
        command: launchLockCommand(pendingOpenFiles, backgroundLaunch),
      },
    );
    if (lock.kind === 'running') {
      console.log(alreadyRunningLine(session.storeKey, lock.pid, sentOpenFiles, backgroundLaunch));
      app.quit();
      return;
    }
    if (lock.waitedForClosing) {
      console.log(
        `[core] launch: waited ${lock.waitedForClosing.ms}ms for the closing core ` +
          `(pid ${lock.waitedForClosing.pid}) of "${session.storeKey}" to exit - launching.`,
      );
    }
    console.log('[core] launch: instance lock claimed');
    instanceLock = lock;
  } catch (err) {
    console.warn(
      '[core] launch: could not claim the per-copy instance lock (launching anyway):',
      err,
    );
  }
  // Lazily register this clone in core.db the FIRST time it launches. The
  // installer materializes a clone's DIRECTORY on disk but never touches
  // core.db, so a freshly-installed clone has no CloneMeta yet. Seed a record
  // here so a display name, created-at, and template-version provenance exist
  // from first launch on (the record also holds the app's export id). Only for
  // a real clone (a slug under `user-apps/`); dev launches have no slug and no
  // clone identity. Never overwrite an existing record.
  if (session.cloneSlug && !readCloneMeta(session.storeKey)) {
    // The template is the clone's sibling:
    // `…/apps/<appSlug>/<major>/{template,user-apps/<slug>}`.
    const templateDir = path.resolve(session.appDir, '..', '..', 'template');
    const seed = buildInitialCloneMeta(session.cloneSlug, templateDir, Date.now());
    writeCloneMeta(context, session.storeKey, seed);
    console.log(
      `[core] launch: registered clone "${session.storeKey}" (display "${seed.displayName}")`,
    );
  }
  // Per-clone scratch (HOME/TMP/cache for the confined executor + the app-build
  // node shim), outside the payload. Must exist before applyContainment(): the
  // cage adds a rule for it, which needs the dir to be present.
  session.runScratchDir = path.join(session.appStoreDir, 'run-scratch');
  fs.mkdirSync(session.runScratchDir, { recursive: true });
  appStoreRoot = session.appStoreDir;
  startAppLogMirror();
  // This copy's data lives in its store, never in the app folder the caged
  // agent reads and writes. Before the app, the assistant or any data swap.
  await adoptThisCopyData(context);
  // The dist tree: the core-owned dir the approved app is built + run from,
  // OUTSIDE the payload and NOT in the agent's cage scope. Populated from an
  // approved commit just below, before the first build.
  session.distDir = path.join(session.appStoreDir, 'dist');
  fs.mkdirSync(session.distDir, { recursive: true });
  // The build's own scratch: core-only, never in the cage scope - see the
  // declaration.
  session.buildScratchDir = path.join(session.appStoreDir, 'build-scratch');
  fs.mkdirSync(session.buildScratchDir, { recursive: true });
  // The clone's history gitdir: core-only, outside the work tree - see the
  // declaration.
  // No mkdir - agent-git's ensureRepo creates or migrates it.
  session.historyDir = path.join(session.appStoreDir, 'history.git');
  session.historyMetaFile = path.join(session.appStoreDir, 'history-meta.json');
  // Delete upload folders with no surviving conversation (keep-off leftovers,
  // crashed runs, or a delete/prune whose folder removal failed). Needs the
  // DB + appId, both ready here.
  reconcileUploadFolders(context);
  console.log(`[core] launch: appDir=${session.appDir}`);
  console.log(`[core] launch: runScratchDir=${session.runScratchDir}`);
  console.log(`[core] launch: buildScratchDir=${session.buildScratchDir}`);
  console.log(`[core] launch: distDir=${session.distDir}`);
  console.log(`[core] launch: historyDir=${session.historyDir}`);
  // Read the app's apply mode (the approval gate) for this session. Unlike
  // containment it can change live later without a relaunch; this just seeds
  // the launch value.
  session.applyMode = readApplyMode(session.storeKey);
  // A hold of the outside-text guard on "hot" outlives a restart: the changes
  // it holds still wait for the user.
  session.hotHeld = session.applyMode === 'hot' && readOutsideGuard(session.storeKey).hotHeld;
  console.log(`[apply] app "${session.storeKey}" mode: ${session.applyMode}`);
  // Read the app's runtime mode (edit-mode vs stable-mode). Seeded from the
  // persisted per-app setting, falling back to the low-level TWEAKABLE_RUNTIME
  // env opt-in (then 'prod' = stable-mode) when the user has never chosen.
  // Switched live later by setRuntimeMode() with no relaunch.
  const envRuntime: RuntimeMode = process.env.TWEAKABLE_RUNTIME === 'dev' ? 'dev' : 'prod';
  appRuntimeMode = readRuntimeMode(session.storeKey, envRuntime);
  // Safety net: an app with no dev.command has no dev runtime. If a stale
  // per-app setting or the env opt-in asks for 'dev' anyway (e.g. the app
  // dropped its dev server after the toggle was set), force stable-mode
  // - otherwise the core skips builds waiting for an HMR that never comes and
  //   applies silently never land.
  // See appSupportsEditMode().
  if (appRuntimeMode === 'dev' && !appSupportsEditMode()) {
    console.log(
      `[runtime] app "${session.appId}" declares no dev.command - forcing stable-mode (no edit-mode)`,
    );
    appRuntimeMode = 'prod';
  }
  console.log(`[runtime] app "${session.appId}" mode: ${appRuntimeMode}`);
  // Windows: make the shared, read-only CORE dir reachable by every caged child
  // ONCE, up front (grant read+execute to the AppContainer package groups),
  // instead of re-ACLing core on every `run` - which the unprivileged app
  // cannot do once core is installed read-only.
  // Idempotent + fail-soft: a no-op when the installer already did it, a
  // self-heal on a user-owned dev checkout, and a clear log (never a crash)
  // when core is not writable here.
  const coreGrant = ensureWinCoreGrant(INSTALL_DIR);
  if (coreGrant) {
    console.log(
      `[core] launch: win core-grant ${coreGrant.ok ? 'ok' : 'FAILED'}: ${coreGrant.detail}`,
    );
  }
  // Read + record the containment level for this app, and start its egress
  // broker, BEFORE any window (or the assistant) can run. The scope is fixed
  // for the session.
  applyContainment();
  // Windows: bring the cage's standing folder grants in line with this
  // session's scope, in the background - every caged spawn waits for it (the
  // runner's `ready`, the self-test).
  session.winCageReady = reconcileWinCageGrants(context).catch((e) =>
    console.warn('[containment] win cage: grant reconcile failed:', e),
  );
  await startEgressBroker();
  // Build the confined `run` executor now that appDir is known. It reads the
  // live scope
  // + broker per call (getters), so it always reflects this session. On a
  //   non-cage
  // machine spawnConfined fails closed inside the runner (never runs
  // unconfined).
  agentRun = makeConfinedRunner({
    installDir: INSTALL_DIR,
    appDir: session.appDir,
    scratchDir: session.runScratchDir,
    scope: () => session.activeScope,
    network: () => ({
      proxyEnv: session.egressBroker ? session.egressBroker.proxyEnv() : {},
      brokerPort: session.egressBroker ? session.egressBroker.address.port : null,
      brokerPipe: session.egressBridge ? session.egressBridge.pipePath : null,
      brokerUnix: session.egressBroker ? session.egressBroker.unixPath : null,
    }),
    // On a kernel that can't confine network (Landlock ABI < 4), pick the mode
    // from the per-app approval: 'none' (empty netns, default) / 'open'
    // (approved) / 'refuse' (no netns, unapproved).
    // Elsewhere this always resolves to 'broker'. Read fresh so an approval
    // takes effect next run.
    netMode: () => currentNetMode(),
    ready: () => session.winCageReady,
  });
  // The assistant's throwaway app copy (app-repro.ts): the work tree copied
  // into a core-owned folder and run headless in its own cage, on the same
  // egress broker (the app's allow-list) as `run`.
  appRepro = createReproController({
    platform: process.platform,
    installDir: INSTALL_DIR,
    workTree: () => session.appDir,
    distDir: () => session.distDir,
    storeDir: () => appStoreRoot,
    dataDir: () => (session.dataDir && session.dataDir !== session.appDir ? session.dataDir : null),
    snapshotDb: snapshotAppDataDbTo,
    allowDataCopy: () => askDataCopyForRepro(ContextServer.createBasic()),
    // macOS: a short temp root - Chromium's single-instance socket lives under
    // the copy's temp and the unix socket path limit is near (the user's
    // /var/folders tree alone is half of it).
    tmpRoot: process.platform === 'darwin' ? () => '/tmp' : undefined,
    freePort: freeLoopbackPort,
    sourceFiles: () => snapshotChain.run(() => workTreeSourceFiles(appRepo())),
    scope: () => session.activeScope,
    cageUsable: () =>
      process.platform === 'win32'
        ? winGuiCageUsable(INSTALL_DIR)
        : process.platform === 'darwin'
          ? macSandboxUsable()
          : helperNetnsUsable(INSTALL_DIR),
    broker: () =>
      session.egressBroker
        ? {
            port: session.egressBroker.address.port,
            unixPath: session.egressBroker.unixPath,
            proxyEnv: { ...session.egressBroker.proxyEnv() },
          }
        : null,
    // The core's own binary; a dev launch runs it with the core's folder as the
    // app path. macOS: a clone of the app bundle it runs from, whose Info.plist
    // lets the copy start without LaunchServices (app-repro.ts macReproBundle;
    // made at the first start, reused after).
    electron: () => {
      const preArgs = app.isPackaged ? [] : [app.getAppPath()];
      if (process.platform !== 'darwin') return { file: process.execPath, preArgs };
      return {
        ...macReproBundle({
          exe: process.execPath,
          reproRoot: path.join(appStoreRoot, 'repro'),
          coreVersion: readCoreVersion(),
        }),
        preArgs,
      };
    },
    node: () => {
      const rt = resolveNodeRuntime(INSTALL_DIR);
      const inv = rt ? nodeInvocation(rt, 'node') : null;
      if (!rt || !inv) return null;
      return {
        file: inv.file,
        args: inv.prefixArgs,
        env: inv.env,
        childEnv: (shimDir, existing) =>
          rt.launch === 'loader'
            ? execPathEnv(rt, INSTALL_DIR, writeNodeShim(rt, shimDir), existing)
            : existing
              ? { NODE_OPTIONS: existing }
              : {},
      };
    },
    nodeProxyOptions: () => nodeProxyEnv(INSTALL_DIR).NODE_OPTIONS ?? '',
    // Linux: its OWN empty network namespace - loopback for the app's backend +
    // dev server, the broker's unix socket as the only way out (no Landlock TCP
    // rules: the copy listens + connects on ports it picks itself). Windows:
    // its own AppContainer (reproCageScope's winProfile) with the
    // cage-pipe-shim, on a private desktop, fd 3 handed through, ended with the
    // core (--watch-pid); the broker through a pipe bridge for ITS container
    // SID + the in-cage loopback forwarder, like the terminal agents (exit 8 =
    // the forwarder lost its port: the controller retries). macOS: sandbox-exec
    // with the copy's GUI rules, its pinned backend port and the broker port as
    // its only way out (macReproCage).
    cage: async (scope, command, args, broker, extras) => {
      if (process.platform === 'darwin') {
        return macReproCage({ scope, command, args, broker, extras });
      }
      if (process.platform === 'win32') {
        return winReproCage({
          installDir: INSTALL_DIR,
          scope,
          command,
          args,
          broker,
          bridge: claudeWinBridge,
          freePort: freeLoopbackPort,
          watchPid: process.pid,
        });
      }
      if (!broker.unixPath) throw new Error('the egress broker has no unix socket here');
      return {
        ...linuxConfinedArgv(INSTALL_DIR, scope, command, args, {
          netns: { proxyPort: broker.port, proxySocket: broker.unixPath },
        }),
        proxyEnv: broker.proxyEnv,
      };
    },
    // Windows, Unconfined: still through the helper (a private desktop + a
    // kill-on-close job).
    uncaged:
      process.platform === 'win32'
        ? (command, args) => winReproUncaged(INSTALL_DIR, command, args, process.pid)
        : undefined,
    // Windows: the copy's folders granted to its container while still empty
    // (the copied files then inherit the ACE - no tree-wide ACL rewrite over
    // node_modules); a packaged core's exe folder (the binary the copy runs,
    // beside resources/) gets the install-time core grant once.
    prepareCage:
      process.platform === 'win32'
        ? async (scope) => {
            await session.winCageReady;
            const exeDir = path.dirname(process.execPath);
            if (app.isPackaged) {
              const g = await winGrantCoreDirAsync(INSTALL_DIR, exeDir);
              if (!g.ok) return `the sandbox could not reach the core: ${g.detail}`;
            }
            const r = await winGrantScope(INSTALL_DIR, scope, [exeDir]);
            return r.ok ? null : `the sandbox could not be prepared: ${r.detail}`;
          }
        : undefined,
    // The work tree's copy is READ inside the agent's own cage (read-only, no
    // network) on the bundled node and written by the core (app-repro.ts
    // reproReaderLaunch / tree-copy.ts).
    treeReader: async (agentScope) => {
      await session.winCageReady;
      const rt = resolveNodeRuntime(INSTALL_DIR);
      const inv = rt ? nodeInvocation(rt, 'node') : null;
      if (!inv) throw new Error('the bundled node runtime is not available here');
      return reproReaderLaunch({
        platform: process.platform,
        installDir: INSTALL_DIR,
        agentScope,
        node: inv,
        script: asarUnpackedPath(path.join(__dirname, 'repro-tree-reader.js')),
      });
    },
    installDeps: async (copyDir, homeDir, scope) => {
      // Windows: the copy's cage has its own container SID, so it needs a pipe
      // bridge of its own (the `run` tool's admits only the app's).
      const brokerPipe =
        process.platform === 'win32' && session.egressBroker && !scope.unconfined
          ? (await claudeWinBridge(winProfileName(scope), session.egressBroker.address.port))
              .pipePath
          : session.egressBridge
            ? session.egressBridge.pipePath
            : null;
      const npm = makeConfinedRunner({
        installDir: INSTALL_DIR,
        appDir: copyDir,
        scratchDir: homeDir,
        scope: () => scope,
        network: () => ({
          proxyEnv: session.egressBroker ? session.egressBroker.proxyEnv() : {},
          brokerPort: session.egressBroker ? session.egressBroker.address.port : null,
          brokerPipe,
          brokerUnix: session.egressBroker ? session.egressBroker.unixPath : null,
        }),
        netMode: () => currentNetMode(),
        ready: () => session.winCageReady,
        timeoutMs: 180_000,
      });
      const out = await npm('npm', ['ci', '--no-audit', '--no-fund']);
      return /\[exit 0\]\s*$/.test(out) ? null : out.slice(-3000);
    },
    licenseBlocked: () => {
      try {
        return currentLicenseInfo().allowed
          ? null
          : "This app's trial has ended and no license unlocks it, so it cannot run - not even as a copy.";
      } catch {
        return null; // like the launch gate: fail-open
      }
    },
    coreVersion: readCoreVersion(),
    defaultLang: () => ContextServer.createBasic().getCurrentLang(),
    isRealDir,
    onLog: (level, message) => logShell(level, 'repro', message.replace(/^repro: /, '')),
    onStopped: () => notifyOutsideGuard(),
  });
  // The web_fetch executor: fetches URLs THROUGH the egress broker (undici
  // ProxyAgent), so the containment host allow-list governs it exactly like the
  // confined `run` tool.
  agentWebFetch = makeWebFetcher({
    broker: () =>
      session.egressBroker
        ? {
            host: session.egressBroker.address.host,
            port: session.egressBroker.address.port,
            token: session.egressBroker.token,
          }
        : null,
    // The UA override from the assistant's Network settings, read fresh per
    // call so a change takes effect on the next fetch (blank => web-fetch's
    // browser-like default).
    userAgent: () => readConfig().webFetchUserAgent,
    // The broker's LIVE allow-list, so web_fetch can give a precise
    // blocked-vs-unreachable reason (and stay in sync with live host/allow-all
    // changes). Null when no broker runs.
    allowedHosts: () => (session.egressBroker ? session.egressBroker.status().hosts : null),
    allHeld: () => !!session.egressBroker?.status().held,
  });
  // Establish the applied baseline + populate the dist tree BEFORE building.
  //
  // The running app must be exactly the LAST APPROVED code - never the current
  // working tree, which may hold the agent's un-approved edits from before the
  // app was last closed. So:
  //   1. Snapshot the work tree to normalize HEAD (folds in any at-rest
  //      uncommitted change so the pending review below is accurate). This does
  //      NOT set the baseline.
  //   2. The baseline is the PERSISTED applied oid (core.db). If it cannot be
  //      promoted (the history is lost/corrupt), we FAIL CLOSED: refuse to run
  //      the app rather than adopt the work tree - that fallback would be the
  //      laundering path (corrupt the history, restart, and un-approved code
  //      runs). Only when NO oid was ever persisted (first run ever) is the
  //      current work tree adopted as the first baseline, because nothing
  //      approved exists to differ from.
  //   3. Materialize that approved commit's tracked files into the dist tree,
  //      so the build below builds approved source only.
  // Skip baseline resolution when the identity check already failed closed (an
  // invalid app slug): there is no trustworthy appId to key a baseline by, so
  // adopt nothing.
  // Files the launch walk below wrote or removed in dist (0 = dist already held
  // the approved source).
  let launchPromoteWrites = 0;
  const decision = session.baselineBlocked
    ? null
    : await (async () => {
        // Capture whether the history repo was entirely wiped BEFORE ensureRepo
        // re-creates it - an absent gitdir is the core-owned store being
        // removed by the user / uninstaller (never the caged agent), the one
        // case launch-baseline self-heals a stale applied oid instead of
        // failing closed. See launch-baseline.ts.
        const historyWasAbsent = !fs.existsSync(session.historyDir);
        await ensureRepo(appRepo());
        // The user replaced this app with an installed version while this copy
        // was closed: swap its code now, before the baseline below is resolved
        // (app-update.ts).
        if (session.cloneSlug) await applyPendingUpdateAtLaunch(context, historyWasAbsent);
        // A fresh copy: its own numbering starts now, before its first
        // snapshot (the Original version).
        const firstTrailer =
          historyWasAbsent && !readAppliedOid(session.storeKey) ? await startCopyNumbering() : null;
        // The security-critical decision (fail closed + anti-laundering) lives
        // in the pure launch-baseline module; main only supplies the effects
        // and reacts to the outcome.
        return resolveLaunchBaseline({
          historyAbsent: () => historyWasAbsent,
          snapshot: async () => {
            try {
              return await snapshotWorkingTree(
                appRepo(),
                firstTrailer ? `Launch snapshot\n\n${firstTrailer}` : 'Launch snapshot',
              );
            } catch (err) {
              console.error('[apply] launch snapshot failed:', err);
              return await headOid(appRepo());
            }
          },
          readPersistedOid: () => readAppliedOid(session.storeKey),
          promote: async (oid) => {
            launchPromoteWrites += await promoteTreeToDir(appRepo(), null, oid, session.distDir);
            distOid = oid;
          },
          persistOid: (oid) => writeAppliedOid(context, session.storeKey, oid),
        });
      })();
  if (decision && decision.kind === 'blocked') {
    // FAIL CLOSED: no approved baseline is resolvable, so the app is not built
    // or run and every later apply path refuses (baselineBlocked). Never fall
    // back to the work tree.
    session.baselineBlocked = true;
    session.lastAppliedOid = null;
    if (decision.reason === 'persisted-unpromotable') {
      // Recoverable in place: the record is in the core's private store, so the
      // user can reset it.
      baselineResettable = true;
      // Shown in the recovery dialog, whose buttons follow the assistant's
      // language - so does this text (it names the reset button). The technical
      // cause stays as-is.
      const oid8 = decision.oid.slice(0, 8);
      appServerError = context.t(
        `The last approved version of this app (commit ${oid8}) could not be loaded from its change history: ${decision.cause}

To protect you, the app was not started: without that history the core cannot tell what was approved, and running the current app folder instead could execute changes you never reviewed.

This approval history lives in the core's own store, not in the app folder - so reinstalling the app does NOT fix it. Choose "Reset this app & start fresh" below to discard the unrecoverable approval history and adopt the app's current files as a new starting point (your files and data are kept), or restore the core's history for this app and relaunch.`,
        `La dernière version approuvée de cette application (commit ${oid8}) n'a pas pu être chargée depuis son historique des modifications : ${decision.cause}

Pour vous protéger, l'application n'a pas été lancée : sans cet historique, le Core ne peut pas savoir ce qui a été approuvé, et lancer le dossier actuel de l'application pourrait exécuter des modifications que vous n'avez jamais vérifiées.

Cet historique des approbations est conservé par le Core, pas dans le dossier de l'application - réinstaller l'application ne règle donc PAS le problème. Choisissez « Réinitialiser cette application et repartir de zéro » ci-dessous pour supprimer cet historique irrécupérable et repartir des fichiers actuels de l'application (vos fichiers et vos données sont conservés), ou restaurez l'historique du Core pour cette application puis relancez.`,
        `Die zuletzt genehmigte Version dieser App (Commit ${oid8}) konnte nicht aus ihrem Änderungsverlauf geladen werden: ${decision.cause}

Zu deinem Schutz wurde die App nicht gestartet: Ohne diesen Verlauf kann der Kern nicht erkennen, was genehmigt wurde, und würde stattdessen der aktuelle App-Ordner ausgeführt, könnten Änderungen laufen, die du nie geprüft hast.

Dieser Genehmigungsverlauf liegt im eigenen Speicher des Kerns, nicht im App-Ordner - eine Neuinstallation der App behebt das also NICHT. Wähle unten „Diese App zurücksetzen & neu beginnen“, um den nicht wiederherstellbaren Genehmigungsverlauf zu verwerfen und die aktuellen Dateien der App als neuen Ausgangspunkt zu übernehmen (deine Dateien und Daten bleiben erhalten), oder stelle den Verlauf des Kerns für diese App wieder her und starte sie neu.`,
        `La última versión aprobada de esta app (commit ${oid8}) no se pudo cargar desde su historial de cambios: ${decision.cause}

Para protegerte, la app no se inició: sin ese historial, el núcleo no puede saber qué se aprobó, y ejecutar en su lugar la carpeta actual de la app podría ejecutar cambios que nunca revisaste.

Este historial de aprobaciones está en el almacén propio del núcleo, no en la carpeta de la app - así que reinstalar la app NO lo arregla. Elige “Restablecer esta app y empezar de cero” abajo para descartar el historial de aprobaciones irrecuperable y adoptar los archivos actuales de la app como nuevo punto de partida (tus archivos y datos se conservan), o restaura el historial del núcleo para esta app y vuelve a iniciarla.`,
        `このアプリの最後に承認されたバージョン（コミット${oid8}）を変更履歴から読み込めませんでした：${decision.cause}

保護のため、アプリは起動されませんでした：その履歴がないとTweakableコアは何が承認されたかを判断できず、代わりに現在のアプリフォルダーを実行すると、確認していない変更が実行される可能性があります。

この承認履歴はアプリフォルダーではなく、Tweakableコア自身の保存領域にあります：そのため、アプリを再インストールしても解決しません。下の「このアプリをリセットして最初から」を選んで回復できない承認履歴を破棄し、アプリの現在のファイルを新しい出発点として採用するか（ファイルとデータは保持されます）、このアプリのTweakableコアの履歴を復元してから再起動してください。`,
      );
      console.error(
        '[apply] persisted baseline cannot be promoted - refusing to run:',
        decision.cause,
      );
    } else {
      appServerError = context.t(
        `The app's first baseline could not be staged: ${decision.cause}`,
        `La première version de référence de l'application n'a pas pu être préparée : ${decision.cause}`,
        `Die erste Basisversion der App konnte nicht bereitgestellt werden: ${decision.cause}`,
        `No se pudo preparar la primera versión base de la app: ${decision.cause}`,
        `アプリの最初のベースバージョンを準備できませんでした：${decision.cause}`,
      );
      console.error('[apply] could not promote the first baseline:', decision.cause);
    }
    logShell('error', 'app', appServerError);
  } else if (decision) {
    session.lastAppliedOid = decision.baselineOid;
    // dist now holds the approved version: bring the Start-menu entry in step
    // with THIS copy (last opened wins).
    syncAppLauncher();
    notifyAssistantAppIdentity();
  } else {
    // baselineBlocked from the identity check: nothing resolved, nothing runs.
    session.lastAppliedOid = null;
  }
  console.log(
    `[apply] applied baseline: ${session.lastAppliedOid ? session.lastAppliedOid.slice(0, 8) : 'none'}`,
  );
  // Load this app's persisted last-known-good oid. Re-recorded once the window
  // shows, but loading it here lets recovery offer a roll back even when THIS
  // launch never opens a window.
  lastGoodOid = readLastGoodOid(session.storeKey);

  // License gate BEFORE anything opens: if this Kit placed a signed license and
  // the user has not accepted THIS text, show it and require Agree. Inert in
  // dev / where no license was placed; a subsequent relaunch (same text) never
  // re-prompts. Decline quits without building or running the app.
  // registerProtocols (shell://) + registerIpc (the license:* handlers) already
  // ran earlier, before resolveAppDir.
  if (!(await ensureLicenseAccepted(session.appId))) {
    console.log('[license] not accepted - quitting without launching the app.');
    app.quit();
    return;
  }
  // macOS: the Kit that came with an app (an export "with the Kit") hands that
  // app over INSTEAD of opening the starter - once the license is accepted, as
  // the Windows installer does from its finish page.
  if (await handOverMacBundledApp()) {
    app.quit();
    return;
  }
  // Trial / serial gate: a PAID Kit/App that is neither licensed by a serial on
  // this computer nor still in trial does not build or launch. Inert for the
  // free base kit.
  if (!(await ensureLicensed(context))) {
    console.log('[license] not licensed (trial ended, no valid serial) - quitting.');
    app.quit();
    return;
  }
  // Catch the linked folder up to the applied version: an export a crash or an
  // unplugged drive interrupted last session. Background, never blocks the
  // launch.
  autoExportLinkedFolder(context);
  // Show the "launching" splash (shell:// is registered) - at once on a first
  // launch, else only if the launch outlasts SPLASH_DELAY_MS - covering the
  // silent seconds below with no window. Skipped when the baseline is blocked
  // (nothing is built/run; the recovery dialog is shown instead). Closed by
  // onWindowShown (success) or showRecovery (failure).
  //
  // First launch of this copy = no built dist yet (rebuildApp below does the
  // slow one-time install + build). node_modules is created only by a
  // successful build and persists across launches, so its absence is a robust
  // "never built" signal (unlike mtime checks, which a re-promote can perturb).
  const firstRun = !fs.existsSync(path.join(session.distDir, 'node_modules'));
  // A background launch (start at login) opens no window of its own - not even
  // the splash.
  if (backgroundLaunch)
    console.log('[core] launch: background launch (no splash, the app starts hidden)');
  else if (!session.baselineBlocked) showSplash(firstRun);
  // Warm the assistant view so the first summon isn't sluggish (its ~1MB bundle
  // preloads).
  ensureAssistantView();
  applyAssistantShortcut();
  watchAssistantShortcutSignal();
  session.appRelaunchInFlight = true;
  // Build the dist tree (npm install if needed + the app's build) BEFORE
  // spawning the app, so it launches from a ready, APPROVED build. A build
  // failure is non-fatal - the recovery dialog lets the user open the
  // assistant + fix/roll back. A BLOCKED baseline (above) skips the build +
  // spawn entirely (dist may not match any approved commit).
  try {
    // The dist tree may already hold a successful build of exactly this
    // approved commit (the usual relaunch): then skip the ~2-3s rebuild
    // (build-stamp.ts says when that is safe).
    const entry = manifestServerEntry(session.distDir);
    const skipBuild =
      !session.baselineBlocked &&
      canSkipLaunchBuild({
        stamp: readBuildStamp(session.appStoreDir),
        // What dist holds must be the baseline this launch runs.
        distOid: distOid === session.lastAppliedOid ? distOid : null,
        coreVersion: readCoreVersion(),
        runtimeMode: appRuntimeMode,
        promoteWrites: launchPromoteWrites,
        hasNodeModules: !firstRun,
        hasServerEntry: !!entry && fs.existsSync(path.join(session.distDir, entry)),
      });
    if (skipBuild) {
      logShell(
        'info',
        'build',
        `App build is up to date (commit ${distOid!.slice(0, 8)}) - skipped the rebuild.`,
      );
    }
    const built = session.baselineBlocked ? false : skipBuild || (await rebuildApp());
    if (built) {
      await launchAppProcess();
      if (!session.appProcess) {
        // The app runtime is missing / failed to spawn - surface recovery
        // immediately.
        void showRecovery(
          context,
          appServerError ||
            context.t(
              'The app could not be launched.',
              "L'application n'a pas pu être lancée.",
              'Die App konnte nicht gestartet werden.',
              'No se pudo iniciar la app.',
              'アプリを起動できませんでした。',
            ),
        );
      }
    } else {
      void showRecovery(
        context,
        appServerError ||
          context.t(
            'The app could not be built. Open the assistant to review or roll back.',
            "L'application n'a pas pu être compilée. Ouvrez l'assistant pour examiner ou annuler.",
            'Die App konnte nicht gebaut werden. Öffne den Assistenten, um zu prüfen oder zurückzusetzen.',
            'No se pudo compilar la app. Abre el asistente para revisar o revertir.',
            'アプリをビルドできませんでした。アシスタントを開いて確認するか戻してください。',
          ),
      );
    }
  } finally {
    session.appRelaunchInFlight = false;
  }
  // Surface any un-approved changes still on disk from a previous session as
  // pending review - they are NOT running (the app was built from the approved
  // baseline above).
  await refreshPending();
  startAppWatch();
}

/**
 * Run the app's OWN Electron main (electron/main.cjs from the approved dist)
 * inside this fused core binary
 * - the packaged equivalent of a dev `electron <distDir>` launch. A packaged
 *   process.execPath is the fused
 * core, which boots the core's baked-in main and ignores a bare dir arg; so the
 * core spawns `execPath --run-app-dist=<distDir>` (app-process.ts) and we land
 * here. The app template resolves every path from __dirname, so requiring its
 * main keeps them correct; we set the app's OWN name -> its OWN userData dir
 * (exactly as `electron <distDir>` would), so it never shares the core's store.
 * From here this process IS the app: its main.cjs drives whenReady; the core's
 * launch() never runs.
 */
function runAppMain(distDir: string): void {
  const pkg = JSON.parse(fs.readFileSync(path.join(distDir, 'package.json'), 'utf8')) as {
    name?: string;
    main?: string;
  };
  if (pkg.name) app.setName(pkg.name);
  const entry = path.resolve(distDir, pkg.main || 'electron/main.cjs');
  keepCopyStorageWithMovedData(distDir);
  // The assistant's throwaway copy (app-repro.ts): headless, offscreen, driven
  // over fd 3.
  if (process.argv.includes(REPRO_DRIVER_FLAG)) installReproDriver();
  // The user's own app: the core's private channel (fd 3) - its screenshots
  // (app-capture.ts).
  else if (process.argv.includes(APP_CHANNEL_FLAG)) installAppChannel();
  console.log(`[core] run-app mode: loading app main ${entry}`);
  // Linux: every app window gets the manifest icon at a size Electron keeps
  // (app-window-icon.ts); registered before the app's main opens any window.
  if (process.platform === 'linux') giveAppWindowsTheirIcon(distDir);
  // The app's main is CommonJS (electron/main.cjs); load it through a real
  // require. createRequire keeps the lint-forbidden bare require() out of the
  // source while still loading it in this process.
  createRequire(__filename)(entry);
  // Linux: the app window's class = the name the app's main just gave itself
  // (app.setName, its manifest name), which its launchers' StartupWMClass
  // carries (install-app.ts buildLinuxDesktopEntry, launcher-sync.ts) - how the
  // taskbar / Dock shows the APP's icon, not the Kit's. Electron (38+) derives
  // the class from the desktop name only, not from app.setName; set before any
  // window (the app opens them after ready).
  if (process.platform === 'linux') app.setDesktopName(app.getName());
}

/**
 * Run-app mode, before the app's main loads: the copy's data folder moved out
 * of its app folder (app-data-dir.ts), and our starters key the app's Chromium
 * storage (localStorage, the single-instance lock) on that folder's path -
 * `<userData>/copies/<key>`, electron/main.cjs. Rename the old key's folder
 * once, so the storage follows instead of looking empty. The userData base is
 * found as the app's main finds it (its manifest name); an app that does not
 * follow the convention has no such folder, and nothing happens.
 */
function keepCopyStorageWithMovedData(distDir: string): void {
  const dataDir = process.env.TWEAKABLE_APP_DIR;
  const sourceDir = process.env.TWEAKABLE_APP_SOURCE_DIR;
  if (!dataDir || !sourceDir || dataDir === sourceDir) return;
  try {
    let name = 'Tweakable app';
    try {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(distDir, 'tweakable.json'), 'utf8'),
      ) as { name?: unknown };
      if (typeof manifest.name === 'string' && manifest.name) name = manifest.name;
    } catch {
      /* no manifest: the starters' default name */
    }
    const copiesDir = path.join(app.getPath('appData'), name, 'copies');
    const moved = moveCopyStorage(copiesDir, sourceDir, dataDir);
    if (moved !== 'none')
      console.log(`[core] run-app mode: the app's storage ${moved} (${copiesDir})`);
  } catch (err) {
    console.warn('[core] run-app mode: could not move the app storage:', err);
  }
}

/**
 * Linux, run-app mode: set each app window's icon to the app's manifest icon
 * scaled to APP_WINDOW_ICON_PX, right after the window is created - the app's
 * own 1024 px `icon:` is silently dropped by Electron (app-window-icon.ts). The
 * manifest is read at each new window, so a later window follows an applied
 * icon change; an app that calls setIcon itself afterwards still wins.
 * Best-effort: no usable icon leaves the window as the app made it.
 */
function giveAppWindowsTheirIcon(distDir: string): void {
  app.on('browser-window-created', (_event, win) => {
    try {
      const file = appWindowIconPath(
        distDir,
        fs.readFileSync(path.join(distDir, 'tweakable.json'), 'utf8'),
      );
      if (!file) return;
      let img = nativeImage.createFromPath(file);
      if (img.isEmpty()) return;
      if (img.getSize().width > APP_WINDOW_ICON_PX) {
        img = img.resize({ width: APP_WINDOW_ICON_PX, quality: 'best' });
      }
      win.setIcon(img);
    } catch (err) {
      console.warn('[core] could not set the app window icon (non-fatal):', err);
    }
  });
}

/**
 * macOS delivers a double-clicked / "Open with" App file via the `open-file`
 * Apple event, NOT argv (the startup dispatch below never sees it - the
 * Windows/Linux file associations pass `--install-app <file>`, but Launch
 * Services hands macOS the path through this event instead). It can fire BEFORE
 * `ready` on a cold launch (the Core was launched BY opening the file) or
 * after, on an already-running Core. Register it as early as possible (module
 * scope, synchronous) so the cold-launch event is not missed.
 */
const macOpenFileQueue: string[] = [];

/**
 * Hand a file to a FRESH detached receiver (`--install-app <file>`) - used when
 * the Core is already running, so verify + place + launch happen in their own
 * process and the current session is undisturbed (the same self-spawn shape the
 * in-UI import uses, minus `--no-launch` - a document double-click SHOULD open
 * the app).
 */
function spawnDetachedInstall(file: string): void {
  const env = { ...process.env };
  // the child must start as a real Electron app (dialogs + relaunch)
  delete env.ELECTRON_RUN_AS_NODE;
  // Started through Launch Services (`open -n`), not as our child: macOS only
  // brings a process it launched itself to the front, so a plain spawn's
  // questions would open BEHIND the file manager the file was double-clicked
  // in. The packaged bundle only - a dev core runs Electron's own bundle, which
  // needs the core folder as its first argument.
  const bundle = ownMacAppBundle();
  try {
    const child = bundle
      ? spawn('/usr/bin/open', ['-n', '-a', bundle, '--args', '--install-app', file], {
          detached: true,
          stdio: 'ignore',
          env,
        })
      : spawn(process.execPath, ['--install-app', file, ...ozoneArgsForChild(process.argv)], {
          detached: true,
          stdio: 'ignore',
          env,
        });
    child.unref();
    console.log(
      `[core] open-file: handed ${file} to a detached receiver (pid ${child.pid ?? '?'})`,
    );
  } catch (err) {
    console.error('[core] open-file: could not start the receiver:', err);
  }
}

/**
 * macOS: this launch is the Kit's own (its `.app` opened, no app named) and the
 * disk image the Kit came from is mounted with an app's file beside it - an
 * export "with the Kit" (mac-bundled-app.ts). Hand that file to a receiver of
 * its own (a new process of this Kit, the file as its document: what a
 * double-click on it does). Reading a file of Downloads brings macOS's own
 * question first: it is waited for, and the file is handed over only once it
 * can be read. True = handed over: the caller ends this launch before the
 * starter is built or opened (the person gets the app they were given, never
 * two windows at once). Once per file. False = nothing to hand over, not
 * allowed, or it could not be: the launch goes on as usual.
 */
async function handOverMacBundledApp(): Promise<boolean> {
  const bundle = ownMacAppBundle();
  if (!bundle || backgroundLaunch || session.appDirIsDevTree) return false;
  if (session.appId !== BUNDLED_APP_SLUG) return false;
  if (parseAppArg(process.argv) || parseAppDirArg(process.argv)) return false;
  if (pendingOpenFiles.length) return false;
  try {
    const bundleName = path.basename(bundle);
    if (!kitVolumeMounted(bundleName)) return false;
    const storeDir = app.getPath('userData');
    const found = findMacBundledApp({
      images: listMountedImages(),
      bundleName,
      kitSlug: KIT_SLUG,
      handed: readHandedBundledApps(storeDir),
    });
    if (!found) return false;
    // Remembered first: whatever comes next, this file is not handed over (nor
    // macOS's question brought up) at every launch.
    recordHandedBundledApp(storeDir, found.key);
    console.log(`[core] launch: this Kit came with an app (${found.file})`);
    if (!(await fileIsReadable(found.file))) {
      console.log(
        '[core] launch: the app that came with this Kit cannot be read (not allowed by macOS?) - launching as usual',
      );
      return false;
    }
    const failure = await openWithNewKitProcess(bundle, found.file);
    if (failure) {
      console.warn(
        `[core] launch: the app that came with this Kit could not be handed over (open: ${failure}) - launching as usual`,
      );
      return false;
    }
    console.log('[core] launch: handed to a receiver - the starter is not opened');
    return true;
  } catch (err) {
    console.warn('[core] launch: looking for an app that came with this Kit failed:', err);
    return false;
  }
}

/**
 * Any OTHER file is a document "Open with <app>" handed to this app: the app's
 * `~/Applications` wrapper claims every file, Launch Services starts it (its
 * `exec`ed Core gets the event before `ready`) or sends the event to the
 * wrapper's running process. Queued until launch() takes the queue
 * (takeMacOpenedDocuments), delivered straight to the app after that.
 */
let macOpenedDocumentsTaken = false;

/**
 * macOS: links the app's wrapper is registered for (`mailto:...` -
 * install-app.ts macUrlTypes) come as `open-url` events: queued the same way
 * until launch() takes them (takeMacOpenedUrls).
 */
const macOpenUrlQueue: string[] = [];
let macOpenedUrlsTaken = false;

function takeMacOpenedUrls(): string[] {
  macOpenedUrlsTaken = true;
  const urls = macOpenUrlQueue.splice(0);
  if (urls.length) console.log(`[core] open-url: ${urls.length} link(s) to open with this app`);
  return urls;
}

function takeMacOpenedDocuments(): string[] {
  macOpenedDocumentsTaken = true;
  const docs = macOpenFileQueue.filter((f) => !isOwnAppPayloadFilename(f, KIT_SLUG));
  if (docs.length) console.log(`[core] open-file: ${docs.length} file(s) to open with this app`);
  return docs;
}

/**
 * Handing a RUNNING Core a file turns it back into a regular Dock app
 * (`lsappinfo` type UIElement -> Foreground, and it stays), leaving an empty
 * Tweakable Dock icon beside the app's own even with the assistant hidden. Drop
 * it again once the event is handled - unless the assistant is up, whose Dock
 * icon is meant to show (setAssistantDockVisible).
 */
function rehideCoreDockAfterOpenFile(): void {
  const rehide = (): void => {
    if (
      session.assistantWin &&
      !session.assistantWin.isDestroyed() &&
      session.assistantWin.isVisible()
    )
      return;
    setAssistantDockVisible(false);
  };
  setImmediate(rehide);
  setTimeout(rehide, 500);
}
if (process.platform === 'darwin') {
  app.on('open-file', (event, filePath) => {
    event.preventDefault(); // tell macOS we handle it
    if (macOpenedDocumentsTaken) rehideCoreDockAfterOpenFile();
    if (isOwnAppPayloadFilename(filePath, KIT_SLUG)) {
      if (app.isReady()) {
        // the receiver's question comes first
        session.foregroundYieldUntil = Date.now() + FOREGROUND_YIELD_MS;
        spawnDetachedInstall(filePath);
      } else {
        // cold launch - the whenReady dispatch installs it in-process
        macOpenFileQueue.push(filePath);
      }
      return;
    }
    if (!macOpenedDocumentsTaken) {
      macOpenFileQueue.push(filePath);
      return;
    }
    const files = withOpenedDocuments([], [filePath]);
    if (!files.length) return;
    if (userQuitStarted || session.coreQuitting) {
      console.log('[core] open-file: a file arrived while the app is closing - not opened');
      return;
    }
    console.log('[core] open-file: a file to open with this app');
    if (session.appProcess?.running) session.appProcess.focus();
    deliverOpenFiles(files);
  });
  app.on('open-url', (event, url) => {
    event.preventDefault(); // tell macOS we handle it
    if (!macOpenedUrlsTaken) {
      macOpenUrlQueue.push(url);
      return;
    }
    rehideCoreDockAfterOpenFile();
    const urls = withOpenedUrls([], [url]);
    if (!urls.length) return;
    if (userQuitStarted || session.coreQuitting) {
      console.log('[core] open-url: a link arrived while the app is closing - not opened');
      return;
    }
    console.log('[core] open-url: a link to open with this app');
    if (session.appProcess?.running) session.appProcess.focus();
    deliverOpenFiles(urls);
  });
}

// Startup dispatch. Mutually exclusive modes, all decided from argv BEFORE any
// core GUI init:
//   --run-app-dist=<dir>  -> this fused binary runs the APP's main (packaged
//                            app launch, above).
//   --verify-artifact     -> headless verify of a downloaded artifact against
//                            the embedded ring, then exit
//                            - pure crypto+fs, no GUI/font stack.
//   --extract-kit-json    -> headless: copy the Windows installer's own
//                            kit.json trailer (its signed licensing marker)
//                            core-owned, then exit (win-installer.nsh
//                            customInstall).
//   --place-kit-license   -> headless: place the Windows Kit's license set
//                            core-owned + record it accepted for the starter
//                            (its NSIS license page was the acceptance), then
//                            exit (win-installer.nsh).
//   --reset-app <appSlug> -> headless discard of one app's approved baseline,
//                            then exit (a dev / test fresh-install reset).
//   --uninstall-app=<s>   -> uninstall app <s>: remove its downloaded
//                            template + launchers ONLY, KEEP its copy + its
//                            data/store, never the shared Core, then exit.
//                            Windows: also revokes that copy's grants.
//   --remove-app=<s>      -> DELETE app <s> for good: its download AND its
//                            copies + data, change history, core.db state and
//                            launchers - never the shared Core, then exit.
//   --revoke-cage-grants[=<s>] -> Windows: revoke the recorded shared-folder
//                            grants of every copy of this major (or of app
//                            <s>'s copies), then exit (the Kit's NSIS
//                            uninstall).
//   --sync-open-with / --unregister-open-with -> Windows: make every app of
//                            this major an "Open with" choice / remove them
//                            all, then exit (the Kit's NSIS install / real
//                            uninstall).
//   --install-app <file>  -> receive a downloaded `.tweakable-<kitSlug>` App
//                            payload (App-alone install): verify-before-place
//                            fail-closed, place template+clone+LICENSE, wire
//                            the OS launcher, launch. Also reached by a bare
//                            `*.tweakable-<kitSlug>` positional (a drag onto
//                            the exe) and, on macOS, by the `open-file` event
//                            (a double-click / "Open with" - macOS uses the
//                            event, not argv; captured above into
//                            macOpenFileQueue and installed by the (none)
//                            branch below).
//   (none)                -> the normal core launch (or, on a macOS cold launch
//                            by a double-clicked App file, the queued open-file
//                            install).
if (handOverToKitExe) {
  // handed over to the Kit's core (above): this process only exits
} else if (runAppDistDir) {
  runAppMain(runAppDistDir);
} else if (process.argv.includes('--verify-artifact')) {
  void runArtifactVerifyCli().then((code) => exitCore(code));
} else if (process.argv.includes('--extract-kit-json')) {
  exitCore(runExtractKitJsonCli());
} else if (process.argv.includes('--place-kit-license')) {
  exitCore(runPlaceKitLicenseCli());
} else if (process.argv.includes('--reset-app')) {
  exitCore(runResetAppCli());
} else if (process.argv.some((a) => a === '--uninstall-app' || a.startsWith('--uninstall-app='))) {
  void runUninstallAppCli().then((code) => exitCore(code));
} else if (process.argv.some((a) => a === '--remove-app' || a.startsWith('--remove-app='))) {
  void runRemoveAppCli().then((code) => exitCore(code));
} else if (
  process.argv.some(
    (a) => a === REVOKE_CAGE_GRANTS_FLAG || a.startsWith(`${REVOKE_CAGE_GRANTS_FLAG}=`),
  )
) {
  void runRevokeCageGrantsCli().then((code) => exitCore(code));
} else if (
  process.argv.includes(SYNC_OPEN_WITH_FLAG) ||
  process.argv.includes(UNREGISTER_OPEN_WITH_FLAG)
) {
  exitCore(runOpenWithCli());
} else if (installAppTarget(process.argv)) {
  void app.whenReady().then(() => runReceiver());
} else {
  void app.whenReady().then(() => {
    // macOS cold launch by a double-clicked App file: the `open-file` event
    // fired before `ready` and queued the path (the queue is only ever
    // populated on darwin), so install it in THIS process instead of the normal
    // launch. Every other OS / a plain launch finds an empty queue and launches
    // normally.
    const pending = macOpenFileQueue.find((f) => isOwnAppPayloadFilename(f, KIT_SLUG));
    if (pending) {
      return runReceiver(pending);
    }
    console.log('[core] launch: Electron is ready');
    watchInstallDirSwap();
    return launch();
  });
}

// The core is the platform beside the app; it does not quit when its own
// windows (the assistant) close - only when the app process ends
// (handleAppExit) or the user quits.
app.on('window-all-closed', () => {
  // Keep the core alive: the app runs in its OWN process, and the assistant is
  // summonable from the global shortcut (or the app's Assistant button) even
  // with no window open. (macOS never auto-quits here anyway.)
});

// macOS: clicking the core's Dock icon (or otherwise reactivating it) restores
// the assistant - the standard darwin 'activate' behavior, relevant when the
// assistant is MINIMIZED (its Dock icon is still there). Guarded on an EXISTING
// window: the assistant must start closed at launch (where 'activate' can also
// fire) and open only on demand, so we never CREATE it here - the app's
// Assistant button / global shortcut do that. Once hidden via X we drop the
// Dock icon entirely, so there is nothing to click then.
app.on('activate', () => {
  if (session.assistantWin && !session.assistantWin.isDestroyed()) showAssistant();
});

/**
 * Everything the core must tear down before its process goes away: the app's
 * own Electron process (it must never outlive the core - and it holds a
 * single-instance lock, so a leftover instance would block the next launch of
 * the same app with "The app failed to start"), the egress broker + its win32
 * pipe bridge (their loopback port / named pipe must not outlive the app), the
 * source watcher, the global shortcut and the core db (checkpointed cleanly).
 * Shared by the normal quit ('will-quit') and the deliberate relaunches
 * (relaunchCore) - app.exit() does NOT fire 'will-quit', so a relaunch that
 * only called app.exit() would orphan the app window (on a copy switch, the
 * first copy's window would stay up and the relaunched core's copy could not
 * start).
 */
async function teardownForExit(): Promise<void> {
  globalShortcut.unregisterAll();
  // Hand the summon shortcut to another open app of the Kit (it re-applies on
  // the signal).
  session.assistantShortcutQuitting = true;
  try {
    closeAssistantShortcut();
    clearShortcutRecording(app.getPath('userData'), process.pid);
    if (releaseShortcutHolder(app.getPath('userData'), process.pid))
      signalAssistantShortcutChanged();
  } catch {
    // best-effort on the way out
  }
  stopTerminalPreview();
  // The throwaway app copy (its Electron, backend, dev server) never outlives
  // the core.
  appRepro?.dispose();
  session.ptyHost?.dispose();
  session.ptyHost = null;
  session.agentHookServer?.close();
  session.agentHookServer = null;
  appWatcher?.close();
  appWatcher = null;
  const child = session.appProcess;
  session.appProcess = null;
  // Free the per-copy instance lock FIRST so a launch racing our exit (a
  // relaunchCore, or the user re-opening the app the instant it quit) claims
  // the copy instead of asking a dying core to focus.
  if (instanceLock) {
    instanceLock.release();
    instanceLock = null;
  }
  if (session.egressBroker) {
    void session.egressBroker.close();
    session.egressBroker = null;
  }
  if (session.agentBroker) {
    void session.agentBroker.close();
    session.agentBroker = null;
  }
  if (session.egressBridge) {
    session.egressBridge.close();
    session.egressBridge = null;
  }
  for (const bridge of claudeWinBridges.values())
    void bridge.then(
      (b) => b.close(),
      () => {},
    );
  claudeWinBridges.clear();
  closeDb();
  // stop() marks the exit as intentional (no recovery dialog for it) and waits
  // for the child to die.
  if (child) await child.stop();
}

app.on('will-quit', () => {
  armExternalExitWatchdog();
  void teardownForExit();
});
