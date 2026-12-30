//==============================================================================
// electron/main.cjs - THIS APP's Electron main process.
//
// The malleable app IS the Electron app: it owns its own window and this main
// process. The Tweakable core starts this process (an Electron process that
// loads this file from the app's built dist tree, i.e. applied code only) and
// supervises it from beside the app. This file is ordinary Electron code the
// agent may reshape like everything else: change the window, add a
// tray/menu/notifications, wire global shortcuts - plain Electron, no core
// "doors".
//
// What it does: create the app window (frameless - the app draws its own
// titlebar), spawn the app's own Node backend (the server its manifest
// declares) on the core's bundled node, health-gate + crash-supervise it, load
// it over loopback, and own the native surface: window zoom, the OS theme
// (nativeTheme), an About channel, and a system tray. The core injects nothing
// into the page; it talks to this process through env variables set at spawn,
// one-line commands on stdin (listenForCoreCommands) and `[app] ...` marker
// lines this process prints on stdout.
// The env variables that wire the backend:
//   TWEAKABLE_APP_DIR  - the app's data folder (where data.db lives; survives
//                        a code apply). Since Tweakable 1.7 it is kept by the
//                        core, outside the app folder the assistant edits.
//   TWEAKABLE_APP_SOURCE_DIR - the app folder (Tweakable 1.7+; earlier cores
//                        kept the data in it, so TWEAKABLE_APP_DIR was both)
//   TWEAKABLE_NODE_FILE - the bundled node exec (the musl loader on Linux, node
//                         itself elsewhere)
//   TWEAKABLE_NODE_ARGS - JSON array of args before the backend entry (loader
//                         --library-path ...)
//   TWEAKABLE_NODE_ENV  - JSON object of extra env the bundled node needs
//                         (OPENSSL_CONF, ...)
//   TWEAKABLE_DEFAULT_LANG - a language code ('en', 'fr', 'de'...), the
//                            language a new app starts in when the app has it
//                            (read by the backend's getLang, and by currentLang
//                            below until the page reports the app's own)
// (TWEAKABLE_RUNTIME, TWEAKABLE_CORE_VERSION and TWEAKABLE_LICENSE are
// described where read.)
// Run standalone (no core) too: if those are absent it falls back to a bare
// `node`, so the exported app is a real Electron project a human can read and
// run.
//==============================================================================

/**
 * Fail fast + LOUD on a fatal main-process error. This main process is
 * malleable, so an edit can leave it throwing at load or during init. By
 * DEFAULT Electron would then pop its own "A JavaScript error occurred in the
 * main process" dialog and keep the broken process ALIVE - which hides the
 * core's recovery, because the core only offers "Restore the last working
 * version" once this process actually exits. So handle it ourselves: log the
 * error with a clear marker and hard-exit non-zero right away, so the core
 * detects the crash and opens recovery.
 * Registered before the requires below so it also covers loading this file's
 * own dependencies.
 */
function fatalExit(kind, err) {
  try {
    const msg = err && err.stack ? err.stack : String(err);
    process.stderr.write(`[app] fatal (${kind}): ${msg}\n`);
  } catch {
    /* never let logging the crash throw */
  }
  // Hard process-level exit (skip Electron teardown, which can itself wedge on
  // a broken main process). Non-zero => the core treats it as a crash, not a
  // clean user close.
  process.exit(1);
}
process.on('uncaughtException', (err) => fatalExit('uncaughtException', err));
process.on('unhandledRejection', (reason) => fatalExit('unhandledRejection', reason));

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  Notification,
  nativeTheme,
  nativeImage,
  ipcMain,
  dialog,
  screen,
  shell,
} = require('electron');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');
/**
 * The pure supervision helpers (free-port, health-gate loop, crash-retry
 * policy) - see electron/backend-supervise.cjs. Extracted so they can be
 * unit-tested without Electron.
 */
const {
  freeLoopbackPort,
  waitUntilHealthy,
  healthGate,
  crashRetriesExhausted,
  crashBackoffMs,
} = require('./backend-supervise.cjs');
/**
 * The app's global shortcuts (keys that work from anywhere) - see
 * electron/global-shortcuts.cjs.
 */
const { createGlobalShortcuts } = require('./global-shortcuts.cjs');

/**
 * dist layout: this file is <dist>/electron/main.cjs; the built server entry is
 * DECLARED by the app's own manifest (server.entry) and resolved to
 * SERVER_ENTRY once the manifest is read below.
 * Defaults to <dist>/build/index.js.
 */
const DIST_ROOT = path.join(__dirname, '..');
/**
 * The app runtime the core selected. 'prod' (default, stable-mode) serves the
 * built server (SERVER_ENTRY); 'dev' (edit-mode) serves the Vite dev server for
 * HMR, available because the manifest declares a `dev.command`. Only the
 * runtime differs - both serve exactly the approved dist/ code. Absent (run
 * standalone) => 'prod', so the exported app is still a plain built Electron
 * project. `let`, not `const`: the env value is only the INITIAL runtime. When
 * the user flips the edit-mode vs stable-mode toggle, the core sends
 * `tweakable:set-runtime <mode>` over stdin and setRuntime() below swaps the
 * running server in place - no full relaunch.
 */
let RUNTIME_MODE = process.env.TWEAKABLE_RUNTIME === 'dev' ? 'dev' : 'prod';
const VITE_BIN = path.join(DIST_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
// Printed once at startup; the core reads it to VERIFY the app honors the
// requested runtime. A main.cjs that does not print it (e.g. an old version
// restored from the change history) would silently serve the last-BUILT code
// while the core skips builds in dev mode - the core warns on that mismatch
// instead of applying into a runtime that isn't looking.
console.log(`[app] runtime mode: ${RUNTIME_MODE}`);
// The optional core commands this main.cjs handles (the core sends one only to
// an app that announced it, falling back to one every app knows):
// `tweakable:reload-page` - see reloadPage(); `tweakable:open-files` - see
// receiveOpenFiles(); `tweakable:open-urls` - see receiveOpenUrls();
// `reload-done` - the `[app] reload done` reply to a reload (see
// reportReloadDoneWhenReady); and `open-system-page` - this process opens the
// system page a default-handler reply names (see receiveDefaultHandler).
console.log('[app] supports: reload-page open-files open-urls reload-done open-system-page');

/**
 * The app's own data folder - data.db, saved window state, and the app's own
 * preferences (theme/zoom) live here, so they survive a code apply. Set by the
 * core (outside the app folder since Tweakable 1.7: the assistant reshapes the
 * code, never the data); alongside the code when run standalone.
 */
const DATA_DIR = process.env.TWEAKABLE_APP_DIR || DIST_ROOT;
const WINDOW_STATE_FILE = path.join(DATA_DIR, 'window-state.json');
/**
 * Preferences the MAIN process owns (theme + window zoom): things that must be
 * applied before/at window creation, so they can't live in the backend db
 * (which starts later).
 */
const PREFS_FILE = path.join(DATA_DIR, 'app-prefs.json');

/**
 * Identity comes from the app's own manifest (malleable), not the core.
 */
function readManifest() {
  try {
    return JSON.parse(fs.readFileSync(path.join(DIST_ROOT, 'tweakable.json'), 'utf8'));
  } catch {
    return {};
  }
}
/**
 * Re-read on a soft reload (a manifest-only change - e.g. a version bump -
 * applies without a full relaunch, so this cached copy would otherwise stay
 * stale and the titlebar would keep showing the old version). `let` so the
 * reload paths below can refresh it.
 */
let manifest = readManifest();
const APP_NAME = manifest.name || 'Tweakable app';
// Brand the process with the app's name (before app-ready, so the menu and
// paths pick it up). On macOS this replaces the default "Electron" label in the
// global menu bar (the bold app menu title
// + the About/Hide/Quit items) with the app's own name. Safe for the app's
//   data: all of it lives in
// DATA_DIR (data.db, app-prefs.json, window-state.json), NOT in
// app.getPath('userData') - so the only thing this repoints is Chromium's own
// ephemeral session storage, which also stops every Tweakable app from sharing
// one "Electron" storage dir.
app.setName(APP_NAME);
// Chromium's storage AND the single-instance lock below are keyed on userData,
// which Electron derives from that NAME - so two COPIES of this app (same name,
// different data dirs) would share one storage dir and, worse, the second copy
// would lose the single-instance lock to the first and quit at launch.
// When a core hosts us (TWEAKABLE_APP_DIR set), key userData on the copy's own
// data dir instead: one storage dir + one lock per copy, so copies run side by
// side. Standalone runs keep the plain default.
if (process.env.TWEAKABLE_APP_DIR) {
  const copyKey = crypto.createHash('sha1').update(DATA_DIR).digest('hex').slice(0, 12);
  app.setPath('userData', path.join(app.getPath('userData'), 'copies', copyKey));
}
/**
 * The running core's version, handed to us by the core over the env contract
 * (empty when run standalone). Shown on the titlebar next to the app version.
 */
const CORE_VERSION = process.env.TWEAKABLE_CORE_VERSION || '';
/**
 * The licensing badge for our titlebar, handed over by the core. A compact tag:
 * `trial:<days>` = show a "Trial - N days" pill; '' = show nothing (free or
 * registered). Seeded from the env at spawn and refreshed live by the core over
 * stdin (`tweakable:license`) when a serial is entered.
 */
let LICENSE_TAG = process.env.TWEAKABLE_LICENSE || '';
/**
 * The official version this app is based on, pushed by the core over stdin
 * (`tweakable:official <version>`): the version in the app's change history.
 * The manifest's version is this copy's own number (the core raises it at
 * each Apply). Empty when run standalone, in a dev launch, or for an app not
 * installed from an official file. Shown in Settings > About and, with "Show
 * Tweakable versions", in the titlebar.
 */
let officialVersion = '';
/**
 * The name of that official app ("Tweakable Alarms"), pushed by the core just
 * before its version (`tweakable:official-name <name>`): the base app this
 * copy comes from, whatever the user renamed it to. Shown in Settings > About.
 */
let officialName = '';
const APP_ICON = manifest.icon ? path.join(DIST_ROOT, manifest.icon) : null;

/**
 * The titlebar's copy of the app icon (see 'app:get-icon'): built on first use,
 * then cached.
 */
let titlebarIconUrl = null;

function titlebarIcon() {
  if (titlebarIconUrl !== null) return titlebarIconUrl;
  titlebarIconUrl = '';
  try {
    const img = APP_ICON && fs.existsSync(APP_ICON) ? nativeImage.createFromPath(APP_ICON) : null;
    if (img && !img.isEmpty()) {
      titlebarIconUrl = img.resize({ width: 128, height: 128, quality: 'best' }).toDataURL();
    }
  } catch (err) {
    console.warn('[app] could not load the titlebar icon (non-fatal):', err);
  }
  return titlebarIconUrl;
}

/**
 * The titlebar's app glyph (see 'app:get-glyph'): the icon's inner shape
 * alone, white on transparent (assets/titlebar-glyph.png), which the titlebar
 * paints in its own text color through a CSS mask - so it follows the light /
 * dark theme. '' when the file is missing: the titlebar then shows the full app
 * icon. Read on first use, then cached.
 */
let titlebarGlyphUrl = null;

function titlebarGlyph() {
  if (titlebarGlyphUrl !== null) return titlebarGlyphUrl;
  titlebarGlyphUrl = '';
  try {
    const file = path.join(DIST_ROOT, 'assets', 'titlebar-glyph.png');
    if (fs.existsSync(file)) {
      titlebarGlyphUrl = `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`;
    }
  } catch (err) {
    console.warn('[app] could not load the titlebar glyph (non-fatal):', err);
  }
  return titlebarGlyphUrl;
}

/**
 * macOS Dock icons follow Apple's icon grid: the icon body is 824 px of a
 * 1024 px slot, on a transparent margin. Our source art already carries a
 * margin of its own (taskbar-icon.png: the tile at 87 % of its canvas), so
 * padding it as if it were full-bleed shrank it below its Dock neighbours.
 * Trim the transparent margin first (the bounding box of every pixel that is
 * not fully transparent), then centre that art at DOCK_ICON_CONTENT_RATIO of
 * a transparent square - whatever margin the source has. Alpha is byte 3 in
 * both BGRA and RGBA and the rest is pure byte-relocation, so it is
 * independent of the platform's byte order; returns the raw image if
 * anything is off.
 */
const DOCK_ICON_CONTENT_RATIO = 824 / 1024;

function dockIcon(iconPath) {
  const img = nativeImage.createFromPath(iconPath);
  if (img.isEmpty()) return img;
  const { width, height } = img.getSize();
  const src = img.toBitmap();
  if (!width || !height || src.length !== width * height * 4) return img;

  // The art's bounding box.
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (src[(y * width + x) * 4 + 3] === 0) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < 0) return img;
  const artW = right - left + 1;
  const artH = bottom - top + 1;
  const canvas = Math.round(Math.max(artW, artH) / DOCK_ICON_CONTENT_RATIO);
  const offX = Math.floor((canvas - artW) / 2);
  const offY = Math.floor((canvas - artH) / 2);
  const out = Buffer.alloc(canvas * canvas * 4); // zero-filled = fully transparent
  for (let y = 0; y < artH; y++) {
    const from = ((y + top) * width + left) * 4;
    src.copy(out, ((y + offY) * canvas + offX) * 4, from, from + artW * 4);
  }
  return nativeImage.createFromBitmap(out, { width: canvas, height: canvas });
}
/**
 * The built server entry (the manifest's server.entry): a path RELATIVE TO the
 * dist root that we spawn on the bundled node in the stable ('prod') runtime -
 * the server that serves the built client, the server-side rendering and the
 * app's /api routes. Falls back to build/index.js when the manifest declares
 * none.
 */
const SERVER_ENTRY = path.join(
  DIST_ROOT,
  (manifest.server && manifest.server.entry) || 'build/index.js',
);
/**
 * The OPTIONAL dev-server command (the manifest's dev.command): its mere
 * PRESENCE says this app offers edit-mode (the dev/HMR runtime). An app that
 * declares none simply has no dev runtime - a 'dev' request falls back to the
 * built server (spawnBackend). This app runs its dev server through vite
 * (VITE_BIN below); the declaration is the on/off switch the core reads for
 * edit-mode.
 */
const DEV_COMMAND = manifest.dev && manifest.dev.command ? String(manifest.dev.command) : null;
/**
 * The DevTools window's own icon (a </> code mark), deliberately DISTINCT from
 * the app icon so the app window and its DevTools window are easy to tell apart
 * in the taskbar. Shipped in the app's own assets (malleable); falls back to
 * the app icon if it's ever missing.
 */
const DEVTOOLS_ICON = path.join(DIST_ROOT, 'assets', 'devtools-icon.png');

// --- app preferences (theme + zoom), main-process owned ----------------------

function readPrefs() {
  try {
    const p = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
    if (p && typeof p === 'object') return p;
  } catch {
    /* first run / unreadable - defaults below */
  }
  return {};
}

const prefs = readPrefs();

function savePrefs() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(PREFS_FILE, JSON.stringify(prefs));
  } catch (err) {
    console.error('[app] could not save preferences:', err && err.message);
  }
}

