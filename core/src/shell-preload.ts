// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// shell-preload.ts - the bridge for the core-owned ASSISTANT WINDOW (the app
// runs in its own Electron process with its own preload; the license window has
// license-preload.ts). It exposes the core's privileged actions - Apply,
// containment, the review/apply gate - which the app itself must never reach.
// contextIsolation is on; only these named calls cross over.
// The contract (every call, its types, what it does) is shell-bridge.ts: both
// objects below are checked against it, which also types their parameters.
//==============================================================================

import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import type { AssistantBridge, ShellBridge } from './shell-bridge';

/**
 * Subscribe `cb` to a push from main on `channel`; returns the unsubscribe.
 */
function listen<A extends unknown[]>(channel: string, cb: (...args: A) => void): () => void {
  const listener = (_e: IpcRendererEvent, ...args: unknown[]) => {
    cb(...(args as A));
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('shell', {
  platform: process.platform,
  arch: process.arch,
  hideAssistant: () => ipcRenderer.invoke('shell:hide-assistant'),
  onFocusComposer: (cb) => listen('shell:focus-composer', () => cb()),

  // The app: apply, checks + tests, restarts, DevTools.
  restartApp: (reviewedHead, level) => ipcRenderer.invoke('shell:restart-app', reviewedHead, level),
  checkApp: () => ipcRenderer.invoke('shell:check-app'),
  appCheckable: () => ipcRenderer.invoke('shell:app-checkable'),
  testApp: () => ipcRenderer.invoke('shell:test-app'),
  appTestable: () => ipcRenderer.invoke('shell:app-testable'),
  fullRestartApp: () => ipcRenderer.invoke('shell:full-restart-app'),
  copyText: (text) => ipcRenderer.invoke('shell:copy-text', text),
  toggleAppDevTools: () => ipcRenderer.invoke('shell:toggle-app-devtools'),
  appScreenshot: () => ipcRenderer.invoke('shell:app-screenshot'),
  discardAppScreenshot: () => ipcRenderer.invoke('shell:app-screenshot-discard'),

  // The terminal + its two coding agents.
  terminal: {
    available: () => ipcRenderer.invoke('shell:terminal-available'),
    start: (cols, rows, agent, opts) =>
      ipcRenderer.invoke('shell:terminal-start', cols, rows, agent, opts),
    input: (data) => ipcRenderer.send('shell:terminal-input', data),
    handoff: (text, title) => ipcRenderer.invoke('shell:terminal-handoff', text, title),
    paste: () => ipcRenderer.invoke('shell:terminal-paste'),
    attachScreenshot: () => ipcRenderer.invoke('shell:terminal-attach-screenshot'),
    attachFiles: (files) =>
      ipcRenderer.invoke(
        'shell:terminal-attach-files',
        files.map((f) => webUtils.getPathForFile(f)).filter(Boolean),
      ),
    resize: (cols, rows) => ipcRenderer.send('shell:terminal-resize', cols, rows),
    stop: () => ipcRenderer.invoke('shell:terminal-stop'),
    onData: (cb) => listen('shell:terminal-data', cb),
    onExit: (cb) => listen('shell:terminal-exit', cb),
    onReady: (cb) => listen('shell:terminal-ready', cb),
  },
  claudeCode: {
    status: () => ipcRenderer.invoke('shell:claude-code-status'),
    checkUpdate: () => ipcRenderer.invoke('shell:claude-code-check-update'),
    rollback: () => ipcRenderer.invoke('shell:claude-code-rollback'),
    adminStatus: () => ipcRenderer.invoke('shell:claude-code-admin-status'),
    adminGrant: () => ipcRenderer.invoke('shell:claude-code-admin-grant'),
    onChanged: (cb) => listen('shell:claude-code-changed', () => cb()),
    install: () => ipcRenderer.invoke('shell:claude-code-install'),
    onInstallOutput: (cb) => listen('shell:claude-code-install-output', cb),
  },
  codex: {
    status: () => ipcRenderer.invoke('shell:codex-status'),
    models: () => ipcRenderer.invoke('shell:codex-models'),
    checkUpdate: () => ipcRenderer.invoke('shell:codex-check-update'),
    rollback: () => ipcRenderer.invoke('shell:codex-rollback'),
    onChanged: (cb) => listen('shell:codex-changed', () => cb()),
    install: () => ipcRenderer.invoke('shell:codex-install'),
    onInstallOutput: (cb) => listen('shell:codex-install-output', cb),
  },
  grokBuild: {
    status: () => ipcRenderer.invoke('shell:grok-build-status'),
    models: () => ipcRenderer.invoke('shell:grok-build-models'),
    checkUpdate: () => ipcRenderer.invoke('shell:grok-build-check-update'),
    rollback: () => ipcRenderer.invoke('shell:grok-build-rollback'),
    onChanged: (cb) => listen('shell:grok-build-changed', () => cb()),
    install: () => ipcRenderer.invoke('shell:grok-build-install'),
    onInstallOutput: (cb) => listen('shell:grok-build-install-output', cb),
  },
  antigravity: {
    status: () => ipcRenderer.invoke('shell:antigravity-status'),
    models: () => ipcRenderer.invoke('shell:antigravity-models'),
    checkUpdate: () => ipcRenderer.invoke('shell:antigravity-check-update'),
    rollback: () => ipcRenderer.invoke('shell:antigravity-rollback'),
    onChanged: (cb) => listen('shell:antigravity-changed', () => cb()),
    install: () => ipcRenderer.invoke('shell:antigravity-install'),
    onInstallOutput: (cb) => listen('shell:antigravity-install-output', cb),
  },

  // The assistant window: theme, language, window controls, pin, zoom, toolbar
  // buttons.
  getAssistantTheme: () => ipcRenderer.invoke('shell:get-assistant-theme'),
  setAssistantTheme: (theme) => ipcRenderer.invoke('shell:set-assistant-theme', theme),
  getAssistantLang: () => ipcRenderer.invoke('shell:get-assistant-lang'),
  setAssistantLang: (lang) => ipcRenderer.invoke('shell:set-assistant-lang', lang),
  winMinimize: () => ipcRenderer.invoke('shell:win-minimize'),
  winToggleMaximize: () => ipcRenderer.invoke('shell:win-toggle-maximize'),
  winIsMaximized: () => ipcRenderer.invoke('shell:win-is-maximized'),
  onMaximized: (cb) => listen('shell:maximized', (maximized: unknown) => cb(Boolean(maximized))),
  onAssistantVisible: (cb) =>
    listen('shell:assistant-visible', (visible: unknown) => cb(Boolean(visible))),
  getAssistantPinned: () => ipcRenderer.invoke('shell:get-assistant-pinned'),
  setAssistantPinned: (pinned) => ipcRenderer.invoke('shell:set-assistant-pinned', pinned),
  getAppIdentity: () => ipcRenderer.invoke('shell:get-app-identity'),
  onAppIdentity: (cb) => listen('shell:app-identity', cb),
  getAssistantZoom: () => ipcRenderer.invoke('shell:get-assistant-zoom'),
  setAssistantZoom: (factor) => ipcRenderer.invoke('shell:set-assistant-zoom', factor),
  getAssistantZoomControl: () => ipcRenderer.invoke('shell:get-assistant-zoom-control'),
  setAssistantZoomControl: (visible) =>
    ipcRenderer.invoke('shell:set-assistant-zoom-control', visible),
  getAssistantDevToolsButton: () => ipcRenderer.invoke('shell:get-assistant-devtools-button'),
  setAssistantDevToolsButton: (visible) =>
    ipcRenderer.invoke('shell:set-assistant-devtools-button', visible),

  // Containment, network, licensing.
  getContainment: () => ipcRenderer.invoke('containment:get'),
  setContainment: (level) => ipcRenderer.invoke('containment:set', level),
  setContainmentNetwork: (allow) => ipcRenderer.invoke('containment:set-network', allow),
  setContainmentHosts: (hosts) => ipcRenderer.invoke('containment:set-hosts', hosts),
  pickSharedFolder: () => ipcRenderer.invoke('containment:pick-folder'),
  setSharedFolders: (folders) => ipcRenderer.invoke('containment:set-shared-folders', folders),
  applyContainmentRestart: () => ipcRenderer.invoke('containment:apply-restart'),
  getLicensing: () => ipcRenderer.invoke('licensing:get'),
  enterSerial: (token) => ipcRenderer.invoke('licensing:enter', token),
  onLicensing: (cb) => listen('licensing:changed', cb),
  setNetApproval: (approved) => ipcRenderer.invoke('containment:set-net-approval', approved),
  onNetConfinement: (cb) => listen('shell:net-confinement', cb),
  getEgress: () => ipcRenderer.invoke('egress:get'),

  // The linked folder + Commit and push.
  getLinkedFolder: () => ipcRenderer.invoke('linked-folder:get'),
  pickLinkedFolder: () => ipcRenderer.invoke('linked-folder:pick'),
  linkFolder: (folder, then) => ipcRenderer.invoke('linked-folder:link', folder, then),
  unlinkFolder: () => ipcRenderer.invoke('linked-folder:unlink'),
  setLinkedFolderExportOnApply: (on) => ipcRenderer.invoke('linked-folder:set-export-on-apply', on),
  setLinkedFolderOfferCommit: (on) => ipcRenderer.invoke('linked-folder:set-offer-commit', on),
  setLinkedFolderCommitData: (on) => ipcRenderer.invoke('linked-folder:set-commit-data', on),
  writeLinkedFolderData: () => ipcRenderer.invoke('linked-folder:write-data'),
  exportLinkedFolder: (force) => ipcRenderer.invoke('linked-folder:export', force),
  importLinkedFolder: (dataChoice) =>
    ipcRenderer.invoke('linked-folder:import', dataChoice ?? null),
  getLinkedFolderIncoming: () => ipcRenderer.invoke('linked-folder:incoming'),
  copyLinkedFolderMessage: () => ipcRenderer.invoke('linked-folder:copy-message'),
  openLinkedFolder: () => ipcRenderer.invoke('linked-folder:open'),
  openLinkedFolderTerminal: () => ipcRenderer.invoke('linked-folder:open-terminal'),
  getTerminalCommand: () => ipcRenderer.invoke('linked-folder:terminal-get'),
  setTerminalCommand: (command) => ipcRenderer.invoke('linked-folder:terminal-set', command),
  getLinkedGit: () => ipcRenderer.invoke('linked-folder:git-info'),
  getLinkedGitOffer: () => ipcRenderer.invoke('linked-folder:git-offer'),
  runLinkedGit: (mode, message, identity, signIn = null) =>
    ipcRenderer.invoke('linked-folder:git-run', mode, message, identity, signIn),
  forgetLinkedGitSignIn: (origin) => ipcRenderer.invoke('linked-folder:git-forget-sign-in', origin),
  onLinkedFolderState: (cb) => listen('shell:linked-folder-state', cb),

  // The apply gate, runtime + type-check modes, and the requests from the app.
  getApplyState: () => ipcRenderer.invoke('apply:get-state'),
  setApplyMode: (mode) => ipcRenderer.invoke('apply:set-mode', mode),
  onApplyState: (cb) => listen('shell:apply-state', cb),
  getRuntimeMode: () => ipcRenderer.invoke('runtime:get-state'),
  setRuntimeMode: (mode) => ipcRenderer.invoke('runtime:set-mode', mode),
  getTypeCheckMode: () => ipcRenderer.invoke('typecheck:get-mode'),
  setTypeCheckMode: (mode) => ipcRenderer.invoke('typecheck:set-mode', mode),
  getReproDataCopy: () => ipcRenderer.invoke('repro-data-copy:get'),
  setReproDataCopy: (allowed) => ipcRenderer.invoke('repro-data-copy:set', allowed),
  getDataAccess: () => ipcRenderer.invoke('data-access:get'),
  setDataAccess: (mode) => ipcRenderer.invoke('data-access:set', mode),
  onOpenReview: (cb) => listen('shell:open-review', () => cb()),
  onOpenLicense: (cb) => listen('shell:open-license', () => cb()),
  onOpenSettings: (cb) =>
    listen('shell:open-settings', (section: unknown) =>
      cb(typeof section === 'string' ? section : undefined),
    ),
  onDraft: (cb) =>
    listen('shell:draft', (text: unknown) => {
      if (typeof text === 'string') cb(text);
    }),
  onShowChat: (cb) => listen('shell:show-chat', () => cb()),

  // Crash recovery + a newer core installed over this one.
  getRecoveryState: () => ipcRenderer.invoke('recovery:get-state'),
  onAppCrashed: (cb) => listen('shell:app-crashed', cb),
  restoreLastGood: () => ipcRenderer.invoke('recovery:restore-last-good'),
  getCoreUpdated: () => ipcRenderer.invoke('core-update:get-state'),
  onCoreUpdated: (cb) => listen('shell:core-updated', () => cb()),
  restartAfterCoreUpdate: () => ipcRenderer.invoke('core-update:restart'),

  // A new official version waiting for the user's decision (conflicts).
  getOfficialUpdate: () => ipcRenderer.invoke('official-update:get'),
  onOfficialUpdate: (cb) => listen('shell:official-update', cb),
  assistOfficialUpdate: () => ipcRenderer.invoke('official-update:assist'),
  chooseOfficialUpdate: (choices) => ipcRenderer.invoke('official-update:choose', choices),
  cancelOfficialUpdate: () => ipcRenderer.invoke('official-update:cancel'),

  // Data requests: a change to the app's data an agent proposes, or rows of it
  // an agent asks to see - the user decides.
  getDataRequests: () => ipcRenderer.invoke('data-requests:get'),
  onDataRequests: (cb) => listen('shell:data-requests', cb),
  getOutsideGuard: () => ipcRenderer.invoke('outside-guard:get'),
  onOutsideGuard: (cb) => listen('shell:outside-guard', cb),
  outsideGuardConversationChanged: () => ipcRenderer.send('outside-guard:conversation'),
  tryDataRequest: (id) => ipcRenderer.invoke('data-requests:try', id),
  runDataRequest: (id) => ipcRenderer.invoke('data-requests:run', id),
  shareDataRequest: (id) => ipcRenderer.invoke('data-requests:share', id),
  declineDataRequest: (id) => ipcRenderer.invoke('data-requests:decline', id),
  undoDataRequest: (id) => ipcRenderer.invoke('data-requests:undo', id),
  hideDataRequestDone: (id) => ipcRenderer.invoke('data-requests:hide-done', id),

  // Change review + change history.
  getPendingChanges: () => ipcRenderer.invoke('changes:list'),
  describePendingChanges: (lang) => ipcRenderer.invoke('changes:describe', lang),
  getFileDiff: (filepath, head) => ipcRenderer.invoke('changes:file', filepath, head),
  discardChanges: () => ipcRenderer.invoke('changes:discard'),
  getHistory: (offset, limit) => ipcRenderer.invoke('history:list', offset, limit),
  getHistoryChanges: (oid) => ipcRenderer.invoke('history:changes', oid),
  getHistoryFileDiff: (oid, filepath) => ipcRenderer.invoke('history:file', oid, filepath),
  restoreVersion: (oid, title) => ipcRenderer.invoke('history:restore', oid, title),
  setVersionMeta: (oid, patch) => ipcRenderer.invoke('history:set-meta', oid, patch),
  onHistoryUpdated: (cb) => listen('shell:history-updated', cb),

  // Settings > Global > Apps: import, list, open, remove, export, new app.
  importApp: () => ipcRenderer.invoke('apps:import'),
  onAppsImportDone: (cb) => listen('shell:apps-import-done', cb),
  listApps: () => ipcRenderer.invoke('apps:list'),
  openApp: (slug) => ipcRenderer.invoke('apps:open', slug),
  uninstallApp: (slug) => ipcRenderer.invoke('apps:uninstall', slug),
  exportApp: (slug, includeData, withKit) =>
    ipcRenderer.invoke('apps:export', slug, includeData, withKit),
  onExportProgress: (cb) => listen('apps:export-progress', cb),
  newApp: (sourceSlug, name, from) => ipcRenderer.invoke('apps:new', sourceSlug, name, from),
} satisfies ShellBridge);

contextBridge.exposeInMainWorld('assistant', {
  startChat: (runId, messages, conversationId) =>
    ipcRenderer.send('assistant:start', { runId, messages, conversationId }),
  abort: (runId) => ipcRenderer.send('assistant:abort', { runId }),
  onChunk: (cb) => listen('assistant:chunk', cb),
  getConfig: () => ipcRenderer.invoke('assistant:get-config'),
  setConfig: (patch) => ipcRenderer.invoke('assistant:set-config', patch),
  shortcut: {
    get: () => ipcRenderer.invoke('assistant:shortcut-get'),
    set: (patch) => ipcRenderer.invoke('assistant:shortcut-set', patch),
    recording: (on) => ipcRenderer.invoke('assistant:shortcut-recording', on),
    confirm: () => ipcRenderer.invoke('assistant:shortcut-confirm'),
    configure: () => ipcRenderer.invoke('assistant:shortcut-configure'),
    onChanged: (cb) => listen('assistant:shortcut-changed', () => cb()),
  },
  checkAiReady: () => ipcRenderer.invoke('assistant:check-ai-ready'),
  reportAiConnected: (connected) => ipcRenderer.send('shell:ai-connected', connected === true),
  listModels: () => ipcRenderer.invoke('assistant:list-models'),
  testConnection: () => ipcRenderer.invoke('assistant:test-connection'),
  connectKey: (provider, key) => ipcRenderer.invoke('assistant:connect-key', { provider, key }),
  openWeb: (id) => ipcRenderer.invoke('assistant:open-web', id),
  getInstructions: () => ipcRenderer.invoke('assistant:get-instructions'),
  setInstructions: (content) => ipcRenderer.invoke('assistant:set-instructions', content),
  listConversations: () => ipcRenderer.invoke('conversations:list'),
  getConversation: (id) => ipcRenderer.invoke('conversations:get', id),
  saveConversation: (conv) => ipcRenderer.invoke('conversations:save', conv),
  renameConversation: (id, title) => ipcRenderer.invoke('conversations:rename', { id, title }),
  deleteConversation: (id) => ipcRenderer.invoke('conversations:delete', id),
  deleteAllConversations: () => ipcRenderer.invoke('conversations:delete-all'),
  composeHistory: () => ipcRenderer.invoke('compose-history:list'),
  addComposeMessage: (body) => ipcRenderer.invoke('compose-history:add', body),
  revealUploads: () => ipcRenderer.invoke('conversations:reveal-uploads'),
} satisfies AssistantBridge);
