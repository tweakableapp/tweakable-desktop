// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// shell-bridge.ts - the contract between the assistant window's preload
// (shell-preload.ts) and the panel (shell/src): the `window.shell` +
// `window.assistant` bridges and every type that crosses them.
// Types only (erased at build time), with no imports, so both the core (node)
// and the panel (DOM) type-check it. The preload is checked against it
// (`satisfies`), the panel reads it through shell/src/globals.d.ts. Every `on*`
// returns an unsubscribe.
//==============================================================================

import type { Lang } from './i18n';

/**
 * Which part of an app copy's version an Apply raises (core copy-version.ts):
 * patch by default, minor or major when the user picks it in the review.
 */
export type VersionLevel = 'patch' | 'minor' | 'major';

/**
 * What the review offers for the app copy's version (getPendingChanges'
 * `version`, core copy-version.ts copyVersionChoice).
 */
export interface CopyVersionChoice {
  /**
   * The version running now (null: none the core can raise).
   */
  current: string | null;
  /**
   * The change itself raised the version (the user asked): the Apply keeps
   * it, no choice to make. Null otherwise.
   */
  setByChange: string | null;
  /**
   * The version the Apply gives for each level.
   */
  patch: string;
  minor: string;
  major: string;
}

/**
 * Where a Pro feature with a trial stands on this computer
 * (core license-actions.ts proFeatureAccess): `pro` = a Pro serial unlocks it;
 * `trial` = usable, `daysLeft` whole days left (`started` false = never used
 * here, so the whole trial is still ahead); `expired` = the trial is over
 * (`clockBehind` = only on hold, the computer's date is set back).
 */
export interface ProTrialAccess {
  state: 'pro' | 'trial' | 'expired';
  daysLeft?: number;
  started?: boolean;
  clockBehind?: boolean;
}

/**
 * What a paste / a drop in the terminal panel puts in the agent's prompt
 * (terminal-attach.ts).
 */
export type TerminalAttachResult =
  | { kind: 'none' }
  | { kind: 'text'; text: string }
  | {
      kind: 'files';
      text: string;
      skipped: { name: string; reason: 'too-large' | 'not-a-file' | 'unreadable' | 'too-many' }[];
      maxMB: number;
    };

/**
 * A screenshot of the app (ShellBridge.appScreenshot). Failures: no app
 * running, no window on screen, all minimized, an empty picture, over the
 * attachment size limit (Settings > Chat), anything else.
 */
export type AppScreenshot =
  | { ok: true; name: string; url: string; title: string; width: number; height: number }
  | {
      ok: false;
      reason: 'not-running' | 'no-window' | 'minimized' | 'empty' | 'too-large' | 'failed';
      maxMB?: number;
    };

/**
 * A terminal agent's private copy as the panel reaches it (shell-preload.ts
 * agentCliIpc: the same calls on each agent's own `shell:<agent>-...` IPC
 * channels): its version state, its update check and rollback, its install
 * (whose progress streams to onInstallOutput) and the push when any of it
 * changes. An agent with more extends it (ShellBridge: claudeCode, codex...).
 */
export interface AgentCliBridge {
  status(): Promise<AgentCliStatus>;
  checkUpdate(): Promise<AgentCliStatus>;
  rollback(): Promise<{ ok: boolean; error?: string }>;
  onChanged(cb: () => void): () => void;
  install(): Promise<{ ok: boolean; binary?: string; error?: string }>;
  onInstallOutput(cb: (text: string) => void): () => void;
}

export interface ShellBridge {
  /**
   * The OS platform (process.platform). On 'darwin' the titlebar defers to the
   * native traffic-light buttons (hides its own window controls + insets to
   * clear them).
   */
  platform: string;
  /**
   * The CPU architecture (process.arch): the Antigravity consent card names
   * the size of the download for it (ai-text.ts antigravityDownloadSize).
   */
  arch: string;
  /**
   * Close (hide) the assistant window - the conversation survives; the app's
   * Assistant button / the global shortcut re-summon it.
   */
  hideAssistant(): Promise<void>;
  /**
   * Main asks the panel to focus its message composer when the assistant opens.
   */
  onFocusComposer(cb: () => void): () => void;
  /**
   * Apply: rebuild the approved diff + relaunch the app's Electron process.
   * Resolves to the outcome so a FAILED apply isn't silent: on { ok:false } the
   * panel keeps Review open, shows a plain-language message, and offers "Ask
   * the assistant to fix it". `message` = short cause; `detail` = the build
   * error log tail.
   * From the Review panel: `reviewedHead` (getPendingChanges' `head`) makes the
   * core apply exactly that commit or nothing - { ok:false, stale:true } when
   * an edit landed while the list was shown - and `level` is the user's
   * version choice (getPendingChanges' `version`; patch when omitted).
   */
  restartApp(reviewedHead?: string, level?: VersionLevel): Promise<ApplyResult>;
  /**
   * Run the app's type-check + lint in the core (uncaged) and return the
   * captured errors, so "Clean up the code" can hand them to the assistant to
   * fix (the agent has no shell in its sandbox). `ran` is false when the app
   * declares neither script (or the runtime/deps are missing); `ok` is true
   * when they passed.
   */
  checkApp(): Promise<{
    ran: boolean;
    ok: boolean;
    output: string;
    reason?: 'no-runtime' | 'no-deps' | 'no-script';
  }>;
  /**
   * The peer of checkApp for the app's UNIT tests (`npm test`), behind the "Run
   * tests" button. Unit tests only: the app's e2e script needs a real browser.
   */
  testApp(): Promise<{
    ran: boolean;
    ok: boolean;
    output: string;
    reason?: 'no-runtime' | 'no-deps' | 'no-script' | 'not-offered';
  }>;
  /**
   * Is "Run tests" offered? Dev launches only (a packaged core hides it +
   * refuses testApp): the Malleability pane shows its Tests subsection then.
   */
  appTestable(): Promise<boolean>;
  /**
   * Cheap probe: does the app declare a check/lint script? The panel only
   * offers/auto-runs the type check when true, so an app with no such script is
   * never asked to "Run type check".
   */
  appCheckable(): Promise<boolean>;
  /**
   * Full restart ("Restart app" when nothing is pending): close + reopen the
   * whole app process (fresh window + backend + main process). Not an Apply: no
   * rebuild, no in-place soft reload.
   */
  fullRestartApp(): Promise<void>;
  /**
   * Copy plain text to the OS clipboard (the "Copy conversation" right-click
   * action). Through the core, so it does not depend on the renderer's
   * clipboard permission / focus.
   */
  copyText(text: string): Promise<void>;
  /**
   * Toggle DevTools on the app window (relayed to the app's own main process
   * over its stdin channel).
   */
  toggleAppDevTools(): Promise<void>;
  /**
   * The camera button: a screenshot of the app window the user last used
   * (app-capture.ts), as a PNG data URL named
   * app-screenshot-<date>-<time>.png - shown to the user before it goes
   * anywhere. The core keeps it for terminal.attachScreenshot until the next
   * one or discardAppScreenshot.
   */
  appScreenshot(): Promise<AppScreenshot>;
  discardAppScreenshot(): Promise<void>;
  /**
   * The embedded terminal (terminal-preview.ts): a coding-agent CLI on a pty in
   * the core, streamed to the panel's xterm.js. Bytes only cross this bridge.
   */
  terminal: {
    available(): Promise<boolean>;
    /**
     * Start the coding-agent CLI - Claude Code, Codex, Grok Build, Antigravity
     * or Mistral Vibe (error 'not-installed' until installed; Antigravity:
     * 'agent-busy' while another app's core runs it, `heldBy` = that app's
     * name, '' when unknown, `canTakeOver` = a start with `takeOver` can move
     * it here: that core then stops its session; `takeOverFailed` = it did
     * not). `resume` opens the agent's own picker of its past sessions in this
     * app. `id` tags this session's data / exit events (a replaced session's
     * late events are ignored); `caged` = the agent runs inside the sandbox
     * (false = Unconfined level, or no cage on this machine).
     */
    start(
      cols: number,
      rows: number,
      agent: TerminalAgent,
      opts?: { resume?: boolean; takeOver?: boolean },
    ): Promise<{
      ok: boolean;
      id?: number;
      caged?: boolean;
      error?: string;
      heldBy?: string;
      canTakeOver?: boolean;
      takeOverFailed?: boolean;
    }>;
    input(data: string): void;
    /**
     * About to paste a hand-off (fix the build...) into the agent's prompt: if
     * the user submits it, the change it makes is titled `title` in the change
     * history.
     */
    handoff(text: string, title: string): Promise<void>;
    /**
     * A paste in the panel: the core reads the clipboard (the agent never does)
     * and answers what to paste
     * - the clipboard's text, or the paths of the files / image it copied for
     *   the agent (terminal-attach.ts).
     */
    paste(): Promise<TerminalAttachResult>;
    /**
     * The screenshot the user accepted (appScreenshot): copied the same way,
     * for the agent to open.
     */
    attachScreenshot(): Promise<TerminalAttachResult>;
    /**
     * Files dropped on the panel: copied the same way.
     */
    attachFiles(files: File[]): Promise<TerminalAttachResult>;
    resize(cols: number, rows: number): void;
    stop(): Promise<void>;
    onData(cb: (id: number, data: string) => void): () => void;
    /**
     * `error` is set when the terminal itself stopped (its pty host died), not
     * the program; `movedTo` when the core stopped the agent because another
     * app's user took its one session on the machine (that app's name, '' when
     * unknown).
     */
    onExit(cb: (id: number, code: number, error?: string, movedTo?: string) => void): () => void;
    /**
     * Whether the session's agent can take a pasted request (past its first-run
     * screens) - pushed by main.ts.
     */
    onReady(cb: (id: number, ready: boolean) => void): () => void;
  };
  /**
   * Claude Code's private copy for the terminal (claude-code.ts) + its version
   * state (Anthropic's stable channel, each version tested in the sandbox
   * before use - agent-updates.ts). The install's npm output streams to
   * onInstallOutput.
   */
  claudeCode: AgentCliBridge & {
    /**
     * Windows: the one-time admin grant the caged terminal needs (PowerShell
     * must be able to enter the app folder: the folders above it, e.g.
     * C:\Users) - still needed? ask for it (UAC). Nothing elsewhere.
     */
    adminStatus(): Promise<{ needed: boolean; folders: string[] }>;
    adminGrant(): Promise<{ ok: boolean; cancelled?: boolean; error?: string }>;
  };
  /**
   * OpenAI's Codex for the terminal (codex.ts): its private copy + its version
   * state, like Claude Code's (the newest release out for a week, each version
   * tested in the sandbox before use - codex-updates.ts).
   */
  codex: AgentCliBridge & {
    /**
     * The model catalog shipped inside the Codex version in use (null = not
     * installed / not readable).
     */
    models(): Promise<CodexModelInfo[] | null>;
  };
  /**
   * xAI's Grok Build for the terminal (grok.ts): its private copy (a download
   * from xAI, checked - grok-install.ts) + its version state, like Codex's
   * (xAI's `stable` pointer once it held a week, each version tested in the
   * sandbox before use - grok-updates.ts). The install's progress streams to
   * onInstallOutput.
   */
  grokBuild: AgentCliBridge & {
    /**
     * The signed-in account's models (a caged `grok models`; null = not
     * installed, or not readable).
     */
    models(): Promise<GrokModelsInfo | null>;
  };
  /**
   * Google's Antigravity for the terminal (antigravity.ts): its private copy
   * (a download from Google, checked - antigravity-install.ts) + its version
   * state, like Grok Build's (the release Google's manifest named for a week,
   * each version tested in the sandbox before use - antigravity-updates.ts).
   * The install's progress streams to onInstallOutput.
   */
  antigravity: AgentCliBridge & {
    /**
     * The signed-in account's models (a caged `agy models`; null = not
     * installed, signed out, or not readable).
     */
    models(): Promise<AntigravityModelInfo[] | null>;
  };
  /**
   * Mistral's Vibe for the terminal (vibe.ts): its private copy (two
   * downloads from Mistral's GitHub releases, checked - vibe-install.ts) + its
   * version state, like Antigravity's (the newest release out for a week,
   * each version tested in the sandbox before use - vibe-updates.ts). No
   * model list: Vibe has no command that prints one. The install's progress
   * streams to onInstallOutput.
   */
  vibe: AgentCliBridge;
  /**
   * The assistant panel's own theme (the app owns its own theme in its own
   * process).
   */
  getAssistantTheme(): Promise<'system' | 'light' | 'dark'>;
  setAssistantTheme(theme: 'system' | 'light' | 'dark'): Promise<'system' | 'light' | 'dark'>;
  /**
   * The assistant panel's own interface language (separate from the app's).
   */
  getAssistantLang(): Promise<Lang>;
  setAssistantLang(lang: Lang): Promise<Lang>;
  /**
   * Minimize the assistant window to the taskbar.
   */
  winMinimize(): Promise<void>;
  winToggleMaximize(): Promise<void>;
  winIsMaximized(): Promise<boolean>;
  onMaximized(cb: (maximized: boolean) => void): () => void;
  /**
   * The assistant window came into view (shown, restored, focused) or left it
   * (hidden, minimized).
   */
  onAssistantVisible(cb: (visible: boolean) => void): () => void;
  /**
   * "Always in front" pin (the titlebar pin toggle): keep the assistant above
   * every other window. Returns the resolved state; a no-op on native Wayland.
   */
  getAssistantPinned(): Promise<boolean>;
  setAssistantPinned(pinned: boolean): Promise<boolean>;
  /**
   * The app this assistant belongs to (its titlebar chip + the window title, so
   * two open assistants tell apart): the running copy's manifest name + icon.
   * Pushed again after an apply (a rename / new icon).
   */
  getAppIdentity(): Promise<AssistantAppIdentity>;
  onAppIdentity(cb: (identity: AssistantAppIdentity) => void): () => void;
  /**
   * The assistant window's zoom + whether its titlebar shows the zoom control
   * (Ctrl/Cmd+wheel zooms either way), and whether the toolbar shows the app's
   * "Dev Tools" button.
   */
  getAssistantZoom(): Promise<number>;
  setAssistantZoom(factor: number): Promise<number>;
  getAssistantZoomControl(): Promise<boolean>;
  setAssistantZoomControl(visible: boolean): Promise<boolean>;
  getAssistantDevToolsButton(): Promise<boolean>;
  setAssistantDevToolsButton(visible: boolean): Promise<boolean>;

