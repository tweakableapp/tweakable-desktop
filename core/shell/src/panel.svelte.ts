// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// panel.svelte.ts - the assistant panel's state that its components share: the
// AI / panel config, whether Settings is open and on which section, the window
// zoom, and the Settings toast (settingsToasts). Plus saving a config change.
//==============================================================================

import type {
  AssistantConfigPatch,
  AssistantPublicConfig,
  TypeCheckMode,
} from '../../src/shell-bridge';
import type { Context } from './context.svelte';
import { createToaster } from '@yusufceng1z/ding';
import { DING_TYPE, type ToastKind } from './Toaster.svelte';

export type SettingsSection =
  | 'assistant'
  | 'chat'
  | 'ai'
  | 'containment'
  | 'malleability'
  | 'license'
  | 'global'
  | 'appearance'
  | 'history'
  | 'vcs';

export const panel = $state({
  // The AI / panel config (null until the first read).
  config: null as AssistantPublicConfig | null,
  showSettings: false,
  section: 'assistant' as SettingsSection,
  // The assistant window's zoom (its webContents zoom factor).
  zoom: 1,
  // The panel's own look (Settings > Appearance; the titlebar and the toolbar
  // follow it), seeded by App.
  theme: 'system' as 'system' | 'light' | 'dark',
  zoomControlVisible: true, // the titlebar's zoom control (Ctrl/Cmd+wheel zooms either way)
  // the toolbar's "Dev Tools" button (opens the app's developer tools)
  devToolsButtonVisible: false,
  // The type-check cadence (Settings > Malleability: when the agent's changes
  // are type-checked): App's post-turn trigger reads it, so it is seeded on
  // mount (loadTypeCheckMode), not only when the section opens.
  typeCheckMode: 'ask' as TypeCheckMode,
  // Bumped when the open section should read its data again (App's
  // refreshSection: a section switch, Settings reopened, the section
  // re-selected): a section component reloads on it.
  reload: 0,
});

/**
 * The leave guard (guardLeave, below) asks the section on screen what it still
 * holds that waits for a button (an unsaved draft): a section component
 * registers this while it is mounted - the labels for the leave prompt ([] =
 * nothing), how to drop the drafts, how to save them.
 */
export interface SectionGuard {
  pending: () => string[];
  discard: () => void;
  save: () => Promise<void>;
  /**
   * Containment: its change is APPLIED by a restart - save() restarts the app,
   * so the leave prompt offers "Restart to apply" and does not go on
   * afterwards.
   */
  byRestart?: boolean;
  /**
   * Why save() can't run right now ('' = it can), shown under the leave
   * prompt's buttons.
   */
  blocked?: () => string;
  /**
   * save() is running
   */
  busy?: () => boolean;
}
const guards = new Map<SettingsSection, SectionGuard>();

/**
 * Registers a section's guard; returns its removal (for the component's onMount
 * cleanup).
 */
export function guardSection(id: SettingsSection, guard: SectionGuard): () => void {
  guards.set(id, guard);
  return () => {
    if (guards.get(id) === guard) guards.delete(id);
  };
}
export const sectionGuard = (id: SettingsSection): SectionGuard | undefined => guards.get(id);

// --- Unapplied settings. Most settings save the moment they change, but a few
//     wait for a button: the containment level (applied by a restart), the AI
//     section's key / model / server URL, the AGENTS.md and terminal-command
//     drafts. Leaving a section reloads it on return, which would silently drop
//     such a change, so every way out of the current section - another section,
//     closing Settings, closing the assistant - first asks to apply / save it,
//     discard it, or keep editing (guardLeave; Settings.svelte shows the
//     prompt). Only the CURRENT section can hold one, since the guard runs on
//     every way out of it. Each section component answers for its own drafts
//     through its guard (guardSection above).

/**
 * What the current section still holds unsaved / unapplied, as labels for the
 * leave prompt ([] = nothing).
 */
export const sectionPending = (id: SettingsSection): string[] => sectionGuard(id)?.pending() ?? [];

export const leave = $state({
  // The open leave prompt (null = none): the section left, what it holds, and
  // the way out it guards.
  prompt: null as { section: SettingsSection; items: string[]; proceed: () => void } | null,
  busy: false, // its Save is running
  error: '', // why its Save failed
});

/**
 * Run `proceed` (the way out of the current section) now, or first ask when the
 * section holds a change.
 */