/**
 * The app's global shortcuts: keys that work even while another app has the
 * focus. None by default. To add one, define it here - never call Electron's
 * globalShortcut.register() directly (on Linux under Wayland the key would
 * also reach the app in front):
 *
 *   globalShortcuts.define({
 *     id: 'new-note',
 *     label: () => t('New note', 'Nouvelle note', 'Neue Notiz',
 *       'Nueva nota', '新しいメモ'),
 *     key: 'Control+Alt+N',
 *     run: () => { ... },   // optional: what it does in the main process
 *   });
 *
 * A press also reaches the page (window.tweakable.shortcuts.onPressed), and
 * every shortcut shows in Settings > Shortcuts, where the user changes its
 * key. Created before the app is ready (it sets a Wayland switch).
 */
const globalShortcuts = createGlobalShortcuts({
  prefs,
  savePrefs,
  getMainWindow: () => mainWindow,
});

/**
 * Theme: system | light | dark. nativeTheme.themeSource decides what the
 * renderer's `prefers-color-scheme` reports, so the app's own CSS media queries
 * follow it with no reload. The theme belongs to the app: the core does not set
 * it.
 */
const THEMES = ['system', 'light', 'dark'];

function currentTheme() {
  return THEMES.includes(prefs.theme) ? prefs.theme : 'system';
}

function applyTheme() {
  nativeTheme.themeSource = currentTheme();
}

function setTheme(next) {
  prefs.theme = THEMES.includes(next) ? next : 'system';
  applyTheme();
  savePrefs();
}

/**
 * Window zoom: a persisted factor applied to the whole app window (the page's
 * Ctrl/Cmd+wheel handler and the titlebar's zoom control drive it). Chromium
 * resets zoom on every load, so we re-apply it after each navigation.
 */
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3;

function clampZoom(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(n * 100) / 100));
}

function currentZoom() {
  return clampZoom(prefs.zoom ?? 1);
}

/**
 * macOS: keep the native traffic-light buttons vertically centered in the
 * (zoomed) 32px titlebar.
 * The buttons are a fixed OS size - macOS won't scale them with the app zoom -
 * so we only RE-CENTER them: at zoom z the 32px titlebar renders 32*z pt tall,
 * so the ~12pt buttons center at y = 16*z - 6 (10 at 100%, the value the window
 * was created with). x stays a constant 13pt inset; the titlebar's own left
 * padding (the titlebar component) grows at zoom < 100% so the app title never
 * slides under them.
 * No-op off macOS (the buttons don't exist there).
 */
function centerTrafficLights() {
  if (process.platform !== 'darwin' || !mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.setWindowButtonPosition({ x: 13, y: Math.max(0, Math.round(16 * currentZoom() - 6)) });
}

function applyZoom() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.setZoomFactor(currentZoom());
    centerTrafficLights();
  }
}

function setZoom(next) {
  prefs.zoom = clampZoom(next);
  applyZoom();
  savePrefs();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('win:zoom', prefs.zoom);
  }
  return prefs.zoom;
}

/**
 * Whether the titlebar shows its zoom control (the - / % / + cluster).
 * Ctrl/Cmd+wheel zoom works regardless (that path is independent of these
 * buttons), so hiding the control never takes zooming away. Persisted in
 * app-prefs.json with the other main-owned prefs; default on.
 */
function zoomControlVisible() {
  return prefs.zoomControl !== false;
}

function setZoomControlVisible(v) {
  prefs.zoomControl = !!v;
  savePrefs();
  return zoomControlVisible();
}

/**
 * Whether the titlebar shows the app's own version next to its name ("Show
 * app version"). Persisted in app-prefs.json with the other main-owned prefs;
 * default on (an older app-prefs.json's single "versionShown" still counts).
 */
function appVersionShown() {
  return (prefs.appVersionShown ?? prefs.versionShown) !== false;
}

function setAppVersionShown(v) {
  prefs.appVersionShown = !!v;
  savePrefs();
  return appVersionShown();
}

/**
 * Whether the titlebar also shows the Tweakable versions: the official version
 * the app is based on and the Core's ("Show Tweakable versions"). Persisted
 * like appVersionShown; default off.
 */
function tweakableVersionsShown() {
  return prefs.tweakableVersionsShown === true;
}

function setTweakableVersionsShown(v) {
  prefs.tweakableVersionsShown = !!v;
  savePrefs();
  return tweakableVersionsShown();
}

/**
 * Whether the app shows an icon in the system tray. Persisted in app-prefs.json
 * with the other main-owned prefs; default on. Toggling it creates/destroys the
 * Tray live (setupTray / destroyTray below) so there is no need to relaunch.
 */
function trayIconVisible() {
  return prefs.trayIcon !== false;
}

function setTrayIconVisible(v) {
  prefs.trayIcon = !!v;
  savePrefs();
  if (trayIconVisible()) setupTray();
  else destroyTray();
  return trayIconVisible();
}

/**
 * Whether `lang` is one of the app's languages (the same as LANGS in the
 * page's i18n.ts).
 */
function isAppLang(lang) {
  return ['en', 'fr', 'de', 'es', 'ja'].includes(lang);
}

/**
 * The app's language for the native strings this process draws: the tray menu,
 * the application menu and the recovery dialog. The app saves its language in
 * its own database, which only the backend reads, so the page reports it
 * (window.tweakable.setLang, at load and on every change) and it is kept in
 * app-prefs.json: the recovery dialog then speaks the app's language even when
 * the page never loads. Before the first report: the language a new app starts
 * in.
 */
function currentLang() {
  if (isAppLang(prefs.lang)) return prefs.lang;
  const fallback = process.env.TWEAKABLE_DEFAULT_LANG;
  return isAppLang(fallback) ? fallback : 'en';
}

/**
 * Inline translation, one text per language: the same t(en, fr, de, es, ja)
 * as the page's context, each value inline in its text.
 */
function t(en, fr, de, es, ja) {
  return { en, fr, de, es, ja }[currentLang()] ?? en;
}

function setLang(next) {
  const lang = isAppLang(next) ? next : 'en';
  if (prefs.lang === lang) return;
  prefs.lang = lang;
  savePrefs();
  // Redraw the native menus in the new language (the recovery dialog reads it
  // when it opens).
  Menu.setApplicationMenu(buildAppMenu());
  if (tray) tray.setContextMenu(buildTrayMenu());
}

// --- backend spawn + supervision ---------------------------------------------

/**
 * The health-gate and crash-retry tunables are backend-supervise.cjs's
 * DEFAULTS.
 */
const STOP_GRACE_MS = 3000;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Kill this process after `ms` unless it has exited by then - from a WORKER
 * thread, which has its own OS thread and keeps counting while the main thread
 * is blocked (Atomics.wait needs no event loop). process.kill(process.pid) from
 * a worker kills the whole process (TerminateProcess on Windows); unref'd, so a
 * normal exit never waits for it. Same pattern as the core's exit-watchdog.ts.
 * It can NOT cover a wedge inside app.exit itself: Node stops every worker
 * before Chromium's teardown (where that wedge happens) - the core's '[app]
 * exiting' deadline covers it.
 */
function armExitWatchdog(ms) {
  try {
    const w = new Worker(
      "const { workerData } = require('node:worker_threads');" +
        'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.ms);' +
        "try { process.kill(process.pid, 'SIGKILL'); } catch {}",
      { eval: true, workerData: { ms } },
    );
    w.unref();
    w.on('error', () => {}); // a watchdog that fails to start must never break the quit
  } catch {
    // no worker threads here - the core's force-kill deadline still covers the
    // quit
  }
}

/**
 * How to launch the bundled node the core handed us; a bare `node` when
 * standalone.
 */
function nodeInvocation() {
  const file = process.env.TWEAKABLE_NODE_FILE || 'node';
  let args = [];
  let extraEnv = {};
  try {
    if (process.env.TWEAKABLE_NODE_ARGS) args = JSON.parse(process.env.TWEAKABLE_NODE_ARGS);
  } catch {
    args = [];
  }
  try {
    if (process.env.TWEAKABLE_NODE_ENV) extraEnv = JSON.parse(process.env.TWEAKABLE_NODE_ENV);
  } catch {
    extraEnv = {};
  }
  return { file, args, extraEnv };
}

function ping(port, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

/**
 * Wait until the backend just spawned answers `GET /`, with the gate of the
 * server it is (healthGate: the dev server's first answer is a full render,
 * far slower than the built server's).
 */
function waitHealthy(port) {
  const gate = healthGate(servingKind);
  return waitUntilHealthy((leftMs) => ping(port, gate.tryMs(leftMs)), {
    timeoutMs: gate.timeoutMs,
  });
}

/**
 * the running backend ChildProcess
 */
let backend = null;
let backendPort = 0;
let backendStopping = false;
let backendIntentionalExit = false;
let crashRetries = 0;

// --- dev-runtime re-optimize handling (edit-mode robustness) -----------------
/**
 * In the dev runtime the FIRST client page load can make Vite discover a
 * browser-imported dep its startup scan missed - a framework's route modules
 * are often virtual, so the dep scanner cannot crawl into them. That discovery
 * triggers a SECOND dep-optimize pass which re-hashes the SHARED deps; a page
 * loaded straddling the pass can end up with two copies of a library (with
 * React: two React instances and a `useContext` null crash), and Vite's own
 * forced reload can race it inside Electron, so the page sticks until a manual
 * reload.
 *
 * Pre-declaring every browser dep in the app's vite.config
 * `optimizeDeps.include` avoids it, but that is whack-a-mole: the next client
 * package the assistant installs would reintroduce it.
 * So we handle it at the runtime instead, dev-only, in two places:
 *   - ENTERING dev: warm the dev server OFF-SCREEN (or behind the hidden
 *     pre-reveal window) so the discovery + re-optimize + reload all happen
 *     before the user sees anything (warmDevServer / loadUntilStable + the
 *     reveal gate in createWindow).
 *   - A re-optimize LATER (e.g. a new client dep applied mid-edit): cover the
 *     window with the loading overlay and reload it (onDevReoptimizeSteady), so
 *     it self-heals instead of sticking.
 * Prod runtime never runs any of this.
 */
const VITE_REOPTIMIZE_RE = /optimized dependencies changed|new dependencies optimized/i;
/**
 * The handler the vite-stdout watcher calls on a re-optimize marker. Set to the
 * steady-state recovery below whenever a dev backend is running; temporarily
 * swapped by loadUntilStable while it warms a specific webContents. null in
 * prod.
 */
let devReoptimizeCb = null;
let steadyReloadTimer = null;

/**
 * The server this app is ACTUALLY running, as announced to the core via the
 * `[app] serving:` marker below. Distinct from RUNTIME_MODE / the `[app]
 * runtime mode:` line, which report the REQUESTED runtime and are printed
 * before a server is chosen - so they still say 'dev' when the app falls back
 * to the built server (no dev.command, or vite missing). The core confirms a
 * runtime switch and gates dev-mode HMR applies on THIS effective value, so a
 * switch that silently fell back can never leave the core trusting an HMR that
 * isn't there. 'vite-dev' | 'adapter-node' | null (not yet started). Fixed
 * labels of the core contract: 'adapter-node' means "the built server",
 * whatever framework produced it.
 */
let servingKind = null;

function spawnBackend() {
  const inv = nodeInvocation();
  // Effective dev runtime: only when the runtime is 'dev' AND this app declares
  // a dev.command (edit-mode is opt-in per app). A 'dev' request from an app
  // that declares none falls back to the built server rather than failing.
  const dev = RUNTIME_MODE === 'dev' && !!DEV_COMMAND;
  if (RUNTIME_MODE === 'dev' && !DEV_COMMAND) {
    console.error(
      '[app] dev runtime requested but this app declares no dev.command in its manifest - ' +
        'serving the built server instead.',
    );
  }
  // Arm (dev) / disarm (prod) the re-optimize recovery for the runtime we are
  // spawning.
  devReoptimizeCb = dev ? onDevReoptimizeSteady : null;
  const env = {
    ...process.env,
    ...inv.extraEnv,
    HOST: '127.0.0.1',
    PORT: String(backendPort),
    // The backend's db.ts reads this to place data.db in the app's data
    // folder.
    TWEAKABLE_APP_DIR: DATA_DIR,
    // Tell the parent-death watchdog (backend-guard.cjs, preloaded below) WHICH
    // parent to watch: our own PID. It must not guess it from its observed ppid
    // at load - if we die while the backend's node is still booting, that ppid
    // is already init's and the backend would leak forever.
    TWEAKABLE_BACKEND_PARENT_PID: String(process.pid),
    // The largest request the backend reads. SvelteKit's built server
    // (adapter-node) stops at 512 KB by default and silently drops a bigger
    // body (a big image or file sent from the page); `vite dev` and React
    // Router's server have no limit and ignore it.
    BODY_SIZE_LIMIT: '128M',
    // The built server runs in production; `vite dev` must run in development
    // (HMR + on-demand transforms). node:sqlite works under both (bundled node
    // 22).
    NODE_ENV: dev ? 'development' : 'production',
  };
  // Preload the parent-death watchdog (electron/backend-guard.cjs) so a
  // hard-killed / crashed app never leaves an orphaned backend holding its
  // port. inv.args holds only what comes before node's own flags (on Linux: the
  // loader's args, ending with the node binary), so `--require <guard>` goes
  // after it and before the entry. Skipped if the guard is missing.
  const guard = path.join(__dirname, 'backend-guard.cjs');
  const nodeArgs = fs.existsSync(guard) ? [...inv.args, '--require', guard] : [...inv.args];
  // Dev runtime: spawn `vite dev` on the approved dist tree - one loopback port
  // serves SSR + the API + HMR, so a promoted approved change lands via HMR (no
  // cold build/reload). It runs the SAME server code as prod (its own
  // node:sqlite backend), just through Vite's dev server. Prod runtime: spawn
  // the built server (SERVER_ENTRY). --strictPort so vite uses exactly the port
  // we picked (never silently increments, which would break backendUrl()).
  if (dev && !fs.existsSync(VITE_BIN)) {
    console.error(
      '[app] dev runtime requested but vite is not installed (node_modules/vite) - the ' +
        'app cannot start; the core must install dependencies first.',
    );
  }
  const entryArgs = dev
    ? [VITE_BIN, 'dev', '--host', '127.0.0.1', '--port', String(backendPort), '--strictPort']
    : [SERVER_ENTRY];
  // Announce the server that is ACTUALLY being started (accounts for the
  // dev->built fallback in `dev` above), so the core can confirm which runtime
  // is really live rather than trusting the requested-runtime marker. Emitted
  // on every (re)start: launch, a runtime switch (softReload), and a crash
  // restart.
  servingKind = dev ? 'vite-dev' : 'adapter-node';
  console.log(`[app] serving: ${servingKind}`);
  const proc = spawn(inv.file, [...nodeArgs, ...entryArgs], {
    cwd: DIST_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Backend output goes to our stdout/stderr, so the core supervisor sees it
  // (and keeps it for the assistant).
  const pipe = (stream) => (buf) => {
    const text = buf.toString('utf8').trimEnd();
    if (!text) return;
    stream.write(text + '\n');
    // Watch the dev server's log for a dep re-optimize (which invalidates the
    // loaded module hashes) and hand off to the active recovery/warm-up
    // handler.
    if (dev && devReoptimizeCb && VITE_REOPTIMIZE_RE.test(text)) devReoptimizeCb();
    if (dev && VITE_UPDATE_RE.test(text)) onViteUpdate();
  };
  proc.stdout?.on('data', pipe(process.stdout));
  proc.stderr?.on('data', pipe(process.stderr));
  proc.on('exit', (code, signal) => {
    if (backendStopping || backendIntentionalExit) return; // expected (restart/quit)
    console.error(`[app] backend exited unexpectedly (code ${code ?? signal}); restarting...`);
    void superviseCrash();
  });
  return proc;
}

async function killBackend() {
  const proc = backend;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (!proc.killed) proc.kill('SIGKILL');
    }, STOP_GRACE_MS);
    proc.once('exit', finish);
    proc.kill('SIGTERM');
  });
}

