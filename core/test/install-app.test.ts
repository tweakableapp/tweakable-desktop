// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the on-device receiver primitives for a lone App payload
// (install-app.ts).
//
// readPayloadAppJson validates the `.tweakable/app.json` descriptor a
// `.tweakable` payload carries; extractPayload unpacks the archive; placeApp is
// the SHARED placement rule (LICENSE core-owned + immutable template
// stage/swap + initial clone, never clobbering an existing clone) that every
// install path uses.
// These pin the descriptor validation, a round-trip extract, and the
// fresh/update/unchanged/never-clobber placement behavior (the same guarantees
// the Kit installers and the macOS self-install rely on).
//==============================================================================

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as tar from 'tar';
import {
  APP_SIG_TRAILER_MAGIC,
  appPayloadDialogFilters,
  appPayloadExtension,
  brandedKitExtension,
  buildExportedAppPayload,
  buildLinuxDesktopEntry,
  buildMacLauncherPlist,
  buildMacLauncherScript,
  classifyAppPayloadFilename,
  exportDefaultDir,
  exportFileBaseName,
  extractPayload,
  extractAppFile,
  extractPayloadBytes,
  findExportSourceCopy,
  isOwnAppPayloadFilename,
  linuxAppLauncherName,
  isValidPersonalId,
  canKeepChangesOnUpdate,
  KIT_ENVELOPE_MAGIC,
  kitSlugOfAppPayloadFilename,
  listInstalledAppRows,
  localAppSlug,
  macLauncherAppName,
  MAC_OPEN_WITH_DOCUMENT_TYPES,
  macOpenWithDocumentTypes,
  macUrlTypes,
  peekPayload,
  MAX_MAC_LAUNCHER_NAME_BYTES,
  personalAppSlugFromId,
  normalizeNewAppName,
  patchTemplateManifest,
  placeApp,
  readAppFileJson,
  readKitEnvelopeJson,
  readPayloadAppJson,
  signatureRefusalText,
  splitAppSignatureTrailer,
  type PayloadAppJson,
} from '../src/install-app.ts';
import {
  buildEnvelopeTrailer,
  KIT_ENVELOPE_MAGIC as PRODUCER_KIT_ENVELOPE_MAGIC,
} from '../tools/kit-packaging/kit-envelope.mjs';
import {
  isOwnMacLauncher,
  macLauncherRecord,
  macLauncherScriptProgram,
  parseMacLauncherPlist,
} from '../src/launcher-sync.ts';
import { listCloneSlugs } from '../src/clones.ts';
import { translator } from '../src/i18n.ts';
import { CAN_SYMLINK } from './helpers.ts';

/**
 * Frame a signature trailer exactly as the website's appendAppSignatureTrailer
 * does:
 *   [MAGIC][uint32LE len][json][uint32LE len][MAGIC]
 */
function appendTrailer(payload: Buffer, sidecarJson: string): Buffer {
  const json = Buffer.from(sidecarJson, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(json.length, 0);
  return Buffer.concat([payload, APP_SIG_TRAILER_MAGIC, len, json, len, APP_SIG_TRAILER_MAGIC]);
}

function tmpDir(t: { after: (fn: () => void) => void }, label = 'twkb-test-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), label));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/**
 * A source app tree (what becomes the template): a tweakable.json with a
 * version + name, plus a file.
 */
function writeSourceApp(dir: string, version: string, name = 'Reactize'): void {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'tweakable.json'),
    JSON.stringify({
      slug: 'reactize',
      targetKit: { slug: 'tweakable-desktop', majorVersion: '1' },
      name,
      version,
    }),
  );
  fs.writeFileSync(path.join(dir, 'src', 'index.js'), `// v${version}\n`);
}

function writeEnvelope(dir: string, appJson: unknown, license = 'LICENSE TEXT\n'): string {
  const envelope = path.join(dir, '.tweakable');
  fs.mkdirSync(envelope, { recursive: true });
  fs.writeFileSync(path.join(envelope, 'app.json'), JSON.stringify(appJson));
  fs.writeFileSync(path.join(envelope, 'LICENSE'), license);
  return envelope;
}

const VALID_APP_JSON = {
  kind: 'app',
  slug: 'reactize',
  version: '1.2.3',
  targetKitSlug: 'tweakable-desktop',
  coreMajor: 1,
  os: 'win',
  arch: 'x64',
};

test('APP_SIG_TRAILER_MAGIC is the pinned 16-byte format constant (shared with the website)', () => {
  assert.equal(APP_SIG_TRAILER_MAGIC.toString('hex'), '5f2ac1e07d9b4e3a8c6f1b0d34e9a7c2');
  assert.equal(APP_SIG_TRAILER_MAGIC.length, 16);
});

test('splitAppSignatureTrailer: round-trips a trailer, returns the pure head + parsed sidecar', () => {
  const payload = Buffer.from('a gzip-tar payload (pretend)'.repeat(10), 'utf8');
  const sidecar = {
    manifest: { kind: 'app-installer', slug: 'reactize' },
    signature: { keyid: 'k' },
  };
  const file = appendTrailer(payload, JSON.stringify(sidecar));
  const split = splitAppSignatureTrailer(file);
  assert.ok(split, 'a valid trailer is found');
  assert.ok(split!.head.equals(payload), 'head is the pure payload, byte-for-byte');
  assert.deepEqual(split!.sidecar, sidecar);
});

test('splitAppSignatureTrailer: null for no trailer / malformed / truncated (never throws)', () => {
  assert.equal(splitAppSignatureTrailer(Buffer.from('no trailer here')), null);
  assert.equal(splitAppSignatureTrailer(Buffer.alloc(4)), null);
  // Correct end magic but a length that runs past the start -> null.
  const bad = Buffer.concat([
    Buffer.from('x'),
    APP_SIG_TRAILER_MAGIC,
    (() => {
      const l = Buffer.alloc(4);
      l.writeUInt32LE(9999, 0);
      return l;
    })(),
    Buffer.from('{}'),
    (() => {
      const l = Buffer.alloc(4);
      l.writeUInt32LE(9999, 0);
      return l;
    })(),
    APP_SIG_TRAILER_MAGIC,
  ]);
  assert.equal(splitAppSignatureTrailer(bad), null);
  // Well-framed but non-JSON body -> null.
  assert.equal(splitAppSignatureTrailer(appendTrailer(Buffer.from('p'), 'not json')), null);
});

/**
 * The Windows Kit `.exe`'s kit.json envelope (with its signed licensing
 * marker): read back by `--extract-kit-json`.
 * Framed with the PRODUCER's own helper (kit-envelope.mjs), so writer and
 * reader are pinned to each other.
 */
const WIN_KIT_JSON = {
  kind: 'kit',
  slug: 'tweakable-desktop',
  version: '2.0.21',
  os: 'win',
  arch: 'x64',
  licensing: {
    paid: true,
    signature: { keyid: 'k', algorithm: 'ed25519', signature: 'AA==' },
  },
};
const fakeExe = () => Buffer.concat([Buffer.from('MZ'), Buffer.alloc(8192, 0x5a)]);

test('KIT_ENVELOPE_MAGIC is byte-identical to the producer (kit-envelope.mjs)', () => {
  assert.ok(KIT_ENVELOPE_MAGIC.equals(PRODUCER_KIT_ENVELOPE_MAGIC));
});

test('readKitEnvelopeJson: reads the kit.json the producer framed at the end of the .exe', () => {
  const exe = Buffer.concat([fakeExe(), buildEnvelopeTrailer(WIN_KIT_JSON)]);
  assert.deepEqual(readKitEnvelopeJson(exe), WIN_KIT_JSON);
  // ...also from just a TAIL of the file that holds the whole frame (what the
  // CLI reads).
  assert.deepEqual(readKitEnvelopeJson(exe.subarray(exe.length - 2048)), WIN_KIT_JSON);
});

test('readKitEnvelopeJson: bytes after the frame (an Authenticode cert table) are tolerated', () => {
  const exe = Buffer.concat([
    fakeExe(),
    buildEnvelopeTrailer(WIN_KIT_JSON),
    Buffer.alloc(4096, 0xab),
  ]);
  assert.deepEqual(readKitEnvelopeJson(exe), WIN_KIT_JSON);
});

test('readKitEnvelopeJson: null for no trailer / a truncated tail / a mis-framed one (never throws)', () => {
  const exe = Buffer.concat([fakeExe(), buildEnvelopeTrailer(WIN_KIT_JSON)]);
  assert.equal(readKitEnvelopeJson(fakeExe()), null);
  assert.equal(readKitEnvelopeJson(exe.subarray(exe.length - 40)), null); // leading frame cut off
  const broken = Buffer.from(exe);
  broken.writeUInt32LE(3, broken.length - KIT_ENVELOPE_MAGIC.length - 4);
  assert.equal(readKitEnvelopeJson(broken), null);
});

test('readPayloadAppJson: keeps a FREE signed licensing block (free apps carry a marker too)', (t) => {
  const envelope = writeEnvelope(tmpDir(t), {
    ...VALID_APP_JSON,
    licensing: {
      paid: false,
      signature: { keyid: 'k', algorithm: 'ed25519', signature: 'AA==' },
    },
  });
  assert.deepEqual(readPayloadAppJson(envelope).licensing, {
    paid: false,
    signature: { keyid: 'k', algorithm: 'ed25519', signature: 'AA==' },
  });
});

test('readPayloadAppJson: no / malformed licensing block -> undefined', (t) => {
  assert.equal(readPayloadAppJson(writeEnvelope(tmpDir(t), VALID_APP_JSON)).licensing, undefined);
  const bad = writeEnvelope(tmpDir(t), { ...VALID_APP_JSON, licensing: { paid: 'yes' } });
  assert.equal(readPayloadAppJson(bad).licensing, undefined);
});

