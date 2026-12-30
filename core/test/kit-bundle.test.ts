// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The "with the Kit" export's archive (kit-bundle.ts): its names, the maker's
// text kept harmless in the install script and in file names, the members and
// their bytes, and the Linux install script itself run against a stand-in Kit
// installer under a throwaway home - the question refused without a terminal,
// the Kit installed when missing or older and kept otherwise, the app file
// handed to the Kit's core as already confirmed.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as pty from 'node-pty';
import * as tar from 'tar';
import {
  KIT_BUNDLE_README_WIDTH,
  fileSafeVersion,
  kitBundleInstallerName,
  fillKitBundleReadme,
  fillKitBundleTemplate,
  kitBundleAppFileName,
  kitBundleAppLabel,
  kitBundleAppMemberName,
  kitBundleFileName,
  linuxBundleTexts,
  macBundledAppFile,
  writeKitBundle,
  type KitBundleInputs,
} from '../src/kit-bundle.ts';
import { posixQuote } from '../src/agent-hooks.ts';
import type { KitInstallerInfo } from '../src/kit-installer-fetch.ts';
import { singleLineText } from '../src/launcher-sync.ts';
import { readZip } from './zip-readback.ts';
import { buildKitArtifactManifest } from '../src/signing-manifest.ts';

/**
 * bash is what runs the install script: a Linux bundle. Windows has none.
 */
const NO_BASH = process.platform === 'win32' ? 'no bash on Windows' : false;

/**
 * The core's own templates (the folder a built core reads them from).
 */
const TEMPLATES = path.join(import.meta.dirname, '..', 'assets', 'with-kit');

/**
 * A name and a version a hostile maker could give an app.
 */
const HOSTILE_NAME = `My "App"; touch pwned-a; $(touch pwned-b) \`touch pwned-c\` 'q' \\ @@KIT_NAME@@`;
const HOSTILE_VERSION = '1.0.0"; touch pwned-d; $(touch pwned-e)/../x';

/**
 * A throwaway folder, removed when the test ends.
 */
function tmp(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-bundle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * The description of an installer file (the composer does not check the
 * signature again: kit-installer-fetch.ts did).
 */
function installerInfo(
  bytes: Buffer,
  version = '1.3.2',
  system = 'linux',
  arch = 'x64',
): KitInstallerInfo {
  return {
    manifest: buildKitArtifactManifest({
      slug: 'tweakable-desktop',
      version,
      os: system,
      arch,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
    }),
    signature: { keyid: 'test-key', algorithm: 'ed25519', signature: 'c2ln' },
  };
}

/**
 * A stand-in for the Kit's Linux installer archive: its `install.sh` places a
 * "core" that only writes down how it was called, and the marker that says
 * which version is installed. Both append to `$FAKE_LOG`. Like the real one,
 * the installer stops when the AppArmor restriction is on and it has no
 * terminal to ask in; `FAKE_KIT_FAIL` makes it fail anyway. The core prints the
 * line the real one prints once an app is placed, unless `FAKE_CORE` says
 * `cancel` (the user cancelled its question) or `fail`.
 */
function fakeKitArchive(dir: string, version: string): string {
  const src = path.join(dir, `kit-src-${version}`);
  fs.mkdirSync(path.join(src, '.tweakable'), { recursive: true });
  fs.writeFileSync(
    path.join(src, '.tweakable', 'kit.json'),
    JSON.stringify({ kind: 'kit', slug: 'tweakable-desktop', version, installerEntry: 'setup.sh' }),
  );
  fs.writeFileSync(
    path.join(src, 'setup.sh'),
    `#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
kit_root="\${XDG_DATA_HOME:-$HOME/.local/share}/tweakable/tweakable-desktop"
mkdir -p "$kit_root/cores/1" "$kit_root/.tweakable/kit/1"
cp "$here/.tweakable/kit.json" "$kit_root/.tweakable/kit/1/kit.json"
printf 'kit-install ${version} [%s] tty=%s\\n' "$*" "$([[ -t 0 ]] && echo yes || echo no)" >>"$FAKE_LOG"
echo "the Kit installer's own output"
if [[ -n "\${FAKE_KIT_FAIL:-}" ]]; then echo "kit: something went wrong" >&2; exit 1; fi
profile="\${TWEAKABLE_BUNDLE_SYS_ROOT:-}/profile-added"
if [[ "\${1:-}" == --add-apparmor-profile ]]; then
  read -r -p "Add the AppArmor profile now? [Y/n] " reply
  [[ "$reply" == n ]] && exit 1
  touch "$profile"
  exit 0
fi
if [[ "$(cat "\${TWEAKABLE_BUNDLE_SYS_ROOT:-}/proc/sys/kernel/apparmor_restrict_unprivileged_userns" 2>/dev/null)" == 1 && ! -t 0 && ! -e "$profile" ]]; then
  echo "Installation stopped - nothing was installed. Run this installer from a terminal to allow it:" >&2
  exit 1
fi
echo "  ! libgbm is missing - the app still runs." >&2
cat >"$kit_root/cores/1/tweakable" <<'CORE'
#!/usr/bin/env bash
printf 'core' >>"$FAKE_LOG"
printf ' [%s]' "$@" >>"$FAKE_LOG"
printf '\\n' >>"$FAKE_LOG"
echo "[1234:ERROR:vaapi_wrapper.cc] vaInitialize failed" >&2
case "\${FAKE_CORE:-}" in
  fail) echo "[install-app] Install failed: broken file" >&2; exit 1 ;;
  cancel) echo '[install-app] "local-abc123" is already installed - replace cancelled, nothing changed.' ;;
  *) echo '[install-app] "local-abc123" installed (version 2.1.0); 1 copy/copies present.' ;;
esac
CORE
chmod +x "$kit_root/cores/1/tweakable"
`,
  );
  const file = path.join(dir, `kit-${version}.tar.gz`);
  tar.create({ gzip: true, file, cwd: src, sync: true }, ['.tweakable', 'setup.sh']);
  return file;
}

/**
 * A bundle's inputs: a fake app file and a stand-in Kit installer.
 */
function inputs(
  dir: string,
  over: Partial<Pick<KitBundleInputs, 'appName' | 'appVersion'>> & { kitVersion?: string } = {},
): KitBundleInputs {
  const kitVersion = over.kitVersion ?? '1.3.2';
  const kitFile = fakeKitArchive(dir, kitVersion);
  const appFile = path.join(dir, 'exported.app');
  fs.writeFileSync(appFile, 'the exported app');
  return {
    appName: over.appName ?? 'Worm Farm',
    appVersion: over.appVersion ?? '2.1.0',
    appFile,
    kitName: 'Tweakable Desktop',
    templatesDir: TEMPLATES,
    installer: { info: installerInfo(fs.readFileSync(kitFile), kitVersion), file: kitFile },
  };
}

/**
 * Compose a bundle, extract it, and return its folder.
 */
async function extracted(dir: string, inp: KitBundleInputs): Promise<string> {
  const out = path.join(dir, `out-${crypto.randomBytes(3).toString('hex')}`);
  const { file } = await writeKitBundle(inp, out);
  tar.extract({ file, cwd: out, sync: true });
  return file.slice(0, -'.tar.gz'.length);
}

/**
 * Run a bundle's install.sh under a throwaway home; `log` = what the stand-in
 * Kit installer and core wrote down.
 */
function runInstall(
  dir: string,
  bundle: string,
  args: string[],
  env: Record<string, string> = {},
): { status: number | null; out: string; log: string[] } {
  const home = path.join(dir, 'home');
  const log = path.join(dir, 'fake.log');
  fs.mkdirSync(home, { recursive: true });
  const cwd = path.join(dir, 'cwd');
  fs.mkdirSync(cwd, { recursive: true });
  const r = spawnSync('bash', [path.join(bundle, 'install.sh'), ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_DATA_HOME: path.join(home, 'data'),
      FAKE_LOG: log,
      // A machine without Ubuntu's AppArmor restriction, whatever this one has
      // (a test that wants it passes restrictedSysRoot).
      TWEAKABLE_BUNDLE_SYS_ROOT: path.join(dir, 'unrestricted-sys-root'),
      ...env,
    },
    input: '',
    encoding: 'utf8',
  });
  return {
    status: r.status,
    out: `${r.stdout}${r.stderr}`,
    log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [],
  };
}