async function superviseCrash() {
  if (backendStopping) return;
  crashRetries += 1;
  if (crashRetriesExhausted(crashRetries)) {
    console.error(`[app] backend crashed ${crashRetries - 1} times; giving up.`);
    return;
  }
  await delay(crashBackoffMs(crashRetries));
  if (backendStopping) return;
  backend = spawnBackend();
  if (await waitHealthy(backendPort)) {
    console.log('[app] backend is back up.');
    crashRetries = 0;
    reloadWindow();
  }
}

/**
 * The port the backend listens on: the one the Tweakable core pinned for a
 * THROWAWAY COPY of this app (its macOS sandbox can only open loopback ports
 * named in advance), else a free one.
 */
async function pickBackendPort() {
  const pinned = Number(process.env.TWEAKABLE_BACKEND_PORT);
  return Number.isInteger(pinned) && pinned > 0 && pinned <= 65535 ? pinned : freeLoopbackPort();
}

/**
 * Start the backend (on the port pickBackendPort gives) and health-gate it.
 * Throws if it never comes up.
 */
async function startBackend() {
  backendPort = await pickBackendPort();
  backend = spawnBackend();
  if (!(await waitHealthy(backendPort))) {
    backendStopping = true;
    await killBackend();
    throw new Error(`the app backend did not become healthy on 127.0.0.1:${backendPort}`);
  }
  console.log(`[app] backend listening on http://127.0.0.1:${backendPort}`);
}

async function stopBackend() {
  backendStopping = true;
  backendIntentionalExit = true;
  await killBackend();
  backend = null;
}

// --- soft reload (flicker-free apply) ----------------------------------------
// The Tweakable core rebuilds the approved code into this app's dist tree in
// place, then - when only the page/backend changed (not this main process) -
// asks us over stdin (`tweakable:soft-reload`) to reload in place instead of
// respawning the whole Electron process.
// The window stays put and shows a loading overlay; we stop the backend, start
// a new one on a fresh port (see softReloadOnce), and point the window at it,
// so there is no close/reopen flash. (When anything under electron/ changes, or
// the app's name or icon, the core does a full relaunch instead - new
// main-process code can only load in a fresh process.)

let softReloading = false;
/**
 * A soft reload asked for WHILE one is in flight must not be dropped: a runtime
 * switch right after another one (the core confirms a switch off the spawn-time
 * `[app] serving:` marker, before this pass finishes) would otherwise leave
 * RUNTIME_MODE saying one runtime while the other one's server is serving.
 * Remember it and run one more pass once the current one ends - that pass
 * spawns whatever RUNTIME_MODE says by then and re-announces `[app] serving:`.
 */
let softReloadAgain = false;

async function softReload() {
  if (backendStopping) return reportReloadDone();
  if (softReloading) {
    softReloadAgain = true;
    return;
  }
  softReloading = true;
  let reloaded = false;
  try {
    do {
      softReloadAgain = false;
      reloaded = await softReloadOnce();
    } while (softReloadAgain && !backendStopping);
  } finally {
    softReloading = false;
    if (reloaded) reportReloadDoneWhenReady();
    else reportReloadDone(); // nothing reloaded - nothing to wait for
  }
}

/**
 * Resolves true once the window was pointed at the restarted backend (false =
 * the reload failed).
 */
async function softReloadOnce() {
  try {
    // Dim the current page with a loading overlay while the backend restarts
    // (it stays visible - static content - even though its backend is briefly
    // down).
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:reloading');
    backendIntentionalExit = true; // this kill is expected - don't trip the crash supervisor
    await killBackend();
    backendIntentionalExit = false;
    crashRetries = 0;
    // Bind a FRESH port for the new backend instead of reusing the old one. On
    // Windows the just- killed port can linger briefly, so a same-port rebind
    // races (and can even health-check the stale old server, showing pre-apply
    // content); a new origin also sidesteps Chromium's per-origin HTTP cache,
    // so the reloaded page is guaranteed to be the freshly built one. (A full
    // relaunch picks a fresh port the same way.) A pinned port stays pinned.
    backendPort = await pickBackendPort();
    backend = spawnBackend();
    if (!(await waitHealthy(backendPort))) {
      console.error('[app] soft reload: the backend did not come back healthy.');
    }
    // Refresh the cached manifest so the re-mounted renderer's synchronous
    // app:get-versions reflects an applied version bump (or rename) without
    // needing a full relaunch.
    manifest = readManifest();
    // Switching INTO edit-mode: absorb Vite's first-load re-optimize off-screen
    // (behind the overlay still covering the current page) so the visible
    // reload below lands on a stable page. No-op for prod applies + switches
    // out of dev.
    await warmDevServer();
    reloadWindow(); // new origin - the fresh page replaces the overlay
    return true;
  } catch (err) {
    console.error('[app] soft reload failed:', err && err.message);
    return false;
  }
}

/**
 * `tweakable:reload-page`: an edit-mode apply of more than components / styles
 * (the core decides - its runtime-mode.ts devApplyNeedsPageReload). HMR alone
 * would leave objects the OLD code built alive (a shared store / class
 * instance, a timer, an <audio> element), so the core asks for a real page
 * reload. The promoted files may not have reached Vite's file watcher yet, so
 * wait for Vite to report the update (or a short quiet period, if it already
 * did), then reload the current page from the dev server.
 */
const VITE_UPDATE_RE = /\b(hmr update|page reload|hmr invalidate)\b/i;
let pageReloadTimer = null;
let pageReloadCap = null;

function reloadPage() {
  manifest = readManifest(); // the reloaded titlebar shows an applied version bump
  armPageReload(400);
  clearTimeout(pageReloadCap);
  pageReloadCap = setTimeout(doPageReload, 2000);
}

function armPageReload(ms) {
  clearTimeout(pageReloadTimer);
  pageReloadTimer = setTimeout(doPageReload, ms);
}

function onViteUpdate() {
  if (pageReloadCap) armPageReload(150); // Vite has the new files: reload just after its burst
}

function doPageReload() {
  clearTimeout(pageReloadTimer);
  clearTimeout(pageReloadCap);
  pageReloadTimer = null;
  pageReloadCap = null;
  // A soft reload in flight (e.g. the switch INTO edit-mode, whose Vite warm-up
  // can take seconds) ends by loading the new server, which already serves the
  // promoted files. Reloading now would reload the page of the server it just
  // stopped (ERR_CONNECTION_REFUSED, "never signalled ready"). (It reports
  // `[app] reload done` when it ends.)
  if (softReloading) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.reloadIgnoringCache();
    reportReloadDoneWhenReady();
  } else reportReloadDone();
}

/**
 * "Open with <this app>": the core hands over the files the user opened WITH
 * this app (a file manager's "Open with", or this app set as the default for a
 * file type) - at launch, and again whenever another launch brings more while
 * the app runs (the core brings the window to the front too). The page takes
 * them with window.tweakable.onOpenFiles (preload.cjs); until it listens they
 * wait here, so files that arrive before the page has loaded are not lost. Only
 * absolute paths pass - the app reads them itself.
 */
let openFilesQueue = [];
let openFilesListening = false;

function receiveOpenFiles(json) {
  let paths;
  try {
    paths = JSON.parse(json);
  } catch {
    return;
  }
  if (!Array.isArray(paths)) return;
  paths = paths.filter((p) => typeof p === 'string' && path.isAbsolute(p));
  if (!paths.length) return;
  // a count only - never the paths
  console.log(`[app] opened with this app: ${paths.length} file(s)`);
  if (openFilesListening && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:open-files', paths);
  } else {
    openFilesQueue.push(...paths);
  }
}

/**
 * Links opened WITH this app: when the app declares link schemes in
 * tweakable.json (`"urlSchemes": ["mailto"]`) and the user clicks such a link
 * (this app being their default for it), the core hands it over like an opened
 * file. The page takes them with window.tweakable.onOpenUrls (preload.cjs);
 * until it listens they wait here. Only `<scheme>:...` strings on one line
 * pass - the page parses them.
 */
let openUrlsQueue = [];
let openUrlsListening = false;

function receiveOpenUrls(json) {
  let urls;
  try {
    urls = JSON.parse(json);
  } catch {
    return;
  }
  if (!Array.isArray(urls)) return;
  urls = urls.filter(
    (u) =>
      typeof u === 'string' &&
      u.length <= 16384 &&
      /^[a-z][a-z0-9+.-]+:/i.test(u) &&
      // eslint-disable-next-line no-control-regex
      !/[\x00-\x1f\x7f]/.test(u),
  );
  if (!urls.length) return;
  // a count only - never the links (an address is personal)
  console.log(`[app] opened with this app: ${urls.length} link(s)`);
  if (openUrlsListening && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:open-urls', urls);
  } else {
    openUrlsQueue.push(...urls);
  }
}

/**
 * "Make this app my default for <scheme>: links": only the core knows the
 * launcher the OS knows this app by, so the app asks it - the stdout line
 * `[app] default handler {"id":..,"scheme":..,"action":"status"|"set"}` - and
 * the core answers on stdin (`tweakable:default-handler {...}`,
 * receiveDefaultHandler). An answer that never comes (an older core) resolves
 * as `unavailable`.
 */
const defaultHandlerWaiters = new Map();
let defaultHandlerNextId = 1;
const DEFAULT_HANDLER_TIMEOUT_MS = 20_000;

function askDefaultHandler(scheme, action) {
  const id = String(defaultHandlerNextId++);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      defaultHandlerWaiters.delete(id);
      resolve({ state: 'unavailable', reason: 'unsupported' });
    }, DEFAULT_HANDLER_TIMEOUT_MS);
    defaultHandlerWaiters.set(id, (reply) => {
      clearTimeout(timer);
      resolve(reply);
    });
    console.log(`[app] default handler ${JSON.stringify({ id, scheme, action })}`);
  });
}

function receiveDefaultHandler(json) {
  let reply;
  try {
    reply = JSON.parse(json);
  } catch {
    return;
  }
  const done = reply && defaultHandlerWaiters.get(String(reply.id));
  if (!done) return;
  defaultHandlerWaiters.delete(String(reply.id));
  // Windows: its Default apps page for this app. Opened HERE, by the process
  // the user just clicked in, so Windows brings it to the front (opened by the
  // core, a background process, it stays behind this window). Only a Settings
  // page.
  if (typeof reply.open === 'string' && reply.open.startsWith('ms-settings:')) {
    void shell.openExternal(reply.open);
  }
  done({
    state: ['default', 'not-default'].includes(reply.state) ? reply.state : 'unavailable',
    reason: typeof reply.reason === 'string' ? reply.reason : undefined,
    opened: reply.opened === true,
  });
}

/**
 * "Start at login, in the background", for an app whose tweakable.json
 * declares `"startAtLogin": true`: the core owns the login entry - it turns it
 * on at the installed app's first launch, keeps it current, and removes it with
 * the app. The app asks it (window.tweakable.startAtLogin, e.g. a Settings
 * switch) - the stdout line `[app] start at login
 * {"id":..,"action":"status"|"on"|"off"}` - and the core answers on stdin
 * (`tweakable:start-at-login {...}`, receiveStartAtLogin). An answer that never
 * comes (an older core) resolves as `unavailable`.
 */
const startAtLoginWaiters = new Map();
let startAtLoginNextId = 1;
const START_AT_LOGIN_TIMEOUT_MS = 20_000;

function askStartAtLogin(action) {
  const id = String(startAtLoginNextId++);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      startAtLoginWaiters.delete(id);
      resolve({ state: 'unavailable', reason: 'unsupported' });
    }, START_AT_LOGIN_TIMEOUT_MS);
    startAtLoginWaiters.set(id, (reply) => {
      clearTimeout(timer);
      resolve(reply);
    });
    console.log(`[app] start at login ${JSON.stringify({ id, action })}`);
  });
}

function receiveStartAtLogin(json) {
  let reply;
  try {
    reply = JSON.parse(json);
  } catch {
    return;
  }
  const done = reply && startAtLoginWaiters.get(String(reply.id));
  if (!done) return;
  startAtLoginWaiters.delete(String(reply.id));
  done({
    state: ['on', 'off'].includes(reply.state) ? reply.state : 'unavailable',
    reason: typeof reply.reason === 'string' ? reply.reason : undefined,
    blocked: reply.blocked === true,
  });
}

/**
 * `tweakable:refresh-identity`: the core sends it after applying a change in
 * place via HMR (dev runtime). The page is NOT reloaded, so the titlebar's
 * version - read synchronously via app:get-versions when the page first
 * mounted - would keep showing the OLD version until the next full relaunch.
 * Re-read the manifest and PUSH the fresh version to the page so the version
 * the Apply gave shows immediately. (A soft reload re-mounts the page instead,
 * so it re-pulls and needs no push.)
 */
function refreshIdentity() {
  manifest = readManifest();
  pushVersions();
}

/**
 * The versions the titlebar shows: the app's own (the manifest), the running
 * core's and the official version the app is based on.
 */
function currentVersions() {
  return { app: manifest.version || '', core: CORE_VERSION, official: officialVersion };
}

/**
 * Push the versions to the page (app:versions): its titlebar re-renders its
 * version line.
 */
function pushVersions() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:versions', currentVersions());
  }
}

/**
 * The user flipped the edit-mode vs stable-mode toggle: switch this running
 * app's runtime IN PLACE - stop the current server, start the other runtime's
 * server, reload the window - without a full Electron relaunch. spawnBackend()
 * reads RUNTIME_MODE live, so updating it and reusing the soft-reload machinery
 * (kill backend -> fresh port -> respawn -> reload) is exactly "stop one
 * server, start the other, reload the window". The core has already made the
 * target runtime buildable (a real build for 'prod', deps installed for 'dev')
 * before sending this, so the new server has what it needs. No-op if already in
 * that mode.
 */
