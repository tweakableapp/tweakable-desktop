// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// shell-config.ts - the core's settings store: one JSON document in core.db
// (core_config), outside every app folder, so outside the agent's write scope
// and the change history. It holds what the malleable app must never reach: the
// assistant's model choice, window placement, themes / languages, the per-app
// containment level, the applied-commit baselines...
//
// Writes take the context first and run in ONE transaction (updateConfig:
// read-modify-write), so they compose with runInTransaction. Reads take no
// context: they are plain reads of the current document (on the one connection,
// a read inside a transaction sees its writes), and ContextServer.createBasic()
// itself reads the language from it.
//==============================================================================

import path from 'node:path';
import type { ContextServer } from './context-server';
import { getDbClient } from './db';
import { execute, runInTransaction } from './db-utils';
import {
  getContainment,
  normalizeWinCageGrants,
  type ContainmentRecord,
  type WinCageGrant,
} from './containment';
import { normalizeApplyMode, type ApplyMode } from './apply-mode';
import { normalizeDataAccess, type DataAccessMode } from './data-access';
import { normalizeRead } from './outside-guard';
import type { OutsideRead } from './outside-text';
import { normalizeRuntimeMode, type RuntimeMode } from './runtime-mode';
import { normalizeTypeCheckMode, type TypeCheckMode } from './typecheck-mode';
import type { StartAtLoginRecord } from './start-at-login';
import type { TechLevel } from './tech-level';
import type { ClaudePermissionMode } from './claude-code';
import type { AiBilling } from './model-factory';
import type { Lang } from './i18n';

/**
 * A clone's user-owned metadata. The on-disk `<slug>` (the `user-apps/<slug>/`
 * dir name) is a STABLE readable id set once at creation; the EDITABLE display
 * name lives here in core.db (agent-unreachable), free to diverge from the
 * slug. Keyed by the clone's per-clone STORE KEY (`<appId>/<slug>`).
 * createdAt + fromTemplateVersion are provenance for the UI ("made from vX on
 * <date>"); the slug's mere existence on disk is the source of truth that a
 * clone IS.
 */
export interface CloneMeta {
  displayName: string;
  createdAt: number;
  /**
   * The template version the clone was copied from (tweakable.json version at
   * clone time), or null if unknown (e.g. an installer-materialized clone the
   * Core registers lazily without reading it). Informational.
   */
  fromTemplateVersion?: string | null;
  /**
   * A STABLE per-copy id for exporting this copy: minted ONCE the first time
   * the copy is exported and reused on every re-export, so a re-import of a
   * newer minor UPDATES the recipient's app in place instead of duplicating.
   * Path-safe (`[a-z0-9-]`). Absent until first export.
   */
  exportId?: string;
  /**
   * True for the copy of an app made with "New app": no file installed it, so
   * its Remove note cannot say "installing it again brings them back".
   * Core-owned, never exported.
   */
  newApp?: boolean;
}

/**
 * A copy's LINKED FOLDER (linked-folder.ts): the user-owned folder, outside
 * every cage scope, the Core exports the copy's APPLIED code into so the user
 * can version it with any VCS tool. Shell-owned (core.db, agent-unreachable),
 * keyed per clone store key like the rest of the per-copy state.
 */
export interface LinkedFolderRecord {
  /**
   * The folder's real (canonical) absolute path, as checked when it was linked.
   */
  folder: string;
  /**
   * Export after every Apply (default true); off = only the manual "Export
   * now".
   */
  exportOnApply: boolean;
  /**
   * Offer "Commit and push…" in the chat after each approved change that
   * reached a Git folder (default true); off = only from Settings > Version
   * control.
   */
  offerCommit: boolean;
  /**
   * The applied commit last exported into the folder - the base of the next
   * incremental export and of its drift (conflict) check. Null = nothing
   * exported yet.
   */
  lastExportedOid: string | null;
  /**
   * When that export happened (ms since epoch), for the UI.
   */
  lastExportAt: number | null;
  /**
   * The commits that IMPORTED the folder since that export (oldest first): the
   * folder holds those versions too, so the next export / import knows them as
   * the folder's own - an import never makes the next export stop on a
   * conflict, nor shows again as something to import. Cleared by every export.
   */
  importedOids: string[];
  /**
   * The applied commit up to which the user already COPIED a commit message, so
   * the next "Copy commit message" lists only the versions after it. Null =
   * from the link.
   */
  messageFromOid: string | null;
  /**
   * Pro "Commit the data too": keep the app's data in the folder's
   * `tweakable-data/` (default off). The last write's change token
   * (linked-data.ts dataFingerprint), its data hash (data-dump.ts - what Import
   * compares the folder's data with) and its time.
   */
  commitData: boolean;
  dataFingerprint: string | null;
  dataHash: string | null;
  dataWrittenAt: number | null;
}

/**
 * A remembered window placement: the NORMAL (un-maximized) geometry - absolute
 * x/y so it encodes which monitor - plus whether the window was left maximized.
 */
export interface WinBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