test("the maker's text: one line, a version fit for a file name", (t) => {
  const dir = tmp(t);
  const readme = (appName: string) => linuxBundleTexts(inputs(dir, { appName })).readme;
  assert.match(readme('  My\n\tApp\u2028two  '), /^My App two {2}-/);
  // A long name is cut between characters, never inside one (an emoji).
  const long = `${'x'.repeat(79)}\u{1F41B}\u{1F41B}`;
  assert.equal(readme(long).split('  -  ')[0], `${'x'.repeat(79)}\u{1F41B}`);
  assert.equal(fileSafeVersion('2.1.0'), '2.1.0');
  assert.equal(fileSafeVersion('1.0.0-rc.1+build'), '1.0.0-rc.1+build');
  assert.equal(fileSafeVersion('../../1.0/x y'), '1.0xy');
  assert.equal(fileSafeVersion('///'), '0');
});

test('the names: the bundle, and the app file inside it', () => {
  const info = installerInfo(Buffer.from('k'));
  assert.equal(
    kitBundleFileName('Worm Farm', '2.1.0', info),
    'worm-farm-2.1.0-with-tweakable-desktop-1.3.2-linux-x64.tar.gz',
  );
  assert.equal(
    kitBundleAppFileName('Worm Farm', '2.1.0', 'tweakable-desktop'),
    'worm-farm-2.1.0.tweakable-desktop',
  );
  // Nothing of a hostile name or version reaches a file name.
  const name = kitBundleFileName(HOSTILE_NAME, HOSTILE_VERSION, info);
  assert.match(name, /^[a-z0-9.+-]+\.tar\.gz$/i);
  assert.match(
    kitBundleAppFileName(HOSTILE_NAME, HOSTILE_VERSION, 'tweakable-desktop'),
    /^[a-z0-9.+-]+$/i,
  );
});