  /**
   * Containment (the agent's cage level, per app). The setters are shell-gated
   * in main: the app can never widen its own cage. A level change is saved,
   * then applied by a relaunch (a running cage is never widened in place).
   */
  getContainment(): Promise<ContainmentInfo>;
  setContainment(level: string): Promise<{ level: string; needsRestart: boolean }>;
  /**
   * "Allow all network requests": persisted AND applied LIVE to the running
   * broker (no restart), like the per-host list. `applied` is false only if the
   * broker isn't running.
   */
  setContainmentNetwork(allow: boolean): Promise<{ networkAllowAll: boolean; applied: boolean }>;
  /**
   * The per-host allow-list (the "Allowed hosts" editor). Persisted AND applied
   * LIVE to the running egress broker (no restart); `applied` is false only if
   * the broker isn't running.
   */
  setContainmentHosts(hosts: string[]): Promise<{ extraHosts: string[]; applied: boolean }>;
  /**
   * The READ-ONLY shared folders (Extended). pickSharedFolder opens a native
   * folder picker and checks the choice (nothing saved); setSharedFolders saves
   * the list (applies on restart).
   */
  pickSharedFolder(): Promise<{ cancelled: true } | { cancelled: false; check: SharedFolderCheck }>;
  setSharedFolders(folders: string[]): Promise<{ sharedFolders: string[] }>;
  applyContainmentRestart(): Promise<void>;
  /**
   * Trial/serial licensing (Settings > License). getLicensing is read-only
   * status; enterSerial is shell-gated in main (the in-app agent can never
   * unlock itself).
   */
  getLicensing(): Promise<LicenseInfo>;
  enterSerial(token: string): Promise<LicenseEnterResult>;
  /**
   * Live pushes when a serial check's verdict changes (a license revoked, or a
   * revocation undone).
   */
  onLicensing(cb: (info: LicenseInfo) => void): () => void;
  /**
   * Approve/revoke UNCONFINED network for `run` on a kernel that can't confine
   * it (Landlock ABI < 4).
   * Off (default) = the safe "no network" mode. Returns the fresh
   * net-confinement state.
   */
  setNetApproval(approved: boolean): Promise<NetConfinementInfo>;
  /**
   * Live net-confinement pushes (so the titlebar warning pill updates without a
   * re-pull).
   */
  onNetConfinement(cb: (state: NetConfinementInfo) => void): () => void;
  getEgress(): Promise<EgressInfo>;

  /**
   * The copy's linked folder (linked-folder-actions.ts), all shell-gated in
   * main. pickLinkedFolder checks the chosen folder (nothing saved); linkFolder
   * saves the link, then exports into it or imports from it.
   */
  getLinkedFolder(): Promise<LinkedFolderState>;
  pickLinkedFolder(): Promise<
    | { cancelled: true }
    | { cancelled: false; check: LinkedFolderCheck; summary: LinkedFolderSummary | null }
  >;
  linkFolder(
    folder: string,
    then: 'export' | 'import',
  ): Promise<
    | { ok: true; state: LinkedFolderState; imported?: LinkedFolderImportResult }
    | { ok: false; problem?: LinkedFolderProblem; imported?: LinkedFolderImportResult }
  >;
  unlinkFolder(): Promise<LinkedFolderState>;
  setLinkedFolderExportOnApply(on: boolean): Promise<LinkedFolderState>;
  setLinkedFolderOfferCommit(on: boolean): Promise<LinkedFolderState>;
  /**
   * Pro "Commit the data too" + "Write data now" (no commit).
   */
  setLinkedFolderCommitData(on: boolean): Promise<LinkedFolderState>;
  writeLinkedFolderData(): Promise<LinkedDataView | { refused: 'not-linked' | 'missing' | 'off' }>;
  exportLinkedFolder(force: boolean): Promise<LinkedFolderState>;
  /**
   * `dataChoice` = the answer about the folder's data when it differs from this
   * app's.
   */
  importLinkedFolder(dataChoice?: 'replace' | 'keep' | null): Promise<LinkedFolderImportResult>;
  getLinkedFolderIncoming(): Promise<LinkedFolderIncoming | null>;
  copyLinkedFolderMessage(): Promise<{ message: string; count: number }>;
  openLinkedFolder(): Promise<{ ok: boolean }>;
  /**
   * "Open in terminal" (core/src/open-terminal.ts): the user's own terminal in
   * the linked folder.
   */
  openLinkedFolderTerminal(): Promise<OpenTerminalResult>;
  /**
   * The command set in Settings > Version control ('' = none) + the terminal
   * detected without it.
   */
  getTerminalCommand(): Promise<{ command: string; detected: string | null }>;
  setTerminalCommand(command: string): Promise<{ command: string }>;
  /**
   * "Commit and push": the user's own git in the linked folder.
   */
  getLinkedGit(): Promise<LinkedGitView>;
  /**
   * The "Git" button / chat link's cheap probe: the linked Git folder has
   * something to commit, or changes this app doesn't have yet (to import).
   */
  getLinkedGitOffer(): Promise<{ commit: boolean; import: boolean }>;
  runLinkedGit(
    mode: 'commit' | 'commit-push' | 'push' | 'pull',
    message: string,
    identity: { name: string; email: string } | null,
    signIn?: { username: string; token: string; remember: boolean } | null,
  ): Promise<LinkedGitResult>;
  forgetLinkedGitSignIn(origin: string): Promise<{ ok: boolean }>;
  onLinkedFolderState(cb: (state: LinkedFolderState) => void): () => void;

