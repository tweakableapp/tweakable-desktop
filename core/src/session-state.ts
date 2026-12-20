// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// session-state.ts - the core's live state that main.ts and the modules split
// out of it share. ONE object, so every module reads and writes the same live
// value (an imported `let` is a read-only binding).
//==============================================================================

import type { BrowserWindow, WebContentsView } from 'electron';
import type { RepoRef } from './agent-git';
import type { HookServer } from './agent-hooks';
import type { TurnTracker } from './agent-turn';
import type { AppProcess } from './app-process';
import type { ApplyMode } from './apply-mode';
import type { ChatRunHandle } from './assistant';
import { claudeEgressHosts } from './claude-code';
import type { ContainmentScope } from './containment';
import type { EgressBroker } from './egress-broker';
import type { MacAppBundle } from './mac-app-bundle';
import type { Manifest } from './manifest';
import type { HostedSession, PtyHostClient } from './pty-host-client';
import type { PipeBridge } from './sandbox';

export interface SessionState {
  /**
   * macOS: the app bundle the app's process starts from (mac-app-bundle.ts),
   * inside this app's `~/Applications` wrapper, named after the RUNNING copy
   * (dist): its `shortName` (the menu bar), else its `name`. Null (start on the
   * core's own binary) for a dev launch, no wrapper, or any failure.
   */
  macAppBundle: MacAppBundle | null;
  /**
   * The assistant renderer lives in ONE WebContentsView, held by its own
   * floating window (assistantWin) - the core's only ordinary window. The view
   * is just shown/hidden, so the live conversation persists across both.
   */
  assistantView: WebContentsView | null;
  ptyHost: PtyHostClient | null;
  terminalBusy: boolean;
  /**
   * The terminal agent's OWN egress broker: its allow-list is the app's scope
   * hosts PLUS the agent vendor's (claudeEgressHosts / codexEgressHosts -
   * whichever agent started last: one terminal runs at a time) - a separate
   * instance so the `run` tool's broker never gains a vendor's hosts. Started
   * on the first caged start, kept for the session.
   */
  agentBroker: EgressBroker | null;
  agentEgressHosts: (scopeHosts: readonly string[]) => string[];
  /**
   * The outside-text guard's hold on the network (outside-guard.ts; main.ts
   * sets it): while an agent holds the user's data, the hosts a broker with an
   * OPEN list falls back to - the app's broker, or the terminal agent's (its
   * own vendor hosts added) - else null. Every broker asks it at each request
   * (egress-broker.ts `heldTo`).
   */
  networkHeldTo: (agentBroker: boolean) => string[] | null;
  /**
   * The network settings changed live ("Allow all network requests", the
   * allowed hosts): main.ts tells the titlebar's guard mark again.
   */
  onNetworkPolicyChanged: () => void;
  /**
   * Whether the last caged agent start got its own empty network namespace
   * (null = none yet):
   * Settings > Containment notes when it did not (UDP open - netConfinement
   * agentCliUdpContained).
   */
  lastAgentNetns: boolean | null;
  /**
   * The floating window that hosts the assistant view. Created lazily on first
   * open and kept (hidden) thereafter, so a reopen restores its saved placement
   * without a rebuild.
   */
  assistantWin: BrowserWindow | null;
  appDir: string;
  manifest: Manifest;
  /**
   * The app's OWN Electron process (electron/main.cjs), spawned + supervised by
   * the core from the approved dist tree (app-process.ts). Null before it
   * starts / after it exits. On failure appServerError holds why (for the
   * recovery dialog).
   */
  appProcess: AppProcess | null;
  /**
   * The app's apply mode, read at launch + updatable live from the Apply
   * settings (unlike containment, a mode change needs no relaunch - it only
   * changes whether an edit auto-applies). 'manual' (the safe default) holds
   * the running backend on the last-applied code until the user clicks Apply;
   * 'hot' auto-applies every edit. Shell-owned + per-app, so the agent can
   * never flip its own gate.
   */
  applyMode: ApplyMode;
  /**
   * The outside-text guard's hold on that mode (outside-guard.ts): an agent
   * that had read text a stranger may have written changed the app, so in
   * 'hot' those changes wait for Apply like in 'manual' - until the user
   * applies or discards them. Persisted (shell-config.ts), so a restart does
   * not apply them. What the gate uses is gateApplyMode().
   */
  hotHeld: boolean;
  /**
   * In manual mode, whether the agent has written changes NOT yet applied (the
   * running backend is still on the last-approved code) - surfaced in the panel
   * so the user knows a review is waiting.
   */
  pendingApply: boolean;
  /**
   * True while an Apply/Restore is rebuilding + relaunching the app. Pushed to
   * the panel so it can disable the Review button during the refresh (a second
   * Apply mid-rebuild would race). Set by withApplying() (main.ts) around
   * applyAndUpdateApp / restoreFromHistory; always cleared in its finally.
   */
  applying: boolean;
  /**
   * True while the launch-time or "Restart app" build + spawn is in progress
   * (appProcess may be null meanwhile). With `applying` and `recoveryOpen`, one
   * of the "an app is on its way" states that keep a dismissed assistant from
   * quitting the core (closeAssistant / assistant-close.ts).
   */
  appRelaunchInFlight: boolean;
  /**
   * The app-git commit the RUNNING app is built from (the "applied baseline"):
   * set at launch (a full-tree snapshot of the working tree) and after every
   * successful apply. The pending review diffs this against HEAD; Discard
   * hard-resets the working tree back to it. Null only before the launch
   * snapshot completes. See agent-git.ts snapshotWorkingTree/changedFiles.
   */
  lastAppliedOid: string | null;
  /**
   * Fail closed: set at launch when a PERSISTED applied oid exists but cannot
   * be promoted (the app's history is lost/corrupt). While set, the app is not
   * built or run AND every apply path refuses: with no resolvable baseline
   * there is no diff to review, so an Apply would adopt the whole work tree
   * sight-unseen - exactly the laundering the airgap exists to prevent. Cleared
   * only by a relaunch that resolves it.
   */
  baselineBlocked: boolean;
  /**
   * A shell-owned, per-app scratch dir under userData (NOT inside the app
   * payload). The confined executor's HOME/TMPDIR/cache point here, so npm/node
   * caches, logs and temp files never pollute the movable app folder. In the
   * cage's write scope; created at launch. Kept outside the app so backing up /
   * sharing the app carries no scratch.
   * This is the AGENT's scratch ONLY: nothing the unconfined build or backend
   * executes may ever live here (that is buildScratchDir).
   */
  runScratchDir: string;
  /**
   * The BUILD's scratch dir: where app-build.ts drops the `node` shim it puts
   * first on PATH + the npm/node caches for the UNCONFINED build.
   * Core-owned and deliberately SEPARATE from runScratchDir: the agent's cage
   * can write runScratchDir, so sharing it would let a caged `run` swap the
   * shim the unconfined build then executes (a hot-mode TOCTOU). Never added to
   * any containment scope.
   */
  buildScratchDir: string;
  /**
   * The user-owned star/name side table for the change history
   * (history-meta.ts): sits beside the history repo, core-owned + outside the
   * cage like the gitdir. Set alongside historyDir at launch.
   */
  historyMetaFile: string;
  /**
   * THE DIST TREE (the approval airgap): a shell-owned, per-app dir under
   * userData, OUTSIDE the app payload and NOT in the agent's cage scope. This
   * is what the unconfined backend is BUILT + RUN from. The core materializes
   * ONLY the approved commit's tracked files into it (promoteTreeToDir) and
   * builds it here - so nothing uncommitted or .gitignored (node_modules/,
   * build/, stray `run`-writes) the agent staged in the work tree can ever
   * cross into what executes. Regenerable; never part of the movable app.
   */
  distDir: string;
  /**
   * Containment (containment.ts), keyed per app on this shared core. Read AT
   * LAUNCH = what is enforced THIS session; changing the level saves +
   * relaunches (a running cage is never widened in place). appId keys the
   * per-app record. Its VALUE is the app's SLUG (= the on-disk apps folder name
   * (appSlug): `starter-app` for the bundled app, the marketplace slug for a
   * downloaded one) - app-identity.ts.
   */
  appId: string;
  /**
   * The template + clone model: an installed app is an immutable `template/`
   * plus one or more malleable CLONES under `user-apps/<slug>/`, and it is a
   * clone the core builds + spawns. Because two clones of one app resolve the
   * SAME appId, appId alone cannot key their per-clone state - each clone has
   * its own baseline/history/containment/data. So:
   *   - `cloneSlug` = the clone's user-facing slug (deriveCloneSlug from the
   *     resolved appDir), or null for a DEV launch (KIT_APP_DIR / the repo
   *     dev-fallback point straight at a work tree with no user-apps/ parent) -
   *     null keeps the plain appId keying.
   *   - `storeKey` = the per-clone key threaded through ALL per-app STATE:
   *     shell-config records (baseline oid, containment,
   *     apply/runtime/typecheck mode, license, net-unconfined approval) and
   *     core.db (conversations, compose history). `<appId>` when cloneSlug is
   *     null, else `<appId>/<slug>`. appId stays the app IDENTITY (binding,
   *     cage-id validation, the manifest-changed check); storeKey is only the
   *     storage/keying layer on top, so the app-identity security invariants
   *     are unchanged.
   *   - `appStoreDir` = the clone's core-owned PRIVATE store base under
   *     userData (history/dist/scratch/ uploads hang off it):
   *     `<userData>/apps/<appId>` when cloneSlug is null, else
   *     `<userData>/apps/<appId>/user-apps/<slug>`.
   */
  cloneSlug: string | null;
  storeKey: string;
  appStoreDir: string;
  /**
   * Where this copy's DATA lives (data.db, app-prefs.json, window-state.json):
   * `<appStoreDir>/data`, outside the app folder the caged agent reads and
   * writes - the app gets it as TWEAKABLE_APP_DIR (app-data-dir.ts). Set at
   * launch by the adoption; it is the app folder only when that failed (the
   * data then stays where an older Kit kept it).
   */
  dataDir: string;
  activeScope: ContainmentScope | null;
  /**
   * The shell's egress broker - the confined agent's only web path. One per
   * launched app, scoped to that app's host allow-list. Null if it failed to
   * start.
   */
  egressBroker: EgressBroker | null;
  /**
   * win32 only: the egress pipe bridge (sandbox.ts startPipeBridge).
   * AppContainers cannot reach loopback TCP, so a caged child dials this
   * \\.\pipe\... instead; the bridge (our child, OUTSIDE the cage) relays bytes
   * to the broker's loopback port. Null elsewhere.
   */
  egressBridge: PipeBridge | null;
  /**
   * True once the core is actually shutting down (app 'before-quit'), so the
   * assistant window's close handler (assistant-window.ts) stops hiding the
   * window and lets the quit finish. app.exit() paths force-exit without firing
   * 'before-quit', which is fine - they bypass window close entirely.
   */
  coreQuitting: boolean;
  /**
   * True while the core-owned recovery dialog is open (showRecovery). The
   * dialog is a modal child of the assistant window, but raiseAssistant's
   * deferred re-lifts (200ms/450ms) would moveTop the assistant back OVER it
   * (on KDE/X11 the dialog would open UNDER the assistant). While set, lift()
   * is a no-op so the dialog stays on top; cleared when the dialog closes.
   */
  recoveryOpen: boolean;
  /**
   * macOS: until this time (ms), lift() leaves the foreground alone. A
   * double-clicked App file reaches a RUNNING core as an `open-file` event and
   * Launch Services activates the core first: with the assistant visible, that
   * focus runs raiseAssistant, whose 200 ms re-lift (app.focus steal) would
   * take the foreground back from the detached receiver launched in between -
   * its "Replace this app?" question would open BEHIND the assistant. Set by
   * the open-file handler before it starts the receiver.
   */
  foregroundYieldUntil: number;
  /**
   * Windows only: set by a summon that came from the APP (its titlebar button /
   * pills / links). The click gave the app process the foreground, so Windows'
   * foreground lock kept the KEYBOARD on the app even after the lift (the
   * window came up, typed keys went to the app until a click). The next lift
   * minimizes + restores the assistant - a restore is an activation Windows
   * allows - transparent so it does not flicker (it starts transparent when
   * hidden: showAssistant / createFloatHost). An assistant already visible
   * blinks out ~200ms (accepted).
   */
  pendingAppSummon: boolean;
  /**
   * What the user is looking at in the running app, as it last reported it (its
   * `[app] context` marker, app-context.ts) - added to each request the user
   * sends the Assistant. '' = nothing reported.
   */
  appContext: string;
  /**
   * Set once this core starts tearing down for exit: it must not take the
   * shortcut (or its claim) any more - a signal from another core quitting at
   * the same moment would otherwise leave a claim naming a dead process.
   */
  assistantShortcutQuitting: boolean;
  /**
   * The AppContainer cage reads a path only through an ACE for this app's
   * container SID, and that ACE outlives the run: an unshared folder (or every
   * shared folder once the level is narrowed) stays readable to the cage until
   * it is revoked. So at launch, BEFORE any caged command runs (the `run` tool
   * and the throwaway app copy wait on winCageReady): revoke every recorded
   * grant that left the scope, then grant the active shared folders once -
   * Windows rewrites the ACEs of every file in the tree (~1.6s per 19k files),
   * which is why the Settings warn that it can take a while.
   * A failed revoke (e.g. a drive that is not connected) stays recorded and is
   * retried next launch.
   */
  winCageReady: Promise<void>;
  /**
   * The dev-only terminal preview's live session, or null. One at a time: a new
   * start replaces it; it is killed when the assistant's renderer goes away and
   * on exit. The pty itself runs in the PTY HOST utility process (pty-host.ts
   * via pty-host-client.ts), never in this process: node-pty is native code,
   * and a crash there must only stop the terminal, not the core.
   */
  terminalPreview: HostedSession | null;
  terminalPreviewSeq: number;
  /**
   * Is the terminal's agent mid-turn? (agent-turn.ts, fed by its hooks +
   * keystrokes + output.) Like our own Assistant's running turn, it makes
   * Review / Apply inert in the panel and the app's titlebar pill, since the
   * pending set is incomplete until the turn ends. Only the LIVE session's
   * tracker may change it - a replaced session's late exit must not clear the
   * new one's busy flag.
   */
  terminalTurns: TurnTracker | null;
  /**
   * The terminal agent's hook server (agent-hooks.ts), started on the first
   * terminal start.
   */
  agentHookServer: HookServer | null;
  /**
   * While the panel records a new combo the shortcut is released, so pressing
   * the current one records it instead of closing the panel. Ends with the
   * recording, or after a minute at the latest.
   */
  assistantShortcutRecording: ReturnType<typeof setTimeout> | null;
  /**
   * The app's history repo gitdir: core-owned, OUTSIDE the work tree and
   * outside every cage scope, so the agent's `run` tool can never corrupt or
   * rewrite the history the approval airgap trusts (an in-tree .git would be
   * `run`-writable: wrecking it could make the persisted baseline
   * unresolvable). agent-git.ts ensureRepo removes a stray in-tree .git.
   */
  historyDir: string;
  /**
   * A dev launch's work tree is the developer's own folder: its .git (if any)
   * is theirs, not ours.
   */
  appDirIsDevTree: boolean;
  /**
   * In-flight assistant chat runs, keyed by the run id the panel generated, so
   * an abort or a superseding run can cancel the right one.
   */
  activeRuns: Map<string, ChatRunHandle>;
  /**
   * Whether the Assistant can change the app right now (a chat AI that works,
   * or a terminal agent chosen), as the panel last reported it - null until it
   * did. Pushed to the app (its "Connect an AI" links).
   */
  aiConnected: boolean | null;
  /**
   * The env vars the Core ADDED to its own environment: kept out of the user's
   * terminal (open-terminal.ts).
   */
  coreAddedEnv: string[];
}

