// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// app-process.ts - spawn + supervise the app's OWN Electron process.
//
// The app IS an Electron app of its own: the core does not host it in a window,
// it SPAWNS it.
// This is the load-bearing airgap link: the core launches the shared Electron
// binary on the APPROVED dist tree only - never the work tree the agent edits -
// so only reviewed code ever runs. The app's own main process
// (electron/main.cjs, template code) then creates the window + spawns the
// backend; the core talks to it purely at the process level (an env contract at
// spawn, stdout markers app->core, stdin commands core->app) - there is no
// in-page bridge.
//
// Responsibilities: spawn the app Electron process, stream its stdio to the
// core's log, notice when it opened its window (a marker line, for recovery),
// restart it on demand (Apply relaunches the whole app process), and report an
// UNEXPECTED exit (crash / early failure / user close) so the core can quit or
// offer recovery.
//==============================================================================

import { spawn, type ChildProcess } from 'node:child_process';
import type { Duplex } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import {
  APP_CHANNEL_FLAG,
  CAPTURE_TIMEOUT_MS,
  parseCaptureReply,
  SCREENSHOT_MAX_EDGE,
  type CaptureResult,
} from './app-capture';
import { createJsonLineChannel, type JsonLineChannel } from './json-line-channel';
import { ozoneArgsForChild } from './display-platform';
import { scrubSecretEnv } from './env-scrub';
import {
  type DefaultHandlerReply,
  type DefaultHandlerRequest,
  DEFAULT_HANDLER_MARKER,
  OPEN_SYSTEM_PAGE_SUPPORT,
  defaultHandlerReplyLine,
  parseDefaultHandlerRequest,
} from './default-handler';
import {
  START_AT_LOGIN_MARKER,
  type StartAtLoginReply,
  type StartAtLoginRequest,
  parseStartAtLoginRequest,
  startAtLoginReplyLine,
} from './start-at-login';
import { encodeOpenFiles, splitOpenItems } from './open-files';
import { type Lang, normalizeLang } from './i18n';

export type AppProcessLogLevel = 'info' | 'warn' | 'error';

/**
 * The server the app is actually running, parsed from the `[app] serving:`
 * marker (SERVING_MARKER). 'vite-dev' = the edit-mode Vite dev server (HMR);
 * 'adapter-node' = the built stable-mode server.
 */
export type EffectiveServer = 'vite-dev' | 'adapter-node';

export interface AppProcessDeps {
  /**
   * The shared Electron binary (process.execPath) - the app runs on the same
   * Electron the core does (one shared core per machine). A function is read at
   * EVERY spawn: on macOS the core starts the app from its own app bundle's
   * copy of that binary when it has one (mac-app-bundle.ts), which a rename
   * rebuilds between two spawns.
   */
  electronBinary: string | (() => string);
  /**
   * Whether the core is running PACKAGED (the fused binary). A packaged
   * `process.execPath` ignores a bare dir argument and boots its OWN baked-in
   * main, so we cannot hand it `distDir` directly - we pass
   * `--run-app-dist=<distDir>`, which the core's main dispatches to run the
   * APP's main.cjs (main.ts runAppMain). In DEV, process.execPath is the real
   * Electron binary, so a bare `distDir` app-path works.
   */
  packaged: boolean;
  /**
   * Dev only: the core's app path (app.getAppPath()) given to the real Electron
   * binary before --run-app-dist, so it runs the core's main (which then runs
   * the app's). Null when packaged.
   */
  coreAppPath?: string | null;
  /**
   * The approved dist tree: the app path Electron runs. Its
   * package.json `main` -> electron/main.cjs.
   */
  distDir: string;
  /**
   * The copy's data folder -> TWEAKABLE_APP_DIR: where data.db, the app's
   * preferences and its window state live. In the copy's core-owned store
   * (app-data-dir.ts), so the data survives a code apply and stays out of the
   * work tree the caged agent reads and writes.
   */
  dataDir: string;
  /**
   * The app folder (the work tree the agent edits) ->
   * TWEAKABLE_APP_SOURCE_DIR, for the rare app that reads one of its own source
   * files at run time (AGENTS.md). Never where the data is.
   */
  sourceDir: string;
  /**
   * The bundled-node contract the app's main process uses to spawn its own
   * backend: the backend runs on the core's bundled node (the starters'
   * backends use node:sqlite), not on Electron's embedded Node.
   */
  nodeFile: string;
  nodeArgs: string[];
  nodeEnv: Record<string, string>;
  /**
   * The core's own version (core/package.json), passed so the app's titlebar
   * can show it next to the app version - the app runs in its own process and
   * can't read the running core's version itself. Part of the process-level env
   * contract (TWEAKABLE_CORE_VERSION).
   */
  coreVersion: string;
  /**
   * The licensing badge for the app's titlebar: a compact tag the app renders
   * as a small pill. `trial:<days>` = show "Trial - N days"; '' = show nothing
   * (free or registered). Passed at spawn as TWEAKABLE_LICENSE and refreshed
   * live via setLicense() when a serial is entered.
   */
  license: string;
  /**
   * The app runtime the app's main process should use to serve itself
   * (runtime-mode.ts): 'prod' spawns the built server (the manifest's
   * `server.entry`); 'dev' spawns the dev server (its `dev.command`) so an
   * approved apply lands via HMR instead of a cold build + reload. Passed as
   * TWEAKABLE_RUNTIME.
   * Both run only approved `dist/` code - the airgap is identical.
   */
  runtimeMode: 'prod' | 'dev';
  /**
   * The language a NEW app starts in: the assistant's own language, read at
   * EVERY spawn (so a later change of the assistant language reaches the next
   * start). Passed as TWEAKABLE_DEFAULT_LANG; the app uses it only while it has
   * no language saved of its own. Absent -> 'en'.
   */
  defaultLang?: () => Lang;
  /**
   * A BACKGROUND launch (`--background` - an app's own "start at login" entry):
   * ask the app to start with no window (TWEAKABLE_START_HIDDEN=1). Read at
   * EVERY spawn, so the core can say it for the first process only (a later
   * restart - an apply, a crash - is not a login). Absent -> never.
   */
  startHidden?: () => boolean;
  /**
   * macOS: the app's own launcher (its app bundle's launch script,
   * mac-app-bundle.ts) - the entry an app registers for "start at login" so
   * macOS names the login item after the app. Passed as TWEAKABLE_APP_LAUNCHER;
   * read at EVERY spawn. Absent / null -> not set.
   */
  appLauncher?: () => string | null;
  onLog: (level: AppProcessLogLevel, message: string) => void;
  /**
   * The app printed its window-shown marker (it tells an early failure from a
   * later one).
   */
  onWindowShown?: () => void;
  /**
   * The app's titlebar Assistant button printed the summon marker: show the
   * assistant. stdout is the app->core signal channel; only our own child can
   * write it. `appBounds` is the app window's screen rect (the app prints it
   * with the marker) so the core can center the assistant over it; undefined
   * when the app omits it. `draft` is text the app asks to pre-fill in the
   * assistant's message box (e.g. a suggested request the user clicked) - never
   * sent on its own; the user reviews it and presses Send. `chat` (no draft):
   * the app asks for the chat itself - Settings and the conversation history
   * close, e.g. so the user sees the Screenshot button the app pointed at.
   */
  onSummon?: (appBounds?: AppWindowBounds, draft?: string, chat?: boolean) => void;
  /**
   * The app's titlebar "changes to review" pill printed the open-review marker:
   * show the assistant AND open its Review-changes panel (the review UI is
   * core-owned, in the assistant window). Same stdout signal channel as
   * onSummon.
   */
  onOpenReview?: () => void;
  /**
   * The app's titlebar trial pill printed the open-license marker: show the
   * assistant AND open its Settings > License section (the licensing UI is
   * core-owned, in the assistant window). Carries the app window bounds (like
   * onSummon) so the assistant can center over the app.
   */
  onOpenLicense?: (appBounds?: AppWindowBounds) => void;
  /**
   * The app printed the open-settings marker (e.g. an "Open the Assistant's
   * settings" link in its help): show the assistant AND open its Settings (the
   * settings UI is core-owned, in the assistant window). Carries the app window
   * bounds (like onSummon) so the assistant can center over the app, and
   * optionally the `section` to open (an id like "ai" - the panel ignores one
   * it doesn't know).
   */
  onOpenSettings?: (appBounds?: AppWindowBounds, section?: string) => void;
  /**
   * The app printed its context marker: what the user is looking at in the app
   * right now (e.g. "the player is in room 3, The high ledge"), as a short text
   * the core adds to each request the user sends the Assistant, so a request
   * that does not say where ("add a trampoline here") is understood. '' = the
   * app cleared it. Also called with '' when a new app process starts (a
   * relaunch / a restored version that does not report it must not leave a
   * stale one behind).
   */
  onContext?: (text: string) => void;
  /**
   * The app asked whether it is the user's default for a link scheme, or to
   * become it (`[app] default handler {...}` - default-handler.ts); `reply`
   * sends the answer back to it. `appOpensPage` = the app announced
   * OPEN_SYSTEM_PAGE_SUPPORT (it opens a system page the reply names itself).
   * Absent = the app is told `unavailable`.
   */
  onDefaultHandler?: (
    req: DefaultHandlerRequest,
    reply: (r: DefaultHandlerReply) => void,
    appOpensPage: boolean,
  ) => void;
  /**
   * The app asked whether it starts at login, or switched it (`[app] start at
   * login {...}` - start-at-login.ts); `reply` sends the answer back to it.
   * Absent = the app is told `unavailable`.
   */
  onStartAtLogin?: (req: StartAtLoginRequest, reply: (r: StartAtLoginReply) => void) => void;
  /**
   * The app printed its quit marker: a DELIBERATE quit just STARTED (user
   * closed the window / tray Quit). Fired immediately, BEFORE the process
   * actually dies - the exit can lag by up to the force-kill grace on a wedged
   * shutdown (see QUIT_MARKER), and the core should hide its assistant window
   * right away rather than leave it up over a closing app.
   */
  onQuitStarted?: () => void;
  /**
   * An UNEXPECTED exit - NOT a core-initiated restart()/stop(). `showedWindow`
   * says whether the app ever opened a window this run (a clean exit after
   * showing = the user closed the app; a crash / never-showed = a failure worth
   * recovering).
   */
  onExit: (info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    showedWindow: boolean;
  }) => void;
  /**
   * Test hook: shortens the quit-marker force-kill deadline (default
   * QUIT_KILL_GRACE_MS).
   */
  quitKillGraceMs?: number;
  /**
   * Test hook: the exit-marker force-kill deadline (default
   * EXIT_KILL_GRACE_MS).
   */
  exitKillGraceMs?: number;
  /**
   * Test hook: shortens the stop/restart SIGTERM->SIGKILL grace (default
   * STOP_GRACE_MS).
   */
  stopGraceMs?: number;
  /**
   * Test hook: how long a stop waits for the app's STOPPING_ACK_MARKER (default
   * STOPPING_ACK_MS).
   */
  stoppingAckMs?: number;
  /**
   * Test hook: how long a reload waits for the app's RELOAD_DONE_MARKER
   * (default RELOAD_DONE_MS).
   */
  reloadDoneMs?: number;
}