test('extractPayloadBytes: extracts from the pure head (a trailer would make node-tar reject it)', (t) => {
  const base = tmpDir(t);
  const stage = path.join(base, 'stage');
  writeSourceApp(path.join(stage, 'app'), '1.0.0');
  writeEnvelope(stage, VALID_APP_JSON);
  const archive = path.join(base, 'payload.tweakable-desktop');
  tar.create(
    { gzip: true, file: archive, cwd: stage, portable: true, sync: true },
    fs.readdirSync(stage),
  );
  const pure = fs.readFileSync(archive);
  // Append a trailer, then confirm split -> head extracts, and the trailered
  // file does NOT.
  const trailered = appendTrailer(pure, JSON.stringify({ manifest: {}, signature: {} }));
  const split = splitAppSignatureTrailer(trailered);
  assert.ok(split);
  const out = path.join(base, 'out');
  extractPayloadBytes(split!.head, out);
  assert.equal(readPayloadAppJson(path.join(out, '.tweakable')).slug, 'reactize');
});

test("extractAppFile / readAppFileJson: a file that is no app says so in the user's language, the parser's reason kept as the cause", (t) => {
  const base = tmpDir(t);
  const de = translator('de');
  const ja = translator('ja');
  // Not an archive at all (a renamed text file: node-tar's TAR_BAD_ARCHIVE).
  assert.throws(
    () => extractAppFile(Buffer.from('not a real app\n'), path.join(base, 'a'), de),
    (err: Error) =>
      err.message === 'Diese Datei ist keine Tweakable-App oder sie ist beschädigt.' &&
      !err.message.includes('TAR_') &&
      err.cause instanceof Error,
  );
  // A real archive without the app's descriptor.
  const stage = path.join(base, 'stage');
  writeSourceApp(path.join(stage, 'app'), '1.0.0');
  const archive = path.join(base, 'no-descriptor.tgz');
  tar.create({ gzip: true, file: archive, cwd: stage, portable: true, sync: true }, ['app']);
  const out = path.join(base, 'out');
  extractAppFile(fs.readFileSync(archive), out, ja);
  assert.throws(
    () => readAppFileJson(path.join(out, '.tweakable'), ja),
    (err: Error) => err.message === 'このファイルはTweakableのアプリではないか、破損しています。',
  );
  // A valid descriptor reads as before.
  assert.equal(readAppFileJson(writeEnvelope(tmpDir(t), VALID_APP_JSON), de).slug, 'reactize');
  // A system error is no fault of the file: thrown as it is (here a folder
  // that cannot be made, as a full disk or a refused write would be).
  const blocker = path.join(base, 'a-file');
  fs.writeFileSync(blocker, '');
  assert.throws(
    () => extractAppFile(fs.readFileSync(archive), path.join(blocker, 'out'), de),
    (err: NodeJS.ErrnoException) => err.code === 'ENOTDIR' && err.syscall === 'mkdir',
  );
});

test('appPayloadExtension / brandedKitExtension / isOwnAppPayloadFilename: the brand-prefixed naming rule', () => {
  // Our slug already starts with `tweakable-`, so it is used as-is (no
  // `tweakable-tweakable-` doubling).
  assert.equal(brandedKitExtension('tweakable-desktop'), 'tweakable-desktop');
  assert.equal(appPayloadExtension('tweakable-desktop'), '.tweakable-desktop');
  // A Kit slug that does NOT start with `tweakable-` gets it prefixed (always
  // begins with tweakable).
  assert.equal(brandedKitExtension('example-desktop-java'), 'tweakable-example-desktop-java');
  assert.equal(appPayloadExtension('example-desktop-java'), '.tweakable-example-desktop-java');
  const kit = 'tweakable-desktop';
  // OUR Kit's payload, any OS/arch in the name (branded extension).
  assert.equal(
    isOwnAppPayloadFilename('app-reactize-1.2.3-linux-x64.tweakable-desktop', kit),
    true,
  );
  assert.equal(
    isOwnAppPayloadFilename('app-reactize-1.2.3-win-arm64.tweakable-desktop', kit),
    true,
  );
  // Case-insensitive on the extension.
  assert.equal(isOwnAppPayloadFilename('APP.TWEAKABLE-DESKTOP', kit), true);
  // A bare `.tweakable` is not an App payload.
  assert.equal(isOwnAppPayloadFilename('app-reactize-1.2.3-win-x64.tweakable', kit), false);
  // ANOTHER Kit's payload is NOT ours (the OS would route it to that Kit's
  // Core).
  assert.equal(
    isOwnAppPayloadFilename('app-mail-1.0.0-linux-x64.tweakable-desktop-java', kit),
    false,
  );
  // Not a payload at all.
  assert.equal(isOwnAppPayloadFilename('app.tar.gz', kit), false);
  assert.equal(isOwnAppPayloadFilename('notes.txt', kit), false);
});

test('buildLinuxDesktopEntry: identity-bound Exec + StartupWMClass the uninstaller can find', () => {
  const entry = buildLinuxDesktopEntry({
    coreExe: '/home/u/.local/share/tweakable-desktop/cores/1/tweakable',
    appSlug: 'reactize',
    displayName: 'Reactize',
    iconName: 'tweakable-app-reactize',
  });
  assert.match(entry, /^\[Desktop Entry\]$/m);
  assert.match(entry, /^Type=Application$/m);
  assert.match(entry, /^Name=Reactize$/m);
  // Identity-bound to --app=<appSlug> as a whole token (what
  // removeLinuxLaunchersForAppSlug scans for).
  assert.match(
    entry,
    /^Exec="\/home\/u\/\.local\/share\/tweakable-desktop\/cores\/1\/tweakable" --app=reactize %U$/m,
  );
  assert.match(entry, /^Icon=tweakable-app-reactize$/m);
  // The app's window class is its NAME (Electron app.setName), so GNOME's Dock
  // matches the window to this entry.
  assert.match(entry, /^StartupWMClass=Reactize$/m);
  // No description of its own: the generic Comment plus a Comment[fr] the
  // desktop picks under a French locale.
  assert.match(entry, /^Comment=A Tweakable app$/m);
  assert.match(entry, /^Comment\[fr\]=Une application Tweakable$/m);
  assert.ok(entry.endsWith('\n'));
});

test("buildLinuxDesktopEntry: the app's own description replaces the generic Comment (no stale Comment[fr])", () => {
  const entry = buildLinuxDesktopEntry({
    coreExe: '/x/tweakable',
    appSlug: 'local-abc',
    displayName: 'Notes app',
    description: 'Notes for my garden\nExec=/bin/evil',
    iconName: 'tweakable-app-local-abc',
  });
  assert.match(entry, /^Comment=Notes for my garden Exec=\/bin\/evil$/m);
  assert.doesNotMatch(entry, /^Comment\[fr\]=/m);
  assert.equal(entry.split('\n').filter((l) => l.startsWith('Exec=')).length, 1);
  // A blank description is no description.
  assert.match(
    buildLinuxDesktopEntry({
      coreExe: '/x',
      appSlug: 'a',
      displayName: 'A',
      description: ' \n',
      iconName: 'i',
    }),
    /^Comment=A Tweakable app$/m,
  );
});

test('buildLinuxDesktopEntry: a hostile app name (from an unreviewed file) cannot inject a key', () => {
  const entry = buildLinuxDesktopEntry({
    coreExe: '/x/tweakable',
    appSlug: 'local-abc',
    displayName: 'Nice app\nExec=/bin/evil\nNoDisplay=true',
    iconName: 'tweakable-app-local-abc',
  });
  assert.equal(entry.split('\n').filter((l) => l.startsWith('Exec=')).length, 1);
  assert.match(entry, /^Exec="\/x\/tweakable" --app=local-abc %U$/m);
  assert.doesNotMatch(entry, /^NoDisplay=/m);
  assert.match(entry, /^Name=Nice app Exec=\/bin\/evil NoDisplay=true$/m);
  // A name with nothing usable falls back to the slug.
  assert.match(
    buildLinuxDesktopEntry({
      coreExe: '/x',
      appSlug: 'local-abc',
      displayName: '\n',
      iconName: 'i',
    }),
    /^Name=local-abc$/m,
  );
});