function setRuntime(next) {
  const mode = next === 'dev' ? 'dev' : 'prod';
  if (mode === RUNTIME_MODE) {
    // Already in this mode - no server swap. Re-announce the EFFECTIVE server
    // anyway so the core, which waits for a `[app] serving:` marker after
    // asking, can still confirm the switch. This is what surfaces a desync: if
    // the app claims dev (RUNTIME_MODE) but actually fell back to the built
    // server, servingKind is 'adapter-node' and the core rolls its request back
    // instead of silently proceeding into an HMR that isn't there.
    if (servingKind) console.log(`[app] serving: ${servingKind}`);
    return;
  }
  RUNTIME_MODE = mode;
  console.log(`[app] runtime mode: ${RUNTIME_MODE}`); // the core reads this to confirm the switch
  // softReload() -> spawnBackend() starts the new runtime's server and emits
  // the fresh `[app] serving:` marker the core waits on.
  void softReload();
}

// --- core -> app signals: apply progress + pending-review count --------------
// The core owns the apply gate + the git history, so it (not the app) knows
// when an apply starts/fails and how many changes are waiting for review. It
// tells us over the same stdin channel, and we relay to the renderer: the
// loading overlay + the titlebar's "changes to review" indicator are ordinary
// app UI, fed by these signals.

/**
 * The count of agent-written changes not yet approved (the core computes it: a
 * git diff vs the approved baseline). Cached here so the titlebar can query the
 * last value on mount - a soft reload re-mounts the renderer without a fresh
 * core push.
 */
let pendingReview = 0;

/**
 * An apply just STARTED (before the core's rebuild): show the loading overlay
 * right away, so it appears the instant the user confirms Apply rather than
 * only when the rebuild finishes.
 * The soft reload / relaunch that follows clears it on success;
 * showApplyAborted clears it on failure.
 */
function showApplying() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:reloading');
}

/**
 * An in-progress apply FAILED (build/stage error, no reload happened): drop the
 * overlay we showed on showApplying so the page isn't left dimmed.
 */
function showApplyAborted() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:apply-aborted');
}

function setPendingReview(count) {
  pendingReview = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:pending', pendingReview);
  }
}

/**
 * Whether the assistant is mid-turn (thinking / streaming / editing), pushed by
 * the core. The titlebar's "changes to review" pill goes inert while true: the
 * pending set is incomplete until the turn finishes (the assistant window
 * disables its Review button for the same reason).
 * Cached so the titlebar can query the last value on mount (a soft reload
 * re-mounts the renderer).
 */
let agentBusy = false;

function setAgentBusy(busy) {
  agentBusy = !!busy;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:busy', agentBusy);
  }
}

/**
 * The core pushes a fresh licensing badge (e.g. a just-entered serial clears
 * the trial pill). Cache it so a soft reload re-mount can read the last value,
 * and relay to the renderer's titlebar.
 */
function setLicense(tag) {
  LICENSE_TAG = String(tag || '');
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:license', LICENSE_TAG);
  }
}

/**
 * The DevTools window (our own host for the app window's DevTools) - see
 * toggleDevTools.
 */
let devToolsWin = null;

/**
 * The assistant's Dev Tools button (the core sends `tweakable:toggle-devtools`)
 * and the View menu shortcut: toggle DevTools on THIS app's window. The window
 * belongs to this process, not the core's, so only this process can open its
 * DevTools.
 *
 * We render DevTools into our OWN BrowserWindow rather than the default
 * detached window, purely so it carries a real title + taskbar icon (a plain
 * detached DevTools window shows a generic placeholder icon). The `</>`
 * DevTools icon is distinct from the app icon, so the two taskbar entries are
 * easy to tell apart. The host window and the DevTools session are kept in
 * sync: closing either closes the other.
 */
function toggleDevTools() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const wc = mainWindow.webContents;
  // Already open by any path -> close it. We track our OWN host window
  // (devToolsWin) as the source of truth: with a custom DevTools host
  // (setDevToolsWebContents + detach), wc.isDevToolsOpened() under-reports, so
  // relying on it alone would let a second toggle fall through to the open path
  // below, spawn a DUPLICATE host, and freeze the app. Closing the host window
  // tears down the session too (its 'closed' handler), so this is a clean
  // toggle from every entry point (assistant button, View menu, shortcut, or
  // the DevTools window's own close box).
  if ((devToolsWin && !devToolsWin.isDestroyed()) || wc.isDevToolsOpened()) {
    if (wc.isDevToolsOpened()) wc.closeDevTools();
    if (devToolsWin && !devToolsWin.isDestroyed()) devToolsWin.close();
    return;
  }
  const icon = fs.existsSync(DEVTOOLS_ICON)
    ? nativeImage.createFromPath(DEVTOOLS_ICON)
    : APP_ICON && fs.existsSync(APP_ICON)
      ? nativeImage.createFromPath(APP_ICON)
      : undefined;
  devToolsWin = new BrowserWindow({
    width: 1000,
    height: 700,
    icon,
    title: t(
      `${APP_NAME} - DevTools`,
      `${APP_NAME} - Outils de développement`,
      `${APP_NAME} - Entwicklerwerkzeuge`,
      `${APP_NAME} - DevTools`,
      `${APP_NAME}：DevTools`,
    ),
    backgroundColor: '#ffffff',
  });
  devToolsWin.on('closed', () => {
    devToolsWin = null;
    // If the user closed the host window directly, tear down the DevTools
    // session too.
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.isDevToolsOpened()) {
      mainWindow.webContents.closeDevTools();
    }
  });
  // Closing DevTools (toggle again, or an app-window reload) closes the host
  // window.
  wc.once('devtools-closed', () => {
    if (devToolsWin && !devToolsWin.isDestroyed()) devToolsWin.close();
  });
  wc.setDevToolsWebContents(devToolsWin.webContents);
  wc.openDevTools({ mode: 'detach' });
}

/**
 * The core -> app control channel: the core (its app-process.ts) writes
 * one-line commands to our stdin. When run standalone (no core) stdin is the
 * terminal and simply never carries these commands (pendingReview stays 0, no
 * overlay).
 */
function listenForCoreCommands() {
  let channelLogged = false;
  const handle = (cmd) => {
    if (!cmd) return;
    if (!channelLogged) {
      channelLogged = true;
      // One-shot proof the core->app pipe is actually flowing (on Windows,
      // process.stdin silently is not - see below). If you never see this line,
      // no core command ever arrived: soft reload / the apply overlay / focus
      // and the other commands do nothing.
      console.log('[app] core-command channel active');
    }
    if (cmd === 'tweakable:soft-reload') void softReload();
    else if (cmd === 'tweakable:applying') showApplying();
    else if (cmd === 'tweakable:apply-aborted') showApplyAborted();
    else if (cmd === 'tweakable:toggle-devtools') toggleDevTools();
    else if (cmd === 'tweakable:focus') focusWindow();
    else if (cmd === 'tweakable:refresh-identity') refreshIdentity();
    else if (cmd === 'tweakable:reload-page') reloadPage();
    else if (cmd.startsWith('tweakable:open-files ')) {
      receiveOpenFiles(cmd.slice('tweakable:open-files '.length));
    } else if (cmd.startsWith('tweakable:open-urls ')) {
      receiveOpenUrls(cmd.slice('tweakable:open-urls '.length));
    } else if (cmd.startsWith('tweakable:default-handler ')) {
      receiveDefaultHandler(cmd.slice('tweakable:default-handler '.length));
    } else if (cmd.startsWith('tweakable:start-at-login ')) {
      receiveStartAtLogin(cmd.slice('tweakable:start-at-login '.length));
    } else if (cmd.startsWith('tweakable:set-runtime')) {
      setRuntime(cmd.slice('tweakable:set-runtime'.length).trim());
    } else if (cmd.startsWith('tweakable:pending')) {
      setPendingReview(parseInt(cmd.slice('tweakable:pending'.length).trim(), 10));
    } else if (cmd.startsWith('tweakable:busy')) {
      setAgentBusy(cmd.slice('tweakable:busy'.length).trim() === '1');
    } else if (cmd.startsWith('tweakable:license')) {
      setLicense(cmd.slice('tweakable:license'.length).trim());
    } else if (cmd.startsWith('tweakable:official-name ')) {
      officialName = cmd.slice('tweakable:official-name '.length).trim();
    } else if (cmd.startsWith('tweakable:official ')) {
      officialVersion = cmd.slice('tweakable:official '.length).trim();
      pushVersions();
    }
  };
  let buffer = '';
  const onData = (buf) => {
    buffer += buf.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      handle(buffer.slice(0, nl).trim());
      buffer = buffer.slice(nl + 1);
    }
  };
  // The core writes its commands to our fd 0 (a pipe it created). In an
  // Electron GUI main process on WINDOWS, `process.stdin` is frequently NOT
  // wired to that pipe - it stays an empty, non-flowing stream - so no command
  // would ever arrive and soft reload, the apply overlay, focus, etc. would
  // silently do nothing (a full relaunch still works - it never uses stdin).
  // Reading the raw fd 0 directly avoids that; `process.stdin` is correct
  // everywhere else.
  let input = process.stdin;
  if (process.platform === 'win32') {
    try {
      input = fs.createReadStream(null, { fd: 0 });
    } catch {
      input = process.stdin; // no pipe (standalone run) - nothing to read either way
    }
  }
  input.on('data', onData);
  input.on('error', () => {
    /* stdin closed (standalone / the core exited) - nothing to read */
  });
  // The pipe ending means the core that spawned us has exited (it never closes
  // it otherwise). An app must not outlive its core: the core's
  // window/assistant have closed, and a leftover instance holds our
  // single-instance lock - so the NEXT launch of this app (a copy switch, a
  // reinstall) would fail with "The app failed to start". Quitting also stops
  // our backend (before-quit below).
  // Only when a core actually drove us (it sets TWEAKABLE_CORE_VERSION); a
  // standalone run with a closed stdin keeps running.
  const onCoreGone = () => {
    if (!CORE_VERSION) return;
    console.log('[app] core-command channel closed (the core is gone) - quitting.');
    app.quit();
  };
  input.on('end', onCoreGone);
  input.on('close', onCoreGone);
  if (typeof input.resume === 'function') input.resume();
}

// --- window ------------------------------------------------------------------

let mainWindow = null;

function backendUrl() {
  return `http://127.0.0.1:${backendPort}`;
}

function reloadWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) void mainWindow.loadURL(backendUrl());
}

/**
 * Load the dev URL into `wc` and resolve only once Vite's dep graph is STABLE -
 * i.e. a page load happened that was NOT followed by a re-optimize for a short
 * quiet window. If a load DOES trigger a re-optimize (the discovery case
 * above), we reload `wc` to pull the freshly-optimized, consistent module set
 * and keep waiting. Because the caller keeps `wc` hidden/overlaid until this
 * resolves, the transient re-optimize + reload is never seen. In prod this is a
 * plain load (no dep optimizer at all).
 */
function loadUntilStable(wc) {
  return new Promise((resolve) => {
    if (!wc || wc.isDestroyed()) return resolve();
    const dev = RUNTIME_MODE === 'dev' && !!DEV_COMMAND;
    if (!dev) {
      wc.once('did-finish-load', () => resolve());
      void wc.loadURL(backendUrl());
      return;
    }
    const SETTLE_MS = 700; // quiet time after a load with no re-optimize before we call it stable
    const HARD_CAP_MS = 9000; // absolute cap so a hung dev server can never leave the window hidden
    const prevCb = devReoptimizeCb; // restored on finish (the steady-state recovery)
    let done = false;
    let settleTimer = null;
    let reloadTimer = null;
    const onLoad = () => {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(finish, SETTLE_MS);
    };

    function finish() {
      if (done) return;
      done = true;
      clearTimeout(settleTimer);
      clearTimeout(reloadTimer);
      clearTimeout(capTimer);
      if (!wc.isDestroyed()) wc.removeListener('did-finish-load', onLoad);
      devReoptimizeCb = prevCb;
      resolve();
    }
    // While warming: a re-optimize means "not stable yet" - cancel the pending
    // settle and reload this wc (debounced; markers arrive in a burst) so its
    // next load uses the new consistent hashes.
    devReoptimizeCb = () => {
      clearTimeout(settleTimer);
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        if (!done && !wc.isDestroyed()) void wc.loadURL(backendUrl());
      }, 150);
    };
    wc.on('did-finish-load', onLoad);
    const capTimer = setTimeout(finish, HARD_CAP_MS);
    void wc.loadURL(backendUrl());
  });
}

/**
 * Warm the dev server in a HIDDEN, throwaway window before the visible window
 * (re)loads it, so the first-load discovery + re-optimize + reload are absorbed
 * off-screen. Used on a runtime SWITCH into edit-mode, where the main window is
 * already visible (the launch path instead warms the main window itself while
 * it is still hidden - see createWindow). No-op unless the dev runtime is
 * active.
 */
async function warmDevServer() {
  if (!(RUNTIME_MODE === 'dev' && DEV_COMMAND)) return;
  let warm = null;
  warming = true; // keep the Layer 2 watchdog quiet through the warm-up's own reload churn
  try {
    warm = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    await loadUntilStable(warm.webContents);
  } catch (err) {
    console.error('[app] dev warm-up failed (continuing):', err && err.message);
  } finally {
    warming = false;
    if (warm && !warm.isDestroyed()) warm.destroy();
  }
}

/**
 * Steady-state recovery: a re-optimize happened while the app was already
 * running in edit-mode (e.g. the assistant installed and imported a new client
 * package, and the apply landed via HMR). Cover the window with the loading
 * overlay and reload it so it self-heals instead of sticking.
 */
function onDevReoptimizeSteady() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible()) mainWindow.webContents.send('app:reloading'); // the loading overlay
  clearTimeout(steadyReloadTimer);
  steadyReloadTimer = setTimeout(() => reloadWindow(), 200);
}

// --- Layer 2: main-process renderer-failure watchdog -------------------------
// Layer 1 (the app's root error boundary + its recovery card) only catches
// errors the framework SURFACES while the renderer is alive. A dead or frozen
// renderer has no live JS to draw that card: a crashed render process (white
// screen), a page that never loads (backend not up), a hung page, or a page
// that loads but never mounts. The main process is the only place that can
// notice those, so these webContents watchdogs do - and offer recovery through
// a native dialog (Reload / Open assistant / Quit), reusing the affordances
// that already exist (reloadWindow / summonMarker / app.quit), styled like the
// core's own recovery dialog.
//
// They must NOT fight the app's OWN expected reloads: a soft reload / runtime
// switch, the dev warm-up churn, and quit all reload or kill the page on
// purpose. watchdogSuspended() gates every path on that state. (A backend-crash
// resupervise reloads only AFTER the backend is healthy again, so its reload
// does not trip did-fail-load.)

/**
 * many hangs are transient; wait before offering recovery
 */
const UNRESPONSIVE_GRACE_MS = 4000;
/**
 * how long after a load to wait for the renderer's app:ready signal
 */
const READY_TIMEOUT_MS = 6000;
/**
 * did-fail-load: silent retries before offering recovery
 */
const LOAD_MAX_RETRIES = 3;
/**
 * backoff = base * attempt (400 / 800 / 1200 ms)
 */
const LOAD_RETRY_BASE_MS = 400;

/**
 * set in before-quit; the watchdog ignores the teardown reload/kill
 */
let appQuitting = false;
/**
 * true while the dev warm-up drives its own hidden load churn (loadUntilStable)
 */
let warming = false;
/**
 * only one watchdog dialog at a time
 */
