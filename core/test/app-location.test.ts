// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The app-source resolver (app-location.ts) - dev vs installed (packaged) mode.
//
// resolveAppLocation decides WHICH app the core builds + spawns
// (install-flow.ts resolveAppDir runs it). In dev, KIT_APP_DIR names the app
// folder; a packaged core has no KIT_APP_DIR and must DISCOVER its installed
// app under the shared apps folder (or take an explicit --app-dir), and must
// NEVER fall back to the repo-sibling path (which is inside the asar when
// packaged). These pin the precedence, the per-OS data root, the arg parser,
// and the fail-closed cases.
//==============================================================================

import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import {
  ambiguousLaunchMessage,
  checkInstalledCoreLocation,
  classifyAppLaunch,
  deriveAppSlug,
  deriveCloneSlug,
  desktopEntryTargetsAppSlug,
  isValidCloneSlug,
  packagedUserDataDirName,
  parseAppArg,
  parseAppDirArg,
  relaunchArgsForCopy,
  resolveAppLocation,
  tweakableDataRoot,
  tweakableKitAppDir,
  tweakableKitAppTemplateDir,
  tweakableKitAppsRoot,
  tweakableKitCloneDir,
  tweakableKitCoreDir,
  tweakableKitUserAppsRoot,
  type AppLocationInputs,
} from '../src/app-location.ts';
import { translator } from '../src/i18n.ts';

/**
 * A base input set: dev fallback obvious, no installed apps, nothing selected.
 */
function inputs(over: Partial<AppLocationInputs> = {}): AppLocationInputs {
  return {
    env: {},
    argv: [],
    isPackaged: false,
    platform: 'linux',
    homedir: '/home/u',
    kitSlug: 'desktop-electron',
    major: 1,
    listInstalledApps: () => [],
    devFallback: () => '/repo/starter-app',
    ...over,
  };
}