export function guardLeave(proceed: () => void): void {
  const items = panel.showSettings ? sectionPending(panel.section) : [];
  if (items.length === 0) {
    proceed();
    return;
  }
  leave.error = '';
  leave.prompt = { section: panel.section, items, proceed };
}

/**
 * Put the section's button-saved fields back to what is saved, then go on.
 */
export function leaveDiscard(): void {
  const p = leave.prompt;
  if (!p) return;
  sectionGuard(p.section)?.discard();
  leave.prompt = null;
  p.proceed();
}

/**
 * Apply / save, then go on. A change applied by a restart (Containment) has
 * nowhere to go on to.
 */
export async function leaveSave(): Promise<void> {
  const p = leave.prompt;
  if (!p) return;
  const guard = sectionGuard(p.section);
  if (guard?.byRestart) {
    leave.prompt = null;
    await guard.save();
    return;
  }
  leave.busy = true;
  leave.error = '';
  try {
    await guard?.save();
  } catch (e) {
    leave.error = e instanceof Error ? e.message : String(e);
    return;
  } finally {
    leave.busy = false;
  }
  leave.prompt = null;
  p.proceed();
}

/**
 * The Settings toast (drawn by Toaster.svelte at the top of the Settings
 * pane): every result of an action in Settings - a "Saved", a success, an
 * error, a progress line - shows as ONE message (a newer one morphs the shown
 * one into itself). It never closes by itself, except a setting's "Saved": its
 * close control does, and so does a section change or closing Settings
 * (App.svelte). Errors that belong to one field stay inline next to it.
 */
export const settingsToasts = createToaster();

let toastSeq = 0;

/**
 * The id showToast gave the toast shown last (0 = none), so closeToast(id)
 * closes only that one.
 */
let shownToast = 0;

/**
 * Shows a toast; returns its id (0 = not shown), so a progress line can be
 * closed later only if it is still the one shown. Nothing shows while Settings
 * is closed (a late result of an action the user walked away from).
 * `autoCloseMs` > 0 closes it after that delay (paused while hovered) - only a
 * setting's "Saved" does (flashSaved).
 */
export function showToast(kind: ToastKind, text: string, autoCloseMs = 0): number {
  if (!text || !panel.showSettings) return 0;
  toastSeq += 1;
  shownToast = toastSeq;
  settingsToasts.show(DING_TYPE[kind], text, { duration: autoCloseMs });
  return toastSeq;
}
export const toastOk = (text: string): void => void showToast('ok', text);
export const toastError = (text: string): void => void showToast('error', text);

/**
 * Closes the toast; with an id, only if that toast is still the one shown.
 */
export function closeToast(id?: number): void {
  if (id !== undefined && id !== shownToast) return;
  shownToast = 0;
  settingsToasts.dismiss();
}

/**
 * A setting's change was saved: "Saved", or what it now is ("Saved. The
 * assistant now uses ..."). Closes itself after SAVED_TOAST_MS, unless closed
 * or replaced before.
 */
const SAVED_TOAST_MS = 6000;

export function flashSaved(context: Context, text?: string): void {
  showToast(
    'ok',
    text || context.t('Saved', 'Enregistré', 'Gespeichert', 'Guardado', '保存しました'),
    SAVED_TOAST_MS,
  );
}

/**
 * Saves part of the config and shows "Saved" (or `saved`; false = no toast).
 * Resolves to the saved config.
 */
export async function saveConfig(
  context: Context,
  patch: AssistantConfigPatch,
  saved?: string | false,
): Promise<AssistantPublicConfig> {
  const config = await window.assistant.setConfig(patch);
  panel.config = config;
  if (saved !== false) flashSaved(context, saved);
  return config;
}

/**
 * Reads the type-check cadence (panel.typeCheckMode); a failed read leaves the
 * last known value.
 */
export async function loadTypeCheckMode(): Promise<void> {
  try {
    panel.typeCheckMode = await window.shell.getTypeCheckMode();
  } catch {
    /* leave the last known value */
  }
}

/**
 * The whole-window zoom (persisted shell-side): the titlebar's control and
 * Ctrl/Cmd+wheel (App) step it.
 */
export const ZOOM_MIN = 0.7;
export const ZOOM_MAX = 2.0;
export const ZOOM_STEP = 0.1;

export async function setZoom(next: number): Promise<void> {
  panel.zoom = await window.shell.setAssistantZoom(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next)));
}