let recoveryDialogOpen = false;
let loadRetries = 0;
let loadRetryTimer = null;
/**
 * the renderer signalled app:ready for the current load
 */
let pageReady = false;
let readyTimer = null;

/**
 * Expected-reload state: the watchdog stays quiet while the app itself is
 * reloading/killing the page. NB: backendStopping is intentionally NOT
 * included - startBackend leaves it set after a failed launch, and that is
 * exactly a case (backend never came up) the watchdog should catch.
 */
function watchdogSuspended() {
  return softReloading || appQuitting || warming;
}

/**
 * The native recovery dialog for a main-process-detected failure. Modeled on
 * the core's own recovery dialog (its main.ts showRecovery): a real title + app
 * icon, and similar escape hatches.
 * The async dialog does not block the event loop, so 'responsive'/health
 * signals keep flowing.
 */
async function showWatchdogRecovery(message, detail) {
  if (recoveryDialogOpen || !mainWindow || mainWindow.isDestroyed()) return;
  recoveryDialogOpen = true;
  try {
    const icon =
      APP_ICON && fs.existsSync(APP_ICON) ? nativeImage.createFromPath(APP_ICON) : undefined;
    const res = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      ...(icon ? { icon } : {}),
      title: t(
        `${APP_NAME} - recovery`,
        `${APP_NAME} - récupération`,
        `${APP_NAME} - Wiederherstellung`,
        `${APP_NAME} - recuperación`,
        `${APP_NAME}：復旧`,
      ),
      message,
      detail,
      buttons: [
        t('Reload', 'Recharger', 'Neu laden', 'Recargar', '再読み込み'),
        t(
          'Open assistant',
          "Ouvrir l'assistant",
          'Assistent öffnen',
          'Abrir el asistente',
          'アシスタントを開く',
        ),
        t('Quit', 'Quitter', 'Beenden', 'Salir', '終了'),
      ],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (res.response === 1)
      console.log(summonMarker()); // ask the core to show the assistant beside the app
    else if (res.response === 2) app.quit();
    else reloadWindow(); // Reload (also the default / cancel action)
  } catch (err) {
    console.error('[app] recovery dialog failed:', err && err.message);
  } finally {
    recoveryDialogOpen = false;
  }
}

/**
 * Forward the page's console WARNINGS and ERRORS to this process's output,
 * where the core keeps them and hands them to the assistant, which reads them
 * when the user reports a bug: a refused load (CSP), an uncaught exception in a
 * component... A plain console.log / info stays in the Dev Tools only. One line
 * each, with any `[app]` defused: a message can quote content the page handled
 * (a URL, a subject), and the core reads its `[app] ...` markers from this
 * output.
 */
function forwardPageConsole(win) {
  win.webContents.on('console-message', (e) => {
    const lvl = e.level;
    if (lvl !== 'warning' && lvl !== 'error') return;
    const src = e.sourceId;
    const ln = e.lineNumber;
    const where = src ? ` (${src}${ln ? `:${ln}` : ''})` : '';
    const text = `${String(e.message ?? '').trim()}${where}`
      .replace(/\s*[\r\n]+\s*/g, ' | ')
      .replace(/\[app\]/gi, '(app)')
      .slice(0, 2000);
    (lvl === 'error' ? console.error : console.warn)(`[app] page ${lvl}: ${text}`);
  });
}

/**
 * Attach the watchdogs to the app window's webContents. Called once from
 * createWindow.
 */
function installWatchdog(win) {
  const wc = win.webContents;

  // The render process died (crash / kill / OOM) - a white screen with no live
  // JS to draw the in-app recovery card. 'clean-exit' is a normal teardown;
  // ignore it (and any expected reload or quit). Everything else gets the
  // native recovery dialog.
  wc.on('render-process-gone', (_e, details) => {
    const reason = (details && details.reason) || 'unknown';
    if (reason === 'clean-exit') return;
    if (watchdogSuspended()) return;
    console.error(`[app] renderer process gone (${reason})`);
    void showWatchdogRecovery(
      t(
        'The app stopped working',
        "L'application a cessé de fonctionner",
        'Die App funktioniert nicht mehr',
        'La app dejó de funcionar',
        'アプリが動作しなくなりました',
      ),
      t(
        `The app's page crashed (${reason}). Your data is safe.\n\nReload to restart it, or open the assistant to fix it or restore a working version.`,
        `La page de l'application a planté (${reason}). Vos données sont intactes.\n\nRechargez-la pour la redémarrer, ou ouvrez l'assistant pour la réparer ou restaurer une version qui fonctionne.`,
        `Die Seite der App ist abgestürzt (${reason}). Deine Daten sind sicher.\n\nLade neu, um sie neu zu starten, oder öffne den Assistenten, um sie zu reparieren oder eine funktionierende Version wiederherzustellen.`,
        `La página de la app falló (${reason}). Tus datos están a salvo.\n\nRecarga para reiniciarla, o abre el asistente para arreglarla o restaurar una versión que funcione.`,
        `アプリのページがクラッシュしました（${reason}）。データは安全です。\n\n再読み込みして再起動するか、アシスタントを開いて修正するか、動作するバージョンに戻してください。`,
      ),
    );
  });

  // The page hung (its render process stopped pumping events). Many hangs are
  // transient (a long synchronous task), so wait a short beat; if it is STILL
  // not responding, offer recovery. 'responsive' cancels a pending offer when
  // the page recovers on its own.
  let unresponsiveTimer = null;
  wc.on('unresponsive', () => {
    if (unresponsiveTimer || watchdogSuspended()) return;
    unresponsiveTimer = setTimeout(() => {
      unresponsiveTimer = null;
      if (watchdogSuspended()) return;
      if (!wc.isDestroyed() && wc.isCrashed()) return; // a real crash is render-process-gone's job
      console.error('[app] renderer unresponsive');
      void showWatchdogRecovery(
        t(
          'The app is not responding',
          "L'application ne répond pas",
          'Die App reagiert nicht',
          'La app no responde',
          'アプリが応答していません',
        ),
        t(
          'The app has stopped responding. You can wait for it to recover, reload it, or open the assistant to fix it or restore a working version.',
          "L'application a cessé de répondre. Vous pouvez attendre qu'elle se rétablisse, la recharger, ou ouvrir l'assistant pour la réparer ou restaurer une version qui fonctionne.",
          'Die App reagiert nicht mehr. Du kannst warten, bis sie sich erholt, sie neu laden oder den Assistenten öffnen, um sie zu reparieren oder eine funktionierende Version wiederherzustellen.',
          'La app dejó de responder. Puedes esperar a que se recupere, recargarla o abrir el asistente para arreglarla o restaurar una versión que funcione.',
          'アプリが応答しなくなりました。回復するまで待つか、再読み込みするか、アシスタントを開いて修正するか、動作するバージョンに戻せます。',
        ),
      );
    }, UNRESPONSIVE_GRACE_MS);
  });
  wc.on('responsive', () => {
    clearTimeout(unresponsiveTimer);
    unresponsiveTimer = null;
  });

  // The MAIN frame failed to load (e.g. the backend is not up yet). errorCode
  // -3 is ERR_ABORTED - a load superseded by another navigation/reload, which
  // is normal - ignore it. Otherwise retry a few times with a small backoff
  // (the backend may just need a moment), then offer recovery.
  wc.on('did-fail-load', (_e, errorCode, errorDescription, _validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || watchdogSuspended()) return;
    if (loadRetries < LOAD_MAX_RETRIES) {
      loadRetries += 1;
      const wait = LOAD_RETRY_BASE_MS * loadRetries;
      console.error(
        `[app] page failed to load (${errorCode} ${errorDescription}); ` +
          `retry ${loadRetries}/${LOAD_MAX_RETRIES} in ${wait}ms`,
      );
      clearTimeout(loadRetryTimer);
      loadRetryTimer = setTimeout(() => {
        if (!watchdogSuspended()) reloadWindow();
      }, wait);
      return;
    }
    console.error(`[app] page failed to load (${errorCode} ${errorDescription}); giving up`);
    loadRetries = 0; // let a manual Reload from the dialog get a fresh round of retries
    const cause = errorDescription || errorCode;
    void showWatchdogRecovery(
      t(
        'The app could not be loaded',
        "L'application n'a pas pu être chargée",
        'Die App konnte nicht geladen werden',
        'No se pudo cargar la app',
        'アプリを読み込めませんでした',
      ),
      t(
        `The app's page failed to load (${cause}).\n\nReload to try again, or open the assistant to fix it or restore a working version.`,
        `La page de l'application n'a pas pu se charger (${cause}).\n\nRechargez pour réessayer, ou ouvrez l'assistant pour la réparer ou restaurer une version qui fonctionne.`,
        `Die Seite der App konnte nicht geladen werden (${cause}).\n\nLade neu, um es erneut zu versuchen, oder öffne den Assistenten, um sie zu reparieren oder eine funktionierende Version wiederherzustellen.`,
        `La página de la app no se pudo cargar (${cause}).\n\nRecarga para volver a intentarlo, o abre el asistente para arreglarla o restaurar una versión que funcione.`,
        `アプリのページを読み込めませんでした（${cause}）。\n\n再読み込みしてもう一度試すか、アシスタントを開いて修正するか、動作するバージョンに戻してください。`,
      ),
    );
  });

  // A new page starts loading (main frame, not an in-page navigation): its
  // app:ready is still to come.
  // Reset HERE, not on did-finish-load - the app can mount before the load
  // event (that waits for every image / font, the app's bundle is a dynamic
  // import), and a ready already received would then be wiped, giving a false
  // "did not finish starting" over a working page.
  wc.on('did-start-navigation', (e) => {
    if (!e.isMainFrame || e.isSameDocument) return;
    pageReady = false;
  });

  // A load SUCCEEDED (main frame): reset the retry counter and arm the "never
  // became ready" check. did-finish-load only means the HTML + assets arrived,
  // NOT that the app actually mounted; the renderer sends app:ready (from the
  // app's root layout / component) once it has. If that never arrives, the page
  // loaded but is blank/broken (e.g. a bootstrap error before Layer 1's
  // boundary is live).
  wc.on('did-finish-load', () => {
    loadRetries = 0;
    clearTimeout(loadRetryTimer);
    if (watchdogSuspended()) return;
    clearTimeout(readyTimer);
    if (pageReady) return; // it mounted before the load event
    readyTimer = setTimeout(() => {
      if (pageReady || watchdogSuspended()) return;
      if (!wc.isDestroyed() && wc.isCrashed()) return; // a crash is render-process-gone's job
      console.error('[app] page loaded but never signalled ready');
      void showWatchdogRecovery(
        t(
          'The app did not finish starting',
          "L'application n'a pas fini de démarrer",
          'Die App ist nicht fertig gestartet',
          'La app no terminó de iniciarse',
          'アプリの起動が完了しませんでした',
        ),
        t(
          'The app loaded but did not finish starting up (its screen may be blank).\n\nReload to try again, or open the assistant to fix it or restore a working version.',
          "L'application s'est chargée mais n'a pas fini de démarrer (son écran est peut-être vide).\n\nRechargez pour réessayer, ou ouvrez l'assistant pour la réparer ou restaurer une version qui fonctionne.",
          'Die App wurde geladen, ist aber nicht fertig gestartet (ihr Bildschirm ist eventuell leer).\n\nLade neu, um es erneut zu versuchen, oder öffne den Assistenten, um sie zu reparieren oder eine funktionierende Version wiederherzustellen.',
          'La app se cargó pero no terminó de iniciarse (puede que su pantalla esté en blanco).\n\nRecarga para volver a intentarlo, o abre el asistente para arreglarla o restaurar una versión que funcione.',
          'アプリは読み込まれましたが、起動が完了しませんでした（画面が空白になっている可能性があります）。\n\n再読み込みしてもう一度試すか、アシスタントを開いて修正するか、動作するバージョンに戻してください。',
        ),
      );
    }, READY_TIMEOUT_MS);
  });
}

/**
 * The renderer signalled it has mounted/hydrated (preload recovery.ready ->
 * app:ready). Clears the "never became ready" watchdog for the current load.
 */
function onRendererReady() {
  pageReady = true;
  clearTimeout(readyTimer);
  if (reloadDonePending) reportReloadDone();
}

/**
 * The core waits for `[app] reload done` after asking for a soft reload / page
 * reload (we announce `reload-done`), so its Apply - and the assistant's
 * progress indicator - ends when the NEW page is showing, not the moment the
 * command arrived (the backend restart + page load take seconds). Printed once
 * the reloaded page signals app:ready, or capped so a page that never mounts
 * cannot hold the Apply (the watchdog above offers recovery for that one).
 */
const RELOAD_DONE_CAP_MS = READY_TIMEOUT_MS + 2000;
let reloadDonePending = false;
let reloadDoneTimer = null;

function reportReloadDoneWhenReady() {
  if (!mainWindow || mainWindow.isDestroyed()) return reportReloadDone();
  reloadDonePending = true;
  clearTimeout(reloadDoneTimer);
  reloadDoneTimer = setTimeout(reportReloadDone, RELOAD_DONE_CAP_MS);
}

function reportReloadDone() {
  clearTimeout(reloadDoneTimer);
  reloadDoneTimer = null;
  reloadDonePending = false;
  console.log('[app] reload done');
}

function readWindowState() {
  try {
    const s = JSON.parse(fs.readFileSync(WINDOW_STATE_FILE, 'utf8'));
    if (s && typeof s.width === 'number' && typeof s.height === 'number') return s;
  } catch {
    /* first run / unreadable - use defaults */
  }
  return null;
}

/**
 * The last known NORMAL (un-maximized) bounds - the size + position to reopen
 * at. Tracked separately from the maximized flag because a maximized/fullscreen
 * window's own bounds are the work area, not the size to restore to; sampling
 * skips those states. Initialized from the saved state in createWindow so a
 * window that opens maximized still remembers a real normal size.
 * `placingWindow` suppresses saves while we are programmatically positioning
 * the window at launch (below), so that transient placement never overwrites
 * the saved state.
 */
let lastNormalBounds = null;
let saveStateTimer = null;
let placingWindow = false;
/**
 * Set once the quit starts: the state is saved right then
 * (saveWindowStateForQuit), and nothing after may overwrite it. While the
 * window is torn down, X11 window managers drop its maximized state (a
 * withdrawn window has none), which Chromium reports as an 'unmaximize' - saved
 * as is, every quit of a maximized window (an apply's relaunch included) would
 * reopen it un-maximized.
 */
let windowStateFrozen = false;

function persistWindowState() {
  if (!mainWindow || mainWindow.isDestroyed() || windowStateFrozen) return;
  const b = lastNormalBounds || mainWindow.getNormalBounds();
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      WINDOW_STATE_FILE,
      JSON.stringify({
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height,
        maximized: mainWindow.isMaximized(),
      }),
    );
  } catch (err) {
    console.error('[app] could not save window state:', err && err.message);
  }
}

/**
 * Do bounds cover their display's whole work area - a MAXIMIZED window's size
 * rather than a normal one? A window manager can report the resize of a
 * maximize before the window says it is maximized (KDE), so isMaximized() alone
 * is not enough to tell. A few DIPs of slack: fractional scaling rounds the
 * bounds.
 */