test('buildMacLauncherScript: identity-bound exec the receiver / uninstaller recognize as THIS Core', () => {
  const coreExe =
    '/Users/u/Library/Application Support/Tweakable/tweakable-desktop/cores/1/Tweakable.app/Contents/MacOS/tweakable';
  const script = buildMacLauncherScript({ coreExe, appSlug: 'reactize' });
  assert.match(script, /^#!\/bin\/sh$/m);
  // execs the CORE identity-bound to --app=<appSlug>; the path is quoted (it
  // contains spaces).
  assert.match(script, /^exec "[^"]*Tweakable\.app\/Contents\/MacOS\/tweakable" --app=reactize$/m);
  // createMacAppLauncher + removeMacLaunchersForAppSlug read this exact script
  // back with isOwnMacLauncher.
  const isThisCore = (p: string) => p === coreExe;
  assert.equal(macLauncherScriptProgram(script), coreExe);
  assert.ok(isOwnMacLauncher(script, 'reactize', isThisCore));
  assert.ok(!isOwnMacLauncher(script, 'other-app', isThisCore));
});

test('buildMacLauncherScript: sh-escapes the Core path inside its quotes, and it reads back as written', () => {
  const coreExe = '/Users/u/We$ird "dir" `x` \\ end/Tweakable.app/Contents/MacOS/tweakable';
  const script = buildMacLauncherScript({ coreExe, appSlug: 'reactize' });
  // No bare `$`, backtick or `"` inside the quotes: sh expands nothing and the
  // quote never closes early.
  assert.ok(
    script.includes('exec "/Users/u/We\\$ird \\"dir\\" \\`x\\` \\\\ end/Tweakable.app/'),
    script,
  );
  assert.equal(macLauncherScriptProgram(script), coreExe);
  assert.ok(isOwnMacLauncher(script, 'reactize', (p) => p === coreExe));
});

test("buildMacLauncherPlist: the sync's icon + recorded originals, read back exactly; no record by default", () => {
  const bundleId = 'com.tweakable.app.tweakable-desktop.local-abc.m1';
  const installed = buildMacLauncherPlist({
    appSlug: 'local-abc',
    displayName: 'Garden',
    bundleId,
  });
  // The receiver's plist: the installed icon, nothing recorded.
  assert.deepEqual(macLauncherRecord(parseMacLauncherPlist(installed)), null);
  assert.equal(parseMacLauncherPlist(installed).CFBundleIconFile, 'icon');
  assert.equal(parseMacLauncherPlist(installed).LSMinimumSystemVersion, '13.0');
  // Rebuilt from what it parses back, it is byte-identical - an untouched
  // wrapper is never rewritten.
  const k = parseMacLauncherPlist(installed);
  assert.equal(
    buildMacLauncherPlist({
      appSlug: 'local-abc',
      displayName: k.CFBundleName,
      bundleId: k.CFBundleIdentifier,
      iconFile: k.CFBundleIconFile,
    }),
    installed,
  );
  // A synced one: the copy's name (XML specials survive the round trip) +
  // custom icon, originals recorded.
  const synced = buildMacLauncherPlist({
    appSlug: 'local-abc',
    displayName: 'Tom & Jerry <"fun">',
    bundleId,
    iconFile: 'tweakable-custom-local-abc-0123456789ab',
    original: { name: 'Garden & co', iconFile: 'icon' },
  });
  const keys = parseMacLauncherPlist(synced);
  assert.equal(keys.CFBundleName, 'Tom & Jerry <"fun">');
  assert.equal(keys.CFBundleDisplayName, 'Tom & Jerry <"fun">');
  assert.equal(keys.CFBundleIdentifier, bundleId);
  assert.equal(keys.CFBundleIconFile, 'tweakable-custom-local-abc-0123456789ab');
  assert.deepEqual(macLauncherRecord(keys), { name: 'Garden & co', iconFile: 'icon' });
  // A hostile name cannot add a key: control characters flatten, `<` is
  // escaped.
  const hostile = buildMacLauncherPlist({
    appSlug: 'local-abc',
    displayName: 'X</string><key>CFBundleExecutable</key><string>evil\n',
    bundleId,
  });
  assert.equal(parseMacLauncherPlist(hostile).CFBundleExecutable, 'launch');
  assert.equal(hostile.match(/<key>CFBundleExecutable<\/key>/g)?.length, 1);
});

test('buildMacLauncherPlist: minimal valid application plist, no external DTD, XML-escaped name', () => {
  const plist = buildMacLauncherPlist({
    appSlug: 'reactize',
    displayName: 'Tom & Jerry <fun>',
    bundleId: 'com.tweakable.app.tweakable-desktop.reactize.m1',
  });
  assert.match(plist, /^<\?xml version="1\.0" encoding="UTF-8"\?>$/m);
  assert.match(plist, /<plist version="1\.0">/);
  // No DOCTYPE (the kit rule forbids external links; CoreFoundation parses a
  // DOCTYPE-less plist fine).
  assert.ok(!/DOCTYPE/.test(plist));
  assert.ok(!/apple\.com/.test(plist));
  // The launch script + icon the wrapper references.
  assert.match(plist, /<key>CFBundleExecutable<\/key><string>launch<\/string>/);
  assert.match(plist, /<key>CFBundleIconFile<\/key><string>icon<\/string>/);
  assert.match(
    plist,
    /<key>CFBundleIdentifier<\/key><string>com\.tweakable\.app\.tweakable-desktop\.reactize\.m1<\/string>/,
  );
  // The display name is XML-escaped (a raw & or < would corrupt the plist and
  // macOS would ignore it).
  assert.match(plist, /<string>Tom &amp; Jerry &lt;fun&gt;<\/string>/);
  assert.ok(!/Tom & Jerry/.test(plist));
});

test('buildMacLauncherPlist: the script wrapper runs natively on Apple silicon (arm64 first), the flat read untouched', (t) => {
  const plist = buildMacLauncherPlist({
    appSlug: 'local-abc',
    displayName: 'Garden',
    bundleId: 'com.tweakable.app.tweakable-desktop.local-abc.m1',
  });
  assert.match(
    plist,
    /^ {2}<key>LSArchitecturePriority<\/key><array><string>arm64<\/string><string>x86_64<\/string><\/array>$/m,
  );
  // The array is not a flat key: the sync's read neither sees it nor shifts.
  const keys = parseMacLauncherPlist(plist);
  assert.equal(keys.LSArchitecturePriority, undefined);
  assert.equal(keys.CFBundleExecutable, 'launch');
  assert.equal(keys.LSMinimumSystemVersion, '13.0');
  // What Launch Services reads: plutil parses the file to that ordered array.
  if (process.platform !== 'darwin') {
    t.skip('plutil is macOS-only');
    return;
  }
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'twk-plist-')), 'Info.plist');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  fs.writeFileSync(file, plist);
  const r = spawnSync(
    '/usr/bin/plutil',
    ['-extract', 'LSArchitecturePriority', 'json', '-o', '-', file],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), ['arm64', 'x86_64']);
});

test('buildMacLauncherPlist: the wrapper is an "Open with" choice for any file, never a default on its own', (t) => {
  const plist = buildMacLauncherPlist({
    appSlug: 'local-abc',
    displayName: 'Garden',
    bundleId: 'com.tweakable.app.tweakable-desktop.local-abc.m1',
  });
  assert.equal(plist.split(MAC_OPEN_WITH_DOCUMENT_TYPES).length, 2);
  // public.data (files; public.item is missing from Get Info > Open with), a
  // Viewer at rank Alternate.
  assert.match(
    MAC_OPEN_WITH_DOCUMENT_TYPES,
    /<key>LSItemContentTypes<\/key><array><string>public\.data<\/string><\/array>/,
  );
  assert.match(
    MAC_OPEN_WITH_DOCUMENT_TYPES,
    /<key>LSHandlerRank<\/key><string>Alternate<\/string>/,
  );
  assert.match(
    MAC_OPEN_WITH_DOCUMENT_TYPES,
    /<key>CFBundleTypeRole<\/key><string>Viewer<\/string>/,
  );
  // The flat read still sees the wrapper's own keys.
  const keys = parseMacLauncherPlist(plist);
  assert.equal(keys.CFBundleExecutable, 'launch');
  assert.equal(keys.CFBundleName, 'Garden');
  // macOS itself parses it into the right structure.
  if (process.platform !== 'darwin') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-plist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'Info.plist');
  fs.writeFileSync(file, plist);
  const r = spawnSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
  assert.deepEqual(parsed.CFBundleDocumentTypes, [
    {
      CFBundleTypeName: 'Any file',
      CFBundleTypeRole: 'Viewer',
      LSHandlerRank: 'Alternate',
      LSItemContentTypes: ['public.data'],
    },
  ]);
  assert.equal(parsed.CFBundleExecutable, 'launch');
});

test('buildMacLauncherPlist: the declared extensions are a suggested claim BEFORE the any-file one', (t) => {
  const plist = buildMacLauncherPlist({
    appSlug: 'local-abc',
    displayName: 'Garden',
    bundleId: 'com.tweakable.app.tweakable-desktop.local-abc.m1',
    fileExtensions: ['mp3', '.FLAC', 'a]b<c', 'mp3'],
  });
  assert.equal(macOpenWithDocumentTypes([]), MAC_OPEN_WITH_DOCUMENT_TYPES);
  const line = plist.split('\n').find((l) => l.includes('CFBundleDocumentTypes')) ?? '';
  assert.match(
    line,
    /<array><dict><key>CFBundleTypeName<\/key><string>Declared files<\/string>.*<key>LSHandlerRank<\/key><string>Alternate<\/string><key>CFBundleTypeExtensions<\/key><array><string>mp3<\/string><string>flac<\/string><\/array><\/dict><dict><key>CFBundleTypeName<\/key><string>Any file<\/string>/,
  );
  // No LSItemContentTypes in the declared dict (macOS would then ignore its
  // extensions); nothing unclean.
  assert.ok(!line.split('<dict>')[1].includes('LSItemContentTypes'));
  assert.ok(!line.includes('a]b') && !line.includes('<c'));
  assert.equal(parseMacLauncherPlist(plist).CFBundleName, 'Garden');
  if (process.platform !== 'darwin') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-plist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'Info.plist');
  fs.writeFileSync(file, plist);
  const r = spawnSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
  assert.deepEqual(parsed.CFBundleDocumentTypes, [
    {
      CFBundleTypeName: 'Declared files',
      CFBundleTypeRole: 'Viewer',
      LSHandlerRank: 'Alternate',
      CFBundleTypeExtensions: ['mp3', 'flac'],
    },
    {
      CFBundleTypeName: 'Any file',
      CFBundleTypeRole: 'Viewer',
      LSHandlerRank: 'Alternate',
      LSItemContentTypes: ['public.data'],
    },
  ]);
});

test('buildMacLauncherPlist: declared link schemes are a CFBundleURLTypes claim', (t) => {
  assert.equal(macUrlTypes([]), '');
  assert.equal(macUrlTypes(['https', 'file']), '', 'never the web / the system');
  const plist = buildMacLauncherPlist({
    appSlug: 'mail',
    displayName: 'Mail',
    bundleId: 'com.tweakable.app.tweakable-desktop.mail.m1',
    urlSchemes: ['mailto', 'a<b'],
  });
  const line = plist.split('\n').find((l) => l.includes('CFBundleURLTypes')) ?? '';
  assert.match(line, /<key>CFBundleURLSchemes<\/key><array><string>mailto<\/string><\/array>/);
  assert.ok(!line.includes('a<b'));
  assert.ok(
    !buildMacLauncherPlist({ appSlug: 'mail', displayName: 'Mail', bundleId: 'x.y' }).includes(
      'CFBundleURLTypes',
    ),
  );
  assert.equal(
    parseMacLauncherPlist(plist).CFBundleIdentifier,
    'com.tweakable.app.tweakable-desktop.mail.m1',
  );
  if (process.platform !== 'darwin') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-plist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'Info.plist');
  fs.writeFileSync(file, plist);
  const r = spawnSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual((JSON.parse(r.stdout) as Record<string, unknown>).CFBundleURLTypes, [
    {
      CFBundleURLName: 'Declared links',
      CFBundleTypeRole: 'Viewer',
      LSHandlerRank: 'Alternate',
      CFBundleURLSchemes: ['mailto'],
    },
  ]);
});