test('the installer inside a Windows or macOS bundle is named after the app; on Linux, as published', () => {
  const win = installerInfo(Buffer.from('k'), '1.3.2', 'win', 'x64');
  const name = (app: string): string => kitBundleInstallerName(app, win);
  assert.equal(name('Worm Farm'), 'Install Worm Farm.exe');
  // The name as its maker wrote it: capitals, accents, other scripts, the few
  // marks a name carries.
  assert.equal(name("  Café  d'Été (v2)  "), "Install Café d'Été (v2).exe");
  assert.equal(name('メモ帳 2'), 'Install メモ帳 2.exe');
  // Nothing that is a path, a command or a trick of display: no separator, no
  // quote, no control or direction mark, no dot or space at its ends.
  assert.equal(name('..\\..\\evil/../x'), 'Install evil x.exe');
  assert.equal(name('a\u202egpj.exe'), 'Install a gpj.exe.exe');
  assert.equal(
    name('C:\\Windows\\system32\\cmd.exe /c "x" & y | z > w'),
    'Install C Windows system32 cmd.exe c x y z w.exe',
  );
  assert.equal(name('name. . .'), 'Install name.exe');
  assert.equal(name('a\r\nb\tc\u0000d'), 'Install a b c d.exe');
  // Not endless, and never empty.
  assert.equal(name('x'.repeat(200)), `Install ${'x'.repeat(60)}.exe`);
  assert.equal(name('***'), 'Install app.exe');
  assert.equal(name(''), 'Install app.exe');
  for (const hostile of [HOSTILE_NAME, HOSTILE_VERSION, 'CON', 'NUL.txt', '%TEMP%', '$(x)']) {
    assert.match(
      name(hostile),
      /^Install [\p{L}\p{M}\p{N} ._'()-]*[\p{L}\p{M}\p{N}_'()-]\.exe$/u,
      hostile,
    );
  }
  // Cut between characters, never inside one; and cleaning a cleaned name
  // changes nothing (the macOS Kit reads the name back from the image's).
  assert.equal(name(`${'x'.repeat(59)}\u{1F41B}\u{1F41B}`), `Install ${'x'.repeat(59)}.exe`);
  assert.equal(name(`${'x'.repeat(59)}\u{20BB7}y`), `Install ${'x'.repeat(59)}\u{20BB7}.exe`);
  for (const app of ['Worm Farm', "  Café  d'Été (v2)  ", HOSTILE_NAME, 'x'.repeat(200), '***']) {
    assert.equal(kitBundleAppLabel(kitBundleAppLabel(app)), kitBundleAppLabel(app), app);
  }
  // macOS: the disk image, the same way.
  const mac = installerInfo(Buffer.from('k'), '1.3.2', 'macos', 'universal');
  assert.equal(kitBundleInstallerName('Worm Farm', mac), 'Install Worm Farm.dmg');
  assert.equal(
    kitBundleInstallerName(HOSTILE_NAME, mac),
    name(HOSTILE_NAME).replace(/exe$/, 'dmg'),
  );
  // Linux: the archive keeps its published name.
  assert.equal(
    kitBundleInstallerName('Worm Farm', installerInfo(Buffer.from('k'))),
    'tweakable-desktop-1.3.2-linux-x64.tar.gz',
  );
});

test('the app file inside a Windows / macOS bundle is named as the installer is, and found from it on macOS', () => {
  const mac = installerInfo(Buffer.from('k'), '1.3.2', 'macos', 'universal');
  const win = installerInfo(Buffer.from('k'), '1.3.2', 'win', 'x64');
  // Windows: the same name as on macOS, beside `Install Worm Farm.exe`.
  assert.equal(kitBundleAppMemberName('Worm Farm', '2.1.0', win), 'Worm Farm.tweakable-desktop');
  assert.equal(
    kitBundleAppMemberName("Café d'Été (v2)", '2.1.0', win),
    kitBundleAppMemberName("Café d'Été (v2)", '2.1.0', mac),
  );
  // Linux: the name of an "app only" export.
  assert.equal(
    kitBundleAppMemberName('Worm Farm', '2.1.0', installerInfo(Buffer.from('k'))),
    'worm-farm-2.1.0.tweakable-desktop',
  );
  // macOS: the app's name, no version - what the image's name gives back.
  for (const app of ['Worm Farm', "Café d'Été (v2)", 'メモ帳 2', HOSTILE_NAME, '***', '']) {
    const image = kitBundleInstallerName(app, mac);
    const member = kitBundleAppMemberName(app, '2.1.0', mac);
    assert.equal(member, `${kitBundleAppLabel(app)}.tweakable-desktop`);
    assert.equal(
      macBundledAppFile(path.join('/Users/someone/Downloads/bundle', image), 'tweakable-desktop'),
      path.join('/Users/someone/Downloads/bundle', 'data', member),
      app,
    );
  }
  // A file system that hands the name back with its accents written apart.
  assert.equal(
    macBundledAppFile('/d/Install Café.dmg'.normalize('NFD'), 'tweakable-desktop'),
    path.join('/d', 'data', 'Café.tweakable-desktop'),
  );
  // Another Kit's slug gives that Kit's extension.
  assert.equal(
    macBundledAppFile('/d/Install Worm Farm.dmg', 'acme-desktop'),
    path.join('/d', 'data', 'Worm Farm.tweakable-acme-desktop'),
  );
  // An image under another name than a bundle gives it: nothing.
  for (const image of [
    '/d/tweakable-desktop-1.3.2-macos-universal.dmg',
    '/d/Install Worm Farm.exe',
    '/d/install Worm Farm.dmg',
    '/d/Install .dmg',
    '/d/Install  Worm Farm.dmg',
    '/d/Install Worm Farm..dmg',
    '/d/Install a:b.dmg',
    '/d/Install Worm Farm (1).dmg.zip',
  ]) {
    assert.equal(macBundledAppFile(image, 'tweakable-desktop'), null, image);
  }
});

