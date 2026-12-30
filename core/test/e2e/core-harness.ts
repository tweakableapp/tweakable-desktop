// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Shared helpers for the end-to-end specs that launch the CORE: boot it as its
// own Electron process, offscreen, with an isolated userData, and observe it.
// Two gotchas are handled here: ELECTRON_DISABLE_SANDBOX must reach the app
// child as an env variable (coreLaunchEnv), and the earliest core output is
// already gone when Playwright hands the process over (collectOutput).
//==============================================================================

import {
  _electron as electron,
  chromium,
  expect,
  type ElectronApplication,
  type Browser,
  type Locator,
  type Page,
} from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { execSync, spawnSync } from 'node:child_process';
import { snapshotWorkingTree } from '../../src/agent-git';
import {
  DEV_KIT_SIGNING_KEY,
  DEV_SERIAL_SIGNING_KEY,
  findDevKey,
} from '../../tools/kit-packaging/dev-keys.mjs';
import {
  tweakableDataRoot,
  tweakableKitAppTemplateDir,
  tweakableKitAppsRoot,
  tweakableKitRoot,
  tweakableKitUserAppsRoot,
} from '../../src/app-location';
import { appPayloadExtension } from '../../src/install-app';
import { helperNetnsUsable } from '../../src/sandbox';
import { writeAppMarker } from '../../src/installed-licensing';
import { licenseAcceptedStorePath, writeLicenseAccepted } from '../../src/license-acceptance';
import {
  buildLicensingMarkerManifest,
  canonicalLicensingMarkerString,
} from '../../src/signing-manifest';

/**
 * core/test/e2e -> the core dir (what Electron runs) and the kit root (for the
 * app payload).
 */
export const CORE_DIR = path.resolve(__dirname, '..', '..');
export const KIT_ROOT = path.resolve(CORE_DIR, '..');
/**
 * The Kit's slug (its tweakable.json) and the extension of its App files
 * (`.tweakable-<...>`): an export is saved under it, and "Import an app..."
 * refuses any other name.
 */
export const KIT_SLUG = (
  JSON.parse(fs.readFileSync(path.join(KIT_ROOT, 'tweakable.json'), 'utf8')) as { slug: string }
).slug;
export const APP_PAYLOAD_EXT = appPayloadExtension(KIT_SLUG);
/**
 * The starter the specs stage. TWEAKABLE_E2E_APP=<folder> (absolute, or
 * relative to the Kit root) stages another app instead, e.g. the React starter
 * from its own repo, for the starter-agnostic specs (core-launch,
 * crash-recovery, runtime-mode, apply's electron/ relaunch); the others edit
 * SvelteKit files.
 */
export const APP_DIR = path.resolve(KIT_ROOT, process.env.TWEAKABLE_E2E_APP || 'starter-app');
/**
 * macOS keeps the GPU: without it Chromium there has no WebGL at all (no
 * software fallback), and the terminal panel renders only through WebGL
 * (TerminalPanel.svelte). macOS: the test home has no Library/Keychains, so a
 * real keychain lookup (safeStorage) shows a blocking "Keychain Not Found" box
 * per core - Chromium's mock keychain instead.
 */
export const FLAGS =
  process.platform === 'darwin'
    ? ['--no-sandbox', '--use-mock-keychain']
    : process.platform === 'linux'
      ? // X11 like the installed launcher (src/display-platform.ts): an
        // end-to-end run from a Wayland desktop stays inside xvfb.
        ['--no-sandbox', '--disable-gpu', '--ozone-platform=x11']
      : ['--no-sandbox', '--disable-gpu'];
/**
 * The app's manifest slug (its identity; a legacy `id` is read as a fallback)
 * -> the per-app subdir the core derives under userData (dist / history).
 */
export const APP_ID = (() => {
  const m = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'tweakable.json'), 'utf8')) as {
    slug?: string;
    id?: string;
  };
  return m.slug || m.id || 'app';
})();

/**
 * Stage an ISOLATED copy of the app payload under `home` and return its path.
 * The core uses the app folder (KIT_APP_DIR -> appDir) as the code source the
 * assistant edits (the app's data - window-state.json, app-prefs.json, data.db
 * - lives in the core's userData, dataDirFor).
 * Pointing the core at the real starter-app/ would dirty the source checkout
 * when a spec edits it, so each test runs against a throwaway copy.
 * node_modules / build / .svelte-kit are skipped: they are regenerable and the
 * core rebuilds its own in the dist anyway (the app folder's node_modules is
 * never used at runtime - the app runs from dist).
 */