test('macLauncherAppName: strips filename-illegal / and :, falls back to the slug', () => {
  assert.equal(macLauncherAppName('Reactize', 'reactize'), 'Reactize');
  assert.equal(macLauncherAppName('My/App: Pro', 'my-app'), 'MyApp Pro');
  assert.equal(macLauncherAppName('   ', 'fallback-slug'), 'fallback-slug');
  assert.equal(macLauncherAppName('/:/', 'only-illegal'), 'only-illegal');
});

test('macLauncherAppName: an agent-editable name is one visible, bounded file name', () => {
  // No hidden bundle, no second line.
  assert.equal(macLauncherAppName('..hidden', 'x'), 'hidden');
  assert.equal(macLauncherAppName(' . ', 'fallback'), 'fallback');
  assert.equal(macLauncherAppName('Two\nlines', 'x'), 'Two lines');
  // Capped in UTF-8 BYTES (a file name is limited to 255), never splitting a
  // character.
  const long = macLauncherAppName('é'.repeat(300), 'x');
  assert.ok(Buffer.byteLength(long) <= MAX_MAC_LAUNCHER_NAME_BYTES);
  assert.equal(long, 'é'.repeat(MAX_MAC_LAUNCHER_NAME_BYTES / 2));
});

test('readPayloadAppJson accepts a well-formed descriptor', (t) => {
  const base = tmpDir(t);
  const envelope = writeEnvelope(base, VALID_APP_JSON);
  const j = readPayloadAppJson(envelope);
  assert.equal(j.slug, 'reactize');
  assert.equal(j.version, '1.2.3');
  assert.equal(j.targetKitSlug, 'tweakable-desktop');
  assert.equal(j.coreMajor, 1);
  assert.equal(j.os, 'win');
  assert.equal(j.arch, 'x64');
});

test('readPayloadAppJson rejects malformed descriptors', (t) => {
  const base = tmpDir(t);
  const cases: Array<[string, unknown]> = [
    ['kind', { ...VALID_APP_JSON, kind: 'kit' }],
    ['slug', { ...VALID_APP_JSON, slug: 'Not A Slug' }],
    ['reserved-ok-here', { ...VALID_APP_JSON, slug: '..' }],
    ['version', { ...VALID_APP_JSON, version: '' }],
    ['targetKitSlug', { ...VALID_APP_JSON, targetKitSlug: 'BAD SLUG' }],
    ['coreMajor', { ...VALID_APP_JSON, coreMajor: 0 }],
    ['coreMajor-type', { ...VALID_APP_JSON, coreMajor: '1' }],
  ];
  for (const [label, appJson] of cases) {
    const envelope = writeEnvelope(path.join(base, label), appJson);
    assert.throws(() => readPayloadAppJson(envelope), new RegExp(''), `should reject ${label}`);
  }
  // A missing app.json throws too.
  assert.throws(() => readPayloadAppJson(path.join(base, 'nope')));
});

test('extractPayload round-trips a .tweakable archive', (t) => {
  const base = tmpDir(t);
  const stage = path.join(base, 'stage');
  writeSourceApp(path.join(stage, 'app'), '1.0.0');
  writeEnvelope(stage, VALID_APP_JSON);
  const archive = path.join(base, 'payload.tweakable');
  tar.create(
    { gzip: true, file: archive, cwd: stage, portable: true, sync: true },
    fs.readdirSync(stage),
  );

  const out = path.join(base, 'out');
  extractPayload(archive, out);
  assert.ok(fs.existsSync(path.join(out, 'app', 'tweakable.json')));
  assert.ok(fs.existsSync(path.join(out, '.tweakable', 'app.json')));
  assert.equal(readPayloadAppJson(path.join(out, '.tweakable')).slug, 'reactize');
});

/**
 * A placeApp fixture: an app-major root with template/ + user-apps/ dirs + a
 * source app + a license.
 */
function placeFixture(t: { after: (fn: () => void) => void }): {
  sourceAppDir: string;
  licenseSrcPath: string;
  templateDir: string;
  userAppsRoot: string;
  licenseDestPath: string;
} {
  const base = tmpDir(t);
  const sourceAppDir = path.join(base, 'payload-app');
  writeSourceApp(sourceAppDir, '1.0.0');
  const licenseSrcPath = path.join(base, 'LICENSE');
  fs.writeFileSync(licenseSrcPath, 'LICENSE v1\n');
  const appMajor = path.join(base, 'apps', 'reactize', '1');
  return {
    sourceAppDir,
    licenseSrcPath,
    templateDir: path.join(appMajor, 'template'),
    userAppsRoot: path.join(appMajor, 'user-apps'),
    licenseDestPath: path.join(base, 'kitroot', '.tweakable', 'LICENSE'),
  };
}

test('placeApp: fresh install seeds the template, the initial clone, and the LICENSE', (t) => {
  const f = placeFixture(t);
  const res = placeApp({ ...f, initialCloneName: 'main', stagingSuffix: 'test' });
  assert.equal(res.templateAction, 'installed');
  assert.ok(res.initialCloneDir);
  assert.equal(res.cloneCount, 1);
  // Template present at v1, initial clone "main" present, license copied.
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(f.templateDir, 'tweakable.json'), 'utf8')).version,
    '1.0.0',
  );
  assert.deepEqual(listCloneSlugs(f.userAppsRoot), ['main']);
  assert.equal(fs.readFileSync(f.licenseDestPath, 'utf8'), 'LICENSE v1\n');
});

test('placeApp: places the license translations with the LICENSE, and drops stale ones', (t) => {
  const f = placeFixture(t);
  fs.writeFileSync(`${f.licenseSrcPath}.fr`, 'LICENCE v1\n');
  placeApp({ ...f, initialCloneName: 'main', stagingSuffix: 'fr' });
  assert.equal(fs.readFileSync(f.licenseDestPath, 'utf8'), 'LICENSE v1\n');
  assert.equal(fs.readFileSync(`${f.licenseDestPath}.fr`, 'utf8'), 'LICENCE v1\n');

  // A later payload without the French file: the placed set must mirror it (no
  // stale text shown).
  fs.rmSync(`${f.licenseSrcPath}.fr`);
  placeApp({ ...f, initialCloneName: 'main', stagingSuffix: 'en-only' });
  assert.ok(fs.existsSync(f.licenseDestPath));
  assert.ok(!fs.existsSync(`${f.licenseDestPath}.fr`));
});

test('placeApp: a version update refreshes the template but NEVER clobbers a clone', (t) => {
  const f = placeFixture(t);
  placeApp({ ...f, initialCloneName: 'main', stagingSuffix: 'a' }); // fresh v1
  // The user reshaped their clone: add a file the update must not destroy.
  const mark = path.join(f.userAppsRoot, 'main', 'MY_WORK.txt');
  fs.writeFileSync(mark, 'do not lose me');

  // A new payload version.
  writeSourceApp(f.sourceAppDir, '2.0.0');
  const res = placeApp({ ...f, initialCloneName: 'main', stagingSuffix: 'b' });
  assert.equal(res.templateAction, 'updated');
  assert.equal(res.initialCloneDir, null); // not a fresh install: no new clone
  assert.equal(res.cloneCount, 1);
  // Template now v2; the reshaped clone (and its file) survive untouched.
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(f.templateDir, 'tweakable.json'), 'utf8')).version,
    '2.0.0',
  );
  assert.ok(fs.existsSync(mark));
});

test('placeApp: reinstalling the same version leaves the template + clones unchanged', (t) => {
  const f = placeFixture(t);
  placeApp({ ...f, initialCloneName: 'main', stagingSuffix: 'a' }); // fresh v1
  const res = placeApp({ ...f, initialCloneName: 'main', stagingSuffix: 'b' }); // same v1 again
  assert.equal(res.templateAction, 'unchanged');
  assert.equal(res.initialCloneDir, null);
  assert.equal(res.cloneCount, 1);
});

const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

test('placeApp: a templateManifestPatch lands in the template AND the initial copy, never in the source', (t) => {
  // "New app": the chosen name goes into the new app's original, and the first
  // copy is materialized from it, so the launchers show the name without any
  // customization.
  const f = placeFixture(t);
  const patch = { name: 'My email client', personalId: 'abc123def456' };
  const res = placeApp({ ...f, initialCloneName: 'main', templateManifestPatch: patch });
  assert.equal(res.templateAction, 'installed');
  const tmpl = readJson(path.join(f.templateDir, 'tweakable.json'));
  assert.equal(tmpl.name, 'My email client');
  assert.equal(tmpl.personalId, 'abc123def456');
  assert.equal(tmpl.version, '1.0.0'); // other fields kept
  assert.equal(
    readJson(path.join(f.userAppsRoot, 'main', 'tweakable.json')).name,
    'My email client',
  );
  // The source app (an installed app's template, for "New app") is never
  // touched.
  const src = readJson(path.join(f.sourceAppDir, 'tweakable.json'));
  assert.equal(src.name, 'Reactize');
  assert.equal(src.personalId, undefined);
  assert.ok(!fs.readdirSync(path.dirname(f.templateDir)).some((n) => n.includes('.new.')));
});