  /**
   * Apply mode (the human approval gate, per app). getApplyState is read-only
   * status; setApplyMode is shell-gated (the app can never flip its own gate).
   * onApplyState pushes live changes (an edit arriving in manual mode, an apply
   * clearing the badge). The Apply action is restartApp.
   */
  getApplyState(): Promise<ApplyState>;
  setApplyMode(mode: ApplyMode): Promise<{ mode: ApplyMode; pending: boolean }>;
  onApplyState(cb: (state: ApplyState) => void): () => void;

  /**
   * Runtime mode (edit-mode vs stable-mode, shell-owned + per app).
   * getRuntimeMode is read-only status; setRuntimeMode is shell-gated and
   * switches the running app live (stop one server, start the other, reload the
   * window - no full relaunch). See runtime-mode.ts. `supportsEditMode` is
   * false when the app declares no dev server (manifest dev.command) - the
   * panel then hides the runtime toggle, since edit-mode can't be offered for
   * it.
   */
  getRuntimeMode(): Promise<{ mode: RuntimeMode; supportsEditMode: boolean }>;
  setRuntimeMode(mode: RuntimeMode): Promise<{ mode: RuntimeMode; ok: boolean; error?: string }>;
  /**
   * Type-check mode (never/ask/automatic, shell-owned + per app): the cadence
   * of the check-and-fix routine. get is read-only; set is shell-gated in main.
   * Returns the stored mode.
   */
  getTypeCheckMode(): Promise<TypeCheckMode>;
  setTypeCheckMode(mode: TypeCheckMode): Promise<TypeCheckMode>;
  /**
   * "Always allow a copy of my data in the assistant's test copies" (per app,
   * shell-owned, off by default): the assistant has no access to the app's
   * data, and its throwaway copy starts on a copy of it only with the user's
   * yes - asked each time unless this is on. get is read-only; set is
   * shell-gated in main. Returns the stored value.
   */
  getReproDataCopy(): Promise<boolean>;
  setReproDataCopy(allowed: boolean): Promise<boolean>;
  /**
   * What the assistant gets of this app's data WITHOUT asking (per app,
   * shell-owned, 'ask' by default - data-access.ts). get is read-only; set is
   * shell-gated in main, and a wider level is confirmed there in a native box.
   * Returns the stored value: the one before when the user said no.
   */
  getDataAccess(): Promise<DataAccessMode>;
  setDataAccess(mode: DataAccessMode): Promise<DataAccessMode>;
  /**
   * The app titlebar's "changes to review" pill: open the Review panel.
   */
  onOpenReview(cb: () => void): () => void;
  /**
   * The app titlebar's trial pill: open Settings > License (where a serial is
   * entered).
   */
  onOpenLicense(cb: () => void): () => void;
  /**
   * A link in the app (e.g. its help): open Settings, on `section` when it is a
   * known id (the panel checks).
   */
  onOpenSettings(cb: (section: string | undefined) => void): () => void;
  /**
   * The app asked to pre-fill the message box (a suggested request clicked in
   * the app) - never sent.
   */
  onDraft(cb: (text: string) => void): () => void;
  /**
   * The app asked for the chat itself (a summon with `"chat":true`): close
   * Settings and the conversation history.
   */
  onShowChat(cb: () => void): () => void;

  /**
   * Crash recovery: the app crashed / failed to start. getRecoveryState pulls
   * the current banner state on mount; onAppCrashed pushes live changes (null
   * clears it; a first-launch crash can precede the listener); restoreLastGood
   * rolls back to the last version that showed its window and is shell-gated
   * (the app can't trigger its own recovery restore).
   */
  getRecoveryState(): Promise<RecoveryState | null>;
  onAppCrashed(cb: (state: RecoveryState | null) => void): () => void;
  restoreLastGood(): Promise<{ ok: boolean; error?: string }>;

  /**
   * A newer core was installed over this running one (install-swap.ts):
   * getCoreUpdated pulls the state on mount, onCoreUpdated fires once it is
   * seen, restartAfterCoreUpdate relaunches the core.
   */
  getCoreUpdated(): Promise<boolean>;
  onCoreUpdated(cb: () => void): () => void;
  restartAfterCoreUpdate(): Promise<void>;

  /**
   * A new official version of this app that could not be combined with the
   * user's changes on its own (app-update.ts updateCopyKeepingChanges):
   * getOfficialUpdate pulls it on mount, onOfficialUpdate pushes changes
   * (null = none). The user lets the Assistant combine it (assist: the work
   * tree gets the combination with its conflicts left in place, and the
   * request to send), decides file by file (choose), or drops the update
   * (cancel). assist / choose leave a pending change for the usual review.
   * Shell-gated.
   */
  getOfficialUpdate(): Promise<OfficialUpdateState | null>;
  onOfficialUpdate(cb: (state: OfficialUpdateState | null) => void): () => void;
  assistOfficialUpdate(): Promise<OfficialUpdateResult & { brief?: OfficialUpdateBrief }>;
  chooseOfficialUpdate(choices: Record<string, 'mine' | 'new'>): Promise<OfficialUpdateResult>;
  cancelOfficialUpdate(): Promise<void>;

  /**
   * Data requests (core data-request-flow.ts): the agent cannot open the app's
   * data, so it proposes a change the USER tries, runs or declines - and can
   * undo - or asks to see rows, which the user looks at first, then shares or
   * not. getDataRequests pulls the state on mount, onDataRequests pushes every
   * change of it. `id` = the request the user is looking at: an action on a
   * request that is gone answers 'gone'. tryDataRequest also runs a read
   * request's query on a copy (what the user sees); shareDataRequest gives
   * those rows to the AI; declineDataRequest = "Don't run" / "Don't share".
   * Run and Undo stop the app, then start it again. hideDataRequestDone takes
   * the "data changed" banner away and keeps the Undo (Settings shows it).
   * All shell-gated: only the user decides.
   */
  getDataRequests(): Promise<DataRequestsState>;
  onDataRequests(cb: (state: DataRequestsState) => void): () => void;
  /**
   * The outside-text guard (core outside-guard.ts): what the agents hold of
   * text a stranger may have written and of the user's data, and what is held
   * back meanwhile. Pulled on mount, pushed at every change.
   */
  getOutsideGuard(): Promise<OutsideGuardState>;
  onOutsideGuard(cb: (state: OutsideGuardState) => void): () => void;
  /**
   * The chat shows another conversation (a new one, one from the history):
   * what the built-in Assistant held belongs to the one left. The next turn
   * reads it again from the messages.
   */
  outsideGuardConversationChanged(): void;
  tryDataRequest(id: string): Promise<DataRequestActionResult>;
  runDataRequest(id: string): Promise<DataRequestActionResult>;
  shareDataRequest(id: string): Promise<DataRequestActionResult>;
  declineDataRequest(id: string): Promise<DataRequestActionResult>;
  undoDataRequest(id: string): Promise<DataRequestActionResult>;
  hideDataRequestDone(id: string): Promise<void>;

  /**
   * Change review: the agent's pending (written-but-not-applied) edits, so the
   * user can inspect them before applying. list + file are read-only; discard
   * hard-resets the app to the applied baseline and is shell-gated (the app
   * can't discard its own edits). `head` = the commit the list describes (null
   * = no commits): pass it to getFileDiff + restartApp. `update` = these
   * changes are a new official version combined with the user's changes
   * (official-update.ts currentOfficialReview), else null.
   */
  getPendingChanges(): Promise<{
    files: ChangedFile[];
    mode: ApplyMode;
    head: string | null;
    update: { version: string | null } | null;
    /**
     * The app's version once applied, for each choice (copy-version.ts); null
     * when the app has no version the core can raise.
     */
    version: CopyVersionChoice | null;
  }>;
  /**
   * A short "What changed" summary of the pending changes, worded for the
   * user's technical level and written in `lang`. One cheap model call, cached
   * per pending state; null = none (no model / nothing).
   */
  describePendingChanges(lang: Lang): Promise<string | null>;
  getFileDiff(
    path: string,
    head?: string,
  ): Promise<{ path: string; old: string | null; new: string | null } | null>;
  discardChanges(): Promise<{ ok: boolean }>;