export function stageAppCopy(
  home: string,
  opts: { debug?: boolean; folder?: string; name?: string } = {},
): string {
  const dest = path.join(home, opts.folder ?? 'app');
  // The data files too: what an older dev launch left in the checkout
  // (gitignored, never shipped) would carry the dev's own notes, one-time
  // settings (welcome seen, ideas used), theme and window size - each run
  // starts like a fresh install. (The core would take them out of the staged
  // copy at every launch - app-data-dir.ts.)
  const skip = new Set([
    'node_modules',
    'build',
    '.svelte-kit',
    '.git',
    'data.db',
    'data.db-wal',
    'data.db-shm',
    'data.db-journal',
    'app-prefs.json',
    'window-state.json',
  ]);
  fs.cpSync(APP_DIR, dest, {
    recursive: true,
    filter: (src) => !skip.has(path.basename(src)),
  });
  if (opts.debug) enableAppDebugEntry(dest);
  // A second app beside the first (launchCore `second`): told apart by name.
  if (opts.name) {
    const manifestPath = path.join(dest, 'tweakable.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { name?: string };
    manifest.name = opts.name;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  }
  return dest;
}

/**
 * TEST-ONLY: make the staged app copy expose a CDP endpoint so a DOM-driven
 * spec can attach Playwright to the app window the CORE spawned (a separate
 * process the core-launch harness's own _electron connection cannot reach).
 * This must NEVER touch the shipped app - adding a remote-debugging backdoor to
 * real product code would undercut the app's confinement. So it is applied only
 * to the throwaway copy, as a wrapper entry that is INERT unless
 * TWEAKABLE_E2E_DEBUG_ PORT is set, then hands off to the real
 * electron/main.cjs unchanged (which keeps its own __dirname, so all its
 * relative paths still resolve). The copy's package.json `main` is pointed at
 * the wrapper.
 */
function enableAppDebugEntry(appCopyDir: string): void {
  const wrapper =
    '// TEST-ONLY entry, added to the throwaway E2E app copy by core-harness.ts - NEVER ships.\n' +
    '// Opens a CDP endpoint on the app window (gated on the harness env var) so Playwright can\n' +
    '// attach to this core-spawned process, then hands off to the real main unchanged.\n' +
    "const { app } = require('electron');\n" +
    'const port = process.env.TWEAKABLE_E2E_DEBUG_PORT;\n' +
    'if (port) {\n' +
    "  app.commandLine.appendSwitch('remote-debugging-port', port);\n" +
    "  app.commandLine.appendSwitch('remote-allow-origins', '*');\n" +
    '}\n' +
    "require('./main.cjs');\n";
  fs.writeFileSync(path.join(appCopyDir, 'electron', 'e2e-entry.cjs'), wrapper);
  const pkgPath = path.join(appCopyDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.main = 'electron/e2e-entry.cjs';
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
}

/**
 * The env the core boots under here. Beyond a plain launch:
 *  - HOME / XDG_* (and USERPROFILE on Windows) are redirected to a throwaway
 *    dir so Electron's userData (where core.db, the dist tree, and the app's
 *    history.git all live) is fresh + isolated per run - the airgap first-run
 *    path (no persisted baseline yet -> adopt the work tree) and a clean
 *    core.db.
 *  - KIT_APP_DIR points the core at the staged app copy (never the real
 *    starter-app/, which the app would dirty by writing its data files - see
 *    stageAppCopy).
 *  - ELECTRON_DISABLE_SANDBOX is an ENV var (not the core's `--no-sandbox` CLI
 *    flag, which does NOT propagate) so it is inherited by the APP process the
 *    core spawns: as root, that child Electron also refuses to run with the
 *    sandbox on. Without this the app dies with "Running as root without
 *    --no-sandbox is not supported" and the core opens recovery.
 */
export function coreLaunchEnv(
  home: string,
  appDir: string,
  opts: { debugPort?: number; env?: Record<string, string> } = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  delete env.ELECTRON_RUN_AS_NODE; // else Electron starts as plain node, not a GUI app
  env.ELECTRON_DISABLE_SANDBOX = '1';
  env.HOME = home;
  // Windows' home is USERPROFILE (Node's os.homedir()), redirected too so
  // nothing of the machine's real profile leaks in. Windows resolves Electron's
  // appData (the known folder) under USERPROFILE and fails when that profile
  // has no AppData\Roaming - the spawned app (no --user-data-dir) then dies on
  // getPath('userData'). A real profile has both.
  // The data root (app-location.ts tweakableDataRoot: installed Claude Code /
  // Codex, their config, the Kit's apps) follows LOCALAPPDATA there, as XDG
  // under HOME on Linux - else a run uses the machine's real one.
  if (process.platform === 'win32') {
    env.USERPROFILE = home;
    for (const sub of ['Roaming', 'Local']) {
      fs.mkdirSync(path.join(home, 'AppData', sub), { recursive: true });
    }
    env.APPDATA = path.join(home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  }
  // A new core.db starts in the system's language (src/first-config.ts): the
  // specs look up English labels, whatever this machine's language.
  env.TWEAKABLE_FIRST_LANG = 'en';
  env.XDG_CONFIG_HOME = path.join(home, '.config');
  env.XDG_CACHE_HOME = path.join(home, '.cache');
  env.KIT_APP_DIR = appDir;
  // The dev crash reporter's minidumps go to the test's own home, never the
  // developer's <core>/.crash-dumps (a test must not write to, or clean, the
  // folder a running dev core uses).
  env.TWEAKABLE_CRASH_DUMPS_DIR = path.join(home, 'crash-dumps');
  // No automatic Claude Code / Codex / Grok Build / Antigravity update
  // (terminal-agents.ts): it would download the real agent into the test's
  // data root whenever its channel moves past the pinned version.
  env.TWEAKABLE_CLAUDE_CODE_UPDATES = 'off';
  env.TWEAKABLE_CODEX_UPDATES = 'off';
  env.TWEAKABLE_GROK_UPDATES = 'off';
  env.TWEAKABLE_ANTIGRAVITY_UPDATES = 'off';
  env.TWEAKABLE_VIBE_UPDATES = 'off';
  // The core forwards its own process.env to the app it spawns, so this
  // test-only var reaches the app's debug wrapper (enableAppDebugEntry). The
  // core itself never reads it - only the app opens a CDP port, so there is no
  // port clash with the core's own (pipe-based) Playwright connection.
  if (opts.debugPort) env.TWEAKABLE_E2E_DEBUG_PORT = String(opts.debugPort);
  // Per-spec overrides; an empty value removes the variable.
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v === '') delete env[k];
    else env[k] = v;
  }
  return env;
}

/**
 * Launch the core Electron process with an isolated userData rooted at `home`,
 * pointed at a throwaway copy of the app payload (so the real app/ source tree
 * is never written to). Pass `debugPort` to have the spawned app expose a CDP
 * endpoint on that port (DOM-driven specs) - see enableAppDebugEntry; omit it
 * for the pure boot/observe specs. `second` = another app of the same machine,
 * under that name: its own core, app copy and userData in the same `home`, so
 * the two cores share what a machine's cores share (the agents' data root).
 */
export async function launchCore(
  home: string,
  opts: { debugPort?: number; env?: Record<string, string>; second?: string } = {},
): Promise<ElectronApplication> {
  const appDir = stageAppCopy(home, {
    debug: !!opts.debugPort,
    ...(opts.second ? { folder: 'app2', name: opts.second } : {}),
  });
  const app = await electron.launch({
    args: [CORE_DIR, ...FLAGS, `--user-data-dir=${path.join(home, opts.second ? 'ud2' : 'ud')}`],
    env: coreLaunchEnv(home, appDir, opts),
    timeout: 60_000,
  });
  await keepDownloadsInHome(app, home);
  return app;
}

/**
 * macOS takes Downloads from the user account, not HOME: without this, a
 * safety export (or any other file defaulting to Downloads) of a launched core
 * lands in the developer's real ~/Downloads and the spec can't find it. For
 * every spec that launches a core itself; nothing to do on the other systems.
 */
export async function keepDownloadsInHome(app: ElectronApplication, home: string): Promise<void> {
  if (process.platform !== 'darwin') return;
  const downloads = path.join(home, 'Downloads');
  fs.mkdirSync(downloads, { recursive: true });
  await app.evaluate(({ app: a }, d) => a.setPath('downloads', d), downloads);
}

/**
 * The dev kit signing key (`.dev-keys/kit-signing.json`), for a spec that
 * installs a PAID app: a dev core trusts it, so a licensing marker it signs
 * reads as valid. Found like the packaging tools find it
 * (tools/kit-packaging/dev-keys.mjs: $TWEAKABLE_DEV_KIT_SIGNING_KEY, else the
 * core's `.dev-keys/`). null when absent: the spec then skips with that reason.
 */
export function devKitSigningKey(): { keyid: string; privateKey: crypto.KeyObject } | null {
  return readDevKey(DEV_KIT_SIGNING_KEY);
}

/**
 * The dev SERIAL signing key (`.dev-keys/serial-signing.json`), for a spec that
 * answers the serial check itself (a stub website): a dev core trusts it in its
 * serial ring. Found like devKitSigningKey ($TWEAKABLE_SERIAL_SIGNING_KEY, else
 * the core's `.dev-keys/`); null when absent.
 */
export function devSerialSigningKey(): { keyid: string; privateKey: crypto.KeyObject } | null {
  return readDevKey(DEV_SERIAL_SIGNING_KEY);
}

function readDevKey(key: {
  file: string;
  env: string;
}): { keyid: string; privateKey: crypto.KeyObject } | null {
  const { file } = findDevKey(CORE_DIR, key);
  if (!file) return null;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    keyid: string;
    privateKeyDerB64: string;
  };
  return {
    keyid: raw.keyid,
    privateKey: crypto.createPrivateKey({
      key: Buffer.from(raw.privateKeyDerB64, 'base64'),
      format: 'der',
      type: 'pkcs8',
    }),
  };
}