function fillsWorkArea(b) {
  const wa = screen.getDisplayMatching(b).workArea;
  return b.width >= wa.width - 8 && b.height >= wa.height - 8;
}

/**
 * Window placement diagnostics: for a few seconds after the window is revealed,
 * log what happens to it (maximize, un-maximize, a snap), with the time since
 * the reveal - to see what un-maximizes a window that was reopened maximized.
 */
let revealedAt = 0;

function placementLog(what) {
  const since = Date.now() - revealedAt;
  if (revealedAt && since < 10000)
    console.log(`[app] window placement: ${what} (${since} ms after the reveal)`);
}

/**
 * Sample the current normal bounds, but only while the window is actually in
 * its normal state.
 */
function sampleNormalBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (
    !mainWindow.isMaximized() &&
    !mainWindow.isMinimized() &&
    !mainWindow.isFullScreen() &&
    !fillsWorkArea(mainWindow.getBounds())
  ) {
    const b = mainWindow.getBounds();
    lastNormalBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
  }
}

// --- the window size on the physical-pixel grid (the window edge line) -------
/**
 * At a fractional display scale (125 %, 150 %) an odd DIP size lands on half a
 * physical pixel, and the outermost pixel of the content - where the window
 * edge is drawn (html.window-edge in the global styles)
 * - is rounded away on one side. After a resize settles (resize fires mid-drag
 *   with transient bounds),
 * shrink the window by at most step-1 DIP onto the grid where step *
 * scaleFactor is a whole number.
 * Not on macOS (its own frame) nor while maximized / full screen - nor while
 * the window is being placed or fills the work area: on KDE the resize of a
 * maximize comes BEFORE isMaximized() says so, and resizing the window then
 * makes the window manager drop the maximize (the window reopened
 * un-maximized).
 */
function dipSnapStep(scaleFactor) {
  for (let m = 1; m <= 8; m++) {
    if (Math.abs(scaleFactor * m - Math.round(scaleFactor * m)) < 1e-6) return m;
  }
  return 1;
}

function snapToPixelGrid(win) {
  if (!win || win.isDestroyed() || win.isMaximized() || win.isFullScreen() || placingWindow) return;
  const b = win.getBounds();
  if (fillsWorkArea(b)) return;
  const step = dipSnapStep(screen.getDisplayMatching(b).scaleFactor);
  if (step <= 1) return;
  const w = b.width - (b.width % step);
  const h = b.height - (b.height % step);
  if (w === b.width && h === b.height) return;
  placementLog(`snapped to the pixel grid, ${b.width}x${b.height} -> ${w}x${h}`);
  win.setSize(w, h);
}

function snapOnResizeSettled(win) {
  if (process.platform === 'darwin') return;
  let timer = null;
  win.on('resize', () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => snapToPixelGrid(win), 90);
  });
}

/**
 * Resize/move handler: re-sample the normal bounds, then debounce a write (a
 * drag fires these continuously, so we don't hammer the disk).
 */
function scheduleSaveWindowState() {
  if (placingWindow || windowStateFrozen) return;
  sampleNormalBounds();
  if (saveStateTimer) clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    saveStateTimer = null;
    persistWindowState();
  }, 400);
}

/**
 * Maximize/unmaximize/close handler: persist right away (the maximized flag
 * changed, or we are closing). No re-sample - a maximized window's bounds
 * aren't the size to restore to.
 */
function persistWindowStateNow() {
  if (placingWindow || windowStateFrozen) return;
  if (saveStateTimer) clearTimeout(saveStateTimer);
  saveStateTimer = null;
  persistWindowState();
}

/**
 * The quit is starting: save the window's state now, while it is still on
 * screen as the user left it, and keep it (see windowStateFrozen).
 */
function saveWindowStateForQuit() {
  if (!mainWindow || mainWindow.isDestroyed() || windowStateFrozen) return;
  if (!placingWindow) {
    if (saveStateTimer) clearTimeout(saveStateTimer);
    saveStateTimer = null;
    persistWindowState();
    console.log(
      `[app] window placement: saved for the next launch (maximized=${mainWindow.isMaximized()})`,
    );
  }
  windowStateFrozen = true;
}

// --- window placement across restarts ----------------------------------------
// A full restart respawns this process, so the window is recreated from the
// saved state above.
// Frameless windows are the tricky case: some window managers (notably KDE)
// ignore geometry set before a window is shown and map it onto the monitor
// under the CURSOR - so a restart would "jump" screens. These helpers reopen
// the window where it was: apply the saved placement inside ready-to-show, then
// re-assert the monitor once after the WM has settled.

/**
 * Does a saved placement still land on a connected display? (A monitor may be
 * gone since it was saved - then a frameless window would open off-screen with
 * no way to drag it back.) Require at least a grabbable sliver to overlap some
 * display's work area.
 */
function boundsOnSomeDisplay(b) {
  if (!b || typeof b.x !== 'number' || typeof b.y !== 'number') return false;
  return screen.getAllDisplays().some((d) => {
    const wa = d.workArea;
    const overlapW = Math.min(b.x + b.width, wa.x + wa.width) - Math.max(b.x, wa.x);
    const overlapH = Math.min(b.y + b.height, wa.y + wa.height) - Math.max(b.y, wa.y);
    return overlapW > 80 && overlapH > 40;
  });
}

/**
 * A frameless window can only be moved by its OWN titlebar, so a top edge above
 * the work area leaves no way to drag it back. That happens with a placement
 * saved off-screen, or with the bounds the WM restores right after the monitors
 * woke up (computed with a stale scale - see resyncWindowToDisplays).
 * Pull the window vertically inside the work area of the display it lands on
 * (and no taller than it).
 */
function withReachableTitlebar(b) {
  const wa = screen.getDisplayMatching(b).workArea;
  const height = Math.min(b.height, wa.height);
  const y = Math.min(Math.max(b.y, wa.y), wa.y + wa.height - height);
  return { x: b.x, y, width: b.width, height };
}

/**
 * After an un-maximize, the WM restores the window's normal bounds - possibly
 * off the top of the screen (see withReachableTitlebar). Once it has settled,
 * pull it back if so.
 */
function keepTitlebarReachableAfterRestore(win) {
  setTimeout(() => {
    if (win.isDestroyed() || win.isMaximized() || win.isMinimized() || win.isFullScreen()) return;
    const b = win.getBounds();
    const fixed = withReachableTitlebar(b);
    if (fixed.y !== b.y || fixed.height !== b.height) win.setBounds(fixed);
  }, 300);
}

/**
 * Place the (hidden) window at its saved spot and reveal it. For a maximized
 * reopen, pre-size to the saved monitor's work area FIRST so the maximize lands
 * on the right screen. State saving is suppressed until the WM settles, so this
 * programmatic positioning never overwrites the save.
 */
function placeAndShow(win, normal, wantMax) {
  if (!win || win.isDestroyed() || win.isVisible()) return;
  placingWindow = true;
  revealedAt = Date.now();
  console.log(
    `[app] window placement: reopening ${wantMax ? 'maximized' : 'normal'}` +
      (normal ? ` (normal bounds ${JSON.stringify(normal)})` : ''),
  );
  if (wantMax) {
    const disp = normal ? screen.getDisplayMatching(normal) : screen.getPrimaryDisplay();
    win.setBounds(disp.workArea);
    win.maximize();
  } else if (normal) {
    win.setBounds(normal);
  }
  win.show();
  scheduleMonitorCorrection(win, normal, wantMax);
  setTimeout(() => (placingWindow = false), 400); // stop suppressing once settled (> correction)
}

/**
 * KDE fallback: if the WM re-centered the frameless window onto the wrong
 * monitor at map time, nudge it back onto the saved one (re-maximizing there if
 * it was maximized). A no-op - and so invisible - whenever the placement
 * already stuck.
 */
function scheduleMonitorCorrection(win, normal, wantMax) {
  if (!normal) return;
  setTimeout(() => {
    if (win.isDestroyed()) return;
    const b = win.getBounds();
    const center = { x: b.x + Math.floor(b.width / 2), y: b.y + Math.floor(b.height / 2) };
    const wantDisp = screen.getDisplayMatching(normal);
    const onWrongMonitor = screen.getDisplayNearestPoint(center).id !== wantDisp.id;
    // Only compare position when NOT maximized - a maximized window's bounds
    // are the work area, not the saved normal bounds, so that mismatch is
    // expected.
    const movedByWM = !win.isMaximized() && !wantMax && (b.x !== normal.x || b.y !== normal.y);
    if (!onWrongMonitor && !movedByWM) return;
    console.log(
      `[app] window placement: correcting (${onWrongMonitor ? 'wrong monitor' : 'moved by the window manager'})` +
        (wantMax ? ', then maximizing again' : ''),
    );
    if (win.isMaximized()) win.unmaximize(); // required before it can be moved
    if (wantMax) {
      win.setBounds(wantDisp.workArea);
      win.maximize();
    } else {
      win.setBounds(normal);
    }
  }, 300);
}

// --- re-sync the window after a display change (Linux) -----------------------
/**
 * When monitors wake up (or a monitor's scale changes) on Linux, the outputs
 * come back one after the other and the desktop-wide scale X11 apps use can
 * change mid-way. Chromium can then end up DRAWING the window at one scale
 * while converting POINTER positions with another: the window looks fine (often
 * too small), but every click lands off-target - by the ratio of the two
 * scales - and the titlebar stops responding (nothing to hit above the window
 * top). Any window state change makes Chromium re-sync, so once the displays
 * have settled we force one: a maximized window is re-maximized on its
 * monitor's work area (as placeAndShow does), a normal one is resized by 1px
 * and back. Windows and macOS handle display changes natively - no-op there.
 */
const DISPLAY_SETTLE_MS = 1500;
let displayResyncTimer = null;

function scheduleDisplayResync(reason) {
  if (process.platform !== 'linux') return;
  if (displayResyncTimer) clearTimeout(displayResyncTimer);
  displayResyncTimer = setTimeout(() => resyncWindowToDisplays(reason), DISPLAY_SETTLE_MS);
}

function resyncWindowToDisplays(reason) {
  displayResyncTimer = null;
  const win = mainWindow;
  if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized() || win.isFullScreen()) {
    return;
  }
  const maximized = win.isMaximized();
  const b = win.getBounds();
  const disp = screen.getDisplayMatching(b);
  console.log(
    `[app] display change (${reason}): re-syncing the window - maximized=${maximized}` +
      ` bounds=${JSON.stringify(b)} display=${disp.id} scale=${disp.scaleFactor}` +
      ` workArea=${JSON.stringify(disp.workArea)}`,
  );
  placingWindow = true; // a programmatic re-placement: never persist it as the user's window state
  if (maximized) {
    win.unmaximize(); // required before it can be moved
    win.setBounds(disp.workArea);
    win.maximize();
  } else {
    const target = withReachableTitlebar(b);
    win.setBounds({ ...target, width: target.width + 1 });
    setTimeout(() => !win.isDestroyed() && win.setBounds(target), 100);
  }
  setTimeout(() => (placingWindow = false), 400); // stop suppressing once settled
}

/**
 * Watch the displays (call once, after app 'ready'). A work-area-only change (a
 * panel resizing or auto-hiding) does not desync Chromium, so only scale /
 * bounds changes and monitors coming or going trigger a re-sync.
 */
function watchDisplays() {
  screen.on('display-added', () => scheduleDisplayResync('display added'));
  screen.on('display-removed', () => scheduleDisplayResync('display removed'));
  screen.on('display-metrics-changed', (_e, _display, changed) => {
    if (changed.includes('scaleFactor') || changed.includes('bounds')) {
      scheduleDisplayResync(`metrics: ${changed.join(',')}`);
    }
  });
}

/**
 * Show (creating if needed) + focus the app window - used by the tray and
 * single-instance.
 */
function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/**
 * The user launched this app AGAIN while it was running (Start menu / Dock /
 * launcher): bring the window to the front WITH focus. Reached either from the
 * core's `tweakable:focus` stdin command (the core's per-copy instance lock
 * answered the second launch) or from Electron's own `second-instance`
 * (standalone runs). The log line is what the core's E2E asserts on.
 */