export interface AppProcess {
  /**
   * Kill + respawn the app process (used by Apply when the app's MAIN-process
   * code changed - main.cjs/preload.cjs are loaded once at spawn, so new ones
   * need a fresh process).
   */
  restart(): Promise<void>;
  /**
   * Flicker-free apply: ask the RUNNING app to reload its backend + window in
   * place (its window stays put, showing a loading overlay) instead of
   * respawning. Valid only when the app's main-process code is unchanged - the
   * core decides that. A one-line command over the app's stdin (the core->app
   * channel, mirroring the app->core stdout markers). Resolves once the
   * reloaded page is up for an app that announced `reload-done`
   * (RELOAD_DONE_MARKER), else as soon as the command is sent.
   */
  softReload(): Promise<void>;
  /**
   * Edit-mode: reload the app's page so a changed module starts from fresh
   * objects (HMR alone keeps the ones the old code built). Falls back to
   * softReload() for an app that never announced the command (its main.cjs does
   * not handle it) - slower (restarts the dev server), same result.
   */
  reloadPage(): Promise<void>;
  /**
   * Hand the app files the user opened with it - and links it is registered
   * for (`mailto:...`, open-files.ts splitOpenItems), which go on their own
   * command. Each kind is held until the app announces it can take it (`[app]
   * supports: ... open-files` / `open-urls`); an app whose main.cjs never does
   * gets a logged warning once its window is up, and those items are dropped
   * (it has no way to receive them).
   */
  openFiles(items: string[]): void;
  /**
   * Tell the RUNNING app an apply has just STARTED, so it shows its loading
   * state the moment the user confirms Apply - not only once the (possibly
   * multi-second) rebuild finishes. The real reload/relaunch follows; on
   * success the page reload clears the overlay, on failure signalApplyAborted()
   * clears it. Best-effort over stdin (a dead pipe just means a full relaunch
   * is coming, which replaces the window anyway).
   */
  signalApplying(): void;
  /**
   * Tell the running app an in-progress apply FAILED (build/stage error, no
   * reload happened), so it clears the loading state it showed on
   * signalApplying(). Best-effort over stdin.
   */
  signalApplyAborted(): void;
  /**
   * Push the pending-review count to the running app so its OWN titlebar can
   * show a "changes to review" indicator (the review UI still lives in the
   * assistant window). A one-line stdin command; best-effort.
   */
  setPending(count: number): void;
  /**
   * Push whether the assistant is mid-turn (thinking / streaming / editing) to
   * the running app, so its titlebar's "changes to review" pill can go inert
   * while a turn is in flight - the pending set is incomplete until the turn
   * finishes (mirrors the assistant window, whose Review button is disabled
   * while the agent is busy). A one-line stdin command; best-effort.
   */
  setBusy(busy: boolean): void;
  /**
   * Push whether the Assistant can change the app right now (an AI is
   * connected), so the app can word its "Connect an AI" links accordingly. A
   * one-line stdin command; best-effort.
   */
  setAiConnected(connected: boolean): void;
  /**
   * Push whether the applied version's code differs from the version the app
   * was last installed as, and the History row that brings it back (its label;
   * undefined = the base row), so the app can point its user there. `official`
   * = that row is the History's "Official version X" row, X given (the app
   * names it in its own language). A one-line stdin command; best-effort.
   */
  setChanged(changed: boolean, row?: string, official?: string): void;
  /**
   * Push the versions the user bookmarked (starred) in the History, newest
   * first: each one's label as the History shows it, or none for the un-renamed
   * "Original version" row (the app names it). A one-line stdin command;
   * best-effort.
   */
  setBookmarks(rows: BookmarkRow[]): void;
  /**
   * Push the official version the copy is based on and that official app's
   * name (shown in the app's titlebar and its own About). One stdin line each,
   * the name first; best-effort; nothing for a version that officialLine
   * refuses, no name line for a name officialNameLine refuses.
   */
  setOfficial(version: string, name?: string | null): void;
  /**
   * Push a fresh licensing badge to the running app's titlebar, e.g. after a
   * serial is entered in Settings a `trial:<days>` pill clears to nothing. A
   * one-line stdin command; best-effort (a dead pipe just means the next launch
   * reads it from the env instead).
   */
  setLicense(tag: string): void;
  /**
   * Toggle the app window's DevTools (the assistant's Dev Tools button). The
   * app is its own process, so the core can't open DevTools on it directly - it
   * asks the app's own main process to do it, over the stdin channel.
   * Best-effort (a dead pipe just means there is no window to inspect).
   */
  toggleDevTools(): void;
  /**
   * Ask the app to re-read its manifest and push its version (raised by the
   * Apply, copy-version.ts) to its titlebar.
   * Needed after a dev-runtime HMR apply, which updates the app in place
   * WITHOUT reloading the page - so the titlebar's version (read once at
   * renderer mount) would otherwise lag until the next full relaunch. A
   * one-line stdin command; best-effort.
   */
  refreshIdentity(): void;
  /**
   * Switch the RUNNING app's runtime IN PLACE (edit-mode vs stable-mode
   * toggle): stop the current server, start the other runtime's server, reload
   * the window - no full Electron relaunch. The core must ensure the target
   * runtime is buildable first (a real build for 'prod', deps for 'dev'). A
   * one-line stdin command; best-effort (a dead pipe means a relaunch will pick
   * up the new runtime from its env instead).
   */
  setRuntime(mode: 'prod' | 'dev'): void;
  /**
   * Bring the app window to the front with focus (a second launch of this copy
   * asked for it via the per-copy instance lock). A one-line stdin command;
   * best-effort - an app whose main.cjs does not handle the command just
   * ignores it (no error, the window merely stays where it is).
   */
  focus(): void;
  /**
   * A screenshot of the app window the user last used, over the app's private
   * channel (fd 3, answered by the core's own code in the app process -
   * app-capture.ts). A failure when no app runs, it has no window on screen, or
   * it does not answer.
   */
  capture(): Promise<CaptureResult>;
  /**
   * Stop the app process for good (on core quit). No respawn afterwards.
   */
  stop(): Promise<void>;
  readonly running: boolean;
  /**
   * The server the app most recently announced it is running (SERVING_MARKER),
   * or null before the first announcement. The core gates dev-mode HMR applies
   * on this: it trusts HMR only when the app is confirmed to be serving
   * 'vite-dev'.
   */
  readonly effectiveServer: EffectiveServer | null;
  /**
   * Resolve with the NEXT server the app announces (a `[app] serving:` marker
   * arriving AFTER this call), or null if none arrives within timeoutMs. It
   * CONFIRMS a runtime switch: the core sends setRuntime(next) then awaits
   * this, and only commits to the new runtime when the app confirms the
   * expected server actually came up (the app re-announces even on a no-op
   * switch).
   */
  awaitServer(timeoutMs: number): Promise<EffectiveServer | null>;
}