/**
 * libfaketime, for the specs that move the CORE's clock (fakeTimeEnv), or
 * undefined when it is not installed (the spec then skips): Debian / Ubuntu
 * (apt: faketime), Arch-based (pacman: libfaketime) or macOS (Homebrew:
 * libfaketime, Apple silicon or Intel prefix). None exists for Windows.
 */
export const LIBFAKETIME = [
  ...['x86_64-linux-gnu', 'aarch64-linux-gnu'].map(
    (triplet) => `/usr/lib/${triplet}/faketime/libfaketime.so.1`,
  ),
  '/usr/lib/faketime/libfaketime.so.1',
  ...['/opt/homebrew', '/usr/local'].map(
    (prefix) => `${prefix}/opt/libfaketime/lib/faketime/libfaketime.1.dylib`,
  ),
].find((p) => fs.existsSync(p));

/**
 * The env that moves a launched core's clock by `offset` (FAKETIME's form:
 * "+15d", "-5d"), never the machine's: libfaketime preloaded the way this OS's
 * loader reads it - LD_PRELOAD on Linux; DYLD_INSERT_LIBRARIES on macOS, with
 * a flat namespace so its clock functions replace the system's.
 */
export function fakeTimeEnv(offset: string): Record<string, string> {
  if (!LIBFAKETIME) throw new Error('libfaketime is not installed');
  return process.platform === 'darwin'
    ? { DYLD_INSERT_LIBRARIES: LIBFAKETIME, DYLD_FORCE_FLAT_NAMESPACE: '1', FAKETIME: offset }
    : { LD_PRELOAD: LIBFAKETIME, FAKETIME: offset };
}

