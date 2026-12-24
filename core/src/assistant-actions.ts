// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// assistant-actions.ts - the assistant panel's settings (Settings > AI: the
// config, the key, the instructions, the subscription sign-in) and its chat
// history (conversations, the composer's sent messages, the uploaded files).
//==============================================================================

import { ipcMain, app, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import {
  getPublicConfig,
  setConfig,
  checkAiReady,
  listModels,
  testConnection,
  connectWithKey,
  readClaudeCodeInstructions,
  readCodexInstructions,
  readAntigravityInstructions,
  readGrokInstructions,
  readVibeInstructions,
  readBuiltInInstructions,
  readAppInstructions,
  writeAppInstructions,
  chatHistoryMax,
} from './assistant';
import { effectiveAppInstructions } from './app-instructions';
import { isShellSender } from './assistant-channel';
import { listComposeHistory, addComposeEntry } from './compose-history';
import { ContextServer } from './context-server';
import {
  listConversations,
  getConversation,
  saveConversation,
  renameConversation,
  deleteConversation,
  deleteAllConversations,
} from './conversations';
import { KIT_SLUG } from './kit-identity';
import { session } from './session-state';
import { readUserInstructions, writeUserInstructions } from './shell-config';
import { logShell } from './shell-log';
import { siteUrl, webLinkUrl } from './web-links';

/**
 * Attached-file storage, keyed PER CONVERSATION under the clone's private store
 * base: <appStoreDir>/uploads/<convId>/ (=
 * <userData>/apps/<appId>[/user-apps/<slug>]/uploads/<convId>).
 * Outside the app payload. Files are staged here for the agent's save_upload;
 * whether they SURVIVE a run is governed by the "Keep uploaded files" setting
 * (assistant.ts). Deleting a conversation always deletes its folder; launch
 * reconciles away any folder with no conversation.
 */
const appUploadsRoot = (): string => path.join(session.appStoreDir, 'uploads');
export const conversationUploadsDir = (convId: string): string =>
  path.join(appUploadsRoot(), convId);

/**
 * A conversation id from the panel names a folder under the uploads root, so
 * restrict it to a safe basename (the ids we mint are UUIDs). Anything
 * unexpected falls back to a single scratch folder that the launch reconcile
 * will clear.
 */
export function safeConvId(id: unknown): string {
  return typeof id === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(id) ? id : 'unsaved';
}

/**
 * When loading a saved conversation, refill image/file parts' data URLs from
 * the kept files on disk (the DB stores them stripped). A missing file (Keep
 * was off, or it was removed) simply stays url-less - the panel shows it as
 * unavailable.
 */
function rehydrateConversationFiles(convId: string, messages: unknown[]): unknown[] {
  const dir = conversationUploadsDir(convId);
  return (messages as Array<Record<string, unknown>>).map((msg) => {
    const parts = msg?.parts;
    if (!msg || !Array.isArray(parts)) return msg;
    const next = (parts as Array<Record<string, unknown>>).map((part) => {
      if (!part || part.type !== 'file' || typeof part.filename !== 'string') return part;
      if (typeof part.url === 'string' && part.url.startsWith('data:')) return part;
      const name = path.basename(part.filename); // never climb out of the folder
      try {
        const bytes = fs.readFileSync(path.join(dir, name));
        const mediaType =
          (typeof part.mediaType === 'string' && part.mediaType) || 'application/octet-stream';
        return { ...part, url: `data:${mediaType};base64,${bytes.toString('base64')}` };
      } catch {
        return part; // not kept / removed
      }
    });
    return { ...msg, parts: next };
  });
}

/**
 * Delete upload folders whose conversation is missing (crash leftovers, or a
 * keep-off run that skipped its cleanup, or a deleted/pruned conversation whose
 * folder delete failed).
 */
export function reconcileUploadFolders(context: ContextServer): void {
  const root = appUploadsRoot();
  let dirs: string[];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return; // no uploads root yet - nothing to reconcile
  }
  const live = new Set(listConversations(context, session.storeKey).map((c) => c.id));
  for (const d of dirs) {
    if (!live.has(d)) fs.rmSync(path.join(root, d), { recursive: true, force: true });
  }
}