export interface ShellConfig {
  /**
   * How the provider is used (model-factory.ts AiBilling): Anthropic = 'key'
   * (an API key) or 'claude-code' (the Claude Code terminal); OpenAI = 'key' or
   * 'codex' (the Codex terminal); xAI = 'key' or 'grok-build' (the Grok Build
   * terminal); Google = 'key' or 'antigravity' (the Antigravity terminal);
   * Mistral = 'key' or 'vibe' (the Vibe terminal); the other providers are
   * always key-or-none. Unset = 'key'
   * (effectiveBilling).
   */
  aiBilling?: AiBilling;
  /**
   * The active AI provider id (model-factory.ts BUILDABLE_PROVIDERS:
   * 'anthropic', 'openai', 'google', 'ollama', 'openrouter',
   * 'openai-compatible', ...). Absent => derive from aiModel (a config holding
   * only the model string means Anthropic).
   * model-factory.resolveProviderModel() applies that fallback.
   */
  aiProvider?: string;
  /**
   * The Anthropic model id. Non-Anthropic providers keep their own model id per
   * provider in aiModels below, so switching providers is non-destructive.
   */
  aiModel?: string;
  /**
   * Per-provider selected model ids, keyed by provider id (the non-Anthropic
   * providers).
   * Kept separate from aiModel so each saved provider remembers its own model.
   */
  aiModels?: Record<string, string>;
  /**
   * Base URL for the generic 'openai-compatible' (custom / BYO) provider. The
   * presets (ollama/ollama-cloud/openrouter) use their fixed endpoint
   * (model-factory.PROVIDER_PRESETS), so this only applies to the custom
   * option.
   */
  aiBaseURL?: string;
  /**
   * Reasoning effort passed to the model (Anthropic output_config.effort,
   * exposed by the Vercel AI SDK as providerOptions.anthropic.effort; mapped
   * onto each other provider's own scale in model-factory.ts). Default 'high'.
   */
  aiEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  /**
   * The permission mode the Claude Code terminal STARTS in (claude-code.ts
   * CLAUDE_PERMISSION_MODES): 'acceptEdits' | 'auto' | 'ask' | 'bypass'. Absent
   * = 'acceptEdits'. Per machine, like the model + effort it is launched with;
   * applies at the next start.
   */
  claudePermissionMode?: ClaudePermissionMode;
  /**
   * The user's technical level (tech-level.ts): how the assistant talks to
   * them - 'beginner' (no coding knowledge), 'standard', 'developer' or
   * 'developer-details'. Per machine (it describes the person, not the app).
   * Absent = never chosen: the assistant uses 'standard' and the panel asks
   * once.
   */
  assistantTechLevel?: TechLevel;
  /**
   * The global shortcut that summons the assistant (assistant-shortcut.ts):
   * on/off + an Electron accelerator.
   * One setting for every app of this Kit major (only one process can hold it).
   * Absent = on, the default.
   */
  assistantShortcut?: { enabled: boolean; accelerator: string };
  /**
   * Linux under Wayland: the summon shortcut the DESKTOP confirmed and holds
   * (system-shortcut.ts) - the accelerator it was asked for and the id the
   * shortcut has at the desktop. Shared like the setting, so whichever core
   * holds the shortcut binds the same one without asking again. Absent = never
   * confirmed (the core grabs the key itself).
   */
  assistantShortcutSystem?: { accelerator: string; systemId: string };
  /**
   * The command that opens the user's terminal in the linked folder (Settings >
   * Version control, open-terminal.ts), `{folder}` = the folder. Per machine.
   * Absent / empty = the detected terminal.
   */
  terminalCommand?: string;
  /**
   * Chat compose: true (default) = Enter sends, Shift+Enter newlines; false =
   * Enter newlines, Ctrl/Cmd+Enter sends.
   */
  chatEnterSend?: boolean;
  /**
   * How many SENT messages the composer remembers for up-arrow recall
   * (terminal-style), per app. Default 50; 0 disables recall; clamped to 0-1000
   * on read/write. The messages themselves live in core.db
   * (compose-history.ts); this is just the retention bound.
   */
  chatHistoryMax?: number;
  /**
   * Remembered height (px) of the assistant's composer area, set by dragging
   * the divider above it. Splits the panel between the message list and the
   * input. Absent => the default (a bit taller than one line). Clamped on read.
   */
  assistantComposeH?: number;
  /**
   * Remembered width (px) of the Settings modal's section list, set by dragging
   * the divider at its right edge. Absent => the default. Clamped on read.
   */
  assistantSettingsNavW?: number;
  /**
   * Max size (in MB) of a single file the user may attach to the assistant, so
   * the agent can save it into the app (see agent-tools save_upload). Bounds
   * both the model call and the on-disk staging. Default 10. Clamped to a sane
   * range on read.
   */
  assistantUploadMaxMB?: number;
  /**
   * Whether attached files are KEPT in their conversation's folder (so
   * continuing a past conversation still has them) or deleted at the end of
   * each run. Default true (keep).
   * Deleting a conversation always deletes its files regardless of this.
   */
  assistantKeepUploads?: boolean;
  /**
   * Optional override for the User-Agent the assistant's web_fetch tool sends.
   * Blank/absent => the built-in browser-like default (web-fetch.ts
   * DEFAULT_USER_AGENT). Only set this for a site that needs a specific UA.
   * Shell-owned (web_fetch runs in the trusted main process), applies on the
   * next fetch - no restart.
   */
  webFetchUserAgent?: string;
  /**
   * Persisted zoom factor of the floating assistant window. Shell-owned,
   * outside the app payload.
   */
  assistantZoom?: number;
  /**
   * Whether the zoom control (- / % / +) is shown in the assistant's title bar.
   * Hiding it does NOT disable zooming: Ctrl/Cmd + mouse wheel still works.
   * Default true (shown).
   */
  assistantZoomControlVisible?: boolean;
  /**
   * Whether the assistant toolbar shows the app's "Dev Tools" button. Default
   * false (hidden): most users never need it; developers turn it on in Settings
   * > Appearance.
   */
  assistantDevToolsButtonVisible?: boolean;
  /**
   * Whether the assistant window is PINNED "always in front" (the titlebar pin
   * toggle): the OS keeps it above other windows - so clicking the app (its
   * taskbar icon or its content) leaves the assistant floating on top instead
   * of behind it. Applied via BrowserWindow.setAlwaysOnTop at create + on
   * toggle, and re-asserted after the raise pulse so it isn't dropped. Default
   * false (a normal, stackable window). Shell-owned.
   * NOTE: OS "always on top" is global, so while pinned it floats over EVERY
   * window, not only the Tweakable app. Ignored on native Wayland (Chromium
   * can't honor it there).
   */
  assistantAlwaysOnTop?: boolean;
  /**
   * The assistant panel's OWN theme, independent of the app's. Applied by the
   * assistant renderer locally (a data-theme attribute), NOT via nativeTheme,
   * so theming the assistant never re-themes the app. Default 'system'.
   */
  assistantTheme?: 'system' | 'light' | 'dark';
  /**
   * Interface language: drives the assistant panel + its settings, applied
   * locally by the assistant renderer (an offered Lang, i18n.ts; default 'en').
   * The app keeps its own language.
   */
  assistantLang?: Lang;
  /**
   * The assistant's floating window placement (normal bounds + maximized).
   */
  assistantWinBounds?: WinBounds;
  /**
   * The agent's containment level, KEYED PER APP (containment.ts). Each app
   * reused on this shared core gets its own record, so the level (and any
   * Extended grants) is per-app and one app's agent can never widen another's
   * cage. Stored raw (untrusted) and normalized on read via
   * containment.getContainment. Read/written through
   * readContainment/writeContainment, never a whole-map writeConfig patch.
   */
  containment?: Record<string, ContainmentRecord>;
  /**
   * Windows only: the shared folders the AppContainer cage was granted READ on,
   * KEYED PER APP (the same store key as containment). The grant is an ACE that
   * outlives the run, so it is recorded to be revoked once the folder leaves
   * the scope (containment.planWinCageGrants). Kept across a copy deletion when
   * a revoke failed, so a later copy with the same slug (same SID) revokes it
   * at launch.
   */
  winCageGrants?: Record<string, WinCageGrant[]>;
  /**
   * (The license acceptance is NOT here: it lives in a Kit-level store shared
   * across majors - license-acceptance.ts - because core.db is scoped per
   * Kit+major, and a new major must not re-prompt an unchanged license.)
   * The app's apply mode, KEYED PER APP (apply-mode.ts): 'hot' = auto-apply
   * every edit, 'manual' = the safe default, hold until the user clicks Apply.
   * Shell-owned + per-app like containment, so the agent-editable app can never
   * flip its own approval gate. Read/written through
   * readApplyMode/writeApplyMode. Absent => manual.
   */
  applyMode?: Record<string, ApplyMode>;
  /**
   * The app's runtime mode, KEYED PER APP (runtime-mode.ts): 'prod' =
   * stable-mode (the built adapter-node server, the lean/hardened default);
   * 'dev' = edit-mode (a `vite dev` server + HMR for a ~8x faster,
   * state-preserving apply loop while actively reshaping the app). Both run the
   * SAME approved dist/ code - only the runtime differs. Drives the
   * TWEAKABLE_RUNTIME mechanism. Shell-owned + per-app like the apply mode, so
   * the agent-editable app can never flip its own runtime. Read/written through
   * readRuntimeMode/writeRuntimeMode. Absent => the env default
   * (TWEAKABLE_RUNTIME) or 'prod'.
   */
  runtimeMode?: Record<string, RuntimeMode>;
  /**
   * "Always allow a copy of my data in test copies", KEYED PER APP: true = the
   * assistant's throwaway copy (app-repro.ts) may start on a copy of this app's
   * data without asking each time. Shell-owned: the agent has no access to the
   * app's data (app-data-dir.ts), and can never grant itself this. Absent =>
   * false (asked at every start). Read/written through
   * readReproDataCopyAllowed/writeReproDataCopyAllowed.
   */
  reproDataCopy?: Record<string, boolean>;
  /**
   * What the assistant gets of this app's data without asking, KEYED PER APP
   * (data-access.ts): 'ask' (the default, also when absent), 'read' or 'all'.
   * Shell-owned, like reproDataCopy: no agent can grant itself any of it.
   * Read/written through readDataAccess/writeDataAccess.
   */
  dataAccess?: Record<string, DataAccessMode>;
  /**
   * What the outside-text guard must remember across a restart, KEYED PER APP
   * (outside-guard.ts, StoredOutsideGuard). Shell-owned: an agent that could
   * write it would lift its own guard. Read/written through
   * readOutsideGuard/writeOutsideGuard.
   */
  outsideGuard?: Record<string, StoredOutsideGuard>;
  /**
   * The app's instructions (AGENTS.md) as the USER last saved them in
   * Settings, KEYED PER APP, while that text is not yet applied: the agents
   * get it at once (the user wrote it), where a change an AI made to the file
   * waits for the review (app-instructions.ts effectiveAppInstructions).
   * Dropped at each Apply and Discard. Read/written through
   * readUserInstructions/writeUserInstructions.
   */
  userInstructions?: Record<string, string>;
  /**
   * The app's type-check mode, KEYED PER APP (typecheck-mode.ts): 'never' /
   * 'ask' (default) / 'automatic' - the cadence of the check-and-fix routine
   * (run the app's type-check + lint, hand errors to the assistant). A pure
   * UI-cadence preference (no live machinery, no security weight, unlike
   * apply/runtime mode). Read/written through
   * readTypeCheckMode/writeTypeCheckMode. Absent => 'ask'.
   */
  typeCheckMode?: Record<string, TypeCheckMode>;
  /**
   * The app-git commit the RUNNING app (the dist tree) was last built from -
   * the "applied baseline", KEYED PER APP. PERSISTED so a restart runs the last
   * APPROVED code, never the working tree: without it a launch would
   * re-snapshot the working tree (incl. unapproved edits) as the baseline and
   * run it. Written on every successful apply; read at launch to rebuild dist
   * from it. Absent => no prior apply (first run establishes the baseline from
   * the working tree).
   */
  appliedOid?: Record<string, string>;
  /**
   * The last applied oid that PROVED HEALTHY - the app launched from it and
   * showed its window (main.ts onWindowShown), KEYED PER APP. Used by the
   * recovery dialog's one-click "Restore the last working version": a
   * "known-good" proxy the user can fall back to when a newer apply crashes or
   * never opens a window. "Working" is deliberately a proxy (launched + showed
   * a window), not "perfect". Absent => no version ever showed a window.
   */
  lastGoodOid?: Record<string, string>;
  /**
   * The app id each install LOCATION was first bound to (app-identity.ts). The
   * security state above is keyed by appId, which comes from the AGENT-EDITABLE
   * manifest - so we pin it to the install location (which the agent cannot
   * change) here: once a location is bound, a later manifest-slug change is
   * ignored for keying and can neither launder the baseline nor traverse the
   * per-app dirs. Keyed by the resolved app-location path. (The VALUE is the
   * app's slug / on-disk appSlug.)
   */
  appIdByLocation?: Record<string, string>;
  /**
   * Per-app opt-in to UNCONFINED NETWORK for the `run` tool on a kernel too old
   * to confine it (Landlock ABI < 4 / Linux < 6.7). Default (absent/false) =
   * the safe "no network" mode. When the user approves, the agent's `run` may
   * reach any host (the file cage still applies). Shell -owned + per app like
   * containment, so the agent can never approve it for itself. Keyed by appId.
   * Only consulted on an affected kernel; ignored where the network is
   * confinable.
   */
  netUnconfinedApproved?: Record<string, boolean>;
  /**
   * Per-app "start at login" bookkeeping for an app that declares it
   * (start-at-login.ts StartAtLoginRecord: the default applied once, the
   * entry written by the Core). KEYED BY THE APP'S SLUG, like its login entry.
   */
  startAtLogin?: Record<string, StartAtLoginRecord>;
  /**
   * Per-CLONE metadata, KEYED BY THE STORE KEY (`<appId>/<slug>`) like the
   * per-clone security state above. Holds the editable display name (the
   * on-disk slug stays fixed), created-at, and the source template version.
   * Written when a clone is created or the Core lazily registers an
   * installer-materialized clone on first launch. Also holds the app's stable
   * export id. Absent => the Core falls back to the slug as the display name.
   */
  cloneMeta?: Record<string, CloneMeta>;
  /**
   * The directory chosen for the LAST "Export this copy..." save, so the next
   * export defaults there instead of always re-suggesting ~/Downloads.
   * Shell-owned UI convenience, outside the app payload. Absent (or gone from
   * disk) => fall back to the Downloads folder.
   */
  lastExportDir?: string;
  /**
   * Each copy's linked folder (see LinkedFolderRecord), KEYED BY THE STORE KEY.
   * Absent => not linked.
   */
  linkedFolder?: Record<string, LinkedFolderRecord>;
}