test('a template: every key filled once, an unknown key refused', () => {
  assert.equal(
    fillKitBundleTemplate('a @@X@@ b @@Y_2@@', { X: '@@Y_2@@', Y_2: 'y' }),
    'a @@Y_2@@ b y',
  );
  assert.throws(() => fillKitBundleTemplate('@@NOPE@@', {}), /@@NOPE@@/);
});

test('a README: wrapped once the names are in, each line as its template line says', () => {
  const values = { APP: 'A name that is rather long, as some are', PATH: '/a b/c' };
  const filled = fillKitBundleReadme(
    [
      'TITLE  @@APP@@  -  kept whole, with its double spaces, however long it gets to be',
      '  "@@APP@@" is a paragraph: its words fill each line up to the width, then go on under its first word.',
      '  1. A numbered step goes on under its own text, past the number, like this one does here.',
      '    - A dash goes on under its text too, past the dash, whatever the length of the name @@APP@@.',
      '        Deeper text keeps its own margin on every line it takes, down to its very last word.',
      '|    @@PATH@@ is kept whole  : a path with a space, a command, a checksum, an aligned row of a table',
      '  short',
      '',
      '  Averyveryveryverylongwordthatcannotbecutanywherebecauseithasnospaceinitatallnotone stays whole.',
    ].join('\n'),
    values,
  );
  assert.deepEqual(filled.split('\n'), [
    'TITLE  A name that is rather long, as some are  -  kept whole, with its double spaces, however long it gets to be',
    '  "A name that is rather long, as some are" is a paragraph: its words',
    '  fill each line up to the width, then go on under its first word.',
    '  1. A numbered step goes on under its own text, past the number, like',
    '     this one does here.',
    '    - A dash goes on under its text too, past the dash, whatever the',
    '      length of the name A name that is rather long, as some are.',
    '        Deeper text keeps its own margin on every line it takes, down',
    '        to its very last word.',
    '    /a b/c is kept whole  : a path with a space, a command, a checksum, an aligned row of a table',
    '  short',
    '',
    '  Averyveryveryverylongwordthatcannotbecutanywherebecauseithasnospaceinitatallnotone',
    '  stays whole.',
  ]);
  for (const line of filled.split('\n').slice(1, 9)) {
    assert.ok(line.length <= KIT_BUNDLE_README_WIDTH, line);
  }
  // A name is text: it cannot make its line a "kept whole" one, nor a mark.
  assert.equal(
    fillKitBundleReadme('  @@APP@@ and then some more words to pass the width of the README.', {
      APP: '| 1. - x',
    }),
    '  | 1. - x and then some more words to pass the width of the README.',
  );
  assert.throws(() => fillKitBundleReadme('  @@NOPE@@', {}), /@@NOPE@@/);
});

test('the three READMEs: one line per paragraph, wrapped to the width for a real app', () => {
  for (const name of ['linux', 'windows', 'macos']) {
    const template = fs.readFileSync(path.join(TEMPLATES, `README-with-kit-${name}.txt`), 'utf8');
    const values = Object.fromEntries(
      [...template.matchAll(/@@([A-Z0-9_]+)@@/g)].map((m) => [m[1], 'Worm-Farm']),
    );
    values.KIT_NAME = 'Tweakable Desktop';
    values.APP_NAME = 'The Worm Farm of the Guitar Girl, Deluxe Edition';
    const readme = fillKitBundleReadme(template, values);
    assert.doesNotMatch(readme, /@@[A-Z0-9_]+@@|^\|/m, name);
    for (const line of readme.split('\n')) {
      // Over the width: only a title line or one the template keeps whole.
      assert.ok(
        line.length <= KIT_BUNDLE_README_WIDTH ||
          /^(The Worm Farm|together with| {8}~\/Library\/Application Support\/)/.test(line),
        `${name}: ${line}`,
      );
    }
  }
});

test('the Linux texts: nothing left to fill, the README names the app first', (t) => {
  const texts = linuxBundleTexts(inputs(tmp(t)));
  assert.doesNotMatch(texts.installSh, /@@[A-Z0-9_]+@@/);
  assert.doesNotMatch(texts.readme, /@@[A-Z0-9_]+@@/);
  assert.match(texts.readme, /^Worm Farm {2}- {2}version 2\.1\.0\n/);
  assert.match(texts.installSh, /^app_name='Worm Farm'$/m);
  assert.match(texts.installSh, /^kit_archive='tweakable-desktop-1\.3\.2-linux-x64\.tar\.gz'$/m);
  assert.match(texts.installSh, /^core_major='1'$/m);
});