/**
 * Settings > AI: the config, readiness, models, the connection test, a pasted
 * key, the web pages, the instructions, the subscription sign-in.
 */
export function registerAiSettingsIpc(): void {
  ipcMain.handle('assistant:get-config', () => getPublicConfig(ContextServer.createBasic()));

  ipcMain.handle('assistant:set-config', (_e, patch) => {
    const context = ContextServer.createBasic();
    setConfig(context, (patch || {}) as Parameters<typeof setConfig>[1]);
    return getPublicConfig(context);
  });
  // Readiness check the panel runs on open (and after any AI-config change): is
  // a provider + model
  // + a working credential (key or subscription) in place, so a chat can
  //   actually run? Drives the
  // "configure the AI first" banner. Read-only; mirrors the chat's own pre-send
  // resolution.
  ipcMain.handle('assistant:check-ai-ready', () => checkAiReady(ContextServer.createBasic()));
  // Live model discovery for the active provider's endpoint (GET /v1/models).
  // Read-only.
  ipcMain.handle('assistant:list-models', () => listModels(ContextServer.createBasic()));
  // Verify the active provider config works (a minimal real model call).
  // User-initiated.
  ipcMain.handle('assistant:test-connection', () => testConnection(ContextServer.createBasic()));
  // The "Connect an AI" screen's key paths: test the pasted key on a real tiny
  // call, save it only if it works (assistant.ts connectWithKey).
  // User-initiated.
  ipcMain.handle('assistant:connect-key', (_e, input: unknown) =>
    connectWithKey(
      ContextServer.createBasic(),
      (input || {}) as { provider?: unknown; key?: unknown },
    ),
  );
  // Open one of the few known web pages in the user's browser, BY NAME
  // (web-links.ts: where to get a key, a Claude plan, Tweakable Pro, the
  // website's Quick Start) - never a URL from the renderer.
  ipcMain.handle('assistant:open-web', (_e, id: unknown) => {
    const url = webLinkUrl(id, {
      lang: ContextServer.createBasic().getCurrentLang(),
      site: siteUrl(app.isPackaged, process.env),
      kitSlug: KIT_SLUG,
    });
    if (!url) return false;
    void shell.openExternal(url).catch((err: unknown) => {
      logShell('warn', 'assistant', `could not open the browser: ${String(err)}`);
    });
    return true;
  });

  // The assistant's instructions: the immutable built-in contract (read-only)
  // plus this app's editable AGENTS.md. The setter writes AGENTS.md in the app
  // payload; it is gated to shell senders so only the settings UI (not the
  // agent-editable app) drives it here - the agent still edits the file through
  // its normal, sandbox-bounded file tools.
  // With a terminal agent chosen, the built-in part shown is the one that
  // agent gets.
  const shownBuiltIn = (context: ContextServer) => {
    // (The public config's billing is its provider's: effectiveBilling.)
    const { billing } = getPublicConfig(context);
    const read = {
      key: readBuiltInInstructions,
      'claude-code': readClaudeCodeInstructions,
      codex: readCodexInstructions,
      'grok-build': readGrokInstructions,
      antigravity: readAntigravityInstructions,
      vibe: readVibeInstructions,
    } satisfies Record<typeof billing, () => string>;
    return read[billing]();
  };
  // What the editor shows is the file in the app folder; what the agents GET
  // is the applied version, or the text saved here since (app-instructions.ts
  // effectiveAppInstructions): a change an AI made to the file waits for the
  // review. `waiting` = the two differ - Save accepts the shown text at once.
  const shownInstructions = (context: ContextServer) => {
    const app = readAppInstructions(session.appDir);
    const inForce = effectiveAppInstructions({
      appDir: session.appDir,
      appliedDir: session.distDir,
      userText: readUserInstructions(session.storeKey),
    });
    return { builtIn: shownBuiltIn(context), app, waiting: app !== inForce };
  };
  ipcMain.handle('assistant:get-instructions', () =>
    shownInstructions(ContextServer.createBasic()),
  );
  ipcMain.handle('assistant:set-instructions', (e, content: string) => {
    if (!isShellSender(e)) throw new Error('instructions can only be edited from the shell');
    const context = ContextServer.createBasic();
    writeAppInstructions(session.appDir, typeof content === 'string' ? content : '');
    // The user wrote (or accepted) this text: the agents get it from now on,
    // before any Apply.
    writeUserInstructions(context, session.storeKey, readAppInstructions(session.appDir));
    return shownInstructions(context);
  });
}