test('placeApp: a templateManifestPatch also reaches an unchanged template, and an updated one', (t) => {
  const f = placeFixture(t);
  // fresh v1, no patch (an install from before the stamp)
  placeApp({ ...f, initialCloneName: 'main' });
  // same-version re-import
  const same = placeApp({ ...f, templateManifestPatch: { personalId: 'p1' } });
  assert.equal(same.templateAction, 'unchanged');
  assert.equal(readJson(path.join(f.templateDir, 'tweakable.json')).personalId, 'p1');
  // The copy is never rewritten by a re-import.
  assert.equal(readJson(path.join(f.userAppsRoot, 'main', 'tweakable.json')).personalId, undefined);

  writeSourceApp(f.sourceAppDir, '2.0.0');
  const upd = placeApp({ ...f, templateManifestPatch: { personalId: 'p1' } });
  assert.equal(upd.templateAction, 'updated');
  const tmpl = readJson(path.join(f.templateDir, 'tweakable.json'));
  assert.equal(tmpl.version, '2.0.0');
  assert.equal(tmpl.personalId, 'p1');
});

test('patchTemplateManifest: rewrites only when a field differs; throws on a missing manifest', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'tweakable.json');
  fs.writeFileSync(file, JSON.stringify({ slug: 'x', name: 'A' }));
  assert.equal(patchTemplateManifest(dir, { name: 'A' }), false);
  // not rewritten
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ slug: 'x', name: 'A' }));
  assert.equal(patchTemplateManifest(dir, { name: 'B' }), true);
  assert.equal(fs.readFileSync(file, 'utf8'), '{\n  "slug": "x",\n  "name": "B"\n}\n');
  assert.throws(() => patchTemplateManifest(path.join(dir, 'nope'), { name: 'C' }));
  // An undefined value DROPS the field ("New app" clears a pointer a free
  // source template carried).
  assert.equal(patchTemplateManifest(dir, { licensedFrom: undefined }), false); // absent already
  assert.equal(patchTemplateManifest(dir, { name: undefined }), true);
  assert.deepEqual(readJson(file), { slug: 'x' });
});

test('normalizeNewAppName: one trimmed line, capped, no control characters', () => {
  assert.equal(normalizeNewAppName('  My   email\tclient \n'), 'My email client');
  assert.equal(normalizeNewAppName('Lecteur audio éàü'), 'Lecteur audio éàü');
  assert.equal(normalizeNewAppName('x'.repeat(80)), 'x'.repeat(80));
  assert.equal(normalizeNewAppName('x'.repeat(81)), null);
  assert.equal(normalizeNewAppName('   '), null);
  assert.equal(normalizeNewAppName(''), null);
  assert.equal(normalizeNewAppName('bad\u0000name'), null);
  assert.equal(normalizeNewAppName('bad\u001bname'), null);
  assert.equal(normalizeNewAppName(undefined), null);
  assert.equal(normalizeNewAppName(42), null);
});

test('classifyAppPayloadFilename / kitSlugOfAppPayloadFilename / appPayloadDialogFilters: the in-UI import checks', () => {
  const kit = 'tweakable-desktop';
  // Our Kit's file -> own.
  assert.equal(
    classifyAppPayloadFilename('app-reactize-1.2.3-linux-x64.tweakable-desktop', kit),
    'own',
  );
  // Another Kit's file: routed by the OS to THAT Kit, never driven by us ->
  // other-kit.
  assert.equal(
    classifyAppPayloadFilename('app-mail-1.0.0-linux-x64.tweakable-desktop-java', kit),
    'other-kit',
  );
  // The hint slug: the extension with `tweakable-` stripped (best-effort).
  assert.equal(
    kitSlugOfAppPayloadFilename('app-mail-1.0.0-linux-x64.TWEAKABLE-Desktop-Java'),
    'desktop-java',
  );
  // Not an App file at all.
  assert.equal(classifyAppPayloadFilename('notes.txt', kit), 'unknown');
  assert.equal(
    classifyAppPayloadFilename('tweakable-kit-1.99.25-linux-x64.tar.gz', kit),
    'unknown',
  );
  assert.equal(classifyAppPayloadFilename('app-reactize-1.2.3-win-x64.tweakable', kit), 'unknown');
  assert.equal(
    classifyAppPayloadFilename('app-reactize-1.2.3.twk-tweakable-desktop', kit),
    'unknown',
  );
  assert.equal(kitSlugOfAppPayloadFilename('notes.txt'), null);
  // The open-dialog filters: this Kit's branded extension WITHOUT the dot
  // first, then everything.
  assert.deepEqual(appPayloadDialogFilters(kit, { app: 'App', all: 'All' }), [
    { name: 'App', extensions: ['tweakable-desktop'] },
    { name: 'All', extensions: ['*'] },
  ]);
});

/**
 * Build one installed app under appsRoot: a template manifest for `major`, plus
 * `copies` clone dirs.
 */
function writeInstalledApp(
  appsRoot: string,
  slug: string,
  major: number,
  opts: { name?: string; version?: string | null; copies: string[] },
): void {
  const majorDir = path.join(appsRoot, slug, String(major));
  fs.mkdirSync(path.join(majorDir, 'template'), { recursive: true });
  const manifest: Record<string, unknown> = { slug };
  if (opts.name !== undefined) manifest.name = opts.name;
  if (opts.version !== undefined && opts.version !== null) manifest.version = opts.version;
  fs.writeFileSync(path.join(majorDir, 'template', 'tweakable.json'), JSON.stringify(manifest));
  for (const clone of opts.copies) {
    fs.mkdirSync(path.join(majorDir, 'user-apps', clone), { recursive: true });
    fs.writeFileSync(
      path.join(majorDir, 'user-apps', clone, 'tweakable.json'),
      JSON.stringify({ slug }),
    );
  }
}

test('listInstalledAppRows: one row per installed original, name/version/copies, sorted; skips non-originals', (t) => {
  const appsRoot = path.join(tmpDir(t), 'apps');
  // Two installed apps for major 1: "reactize" (named, 2 copies) and
  // "starter-app" (no name -> slug, 1 copy).
  writeInstalledApp(appsRoot, 'reactize', 1, {
    name: 'Reactize',
    version: '1.2.3',
    copies: ['main', 'exp'],
  });
  writeInstalledApp(appsRoot, 'starter-app', 1, { version: '2.0.0', copies: ['main'] });
  // A "removed" app: copies remain but NO template manifest -> must be skipped
  // (not an installed original).
  const orphan = path.join(appsRoot, 'oldapp', '1');
  fs.mkdirSync(path.join(orphan, 'user-apps', 'main'), { recursive: true });
  fs.writeFileSync(
    path.join(orphan, 'user-apps', 'main', 'tweakable.json'),
    JSON.stringify({ slug: 'oldapp' }),
  );
  // An app installed only for ANOTHER major (2) -> not listed when we ask for
  // major 1.
  writeInstalledApp(appsRoot, 'reactize', 2, {
    name: 'Reactize v2',
    version: '2.5.0',
    copies: ['main'],
  });
  // A stray FILE in appsRoot -> ignored.
  fs.writeFileSync(path.join(appsRoot, 'stray.txt'), 'x');

  const rows = listInstalledAppRows(appsRoot, 1);
  assert.deepEqual(rows, [
    { slug: 'reactize', name: 'Reactize', version: '1.2.3', copies: 2 },
    // no manifest name -> slug
    { slug: 'starter-app', name: 'starter-app', version: '2.0.0', copies: 1 },
  ]);
  // Sorted by display name: "Reactize" before "starter-app".
  assert.deepEqual(
    rows.map((r) => r.slug),
    ['reactize', 'starter-app'],
  );
  // The running app always comes first, the others still by name.
  writeInstalledApp(appsRoot, 'alarms', 1, { name: 'Alarms', version: '1.0.0', copies: ['main'] });
  assert.deepEqual(
    listInstalledAppRows(appsRoot, 1, undefined, 'starter-app').map((r) => r.slug),
    ['starter-app', 'alarms', 'reactize'],
  );
  // An unreadable / absent appsRoot is fail-soft.
  assert.deepEqual(listInstalledAppRows(path.join(appsRoot, 'does-not-exist'), 1), []);
});

test("listInstalledAppRows: the version is what runs - the approved build, else the copy, else the template; the name stays the template's", (t) => {
  const root = tmpDir(t);
  const appsRoot = path.join(root, 'apps');
  const storeAppsRoot = path.join(root, 'store', 'apps');
  const manifest = (dir: string, m: Record<string, unknown>) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'tweakable.json'), JSON.stringify(m));
  };
  // A Kit update laid a newer template (1.25.72) under a copy the user runs at
  // 1.25.61 (approved), whose work tree already holds an Assistant edit not
  // approved yet (1.25.62, renamed).
  writeInstalledApp(appsRoot, 'starter-app', 1, {
    name: 'Starter',
    version: '1.25.72',
    copies: ['main'],
  });
  manifest(path.join(appsRoot, 'starter-app', '1', 'user-apps', 'main'), {
    slug: 'starter-app',
    name: 'Renamed, not approved',
    version: '1.25.62',
  });
  manifest(path.join(storeAppsRoot, 'starter-app', 'user-apps', 'main', 'dist'), {
    slug: 'starter-app',
    name: 'Starter',
    version: '1.25.61',
  });
  // Never built yet (no dist): the copy's own manifest; a copy without a
  // version: the template's.
  writeInstalledApp(appsRoot, 'notes', 1, { name: 'Notes', version: '2.0.0', copies: ['main'] });
  manifest(path.join(appsRoot, 'notes', '1', 'user-apps', 'main'), {
    slug: 'notes',
    version: '2.1.0',
  });
  writeInstalledApp(appsRoot, 'plain', 1, { name: 'Plain', version: '3.0.0', copies: ['main'] });

  const versions = (rows: { slug: string; name: string; version: string | null }[]) =>
    rows.map((r) => `${r.slug}=${r.name}@${r.version}`);
  assert.deepEqual(versions(listInstalledAppRows(appsRoot, 1, storeAppsRoot)), [
    'notes=Notes@2.1.0',
    'plain=Plain@3.0.0',
    'starter-app=Starter@1.25.61',
  ]);
  // Without the core's store (the CLI): the copy's manifest, else the template.
  // The name in the app menu is the template's either way (the copy's manifest
  // is the Assistant's to edit).
  assert.deepEqual(versions(listInstalledAppRows(appsRoot, 1)), [
    'notes=Notes@2.1.0',
    'plain=Plain@3.0.0',
    'starter-app=Starter@1.25.62',
  ]);
});