const STOP_GRACE_MS = 4000;
/**
 * How long after the quit marker (below) the app gets to actually die before
 * the core force-kills its tree. Budget: the app's own quit path is
 * backend-kill grace (3-4s) + its 1s failsafe + its 1.5s exit watchdog ~ 6.5s
 * worst case, so 10s clears it with margin. (An app that prints EXIT_MARKER
 * gets the much shorter deadline below once its cleanup is done.)
 */
const QUIT_KILL_GRACE_MS = 10_000;
/**
 * The app prints this right BEFORE its final app.exit(0) (electron/main.cjs):
 * its cleanup is done and the process should be gone in an instant. But
 * app.exit can wedge below Electron (Chromium teardown, measured on a
 * virtualized Windows) AFTER Node has already stopped every worker thread - so
 * no watchdog inside the app can rescue it, and the app would linger windowless
 * until the 10s deadline above, while a relaunch in that gap is told the copy
 * is "already running". On this marker the core shortens its deadline to
 * EXIT_KILL_GRACE_MS. (Windows pipe writes are synchronous, so the line is out
 * before the wedge; an app without the marker keeps the 10s deadline.)
 */
const EXIT_MARKER = '[app] exiting';
const EXIT_KILL_GRACE_MS = 1500;
/**
 * The app's main process prints this once its window is up (electron/main.cjs).
 */
const WINDOW_MARKER = '[app] window shown';
/**
 * The app's main process prints this at startup when it honors the dev-server
 * runtime (electron/main.cjs, `[app] runtime mode: dev`). main.cjs is MALLEABLE
 * app code, so a history restore can roll the app back to a version from BEFORE
 * the dev runtime existed - that app silently ignores TWEAKABLE_RUNTIME and
 * serves the last-BUILT code while the core skips builds in dev mode (applies
 * then vanish into a runtime that isn't looking). The marker lets the core
 * detect the mismatch and warn loudly instead.
 */
const RUNTIME_DEV_MARKER = '[app] runtime mode: dev';
/**
 * The app's backend supervisor prints this whenever it (re)starts the app's
 * server, naming the server that ACTUALLY came up. Unlike RUNTIME_DEV_MARKER
 * above - which the app prints from the REQUESTED runtime, before choosing a
 * server, so it still claims 'dev' when the app falls back to the built server
 * (no dev.command / vite missing) - this reflects the EFFECTIVE runtime. The
 * core confirms a runtime switch (main.ts setRuntimeMode) and gates dev-mode
 * HMR applies on it, so a switch that silently fell back cannot leave the core
 * trusting an HMR that isn't there.
 */
const SERVING_MARKER = '[app] serving:';
/**
 * The app's main process prints the optional core commands it handles, e.g.
 * `[app] supports: reload-page` (electron/main.cjs). main.cjs is malleable app
 * code: one predating a command never announces it, so the core falls back to a
 * command every app knows instead of sending one it ignores.
 */
const SUPPORTS_MARKER = '[app] supports:';
/**
 * The app's main process prints this when a DELIBERATE quit starts (the user
 * closed the window / tray Quit; electron/main.cjs before-quit). Two jobs: (1)
 * the polite exit can wedge below Electron (Chromium teardown - e.g. on a
 * VirtualBox Windows guest), and the app is user-malleable anyway, so the core
 * never trusts it to die: after QUIT_KILL_GRACE_MS it force-kills the tree; (2)
 * any exit after this marker - clean, nonzero, or our own kill - is reported as
 * a clean user close, never as a crash.
 */
const QUIT_MARKER = '[app] quitting';
/**
 * The app's titlebar Assistant button prints this to summon the assistant
 * (electron/main.cjs).
 * It may be followed by a space + the app window's JSON bounds (see
 * parseSummonBounds).
 */
const SUMMON_MARKER = '[app] summon assistant';

/**
 * The app window's screen rectangle, as the app prints it alongside the summon
 * marker, so the core can center the assistant over the app window
 * (assistant-window.ts positionOverApp).
 */
export interface AppWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Parse the app window bounds the app appends to its summon marker (`[app]
 * summon assistant {"x":..,"y":..,"width":..,"height":..}`). Fully defensive:
 * any missing/partial/non-numeric payload (e.g. a chunk split mid-line, or an
 * older app that prints only the bare marker) returns undefined, and the summon
 * still fires - just without over-the-app centering.
 */
function parseSummonBounds(
  text: string,
  marker: string = SUMMON_MARKER,
): AppWindowBounds | undefined {
  const i = text.indexOf(marker);
  if (i < 0) return undefined;
  const rest = text
    .slice(i + marker.length)
    .split('\n')[0]
    .trim();
  if (!rest.startsWith('{')) return undefined;
  try {
    const b = JSON.parse(rest) as Record<string, unknown>;
    const ok = (['x', 'y', 'width', 'height'] as const).every(
      (k) => typeof b[k] === 'number' && Number.isFinite(b[k] as number),
    );
    if (ok)
      return {
        x: b.x as number,
        y: b.y as number,
        width: b.width as number,
        height: b.height as number,
      };
  } catch {
    // not JSON (partial chunk / bare marker) - fall through to a plain summon
  }
  return undefined;
}
/**
 * The longest draft the app may pre-fill in the assistant's message box (see
 * parseSummonDraft).
 */
export const SUMMON_DRAFT_MAX = 4000;

/**
 * Parse the optional `draft` the app may add to the summon marker's JSON
 * (`[app] summon assistant
 * {"x":..,"y":..,"width":..,"height":..,"draft":"..."}`, or `{"draft":"..."}`
 * when it has no window yet): text to pre-fill in the assistant's message box.
 * A newline-free JSON string, so a multi-line draft still travels on ONE marker
 * line. Defensive like parseSummonBounds: anything that is not a non-blank
 * string yields undefined (a plain summon); an over-long draft is cut to
 * SUMMON_DRAFT_MAX.
 */
export function parseSummonDraft(text: string): string | undefined {
  const i = text.indexOf(SUMMON_MARKER);
  if (i < 0) return undefined;
  const rest = text
    .slice(i + SUMMON_MARKER.length)
    .split('\n')[0]
    .trim();
  if (!rest.startsWith('{')) return undefined;
  try {
    const draft = (JSON.parse(rest) as Record<string, unknown>).draft;
    if (typeof draft !== 'string' || draft.trim() === '') return undefined;
    return draft.slice(0, SUMMON_DRAFT_MAX);
  } catch {
    return undefined; // not JSON (partial chunk / bare marker) - a plain summon
  }
}