function focusWindow() {
  console.log('[app] focus requested (second launch of this app)');
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (process.platform === 'win32') {
    // The second launch owns the foreground now (Windows granted it to the
    // process the user just started), and we are a BACKGROUND process: a plain
    // focus() only blinks our taskbar button.
    // The always-on-top pulse WITH activation is the one reliable way up.
    mainWindow.setAlwaysOnTop(true);
    mainWindow.show();
    mainWindow.focus();
    mainWindow.setAlwaysOnTop(false);
    mainWindow.flashFrame(false);
    return;
  }
  mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  const saved = readWindowState();
  // Only reuse the saved position if it still lands on a connected display (a
  // monitor may be gone since it was saved). `normal` = the un-maximized bounds
  // to reopen at; `wantMax` = reopen maximized. When the saved spot is unusable
  // we pass no x/y and let the WM place it.
  const normal =
    saved && boundsOnSomeDisplay(saved)
      ? withReachableTitlebar({
          x: saved.x,
          y: saved.y,
          width: saved.width || 1100,
          height: saved.height || 760,
        })
      : null;
  // Reopen maximized when the saved state says so; on the FIRST run (no saved
  // state yet) default to maximized too, so the app fills the screen out of the
  // box. Once the user restores/resizes, that choice is saved and honored on
  // the next launch.
  const wantMax = saved ? !!saved.maximized : true;
  lastNormalBounds = normal; // seed the tracker so a maximized reopen still knows its normal size
  const icon =
    APP_ICON && fs.existsSync(APP_ICON) ? nativeImage.createFromPath(APP_ICON) : undefined;
  mainWindow = new BrowserWindow({
    width: normal?.width ?? 1100,
    height: normal?.height ?? 760,
    x: normal?.x,
    y: normal?.y,
    minWidth: 640,
    minHeight: 400,
    // The app draws its OWN titlebar (its Titlebar component - drag region, app
    // name, the Assistant button, settings gear, window controls). On macOS we
    // keep the REAL native traffic-light buttons (titleBarStyle 'hidden'
    // overlays the OS-drawn close/minimize/zoom on an otherwise chromeless
    // window) so the window behaves like a native Mac app - green-button hover
    // menu included; the titlebar hides its own controls and insets to clear
    // them. Every other platform is fully frameless and draws its own controls.
    // y centers the lights in the 32px titlebar (see the Titlebar component).
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 13, y: 10 } }
      : { frame: false }),
    show: false,
    title: APP_NAME,
    icon,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // Keep the OS window title as the app's name even after the page sets its own
  // <title>.
  mainWindow.on('page-title-updated', (e) => {
    e.preventDefault();
    mainWindow?.setTitle(APP_NAME);
  });
  // Re-apply the persisted zoom after every navigation (Chromium resets it on
  // each load).
  mainWindow.webContents.on('did-finish-load', applyZoom);
  // A (re)loading page has not subscribed to opened files / links yet: queue
  // them until it does. Only a new document in the MAIN frame: a frame inside
  // the page (an iframe - e.g. a message body) loading must not make the page
  // look unsubscribed (every later file / link would wait in the queue until
  // the next reload). Not `did-start-loading`, which fires for frames too.
  mainWindow.webContents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    openFilesListening = false;
    openUrlsListening = false;
  });
  // Layer 2: watch this window for a dead/frozen/blank renderer the in-app
  // boundary can't catch.
  installWatchdog(mainWindow);
  forwardPageConsole(mainWindow);
  // Reveal the (hidden) window exactly once. Apply the saved placement INSIDE
  // this callback (maximize() implies show(), which would suppress
  // 'ready-to-show' if done earlier), then reveal. placeAndShow also schedules
  // a deferred monitor correction so a restart reopens where it was instead of
  // jumping to the monitor under the cursor (frameless windows get re-mapped
  // there on some WMs, e.g. KDE).
  let revealed = false;
  const revealWindow = () => {
    if (revealed || !mainWindow || mainWindow.isDestroyed()) return;
    revealed = true;
    placeAndShow(mainWindow, normal, wantMax);
    console.log('[app] window shown'); // marker the core supervisor can watch for (recovery)
  };
  if (RUNTIME_MODE === 'dev' && DEV_COMMAND) {
    // Dev launch: keep the window hidden through Vite's first-load discovery +
    // re-optimize, then reveal a stable page. loadUntilStable does the loadURL
    // and drives any re-optimize reload while the window is still hidden; its
    // hard cap guarantees the window is eventually revealed anyway. `warming`
    // keeps the Layer 2 watchdog quiet through that expected reload churn.
    warming = true;
    void loadUntilStable(mainWindow.webContents).then(() => {
      warming = false;
      revealWindow();
    });
  } else {
    mainWindow.once('ready-to-show', revealWindow);
    // Fallback: on some window managers a frameless window never emits a timely
    // 'ready-to-show', so the window would stay hidden with only the tray icon
    // to bring it back. Revealing on load completion as well guarantees it
    // appears. Guarded, so whichever fires first wins and the other is a
    // harmless no-op.
    mainWindow.webContents.once('did-finish-load', revealWindow);
    void mainWindow.loadURL(backendUrl());
  }
  // Keep the custom maximize/restore button in sync with the real window state,
  // and persist it.
  mainWindow.on('maximize', () => {
    placementLog('maximized');
    mainWindow?.webContents.send('win:maximized', true);
    persistWindowStateNow();
  });
  mainWindow.on('unmaximize', () => {
    placementLog('un-maximized');
    mainWindow?.webContents.send('win:maximized', false);
    persistWindowStateNow();
    if (mainWindow) keepTitlebarReachableAfterRestore(mainWindow);
  });
  mainWindow.on('resize', scheduleSaveWindowState);
  snapOnResizeSettled(mainWindow);
  mainWindow.on('move', scheduleSaveWindowState);
  mainWindow.on('close', persistWindowStateNow);
  mainWindow.on('closed', () => {
    // Close the DevTools host window with the app window - otherwise it keeps a
    // window alive and 'window-all-closed' never fires, so the app wouldn't
    // quit.
    if (devToolsWin && !devToolsWin.isDestroyed()) devToolsWin.close();
    mainWindow = null;
  });
  // The initial page load happens above: dev via loadUntilStable
  // (reveal-gated), prod via loadURL.
}

// --- system tray (app-owned) -------------------------------------------------
// The tray belongs to the app. This is plain Electron: reshape the menu, change
// the icon by app state, add close-to-tray - it is yours. The core has NO tray
// of its own; the guaranteed way to reach the assistant is the core's global
// shortcut (Ctrl/Cmd+Shift+Alt+A by default, changeable in the assistant's
// Settings > Assistant), backed by the titlebar assistant button and this
// tray's "Assistant" item.

let tray = null;

/**
 * The assistant summon marker the core reads (its app-process.ts). Append the
 * app window's screen bounds as JSON so the core can center the assistant OVER
 * the app window (its assistant-window.ts positionOverApp); a bare marker (no
 * window yet) still summons, just without centering. `extra` adds fields to
 * that JSON (e.g. the summon's `draft`).
 */
function markerWithBounds(marker, extra) {
  let payload = {};
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      payload = mainWindow.getBounds();
    } catch {
      // getBounds can throw on a window mid-teardown - fall back to no bounds.
    }
  }
  payload = { ...payload, ...extra };
  return Object.keys(payload).length ? `${marker} ${JSON.stringify(payload)}` : marker;
}

/**
 * `draft` (optional): text the core pre-fills in the assistant's message box -
 * never sent on its own. JSON keeps it on ONE marker line even when it spans
 * several lines; the core caps its length.
 */
function summonMarker(draft) {
  const extra = typeof draft === 'string' && draft.trim() ? { draft: draft.slice(0, 4000) } : {};
  return markerWithBounds('[app] summon assistant', extra);
}

/**
 * The trial pill's marker: summon the assistant AND open its Settings > License
 * section. Carries the app window bounds like the summon marker so the core can
 * center the assistant over the app.
 */
function openLicenseMarker() {
  return markerWithBounds('[app] open license');
}

/**
 * The marker that summons the assistant AND opens its Settings - on `section`
 * when given (a Settings section id such as 'ai'; the core ignores one it
 * doesn't know). Carries the window bounds too.
 */
function openSettingsMarker(section) {
  const extra = typeof section === 'string' && /^[a-z]{1,32}$/.test(section) ? { section } : {};
  return markerWithBounds('[app] open settings', extra);
}

/**
 * The context marker: what the user is looking at in the app right now
 * (assistant.setContext), as one line of JSON - the core adds it to each
 * request the user sends the Assistant (it caps its length).
 */
function contextMarker(text) {
  return `[app] context ${JSON.stringify({ text: typeof text === 'string' ? text.slice(0, 1000) : '' })}`;
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    {
      label: t(
        `Show ${APP_NAME}`,
        `Afficher ${APP_NAME}`,
        `${APP_NAME} anzeigen`,
        `Mostrar ${APP_NAME}`,
        `${APP_NAME}を表示`,
      ),
      click: () => showWindow(),
    },
    // Summon the Tweakable assistant (same stdout marker the titlebar button
    // uses).
    {
      label: t('Assistant', 'Assistant', 'Assistent', 'Asistente', 'アシスタント'),
      click: () => console.log(summonMarker()),
    },
    { type: 'separator' },
    { role: 'quit', label: quitLabel() },
  ]);
}

/**
 * The quit item's label, in each OS's own wording (Electron's default for the
 * quit role, which is English only).
 */
function quitLabel() {
  if (process.platform === 'darwin')
    return t(
      `Quit ${APP_NAME}`,
      `Quitter ${APP_NAME}`,
      `${APP_NAME} beenden`,
      `Salir de ${APP_NAME}`,
      `${APP_NAME}を終了`,
    );
  return process.platform === 'win32'
    ? t('Exit', 'Quitter', 'Beenden', 'Salir', '終了')
    : t('Quit', 'Quitter', 'Beenden', 'Salir', '終了');
}

/**
 * The application menu: the standard app / edit / view / window menus + a
 * DevTools toggle. Only macOS shows it (a menu bar at the top of the screen);
 * on Windows and Linux the window is frameless, so it only provides the
 * keyboard shortcuts. Every item is labelled here because Electron's own labels
 * for its roles are English only; a role keeps its behaviour and shortcut.
 * The app can replace this with a custom menu (or
 * Menu.setApplicationMenu(null)).
 */