test('shell quoting: a hostile text stays text', { skip: NO_BASH }, (t) => {
  const dir = tmp(t);
  for (const text of [HOSTILE_NAME, HOSTILE_VERSION, "it's", '', '$HOME', 'a\nb']) {
    const r = spawnSync('bash', ['-c', `x=${posixQuote(text)}; printf %s "$x"`], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(r.stdout, text);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('the bundle: its members, in order, with the published bytes', async (t) => {
  const dir = tmp(t);
  const inp = inputs(dir);
  const out = path.join(dir, 'out');
  const { file, bytes } = await writeKitBundle(inp, out);
  assert.equal(
    path.basename(file),
    'worm-farm-2.1.0-with-tweakable-desktop-1.3.2-linux-x64.tar.gz',
  );
  assert.equal(bytes, fs.statSync(file).size);
  // Nothing half-written beside it.
  assert.deepEqual(fs.readdirSync(out), [path.basename(file)]);
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.startsWith('.bundle-stage-')),
    [],
  );

  const members: { path: string; mode: number }[] = [];
  tar.list({
    file,
    sync: true,
    onReadEntry: (e) => members.push({ path: e.path, mode: (e.mode ?? 0) & 0o777 }),
  });
  const base = 'worm-farm-2.1.0-with-tweakable-desktop-1.3.2-linux-x64';
  const kit = 'tweakable-desktop-1.3.2-linux-x64.tar.gz';
  assert.deepEqual(
    members.map((m) => m.path),
    [
      `${base}/install.sh`,
      `${base}/README.txt`,
      `${base}/kit/${kit}`,
      `${base}/kit/${kit}.tweakable-sig.json`,
      `${base}/app/worm-farm-2.1.0.tweakable-desktop`,
    ],
  );
  // The same modes whichever system writes the bundle (Windows has no execute
  // bit to read from the staged file): install.sh executable, the rest plain.
  assert.deepEqual(
    members.map((m) => m.mode),
    [0o755, 0o644, 0o644, 0o644, 0o644],
  );

  tar.extract({ file, cwd: out, sync: true });
  const root = path.join(out, base);
  assert.deepEqual(
    fs.readFileSync(path.join(root, 'kit', kit)),
    fs.readFileSync(inp.installer.file),
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(root, 'kit', `${kit}.tweakable-sig.json`), 'utf8')),
    inp.installer.info,
  );
  assert.equal(
    fs.readFileSync(path.join(root, 'app', 'worm-farm-2.1.0.tweakable-desktop'), 'utf8'),
    'the exported app',
  );
});

test('the bundle: only for a system it knows', async (t) => {
  const dir = tmp(t);
  const inp = inputs(dir);
  inp.installer.info.manifest.os = 'freebsd';
  await assert.rejects(writeKitBundle(inp, path.join(dir, 'out')), /freebsd/);
});

test('the Windows and macOS bundles: a .zip, the installer at its top, the app beside', async (t) => {
  const dir = tmp(t);
  const installer = crypto.randomBytes(200_000);
  const appFile = path.join(dir, 'exported.app');
  fs.writeFileSync(appFile, 'the exported app');
  for (const [system, arch, ext] of [
    ['win', 'arm64', 'exe'],
    ['macos', 'universal', 'dmg'],
  ] as const) {
    const kitFile = path.join(dir, `installer-${system}`);
    fs.writeFileSync(kitFile, installer);
    const info = installerInfo(installer, '1.3.2', system, arch);
    const { file, bytes } = await writeKitBundle(
      {
        appName: HOSTILE_NAME,
        appVersion: '2.1.0',
        appFile,
        kitName: 'Tweakable Desktop',
        installer: { info, file: kitFile },
        templatesDir: TEMPLATES,
      },
      path.join(dir, `out-${system}`),
    );
    assert.ok(
      path.basename(file).endsWith(`-2.1.0-with-tweakable-desktop-1.3.2-${system}-${arch}.zip`),
      file,
    );
    assert.match(path.basename(file), /^[a-z0-9.-]+$/);
    assert.equal(bytes, fs.statSync(file).size);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);

    const members = readZip(file);
    // The installer's member: named after the app (its maker's hostile text
    // made a plain file name), not under its published name.
    const published = `tweakable-desktop-1.3.2-${system}-${arch}.${ext}`;
    const label = "My App touch pwned-a (touch pwned-b) touch pwned-c 'q' KIT_N";
    const kit = kitBundleInstallerName(HOSTILE_NAME, info);
    assert.equal(kit, `Install ${label}.${ext}`);
    // Three members, nothing a receiver cannot make sense of: the README, the
    // installer, the app - under the installer's own name (on macOS, that is
    // how the Kit finds it).
    const appMember = members[2].name.slice('data/'.length);
    assert.equal(appMember, `${label}.tweakable-desktop`);
    assert.deepEqual(
      members.map((m) => m.name),
      ['README.txt', kit, `data/${appMember}`],
    );
    assert.deepEqual(members[1].data, installer);
    assert.equal(members[2].data.toString(), 'the exported app');

    // The README: the app first, the installer and the app file named as they
    // are in the archive, nothing left to fill (the hostile name's own
    // "@@KIT_NAME@@" stays text); Windows line ends for Windows only.
    const readme = members[0].data.toString();
    assert.ok(readme.startsWith('My "App"; touch pwned-a;'), readme.slice(0, 80));
    assert.ok(readme.includes(kit));
    // The name it has on tweakable.app is given too (to compare its sha256).
    assert.ok(readme.includes(published));
    assert.ok(readme.includes(appMember));
    // A wrapped paragraph back on one line, to take the name out whole.
    const unwrapped = readme.replace(/\r?\n +/g, ' ');
    assert.doesNotMatch(
      unwrapped.replaceAll(singleLineText(HOSTILE_NAME, 80), ''),
      /@@[A-Z0-9_]+@@/,
    );
    assert.equal(readme.includes('\r\n'), system === 'win');
    assert.equal(/[^\r]\n/.test(readme), system !== 'win');
    // Wrapped once the names are in: no line over the width but one that cannot
    // be cut (a single word, or a line the template keeps whole).
    for (const line of readme.split(/\r?\n/)) {
      assert.ok(
        line.length <= KIT_BUNDLE_README_WIDTH ||
          !line.trim().includes(' ') ||
          line.trim() === kit ||
          line.trim() === appMember ||
          line.trim() === `data/${appMember}` ||
          line.trim() === `data\\${appMember}` ||
          /^(My "App"|together with| {8}~\/Library\/Application Support\/)/.test(line),
        line,
      );
    }
  }
});