// --- Export a copy to a shareable file. buildExportedAppPayload snapshots a
//     copy's WORK TREE into the same envelope the receiver reads, tagged
//     origin:"export", skipping generated dirs, and carrying data.db only when
//     asked. exportFileBaseName makes a safe default filename.
test('exportFileBaseName: standardized (lowercased) file base from an app name', () => {
  assert.equal(exportFileBaseName('Tweakable Starter App'), 'tweakable-starter-app');
  assert.equal(exportFileBaseName('My Habit Tracker'), 'my-habit-tracker');
  // diacritics -> ascii, lowercased
  assert.equal(exportFileBaseName('  Étude/Café  '), 'etude-cafe');
  assert.equal(exportFileBaseName('a__b  C'), 'a-b-c');
  assert.equal(exportFileBaseName('***'), 'app'); // nothing usable -> fallback
  assert.equal(exportFileBaseName(''), 'app');
  assert.ok(exportFileBaseName('x'.repeat(200)).length <= 60);
});

test('exportDefaultDir: the last export folder, else Downloads, else home - never a failed export', () => {
  const there = new Set(['/last', '/dl']);
  const exists = (d: string) => there.has(d);
  const downloads = () => '/dl';
  assert.equal(exportDefaultDir('/last', exists, downloads, '/home'), '/last');
  assert.equal(exportDefaultDir(undefined, exists, downloads, '/home'), '/dl');
  assert.equal(exportDefaultDir('/gone', exists, downloads, '/home'), '/dl');
  // Downloads not resolvable (Electron's getPath can throw) or missing: the
  // home folder.
  const throws = () => {
    throw new Error("Failed to get 'downloads' path");
  };
  assert.equal(exportDefaultDir(undefined, exists, throws, '/home'), '/home');
  assert.equal(
    exportDefaultDir(undefined, exists, () => '/missing', '/home'),
    '/home',
  );
});