export function readConfig(): ShellConfig {
  try {
    const row = getDbClient().prepare('SELECT data FROM core_config WHERE id = 1').get() as
      { data: string } | undefined;
    if (!row) return {};
    return JSON.parse(row.data) as ShellConfig;
  } catch {
    // DB not ready yet, or a corrupt row - start from an empty config rather
    // than crash the shell (theme/zoom/etc. all read config on load).
    return {};
  }
}

/**
 * Read-modify-write the stored config in ONE transaction: `change` gets the
 * CURRENT config and returns the patch to merge in. Returns the merged result.
 * Every open app runs its own core on the same core.db, so the read must happen
 * inside the write lock - a per-app map built from a read taken BEFORE the
 * transaction would silently drop a sibling app's entry another core wrote
 * meanwhile (runInTransaction is IMMEDIATE).
 */
export function updateConfig(
  context: ContextServer,
  change: (current: ShellConfig) => Partial<ShellConfig>,
): ShellConfig {
  return runInTransaction(context, (ctx) => {
    const current = readConfig();
    const merged: ShellConfig = { ...current, ...change(current) };
    execute(ctx, 'UPDATE core_config SET data = ? WHERE id = 1', [JSON.stringify(merged)]);
    return merged;
  });
}

/**
 * Merge a partial patch into the stored config and persist it (updateConfig).
 * Returns the merged result.
 */