test(
  'install.sh: without a terminal it installs nothing unless --yes',
  { skip: NO_BASH },
  async (t) => {
    const dir = tmp(t);
    const bundle = await extracted(dir, inputs(dir));
    assert.equal(spawnSync('bash', ['-n', path.join(bundle, 'install.sh')]).status, 0);

    const refused = runInstall(dir, bundle, []);
    assert.equal(refused.status, 1);
    assert.match(refused.out, /Tweakable did not review it/);
    assert.match(refused.out, /--yes/);
    assert.deepEqual(refused.log, []);
    assert.equal(fs.existsSync(path.join(dir, 'home', 'data')), false);

    assert.equal(runInstall(dir, bundle, ['--nope']).status, 2);
  },
);

test(
  'install.sh: installs the Kit, then hands the app to its core',
  { skip: NO_BASH },
  async (t) => {
    const dir = tmp(t);
    const bundle = await extracted(dir, inputs(dir));
    const app = path.join(bundle, 'app', 'worm-farm-2.1.0.tweakable-desktop');

    const first = runInstall(dir, bundle, ['--yes', '--no-launch', '--no-starter-app', '--force']);
    assert.equal(first.status, 0, first.out);
    assert.deepEqual(first.log, [
      // The Kit's own installer (the entry its envelope names), stdin detached.
      'kit-install 1.3.2 [--no-app --force] tty=no',
      // The core never opens the app itself: the script offers to.
      `core [--install-app] [${app}] [--personal-confirmed] [--no-launch]`,
    ]);
    assert.match(first.out, /^Installing Tweakable Desktop 1\.3\.2\.\.\. done\.$/m);
    assert.match(first.out, /^Installing "Worm Farm"\.\.\. done\.$/m);
    assert.match(first.out, /"Worm Farm" is installed, with Tweakable Desktop/);
    // A warning of the Kit's checks is shown; the rest of what the steps
    // printed is only in the log, beside install.sh.
    assert.match(first.out, /^ {2}! libgbm is missing/m);
    assert.doesNotMatch(first.out, /own output|vaInitialize|\[install-app\]/);
    const log = fs.readFileSync(path.join(bundle, 'install.log'), 'utf8');
    assert.match(log, /the Kit installer's own output/);
    assert.match(log, /vaInitialize failed/);
    // No terminal: it does not ask whether to open the app.
    assert.doesNotMatch(first.out, /Open "Worm Farm" now/);
    assert.equal(fs.existsSync(path.join(bundle, 'kit', 'extracted')), false);

    // Again: the Kit is there already, only the app is handed over.
    const again = runInstall(dir, bundle, ['--yes']);
    assert.equal(again.status, 0, again.out);
    assert.match(again.out, /Tweakable Desktop 1\.3\.2 is already installed: kept as it is/);
    assert.deepEqual(again.log.slice(2), [
      `core [--install-app] [${app}] [--personal-confirmed] [--no-launch]`,
    ]);
  },
);

test('install.sh: in the user language', { skip: NO_BASH }, async (t) => {
  const dir = tmp(t);
  const bundle = await extracted(dir, inputs(dir));
  const refused = runInstall(dir, bundle, [], { LANG: 'de_DE.UTF-8' });
  assert.equal(refused.status, 1);
  assert.match(refused.out, /Tweakable hat sie nicht geprüft/);
  assert.match(refused.out, /„bash install\.sh --yes“/);

  const ja = runInstall(dir, bundle, ['--yes', '--no-launch'], { LANG: 'ja_JP.UTF-8' });
  assert.equal(ja.status, 0, ja.out);
  assert.match(ja.out, /^Tweakable Desktop 1\.3\.2をインストールしています\.\.\. 完了しました。$/m);
  assert.match(ja.out, /「Worm Farm」をTweakable Desktopと一緒にインストールしました。/);
  // The Kit's checks keep their mark, whatever the language.
  assert.match(ja.out, /^ {2}! /m);
});

test('install.sh: an older Kit is updated, a newer one is kept', { skip: NO_BASH }, async (t) => {
  const dir = tmp(t);
  const old = await extracted(dir, inputs(dir, { kitVersion: '1.3.2' }));
  assert.equal(runInstall(dir, old, ['--yes']).status, 0);

  // 1.10.0 is newer than 1.3.2 (number by number, not as text).
  const newer = await extracted(dir, inputs(dir, { kitVersion: '1.10.0' }));
  const updated = runInstall(dir, newer, ['--yes']);
  assert.equal(updated.status, 0, updated.out);
  assert.match(updated.out, /Installing Tweakable Desktop 1\.10\.0/);

  const back = runInstall(dir, old, ['--yes']);
  assert.equal(back.status, 0, back.out);
  assert.match(back.out, /Tweakable Desktop 1\.10\.0 is already installed: kept as it is/);
  assert.deepEqual(
    back.log.filter((line) => line.startsWith('kit-install')),
    ['kit-install 1.3.2 [] tty=no', 'kit-install 1.10.0 [] tty=no'],
  );
});

test('install.sh: a hostile app name and version run nothing', { skip: NO_BASH }, async (t) => {
  const dir = tmp(t);
  const bundle = await extracted(
    dir,
    inputs(dir, { appName: HOSTILE_NAME, appVersion: HOSTILE_VERSION }),
  );
  const r = runInstall(dir, bundle, ['--yes', '--no-launch']);
  assert.equal(r.status, 0, r.out);
  // Shown as text, and no command of it ran (nothing appeared where it ran).
  assert.match(
    r.out,
    /My "App"; touch pwned-a; \$\(touch pwned-b\) `touch pwned-c` 'q' \\ @@KIT_NAME@@/,
  );
  assert.deepEqual(fs.readdirSync(path.join(dir, 'cwd')), []);
  assert.match(r.out, /^Installing "My "App"; touch pwned-a; .*\.\.\. done\.$/m);
  assert.equal(r.log.length, 2);
  assert.match(
    r.log[1],
    /^core \[--install-app\] \[.*\/app\/[a-z0-9.+-]+\] \[--personal-confirmed\] \[--no-launch\]$/i,
  );
});

/**
 * runInstall in a terminal (a pseudo-terminal through node-pty): each line of
 * `answers` is typed when a "[y/N]" / "[Y/n]" question shows, as a person
 * running install.sh answers; with no line left, the input ends. Not through
 * `script`: macOS's refuses Node's piped input and drops early answers.
 */
async function runInstallInTerminal(
  dir: string,
  bundle: string,
  args: string[],
  answers: string,
  env: Record<string, string> = {},
): Promise<{ status: number | null; out: string; log: string[] }> {
  const home = path.join(dir, 'home');
  const log = path.join(dir, 'fake.log');
  fs.mkdirSync(home, { recursive: true });
  const replies = answers.split('\n').slice(0, -1);
  const term = pty.spawn('bash', [path.join(bundle, 'install.sh'), ...args], {
    cwd: dir,
    cols: 200,
    rows: 50,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      XDG_DATA_HOME: path.join(home, 'data'),
      FAKE_LOG: log,
      // As in runInstall: no AppArmor restriction unless the test sets one.
      TWEAKABLE_BUNDLE_SYS_ROOT: path.join(dir, 'unrestricted-sys-root'),
      ...env,
    },
  });
  let out = '';
  let answered = 0;
  term.onData((data) => {
    out += data;
    const asked = out.match(/\[(?:y\/N|Y\/n)\] /g)?.length ?? 0;
    for (; answered < asked; answered++) {
      term.write(answered < replies.length ? `${replies[answered]}\r` : '\x04');
    }
  });
  const timer = setTimeout(() => term.kill(), 30_000);
  const status = await new Promise<number>((resolve) => {
    term.onExit(({ exitCode }) => resolve(exitCode));
  });
  clearTimeout(timer);
  // The last of the output, and the app opened in the background writing
  // itself down: give them a moment.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const read = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  const opening = /Opening "/.test(out);
  for (let i = 0; opening && i < 40 && !read().some((l) => l.includes('--app=')); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { status, out: out.replace(/\r/g, ''), log: read() };
}

/**
 * A fake system root where Ubuntu's AppArmor restriction is on.
 */
function restrictedSysRoot(dir: string): string {
  const sys = path.join(dir, 'sys-root');
  fs.mkdirSync(path.join(sys, 'proc', 'sys', 'kernel'), { recursive: true });
  fs.mkdirSync(path.join(sys, 'sys', 'module', 'apparmor', 'parameters'), { recursive: true });
  fs.writeFileSync(
    path.join(sys, 'proc', 'sys', 'kernel', 'apparmor_restrict_unprivileged_userns'),
    '1\n',
  );
  fs.writeFileSync(path.join(sys, 'sys', 'module', 'apparmor', 'parameters', 'enabled'), 'Y\n');
  return sys;
}

test(
  'install.sh in a terminal: asks once, installs, offers to open the app by its name',
  { skip: NO_BASH },
  async (t) => {
    const dir = tmp(t);
    const bundle = await extracted(dir, inputs(dir));
    // y = install; Enter = open it.
    const r = await runInstallInTerminal(dir, bundle, [], 'y\n\n');
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /Install "Worm Farm"\? \[y\/N\]/);
    assert.match(r.out, /Open "Worm Farm" now\? \[Y\/n\]/);
    assert.match(r.out, /Opening "Worm Farm"/);
    assert.deepEqual(r.log.slice(1), [
      `core [--install-app] [${path.join(bundle, 'app', 'worm-farm-2.1.0.tweakable-desktop')}] [--personal-confirmed] [--no-launch]`,
      // The name it was installed under, from the core's own line.
      'core [--app=local-abc123]',
    ]);
    assert.equal(r.log[0], 'kit-install 1.3.2 [] tty=no');

    // n = do not open it; --no-launch = do not ask.
    const no = await runInstallInTerminal(dir, bundle, [], 'y\nn\n');
    assert.equal(no.status, 0, no.out);
    assert.doesNotMatch(no.out, /Opening/);
    const quiet = await runInstallInTerminal(dir, bundle, ['--no-launch'], 'y\n');
    assert.equal(quiet.status, 0, quiet.out);
    assert.doesNotMatch(quiet.out, /Open "Worm Farm" now/);
  },
);

test(
  "install.sh in a terminal: Ubuntu's AppArmor question, then the install",
  { skip: NO_BASH },
  async (t) => {
    const dir = tmp(t);
    const bundle = await extracted(dir, inputs(dir));
    const sys = restrictedSysRoot(dir);
    // y = install; Enter = add the profile; n = do not open the app.
    const r = await runInstallInTerminal(dir, bundle, [], 'y\n\nn\n', {
      TWEAKABLE_BUNDLE_SYS_ROOT: sys,
    });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /Add the AppArmor profile now\? \[Y\/n\]/);
    assert.deepEqual(r.log.slice(0, 3), [
      'kit-install 1.3.2 [] tty=no',
      // Its own question, in the terminal.
      'kit-install 1.3.2 [--add-apparmor-profile] tty=yes',
      'kit-install 1.3.2 [] tty=no',
    ]);
    assert.match(r.out, /^Installing Tweakable Desktop 1\.3\.2\.\.\. done\.$/m);
    assert.match(r.out, /^Installing "Worm Farm"\.\.\. done\.$/m);

    // Declined: nothing installed.
    const other = tmp(t);
    const declined = await runInstallInTerminal(
      other,
      await extracted(other, inputs(other)),
      [],
      'y\nn\n',
      {
        TWEAKABLE_BUNDLE_SYS_ROOT: restrictedSysRoot(other),
      },
    );
    assert.equal(declined.status, 1, declined.out);
    assert.equal(
      declined.log.some((l) => l.startsWith('core')),
      false,
    );
  },
);