  /**
   * Change history: the list of applied versions + non-destructive restore.
   * list/changes/file are read-only; restore rebuilds + relaunches the app and
   * setVersionMeta writes the user-owned star/name table - both shell-gated.
   * restore's `title` is the full, localized milestone title the shell wants
   * (e.g. "Restore: Original version").
   */
  getHistory(
    offset: number,
    limit: number,
  ): Promise<{
    entries: HistoryVersion[];
    base: HistoryVersion | null;
    hasMore: boolean;
    applied: string | null;
    /**
     * The official version the applied code is based on + the number of the
     * user's own changes it carries (the line at the top of the list); null
     * on a later page, or when the app is not a copy of an official app.
     */
    official: { version: string; changes: number } | null;
    /**
     * The "Official version X" row (first page only): the newest official
     * version the copy received, without the user's changes, pinned above
     * the base row; null when it is the first install, or the app is not a
     * copy of an official app.
     */
    officialRow: HistoryVersion | null;
  }>;
  getHistoryChanges(oid: string): Promise<{ files: ChangedFile[] }>;
  getHistoryFileDiff(
    oid: string,
    path: string,
  ): Promise<{ path: string; old: string | null; new: string | null } | null>;
  restoreVersion(oid: string, title: string): Promise<{ ok: boolean; error?: string }>;
  setVersionMeta(
    oid: string,
    patch: { starred?: boolean; name?: string },
  ): Promise<{ ok: boolean }>;
  /**
   * A milestone's AI change-title landed asynchronously after its apply
   * (main.ts backfillMilestoneTitle); the History view swaps its placeholder
   * label for `title` live.
   */
  onHistoryUpdated(cb: (u: { oid: string; title: string }) => void): () => void;

  /**
   * Import an app (Settings > Global > Apps): native file dialog -> the Core's
   * `--install-app` receiver, detached with --no-launch (it places the app but
   * does NOT open it). An unsigned file's personal-tier warning is asked first,
   * in front of this window (declined = `cancelled`). `ok` means the receiver
   * was STARTED; the app then appears in the installed-apps list once
   * onAppsImportDone fires, where the user clicks Open. A failure surfaces the
   * receiver's own error window. The name checks catch a file for another Kit /
   * not an App file before anything runs.
   */
  importApp(): Promise<ImportAppResult>;
  onAppsImportDone(cb: (r: { code: number | null }) => void): () => void;
  /**
   * The Kit-wide installed-apps list (Settings > Global > Apps): every app
   * installed on this Kit + major. list is read-only (`supported` false in
   * dev); open launches another app in its own window (the current app keeps
   * running); uninstall removes an app's template + launcher and ALWAYS keeps
   * its copies + data.
   * The running app cannot be opened again or removed. `keptCopies` reports how
   * many copies were preserved.
   */
  listApps(): Promise<{
    supported: boolean;
    apps: InstalledAppInfo[];
    kitSlug: string;
    /**
     * The Kit's display name, and the systems an export "with the Kit" can be
     * made for (the Export form's choices).
     */
    kitName: string;
    withKitTargets: WithKitChoice[];
  }>;
  openApp(slug: string): Promise<{ ok: boolean }>;
  uninstallApp(slug: string): Promise<{ ok: boolean; keptCopies: number }>;
  /**
   * Export an installed app to a shareable `.tweakable-<kitSlug>` file.
   * `includeData` carries its data.db. Opens a native save dialog; `cancelled`
   * = the user dismissed it, `path` = where the file was written on success.
   * With `withKit` (systems from listApps' `withKitTargets`): one file per
   * system that also holds the Kit's installer, for a person who does not have
   * the Kit; a native dialog picks the FOLDER, and `paths` = the files written
   * (`error` = why the Kit's installer could not be had, ready to show).
   */
  exportApp(
    slug: string,
    includeData: boolean,
    withKit?: WithKitTarget[],
  ): Promise<{
    ok: boolean;
    cancelled?: boolean;
    path?: string;
    bytes?: number;
    paths?: string[];
    error?: string;
  }>;
  /**
   * Where a running export "with the Kit" is, as a line to show ("Downloading
   * ... 40%"); an empty line when it ended.
   */
  onExportProgress(cb: (text: string) => void): () => void;
  /**
   * "New app": a new app of its own (`local-<id>`, its own menu + "Open with"
   * entries) started from the installed app `sourceSlug` as installed (its
   * original) or as it is now (its approved version + its data), named `name`;
   * it then opens in its own window.
   */
  newApp(
    sourceSlug: string,
    name: string,
    from: 'installed' | 'current',
  ): Promise<{ ok: boolean; slug: string }>;
}

export type ImportAppResult =
  // `restoreOf` = the file is the user's own backup of that app (its name) and
  // they chose to restore its data.
  | { ok: true; file: string; restoreOf?: string }
  | { ok: false; cancelled: true }
  | {
      ok: false;
      cancelled?: false;
      reason: 'other-kit' | 'unknown' | 'spawn';
      kitSlug?: string;
      file: string;
    };

/**
 * A system an export "with the Kit" is made for, in the website's names: `os` =
 * linux / win / macos, `arch` = x64 / arm64 / universal.
 */
export interface WithKitTarget {
  os: string;
  arch: string;
}

/**
 * A system the Export form offers, with its name in the user's language
 * ("Linux", "Windows", "Windows on ARM", "macOS").
 */
export interface WithKitChoice extends WithKitTarget {
  label: string;
}

/**
 * One installed app in the Kit-wide Apps list (Settings > Global > Apps).
 * `slug` is the on-disk appSlug; `name`/`version` come from its template
 * manifest; `copies` counts its malleable copies; `current` marks the app this
 * window is running (which cannot be opened again or removed); `starter` marks
 * the Kit's own starter app; `newApp` one made with "New app" (no file
 * installed it).
 */
export interface InstalledAppInfo {
  slug: string;
  name: string;
  version: string | null;
  copies: number;
  current: boolean;
  starter: boolean;
  newApp: boolean;
}

/**
 * One applied version in the change history (mirrors agent-git.ts
 * HistoryEntry + the star/name metadata merged in by main). `title` is the
 * milestone label main resolves for display: the AI change-summary once it
 * backfills, else the cheap placeholder the apply committed with (the AI title
 * is deferred off the apply path: main.ts backfillMilestoneTitle). `name` is
 * the user's optional custom name (overrides the title in the list when set);
 * `files` is the change count vs the previous version; `base` is true for the
 * synthesized "Original version" entry (the pristine pre-change baseline).
 */
export interface HistoryVersion {
  oid: string;
  title: string;
  timestamp: number;
  files: number;
  starred: boolean;
  name: string;
  base: boolean;
  /**
   * The "Official version X" row only: X. It brings the official version back
   * without the user's changes; never starred, renamed or undone.
   */
  official?: string;
  /**
   * The "Official version X" row only: the applied code is that version (the
   * copy's own number aside) - nothing to restore.
   */
  officialApplied?: boolean;
  /**
   * The base row of a copy of an official app only: its version as first
   * installed ('' when unreadable) - the shell names it "First installed
   * version" (else "Original version").
   */
  installedVersion?: string;
}

/**
 * One file changed between the applied baseline and HEAD (mirrors agent-git.ts
 * ChangedFile).
 */
export interface ChangedFile {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  /**
   * false = binary (no textual diff shown)
   */
  text: boolean;
}

/**
 * The app an assistant belongs to (launcher-sync.ts assistantAppIdentity): its
 * manifest name as one clean line ('' = none declared), its icon and its
 * titlebar glyph as data: URLs, each set only when the bytes really are a PNG /
 * SVG.
 */
export interface AssistantAppIdentity {
  name: string;
  icon: string | null;
  /**
   * The icon's inner shape alone (the app's assets/titlebar-glyph.png, white on
   * transparent, drawn for an 18 px box): the titlebar paints it in its text
   * color. null when the app has none (the titlebar then shows the icon).
   */
  glyph: string | null;
}

export type ApplyMode = 'hot' | 'manual';

/**
 * The app's runtime mode (runtime-mode.ts): 'prod' = stable-mode (built server,
 * the lean/hardened default), 'dev' = edit-mode (Vite dev + HMR, fast
 * state-preserving reshaping).
 */
export type RuntimeMode = 'prod' | 'dev';

export type TypeCheckMode = 'never' | 'ask' | 'automatic';

/**
 * The outcome of an Apply (restartApp), so a failed apply surfaces instead of
 * the panel silently re-showing Review + falsely logging "applied". On failure
 * `message` is a short cause and `detail` (may be empty) is the build error log
 * tail, fed into the chat by "Ask the assistant to fix it".
 * A dependency needed to COMPILE native code (node-gyp) at install and failed -
 * what the core found on this machine, so the panel can say what happened + the
 * options in the user's language.
 */