export function writeConfig(context: ContextServer, patch: Partial<ShellConfig>): ShellConfig {
  return updateConfig(context, () => patch);
}

/**
 * The agent's containment record for one app, normalized (defaults applied). A
 * never -written app resolves to the Confined default. Keyed per app so the
 * shared core keeps each app's cage independent.
 */
export function readContainment(appId: string): ContainmentRecord {
  return getContainment(readConfig().containment?.[appId]);
}

/**
 * Merge a patch into one app's containment record and persist it. Normalizes on
 * the way in and out (the map holds untrusted JSON), and merges into the FULL
 * existing map so sibling apps' records are preserved. Returns the new
 * normalized record.
 */
export function writeContainment(
  context: ContextServer,
  appId: string,
  patch: Partial<ContainmentRecord>,
): ContainmentRecord {
  let next = getContainment(undefined);
  updateConfig(context, (cfg) => {
    const map: Record<string, ContainmentRecord> = { ...(cfg.containment ?? {}) };
    next = getContainment({ ...getContainment(map[appId]), ...patch });
    map[appId] = next;
    return { containment: map };
  });
  return next;
}

/**
 * The Windows cage's recorded shared-folder grants for one app (see
 * ShellConfig.winCageGrants).
 */
export function readWinCageGrants(appId: string): WinCageGrant[] {
  return normalizeWinCageGrants(readConfig().winCageGrants?.[appId]);
}