/**
 * A throwaway INSTALL of a stand-in PAID app, for the licensing specs: its
 * template + copy (`<appsRoot>/<slug>/<major>/...`, under `env`'s data root -
 * pass the env with KIT_APP_DIR removed and XDG_DATA_HOME / LOCALAPPDATA in the
 * throwaway home), its licensing marker signed with `signer` (the dev kit
 * signing key, devKitSigningKey) beside the Kit LICENSE, and the Kit license
 * already accepted. Launch it with `--app-dir=<mainOf(slug)>` (like its
 * launcher); `accept` accepts the Kit license for another app (an import).
 * `proSince` = the day its major first shipped (the signed marker's), which a
 * Pro serial must include (its `updatesUntil`) to unlock it.
 */
export function installPaidApp(
  home: string,
  staged: string,
  env: Record<string, string>,
  slug: string,
  signer: { keyid: string; privateKey: crypto.KeyObject },
  proSince = '2026-10-01',
): {
  major: number;
  kitTweak: string;
  appsRoot: string;
  mainOf: (s: string) => string;
  accept: (s: string) => void;
} {
  const coreMajor = Number(
    (
      JSON.parse(fs.readFileSync(path.join(CORE_DIR, 'package.json'), 'utf8')) as {
        version: string;
      }
    ).version.split('.')[0],
  );
  const at = (fn: typeof tweakableKitAppTemplateDir, s: string) =>
    fn(KIT_SLUG, s, coreMajor, process.platform, env, home);
  const mainOf = (s: string) => path.join(at(tweakableKitUserAppsRoot, s), 'main');

  const template = at(tweakableKitAppTemplateDir, slug);
  for (const dir of [template, mainOf(slug)]) fs.cpSync(staged, dir, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(template, 'tweakable.json'), 'utf8')) as {
    version: string;
  };
  fs.writeFileSync(
    path.join(template, 'tweakable.json'),
    JSON.stringify({ ...manifest, slug, name: 'Paid test app' }, null, 2) + '\n',
  );
  const major = Number(manifest.version.split('.')[0]);
  const kitTweak = path.join(tweakableKitRoot(KIT_SLUG, process.platform, env, home), '.tweakable');
  const canonical = canonicalLicensingMarkerString(
    buildLicensingMarkerManifest({
      itemType: 'app',
      slug,
      kitSlug: KIT_SLUG,
      version: manifest.version,
      paid: true,
      proSince,
    }),
  );
  writeAppMarker(kitTweak, slug, major, {
    slug,
    kitSlug: KIT_SLUG,
    version: manifest.version,
    licensing: {
      paid: true,
      proSince,
      signature: {
        keyid: signer.keyid,
        algorithm: 'ed25519',
        signature: crypto
          .sign(null, Buffer.from(canonical, 'utf8'), signer.privateKey)
          .toString('base64'),
      },
    },
  });
  // The Kit license, already accepted (else a first launch asks for it).
  fs.mkdirSync(kitTweak, { recursive: true });
  fs.writeFileSync(path.join(kitTweak, 'LICENSE'), 'Test Kit license\n');
  const accept = (s: string) =>
    writeLicenseAccepted(licenseAcceptedStorePath(kitTweak), s, 'Test Kit license\n');
  accept(slug);
  return {
    major,
    kitTweak,
    appsRoot: tweakableKitAppsRoot(KIT_SLUG, process.platform, env, home),
    mainOf,
    accept,
  };
}

/**
 * A DEV Tweakable Pro serial, for the specs that drive a Pro feature
 * (pro-features.ts: `git` = the linked folder + "Commit and push", `ai` = the
 * Pro-only AI choices, `claudeCode` = the Claude Code terminal past its
 * trial): minted by
 * tools/mint-dev-serial.mjs with the dev serial signing key, passed to
 * launchCore as TWEAKABLE_SERIAL (honored by dev cores only,
 * license-actions.ts). null when the dev key is not on this machine
 * (devSerialSigningKey's lookup): the spec then skips with that reason.
 * `updatesUntil` = the last day of new things it includes (default: a year
 * from today); a past day makes a LAPSED Pro.
 */