export interface NativeBuildFailure {
  packages: string[];
  platform: string;
  compiler: string | null;
  python: string | null;
  /**
   * Linux only (core src/app-build.ts): who compiled it, and the addons linked
   * against glibc.
   */
  toolchain?: 'bundled' | 'missing';
  glibcLinked?: { package: string; file: string; sonames: string[] }[];
}
/**
 * `restarted` (success only): the running app was relaunched to take the
 * change - 'identity' = its new name / icon (read once at startup), 'code' =
 * main-process code. Absent = updated in place.
 */
export type ApplyResult =
  | { ok: true; restarted?: 'identity' | 'code' }
  | {
      ok: false;
      message: string;
      detail?: string;
      nativeBuild?: NativeBuildFailure;
      /**
       * an edit landed while the Review panel was open - nothing applied
       */
      stale?: boolean;
    };

export interface ApplyState {
  /**
   * The mode the gate goes by: `chosen`, or 'manual' while `held`.
   */
  mode: ApplyMode;
  /**
   * The user's own setting (Settings > Malleability).
   */
  chosen: ApplyMode;
  /**
   * The setting is 'hot', and changes wait for Apply all the same: an agent
   * that had read text from outside made them (core outside-guard.ts). Ends
   * when the user applies or discards them.
   */
  held: boolean;
  /**
   * Manual mode only: the agent has written changes not yet applied (the
   * running backend is still on the last-approved code). Always false in hot
   * mode (edits apply at once).
   */
  pending: boolean;
  /**
   * A rough count of edit-batches since the last apply (for a subtle "(N)"
   * hint).
   */
  count: number;
  /**
   * True while an Apply/Restore is rebuilding + relaunching the app - the panel
   * disables the Review button meanwhile (a second Apply mid-rebuild would
   * race).
   */
  applying: boolean;
  /**
   * True while the terminal panel's coding agent (Claude Code / Codex) is
   * mid-turn, per its hooks - Review / Apply are inert meanwhile, as during the
   * Assistant's own turn (core agent-turn.ts).
   */
  terminalBusy: boolean;
}

/**
 * Why a file of a new official version could not be combined with the
 * user's changes on its own (official-update.ts ConflictKind).
 */
export type OfficialConflictKind =
  'text' | 'binary' | 'deleted-by-you' | 'deleted-by-update' | 'lockfile';

/**
 * A new official version waiting for the user's decision.
 */
export interface OfficialUpdateState {
  version: string | null;
  conflicts: { path: string; kind: OfficialConflictKind }[];
}

/**
 * What assist / choose did. Refused: `pending-edits` (changes wait for
 * review), `stale` (the app changed since - nothing to do), `busy` (the
 * assistant is working or an apply runs), `error`. `recorded`: the choices
 * left the app's code as it is, so the update was applied at once, without a
 * review - the words to show the user.
 */
export type OfficialUpdateResult =
  | { ok: true; recorded?: string }
  | { ok: false; reason: 'pending-edits' | 'stale' | 'busy' | 'error'; error?: string };

/**
 * What the Assistant needs to finish combining an update: the version, the
 * conflicted files, and the user's own changes (newest first), each with the
 * files it touched - a change dropped for the new version goes with all its
 * parts.
 */
export interface OfficialUpdateBrief {
  version: string | null;
  conflicts: { path: string; kind: OfficialConflictKind }[];
  changes: { title: string; files: string[] }[];
}

/**
 * A value of the app's data as shown to the user: a long text cut, a blob as
 * its size.
 */
export type DataCell = string | number | null;

/**
 * One row a data request changes. `before` is null for an added row, `after`
 * for a deleted one.
 */
export interface DataRowSample {
  kind: 'added' | 'changed' | 'deleted';
  before: DataCell[] | null;
  after: DataCell[] | null;
}

/**
 * What a data request does to one table (core data-change-runner.ts
 * TableEffect). `exact` false: a table without row ids - the numbers count
 * the writes, and there are no samples.
 */
export interface DataTableEffect {
  table: string;
  added: number;
  changed: number;
  deleted: number;
  exact: boolean;
  columns: string[];
  samples: DataRowSample[];
}

/**
 * What "Try it" found, on a copy of the data: the rows per table, or why the
 * request fails.
 */
export type DataTryResult = { ok: true; tables: DataTableEffect[] } | { ok: false; error: string };

/**
 * What a read request's query found, on a copy of the data: the rows the AI
 * gets if the user shares them, or why the query fails. `total` = the rows it
 * finds (null = more than the core counts); `cut` = why fewer are kept (the
 * row cap or the size cap); `textsCut` = a long text was cut.
 */
export type DataReadResult =
  | {
      ok: true;
      columns: string[];
      rows: DataCell[][];
      total: number | null;
      cut: 'rows' | 'bytes' | null;
      textsCut: boolean;
      /**
       * How many hidden tag characters were removed from the rows
       * (outside-text.ts): invisible to a person, plain letters to an AI.
       */
      hidden: number;
      /**
       * A row holds a text of the database (data-change-runner.ts): text a
       * stranger may have written.
       */
      hasText: boolean;
    }
  | { ok: false; error: string };

/**
 * A change an agent proposes, waiting for the user. `title` and `explanation`
 * are the AI's own words; `sql` is exactly what would run. `busy` = a try or
 * a run in progress.
 */
export interface DataChangePending {
  kind: 'change';
  id: string;
  title: string;
  explanation: string;
  sql: string;
  statements: number;
  /**
   * Who asks: "the assistant", "Claude Code"...
   */
  agent: string;
  askedAt: number;
  tried: DataTryResult | null;
  busy: 'try' | 'run' | null;
  /**
   * The user lets changes run without asking, and this one waits all the same:
   * its agent has read text a stranger may have written (outside-guard.ts).
   */
  guarded: boolean;
}

/**
 * Rows an agent asks to see, waiting for the user: the query runs on a copy
 * of the data when the user looks (`result`; `busy` = it runs), and the AI
 * gets those rows only if the user shares them. `title` and `explanation` are
 * the AI's own words; `sql` is the query exactly.
 */
export interface DataReadPending {
  kind: 'read';
  id: string;
  title: string;
  explanation: string;
  sql: string;
  /**
   * Who asks: "the assistant", "Claude Code"...
   */
  agent: string;
  askedAt: number;
  result: DataReadResult | null;
  busy: 'read' | null;
}

/**
 * The one data request waiting for the user.
 */
export type DataRequestPending = DataChangePending | DataReadPending;

/**
 * What the assistant gets of the app's data without asking the user
 * (data-access.ts): nothing, its read requests, or its read and its change
 * requests.
 */
export type DataAccessMode = 'ask' | 'read' | 'all';

/**
 * The last request that ran, while it can be undone (30 days, or until the
 * next one runs). `hidden` = the user closed its banner. `auto` = it ran
 * without asking the user (they allow it for this app); such requests form a
 * SERIES while the banner stays up: `count` of them (this one + `earlier`, the
 * oldest first), the first at `firstRanAt`, and the Undo takes them all back.
 */
export interface DataChangeDone {
  id: string;
  title: string;
  agent: string;
  ranAt: number;
  tables: DataTableEffect[];
  undoUntil: number;
  hidden: boolean;
  auto: boolean;
  count: number;
  firstRanAt: number;
  earlier: DataChangeEarlier[];
}

/**
 * An earlier request of a series (DataChangeDone).
 */
export interface DataChangeEarlier {
  title: string;
  agent: string;
  ranAt: number;
  tables: DataTableEffect[];
}

export interface DataRequestsState {
  pending: DataRequestPending | null;
  done: DataChangeDone | null;
}

/**
 * What an action on a data request did. Refused: `gone` (that request is no
 * longer the one waiting / the one to undo), `busy` (a try or a run is in
 * progress, or the app is being applied), `failed` (`error` = why; nothing
 * was changed).
 */
export type DataRequestActionResult =
  { ok: true } | { ok: false; reason: 'gone' | 'busy' | 'failed'; error?: string };

/**
 * The app-crash banner state: the app crashed / failed to start. `message` is
 * the plain-language reason; `canRestore` says whether a one-click roll back to
 * the last working version is available (false = the user must fix it via the
 * assistant / History).
 */
export interface RecoveryState {
  message: string;
  canRestore: boolean;
}

export type ContainmentLevelId = 'confined' | 'extended' | 'unconfined';

/**
 * Why a folder can't be shared with the assistant (containment.ts
 * grantProblem + 'missing' + 'data-dump': it holds a copy of an app's data,
 * a `tweakable-data/` folder).
 * One member per reason (not one whose reason is a union): TypeScript narrows
 * by dropping whole members, so the `if (pr.reason === 'missing') return ...`
 * chains in the panel (containment-text.ts) only narrow this way.
 */
export type SharedFolderProblem =
  | { reason: 'not-absolute' }
  | { reason: 'whole-drive' }
  | { reason: 'missing' }
  | { reason: 'data-dump' }
  | {
      reason: 'same' | 'inside' | 'contains';
      what: 'private-data' | 'installed-apps' | 'this-app' | 'linked-folder';
    };

/**
 * Why a folder can't be (or stay) a copy's linked folder
 * (linked-folder-actions.ts checkLinkedFolder).
 */
export type LinkedFolderProblem =
  | { reason: 'not-absolute' }
  | { reason: 'whole-drive' }
  | { reason: 'missing' }
  | { reason: 'not-writable' }
  | {
      reason: 'same' | 'inside' | 'contains';
      what:
        | 'private-data'
        | 'installed-apps'
        | 'this-app'
        | 'core-install'
        | 'shared-folder'
        | 'linked-folder';
    };