export const session: SessionState = {
  macAppBundle: null,
  assistantView: null,
  ptyHost: null,
  terminalBusy: false,
  agentBroker: null,
  agentEgressHosts: claudeEgressHosts,
  networkHeldTo: () => null,
  onNetworkPolicyChanged: () => {},
  lastAgentNetns: null,
  assistantWin: null,
  appDir: '',
  manifest: {},
  appProcess: null,
  applyMode: 'manual',
  hotHeld: false,
  pendingApply: false,
  applying: false,
  appRelaunchInFlight: false,
  lastAppliedOid: null,
  baselineBlocked: false,
  runScratchDir: '',
  buildScratchDir: '',
  historyMetaFile: '',
  distDir: '',
  appId: 'app',
  cloneSlug: null,
  storeKey: 'app',
  appStoreDir: '',
  dataDir: '',
  activeScope: null,
  egressBroker: null,
  egressBridge: null,
  coreQuitting: false,
  recoveryOpen: false,
  foregroundYieldUntil: 0,
  pendingAppSummon: false,
  appContext: '',
  assistantShortcutQuitting: false,
  winCageReady: Promise.resolve(),
  terminalPreview: null,
  terminalPreviewSeq: 0,
  terminalTurns: null,
  agentHookServer: null,
  assistantShortcutRecording: null,
  historyDir: '',
  appDirIsDevTree: false,
  activeRuns: new Map(),
  aiConnected: null,
  coreAddedEnv: [],
};

/**
 * The repo pair every agent-git call threads through: the movable work tree +
 * the core-owned external gitdir (historyDir).
 */
export const appRepo = (): RepoRef => ({
  dir: session.appDir,
  gitdir: session.historyDir,
  keepInTreeGit: session.appDirIsDevTree,
});

/**
 * The apply mode the GATE goes by: the user's own, or 'manual' while the
 * outside-text guard holds a 'hot' one (session.hotHeld).
 */
export function gateApplyMode(): ApplyMode {
  return session.hotHeld ? 'manual' : session.applyMode;
}

/**
 * Does the outside-text guard hold the user's 'hot' mode right now (what the
 * settings and the titlebar mark say)?
 */
export function hotHoldActive(): boolean {
  return session.hotHeld && session.applyMode === 'hot';
}