/**
 * Replace one app's recorded grants (an empty list drops the key), keeping
 * sibling apps' lists.
 */
export function writeWinCageGrants(
  context: ContextServer,
  appId: string,
  grants: readonly WinCageGrant[],
): void {
  updateConfig(context, (cfg) => {
    const map: Record<string, WinCageGrant[]> = { ...(cfg.winCageGrants ?? {}) };
    if (grants.length) map[appId] = normalizeWinCageGrants(grants);
    else delete map[appId];
    return { winCageGrants: map };
  });
}

/**
 * The app's apply mode, normalized (defaults to the safe 'manual'). Keyed per
 * app so each app reused on this shared core keeps its own approval gate.
 */
export function readApplyMode(appId: string): ApplyMode {
  return normalizeApplyMode(readConfig().applyMode?.[appId]);
}

/**
 * Persist one app's apply mode, merging into the FULL existing map so sibling
 * apps' modes are preserved. Normalizes on the way in. Returns the new mode.
 */
export function writeApplyMode(context: ContextServer, appId: string, mode: ApplyMode): ApplyMode {
  const next = normalizeApplyMode(mode);
  updateConfig(context, (cfg) => ({ applyMode: { ...(cfg.applyMode ?? {}), [appId]: next } }));
  return next;
}

// NOTE: the first-launch LICENSE acceptance record is not in core.db but in a
// Kit-level store (license-acceptance.ts), shared across majors - core.db is
// scoped per Kit+major, and a new major must not re-prompt an unchanged
// license.

/**
 * The app's type-check mode, normalized (defaults to 'ask'). Keyed per app so
 * each app reused on this shared core keeps its own cadence.
 */
export function readTypeCheckMode(appId: string): TypeCheckMode {
  return normalizeTypeCheckMode(readConfig().typeCheckMode?.[appId]);
}

/**
 * Persist one app's type-check mode, merging into the FULL existing map so
 * sibling apps' modes are preserved. Normalizes on the way in. Returns the new
 * mode.
 */
export function writeTypeCheckMode(
  context: ContextServer,
  appId: string,
  mode: TypeCheckMode,
): TypeCheckMode {
  const next = normalizeTypeCheckMode(mode);
  updateConfig(context, (cfg) => ({
    typeCheckMode: { ...(cfg.typeCheckMode ?? {}), [appId]: next },
  }));
  return next;
}

/**
 * The app's runtime mode, normalized (runtime-mode.ts). Keyed per app so each
 * app reused on this shared core keeps its own runtime choice. When no value
 * has ever been stored, falls back to `envDefault` (the low-level
 * TWEAKABLE_RUNTIME env opt-in the toggle supersedes) or, absent that, 'prod' =
 * stable-mode.
 */
export function readRuntimeMode(appId: string, envDefault?: RuntimeMode): RuntimeMode {
  const stored = readConfig().runtimeMode?.[appId];
  if (stored === 'dev' || stored === 'prod') return stored;
  return normalizeRuntimeMode(envDefault);
}

/**
 * Persist one app's runtime mode, merging into the FULL existing map so sibling
 * apps' modes are preserved. Normalizes on the way in. Returns the new mode.
 */
export function writeRuntimeMode(
  context: ContextServer,
  appId: string,
  mode: RuntimeMode,
): RuntimeMode {
  const next = normalizeRuntimeMode(mode);
  updateConfig(context, (cfg) => ({ runtimeMode: { ...(cfg.runtimeMode ?? {}), [appId]: next } }));
  return next;
}

/**
 * May the assistant's throwaway copy start on a copy of this app's data without
 * asking? Only a stored literal `true` says yes.
 */
export function readReproDataCopyAllowed(appId: string): boolean {
  return readConfig().reproDataCopy?.[appId] === true;
}

/**
 * Persist that choice for one app, keeping the other apps'. Returns the new
 * value.
 */
export function writeReproDataCopyAllowed(
  context: ContextServer,
  appId: string,
  allowed: boolean,
): boolean {
  const next = allowed === true;
  updateConfig(context, (cfg) => ({
    reproDataCopy: { ...(cfg.reproDataCopy ?? {}), [appId]: next },
  }));
  return next;
}

/**
 * What the assistant gets of this app's data without asking (data-access.ts).
 */
export function readDataAccess(appId: string): DataAccessMode {
  return normalizeDataAccess(readConfig().dataAccess?.[appId]);
}

/**
 * Persist that choice for one app, keeping the other apps'. Returns the new
 * value.
 */