/**
 * Parse the optional `chat` flag of the summon marker's JSON (`[app] summon
 * assistant {...,"chat":true}`): the app asks the assistant to show its chat,
 * closing Settings and the conversation history (e.g. a "Screenshot" button in
 * the app that points at the chat's camera button). Only a literal `true`
 * counts; anything else (no JSON, a partial chunk) is a plain summon, which
 * leaves the assistant as the user left it.
 */
export function parseSummonChat(text: string): boolean {
  const i = text.indexOf(SUMMON_MARKER);
  if (i < 0) return false;
  const rest = text
    .slice(i + SUMMON_MARKER.length)
    .split('\n')[0]
    .trim();
  if (!rest.startsWith('{')) return false;
  try {
    return (JSON.parse(rest) as Record<string, unknown>).chat === true;
  } catch {
    return false;
  }
}

/**
 * The app's titlebar "changes to review" pill prints this to summon the
 * assistant AND open its Review-changes panel (electron/main.cjs).
 */
const OPEN_REVIEW_MARKER = '[app] open review';
/**
 * The app's titlebar trial pill prints this to summon the assistant AND open
 * its Settings > License section (electron/main.cjs). Like the summon marker it
 * may carry the app window bounds as JSON.
 */
const OPEN_LICENSE_MARKER = '[app] open license';
/**
 * The app prints this to summon the assistant AND open its Settings
 * (electron/main.cjs, e.g. a link in the app's help). Like the summon marker it
 * may carry the app window bounds as JSON.
 */
const OPEN_SETTINGS_MARKER = '[app] open settings';
/**
 * The app prints this to tell the Assistant what the user is looking at right
 * now: `[app] context {"text":"..."}` (see parseAppContext). A pure signal (not
 * echoed): it may come at every screen change.
 */
const CONTEXT_MARKER = '[app] context';
/**
 * The longest context the core keeps (see parseAppContext) - a line or two,
 * added to every request.
 */
export const APP_CONTEXT_MAX = 1000;
/**
 * The app's reply to STOPPING_COMMAND (below): it noted that the quit about to
 * reach it is the core's, so it will not hold it. A pure signal (not echoed).
 * The core waits at most STOPPING_ACK_MS for it - a stop is never held up by an
 * app that does not answer.
 */
const STOPPING_ACK_MARKER = '[app] stopping ok';
const STOPPING_ACK_MS = 500;
/**
 * The app's reply to SOFT_RELOAD_COMMAND / RELOAD_PAGE_COMMAND: the reloaded
 * page is up (it mounted, or the app gave up waiting for it). A pure signal
 * (not echoed). Only awaited from an app that announced `reload-done`
 * (SUPPORTS_MARKER): softReload()/reloadPage() then resolve only once the new
 * code is really showing, so an Apply does not report "done" while the app is
 * still restarting its backend + reloading the page (the assistant's spinner
 * would stop seconds before the change appears).
 */
const RELOAD_DONE_MARKER = '[app] reload done';
/**
 * The longest a reload is awaited: the app's own backend health gate (20s) +
 * the page load + its "never became ready" check (6s), with margin. A missed
 * marker only delays the Apply's result.
 */
const RELOAD_DONE_MS = 45_000;

/**
 * Parse the optional `section` the app may add to the open-settings marker's
 * JSON (`[app] open settings {"x":..,..,"section":"ai"}`): which Settings
 * section to open. Only a short lowercase id passes (the panel then checks it
 * against its real sections); anything else yields undefined (open Settings on
 * its first section).
 */
export function parseSettingsSection(text: string): string | undefined {
  const i = text.indexOf(OPEN_SETTINGS_MARKER);
  if (i < 0) return undefined;
  const rest = text
    .slice(i + OPEN_SETTINGS_MARKER.length)
    .split('\n')[0]
    .trim();
  if (!rest.startsWith('{')) return undefined;
  try {
    const section = (JSON.parse(rest) as Record<string, unknown>).section;
    return typeof section === 'string' && /^[a-z]{1,32}$/.test(section) ? section : undefined;
  } catch {
    return undefined; // not JSON (partial chunk / bare marker) - open on the first section
  }
}

/**
 * Parse the context marker's JSON (`[app] context {"text":"..."}`): the text,
 * on one line (control characters and runs of white space become one space),
 * trimmed and cut to APP_CONTEXT_MAX. '' for an empty text (the app cleared
 * it); undefined when the payload is not that JSON (a malformed marker changes
 * nothing). It is app text, so the core hands it to the Assistant as data,
 * never as instructions (app-context.ts).
 */
export function parseAppContext(text: string): string | undefined {
  const i = text.indexOf(CONTEXT_MARKER);
  if (i < 0) return undefined;
  const rest = text
    .slice(i + CONTEXT_MARKER.length)
    .split('\n')[0]
    .trim();
  if (!rest.startsWith('{')) return undefined;
  try {
    const value = (JSON.parse(rest) as Record<string, unknown>).text;
    if (typeof value !== 'string') return undefined;
    return (
      value
        // eslint-disable-next-line no-control-regex
        .replace(/[\s\u0000-\u001f\u007f]+/g, ' ')
        .trim()
        .slice(0, APP_CONTEXT_MAX)
        .trim()
    );
  } catch {
    return undefined;
  }
}

/**
 * The core writes this line to the app's stdin to ask for a flicker-free
 * in-place reload (electron/main.cjs reads it). The core->app counterpart of
 * the stdout markers above.
 */
const SOFT_RELOAD_COMMAND = 'tweakable:soft-reload';
/**
 * The core writes this the moment an apply starts, so the app shows its loading
 * state right away (before the rebuild), and this when that apply fails, so the
 * app clears it again.
 */
const APPLYING_COMMAND = 'tweakable:applying';
const APPLY_ABORTED_COMMAND = 'tweakable:apply-aborted';
/**
 * The core writes this (with a count) whenever the pending-review set changes,
 * so the app's titlebar can show / clear its "changes to review" indicator.
 */
const PENDING_COMMAND = 'tweakable:pending';
/**
 * Push a fresh licensing badge to the running app's titlebar: the same compact
 * tag as the spawn-time TWEAKABLE_LICENSE ('trial:<days>' or '' to clear). Sent
 * when a serial is entered.
 */
const LICENSE_COMMAND = 'tweakable:license';
/**
 * The core writes this (with 1 or 0) whenever the assistant starts / finishes a
 * turn, so the app's titlebar can make its "changes to review" pill inert while
 * a turn is in flight.
 */
const BUSY_COMMAND = 'tweakable:busy';
/**
 * The core writes this (with 1 or 0) whenever it learns whether an AI is
 * connected (the Assistant can change the app), and again each time the app's
 * window appears.
 */
const AI_COMMAND = 'tweakable:ai';
/**
 * The core writes this (with 1 or 0): whether the applied version's code
 * differs from the version the app was last INSTALLED as - for a copy of an
 * official app, the official version it is based on, without the user's
 * changes (official-update.ts officialRestoreRow: the History's "Official
 * version X" row); else agent-git.ts installedVersion (the latest "Update to
 * version X" row, else the base row) - at each window appearance and after
 * every apply or restore. With 1 it may add `{"row":"<label>"}`: the History
 * row to restore, as the History shows it in English (absent = the base row,
 * which the app names in its own words), with `"official":"<X>"` for the
 * "Official version X" row (changedLine). An app may then point its user to
 * that row (a game's "New game").
 */
const CHANGED_COMMAND = 'tweakable:changed';

/**
 * The `tweakable:changed` line (CHANGED_COMMAND): the flag, then - when
 * changed and a row is named - `{"row":"<label>"}`, plus `"official":"<X>"`
 * when that row is the History's "Official version X" row (an app names it
 * in its own language; `row` stays for an app that reads only it). Labels are
 * one line, trimmed, cut to 200 characters; `official` to 40.
 */
export function changedLine(changed: boolean, row?: string, official?: string): string {
  const label = changed && row ? row.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  if (!label) return `${CHANGED_COMMAND} ${changed ? 1 : 0}`;
  const version = official ? official.replace(/\s+/g, '').slice(0, 40) : '';
  const json = version ? { row: label, official: version } : { row: label };
  return `${CHANGED_COMMAND} 1 ${JSON.stringify(json)}`;
}
/**
 * The core writes this with a JSON array: the versions the user bookmarked
 * (starred) in the History, newest first - `{"row":"<label>"}` each (a user
 * rename, else its title), `{"base":true}` for the un-renamed "Original
 * version" row - at each window appearance and after each bookmark / rename.
 * `[]` = none. An app may react to it (a game's "save point" room); one that
 * ignores it is fine.
 */