function buildAppMenu() {
  const mac = process.platform === 'darwin';
  const separator = { type: 'separator' };
  return Menu.buildFromTemplate([
    {
      role: 'appMenu',
      submenu: [
        {
          role: 'about',
          label: t(
            `About ${APP_NAME}`,
            `À propos de ${APP_NAME}`,
            `Über ${APP_NAME}`,
            `Acerca de ${APP_NAME}`,
            `${APP_NAME}について`,
          ),
        },
        separator,
        { role: 'services', label: t('Services', 'Services', 'Dienste', 'Servicios', 'サービス') },
        separator,
        {
          role: 'hide',
          label: t(
            `Hide ${APP_NAME}`,
            `Masquer ${APP_NAME}`,
            `${APP_NAME} ausblenden`,
            `Ocultar ${APP_NAME}`,
            `${APP_NAME}を非表示`,
          ),
        },
        {
          role: 'hideOthers',
          label: t(
            'Hide Others',
            'Masquer les autres',
            'Andere ausblenden',
            'Ocultar otros',
            'ほかを非表示',
          ),
        },
        {
          role: 'unhide',
          label: t('Show All', 'Tout afficher', 'Alle einblenden', 'Mostrar todo', 'すべてを表示'),
        },
        separator,
        { role: 'quit', label: quitLabel() },
      ],
    },
    // macOS: Close Window (Cmd+W) lives in a File menu, as in every Mac app -
    // the red button's twin.
    // Windows and Linux get Close (Ctrl+W) from the Window menu below.
    ...(mac
      ? [
          {
            role: 'fileMenu',
            label: t('File', 'Fichier', 'Datei', 'Archivo', 'ファイル'),
            submenu: [
              {
                role: 'close',
                label: t(
                  'Close Window',
                  'Fermer la fenêtre',
                  'Fenster schließen',
                  'Cerrar ventana',
                  'ウィンドウを閉じる',
                ),
              },
            ],
          },
        ]
      : []),
    {
      role: 'editMenu',
      label: t('Edit', 'Édition', 'Bearbeiten', 'Edición', '編集'),
      submenu: [
        { role: 'undo', label: t('Undo', 'Annuler', 'Rückgängig machen', 'Deshacer', '元に戻す') },
        { role: 'redo', label: t('Redo', 'Rétablir', 'Wiederholen', 'Rehacer', 'やり直す') },
        separator,
        { role: 'cut', label: t('Cut', 'Couper', 'Ausschneiden', 'Cortar', '切り取り') },
        { role: 'copy', label: t('Copy', 'Copier', 'Kopieren', 'Copiar', 'コピー') },
        { role: 'paste', label: t('Paste', 'Coller', 'Einfügen', 'Pegar', '貼り付け') },
        ...(mac
          ? [
              {
                role: 'pasteAndMatchStyle',
                label: t(
                  'Paste and Match Style',
                  'Coller et adapter le style',
                  'Einfügen und Stil anpassen',
                  'Pegar con el mismo estilo',
                  '貼り付けてスタイルを合わせる',
                ),
              },
              { role: 'delete', label: t('Delete', 'Supprimer', 'Löschen', 'Eliminar', '削除') },
              {
                role: 'selectAll',
                label: t(
                  'Select All',
                  'Tout sélectionner',
                  'Alles auswählen',
                  'Seleccionar todo',
                  'すべてを選択',
                ),
              },
              separator,
              {
                label: t('Speech', 'Parole', 'Sprachausgabe', 'Voz', 'スピーチ'),
                submenu: [
                  {
                    role: 'startSpeaking',
                    label: t(
                      'Start Speaking',
                      'Commencer la lecture',
                      'Sprachausgabe starten',
                      'Iniciar locución',
                      '読み上げを開始',
                    ),
                  },
                  {
                    role: 'stopSpeaking',
                    label: t(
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
          : [
              { role: 'delete', label: t('Delete', 'Supprimer', 'Löschen', 'Eliminar', '削除') },
              separator,
              {
                role: 'selectAll',
                label: t(
                  'Select All',
                  'Tout sélectionner',
                  'Alles auswählen',
                  'Seleccionar todo',
                  'すべてを選択',
                ),
              },
            ]),
      ],
    },
    {
      label: t('View', 'Présentation', 'Ansicht', 'Ver', '表示'),
      submenu: [
        { role: 'reload', label: t('Reload', 'Recharger', 'Neu laden', 'Recargar', '再読み込み') },
        // Route through our own toggleDevTools (custom host window) rather than
        // the built-in role, so there is a SINGLE DevTools mechanism - the
        // built-in role opens a separate default window that would collide with
        // the assistant button's custom host.
        {
          label: t(
            'Toggle Developer Tools',
            'Afficher/masquer les outils de développement',
            'Entwicklerwerkzeuge ein/aus',
            'Alternar herramientas de desarrollo',
            '開発者ツールの切り替え',
          ),
          accelerator: mac ? 'Alt+Cmd+I' : 'Ctrl+Shift+I',
          click: () => toggleDevTools(),
        },
        separator,
        {
          label: t('Actual Size', 'Taille réelle', 'Originalgröße', 'Tamaño real', '実際のサイズ'),
          accelerator: 'CmdOrCtrl+0',
          click: () => setZoom(1),
        },
        {
          label: t('Zoom In', 'Zoom avant', 'Vergrößern', 'Acercar', '拡大'),
          accelerator: 'CmdOrCtrl+Plus',
          click: () => setZoom(currentZoom() + 0.1),
        },
        {
          label: t('Zoom Out', 'Zoom arrière', 'Verkleinern', 'Alejar', '縮小'),
          accelerator: 'CmdOrCtrl+-',
          click: () => setZoom(currentZoom() - 0.1),
        },
        separator,
        {
          role: 'togglefullscreen',
          label: t(
            'Toggle Full Screen',
            'Plein écran',
            'Vollbild ein/aus',
            'Alternar pantalla completa',
            '全画面表示の切り替え',
          ),
        },
      ],
    },
    {
      role: 'windowMenu',
      label: t('Window', 'Fenêtre', 'Fenster', 'Ventana', 'ウィンドウ'),
      submenu: [
        { role: 'minimize', label: t('Minimize', 'Réduire', 'Minimieren', 'Minimizar', '最小化') },
        { role: 'zoom', label: t('Zoom', 'Zoom', 'Zoom', 'Zoom', 'ズーム') },
        ...(mac
          ? [
              separator,
              {
                role: 'front',
                label: t(
                  'Bring All to Front',
                  'Tout ramener au premier plan',
                  'Alle nach vorne bringen',
                  'Traer todo al frente',
                  'すべてを手前に移動',
                ),
              },
            ]
          : [{ role: 'close', label: t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる') }]),
      ],
    },
  ]);
}

/**
 * macOS: a menu-bar TEMPLATE image - the shapes alone, black on transparent,
 * 18pt (+ its @2x twin, which nativeImage loads by itself). macOS draws a tray
 * image at its size in points and tints a template for the light / dark menu
 * bar, so the 1024px app icon would show huge. Windows and Linux scale the app
 * icon down themselves.
 */
const TRAY_TEMPLATE = path.join(DIST_ROOT, 'assets', 'trayTemplate.png');

function trayImage() {
  if (process.platform === 'darwin' && fs.existsSync(TRAY_TEMPLATE)) {
    const img = nativeImage.createFromPath(TRAY_TEMPLATE);
    img.setTemplateImage(true);
    return img;
  }
  if (APP_ICON && fs.existsSync(APP_ICON)) return nativeImage.createFromPath(APP_ICON);
  return nativeImage.createEmpty();
}

function setupTray() {
  if (tray) return;
  try {
    tray = new Tray(trayImage());
    tray.setToolTip(APP_NAME);
    tray.setContextMenu(buildTrayMenu());
    // A left click raises the window (Windows/Linux convention).
    tray.on('click', () => showWindow());
  } catch (err) {
    // Some Linux desktops need libappindicator for a tray; degrade gracefully
    // if absent.
    console.warn('[app] system tray unavailable:', err && err.message);
    tray = null;
  }
}

function destroyTray() {
  if (!tray) return;
  try {
    tray.destroy();
  } catch {
    // A tray mid-teardown can throw on destroy - ignore; we drop the reference
    // either way.
  }
  tray = null;
}

// --- IPC the preload bridges to the renderer ---------------------------------

function registerIpc() {
  // The app's display name, read synchronously by the preload for the titlebar.
  ipcMain.on('app:get-name', (e) => {
    e.returnValue = APP_NAME;
  });
  // The app icon for the titlebar (the manifest icon, the one the taskbar
  // shows), read synchronously by the preload so it paints with the name.
  // Downscaled once to a small PNG data URL - the source can be 1024px, the
  // titlebar draws it at ~18px (128px stays sharp at a 300% zoom on a 2x
  // screen). '' = none.
  ipcMain.on('app:get-icon', (e) => {
    e.returnValue = titlebarIcon();
  });
  ipcMain.on('app:get-glyph', (e) => {
    e.returnValue = titlebarGlyph();
  });
  // The versions for the titlebar (read synchronously by the preload, so they
  // paint with the name): the app's own (our manifest), the core's (the env
  // contract) and the official one (pushed by the core, maybe not yet).
  ipcMain.on('app:get-versions', (e) => {
    e.returnValue = currentVersions();
  });
  // The licensing badge for the titlebar (read synchronously at preload,
  // refreshed live via 'app:license').
  ipcMain.on('app:get-license', (e) => {
    e.returnValue = LICENSE_TAG;
  });
  // The page subscribed to opened files (window.tweakable.onOpenFiles): hand it
  // those that waited.
  ipcMain.handle('app:open-files-listen', (e) => {
    if (!mainWindow || mainWindow.isDestroyed() || e.sender !== mainWindow.webContents) return [];
    openFilesListening = true;
    const queued = openFilesQueue;
    openFilesQueue = [];
    return queued;
  });
  // The same for opened links (window.tweakable.onOpenUrls).
  ipcMain.handle('app:open-urls-listen', (e) => {
    if (!mainWindow || mainWindow.isDestroyed() || e.sender !== mainWindow.webContents) return [];
    openUrlsListening = true;
    const queued = openUrlsQueue;
    openUrlsQueue = [];
    return queued;
  });
  // Is this app the user's default for <scheme>: links / make it so
  // (window.tweakable.defaultHandler).
  ipcMain.handle('app:default-handler', (e, scheme, action) => {
    if (!mainWindow || mainWindow.isDestroyed() || e.sender !== mainWindow.webContents) {
      return { state: 'unavailable', reason: 'unsupported' };
    }
    if (typeof scheme !== 'string' || !/^[a-z][a-z0-9+.-]{1,31}$/.test(scheme)) {
      return { state: 'unavailable', reason: 'not-declared' };
    }
    return askDefaultHandler(scheme, action === 'set' ? 'set' : 'status');
  });
  // Does this app start at login / switch it (window.tweakable.startAtLogin).
  ipcMain.handle('app:start-at-login', (e, action) => {
    if (!mainWindow || mainWindow.isDestroyed() || e.sender !== mainWindow.webContents) {
      return { state: 'unavailable', reason: 'unsupported' };
    }
    return askStartAtLogin(action === 'on' || action === 'off' ? action : 'status');
  });
  // About: everything the app can honestly say about itself (manifest + its own
  // runtime).
  ipcMain.handle('app:info', () => ({
    name: APP_NAME,
    version: manifest.version ?? null,
    officialVersion: officialVersion || null,
    officialName: officialName || null,
    targetKitSlug: manifest.targetKit?.slug ?? null,
    targetKitMajor: manifest.targetKit?.majorVersion ?? null,
    coreVersion: CORE_VERSION || null,
    // The file extensions the app declares (tweakable.json `fileExtensions`):
    // the file manager suggests the app for them (Settings > Open with lists
    // them).
    fileExtensions: Array.isArray(manifest.fileExtensions)
      ? manifest.fileExtensions.filter((x) => typeof x === 'string')
      : [],
    // The app folder, and where its data is: the same folder before
    // Tweakable 1.7 (no TWEAKABLE_APP_SOURCE_DIR then).
    appDir: process.env.TWEAKABLE_APP_SOURCE_DIR || DATA_DIR,
    dataDir: DATA_DIR,
    electron: process.versions.electron ?? null,
    chrome: process.versions.chrome ?? null,
    node: process.versions.node ?? null,
  }));
  // Frameless-window controls.
  ipcMain.handle('win:minimize', () => mainWindow?.minimize());
  ipcMain.handle('win:toggle-maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.handle('win:is-maximized', () => Boolean(mainWindow?.isMaximized()));
  ipcMain.handle('win:close', () => mainWindow?.close());
  // Window zoom (persisted app-window zoom factor).
  ipcMain.handle('win:zoom-get', () => currentZoom());
  ipcMain.handle('win:zoom-by', (_e, delta) => setZoom(currentZoom() + Number(delta || 0)));
  ipcMain.handle('win:zoom-set', (_e, factor) => setZoom(factor));
  ipcMain.handle('win:zoom-reset', () => setZoom(1));
  // Show/hide the titlebar's zoom control (a persisted app pref; Ctrl/Cmd+wheel
  // is unaffected).
  ipcMain.handle('win:zoom-control-get', () => zoomControlVisible());
  ipcMain.handle('win:zoom-control-set', (_e, v) => setZoomControlVisible(v));
  // Show/hide the titlebar's versions: the app's own, and the Tweakable ones
  // (official + Core). Persisted app prefs.
  ipcMain.handle('win:app-version-shown-get', () => appVersionShown());
  ipcMain.handle('win:app-version-shown-set', (_e, v) => setAppVersionShown(v));
  ipcMain.handle('win:tweakable-versions-shown-get', () => tweakableVersionsShown());
  ipcMain.handle('win:tweakable-versions-shown-set', (_e, v) => setTweakableVersionsShown(v));
  // Show/hide the app's system tray icon (a persisted app pref; applied live).
  ipcMain.handle('tray:get', () => trayIconVisible());
  ipcMain.handle('tray:set', (_e, v) => setTrayIconVisible(v));
  // Theme (the app's own nativeTheme-backed theme).
  ipcMain.handle('theme:get', () => currentTheme());
  ipcMain.handle('theme:set', (_e, next) => {
    setTheme(next);
    return currentTheme();
  });
  // The pending-review count the core last pushed (for the titlebar indicator
  // on mount).
  ipcMain.handle('review:pending-get', () => pendingReview);
  // Whether the assistant is mid-turn (for the titlebar pill's inert state on
  // mount).
  ipcMain.handle('review:busy-get', () => agentBusy);
  // Open a web page in the user's browser (the tweakable.app links: Settings >
  // About, the Tweakable help tab, the welcome dialog) - never inside the app
  // window. Only the app window may ask, and only for an http(s) address; true
  // if it was opened.
  ipcMain.handle('shell:open-url', async (e, url) => {
    if (!mainWindow || mainWindow.isDestroyed() || e.sender !== mainWindow.webContents)
      return false;
    let parsed;
    try {
      parsed = new URL(String(url));
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    try {
      await shell.openExternal(parsed.href);
      return true;
    } catch {
      return false;
    }
  });
  // The titlebar's "changes to review" pill: ask the core to show the assistant
  // AND open its Review-changes panel. A marker line on stdout (same app->core
  // channel as the summon marker above); prints harmlessly when run standalone
  // without the core.
  ipcMain.handle('review:open', () => {
    console.log('[app] open review');
  });
  // The app's root error boundary reports a fatal render error; print its first
  // line on stderr so the core sees it (and hands it to the assistant). The
  // full error stays in the recovery card the user sees.
  ipcMain.handle('app:report-error', (_e, info) => {
    const msg = info && typeof info.message === 'string' ? info.message : String(info);
    console.error('[app] renderer error boundary caught:', msg.split('\n')[0]);
  });
  // The renderer signals it has mounted/hydrated (Layer 2 "never became ready"
  // watchdog). A plain one-way send, so no matching reply is needed.
  ipcMain.on('app:ready', () => onRendererReady());
  // The app's language, reported by the page at load and on every change
  // (currentLang above).
  ipcMain.on('app:lang', (_e, lang) => setLang(lang));
  // The titlebar's Assistant button: ask the Tweakable core (this process's
  // parent, which supervises us and owns the assistant window) to show the
  // assistant. The signal is a marker line on stdout - the core watches our
  // output (the same channel as the window-shown marker). Prints harmlessly
  // when run standalone without the core.
  // An optional draft pre-fills the assistant's message box (the user still
  // presses Send).
  ipcMain.handle('assistant:summon', (_e, draft) => {
    console.log(summonMarker(draft));
  });
  // The titlebar's trial pill: ask the core to show the assistant AND open its
  // Settings > License section. A marker line on stdout (same app->core channel
  // as the summon marker); prints harmlessly when run standalone without the
  // core.
  // Ask the core to show the assistant ON ITS CHAT: it closes its Settings and
  // conversation history, so what the app points at there (e.g. the camera
  // button) is in view. A core older than 1.0.425 ignores the flag: a plain
  // summon. Same stdout marker channel; harmless standalone.
  ipcMain.handle('assistant:summon-chat', () => {
    console.log(markerWithBounds('[app] summon assistant', { chat: true }));
  });
  ipcMain.handle('assistant:summon-license', () => {
    console.log(openLicenseMarker());
  });
  // A link in the app (e.g. its help): ask the core to show the assistant AND
  // open its Settings, optionally on a section ('ai', ...). Same stdout marker
  // channel; harmless standalone.
  ipcMain.handle('assistant:open-settings', (_e, section) => {
    console.log(openSettingsMarker(section));
  });
  // What the user is looking at in the app right now (the page's
  // assistant.setContext): the core adds it to each request the user sends the
  // Assistant. Same stdout marker channel; '' clears it; harmless standalone.
  ipcMain.on('assistant:context', (_e, text) => {
    console.log(contextMarker(text));
  });
  // Fire an OS desktop notification. Called from the renderer via the preload
  // bridge.
  ipcMain.handle('notify:show', (_e, opts) => {
    if (!Notification.isSupported()) return false;
    const icon =
      APP_ICON && fs.existsSync(APP_ICON) ? nativeImage.createFromPath(APP_ICON) : undefined;
    const n = new Notification({
      title: (opts && opts.title) || APP_NAME,
      body: (opts && opts.body) || '',
      icon,
    });
    // Clicking the notification raises the app window.
    n.on('click', () => showWindow());
    n.show();
    return true;
  });
}

// --- lifecycle ---------------------------------------------------------------

// Single-instance: a second launch focuses the existing window instead of
// opening another. (Hosted by a core, a second launch never even reaches us:
// the core's own per-copy lock answers it and sends `tweakable:focus` instead -
// see focusWindow. This lock still covers standalone runs.)
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => focusWindow());

  app.whenReady().then(async () => {
    // Build marker: if THIS line is absent from the launch log, the running app
    // is a STALE build (the core rebuilt it from the old approved baseline, not
    // this edited main.cjs). Bump the suffix whenever you change main.cjs so a
    // launch log instantly shows whether it took effect.
    console.log('[app] main.cjs build marker: window-state-at-quit-v1');
    applyTheme(); // restore the saved theme before the first window paints
    // macOS: the Dock icon is an APP-level image, not a window's `icon:` (that
    // only drives the Windows/Linux taskbar). A dev launch has no .app bundle
    // to read an .icns from, so without this the app's Dock entry shows the
    // generic Electron icon. Point it at the manifest icon so the malleable
    // app's own branding shows in the Dock (distinct from the assistant's
    // entry).
    if (process.platform === 'darwin' && app.dock && APP_ICON && fs.existsSync(APP_ICON)) {
      try {
        app.dock.setIcon(dockIcon(APP_ICON));
      } catch (err) {
        console.warn('[app] could not set the macOS Dock icon (non-fatal):', err);
      }
    }
    Menu.setApplicationMenu(buildAppMenu());
    registerIpc();
    globalShortcuts.registerIpc();
    if (trayIconVisible()) setupTray();
    listenForCoreCommands();
    try {
      await startBackend();
    } catch (err) {
      console.error('[app] fatal:', err && err.message);
      // Still open a window so the failure is visible (and the core can offer
      // recovery).
    }
    createWindow();
    watchDisplays();
    globalShortcuts.start();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    // Close = quit on EVERY platform, macOS included. This is a single-window
    // app the user thinks of AS the app, so closing its window should quit it
    // (and, via the core supervisor's quit wiring, the assistant) - not leave a
    // headless process with a Dock icon that looks like the app merely
    // minimized. (The standard darwin "stay resident on window close"
    // convention is for multi-window document apps, which this is not.)
    app.quit();
  });

  // Quit cleanup. Layered, because a polite Electron exit cannot be trusted
  // here: even app.exit(0) can wedge below Electron (in Chromium's teardown,
  // e.g. on a VirtualBox Windows guest with its GPU quirks). The layers, each
  // covering the previous one failing:
  //   1. announce the quit to the core supervisor ('[app] quitting' -
  //      app-process.ts arms a force-kill-the-tree deadline on it, and treats
  //      any later exit as a clean user close);
  //   2. stop the backend child (with a failsafe so a wedged kill can't block
  //      the quit);
  //   3. '[app] exiting', then app.exit(0) - the polite immediate exit. The
  //      marker makes the core kill the tree if the process is not gone 1.5s
  //      later: app.exit can wedge in Chromium's teardown AFTER Node has
  //      stopped every thread of ours, so only the core can end it (without it
  //      the window closes, the process lingers until the core's 10s deadline,
  //      and a relaunch in that gap finds the copy "already running");
  //   4. a WORKER-THREAD watchdog (armExitWatchdog) for a hang while Node still
  //      runs (the backend stop): a main-thread timer cannot fire while the
  //      main thread is blocked, a worker can.
  let quitting = false;
  app.on('before-quit', (e) => {
    if (quitting) return; // cleanup already running - let the pending exit proceed
    quitting = true;
    appQuitting = true; // silence the Layer 2 watchdog through the teardown reload/kill
    e.preventDefault();
    saveWindowStateForQuit();
    console.log('[app] quitting'); // the core supervisor's quit marker (layer 1)
    globalShortcuts.release();
    // The whole quit's budget, in case the main thread wedges BEFORE app.exit
    // (the backend kill grace + the failsafe below + the exit's own 1.5s).
    armExitWatchdog(STOP_GRACE_MS + 1000 + 1500);
    let exited = false;
    const done = () => {
      if (exited) return;
      exited = true;
      armExitWatchdog(1500);
      console.log('[app] exiting'); // the core's short exit deadline (layer 3)
      app.exit(0);
    };
    // Never let a wedged backend kill block the quit: exit after a grace window
    // regardless.
    const failsafe = setTimeout(done, STOP_GRACE_MS + 1000);
    failsafe.unref?.();
    stopBackend().finally(() => {
      clearTimeout(failsafe);
      done();
    });
  });
}