export function writeDataAccess(
  context: ContextServer,
  appId: string,
  mode: DataAccessMode,
): DataAccessMode {
  const next = normalizeDataAccess(mode);
  updateConfig(context, (cfg) => ({ dataAccess: { ...(cfg.dataAccess ?? {}), [appId]: next } }));
  return next;
}

/**
 * What the outside-text guard keeps for one app across a restart.
 */
export interface StoredOutsideGuard {
  /**
   * Changes made after an agent read outside text wait for Apply although the
   * apply mode is "hot": until the user applies or discards them.
   */
  hotHeld: boolean;
  /**
   * What the terminal agents of this app have read: a session RESUMED from an
   * agent's own history may hold it again.
   */
  terminal: OutsideRead;
}

/**
 * This app's stored guard state: anything missing or unknown is "nothing".
 */
export function readOutsideGuard(appId: string): StoredOutsideGuard {
  const stored = readConfig().outsideGuard?.[appId] as Partial<StoredOutsideGuard> | undefined;
  return { hotHeld: stored?.hotHeld === true, terminal: normalizeRead(stored?.terminal) };
}

/**
 * Persist part of it for one app, keeping the rest and the other apps'.
 * Returns the new value.
 */
export function writeOutsideGuard(
  context: ContextServer,
  appId: string,
  patch: Partial<StoredOutsideGuard>,
): StoredOutsideGuard {
  const current = readOutsideGuard(appId);
  const next: StoredOutsideGuard = {
    hotHeld: (patch.hotHeld ?? current.hotHeld) === true,
    terminal: normalizeRead(patch.terminal ?? current.terminal),
  };
  updateConfig(context, (cfg) => ({
    outsideGuard: { ...(cfg.outsideGuard ?? {}), [appId]: next },
  }));
  return next;
}

/**
 * The instructions the user saved in Settings and has not applied yet, or null
 * (none: the applied AGENTS.md is the one in force).
 */
export function readUserInstructions(appId: string): string | null {
  const text = readConfig().userInstructions?.[appId];
  return typeof text === 'string' ? text : null;
}

/**
 * Keep the text the user just saved (or drop it: null), for one app.
 */
export function writeUserInstructions(
  context: ContextServer,
  appId: string,
  text: string | null,
): void {
  updateConfig(context, (cfg) => {
    const all = { ...(cfg.userInstructions ?? {}) };
    if (text === null) delete all[appId];
    else all[appId] = text;
    return { userInstructions: all };
  });
}

/**
 * The app's persisted applied baseline oid (the commit the running dist was
 * built from), or null if this app was never applied (first run). Keyed per app
 * so each app on the shared core keeps its own baseline.
 */
export function readAppliedOid(appId: string): string | null {
  const oid = readConfig().appliedOid?.[appId];
  return typeof oid === 'string' && oid ? oid : null;
}

/**
 * Persist one app's applied baseline oid, merging into the FULL existing map so
 * sibling apps' baselines are preserved. Called on every successful apply so a
 * restart runs exactly the last approved code.
 */
export function writeAppliedOid(context: ContextServer, appId: string, oid: string): void {
  updateConfig(context, (cfg) => ({ appliedOid: { ...(cfg.appliedOid ?? {}), [appId]: oid } }));
}

/**
 * The app's last-known-good applied oid (the last version that launched and
 * showed its window), or null if none has ever proved healthy. Keyed per app
 * like the applied baseline, so each app on the shared core keeps its own.
 */
export function readLastGoodOid(appId: string): string | null {
  const oid = readConfig().lastGoodOid?.[appId];
  return typeof oid === 'string' && oid ? oid : null;
}

/**
 * Persist one app's last-known-good oid, merging into the FULL existing map so
 * sibling apps' values are preserved. Called when the app shows its window (the
 * health proxy).
 */
export function writeLastGoodOid(context: ContextServer, appId: string, oid: string): void {
  updateConfig(context, (cfg) => ({ lastGoodOid: { ...(cfg.lastGoodOid ?? {}), [appId]: oid } }));
}

/**
 * Forget ONE clone's persisted baseline state - both the applied-baseline oid
 * and the last-known-good oid - merging into the full maps so sibling
 * clones/apps' values are preserved. The key is the per-clone STORE KEY
 * (`<appId>` in dev, `<appId>/<slug>` for an installed clone - session-state.ts
 * storeKey), since each clone keeps its own baseline. Used ONLY by the
 * human-gated "reset this app" recovery (main.ts): after a fail-closed launch
 * whose approved commit cannot be resolved from history, the user may
 * deliberately DISCARD the record so the next launch adopts the clone's current
 * folder as a fresh first baseline (like a first install). This REMOVES state
 * rather than advancing it, so it is never an apply path and never
 * agent-reachable.
 */
export function clearAppBaselineState(context: ContextServer, storeKey: string): void {
  updateConfig(context, (cfg) => {
    const applied: Record<string, string> = { ...(cfg.appliedOid ?? {}) };
    const lastGood: Record<string, string> = { ...(cfg.lastGoodOid ?? {}) };
    delete applied[storeKey];
    delete lastGood[storeKey];
    return { appliedOid: applied, lastGoodOid: lastGood };
  });
}

/**
 * Forget the baseline state of an app AND ALL its clones - the bare `<appId>`
 * key (a dev launch) plus every `<appId>/<slug>` clone key. Used by the
 * headless `--reset-app <appId>` CLI (cli-modes.ts), which removes the whole
 * `apps/<appId>` tree (all clones), so their baseline records must go too.
 * Merges into the full maps so OTHER apps' values are preserved.
 */