// The layout helpers join with the TARGET platform's path flavor (path.posix
// for linux/darwin, path.win32 for win32), whatever the host, so expected
// values are built with that same flavor: the assertions check the SEGMENTS
// (which folders, in which order, with the major) and pass identically on every
// host.
test('tweakableDataRoot: per-OS layout', () => {
  // XDG base when XDG_DATA_HOME is unset
  const xdgDefault = path.posix.join('/home/u', '.local', 'share');
  assert.equal(tweakableDataRoot('linux', {}, '/home/u'), path.posix.join(xdgDefault, 'tweakable'));
  assert.equal(
    tweakableDataRoot('linux', { XDG_DATA_HOME: '/xdg' }, '/home/u'),
    path.posix.join('/xdg', 'tweakable'),
  );
  assert.equal(
    tweakableDataRoot('darwin', {}, '/Users/u'),
    path.posix.join('/Users/u', 'Library', 'Application Support', 'Tweakable'),
  );
  assert.equal(
    tweakableDataRoot('win32', { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'C:\\Users\\u'),
    path.win32.join('C:\\Users\\u\\AppData\\Local', 'Tweakable'),
  );
  // Slug-first: core + apps trees are SIBLINGS under one <kitSlug>/ folder.
  // Core = cores/<major>; apps = app-identity-first then major
  // (apps/<appSlug>/<major>).
  assert.equal(
    tweakableKitCoreDir('desktop-electron', 1, 'linux', {}, '/home/u'),
    path.posix.join(xdgDefault, 'tweakable', 'desktop-electron', 'cores', '1'),
  );
  assert.equal(
    tweakableKitAppsRoot('desktop-electron', 'linux', {}, '/home/u'),
    path.posix.join(xdgDefault, 'tweakable', 'desktop-electron', 'apps'),
  );
  assert.equal(
    // The bundled starter app installs under the reserved appSlug `starter-app`
    // (= its slug / identity).
    tweakableKitAppDir('desktop-electron', 'starter-app', 1, 'linux', {}, '/home/u'),
    path.posix.join(xdgDefault, 'tweakable', 'desktop-electron', 'apps', 'starter-app', '1'),
  );
  // A different Kit slug and/or major isolates into its own tree.
  assert.equal(
    tweakableKitAppDir('desktop-creatora', 'myapp', 2, 'linux', {}, '/home/u'),
    path.posix.join(xdgDefault, 'tweakable', 'desktop-creatora', 'apps', 'myapp', '2'),
  );
});

test('template + clone layout: template/, user-apps/ and a clone hang off the app-major root', () => {
  const xdgDefault = path.posix.join('/home/u', '.local', 'share');
  const appMajor = path.posix.join(
    xdgDefault,
    'tweakable',
    'desktop-electron',
    'apps',
    'myapp',
    '1',
  );
  // The immutable seed - a `template/` under the app-major root (never
  // launched, no private store).
  assert.equal(
    tweakableKitAppTemplateDir('desktop-electron', 'myapp', 1, 'linux', {}, '/home/u'),
    path.posix.join(appMajor, 'template'),
  );
  // The clones parent + a single clone work tree keyed by its user-facing slug.
  assert.equal(
    tweakableKitUserAppsRoot('desktop-electron', 'myapp', 1, 'linux', {}, '/home/u'),
    path.posix.join(appMajor, 'user-apps'),
  );
  assert.equal(
    tweakableKitCloneDir('desktop-electron', 'myapp', 1, 'my-copy', 'linux', {}, '/home/u'),
    path.posix.join(appMajor, 'user-apps', 'my-copy'),
  );
});

test('isValidCloneSlug: [a-z0-9-], 1-64 chars, not . / ..', () => {
  assert.equal(isValidCloneSlug('my-copy'), true);
  assert.equal(isValidCloneSlug('app'), true);
  assert.equal(isValidCloneSlug('a2'), true);
  assert.equal(isValidCloneSlug('My-Copy'), false); // uppercase rejected (slugs are lowercased)
  assert.equal(isValidCloneSlug('a b'), false); // space
  assert.equal(isValidCloneSlug('a/b'), false); // path separator
  assert.equal(isValidCloneSlug('..'), false);
  assert.equal(isValidCloneSlug('.'), false);
  assert.equal(isValidCloneSlug(''), false);
  assert.equal(isValidCloneSlug('a'.repeat(65)), false);
  assert.equal(isValidCloneSlug(undefined), false);
});

test('deriveCloneSlug: the basename WHEN the parent is user-apps, else null (dev keeps app-only keying)', () => {
  // An installed clone: `…/apps/<appSlug>/<major>/user-apps/<slug>` -> the
  // slug.
  const clone = tweakableKitCloneDir(
    'desktop-electron',
    'myapp',
    1,
    'my-copy',
    'linux',
    {},
    '/home/u',
  );
  assert.equal(deriveCloneSlug(clone), 'my-copy');
  // Dev launches point straight at a work tree with no `user-apps/` parent ->
  // null (keying stays by app).
  assert.equal(deriveCloneSlug('/repo/starter-app'), null);
  assert.equal(
    deriveCloneSlug('/home/u/.local/share/tweakable/desktop-electron/apps/myapp/1'),
    null,
  );
  // A user-apps child whose basename is not a valid slug fails to null rather
  // than mint an unsafe appSlug.
  assert.equal(deriveCloneSlug('/d/apps/myapp/1/user-apps/Bad Name'), null);
});

test('deriveAppSlug: the apps/<appSlug> of an installed clone (= the app identity), else null', () => {
  // An installed clone:
  // `<dataRoot>/<kitSlug>/apps/<appSlug>/<major>/user-apps/<slug>` -> the
  // appSlug, which the core pins its identity to (app-identity.ts) instead of
  // the agent-editable manifest slug.
  const root = path.join(
    path.sep,
    'home',
    'u',
    '.local',
    'share',
    'tweakable',
    'tweakable-desktop',
  );
  assert.equal(
    deriveAppSlug(path.join(root, 'apps', 'starter-app', '1', 'user-apps', 'main')),
    'starter-app',
  );
  assert.equal(
    deriveAppSlug(path.join(root, 'apps', 'reactor', '2', 'user-apps', 'my-copy')),
    'reactor',
  );
  // Dev launches (a bare work tree) -> null: the core falls back to the
  // manifest slug.
  assert.equal(deriveAppSlug(path.join(path.sep, 'workspace', 'kits', 'starter-app')), null);
  // The shape must hold end to end: no `user-apps` parent, a non-numeric major,
  // no `apps` ancestor, or a appSlug outside the slug charset each fail to null
  // rather than mint an identity from a stray path.
  assert.equal(deriveAppSlug(path.join(root, 'apps', 'reactor', '2', 'template')), null);
  assert.equal(deriveAppSlug(path.join(root, 'apps', 'reactor', 'v2', 'user-apps', 'main')), null);
  assert.equal(deriveAppSlug(path.join(root, 'other', 'reactor', '2', 'user-apps', 'main')), null);
  assert.equal(deriveAppSlug(path.join(root, 'apps', 'Bad_Seg', '2', 'user-apps', 'main')), null);
});

test('Windows install layout: core + apps are slug-first siblings under one Tweakable root', () => {
  const local = 'C:\\Users\\u\\AppData\\Local';
  const env = { LOCALAPPDATA: local };
  // The exact tree the Windows installer places (preInit for the core,
  // customInstall for the app).
  assert.equal(
    tweakableKitCoreDir('desktop-electron', 1, 'win32', env, 'C:\\Users\\u'),
    path.win32.join(local, 'Tweakable', 'desktop-electron', 'cores', '1'),
  );
  assert.equal(
    tweakableKitAppDir('desktop-electron', 'starter-app', 1, 'win32', env, 'C:\\Users\\u'),
    path.win32.join(local, 'Tweakable', 'desktop-electron', 'apps', 'starter-app', '1'),
  );
});

test('packagedUserDataDirName: packaged gets its own slug+major namespace, dev keeps the default (null)', () => {
  // Packaged: a slug+major-namespaced store, distinct from the Electron default
  // (the package `name`).
  // The slug carries the name - no `tweakable-` prefix (a creator Kit's store
  // is `<its-slug>-<major>`).
  assert.equal(packagedUserDataDirName('tweakable-desktop', 1, true), 'tweakable-desktop-1');
  // Dev: null -> main.ts leaves Electron's default userData, preserving an
  // existing dev profile.
  assert.equal(packagedUserDataDirName('tweakable-desktop', 1, false), null);
  // A different Kit slug and/or major carries into the packaged name (majors
  // never share core.db).
  assert.equal(packagedUserDataDirName('tweakable-desktop', 2, true), 'tweakable-desktop-2');
  assert.equal(
    packagedUserDataDirName('acme-desktop-electron', 3, true),
    'acme-desktop-electron-3',
  );
});

test('checkInstalledCoreLocation: an installed core must sit at <dataRoot>/<slug>/cores/<major>', () => {
  const env = { XDG_DATA_HOME: '/xdg' };
  const home = '/home/u';
  const slug = 'tweakable-desktop';
  // The exact expected location: ok.
  assert.deepEqual(
    checkInstalledCoreLocation(
      `/xdg/tweakable/${slug}/cores/1/tweakable`,
      slug,
      1,
      'linux',
      env,
      home,
    ),
    { ok: true },
  );
  // Under the data root but in ANOTHER Kit's folder (an installer that used a
  // different slug): NOT ok, and the message material names both dirs.
  const wrongSlug = checkInstalledCoreLocation(
    '/xdg/tweakable/desktop-electron/cores/1/tweakable',
    slug,
    1,
    'linux',
    env,
    home,
  );
  assert.equal(wrongSlug.ok, false);
  if (!wrongSlug.ok) {
    assert.equal(wrongSlug.expected, `/xdg/tweakable/${slug}/cores/1`);
    assert.equal(wrongSlug.actual, '/xdg/tweakable/desktop-electron/cores/1');
  }
  // Right slug, wrong major folder: NOT ok.
  assert.equal(
    checkInstalledCoreLocation(
      `/xdg/tweakable/${slug}/cores/2/tweakable`,
      slug,
      1,
      'linux',
      env,
      home,
    ).ok,
    false,
  );
  // NOT under the data root at all (a dev unpacked tree, the mac in-place
  // bundle): left alone -> ok.
  assert.deepEqual(
    checkInstalledCoreLocation(
      '/src/core/release/linux-unpacked/tweakable',
      slug,
      1,
      'linux',
      env,
      home,
    ),
    { ok: true },
  );
  assert.deepEqual(
    checkInstalledCoreLocation(
      '/Applications/Some Kit.app/Contents/MacOS/tweakable',
      slug,
      1,
      'darwin',
      {},
      '/Users/u',
    ),
    { ok: true },
  );
  // A sibling path that merely STARTS with the data root's name is not "under"
  // it (no prefix confusion).
  assert.deepEqual(
    checkInstalledCoreLocation('/xdg/tweakable-other/x/tweakable', slug, 1, 'linux', env, home),
    { ok: true },
  );
  // Windows compares case-insensitively (its paths are).
  assert.deepEqual(
    checkInstalledCoreLocation(
      `C:\\Users\\u\\AppData\\Local\\Tweakable\\${slug}\\cores\\1\\tweakable.exe`,
      slug,
      1,
      'win32',
      { LOCALAPPDATA: 'c:\\users\\u\\appdata\\local' },
      'C:\\Users\\u',
    ),
    { ok: true },
  );
});

test('parseAppDirArg: both --app-dir=x and --app-dir x, else null', () => {
  assert.equal(parseAppDirArg(['--app-dir=/a/b']), '/a/b');
  assert.equal(parseAppDirArg(['--app-dir', '/a/b']), '/a/b');
  assert.equal(parseAppDirArg(['--foo', '--app-dir=/x', '--bar']), '/x');
  assert.equal(parseAppDirArg(['--other', 'v']), null);
  assert.equal(parseAppDirArg([]), null);
});

test('parseAppArg: both --app=x and --app x, else null', () => {
  assert.equal(parseAppArg(['--app=app.demo']), 'app.demo');
  assert.equal(parseAppArg(['--app', 'app.demo']), 'app.demo');
  assert.equal(parseAppArg(['--foo', '--app=app.x', '--bar']), 'app.x');
  // --app must not swallow --app-dir (distinct flags).
  assert.equal(parseAppArg(['--app-dir=/x']), null);
  assert.equal(parseAppArg([]), null);
});

// A Core restart (reset / containment level / copy switch) must reopen exactly
// one copy: a copy chosen in the launch picker has only `--app=<appSlug>` (or
// nothing) in argv, which would show the picker again.
test('relaunchArgsForCopy: the copy by --app-dir, stale selectors dropped', () => {
  const copy = '/d/apps/my-app/1/user-apps/main';
  // Identity-bound entry (%U expanded to nothing) -> exactly this copy.
  assert.deepEqual(relaunchArgsForCopy(['--app=my-app'], copy), [`--app-dir=${copy}`]);
  // Bare launch (macOS Kit .app / no selector) and a dev `electron .` style app
  // path.
  assert.deepEqual(relaunchArgsForCopy([], copy), [`--app-dir=${copy}`]);
  assert.deepEqual(relaunchArgsForCopy(['.'], copy), ['.', `--app-dir=${copy}`]);
  // Both selector forms, both flags; everything else kept in order.
  assert.deepEqual(
    relaunchArgsForCopy(
      ['--no-sandbox', '--app', 'my-app', '--app-dir', '/old', '--app-dir=/older', '--x=1'],
      copy,
    ),
    ['--no-sandbox', '--x=1', `--app-dir=${copy}`],
  );
  // Flags that merely START like ours stay.
  assert.deepEqual(relaunchArgsForCopy(['--name', 'x', '--apps=1', '--app-dirs'], copy), [
    '--name',
    'x',
    '--apps=1',
    '--app-dirs',
    `--app-dir=${copy}`,
  ]);
  // The replayed argv parses back to exactly this copy.
  const again = relaunchArgsForCopy(['--app=my-app', '--app-dir=/stale'], copy);
  assert.equal(parseAppDirArg(again), copy);
  assert.equal(parseAppArg(again), null);
});

test('precedence 1: KIT_APP_DIR wins on a DEV launch', () => {
  const loc = resolveAppLocation(
    inputs({ env: { KIT_APP_DIR: '/dev/app' }, argv: ['--app-dir=/ignored'] }),
  );
  // dir is path.resolve()d by the resolver, so build the expected the same way
  // (drive-safe on Windows).
  assert.deepEqual(loc, { dir: path.resolve('/dev/app'), source: 'env' });
});

/**
 * An INSTALLED core runs only copies from its own install tree, whose path (not
 * an editable manifest) decides the app's identity - a paid app's folder
 * relabelled `local-x` elsewhere would otherwise run free.
 */
const INSTALLED_COPY = tweakableKitCloneDir(
  'desktop-electron',
  'myapp',
  1,
  'main',
  'linux',
  {},
  '/home/u',
);

test('precedence 2: --app-dir naming an installed copy when no KIT_APP_DIR', () => {
  const loc = resolveAppLocation(
    inputs({ argv: [`--app-dir=${INSTALLED_COPY}`], isPackaged: true }),
  );
  assert.deepEqual(loc, { dir: path.resolve(INSTALLED_COPY), source: 'arg' });
});

test('an installed core ignores KIT_APP_DIR and any --app-dir outside its install tree', () => {
  const ignored: string[] = [];
  const packaged = (over: Partial<AppLocationInputs>) =>
    classifyAppLaunch(
      inputs({
        isPackaged: true,
        argv: ['--app=myapp'],
        listInstalledApps: () => [INSTALLED_COPY],
        onIgnored: (r) => ignored.push(r),
        ...over,
      }),
    );
  const installed = { kind: 'dir', dir: path.resolve(INSTALLED_COPY), source: 'installed' };
  // KIT_APP_DIR: dev only.
  assert.deepEqual(packaged({ env: { KIT_APP_DIR: '/tmp/paid-app-copy' } }), installed);
  // --app-dir outside the tree, at the wrong major, at the template, or not a
  // copy dir: falls back to --app.
  const wrongMajor = tweakableKitCloneDir(
    'desktop-electron',
    'myapp',
    2,
    'main',
    'linux',
    {},
    '/home/u',
  );
  const template = tweakableKitAppTemplateDir(
    'desktop-electron',
    'myapp',
    1,
    'linux',
    {},
    '/home/u',
  );
  for (const dir of ['/tmp/paid-app-copy', wrongMajor, template, path.dirname(INSTALLED_COPY)]) {
    assert.deepEqual(packaged({ argv: ['--app=myapp', `--app-dir=${dir}`] }), installed, dir);
  }
  // A symlink planted INSIDE the tree that resolves to a folder elsewhere is
  // refused too.
  const planted = tweakableKitCloneDir(
    'desktop-electron',
    'local-x',
    1,
    'main',
    'linux',
    {},
    '/home/u',
  );
  assert.deepEqual(
    packaged({
      argv: ['--app=myapp', `--app-dir=${planted}`],
      realpath: (p) => (p === planted ? '/tmp/paid-app-copy' : p),
    }),
    installed,
  );
  // A broken link (realpath throws) is refused, not a crash.
  assert.deepEqual(
    packaged({
      argv: ['--app=myapp', `--app-dir=${planted}`],
      realpath: (p) => {
        if (p === planted) throw new Error('ENOENT');
        return p;
      },
    }),
    installed,
  );
  assert.equal(ignored.length, 7, 'every ignored selector is reported');
});

test("--app=<appSlug>: opens THIS app's single clone (filtering out other apps' clones)", () => {
  const mine = tweakableKitCloneDir('desktop-electron', 'myapp', 1, 'main', 'linux', {}, '/home/u');
  const other = tweakableKitCloneDir(
    'desktop-electron',
    'other',
    1,
    'main',
    'linux',
    {},
    '/home/u',
  );
  const loc = resolveAppLocation(
    inputs({
      isPackaged: true,
      argv: ['--app=myapp'],
      // The lister returns EVERY clone; the resolver keeps only myapp's.
      listInstalledApps: () => [mine, other],
    }),
  );
  assert.deepEqual(loc, { dir: path.resolve(mine), source: 'installed' });
});

test('--app=<appSlug>: no clone for this app -> fail-closed "no copy ... yet" (create needed)', () => {
  const other = tweakableKitCloneDir(
    'desktop-electron',
    'other',
    1,
    'main',
    'linux',
    {},
    '/home/u',
  );
  assert.throws(
    () =>
      resolveAppLocation(
        inputs({ isPackaged: true, argv: ['--app=myapp'], listInstalledApps: () => [other] }),
      ),
    /No copy of "myapp" is installed yet/,
  );
});

test('--app=<appSlug>: several copy folders -> its `main` opens, else the first by name (no picker)', () => {
  const dir = (slug: string) =>
    tweakableKitCloneDir('desktop-electron', 'myapp', 1, slug, 'linux', {}, '/home/u');
  const open = (dirs: string[]) =>
    resolveAppLocation(
      inputs({ isPackaged: true, argv: ['--app=myapp'], listInstalledApps: () => dirs }),
    );
  assert.deepEqual(open([dir('work'), dir('main')]), {
    dir: path.resolve(dir('main')),
    source: 'installed',
  });
  assert.deepEqual(open([dir('work'), dir('copy-2')]), {
    dir: path.resolve(dir('copy-2')),
    source: 'installed',
  });
});

// classifyAppLaunch is the non-throwing decision resolveAppLocation delegates
// to; install-flow.ts resolveAppDir drives the zero-copy self-heal off
// `create`, a case resolveAppLocation collapses into a throw. These pin the
// extra shape resolveAppDir needs: the create context.
test('classifyAppLaunch: env / arg / single-clone / dev all resolve to a concrete dir', () => {
  const mine = tweakableKitCloneDir('desktop-electron', 'myapp', 1, 'main', 'linux', {}, '/home/u');
  assert.deepEqual(classifyAppLaunch(inputs({ env: { KIT_APP_DIR: '/dev/app' } })), {
    kind: 'dir',
    dir: path.resolve('/dev/app'),
    source: 'env',
  });
  assert.deepEqual(classifyAppLaunch(inputs({ argv: [`--app-dir=${mine}`], isPackaged: true })), {
    kind: 'dir',
    dir: path.resolve(mine),
    source: 'arg',
  });
  assert.deepEqual(
    classifyAppLaunch(
      inputs({ isPackaged: true, argv: ['--app=myapp'], listInstalledApps: () => [mine] }),
    ),
    { kind: 'dir', dir: path.resolve(mine), source: 'installed' },
  );
  assert.deepEqual(classifyAppLaunch(inputs()), {
    kind: 'dir',
    dir: path.resolve('/repo/starter-app'),
    source: 'dev-fallback',
  });
});

test('classifyAppLaunch: --app with no clone -> create (carries appSlug + template + user-apps ctx)', () => {
  const d = classifyAppLaunch(
    inputs({ isPackaged: true, argv: ['--app=myapp'], listInstalledApps: () => [] }),
  );
  assert.equal(d.kind, 'create');
  assert.deepEqual(d.kind === 'create' && d.create, {
    appSlug: 'myapp',
    userAppsRoot: tweakableKitUserAppsRoot('desktop-electron', 'myapp', 1, 'linux', {}, '/home/u'),
    templateDir: tweakableKitAppTemplateDir('desktop-electron', 'myapp', 1, 'linux', {}, '/home/u'),
  });
});

test('classifyAppLaunch: bare packaged discovery -> none / the one app / the starter / ambiguous', () => {
  const appsRoot = tweakableKitAppsRoot('desktop-electron', 'linux', {}, '/home/u');
  const clone = (app: string, slug: string) =>
    tweakableKitCloneDir('desktop-electron', app, 1, slug, 'linux', {}, '/home/u');
  const bare = (installed: string[], starterAppSlug?: string) =>
    classifyAppLaunch(
      inputs({ isPackaged: true, listInstalledApps: () => installed, starterAppSlug }),
    );
  assert.deepEqual(bare([]), { kind: 'none', appsRoot });
  // One app (even with a stray second copy folder): its `main`.
  assert.deepEqual(bare([clone('a', 'work'), clone('a', 'main')]), {
    kind: 'dir',
    dir: path.resolve(clone('a', 'main')),
    source: 'installed',
  });
  // Several apps: the starter when it is one of them.
  const starter = clone('starter-app', 'main');
  assert.deepEqual(bare([clone('a', 'main'), starter, clone('b', 'main')], 'starter-app'), {
    kind: 'dir',
    dir: path.resolve(starter),
    source: 'installed',
  });
  // Several apps, no starter: the user opens one from the app menu (no picker).
  assert.deepEqual(bare([clone('b', 'main'), clone('a', 'main')], 'starter-app'), {
    kind: 'ambiguous',
    appsRoot,
    apps: ['a', 'b'],
  });
});

// The macOS Kit `.app` embeds the starter and is its launcher, but a Finder /
// Dock double-click passes no --app: install-flow.ts resolveAppDir sets
// defaultAppSlug so that bare launch means the starter, never another installed
// app.
test('classifyAppLaunch: a bare packaged launch with defaultAppSlug = that app only (mac Kit .app)', () => {
  const clone = (app: string, slug: string) =>
    tweakableKitCloneDir('desktop-electron', app, 1, slug, 'darwin', {}, '/Users/u');
  const starter = clone('starter-app', 'main');
  const starter2 = clone('starter-app', 'fresh');
  const imported = [clone('local-a', 'main'), clone('local-b', 'main')];
  const mac = (argv: string[], installed: string[]) =>
    classifyAppLaunch(
      inputs({
        platform: 'darwin',
        homedir: '/Users/u',
        isPackaged: true,
        argv,
        defaultAppSlug: 'starter-app',
        listInstalledApps: () => installed,
      }),
    );
  // After two imports (three indistinguishable `main` copies): only the
  // starter's copy.
  assert.deepEqual(mac([], [starter, ...imported]), {
    kind: 'dir',
    dir: path.resolve(starter),
    source: 'installed',
  });
  // A stray second starter copy folder: its `main` still opens (no picker).
  assert.deepEqual(mac([], [starter, ...imported, starter2]), {
    kind: 'dir',
    dir: path.resolve(starter),
    source: 'installed',
  });
  // Nothing of the starter yet (a fresh install, or only imports): create ->
  // resolveAppDir creates its copy.
  const fresh = mac([], imported);
  assert.equal(fresh.kind, 'create');
  assert.equal(fresh.kind === 'create' && fresh.create.appSlug, 'starter-app');
  // An explicit selector still wins (a wrapper launcher's --app, a copy
  // switch's --app-dir).
  assert.deepEqual(mac(['--app=local-a'], [starter, ...imported]), {
    kind: 'dir',
    dir: path.resolve(imported[0]),
    source: 'installed',
  });
  assert.deepEqual(mac([`--app-dir=${imported[1]}`], [starter]), {
    kind: 'dir',
    dir: path.resolve(imported[1]),
    source: 'arg',
  });
  // Only a PACKAGED launch: a dev launch keeps its dev fallback.
  const dev = classifyAppLaunch(inputs({ defaultAppSlug: 'starter-app' }));
  assert.equal(dev.kind === 'dir' && dev.source, 'dev-fallback');
});

// desktopEntryTargetsAppSlug finds an app's Start-menu launchers by scanning
// Exec lines, so the installed-Core app uninstall (launcher-sync.ts
// planLinuxLauncherRemoval) removes exactly this app's entries without knowing
// the build-time .desktop/icon file name.
test('desktopEntryTargetsAppSlug: matches the identity-bound + explicit launchers, not siblings', () => {
  // The identity-bound primary launcher.
  assert.ok(desktopEntryTargetsAppSlug('"/x/tweakable" --app=starter-app %U', 'starter-app'));
  // An opt-in per-clone launcher whose --app-dir traverses this app's dir.
  assert.ok(
    desktopEntryTargetsAppSlug(
      '"/x/tweakable" --app-dir=/home/u/.local/share/tweakable/desktop-electron/apps/starter-app/1/user-apps/copy-2',
      'starter-app',
    ),
  );
  // A DIFFERENT app is never matched - and `--app=<appSlug>` matches only the
  // whole token, so a appSlug that is a prefix of another (`app` vs `app-two`)
  // does not cross-match.
  assert.ok(!desktopEntryTargetsAppSlug('"/x/tweakable" --app=other %U', 'starter-app'));
  assert.ok(!desktopEntryTargetsAppSlug('"/x/tweakable" --app=app-two %U', 'app'));
  assert.ok(desktopEntryTargetsAppSlug('"/x/tweakable" --app=app %U', 'app'));
  // An invalid appSlug (charset guard) never matches - it is never spliced into
  // the regex.
  assert.ok(!desktopEntryTargetsAppSlug('--app=../evil', '../evil'));
  assert.ok(!desktopEntryTargetsAppSlug('', 'starter-app'));
});

test('--app-dir wins over --app (explicit clone path beats identity-bound)', () => {
  const loc = resolveAppLocation(
    inputs({
      isPackaged: true,
      argv: ['--app=myapp', `--app-dir=${INSTALLED_COPY}`],
      listInstalledApps: () => [],
    }),
  );
  assert.deepEqual(loc, { dir: path.resolve(INSTALLED_COPY), source: 'arg' });
});

test('precedence 3: packaged discovers the single installed CLONE under <appSlug>/<major>/user-apps/<slug>', () => {
  // The resolver scans the apps ROOT and gets a single clone work tree back,
  // built as the resolver does.
  const appsRoot = tweakableKitAppsRoot('desktop-electron', 'linux', {}, '/home/u');
  const cloneDir = tweakableKitCloneDir(
    'desktop-electron',
    'myapp',
    1,
    'my-copy',
    'linux',
    {},
    '/home/u',
  );
  let scannedRoot = '';
  let scannedMajor = -1;
  const loc = resolveAppLocation(
    inputs({
      isPackaged: true,
      major: 1,
      listInstalledApps: (root, major) => {
        scannedRoot = root;
        scannedMajor = major;
        return [cloneDir];
      },
    }),
  );
  // It must scan the apps ROOT (<kitSlug>/apps) with this core's MAJOR, and
  // return the clone work tree.
  assert.equal(scannedRoot, appsRoot);
  assert.equal(scannedMajor, 1);
  assert.deepEqual(loc, { dir: path.resolve(cloneDir), source: 'installed' });
});

test('packaged + zero installed apps: fail-closed throw (never the dev fallback)', () => {
  assert.throws(
    () => resolveAppLocation(inputs({ isPackaged: true, listInstalledApps: () => [] })),
    /No installed Tweakable app found/,
  );
});

test('packaged + several installed apps and no starter: throw naming them, pointing at the app menu', () => {
  assert.throws(
    () =>
      resolveAppLocation(
        inputs({
          isPackaged: true,
          listInstalledApps: () => ['/d/apps/a/1/user-apps/main', '/d/apps/b/1/user-apps/main'],
        }),
      ),
    /Several apps are installed on this Kit \(a, b\)\. Open the one you want from your app menu\./,
  );
});

test("the several-apps message in the user's language lists the apps its way", () => {
  assert.equal(
    ambiguousLaunchMessage(translator('ja'), ['a', 'b']),
    'このKitには複数のアプリがインストールされています（a、b）。目的のアプリをアプリメニューから開いてください。',
  );
});

test('precedence 4: dev fallback only when NOT packaged and nothing selected', () => {
  const loc = resolveAppLocation(inputs());
  assert.deepEqual(loc, { dir: path.resolve('/repo/starter-app'), source: 'dev-fallback' });
});