export type LinkedFolderCheck =
  { ok: true; path: string } | { ok: false; path: string; problem: LinkedFolderProblem };
export interface LinkedFolderSummary {
  exists: boolean;
  /**
   * already holds an app (its tweakable.json) - offer Import
   */
  holdsApp: boolean;
  /**
   * ...another app than this one: no Import
   */
  otherApp: { slug: string; name: string | null } | null;
  /**
   * nothing but VCS metadata / OS clutter
   */
  empty: boolean;
}
export interface LinkedFolderState {
  linked: boolean;
  folder: string;
  folderMissing: boolean;
  exportOnApply: boolean;
  offerCommit: boolean;
  isGit: boolean;
  lastExportAt: number | null;
  upToDate: boolean;
  firstExport: boolean;
  status: 'idle' | 'exporting' | 'ok' | 'conflict' | 'error';
  conflicts: string[];
  conflictCount: number;
  problem: LinkedFolderProblem | null;
  error: string;
  written: number;
  deleted: number;
  pending: boolean;
  /**
   * Tweakable Pro unlocks the linked folder + "Commit and push"; without it
   * nothing is exported or committed (the link and the folder stay as they
   * are).
   */
  pro: boolean;
  /**
   * Pro "Commit the data too": the option, whether the app has a data.db to
   * save (else greyed), last write.
   */
  commitData: boolean;
  hasDataDb: boolean;
  dataWrittenAt: number | null;
  /**
   * the tables the data leaves out (tweakable.json dataDump.skipTables)
   */
  dataSkipTables: string[];
}
/**
 * The folder's `tweakable-data/` after it was brought in line with the option:
 * what happened, its sizes and the size guard (warn above 50 MB per file,
 * refuse above 100 MB), or why it could not be written.
 */
export interface LinkedDataView {
  /**
   * 'foreign' = the folder holds another computer's data (after a pull): left
   * as it is until Import asks.
   */
  action: 'written' | 'unchanged' | 'removed' | 'none' | 'no-db' | 'foreign' | 'error';
  total: number | null;
  largest: { file: string; bytes: number } | null;
  verdict: 'ok' | 'warn' | 'refuse';
  /**
   * the size limit behind a 'warn' / 'refuse'
   */
  limit?: 'file' | 'total' | null;
  /**
   * the tables left out of the dump (the app downloads / rebuilds them itself)
   */
  skipped?: string[];
  /**
   * their (empty) files, relative to the folder, e.g.
   * "tweakable-data/tables/messages.sql"
   */
  skippedFiles?: string[];
  error?: string;
  /**
   * "Write data now" in a Git folder: the dump's files an ignore rule hides
   * (rule = "<pattern>" (<file>:<line>)).
   */
  ignored?: { path: string; rule: string }[];
}
export type LinkedFolderImportResult =
  | {
      ok: true;
      written: number;
      deleted: number;
      skipped: number;
      /**
       * The folder's data: goes in with the Apply / swapped in now (safety
       * export named) / kept / swap failed.
       */
      data?: 'staged' | 'replaced' | 'kept' | 'failed';
      safetyExport?: string;
    }
  | {
      ok: false;
      reason:
        | 'data-error' // the folder's data could not be restored: nothing was imported
        | 'not-linked'
        | 'blocked'
        | 'busy'
        | 'pending'
        | 'not-an-app'
        | 'too-many-files'
        | 'other-app'
        | 'vcs-busy'
        | 'conflict-markers'
        | 'refused'
        | 'error';
      problem?: LinkedFolderProblem;
      error?: string;
      /**
       * 'other-app'
       */
      otherApp?: { slug: string; name: string | null };
      /**
       * 'vcs-busy'
       */
      operation?: 'merge' | 'rebase' | 'cherry-pick' | 'revert';
      /**
       * 'conflict-markers'
       */
      files?: string[];
    };
/**
 * What Import would bring in from the linked folder (linked-folder-actions.ts
 * linkedFolderIncoming): `both` = the app changed that file too (the folder's
 * version replaces it); `refused` = Import can't run on the folder as it is.
 */
export interface LinkedFolderIncoming {
  files: { path: string; kind: 'added' | 'modified' | 'deleted'; both: boolean }[];
  refused: Extract<LinkedFolderImportResult, { ok: false }> | null;
  /**
   * The folder's tweakable-data/ when it differs from what this app last wrote
   * / took / declined, else null.
   */
  data: IncomingData | null;
}
export interface IncomingData {
  hash: string;
  savedAt: string | null;
  machine: string | null;
  appVersion: string | null;
  /**
   * data-only, from code with migrations this app lacks: it can't go in
   */
  newer: boolean;
  /**
   * the preselected answer (replace = an app never used here)
   */
  suggested: 'replace' | 'keep';
  problem: 'newer-format' | 'unreadable' | null;
}
/**
 * "Open in terminal" (open-terminal.ts OpenTerminalResult, plus 'missing': no
 * linked folder).
 */
export type OpenTerminalResult =
  | { ok: true; name: string }
  | { ok: false; reason: 'no-terminal' }
  | { ok: false; reason: 'invalid' }
  | { ok: false; reason: 'missing' }
  | { ok: false; reason: 'not-found'; program: string }
  | { ok: false; reason: 'failed'; name: string; error: string };

/**
 * The linked folder as a Git repository (linked-git.ts,
 * linked-folder-actions.ts linkedGitView / linkedGitRun).
 */
export type LinkedGitInfo =
  | {
      ok: false;
      reason: 'no-git' | 'not-a-repo' | 'not-repo-top' | 'error';
      top?: string;
      error?: string;
    }
  | {
      ok: true;
      status: {
        initial: boolean;
        branch: string | null;
        upstream: string | null;
        ahead: number | null;
        behind: number | null;
        files: {
          path: string;
          kind: 'added' | 'modified' | 'deleted' | 'renamed';
          from?: string;
        }[];
        unmerged: boolean;
      };
      inProgress: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | null;
      remote: string | null;
      remoteUrl: string | null;
      pushRef: string | null;
      identity: { name: string; email: string } | null;
    };
export type LinkedGitView =
  | { ok: false; reason: 'not-linked' | 'refused'; problem?: LinkedFolderProblem }
  | {
      ok: true;
      /**
       * this app's name (its manifest), for the dialog's "This app" tile
       */
      appName: string | null;
      ready: boolean;
      git: LinkedGitInfo;
      message: string;
      count: number;
      origin: string | null;
      savedSignIn: { username: string } | null;
      vaultEncrypted: boolean;
      /**
       * What Import would bring in from the folder (null = can't tell), and
       * whether unreviewed changes in this app make Import wait.
       */
      incoming: LinkedFolderIncoming | null;
      pending: boolean;
      /**
       * the folder side: a stopped export's conflict, automatic updates, ...
       */
      linked: LinkedFolderState;
      /**
       * "Commit the data too" (null = off with nothing to remove)
       */
      data: LinkedDataView | null;
    };
export interface LinkedGitResult {
  refused?: 'not-linked' | 'missing' | 'not-ready' | 'no-git';
  /**
   * mode 'pull': a merge with the user's own git, never a rebase or anything
   * forced ('conflict' = a merge left for their Git tool, 'local-changes' =
   * uncommitted edits the pull would overwrite).
   */
  pull?:
    | { ok: true; upToDate: boolean }
    | {
        ok: false;
        reason: 'no-remote' | 'detached' | 'conflict' | 'local-changes' | 'auth' | 'error';
        error?: string;
        origin?: string | null;
        refusedCredential?: boolean;
      };
  commit:
    | { ok: true; oid: string }
    | { ok: false; reason: 'nothing' | 'empty-message' | 'error'; error?: string }
    | null;
  push:
    | { ok: true; remote: string; branch: string; upToDate: boolean }
    | {
        ok: false;
        reason: 'no-remote' | 'detached' | 'behind' | 'auth' | 'error';
        error?: string;
        origin?: string | null;
        refusedCredential?: boolean;
      }
    | null;
  savedSignIn?: boolean;
  forgotSignIn?: boolean;
  /**
   * the data written just before the commit
   */
  data?: LinkedDataView | null;
}
export type SharedFolderCheck =
  { ok: true; path: string } | { ok: false; path: string; problem: SharedFolderProblem };

export interface EnforcementInfo {
  ready: boolean;
  kind: 'ok' | 'info' | 'danger';
  mechanism: string;
  /**
   * core sandbox.ts EnforcementStatus: the shell words each state in the user's
   * language.
   */
  state: 'unconfined' | 'files-only' | 'ok' | 'unavailable';
  abi?: number;
  netAbi?: number;
  problem?:
    | 'no-cage-os'
    | 'no-prebuilt-arch'
    | 'helper-not-built'
    | 'kernel-unsupported'
    | 'sandbox-exec-missing'
    | 'appcontainer-failed';
}