export function devProSerial(opts: { updatesUntil?: string } = {}): string | null {
  const r = spawnSync(
    process.execPath,
    [
      '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
      '--disable-warning=ExperimentalWarning',
      path.join('tools', 'mint-dev-serial.mjs'),
      '--name',
      'E2E Pro',
      ...(opts.updatesUntil ? ['--updates-until', opts.updatesUntil] : []),
    ],
    { cwd: CORE_DIR, encoding: 'utf8', env: { ...process.env, TWKB_PROD_SERIAL_KEY: '' } },
  );
  if (r.status !== 0) return null;
  return r.stdout.split('\n').find((line) => line.startsWith('twkb6')) ?? null;
}

/**
 * Settings > AI > Provider is a rich dropdown (a button + a listbox, so options
 * can carry the "Pro" pill): open it and pick the option labelled exactly
 * `label` (e.g. 'Claude (Anthropic)', 'Ollama (local)').
 */
export async function chooseAiProvider(settings: Locator, label: string): Promise<void> {
  await settings.locator('.a-rsel-btn').click();
  await aiProviderOption(settings, label).click();
}

/**
 * One option of that open list, by its exact label ('OpenAI' is not 'Custom
 * endpoint (OpenAI-compatible)').
 */
export function aiProviderOption(settings: Locator, label: string): Locator {
  return settings
    .getByRole('option')
    .filter({ has: settings.page().getByText(label, { exact: true }) });
}

/**
 * Allocate a currently-free loopback TCP port (bind to 0, read the assigned
 * port, release). Used to pick the app's CDP debug port up front so the test
 * knows where to connect.
 */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('no port'))));
    });
  });
}

/**
 * Attach Playwright to the app window the core spawned, over the CDP endpoint
 * the debug wrapper opened on `debugPort`. Retries until the endpoint is up
 * (the app takes a few seconds to boot), then returns the app's page (its
 * window, loaded from the loopback backend) plus the Browser so the caller can
 * close it. Throws if it never comes up within `timeoutMs`.
 */