export function clearBaselineStateForAllClones(context: ContextServer, appId: string): void {
  const prefix = `${appId}/`;
  const forget = (map: Record<string, string>): void => {
    for (const key of Object.keys(map)) {
      if (key === appId || key.startsWith(prefix)) delete map[key];
    }
  };
  updateConfig(context, (cfg) => {
    const applied: Record<string, string> = { ...(cfg.appliedOid ?? {}) };
    const lastGood: Record<string, string> = { ...(cfg.lastGoodOid ?? {}) };
    forget(applied);
    forget(lastGood);
    return { appliedOid: applied, lastGoodOid: lastGood };
  });
}

/**
 * Forget EVERY per-app record of an app AND all its clones - the bare `<appId>`
 * key plus every `<appId>/<slug>` key of each store-keyed map, and the location
 * bindings to it that sit under `locationRoot` (the removed app's major dir).
 * Used by the headless `--remove-app <appId>` CLI, which deletes the app for
 * good (uninstall.ts removeAppBySlug), so nothing about it may outlive it.
 * Deliberately KEPT: winCageGrants (a revoke that failed stays recorded so a
 * later copy with the same SID retries it - revokeUninstalledWinCageGrants runs
 * first and drops the revoked ones) and every Kit-level setting.
 */
export function forgetAppState(context: ContextServer, appId: string, locationRoot: string): void {
  const prefix = `${appId}/`;
  const without = <T>(map: Record<string, T> | undefined): Record<string, T> => {
    const out: Record<string, T> = { ...(map ?? {}) };
    for (const key of Object.keys(out)) {
      if (key === appId || key.startsWith(prefix)) delete out[key];
    }
    return out;
  };
  const root = path.resolve(locationRoot);
  updateConfig(context, (cfg) => {
    const bindings: Record<string, string> = { ...(cfg.appIdByLocation ?? {}) };
    for (const [location, id] of Object.entries(bindings)) {
      const loc = path.resolve(location);
      if (id === appId && (loc === root || loc.startsWith(root + path.sep)))
        delete bindings[location];
    }
    return {
      containment: without(cfg.containment),
      applyMode: without(cfg.applyMode),
      runtimeMode: without(cfg.runtimeMode),
      typeCheckMode: without(cfg.typeCheckMode),
      appliedOid: without(cfg.appliedOid),
      lastGoodOid: without(cfg.lastGoodOid),
      netUnconfinedApproved: without(cfg.netUnconfinedApproved),
      cloneMeta: without(cfg.cloneMeta),
      linkedFolder: without(cfg.linkedFolder),
      reproDataCopy: without(cfg.reproDataCopy),
      dataAccess: without(cfg.dataAccess),
      outsideGuard: without(cfg.outsideGuard),
      userInstructions: without(cfg.userInstructions),
      appIdByLocation: bindings,
    };
  });
}

/**
 * What the Core remembers of `appSlug`'s start at login (an empty record when
 * nothing yet).
 */
export function readStartAtLoginRecord(appSlug: string): StartAtLoginRecord {
  const r = readConfig().startAtLogin?.[appSlug];
  return r && typeof r === 'object'
    ? { defaulted: r.defaulted === true, owned: r.owned === true }
    : {};
}

/**
 * Persist `appSlug`'s start at login record (an empty one drops the key),
 * merging into the full map so other apps' records stay.
 */
export function writeStartAtLoginRecord(
  context: ContextServer,
  appSlug: string,
  record: StartAtLoginRecord,
): void {
  updateConfig(context, (cfg) => {
    const map: Record<string, StartAtLoginRecord> = { ...(cfg.startAtLogin ?? {}) };
    if (record.defaulted || record.owned) {
      map[appSlug] = { defaulted: record.defaulted === true, owned: record.owned === true };
    } else delete map[appSlug];
    return { startAtLogin: map };
  });
}

/**
 * The app id an install LOCATION was first bound to (app-identity.ts), or null
 * if this location has never been launched. The location key is the resolved
 * app-folder path - a stable anchor the agent cannot change (core/env-decided,
 * outside the cage), unlike the manifest slug. This is what pins appId so a
 * manifest-slug change can't reset the security state.
 */
export function readAppBinding(location: string): string | null {
  const id = readConfig().appIdByLocation?.[location];
  return typeof id === 'string' && id ? id : null;
}

/**
 * Bind an install LOCATION to the app id resolved for it on first launch,
 * merging into the FULL existing map so other locations' bindings are
 * preserved. Written once (first launch); thereafter the binding pins the id
 * for that location.
 */
export function writeAppBinding(context: ContextServer, location: string, appId: string): void {
  updateConfig(context, (cfg) => ({
    appIdByLocation: { ...(cfg.appIdByLocation ?? {}), [location]: appId },
  }));
}

/**
 * Whether the user APPROVED unconfined network for this app's `run` tool (only
 * meaningful on a kernel that can't confine network - Landlock ABI < 4).
 * Default false = the safe "no network" mode. Keyed per app; the agent-editable
 * app can never set it (shell-gated IPC only).
 */
export function readNetUnconfinedApproved(appId: string): boolean {
  return readConfig().netUnconfinedApproved?.[appId] === true;
}

/**
 * Persist this app's unconfined-network approval, merging into the FULL
 * existing map so sibling apps' choices are preserved. Returns the new value.
 */