export interface ContainmentInfo {
  level: ContainmentLevelId;
  activeLevel: ContainmentLevelId;
  networkAllowAll: boolean;
  activeNetworkAllowAll: boolean;
  /**
   * the SAVED per-host allow-list (applies on restart)
   */
  extraHosts: string[];
  /**
   * what the egress broker enforces this session
   */
  activeExtraHosts: string[];
  /**
   * The READ-ONLY shared folders (Extended): the SAVED list (applies on
   * restart), each with why it would be skipped (null = usable), and what the
   * cage + the file tools allow this session.
   */
  sharedFolders: { path: string; problem: SharedFolderProblem | null }[];
  activeSharedFolders: string[];
  /**
   * Whether Tweakable Pro unlocks the Extended level here (core pro-features.ts
   * `sharedFolders`); without it a saved Extended runs as Confined.
   */
  extendedPro: boolean;
  /**
   * The levels, in display order (the shell words them: containment-text.ts).
   */
  levels: ContainmentLevelId[];
  enforcement: EnforcementInfo;
  scope: { read: string[]; write: string[]; hosts: string[]; unconfined: boolean };
  net: NetConfinementInfo;
}

/**
 * The network-confinement picture for the `run` tool
 * (sandbox.resolveRunNetMode). On a kernel too old to confine the agent's
 * network (Landlock ABI < 4) the user owns a choice: keep the agent with NO
 * network (safe default), or approve UNCONFINED network. Drives the warning
 * pill.
 */
export type RunNetMode = 'broker' | 'none' | 'open' | 'refuse';
/**
 * The coding-agent CLI the terminal panel runs: Anthropic's Claude Code,
 * OpenAI's Codex, xAI's Grok Build, Google's Antigravity or Mistral's Vibe.
 */
export type TerminalAgent = 'claude-code' | 'codex' | 'grok-build' | 'antigravity' | 'vibe';
/**
 * A terminal agent's private copy + its version state (Claude Code: Anthropic's
 * stable channel; Codex: the newest release out for a week - each version
 * tested in the sandbox before use).
 */
export interface AgentCliStatus {
  /**
   * offered here (Codex: Linux + macOS)
   */
  supported: boolean;
  installed: boolean;
  /**
   * the version a start uses
   */
  version: string;
  /**
   * the core's known-good version (first install + fallback)
   */
  pinned: string;
  /**
   * kept for a rollback
   */
  previous: string | null;
  /**
   * the channel's version at the last check
   */
  latestStable: string | null;
  lastCheckAt: string | null;
  lastCheckError: string | null;
  /**
   * The last version tested before use (a failure of the version in use is
   * stale: never shown).
   */
  lastTest: { version: string; ok: boolean; at: string; detail: string } | null;
  /**
   * that version failed its test: skipped for good (a failed download is
   * retried)
   */
  lastTestSkipped: boolean;
  updating: boolean;
  autoUpdates: boolean;
}
/**
 * One model of Codex's own catalog (codex.ts CodexModelInfo): its -m id,
 * display name, description, and the reasoning levels it supports (in the
 * Effort scale's order) + its default among them.
 */
export interface CodexModelInfo {
  id: string;
  name: string;
  description: string;
  efforts: ('low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra')[];
  defaultEffort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | null;
}
/**
 * Grok's own model list (grok.ts GrokModels, from a caged `grok models`): the
 * -m ids in Grok's order and its default; `signedIn` false = the built-in list
 * Grok shows signed out (not the plan's).
 */
export interface GrokModelsInfo {
  signedIn: boolean;
  models: string[];
  defaultModel: string | null;
}
/**
 * One model of Antigravity's own list (antigravity.ts AntigravityModel, from a
 * caged `agy models`): its --model id and Google's name for it. The list is
 * the signed-in account's.
 */
export interface AntigravityModelInfo {
  id: string;
  label: string;
}
export interface NetConfinementInfo {
  /**
   * machine confines network to the broker (ABI>=4 / mac / win) - no warning
   */
  confinable: boolean;
  mode: RunNetMode;
  /**
   * per-app: user approved UNCONFINED network on an unconfinable kernel
   */
  approved: boolean;
  /**
   * the safe "no network" default is available (unprivileged userns)
   */
  canOfferNoNetwork: boolean;
  /**
   * outbound UDP is actually blocked for a confined run (false = it leaks)
   */
  udpContained: boolean;
  /**
   * the same for Claude Code in the terminal (its own empty netns)
   */
  agentCliUdpContained: boolean;
  /**
   * the user's unix sockets are out of the cage's reach (Linux ABI >= 9)
   */
  localSocketsContained: boolean;
  mechanism: string;
  abi: number | null;
}

export interface EgressInfo {
  running: boolean;
  address?: { host: string; port: number };
  /**
   * The list in force right now (the narrower one while `held`).
   */
  hosts?: string[];
  unconfined?: boolean;
  /**
   * "Allow all network requests" is on, and suspended while an agent holds
   * the user's data (core outside-guard.ts).
   */
  held?: boolean;
}

/**
 * What an agent has read that the outside-text guard cares about
 * (outside-text.ts): `text` = text someone other than the user may have
 * written (it can steer the AI): nothing may then run unattended. `data` = the
 * user's own data (it must not leave): the network stays on its list of hosts.
 */
export interface OutsideRead {
  text: boolean;
  data: boolean;
}

/**
 * The guard's state (core outside-guard.ts): what the agents hold, and what
 * is held back meanwhile.
 */
export interface OutsideGuardState {
  /**
   * The built-in Assistant, as of its last turn; the terminal agent's session.
   */
  assistant: OutsideRead;
  terminal: OutsideRead;
  /**
   * The apply mode is "hot", and changes wait for Apply all the same.
   */
  hotHeld: boolean;
  /**
   * The user lets data changes run without asking, and an agent that holds
   * outside text is asked all the same.
   */
  changesHeld: boolean;
  /**
   * "Allow all network requests" is on, and suspended.
   */
  networkHeld: boolean;
}

/**
 * Trial / Tweakable Pro licensing status for Settings > License.
 */
export type LicenseItemState = 'unlocked-free' | 'unlocked-serial' | 'trial' | 'expired';
export interface LicenseItemStatus {
  itemType: 'kit' | 'app';
  itemSlug: string;
  /**
   * human display name for the row (falls back to the slug)
   */
  itemName: string;
  major: number;
  paid: boolean;
  /**
   * The day this paid item's major first shipped (a Pro license whose updates
   * end before it cannot unlock it).
   */
  proSince?: string;
  state: LicenseItemState;
  trialDaysLeft?: number;
  /**
   * 'expired' only because the computer's clock is set back: the trial is on
   * hold, not used up.
   */
  clockBehind?: boolean;
}
/**
 * The machine's Tweakable Pro license (the serial with the latest window;
 * renewals stack).
 */
export interface LicensePro {
  registeredName: string;
  /**
   * The last day of included new things: what shipped on or before it is
   * unlocked for good.
   */
  updatesUntil: string;
  features: { feature: string; since: string; unlocked: boolean }[];
}
/**
 * A one-glance summary for the titlebar pills (Assistant + App).
 */
export interface LicenseBadge {
  kind: 'none' | 'trial' | 'registered' | 'expired';
  trialDaysLeft?: number;
}
export interface LicenseInfo {
  /**
   * False for a free Kit + free app (no trial to show; Pro can still be entered
   * for the Pro features).
   */
  gated: boolean;
  /**
   * Whether the app would be allowed to launch right now (false only when a
   * paid item's trial expired).
   */
  allowed: boolean;
  serialCount: number;
  items: LicenseItemStatus[];
  badge: LicenseBadge;
  /**
   * The machine's Tweakable Pro license, or null when none is registered.
   */
  pro: LicensePro | null;
  /**
   * EVERY registered (not revoked) license, the latest window first.
   */
  licenses: { registeredName: string; updatesUntil: string }[];
  /**
   * The licenses tweakable.app revoked (they unlock nothing): who each was
   * registered to + the day.
   */
  revoked: { registeredName: string; since: string }[];
}
/**
 * The result of entering a serial: `ok` = it verified + was stored; `matched` =
 * every paid item of this launch is now unlocked (false = one shipped after the
 * license's included updates ended); `reason` explains an `ok:false` (a serial
 * that did not verify, 'nameless' = it carries no licensee name, or 'revoked' =
 * tweakable.app revoked it).
 */
export interface LicenseEnterResult {
  ok: boolean;
  matched: boolean;
  reason?: string;
  info: LicenseInfo;
}

export interface AssistantChunkMessage {
  runId: string;
  chunk?: unknown;
  done?: boolean;
  error?: string;
}

/**
 * How the Anthropic provider is used: our assistant with an API key, or
 * 'claude-code' = Anthropic's Claude Code in the assistant's terminal instead
 * of the chat. With the OpenAI provider: an API key, or 'codex' = OpenAI's
 * Codex in the terminal the same way; with xAI: an API key, or 'grok-build' =
 * xAI's Grok Build in the terminal; with Google: a Gemini API key, or
 * 'antigravity' = Google's Antigravity in the terminal; with Mistral: an API
 * key, or 'vibe' = Mistral's Vibe in the terminal.
 */
export type AiBilling = 'key' | 'claude-code' | 'codex' | 'grok-build' | 'antigravity' | 'vibe';
export type ClaudePermissionMode = 'acceptEdits' | 'auto' | 'ask' | 'bypass';