// An export of a PAID app carries its licensing lineage, so the receiver
// installs it and the imported copy stays gated (without it, Export -> Import
// would run a paid app free).
test('buildExportedAppPayload: a paid app exports its lineage (envelope + manifest pointer); the reader keeps it', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-export-lineage-'));
  try {
    const clone = path.join(tmp, 'clone');
    fs.mkdirSync(clone, { recursive: true });
    fs.writeFileSync(
      path.join(clone, 'tweakable.json'),
      JSON.stringify({ slug: 'audio-player', version: '1.2.0', name: 'Audio' }),
    );
    const record = { sourceName: 'Audio', marker: { slug: 'audio-player', version: '1.2.0' } };
    const out = path.join(tmp, 'paid.tweakable-desktop');
    buildExportedAppPayload({
      sourceAppDir: clone,
      licenseSrcPath: null,
      includeData: false,
      descriptor: {
        slug: 'audio-player',
        version: '1.2.0',
        targetKitSlug: 'tweakable-desktop',
        coreMajor: 1,
        personalId: 'abc123',
        lineage: { pointer: { slug: 'audio-player', major: 1 }, record },
      },
      outPath: out,
    });
    const ex = path.join(tmp, 'ex');
    extractPayload(out, ex);
    const appJson = readPayloadAppJson(path.join(ex, '.tweakable'));
    assert.deepEqual(appJson.lineage, { pointer: { slug: 'audio-player', major: 1 }, record });
    const packed = JSON.parse(fs.readFileSync(path.join(ex, 'app', 'tweakable.json'), 'utf8'));
    assert.deepEqual(packed.licensedFrom, { slug: 'audio-player', major: 1 });

    // A malformed pointer is dropped by the reader (it would otherwise become a
    // path segment / identity).
    const raw = JSON.parse(fs.readFileSync(path.join(ex, '.tweakable', 'app.json'), 'utf8'));
    raw.lineage = { pointer: { slug: '../evil', major: 1 }, record };
    fs.writeFileSync(path.join(ex, '.tweakable', 'app.json'), JSON.stringify(raw));
    assert.equal(readPayloadAppJson(path.join(ex, '.tweakable')).lineage, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildExportedAppPayload: envelope shape, generated-dir skip, and the data.db choice', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-export-test-'));
  try {
    // A copy's work tree: source + a data.db + generated dirs that must NOT be
    // shipped.
    const clone = path.join(tmp, 'clone');
    fs.mkdirSync(path.join(clone, 'src'), { recursive: true });
    fs.mkdirSync(path.join(clone, 'node_modules', 'x'), { recursive: true });
    fs.mkdirSync(path.join(clone, '.svelte-kit'), { recursive: true });
    fs.writeFileSync(
      path.join(clone, 'tweakable.json'),
      JSON.stringify({ slug: 'app', version: '3.1.0' }),
    );
    fs.writeFileSync(path.join(clone, 'src', 'app.js'), 'console.log(1)');
    fs.writeFileSync(path.join(clone, 'node_modules', 'x', 'y.js'), 'nope');
    fs.writeFileSync(path.join(clone, 'data.db'), 'SQLITEDATA');
    // Claude Code's per-person grants ("always allow") stay home; its shared
    // project settings travel.
    fs.mkdirSync(path.join(clone, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(clone, '.claude', 'settings.local.json'), '{"permissions":{}}');
    fs.writeFileSync(path.join(clone, '.claude', 'settings.json'), '{}');
    const license = path.join(tmp, 'LICENSE');
    fs.writeFileSync(license, 'LICENSE TEXT');
    fs.writeFileSync(`${license}.fr`, 'TEXTE DE LICENCE');

    const descriptor = {
      slug: 'my-app',
      version: '3.1.0',
      targetKitSlug: 'tweakable-desktop',
      coreMajor: 2,
      os: 'linux',
      arch: 'x64',
    };

    // (a) fresh-start export (no data): data.db excluded, generated dirs
    //     excluded, envelope present.
    const outFresh = path.join(tmp, 'fresh.tweakable-desktop');
    const rFresh = buildExportedAppPayload({
      sourceAppDir: clone,
      licenseSrcPath: license,
      includeData: false,
      descriptor,
      outPath: outFresh,
    });
    assert.equal(rFresh.outPath, outFresh);
    assert.ok(rFresh.bytes > 0);
    assert.ok(fs.existsSync(outFresh));

    const exFresh = path.join(tmp, 'ex-fresh');
    extractPayload(outFresh, exFresh);
    // The receiver's own reader accepts our envelope, and origin is stamped.
    const appJson = readPayloadAppJson(path.join(exFresh, '.tweakable'));
    assert.equal(appJson.slug, 'my-app');
    assert.equal(appJson.targetKitSlug, 'tweakable-desktop');
    assert.equal(appJson.coreMajor, 2);
    const rawJson = JSON.parse(
      fs.readFileSync(path.join(exFresh, '.tweakable', 'app.json'), 'utf8'),
    );
    assert.equal(rawJson.origin, 'export');
    assert.equal(
      fs.readFileSync(path.join(exFresh, '.tweakable', 'LICENSE'), 'utf8'),
      'LICENSE TEXT',
    );
    // The translation travels with it (one file per language).
    assert.equal(
      fs.readFileSync(path.join(exFresh, '.tweakable', 'LICENSE.fr'), 'utf8'),
      'TEXTE DE LICENCE',
    );
    assert.ok(fs.existsSync(path.join(exFresh, 'app', 'src', 'app.js')));
    assert.ok(fs.existsSync(path.join(exFresh, 'app', 'tweakable.json')));
    assert.ok(
      !fs.existsSync(path.join(exFresh, 'app', 'node_modules')),
      'node_modules must not ship',
    );
    assert.ok(
      !fs.existsSync(path.join(exFresh, 'app', '.svelte-kit')),
      '.svelte-kit must not ship',
    );
    assert.ok(
      !fs.existsSync(path.join(exFresh, 'app', '.claude', 'settings.local.json')),
      "a person's local Claude Code settings must not ship",
    );
    assert.ok(fs.existsSync(path.join(exFresh, 'app', '.claude', 'settings.json')));
    assert.ok(
      !fs.existsSync(path.join(exFresh, 'app', 'data.db')),
      'data.db excluded on a fresh export',
    );

    // (b) with-data export: data.db IS carried.
    const outData = path.join(tmp, 'withdata.tweakable-desktop');
    buildExportedAppPayload({
      sourceAppDir: clone,
      licenseSrcPath: license,
      includeData: true,
      descriptor,
      outPath: outData,
    });
    const exData = path.join(tmp, 'ex-data');
    extractPayload(outData, exData);
    assert.equal(fs.readFileSync(path.join(exData, 'app', 'data.db'), 'utf8'), 'SQLITEDATA');
    assert.ok(!fs.existsSync(path.join(exData, 'app', 'node_modules')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// An export is handed to someone else: it follows the release builders' rule
// (src/app-source-skip.ts), so the copy's secrets (.env), OS clutter, test
// output and the linked folder's data dump never travel with it.
test('buildExportedAppPayload: no .env secrets, OS clutter, test output, the data dump nor .github (the release rule)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-export-skip-'));
  try {
    const clone = path.join(tmp, 'clone');
    const files: Record<string, string> = {
      'tweakable.json': JSON.stringify({ slug: 'app', version: '1.0.0' }),
      'src/app.js': 'kept',
      '.env': 'API_KEY=secret',
      '.env.local': 'API_KEY=secret',
      'src/.env.production': 'API_KEY=secret',
      '.env.example': 'API_KEY=',
      '.DS_Store': 'x',
      'src/Thumbs.db': 'x',
      'test-results/run.json': 'x',
      'playwright-report/index.html': 'x',
      'tweakable-data/notes.sql': 'the data dump',
      'src/tweakable-data/kept.txt': 'an app file of that name, deeper down',
      'window-state.json': '{}',
      'app-prefs.json': '{}',
      '.github/ISSUE_TEMPLATE/bug_report.yml': 'name: Bug report',
      '.github/pull_request_template.md': 'x',
      'src/.github/kept.txt': 'an app file of that name, deeper down',
    };
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(clone, rel)), { recursive: true });
      fs.writeFileSync(path.join(clone, rel), body);
    }
    const out = path.join(tmp, 'out.tweakable-desktop');
    buildExportedAppPayload({
      sourceAppDir: clone,
      licenseSrcPath: path.join(tmp, 'none'),
      includeData: false,
      descriptor: {
        slug: 'my-app',
        version: '1.0.0',
        targetKitSlug: 'tweakable-desktop',
        coreMajor: 1,
        os: 'linux',
        arch: 'x64',
      },
      outPath: out,
    });
    const ex = path.join(tmp, 'ex');
    extractPayload(out, ex);
    const shipped = (rel: string) => fs.existsSync(path.join(ex, 'app', rel));
    for (const rel of [
      'src/app.js',
      '.env.example',
      'src/tweakable-data/kept.txt',
      'src/.github/kept.txt',
    ])
      assert.ok(shipped(rel), `${rel} ships`);
    for (const rel of [
      '.env',
      '.env.local',
      'src/.env.production',
      '.DS_Store',
      'src/Thumbs.db',
      'test-results',
      'playwright-report',
      'tweakable-data',
      'window-state.json',
      'app-prefs.json',
      '.github',
    ])
      assert.ok(!shipped(rel), `${rel} must not ship`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// A "with my data" export ships a CONSISTENT data.db snapshot: the caller's
// SQLite-backup file is used in place of the live data.db, and the live DB's
// -wal/-shm/-journal sidecars are NEVER carried (a backup is self-contained, so
// stale sidecars would only corrupt it).
test('buildExportedAppPayload: with-data uses the consistent snapshot + extra data files, never DB sidecars', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-export-snap-'));
  try {
    const clone = path.join(tmp, 'clone');
    fs.mkdirSync(clone, { recursive: true });
    fs.writeFileSync(
      path.join(clone, 'tweakable.json'),
      JSON.stringify({ slug: 'app', version: '1.0.0' }),
    );
    // A LIVE-looking work tree: the raw data.db plus stale SQLite sidecars that
    // must NEVER ship.
    fs.writeFileSync(path.join(clone, 'data.db'), 'RAW-LIVE-DB');
    fs.writeFileSync(path.join(clone, 'data.db-wal'), 'STALE-WAL');
    fs.writeFileSync(path.join(clone, 'data.db-shm'), 'STALE-SHM');
    fs.writeFileSync(path.join(clone, 'data.db-journal'), 'STALE-JOURNAL');
    // A consistent snapshot produced by the caller (stands in for the SQLite
    // backup output).
    const snap = path.join(tmp, 'snapshot.db');
    fs.writeFileSync(snap, 'CONSISTENT-SNAPSHOT');
    const license = path.join(tmp, 'LICENSE');
    fs.writeFileSync(license, 'L');

    const descriptor = {
      slug: 'my-app',
      version: '1.0.0',
      targetKitSlug: 'tweakable-desktop',
      coreMajor: 2,
      os: 'linux',
      arch: 'x64',
    };
    const out = path.join(tmp, 'withsnap.tweakable-desktop');
    buildExportedAppPayload({
      sourceAppDir: clone,
      licenseSrcPath: license,
      includeData: true,
      dataDbSnapshotPath: snap,
      descriptor,
      outPath: out,
    });
    const ex = path.join(tmp, 'ex');
    extractPayload(out, ex);
    // The SNAPSHOT bytes ship as data.db - not the raw live file.
    assert.equal(fs.readFileSync(path.join(ex, 'app', 'data.db'), 'utf8'), 'CONSISTENT-SNAPSHOT');
    // No SQLite sidecar ever ships (a backup is self-contained).
    for (const s of ['data.db-wal', 'data.db-shm', 'data.db-journal']) {
      assert.ok(!fs.existsSync(path.join(ex, 'app', s)), `${s} must not ship`);
    }

    // The copy's other data files (from outside a code-only source tree) ship
    // "with my data" only.
    const prefs = path.join(tmp, 'copy-data', 'app-prefs.json');
    fs.mkdirSync(path.dirname(prefs));
    fs.writeFileSync(prefs, '{"theme":"dark"}');
    // never shipped from the source tree
    fs.writeFileSync(path.join(clone, 'app-prefs.json'), 'STRAY');
    const missing = path.join(tmp, 'copy-data', 'none.json');
    for (const includeData of [true, false]) {
      const o = path.join(tmp, `prefs-${includeData}.tweakable-desktop`);
      buildExportedAppPayload({
        sourceAppDir: clone,
        licenseSrcPath: license,
        includeData,
        dataDbSnapshotPath: snap,
        extraDataFiles: [prefs, missing],
        descriptor,
        outPath: o,
      });
      const x = path.join(tmp, `ex-prefs-${includeData}`);
      extractPayload(o, x);
      const shipped = path.join(x, 'app', 'app-prefs.json');
      assert.equal(
        fs.existsSync(shipped) && fs.readFileSync(shipped, 'utf8'),
        includeData && '{"theme":"dark"}',
      );
      assert.ok(!fs.existsSync(path.join(x, 'app', 'none.json')));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// A directory link in the app folder (a junction needs no privilege on Windows,
// but reads back as a symlink the unprivileged user cannot recreate) never
// fails the Export: it is kept as a link where links can be made, left out
// otherwise - and never followed into a copy of what it points at.
test('buildExportedAppPayload: a directory link in the app folder never fails the export, nor is followed', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-export-link-'));
  try {
    const clone = path.join(tmp, 'clone');
    fs.mkdirSync(path.join(clone, 'src'), { recursive: true });
    fs.writeFileSync(path.join(clone, 'tweakable.json'), JSON.stringify({ slug: 'my-app' }));
    fs.writeFileSync(path.join(clone, 'src', 'a.txt'), 'kept');
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'secret.txt'), 'outside');
    fs.symlinkSync(elsewhere, path.join(clone, 'linked'), 'junction');
    const out = path.join(tmp, 'linked.tweakable-desktop');
    buildExportedAppPayload({
      sourceAppDir: clone,
      licenseSrcPath: null,
      includeData: false,
      descriptor: {
        slug: 'my-app',
        version: '1.0.0',
        targetKitSlug: 'tweakable-desktop',
        coreMajor: 1,
        personalId: 'k3n8x2p9qwer',
      },
      outPath: out,
    });
    const ex = path.join(tmp, 'ex');
    extractPayload(out, ex);
    assert.equal(fs.readFileSync(path.join(ex, 'app', 'src', 'a.txt'), 'utf8'), 'kept');
    const linked = fs.lstatSync(path.join(ex, 'app', 'linked'), { throwIfNoEntry: false });
    assert.ok(!linked || linked.isSymbolicLink(), 'the link is kept as a link or left out');
    // Windows: tar recreates the link only with the link privilege (Developer
    // Mode or elevation); without it, the link is left out.
    if (process.platform === 'win32' && !CAN_SYMLINK) assert.equal(linked, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --- localAppSlug: a PERSONAL (unsigned) app's collision-proof on-disk slug.
//     Always `local-*` (so it can never equal a reserved / marketplace slug),
//     and uniquified against what is already installed - so a friend's exported
//     "starter-app" cannot overwrite the recipient's own.
test('localAppSlug: always local-prefixed, never doubled, and uniquified', () => {
  assert.equal(localAppSlug('mine', []), 'local-mine');
  assert.equal(localAppSlug('My Habit Tracker', []), 'local-my-habit-tracker');
  // A starter export cannot collide with a reserved slug (it is never
  // "starter-app").
  assert.equal(localAppSlug('starter-app', ['starter-app']), 'local-starter-app');
  // Already local-prefixed: not doubled.
  assert.equal(localAppSlug('local-foo', []), 'local-foo');
  // Uniquified against existing installs (personal or not).
  assert.equal(localAppSlug('mine', ['local-mine']), 'local-mine-2');
  assert.equal(localAppSlug('mine', ['local-mine', 'local-mine-2']), 'local-mine-3');
  // Empty / junk base still yields a valid local slug.
  assert.match(localAppSlug('', []), /^local-/);
  assert.match(localAppSlug('***', []), /^local-/);
});

// --- Stable personal-export id: minted once per copy, carried in the envelope,
//     and used for a DETERMINISTIC `local-<personalId>` slug so a re-import
//     updates in place.
test('isValidPersonalId: accepts path-safe lowercase ids, rejects unsafe / empty / too-long', () => {
  assert.ok(isValidPersonalId('k3n8x2p9qwer'));
  assert.ok(isValidPersonalId('a'));
  assert.ok(isValidPersonalId('a1b2-c3'));
  assert.ok(!isValidPersonalId(''));
  assert.ok(!isValidPersonalId('-leadinghyphen'));
  assert.ok(!isValidPersonalId('Upper')); // uppercase would break the [a-z0-9-] slug rule
  assert.ok(!isValidPersonalId('has_underscore'));
  assert.ok(!isValidPersonalId('has space'));
  assert.ok(!isValidPersonalId('../escape'));
  assert.ok(!isValidPersonalId('x'.repeat(60))); // over the cap
  assert.ok(!isValidPersonalId(123 as unknown));
});

test('canKeepChangesOnUpdate: an official file, and an export with a stable id; never one without', () => {
  // An official (signed) file: whatever id it carries.
  assert.ok(canKeepChangesOnUpdate(false, undefined));
  // The newer version of an app received from its maker: the same stable id,
  // so it lands on the installed app, whose first version is the merge's base.
  assert.ok(canKeepChangesOnUpdate(true, 'k3n8x2p9qwer'));
  // No id (an old export) or a tampered one: its slug is made unique, so it is
  // never an update of an installed app.
  assert.ok(!canKeepChangesOnUpdate(true, undefined));
  assert.ok(!canKeepChangesOnUpdate(true, '../escape'));
});

test('personalAppSlugFromId: deterministic local-<id> (same id -> same slug, so a re-import updates in place)', () => {
  assert.equal(personalAppSlugFromId('k3n8x2p9qwer'), 'local-k3n8x2p9qwer');
  assert.equal(personalAppSlugFromId('k3n8x2p9qwer'), personalAppSlugFromId('k3n8x2p9qwer'));
  // The produced slug is a valid path-safe clone slug.
  assert.match(personalAppSlugFromId('a1b2c3d4e5f6'), /^local-[a-z0-9-]+$/);
});

test('buildExportedAppPayload + readPayloadAppJson: personalId round-trips in the envelope', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-pid-test-'));
  try {
    const clone = path.join(tmp, 'clone');
    fs.mkdirSync(clone, { recursive: true });
    fs.writeFileSync(
      path.join(clone, 'tweakable.json'),
      JSON.stringify({ slug: 'app', version: '1.2.0' }),
    );
    const out = path.join(tmp, 'out.tweakable-desktop');
    buildExportedAppPayload({
      sourceAppDir: clone,
      licenseSrcPath: null,
      includeData: false,
      descriptor: {
        slug: 'my-app',
        version: '1.2.0',
        targetKitSlug: 'tweakable-desktop',
        coreMajor: 2,
        personalId: 'k3n8x2p9qwer',
      },
      outPath: out,
    });
    const ex = path.join(tmp, 'ex');
    extractPayload(out, ex);
    assert.equal(readPayloadAppJson(path.join(ex, '.tweakable')).personalId, 'k3n8x2p9qwer');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('readPayloadAppJson: a malformed personalId is dropped (falls back to filename derivation)', (t) => {
  const base = tmpDir(t);
  const envelope = path.join(base, '.tweakable');
  fs.mkdirSync(envelope, { recursive: true });
  fs.writeFileSync(
    path.join(envelope, 'app.json'),
    JSON.stringify({
      kind: 'app',
      slug: 'my-app',
      version: '1.0.0',
      targetKitSlug: 'tweakable-desktop',
      coreMajor: 2,
      origin: 'export',
      personalId: 'BAD id/../x', // unsafe -> dropped
    }),
  );
  assert.equal(readPayloadAppJson(envelope).personalId, undefined);
});

// One `.desktop` + icon per Kit major, so the same app installed on another
// major never overwrites this one's.
test('linuxAppLauncherName: tweakable-app-<appSlug>-<major>, distinct per Kit major', () => {
  assert.equal(linuxAppLauncherName('my-app', 1), 'tweakable-app-my-app-1');
  assert.notEqual(linuxAppLauncherName('my-app', 1), linuxAppLauncherName('my-app', 2));
});

// Replace offers an export's data "from <date>": the date travels in the
// envelope only when some data is actually packed, and the reader drops a
// malformed one.
test('buildExportedAppPayload: dataSavedAt only when data is packed; readPayloadAppJson validates it', (t) => {
  const tmp = tmpDir(t);
  const src = path.join(tmp, 'src-app');
  writeSourceApp(src, '1.0.0');
  const descriptor = {
    slug: 'reactize',
    version: '1.0.0',
    targetKitSlug: 'tweakable-desktop',
    coreMajor: 1,
    dataSavedAt: '2026-10-31T12:00:00.000Z',
  };
  const envelopeOf = (name: string, includeData: boolean, prefs: boolean): PayloadAppJson => {
    const outPath = path.join(tmp, `${name}.tweakable-desktop`);
    const prefsFile = path.join(tmp, `${name}-copy`, 'app-prefs.json');
    if (prefs) {
      fs.mkdirSync(path.dirname(prefsFile), { recursive: true });
      fs.writeFileSync(prefsFile, '{}');
    }
    buildExportedAppPayload({
      sourceAppDir: src,
      licenseSrcPath: null,
      includeData,
      extraDataFiles: prefs ? [prefsFile] : [],
      descriptor,
      outPath,
    });
    const ex = path.join(tmp, `ex-${name}`);
    extractPayload(outPath, ex);
    return readPayloadAppJson(path.join(ex, '.tweakable'));
  };
  assert.equal(envelopeOf('no-data', false, true).dataSavedAt, undefined, 'without data');
  assert.equal(envelopeOf('nothing-to-pack', true, false).dataSavedAt, undefined, 'no data exists');
  assert.equal(envelopeOf('with-prefs', true, true).dataSavedAt, '2026-10-31T12:00:00.000Z');

  const bad = writeEnvelope(path.join(tmp, 'bad'), { ...VALID_APP_JSON, dataSavedAt: 'yesterday' });
  assert.equal(readPayloadAppJson(bad).dataSavedAt, undefined);
});

// An Export opened on the computer it came from is the user's own backup - the
// receiver finds the source copy by the file's stable id (the copy's core-owned
// exportId).
test('findExportSourceCopy: the installed copy holding the export id, never a New app local-<id>, a missing copy or a bad id', () => {
  const installed = new Set(['starter-app/main', 'notes/main', 'local-p1/main']);
  const isInstalled = (a: string, c: string): boolean => installed.has(`${a}/${c}`);
  const meta = {
    'starter-app/main': { exportId: 'p1' },
    'notes/main': { exportId: 'p2' },
    'gone-app/main': { exportId: 'p3' }, // its record outlived the app
    'local-p1/main': { exportId: 'p1' }, // a New app copy: its own id IS its slug
    'odd/main': { exportId: 42 },
  };
  assert.deepEqual(findExportSourceCopy(meta, 'p1', isInstalled), {
    appSlug: 'starter-app',
    copy: 'main',
  });
  assert.deepEqual(findExportSourceCopy(meta, 'p2', isInstalled), {
    appSlug: 'notes',
    copy: 'main',
  });
  assert.equal(findExportSourceCopy(meta, 'p3', isInstalled), null, 'the copy is gone');
  assert.equal(findExportSourceCopy(meta, 'zz', isInstalled), null, "a friend's file");
  assert.equal(findExportSourceCopy(meta, undefined, isInstalled), null, 'an export with no id');
  assert.equal(findExportSourceCopy(meta, '../x', isInstalled), null, 'a malformed id');
  assert.equal(findExportSourceCopy(undefined, 'p1', isInstalled), null);
  // Only the New app's own record matches: the file lands on local-p4 through
  // the ordinary Replace.
  assert.equal(
    findExportSourceCopy({ 'local-p4/main': { exportId: 'p4' } }, 'p4', () => true),
    null,
  );
  // A key that is not `<appSlug>/<copy>` is skipped.
  assert.equal(
    findExportSourceCopy({ 'no-slash': { exportId: 'p5' } }, 'p5', () => true),
    null,
  );
});

test('peekPayload: reads app.json + whether the app carries data, without extracting the rest; garbage = null', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-peek-test-'));
  try {
    const clone = path.join(tmp, 'clone');
    fs.mkdirSync(clone, { recursive: true });
    fs.writeFileSync(
      path.join(clone, 'tweakable.json'),
      JSON.stringify({ slug: 'notes', version: '1.4.0', name: 'Notes' }),
    );
    fs.writeFileSync(path.join(clone, 'data.db'), 'not checked here');
    const exportIt = (includeData: boolean, out: string): Buffer => {
      buildExportedAppPayload({
        sourceAppDir: clone,
        licenseSrcPath: null,
        includeData,
        descriptor: {
          slug: 'notes',
          version: '1.4.0',
          targetKitSlug: 'tweakable-desktop',
          coreMajor: 1,
          personalId: 'p1',
          dataSavedAt: '2026-10-31T12:00:00.000Z',
        },
        outPath: out,
      });
      return fs.readFileSync(out);
    };
    const withData = peekPayload(exportIt(true, path.join(tmp, 'a.tweakable')));
    assert.equal(withData?.hasData, true);
    assert.equal(withData?.appJson.personalId, 'p1');
    assert.equal(withData?.appJson.origin, 'export');
    assert.equal(withData?.appJson.dataSavedAt, '2026-10-31T12:00:00.000Z');
    const noData = peekPayload(exportIt(false, path.join(tmp, 'b.tweakable')));
    assert.equal(noData?.hasData, false);
    assert.equal(noData?.appJson.slug, 'notes');
    assert.equal(peekPayload(Buffer.from('not a payload')), null);
    assert.deepEqual(
      fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('twkb-peek-') && !n.includes('test')),
      [],
      'no temp dir left behind',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('signatureRefusalText: an untrusted key is not "tampered", --force only on the command line', () => {
  const en = translator('en');
  const fr = translator('fr');
  const untrusted = { reason: 'unknown-keyid', detail: 'dev-0471015c' };
  const gui = signatureRefusalText(untrusted, false, en);
  // The phrase the scripts + the Linux e2e key on stays first, with the reason.
  assert.ok(gui.startsWith('signature check failed (unknown-keyid: dev-0471015c). '), gui);
  assert.match(gui, /not signed by Tweakable/);
  assert.doesNotMatch(gui, /tampered|corrupted/);
  assert.doesNotMatch(gui, /--force/, 'no CLI flag in the window error box');
  assert.match(signatureRefusalText(untrusted, true, en), /pass --force/);

  const bad = { reason: 'signature-invalid' };
  const badGui = signatureRefusalText(bad, false, en);
  assert.ok(badGui.startsWith('signature check failed (signature-invalid). '), badGui);
  assert.match(badGui, /damaged or tampered with/);
  assert.doesNotMatch(badGui, /--force/);
  assert.match(signatureRefusalText(bad, true, en), /--force/);

  const french = signatureRefusalText(untrusted, false, fr);
  assert.ok(french.startsWith('échec de la vérification de la signature (unknown-keyid: '), french);
  assert.match(french, /n'a pas été signée par Tweakable/);
  assert.doesNotMatch(french, /--force/);
});