export function writeNetUnconfinedApproved(
  context: ContextServer,
  appId: string,
  approved: boolean,
): boolean {
  const next = approved === true;
  updateConfig(context, (cfg) => ({
    netUnconfinedApproved: { ...(cfg.netUnconfinedApproved ?? {}), [appId]: next },
  }));
  return next;
}

/**
 * One clone's metadata, or null if none is stored (the Core then falls back to
 * the on-disk slug as the display name). Keyed by the clone's STORE KEY.
 */
export function readCloneMeta(storeKey: string): CloneMeta | null {
  const meta = readConfig().cloneMeta?.[storeKey];
  if (!meta || typeof meta !== 'object') return null;
  const displayName = typeof meta.displayName === 'string' ? meta.displayName : '';
  const createdAt = typeof meta.createdAt === 'number' ? meta.createdAt : 0;
  if (!displayName) return null;
  return {
    displayName,
    createdAt,
    fromTemplateVersion:
      typeof meta.fromTemplateVersion === 'string' ? meta.fromTemplateVersion : null,
    ...(typeof meta.exportId === 'string' ? { exportId: meta.exportId } : {}),
    ...(meta.newApp === true ? { newApp: true } : {}),
  };
}

/**
 * Persist one clone's metadata, merging into the FULL existing map so sibling
 * clones' records are preserved. Called when a clone is created (or lazily
 * registered on first launch). Returns the record.
 */
export function writeCloneMeta(
  context: ContextServer,
  storeKey: string,
  meta: CloneMeta,
): CloneMeta {
  const next: CloneMeta = {
    displayName: meta.displayName,
    createdAt: meta.createdAt,
    fromTemplateVersion: meta.fromTemplateVersion ?? null,
    // The stable per-copy export id must SURVIVE round-trips, so a re-export
    // reuses it and the receiver updates in place. Preserve it when present.
    ...(meta.exportId ? { exportId: meta.exportId } : {}),
    ...(meta.newApp ? { newApp: true } : {}),
  };
  updateConfig(context, (cfg) => ({ cloneMeta: { ...(cfg.cloneMeta ?? {}), [storeKey]: next } }));
  return next;
}

/**
 * How many imports since the last export a linked folder record remembers (a
 * long run of imports with the export off: the oldest ones are forgotten, so
 * only their files may show as a conflict again).
 */
const LINKED_IMPORTS_MAX = 20;

const oidOrNull = (v: unknown): string | null =>
  typeof v === 'string' && /^[0-9a-f]{40}$/.test(v) ? v : null;

/**
 * Normalize an untrusted stored record (the map holds raw JSON), or null when
 * it is unusable.
 */
function normalizeLinkedFolder(v: unknown): LinkedFolderRecord | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (typeof r.folder !== 'string' || !r.folder) return null;
  return {
    folder: r.folder,
    exportOnApply: r.exportOnApply !== false,
    offerCommit: r.offerCommit !== false,
    lastExportedOid: oidOrNull(r.lastExportedOid),
    lastExportAt: typeof r.lastExportAt === 'number' ? r.lastExportAt : null,
    importedOids: Array.isArray(r.importedOids)
      ? r.importedOids
          .map(oidOrNull)
          .filter((o): o is string => o !== null)
          .slice(-LINKED_IMPORTS_MAX)
      : [],
    messageFromOid: oidOrNull(r.messageFromOid),
    commitData: r.commitData === true,
    dataFingerprint: typeof r.dataFingerprint === 'string' ? r.dataFingerprint : null,
    dataHash: typeof r.dataHash === 'string' ? r.dataHash : null,
    dataWrittenAt: typeof r.dataWrittenAt === 'number' ? r.dataWrittenAt : null,
  };
}

/**
 * One copy's linked folder record, or null when the copy is not linked.
 */
export function readLinkedFolder(storeKey: string): LinkedFolderRecord | null {
  return normalizeLinkedFolder(readConfig().linkedFolder?.[storeKey]);
}

/**
 * Every copy's linked folder (store key -> record), for the cross-copy overlap
 * checks: no two copies may link overlapping folders, and no copy may share a
 * linked folder with its assistant.
 */
export function readAllLinkedFolders(): Record<string, LinkedFolderRecord> {
  const out: Record<string, LinkedFolderRecord> = {};
  for (const [key, v] of Object.entries(readConfig().linkedFolder ?? {})) {
    const rec = normalizeLinkedFolder(v);
    if (rec) out[key] = rec;
  }
  return out;
}

/**
 * Merge a patch into one copy's record (creating it when `folder` is given),
 * keeping sibling copies' records. Returns the new record, or null when there
 * is no record to patch.
 */
export function writeLinkedFolder(
  context: ContextServer,
  storeKey: string,
  patch: Partial<LinkedFolderRecord>,
): LinkedFolderRecord | null {
  let next: LinkedFolderRecord | null = null;
  updateConfig(context, (cfg) => {
    const map: Record<string, LinkedFolderRecord> = { ...(cfg.linkedFolder ?? {}) };
    next = normalizeLinkedFolder({ ...(normalizeLinkedFolder(map[storeKey]) ?? {}), ...patch });
    if (!next) return {};
    map[storeKey] = next;
    return { linkedFolder: map };
  });
  return next;
}

/**
 * Unlink one copy (its folder and everything in it stay untouched).
 */
export function deleteLinkedFolder(context: ContextServer, storeKey: string): void {
  updateConfig(context, (cfg) => {
    const map: Record<string, LinkedFolderRecord> = { ...(cfg.linkedFolder ?? {}) };
    delete map[storeKey];
    return { linkedFolder: map };
  });
}