export interface AssistantPublicConfig {
  billing: AiBilling;
  /**
   * Whether Tweakable Pro unlocks the `ai` Pro feature on this machine (core
   * src/ai-pro.ts): every provider but OpenAI, Anthropic and Google.
   */
  aiPro: boolean;
  /**
   * Where the Claude Code terminal stands on this machine (core src/ai-pro.ts):
   * unlocked by Pro, in its free trial, or over.
   */
  claudeCode: ProTrialAccess;
  /**
   * Active AI provider id: 'anthropic', 'openai', 'google', 'ollama',
   * 'openrouter', 'openai-compatible', ... (model-factory.ts
   * BUILDABLE_PROVIDERS).
   */
  provider: string;
  model: string;
  /**
   * Base URL for the custom 'openai-compatible' provider (empty for the
   * others - they use presets).
   */
  baseURL: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  /**
   * The permission mode the Claude Code terminal starts in (claude-code.ts
   * CLAUDE_PERMISSION_MODES).
   */
  claudePermissionMode: ClaudePermissionMode;
  /**
   * The user's technical level (how the assistant talks to them; 'standard'
   * when never chosen), and whether they ever picked one - the panel asks once
   * when not.
   */
  techLevel: 'beginner' | 'standard' | 'developer' | 'developer-details';
  techLevelChosen: boolean;
  /**
   * Whether the ACTIVE provider has a key saved (Anthropic key, or the
   * provider's own key slot).
   */
  hasKey: boolean;
  /**
   * Whether the user ever chose an AI: when not, the panel shows its "Connect
   * an AI" screen.
   */
  aiChosen: boolean;
  /**
   * Whether the model list can be fetched now (there is no hardcoded catalog):
   * 'ready' -> the panel shows the "List models" link; 'key' -> show a message
   * to save an API key first; 'url' -> a message to set the custom endpoint's
   * base URL.
   */
  modelListHint: 'ready' | 'key' | 'url';
  enterSend: boolean;
  uploadMaxMB: number;
  keepUploads: boolean;
  /**
   * Remembered composer height in px (message list vs input split). Clamped
   * shell-side.
   */
  composeH: number;
  settingsNavW: number;
  /**
   * How many sent messages the composer remembers for up-arrow recall (0
   * disables). 0-1000.
   */
  chatHistoryMax: number;
  /**
   * The configured web_fetch User-Agent override (empty = use the default
   * below), and the built-in browser-like default shown as the field's
   * placeholder.
   */
  webFetchUA: string;
  webFetchUADefault: string;
}

/**
 * One conversation's metadata in the history list (no messages - those load on
 * open).
 */
export interface ConversationMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}
/**
 * A full conversation, as returned by getConversation (messages rehydrated from
 * kept files).
 */
export interface ConversationFull extends ConversationMeta {
  appId: string;
  messages: unknown[];
}

export interface AssistantShortcutState {
  enabled: boolean;
  accelerator: string;
  defaultAccelerator: string;
  registered: boolean;
  /**
   * Another open app of this Kit holds it (shortcut-holder.ts): normal, the key
   * opens THAT app's assistant - not a conflict with another program.
   */
  heldElsewhere: boolean;
  /**
   * Linux under Wayland, when the desktop can hold the key itself
   * (system-shortcut.ts), as the core holding the shortcut sees it: 'shared' =
   * that core's own grab, which the desktop did not confirm (the key may also
   * act in the program in front); 'pending' = the desktop is answering, maybe
   * asking the user; 'ok' = the desktop holds it; 'unset' = the desktop knows
   * it, with no key. `key` = the key as the desktop writes it ('' when it does
   * not say). null = the desktop has no part in it (the core's own exclusive
   * grab, another OS, a portal that cannot be used).
   */
  system: {
    status: 'shared' | 'pending' | 'ok' | 'unset';
    key: string;
    canConfigure: boolean;
  } | null;
  /**
   * Linux under Wayland, when the desktop CANNOT hold the key (no usable
   * portal): the core holding the shortcut keeps its own grab, and the key may
   * not work while another program is in front. False when no core holds it.
   */
  waylandFallback: boolean;
  platform: string;
  error?: 'invalid';
}

/**
 * A change to the assistant config (only the fields given change; `key` saves
 * the active provider's key).
 */
export interface AssistantConfigPatch {
  billing?: AiBilling;
  provider?: string;
  model?: string;
  baseURL?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  claudePermissionMode?: ClaudePermissionMode;
  techLevel?: 'beginner' | 'standard' | 'developer' | 'developer-details';
  key?: string;
  enterSend?: boolean;
  uploadMaxMB?: number;
  keepUploads?: boolean;
  composeH?: number;
  settingsNavW?: number;
  chatHistoryMax?: number;
  webFetchUA?: string;
}

/**
 * The assistant bridge: the panel's window to the AI SDK core running in main.
 * A chat run is fire-and-forget (`startChat`); its UI-message chunks arrive
 * through onChunk keyed by the caller's run id, and the panel's IPC transport
 * (shell/src/transport.ts) reassembles them into a stream for @ai-sdk/svelte's
 * Chat. Config + sign-in round-trip via invoke.
 */
export interface AssistantBridge {
  /**
   * `conversationId` lets the core stage this run's attachments into that
   * conversation's folder.
   */
  startChat(runId: string, messages: unknown, conversationId?: string): void;
  abort(runId: string): void;
  onChunk(cb: (msg: AssistantChunkMessage) => void): () => void;
  getConfig(): Promise<AssistantPublicConfig>;
  setConfig(patch: AssistantConfigPatch): Promise<AssistantPublicConfig>;
  /**
   * The global summon shortcut (Settings > Assistant; assistant-window.ts
   * assistantShortcutState): read it, change it, and release it while the panel
   * records a new one. `registered` = THIS core holds it now; `error:
   * 'invalid'` = the accelerator sent was not a usable shortcut (nothing
   * changed).
   */
  shortcut: {
    get(): Promise<AssistantShortcutState>;
    set(patch: { enabled?: boolean; accelerator?: string }): Promise<AssistantShortcutState>;
    recording(on: boolean): Promise<AssistantShortcutState>;
    /**
     * "Confirm with the system" (`system.status` 'shared'): the desktop is
     * asked to hold the key, in a dialog of its own. Its answer comes through
     * onChanged.
     */
    confirm(): Promise<AssistantShortcutState>;
    /**
     * Open the system's keyboard settings on the shortcut
     * (`system.canConfigure`).
     */
    configure(): Promise<void>;
    /**
     * Another core changed the setting, this core took the shortcut over, or
     * the desktop answered: re-read it. Returns an unsubscribe.
     */
    onChanged(cb: () => void): () => void;
  };
  /**
   * Is the AI ready to run a chat (a provider + model + a working key or
   * subscription)? Checked on open + after any AI-config change to drive the
   * "configure the AI first" banner. `reason` is a short plain-language
   * (Markdown) message pointing at Settings > AI when not ready.
   */
  checkAiReady(): Promise<{ ready: boolean; reason: string }>;
  /**
   * Tell the core whether an AI is connected (a chat AI that works, or a
   * terminal agent chosen): it passes it on to the app, whose "Connect an AI"
   * links follow it. Sent whenever it changes.
   */
  reportAiConnected(connected: boolean): void;
  /**
   * Live model discovery for the active provider's endpoint (GET /v1/models).
   * Empty list for Anthropic; an error string when the endpoint can't be
   * reached or isn't configured yet.
   */
  listModels(): Promise<{ ok: true; models: string[] } | { ok: false; error: string }>;
  /**
   * Verify the active provider config works via a minimal real model call. { ok
   * } or an error string.
   */
  testConnection(): Promise<{ ok: boolean; error?: string }>;
  /**
   * The "Connect an AI" screen: test a pasted key on a real tiny call, save it
   * only if it works.
   */
  connectKey(
    provider: 'anthropic' | 'google',
    key: string,
  ): Promise<{ ok: boolean; error?: string }>;
  /**
   * Open a known web page in the browser, by name (core web-links.ts).
   */
  openWeb(
    id: 'claude-keys' | 'claude-plans' | 'gemini-keys' | 'pro' | 'quick-start',
  ): Promise<boolean>;
  getInstructions(): Promise<AssistantInstructions>;
  setInstructions(content: string): Promise<AssistantInstructions>;
  /**
   * Chat history (conversations.ts).
   */
  listConversations(): Promise<ConversationMeta[]>;
  getConversation(id: string): Promise<ConversationFull | null>;
  saveConversation(conv: {
    id: string;
    title: string;
    messages: unknown;
  }): Promise<{ ok: boolean }>;
  renameConversation(id: string, title: string): Promise<{ ok: boolean }>;
  deleteConversation(id: string): Promise<{ ok: boolean }>;
  deleteAllConversations(): Promise<{ ok: boolean }>;
  /**
   * Composer up-arrow recall (compose-history.ts): the messages the user has
   * sent to this app, newest-first.
   */
  composeHistory(): Promise<string[]>;
  addComposeMessage(body: string): Promise<{ ok: boolean }>;
  revealUploads(): Promise<{ ok: boolean }>;
}

export interface AssistantInstructions {
  /**
   * The immutable built-in instructions shipped with the core (read-only in the
   * UI).
   */
  builtIn: string;
  /**
   * This app's editable AGENTS.md (empty string if the app has none yet).
   */
  app: string;
  /**
   * The file differs from what the assistant is told: a change (the
   * assistant's own, an import) that waits to be applied. The assistant gets
   * the applied version, or what the user last saved here
   * (app-instructions.ts effectiveAppInstructions).
   */
  waiting: boolean;
}