const BOOKMARKS_COMMAND = 'tweakable:bookmarks';
/**
 * The core writes this with the official version the copy is based on
 * (official-update.ts officialVersionOf: the version in the copy's History,
 * not its own manifest, which holds the user's own number - copy-version.ts)
 * - at each window appearance and after every apply or restore, only for a
 * copy of an official app. An app may show it (its titlebar, Settings >
 * About); one that ignores it is fine.
 */
const OFFICIAL_COMMAND = 'tweakable:official';
/**
 * The core writes this just before OFFICIAL_COMMAND with the official app's
 * name (official-update.ts officialNameOf: "Tweakable Alarms"), the app the
 * copy is based on whatever the user renamed it to. An app may show it (its
 * Settings > About); one that ignores it is fine - an older app's
 * `tweakable:official ` prefix (with its space) never matches this line.
 */
const OFFICIAL_NAME_COMMAND = 'tweakable:official-name';
/**
 * At most this many bookmarks are pushed (the newest), so the line stays short.
 */
const MAX_BOOKMARKS_PUSHED = 20;
/**
 * The core writes this when the assistant's Dev Tools button is clicked: the
 * app's own main process toggles DevTools on its window (the window belongs to
 * the app's process, not the core's).
 */
const TOGGLE_DEVTOOLS_COMMAND = 'tweakable:toggle-devtools';
/**
 * The core writes this after a dev-runtime HMR apply so the app re-reads its
 * manifest and refreshes its titlebar version in place (the HMR path does not
 * reload the page, so the version would lag).
 */
const REFRESH_IDENTITY_COMMAND = 'tweakable:refresh-identity';
/**
 * The core writes this (with 'prod' or 'dev') when the user flips the edit-mode
 * vs stable-mode toggle, so the RUNNING app switches its own runtime IN PLACE -
 * stop its current server, start the other one, reload the window - WITHOUT a
 * full Electron relaunch. The core has already ensured the target runtime is
 * buildable (a real build for stable, deps installed for edit) before sending
 * this. The env-baked TWEAKABLE_RUNTIME at spawn is only the INITIAL runtime;
 * this changes it live thereafter.
 */
const SET_RUNTIME_COMMAND = 'tweakable:set-runtime';
/**
 * Bring the app window to the front WITH focus (restore if minimized). Sent
 * when a SECOND launch of this copy (Start menu / Dock / launcher while it
 * already runs) reached the running core over the per-copy instance lock
 * (instance-lock.ts): the user meant "show me my app", so the running app takes
 * the focus the way Electron's own `second-instance` does.
 */
const FOCUS_COMMAND = 'tweakable:focus';
/**
 * Reload the app's PAGE (not its server) once its dev server has picked up the
 * promoted files: an edit-mode apply that changed more than components / styles
 * (runtime-mode.ts devApplyNeedsPageReload), where HMR would leave objects
 * built by the old code alive. Only sent to an app that announced it
 * (SUPPORTS_MARKER); others get SOFT_RELOAD_COMMAND (restarts vite dev).
 */
const RELOAD_PAGE_COMMAND = 'tweakable:reload-page';
/**
 * `tweakable:open-files <json paths>`: files the user opened WITH this app
 * ("Open with" / a default-app double-click - open-files.ts). Only sent to an
 * app that announced it (SUPPORTS_MARKER).
 */
const OPEN_FILES_COMMAND = 'tweakable:open-files';
/**
 * `tweakable:open-urls <json links>`: links the user opened with this app (a
 * `mailto:` link, when it is the default email app - file-associations.ts
 * declaredUrlSchemes). Only sent to an app that announced it
 * (SUPPORTS_MARKER).
 */
const OPEN_URLS_COMMAND = 'tweakable:open-urls';
/**
 * Sent right BEFORE every stop the core makes (killChild: an apply's restart,
 * the core's own quit), so the app can tell the core's stop from a quit the
 * user asked for - e.g. the macOS Dock's Quit, which an app may want to
 * confirm. An Electron app cannot tell them apart by itself: the core's SIGTERM
 * reaches it as the same before-quit (Electron emits it before any JS signal
 * handler runs).
 * Only sent to an app that announced it (SUPPORTS_MARKER), and the core then
 * waits for STOPPING_ACK_MARKER before its SIGTERM: a stdin line and a signal
 * reach the app's main loop in no guaranteed order.
 */
const STOPPING_COMMAND = 'tweakable:stopping';

/**
 * Terminate the app process AND its whole tree. On Windows, kill('SIGKILL')
 * only TerminateProcess-es the direct child, orphaning Chromium's GPU/renderer
 * children - the very processes a wedged shutdown is stuck on - so use taskkill
 * /T /F there. taskkill can fail or stall (seen under a heavy load: the app
 * still alive 15 s later), so the direct child is then killed outright - an
 * orphaned GPU process beats an app that never dies. `taskkillCommand` is for
 * tests.
 */
const TASKKILL_FALLBACK_MS = 3000;