export async function connectAppPage(
  debugPort: number,
  timeoutMs = 45_000,
): Promise<{ browser: Browser; page: Page }> {
  const deadline = Date.now() + timeoutMs;
  let browser: Browser | null = null;
  while (Date.now() < deadline) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 300)); // endpoint not up yet
    }
  }
  if (!browser) throw new Error(`app CDP endpoint never came up on ${debugPort}`);
  // Find the app window's page (loaded from the loopback backend), waiting for
  // it to appear + navigate. A fresh Electron may briefly have an about:blank
  // or no page.
  while (Date.now() < deadline) {
    for (const ctx of browser.contexts()) {
      for (const page of ctx.pages()) {
        if (/^http:\/\/127\.0\.0\.1:\d+\//.test(page.url())) return { browser, page };
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  await browser.close();
  throw new Error('app window page (loopback URL) never appeared over CDP');
}

/**
 * Collect the core's stdout+stderr (its own `[core] launch:` / `[apply]` lines
 * AND the app child's markers, relayed by the app-process supervisor). Returns
 * a live buffer + a marker waiter. NOTE: `electron.launch` resolves only once
 * the core is well into boot, so the earliest `[core] launch:` lines (core.db
 * at ~0.3s) are already gone - use this for the reliably-late app markers;
 * assert early facts from filesystem / main-process state instead.
 */
export function collectOutput(app: ElectronApplication): {
  out: string[];
  sawMarker: (needle: string, ms: number) => Promise<boolean>;
  dump: () => string;
  clear: () => void;
} {
  const out: string[] = [];
  const proc = app.process();
  // TW_E2E_ECHO=1 also streams the core's output live - the dump() below is
  // only printed by a failed assertion, so a spec that times out or throws
  // elsewhere otherwise shows nothing of the core.
  const echo = !!process.env.TW_E2E_ECHO;
  const take = (b: Buffer): void => {
    const s = b.toString('utf8');
    out.push(s);
    if (echo) process.stdout.write(s);
  };
  proc.stdout?.on('data', take);
  proc.stderr?.on('data', take);
  const sawMarker = async (needle: string, ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (out.join('').includes(needle)) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };
  return {
    out,
    sawMarker,
    dump: () => '\n--- core output ---\n' + out.join(''),
    clear: () => out.splice(0, out.length),
  };
}

/**
 * The dist tree the core builds + spawns the app from, under an isolated
 * userData.
 */
export function distDirFor(userData: string): string {
  return path.join(userData, 'apps', APP_ID, 'dist');
}

/**
 * Where the launched app's DATA lives (data.db, app-prefs.json,
 * window-state.json): its store's `data/` folder under the core's userData,
 * never the app folder the caged agent reads and writes (app-data-dir.ts).
 */
export function dataDirFor(userData: string): string {
  return path.join(userData, 'apps', APP_ID, 'data');
}

/**
 * The same for an INSTALLED app's copy (`apps/<appSlug>/user-apps/<copy>`).
 */
export function installedDataDir(userData: string, appSlug: string, copy = 'main'): string {
  return path.join(userData, 'apps', appSlug, 'user-apps', copy, 'data');
}

/**
 * Where launchCore staged the throwaway app copy (stageAppCopy). A spec can
 * edit files under its src/ to simulate an agent edit - the core's watcher
 * picks it up as a pending change.
 */
export function stagedAppDir(home: string): string {
  return path.join(home, 'app');
}

/**
 * Remove a spec's home folder, retried: on Windows a caged process its job is
 * still ending keeps a folder there undeletable (EPERM) for a moment - longer
 * on Windows on ARM, where an x64 program runs emulated.
 */
export async function removeHome(home: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      fs.rmSync(home, { recursive: true, force: true });
      return;
    } catch (err) {
      if (i >= 50) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/**
 * Commit the staged app work tree into the app repo's HEAD, exactly as the
 * product's turn-end flush does (main.ts flushEdits -> snapshotWorkingTree).
 * The Apply path promotes HEAD's tree VERBATIM and NEVER re-snapshots the work
 * tree at Apply time (a re-snapshot there would let a write made after the
 * review get promoted unreviewed - see agent-git.ts commitMilestoneAt). So a
 * spec that edits app files on disk and then triggers Apply must first land
 * them in HEAD here, the same guarantee a real agent turn provides before the
 * user can click Apply. Uses the product's own snapshotWorkingTree against the
 * core-owned external gitdir (<userData>/apps/<appId>/history.git) - no second
 * git writer races it (the core only auto-snapshots on its src/
 * watcher/turn-end, and that becomes a read-only no-op once HEAD already
 * carries the edit). Returns the new HEAD oid.
 */
export function appHistoryGitdir(userData: string): string {
  return path.join(userData, 'apps', APP_ID, 'history.git');
}

export async function snapshotAppEdits(home: string, userData: string): Promise<string> {
  return snapshotWorkingTree(
    { dir: stagedAppDir(home), gitdir: appHistoryGitdir(userData) },
    'Edit',
  );
}

/**
 * The core's ASSISTANT page. The assistant runs in the CORE process as a
 * WebContentsView (loaded from shell://assistant/assistant.html) which the
 * core's own _electron connection DOES surface as a window/page - so unlike the
 * app window it needs no CDP second connection. Its shell-preload exposes
 * window.shell (e.g. restartApp / setApplyMode), the affordances the
 * review/apply UI uses.
 * Warmed at boot, so it is present even before the assistant is shown.
 */
export async function assistantPage(app: ElectronApplication, timeoutMs = 30_000): Promise<Page> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const p = app.windows().find((w) => w.url().startsWith('shell://assistant'));
    if (p) return p;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('assistant page (shell://assistant) never appeared');
}

/**
 * How many top-level windows the core is currently SHOWING (the assistant, once
 * raised). At boot the core shows none - it only warms an off-window
 * WebContentsView - so this is 0 until summon / recovery raises the assistant
 * window.
 */
export function visibleWindowCount(app: ElectronApplication): Promise<number> {
  return app.evaluate(
    ({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).length,
  );
}

/**
 * Poll an async predicate until it is true or the budget elapses. Returns
 * whether it became true.
 * A Playwright evaluate can rarely fail with "Resulting promise was garbage
 * collected" (a harness-side race, a few runs in a hundred, unrelated to the
 * code under test): that sample is just retried, any other error still fails
 * the test.
 */
export async function poll(fn: () => Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch (err) {
      if (!/garbage collected/i.test(String((err as Error)?.message ?? err))) throw err;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/**
 * Every live process as (pid, command line), per platform: /proc on Linux (Xvfb
 * runs), a PowerShell CIM query on Windows (wmic is deprecated/absent on Win11;
 * tasklist has no command lines). Windows command lines quote their paths, so
 * quotes are stripped to keep the callers' path matching (endsWith / includes
 * on a plain path string) working unchanged.
 */
export function listProcesses(): Array<{ pid: number; cmd: string }> {
  if (process.platform === 'win32') {
    let out: string;
    try {
      out = execSync(
        'powershell -NoProfile -Command ' +
          '"Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"',
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
    } catch {
      return [];
    }
    try {
      const rows = JSON.parse(out) as Array<{ ProcessId?: number; CommandLine?: string | null }>;
      return rows
        .filter((r) => typeof r.ProcessId === 'number' && typeof r.CommandLine === 'string')
        .map((r) => ({
          pid: r.ProcessId as number,
          cmd: (r.CommandLine as string).replace(/"/g, '').trim(),
        }));
    } catch {
      return []; // unexpected shell/JSON shape - treat as "no processes found"
    }
  }
  const procs: Array<{ pid: number; cmd: string }> = [];
  if (process.platform === 'darwin') {
    // No /proc on macOS: `ps` with unlimited width (-ww) gives the full
    // space-joined command line, the same shape as the /proc cmdline below.
    let out: string;
    try {
      out = execSync('ps -axww -o pid=,command=', {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch {
      return procs;
    }
    for (const line of out.split('\n')) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (m) procs.push({ pid: Number(m[1]), cmd: m[2].trim() });
    }
    return procs;
  }
  let pids: string[];
  try {
    pids = fs.readdirSync('/proc');
  } catch {
    return procs;
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`);
      procs.push({ pid: Number(pid), cmd: raw.toString('utf8').replace(/\0/g, ' ').trim() });
    } catch {
      // process gone or not ours
    }
  }
  return procs;
}

/**
 * The app child's cmdline can carry trailing Chromium switches AFTER the
 * positional distDir (the core forwards --no-sandbox to it on sandboxless
 * hosts, which the e2e runs are). On Linux they never show (the Electron main
 * rewrites its /proc cmdline to `<electron> <distDir>`), but the Windows
 * CommandLine is the immutable creation string - so drop trailing `--switch`
 * tokens before the endsWith(distDir) match. A path argument never starts with
 * "--".
 */
function stripTrailingSwitches(cmd: string): string {
  let s = cmd;
  for (;;) {
    const i = s.lastIndexOf(' ');
    if (i < 0 || !s.slice(i + 1).startsWith('--')) return s;
    s = s.slice(0, i).trimEnd();
  }
}

/**
 * Find the app's MAIN Electron process. The core spawns it as `electron <core>
 * --run-app-dist=<distDir>` (a packaged Kit: `<kit exe>
 * --run-app-dist=<distDir>`), or - a caller with no core path - as `electron
 * <distDir>`.
 *
 * Matching is on that exact `--run-app-dist=<distDir>` switch, or on the
 * cmdline ENDING with distDir (after stripping any trailing switches - see
 * above). That distinguishes the dist-referencing processes: the app main
 * matches; the backend node process ends deeper (`<distDir>/build/index.js`);
 * an Electron helper carries a `--type=` flag - excluded.
 */
export function findAppMainPid(distDir: string): number | null {
  const runApp = `--run-app-dist=${distDir}`;
  for (const p of listProcesses()) {
    if (p.cmd.includes('--type=')) continue;
    const viaCore = p.cmd.split(' ').includes(runApp);
    if (viaCore || stripTrailingSwitches(p.cmd).endsWith(distDir)) return p.pid;
  }
  return null;
}

/**
 * Best-effort: SIGKILL any lingering process whose cmdline references this
 * run's isolated userData. When a crash test SIGKILLs the app MAIN, its
 * Electron helper children (GPU/renderer) can orphan and linger; the backend
 * self-exits via its watchdog, but the helpers do not. Scoped to the throwaway
 * userData path so it only ever touches THIS test's processes. (On Windows,
 * process.kill maps to TerminateProcess - same effect per process.)
 */
export function killStrays(userData: string): void {
  for (const p of listProcesses()) {
    if (!p.cmd.includes(userData)) continue;
    try {
      process.kill(p.pid, 'SIGKILL');
    } catch {
      // already gone / not ours
    }
  }
}

/**
 * Close the core at the end of a spec. Use this, never a bare `app.close()`:
 * Playwright's close is an app.quit() sent to the CORE, and on macOS the core
 * deliberately SWALLOWS a quit while its app is running (main.ts 'before-quit':
 * Cmd+Q / Dock "Quit" on the assistant only hides it) - so the close would wait
 * forever. There, quit the way a user does: end the APP (SIGTERM = Electron's
 * graceful quit), and the core follows on its own (handleAppExit -> "app window
 * closed by the user - quitting"). The core legitimately STAYS up when its app
 * ended before showing a window (read as a failed start) or was killed by the
 * spec - it opens recovery - so then send the plain quit (no app running = not
 * swallowed). Every step is time-bounded; SIGKILL is the last resort. Other
 * OSes: the plain close.
 */
export async function closeCore(app: ElectronApplication, timeoutMs = 20_000): Promise<void> {
  if (process.platform !== 'darwin') {
    await app.close();
    return;
  }
  const proc = app.process();
  const exited = () => proc.exitCode !== null || proc.signalCode !== null;
  const closeWithin = (ms: number) =>
    Promise.race([app.close().catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
  const userData = await app.evaluate(({ app: a }) => a.getPath('userData')).catch(() => '');
  const pid = userData ? findAppMainPid(distDirFor(userData)) : null;
  if (pid) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // already gone
    }
    await poll(async () => exited(), timeoutMs);
  }
  if (!exited()) await closeWithin(timeoutMs);
  if (!exited()) {
    // Never wedge the run (killStrays sweeps the rest), but say so.
    console.error(`[e2e] the core did not quit (app ended, then app.quit()) - SIGKILL.`);
    proc.kill('SIGKILL');
    await closeWithin(5_000);
  }
}

/**
 * Is something accepting TCP connections on 127.0.0.1:port? (Backend up <=> its
 * loopback socket is open; when the backend process exits, the socket closes
 * and connects are refused.)
 */
export function portAlive(port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => resolve(false));
    sock.setTimeout(timeoutMs, () => {
      sock.destroy();
      resolve(false);
    });
  });
}

// ---- The terminal panel (the terminal agents' specs) ------------------------
/**
 * The core's review state, as the Assistant reads it (shell getApplyState).
 */
export interface ApplyState {
  /**
   * The mode in force: "manual" too while the outside-text guard holds "hot".
   */
  mode: 'hot' | 'manual';
  /**
   * The mode the user chose in Settings.
   */
  chosen: 'hot' | 'manual';
  /**
   * The outside-text guard holds the chosen "hot" back.
   */
  held: boolean;
  pending: boolean;
  count: number;
  applying: boolean;
  /**
   * A terminal agent is mid-turn.
   */
  terminalBusy: boolean;
}

/**
 * The core's review state now, read through the Assistant's page.
 */
export function applyState(assistant: Page): Promise<ApplyState> {
  return assistant.evaluate(
    () =>
      (
        window as unknown as { shell: { getApplyState: () => Promise<ApplyState> } }
      ).shell.getApplyState() as Promise<ApplyState>,
  );
}

/**
 * Type a line into the terminal panel, as the user does (a click into it,
 * the keys, Enter).
 */
export async function typeInTerminal(assistant: Page, line: string): Promise<void> {
  await assistant.locator('.a-term .xterm').click();
  await assistant.keyboard.type(line);
  await assistant.keyboard.press('Enter');
}

/**
 * The terminal panel while it does - or does not - take a pasted request
 * (TerminalPanel `ready`).
 */
export function terminalReady(assistant: Page, ready: boolean): Locator {
  return assistant.locator(`.a-term[data-ready="${ready}"]`);
}

/**
 * The values of a <select>'s options, in their order.
 */
export function optionValues(select: Locator): Promise<string[]> {
  return select
    .locator('option')
    .evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
}

/**
 * Stub the core's shell.openExternal so a test opens no browser; returns what
 * the core asked to open since.
 */
export async function stubOpenExternal(app: ElectronApplication): Promise<() => Promise<string[]>> {
  await app.evaluate(({ shell }) => {
    const g = globalThis as unknown as { fakeOpened: string[] };
    g.fakeOpened = [];
    shell.openExternal = async (url: string) => {
      g.fakeOpened.push(url);
    };
  });
  return () => app.evaluate(() => (globalThis as unknown as { fakeOpened: string[] }).fakeOpened);
}

// ---- The assistant, from a fresh install ----------------------------------
/**
 * The data root of a core launched with HOME = `home` (app-location.ts
 * tweakableDataRoot): Windows' follows LOCALAPPDATA, which the harness points
 * into the test's home too (coreLaunchEnv) - never the
 * machine's real one.
 */
export function coreDataRoot(home: string): string {
  const env =
    process.platform === 'win32'
      ? { ...process.env, LOCALAPPDATA: path.join(home, 'AppData', 'Local') }
      : process.env;
  return tweakableDataRoot(process.platform, env, home);
}

/**
 * Past the app's welcome dialog into the assistant, which a fresh install
 * opens on the "Connect an AI" screen.
 */
export async function openAssistant(app: ElectronApplication, debugPort: number) {
  const conn = await connectAppPage(debugPort);
  const welcome = conn.page.getByRole('dialog');
  await expect(welcome).toBeVisible({ timeout: 15_000 });
  await welcome.locator('.ui-btn:not(.assistant)').click(); // "Explore first"
  await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
  expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000)).toBe(true);
  const assistant: Page = await assistantPage(app);
  return { browser: conn.browser, assistant, appPage: conn.page };
}

/**
 * The assistant's Settings > AI.
 */
export async function showAiSettings(assistant: Page) {
  await assistant.locator('button.a-icon[aria-label="Settings"]').click();
  await assistant.locator('.a-set-nav-item').filter({ hasText: /^AI$/ }).click();
  const settings = assistant.locator('.a-settings').first();
  await expect(settings).toBeVisible();
  return settings;
}

/**
 * Linux: true on Ubuntu 23.10+ (user namespaces gated by AppArmor) when this
 * dev launch's sandbox helper has no AppArmor profile (the installed Kit's
 * has one): the core then has no empty network namespace for a caged agent
 * (the TCP-only cage, terminal-agents.ts) and offers no app copy (app-repro.ts
 * cageUsable). False on any other machine, where a missing one still fails.
 */
export function devNetnsGatedByAppArmor(): boolean {
  let gated: boolean;
  try {
    gated =
      fs.readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() ===
      '1';
  } catch {
    gated = false;
  }
  return gated && !helperNetnsUsable(CORE_DIR);
}

/**
 * Linux: checks the network namespace a caged agent ran in (`netns` = what the
 * agent read from its own /proc/self/ns/net): its own empty one, or this
 * machine's where devNetnsGatedByAppArmor.
 */
export function expectAgentNetns(netns: string): void {
  expect(netns).toMatch(/^net:\[\d+\]$/);
  const host = fs.readlinkSync('/proc/self/ns/net');
  if (devNetnsGatedByAppArmor()) expect(netns).toBe(host);
  else expect(netns).not.toBe(host);
}