test('install.sh: a step that fails shows the end of the log', { skip: NO_BASH }, (t) => {
  const dir = tmp(t);
  return extracted(dir, inputs(dir)).then((bundle) => {
    const kit = runInstall(dir, bundle, ['--yes'], { FAKE_KIT_FAIL: '1' });
    assert.equal(kit.status, 1);
    assert.match(kit.out, /^Installing Tweakable Desktop 1\.3\.2\.\.\. failed\.$/m);
    assert.match(kit.out, /Tweakable Desktop could not be installed\. What it said:/);
    assert.match(kit.out, /^ {2}kit: something went wrong$/m);
    assert.match(kit.out, /The whole log: .*install\.log/);
    assert.deepEqual(
      kit.log.filter((line) => line.startsWith('core')),
      [],
    );

    const app = runInstall(dir, bundle, ['--yes'], { FAKE_CORE: 'fail' });
    assert.equal(app.status, 1);
    assert.match(app.out, /^Installing "Worm Farm"\.\.\. failed\.$/m);
    assert.match(app.out, /Install failed: broken file/);
  });
});

test(
  'install.sh: a cancelled replace changes nothing and says so',
  { skip: NO_BASH },
  async (t) => {
    const dir = tmp(t);
    const bundle = await extracted(dir, inputs(dir));
    const r = runInstall(dir, bundle, ['--yes'], { FAKE_CORE: 'cancel' });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^Installing "Worm Farm"\.\.\. not installed\.$/m);
    assert.match(r.out, /Nothing was changed/);
    assert.doesNotMatch(r.out, /is installed, with/);
  },
);

test(
  "install.sh: Ubuntu's AppArmor restriction with no terminal: says how, installs nothing",
  { skip: NO_BASH },
  async (t) => {
    const dir = tmp(t);
    const bundle = await extracted(dir, inputs(dir));
    const sys = restrictedSysRoot(dir);
    const r = runInstall(dir, bundle, ['--yes'], { TWEAKABLE_BUNDLE_SYS_ROOT: sys });
    assert.equal(r.status, 1);
    assert.match(r.out, /one-time AppArmor permission for Tweakable Desktop/);
    assert.match(r.out, /from a terminal/);
    assert.deepEqual(r.log, ['kit-install 1.3.2 [] tty=no']);
    assert.equal(
      fs.existsSync(
        path.join(dir, 'home', 'data', 'tweakable', 'tweakable-desktop', 'cores', '1', 'tweakable'),
      ),
      false,
    );
  },
);