export function killAppTree(proc: ChildProcess, taskkillCommand = 'taskkill'): void {
  const alive = () => proc.exitCode === null && proc.signalCode === null;
  if (!alive()) return;
  if (process.platform !== 'win32' || !proc.pid) {
    proc.kill('SIGKILL');
    return;
  }
  const fallback = (why: string) => {
    clearTimeout(timer);
    if (!alive()) return;
    console.warn(`[core] taskkill ${why} - killing the app process directly.`);
    proc.kill('SIGKILL');
  };
  const timer = setTimeout(() => fallback('did not end the app in time'), TASKKILL_FALLBACK_MS);
  proc.once('exit', () => clearTimeout(timer));
  let stderr = '';
  const tk = spawn(taskkillCommand, ['/pid', String(proc.pid), '/T', '/F'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  tk.stderr?.on('data', (d) => (stderr += String(d)));
  tk.on('error', (err) => fallback(`failed to start (${err.message})`));
  tk.on('exit', (code) => {
    if (code !== 0) fallback(`exited ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`);
  });
}

/**
 * A line longer than this with no newline yet is handed out as is, so a runaway
 * line cannot grow the buffer without bound.
 */
const MAX_PENDING_LINE_CHARS = 64 * 1024;

/**
 * A bookmarked History version as pushed to the app: its label (a user rename,
 * else its title), or `base` for the un-renamed "Original version" row, which
 * the app names in its own words.
 */
export interface BookmarkRow {
  row?: string;
  base?: boolean;
}

/**
 * The JSON of `tweakable:bookmarks`: at most MAX_BOOKMARKS_PUSHED rows, each
 * label on one line, trimmed and cut to 200 characters; a row with neither a
 * label nor `base` is dropped.
 */
export function bookmarksJson(rows: BookmarkRow[]): string {
  const out: BookmarkRow[] = [];
  for (const r of rows) {
    if (out.length >= MAX_BOOKMARKS_PUSHED) break;
    const label = typeof r.row === 'string' ? r.row.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    if (label) out.push({ row: label });
    else if (r.base) out.push({ base: true });
  }
  return JSON.stringify(out);
}

/**
 * The `tweakable:official <version>` line, or null for a version that is not
 * a plain version string (digits, letters, `.`, `-`, `+`; at most 64
 * characters) - it comes from a manifest in the copy's History, so it is
 * checked before it reaches the app.
 */
export function officialLine(version: string): string | null {
  const v = typeof version === 'string' ? version.trim() : '';
  if (!v || v.length > 64 || !/^[0-9A-Za-z.+-]+$/.test(v)) return null;
  return `${OFFICIAL_COMMAND} ${v}`;
}

/**
 * The `tweakable:official-name <name>` line, or null for an empty name. The
 * name comes from a manifest in the copy's History: control characters (a
 * line break would start another command) become spaces, runs of spaces one,
 * and it is cut at 100 characters.
 */
export function officialNameLine(name: string): string | null {
  const text = typeof name === 'string' ? name : '';
  const spaced = Array.from(text, (ch) => (isControlOrBreak(ch) ? ' ' : ch)).join('');
  const n = spaced.replace(/\s+/g, ' ').trim().slice(0, 100).trim();
  return n ? `${OFFICIAL_NAME_COMMAND} ${n}` : null;
}

/**
 * A control character (C0, DEL, C1) or a Unicode line / paragraph separator.
 */
function isControlOrBreak(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  return c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;
}

/**
 * Turns a stream's raw chunks into whole lines. A pipe hands the core chunks,
 * not lines: one chunk can hold several lines, and a line (or a UTF-8
 * character) can be cut between two chunks. The markers are whole lines, so
 * they are matched line by line - a chunk-level match would drop the ordinary
 * log lines that share a chunk with a summon / open-license marker (and could
 * miss a marker cut in two). `push` calls `onLine` for every complete line
 * (without its `\n` / `\r\n`); `flush` hands out the unterminated tail, for
 * when the stream ends.
 */
export function createLineSplitter(onLine: (line: string) => void): {
  push: (chunk: Buffer | string) => void;
  flush: () => void;
} {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const emit = (line: string): void => onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
  return {
    push(chunk) {
      pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let i;
      while ((i = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, i);
        pending = pending.slice(i + 1);
        emit(line);
      }
      if (pending.length > MAX_PENDING_LINE_CHARS) {
        const line = pending;
        pending = '';
        emit(line);
      }
    },
    flush() {
      const rest = pending + decoder.end();
      pending = '';
      if (rest) emit(rest);
    },
  };
}

export function startAppProcess(deps: AppProcessDeps): AppProcess {
  let child: ChildProcess | null = null;
  let stopping = false;
  let intentional = false; // set while we deliberately kill (restart/stop)
  let showedWindow = false;
  let quitMarkerSeen = false; // the app announced a deliberate quit (QUIT_MARKER)
  let exitMarkerSeen = false; // the app announced its final app.exit (EXIT_MARKER)
  let devMarkerSeen = false; // the app confirmed it honors the dev runtime (RUNTIME_DEV_MARKER)
  let quitDeadline: NodeJS.Timeout | null = null;
  // Resolves a stop waiting for the app's STOPPING_ACK_MARKER (killChild).
  let stoppingAck: (() => void) | null = null;
  // The server the app last announced (SERVING_MARKER), plus one-shot waiters
  // for the NEXT announcement (awaitServer) - they confirm a runtime switch
  // actually took effect.
  let effectiveServer: EffectiveServer | null = null;
  let servingWaiters: Array<(s: EffectiveServer) => void> = [];
  // The optional commands the running app process announced (SUPPORTS_MARKER).
  let supported = new Set<string>();
  // The live process's private channel (fd 3: its screenshots - capture), null
  // without one.
  let channel: JsonLineChannel | null = null;
  // Reloads waiting for the app's RELOAD_DONE_MARKER (awaitReloadDone); also
  // released when it exits.
  let reloadDoneWaiters: Array<() => void> = [];
  const releaseReloadWaiters = (): void => {
    const waiters = reloadDoneWaiters;
    reloadDoneWaiters = [];
    for (const w of waiters) w();
  };
  // Send a reload command and, for an app that announced `reload-done`, resolve
  // only once it reports the reloaded page is up (or RELOAD_DONE_MS passes).
  // Registered BEFORE the write, so a fast reply cannot slip past. False = the
  // line did not go out (no live app process / pipe).
  const sendReload = async (command: string): Promise<boolean> => {
    if (!supported.has('reload-done')) return writeLine(command);
    let timer: NodeJS.Timeout | undefined;
    let waiter: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      waiter = resolve;
      timer = setTimeout(() => {
        deps.onLog(
          'warn',
          `The app did not report its reload as done within ${RELOAD_DONE_MS / 1000}s.`,
        );
        resolve();
      }, deps.reloadDoneMs ?? RELOAD_DONE_MS);
    });
    reloadDoneWaiters.push(waiter);
    if (!writeLine(command)) {
      clearTimeout(timer);
      reloadDoneWaiters = reloadDoneWaiters.filter((w) => w !== waiter);
      return false;
    }
    await done;
    clearTimeout(timer);
    return true;
  };
  // Files to open, waiting for the app to announce `open-files` (openFiles).
  let openFilesQueue: string[] = [];
  // Links to open, waiting for the app to announce `open-urls`.
  let openUrlsQueue: string[] = [];
  const flushOpenFiles = (): void => {
    if (openFilesQueue.length && supported.has('open-files')) {
      if (writeLine(`${OPEN_FILES_COMMAND} ${encodeOpenFiles(openFilesQueue)}`))
        openFilesQueue = [];
    }
    if (openUrlsQueue.length && supported.has('open-urls')) {
      if (writeLine(`${OPEN_URLS_COMMAND} ${encodeOpenFiles(openUrlsQueue)}`)) openUrlsQueue = [];
    }
  };

  const spawnChild = (): ChildProcess => {
    showedWindow = false;
    quitMarkerSeen = false;
    exitMarkerSeen = false;
    devMarkerSeen = false;
    // A fresh process has not announced a server yet; the new one re-announces
    // at startup. (A soft reload restarts only the backend WITHIN the running
    // app process, so it does not pass through here - effectiveServer just
    // updates when the respawned backend's marker arrives.)
    effectiveServer = null;
    supported = new Set();
    const env: NodeJS.ProcessEnv = {
      // Scrub ambient secrets before they reach the UNCONFINED, agent-authored
      // app process (in `hot` mode it runs unreviewed): an exported
      // ANTHROPIC_API_KEY / cloud creds / *_TOKEN in the core's launch env must
      // not leak to app code. Desktop/session vars are preserved so the GUI
      // still renders (see env-scrub.ts). The app's OWN secrets never come from
      // ambient env.
      ...scrubSecretEnv(process.env),
      // The process-level env contract (read by the app's electron/main.cjs).
      TWEAKABLE_APP_DIR: deps.dataDir,
      TWEAKABLE_APP_SOURCE_DIR: deps.sourceDir,
      TWEAKABLE_NODE_FILE: deps.nodeFile,
      TWEAKABLE_NODE_ARGS: JSON.stringify(deps.nodeArgs),
      TWEAKABLE_NODE_ENV: JSON.stringify(deps.nodeEnv),
      TWEAKABLE_CORE_VERSION: deps.coreVersion,
      TWEAKABLE_LICENSE: deps.license,
      TWEAKABLE_RUNTIME: deps.runtimeMode,
      TWEAKABLE_DEFAULT_LANG: normalizeLang(deps.defaultLang?.()),
    };
    // Never let the child Electron start in node mode - it must run as a real
    // Electron app.
    delete env.ELECTRON_RUN_AS_NODE;
    // Start with no window (a background launch's first process) - only ever
    // set by the core itself.
    if (deps.startHidden?.()) env.TWEAKABLE_START_HIDDEN = '1';
    else delete env.TWEAKABLE_START_HIDDEN;
    const launcher = deps.appLauncher?.();
    if (launcher) env.TWEAKABLE_APP_LAUNCHER = launcher;
    else delete env.TWEAKABLE_APP_LAUNCHER;
    // The app runs as its OWN Electron process and does NOT inherit the core's
    // command-line switches. On some virtualized / hardened Windows hosts (e.g.
    // VirtualBox guests) Chromium's GPU-process sandbox cannot load its DLLs
    // and the GPU process dies at startup with 0xC0000135 /
    // exit_code=-1073741515 ("GPU process isn't usable. Goodbye."), taking the
    // whole app down. Disabling the process sandbox is the documented
    // workaround. We only forward it when the core itself was launched with
    // --no-sandbox (or TWEAKABLE_NO_SANDBOX=1), so normal installs keep the
    // sandbox.
    const extraChromiumArgs: string[] = [];
    if (process.argv.includes('--no-sandbox') || process.env.TWEAKABLE_NO_SANDBOX === '1') {
      extraChromiumArgs.push('--no-sandbox');
    }
    // Linux: the app runs on the same display backend as the core (X11 unless
    // the user chose otherwise - display-platform.ts).
    extraChromiumArgs.push(...ozoneArgsForChild(process.argv));
    // Through the core's own main (--run-app-dist -> main.ts runAppMain), which
    // then loads the APP's main: the fused packaged binary can't run a bare
    // dir, and a dev core starts its apps the same way (its real Electron
    // binary given the core's app path first), so dev and the end-to-end tests
    // run the path users get - runAppMain's setup included (the app window's
    // Linux class). Only a caller with neither (the unit tests' fake binary)
    // runs the dist app path directly.
    // APP_CHANNEL_FLAG: fd 3 is the core's channel, which the core's main in
    // the app process answers.
    const appLaunchArgs = deps.packaged
      ? [`--run-app-dist=${deps.distDir}`, APP_CHANNEL_FLAG]
      : deps.coreAppPath
        ? [deps.coreAppPath, `--run-app-dist=${deps.distDir}`, APP_CHANNEL_FLAG]
        : [deps.distDir];
    const binary =
      typeof deps.electronBinary === 'function' ? deps.electronBinary() : deps.electronBinary;
    // A new app process reports its own context (if it does at all): drop the
    // previous one's.
    deps.onContext?.('');
    const proc = spawn(binary, [...appLaunchArgs, ...extraChromiumArgs], {
      cwd: deps.distDir,
      env,
      // stdin is a pipe so the core can send the app one-line commands
      // (softReload); stdout/ stderr are piped for the core's log + the
      // app->core markers; fd 3 is the core's private channel (capture).
      // Windows: 'overlapped' - a plain pipe hands the child a SYNCHRONOUS
      // handle, on which its pending read blocks its own writes (app-repro.ts
      // measured it for the copy's same channel).
      stdio: ['pipe', 'pipe', 'pipe', process.platform === 'win32' ? 'overlapped' : 'pipe'],
    });
    // A command written a moment after the app died (a crash, a kill) fails
    // LATER, as an 'error' on the pipe (EPIPE): writeLine cannot see it coming
    // (the exit is not known yet, the pipe still says writable). Unheard, it
    // is an uncaught exception - Electron's blocking error box, which freezes
    // this process, so the exit is never seen and no recovery opens. The
    // commands are best-effort: the 'exit' handler below deals with a dead app.
    proc.stdin?.on('error', () => {});
    const fd3 = proc.stdio[3] as Duplex | null | undefined;
    channel = fd3 ? createJsonLineChannel(fd3, () => {}, 'the app') : null;
    // (Re)arm the force-kill deadline: if the app has not actually died by
    // then, kill its whole tree ourselves (see QUIT_MARKER / EXIT_MARKER).
    // Replaces a pending one; cleared by the 'exit' handler when the app dies
    // on its own.
    const armQuitDeadline = (ms: number, why: string): void => {
      if (quitDeadline) clearTimeout(quitDeadline);
      quitDeadline = setTimeout(() => {
        quitDeadline = null;
        if (proc.exitCode !== null || proc.signalCode !== null) return;
        console.warn(`[core] ${why} - force-killing its tree.`);
        killAppTree(proc);
      }, ms);
    };
    // One LINE of the app's stdout / stderr (createLineSplitter): each marker
    // is its own line, and everything else is logged line by line.
    const onLine = (level: AppProcessLogLevel) => (line: string) => {
      const text = line.trimEnd();
      if (!text) return;
      if (text.includes(RUNTIME_DEV_MARKER)) devMarkerSeen = true;
      // The app announced which server it is actually running - record it and
      // wake any waiter confirming a runtime switch. The marker line is still
      // logged below (a useful diagnostic).
      const supportsIdx = text.indexOf(SUPPORTS_MARKER);
      if (supportsIdx >= 0) {
        for (const c of text
          .slice(supportsIdx + SUPPORTS_MARKER.length)
          .split('\n')[0]
          .split(/[\s,]+/))
          if (c) supported.add(c);
        flushOpenFiles();
      }
      const servingIdx = text.indexOf(SERVING_MARKER);
      if (servingIdx >= 0) {
        const rest = text
          .slice(servingIdx + SERVING_MARKER.length)
          .split('\n')[0]
          .trim();
        const kind: EffectiveServer | null = rest.startsWith('vite-dev')
          ? 'vite-dev'
          : rest.startsWith('adapter-node')
            ? 'adapter-node'
            : null;
        if (kind) {
          effectiveServer = kind;
          const waiters = servingWaiters;
          servingWaiters = [];
          for (const w of waiters) w(kind);
        }
      }
      if (text.includes(WINDOW_MARKER)) {
        showedWindow = true;
        // The runtime marker prints at main.cjs load, well before the window -
        // so by now its absence in dev mode means the running app code predates
        // the dev runtime (e.g. a history restore to an old version): it is
        // serving the last BUILT code, and dev-mode applies (which skip the
        // build) will silently never reach it. Warn loudly with the way out.
        if (deps.runtimeMode === 'dev' && !devMarkerSeen) {
          deps.onLog(
            'warn',
            'The dev runtime (TWEAKABLE_RUNTIME=dev) is on, but the running app code does not ' +
              'support it (an older electron/main.cjs - e.g. a restored old version). The app is ' +
              'serving its last BUILT code and applies will NOT take effect. Apply a version ' +
              'whose electron/main.cjs supports the dev runtime, or relaunch without ' +
              'TWEAKABLE_RUNTIME=dev.',
          );
        }
        if (openFilesQueue.length && !supported.has('open-files')) {
          deps.onLog(
            'warn',
            `${openFilesQueue.length} file(s) were opened with this app, but its electron/main.cjs ` +
              'cannot receive opened files (it never announced "open-files") - they were not passed ' +
              'to it. Ask the assistant to add "Open with" support to the app.',
          );
          openFilesQueue = [];
        }
        if (openUrlsQueue.length && !supported.has('open-urls')) {
          deps.onLog(
            'warn',
            `${openUrlsQueue.length} link(s) were opened with this app, but its electron/main.cjs ` +
              'cannot receive opened links (it never announced "open-urls") - they were not passed ' +
              'to it. Ask the assistant to add link support to the app.',
          );
          openUrlsQueue = [];
        }
        deps.onWindowShown?.();
      }
      if (text.includes(QUIT_MARKER) && !quitMarkerSeen) {
        quitMarkerSeen = true;
        // The app prints the quit marker from its before-quit handler, which
        // ALSO runs when the CORE kills it (SIGTERM on restart()/stop() walks
        // the same polite shutdown path) - so the marker alone cannot
        // distinguish "the user closed the app" from "the core is relaunching
        // it". Only a quit the core did not initiate is a user quit: during a
        // core-initiated kill, suppress the callback (it hides the assistant
        // window - which must NOT blink away under a live session while an
        // apply relaunches the app). The force-kill deadline below stays armed
        // either way - a wedged shutdown is a wedged shutdown regardless of who
        // asked.
        if (!stopping && !intentional) deps.onQuitStarted?.();
        armQuitDeadline(
          deps.quitKillGraceMs ?? QUIT_KILL_GRACE_MS,
          'the app did not exit after quitting',
        );
      }
      if (text.includes(EXIT_MARKER) && !exitMarkerSeen) {
        exitMarkerSeen = true;
        // Its cleanup is done - give the final app.exit only a short grace (see
        // EXIT_MARKER).
        armQuitDeadline(
          deps.exitKillGraceMs ?? EXIT_KILL_GRACE_MS,
          'the app did not finish exiting (a wedged app.exit)',
        );
      }
      if (text.trim() === STOPPING_ACK_MARKER) {
        stoppingAck?.();
        return; // pure signal - don't echo
      }
      if (text.trim() === RELOAD_DONE_MARKER) {
        releaseReloadWaiters();
        return; // pure signal - don't echo
      }
      if (text.includes(SUMMON_MARKER)) {
        const bounds = parseSummonBounds(text);
        const draft = parseSummonDraft(text);
        const chat = parseSummonChat(text);
        deps.onSummon?.(bounds, draft, chat);
        // A pure signal, not a log line - don't echo it (the bare marker, or
        // marker + payload).
        if (text.trim() === SUMMON_MARKER || bounds || draft !== undefined || chat) return;
      }
      if (text.includes(OPEN_REVIEW_MARKER)) {
        deps.onOpenReview?.();
        if (text.trim() === OPEN_REVIEW_MARKER) return; // pure signal - don't echo
      }
      if (text.includes(OPEN_LICENSE_MARKER)) {
        const bounds = parseSummonBounds(text, OPEN_LICENSE_MARKER);
        deps.onOpenLicense?.(bounds);
        // A pure signal, not a log line - don't echo it (the bare marker, or
        // marker + bounds).
        if (text.trim() === OPEN_LICENSE_MARKER || bounds) return;
      }
      if (text.includes(OPEN_SETTINGS_MARKER)) {
        const bounds = parseSummonBounds(text, OPEN_SETTINGS_MARKER);
        const section = parseSettingsSection(text);
        deps.onOpenSettings?.(bounds, section);
        // A pure signal, not a log line - don't echo it (`text` is one line,
        // see createLineSplitter).
        if (text.trim().startsWith(OPEN_SETTINGS_MARKER)) return;
      }
      if (text.trim().startsWith(DEFAULT_HANDLER_MARKER)) {
        const req = parseDefaultHandlerRequest(text);
        if (req) {
          const reply = (r: DefaultHandlerReply): void => {
            writeLine(defaultHandlerReplyLine(r));
          };
          if (deps.onDefaultHandler) {
            deps.onDefaultHandler(req, reply, supported.has(OPEN_SYSTEM_PAGE_SUPPORT));
          } else
            reply({ id: req.id, scheme: req.scheme, state: 'unavailable', reason: 'unsupported' });
        }
        return; // a request, not a log line
      }
      if (text.trim().startsWith(START_AT_LOGIN_MARKER)) {
        const req = parseStartAtLoginRequest(text);
        if (req) {
          const reply = (r: StartAtLoginReply): void => {
            writeLine(startAtLoginReplyLine(r));
          };
          if (deps.onStartAtLogin) deps.onStartAtLogin(req, reply);
          else reply({ id: req.id, state: 'unavailable', reason: 'unsupported' });
        }
        return; // a request, not a log line
      }
      if (text.trim().startsWith(CONTEXT_MARKER)) {
        const context = parseAppContext(text);
        if (context !== undefined) deps.onContext?.(context);
        return; // a pure signal - don't echo it (it may come at every screen change)
      }
      deps.onLog(level, text);
    };
    for (const [stream, level] of [
      [proc.stdout, 'info'],
      [proc.stderr, 'warn'],
    ] as const) {
      const lines = createLineSplitter(onLine(level));
      stream?.on('data', (chunk: Buffer) => lines.push(chunk));
      stream?.on('end', () => lines.flush());
    }
    proc.on('exit', (code, signal) => {
      if (quitDeadline) {
        clearTimeout(quitDeadline);
        quitDeadline = null;
      }
      releaseReloadWaiters(); // a dead app reports no reload - don't hold the Apply on it
      if (stopping || intentional) return; // expected - handled by stop()/restart()
      child = null;
      // After the quit marker, ANY exit is the user closing the app - including
      // our own force-kill above (nonzero/signal) - so normalize it to clean:
      // the core quits instead of opening the crash-recovery dialog.
      if (quitMarkerSeen) {
        deps.onExit({ code: 0, signal: null, showedWindow });
        return;
      }
      deps.onExit({ code, signal, showedWindow });
    });
    return proc;
  };

  const killChild = async (): Promise<void> => {
    const proc = child;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    // Tell an app that asked for it that this stop is the core's
    // (STOPPING_COMMAND), and give it a moment to note it before the SIGTERM
    // below turns into its before-quit.
    if (supported.has('stopping') && writeLine(STOPPING_COMMAND)) {
      await new Promise<void>((resolve) => {
        const finish = (): void => {
          clearTimeout(timer);
          proc.off('exit', finish);
          stoppingAck = null;
          resolve();
        };
        const timer = setTimeout(finish, deps.stoppingAckMs ?? STOPPING_ACK_MS);
        stoppingAck = finish;
        proc.once('exit', finish);
      });
      if (proc.exitCode !== null || proc.signalCode !== null) return;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        // NOT `proc.killed` - that flag flips to true the moment the SIGTERM
        // below is SENT (it means "a signal was delivered", not "the process
        // died"), which would make this fallback dead code and let a
        // SIGTERM-ignoring child hang stop()/restart() forever.
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      }, deps.stopGraceMs ?? STOP_GRACE_MS);
      proc.once('exit', finish);
      proc.kill('SIGTERM');
    });
  };

  child = spawnChild();

  // Best-effort one-line command to the running app over its stdin (the
  // core->app channel).
  // A no-op when the pipe is closed (app already dead) - the caller's fallback
  // (a full relaunch for reloads, nothing for the informational signals) covers
  // that case.
  // Whether the line went out (false = no live app process / pipe).
  const writeLine = (line: string): boolean => {
    const stdin = child?.stdin;
    if (!(child && child.exitCode === null && stdin && stdin.writable)) return false;
    stdin.write(line + '\n');
    return true;
  };

  return {
    get running(): boolean {
      return !!child && child.exitCode === null && child.signalCode === null;
    },
    async restart(): Promise<void> {
      intentional = true;
      await killChild();
      intentional = false;
      child = spawnChild();
    },
    async softReload(): Promise<void> {
      // No respawn: hand the running app a one-line command over its stdin (and
      // wait for the reloaded page, see sendReload). If the pipe is closed (app
      // already dead), fall back to a full restart so the apply still lands.
      if (await sendReload(SOFT_RELOAD_COMMAND)) return;
      intentional = true;
      await killChild();
      intentional = false;
      child = spawnChild();
    },
    openFiles(items: string[]): void {
      const { paths, urls } = splitOpenItems(items);
      openFilesQueue.push(...paths);
      openUrlsQueue.push(...urls);
      flushOpenFiles();
    },
    async reloadPage(): Promise<void> {
      if (supported.has('reload-page') && (await sendReload(RELOAD_PAGE_COMMAND))) return;
      await this.softReload();
    },
    signalApplying(): void {
      writeLine(APPLYING_COMMAND);
    },
    signalApplyAborted(): void {
      writeLine(APPLY_ABORTED_COMMAND);
    },
    setPending(count: number): void {
      const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
      writeLine(`${PENDING_COMMAND} ${n}`);
    },
    setBusy(busy: boolean): void {
      writeLine(`${BUSY_COMMAND} ${busy ? 1 : 0}`);
    },
    setAiConnected(connected: boolean): void {
      writeLine(`${AI_COMMAND} ${connected ? 1 : 0}`);
    },
    setChanged(changed: boolean, row?: string, official?: string): void {
      writeLine(changedLine(changed, row, official));
    },
    setBookmarks(rows: BookmarkRow[]): void {
      writeLine(`${BOOKMARKS_COMMAND} ${bookmarksJson(rows)}`);
    },
    setOfficial(version: string, name?: string | null): void {
      const line = officialLine(version);
      if (!line) return;
      const nameLine = name ? officialNameLine(name) : null;
      if (nameLine) writeLine(nameLine);
      writeLine(line);
    },
    setLicense(tag: string): void {
      writeLine(`${LICENSE_COMMAND} ${tag}`.trimEnd());
    },
    toggleDevTools(): void {
      writeLine(TOGGLE_DEVTOOLS_COMMAND);
    },
    refreshIdentity(): void {
      writeLine(REFRESH_IDENTITY_COMMAND);
    },
    setRuntime(mode: 'prod' | 'dev'): void {
      writeLine(`${SET_RUNTIME_COMMAND} ${mode === 'dev' ? 'dev' : 'prod'}`);
    },
    async capture(): Promise<CaptureResult> {
      const live = child && child.exitCode === null && child.signalCode === null;
      if (!live || !channel) return { ok: false, reason: 'not-running' };
      const reply = await channel.send(
        { cmd: 'capture', maxEdge: SCREENSHOT_MAX_EDGE },
        CAPTURE_TIMEOUT_MS,
      );
      return parseCaptureReply(reply);
    },
    focus(): void {
      writeLine(FOCUS_COMMAND);
    },
    async stop(): Promise<void> {
      stopping = true;
      intentional = true;
      await killChild();
      child = null;
    },
    get effectiveServer(): EffectiveServer | null {
      return effectiveServer;
    },
    awaitServer(timeoutMs: number): Promise<EffectiveServer | null> {
      return new Promise((resolve) => {
        let done = false;
        const finish = (s: EffectiveServer | null): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          servingWaiters = servingWaiters.filter((w) => w !== waiter);
          resolve(s);
        };
        const waiter = (s: EffectiveServer): void => finish(s);
        const timer = setTimeout(() => finish(null), timeoutMs);
        servingWaiters.push(waiter);
      });
    },
  };
}