/**
 * The chat history + the composer's sent messages, and the uploads folder.
 */
export function registerChatHistoryIpc(): void {
  // --- Chat history (conversations.ts, core.db). All keyed to the current app;
  //     the panel strips attachment bytes before saving, and 'get' rehydrates
  //     them from the kept files.
  ipcMain.handle('conversations:list', () =>
    listConversations(ContextServer.createBasic(), session.storeKey),
  );
  ipcMain.handle('conversations:get', (_e, id: unknown) => {
    const convId = safeConvId(id);
    const conv = getConversation(ContextServer.createBasic(), convId);
    if (!conv || conv.appId !== session.storeKey) return null;
    return { ...conv, messages: rehydrateConversationFiles(convId, conv.messages) };
  });
  ipcMain.handle(
    'conversations:save',
    (_e, payload: { id?: unknown; title?: unknown; messages?: unknown }) => {
      const id = safeConvId(payload?.id);
      const title = String(payload?.title ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
      const messages = Array.isArray(payload?.messages) ? payload.messages : [];
      const { pruned } = saveConversation(ContextServer.createBasic(), {
        id,
        appId: session.storeKey,
        title: title || 'Untitled',
        messages,
      });
      // Auto-pruned conversations lose their files too.
      for (const pid of pruned) {
        fs.rmSync(conversationUploadsDir(pid), { recursive: true, force: true });
      }
      return { ok: true };
    },
  );
  ipcMain.handle('conversations:rename', (_e, payload: { id?: unknown; title?: unknown }) => {
    const title = String(payload?.title ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    if (title) renameConversation(ContextServer.createBasic(), safeConvId(payload?.id), title);
    return { ok: true };
  });
  ipcMain.handle('conversations:delete', (_e, id: unknown) => {
    const convId = safeConvId(id);
    deleteConversation(ContextServer.createBasic(), convId);
    fs.rmSync(conversationUploadsDir(convId), { recursive: true, force: true });
    return { ok: true };
  });
  ipcMain.handle('conversations:delete-all', () => {
    for (const pid of deleteAllConversations(ContextServer.createBasic(), session.storeKey)) {
      fs.rmSync(conversationUploadsDir(pid), { recursive: true, force: true });
    }
    return { ok: true };
  });
  // --- Composer "sent message" history (compose-history.ts, core.db). Keyed to
  //     the current app; feeds the composer's terminal-style up-arrow recall.
  //     The retention bound comes from the chatHistoryMax setting (0 disables),
  //     enforced core-side on both list and add.
  ipcMain.handle('compose-history:list', () =>
    listComposeHistory(ContextServer.createBasic(), session.storeKey, chatHistoryMax()),
  );
  ipcMain.handle('compose-history:add', (_e, body: unknown) => {
    addComposeEntry(
      ContextServer.createBasic(),
      session.storeKey,
      String(body ?? ''),
      chatHistoryMax(),
    );
    return { ok: true };
  });

  // The uploads root path (shown in settings) + a "reveal in file manager"
  // action.
  ipcMain.handle('conversations:reveal-uploads', () => {
    const root = appUploadsRoot();
    fs.mkdirSync(root, { recursive: true });
    void shell.openPath(root);
    return { ok: true };
  });
}
