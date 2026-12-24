// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// macOS: the app that came with the Kit, found from the Kit's mounted disk
// image (mac-bundled-app.ts): the system's list of images read as text, the
// search that never lists a folder nor reads a file, the record that makes a
// handover happen once - and that what the search looks for is what the export
// writes (kit-bundle.ts). Fake disks and temp folders, no Electron, any system.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUNDLED_APP_RECORD_FILE,
  bundledAppKey,
  fileIsReadable,
  findMacBundledApp,
  kitVolumeMounted,
  parseMountedImages,
  pathFacts,
  readHandedBundledApps,
  recordHandedBundledApp,
  type MountedImage,
  type PathFacts,
} from '../src/mac-bundled-app.ts';
import { writeKitBundle } from '../src/kit-bundle.ts';
import { readZip } from './zip-readback.ts';
import { TARGET, installerBytes, signedInfo } from './kit-installer-fixture.ts';

const KIT = 'tweakable-desktop';
const BUNDLE = 'Tweakable Desktop v1.app';

/**
 * One image of `hdiutil info -plist`, its keys sorted as the system writes
 * them.
 */
function imageXml(file: string | null, mounts: string[]): string {
  const entities = ['/dev/disk9', ...mounts]
    .map(
      (mount, index) =>
        `<dict><key>content-hint</key><string>x</string><key>dev-entry</key>` +
        `<string>/dev/disk9s${index}</string>` +
        (index ? `<key>mount-point</key>\n\t<string>${mount}</string>` : '') +
        `</dict>`,
    )
    .join('\n');
  return (
    `<dict><key>autodiskmount</key><true/><key>blockcount</key><integer>1822720</integer>` +
    `<key>icon-path</key><string>/System/Library/x.icns</string>` +
    (file === null ? '' : `<key>image-path</key>\n\t\t\t<string>${file}</string>`) +
    `<key>image-type</key><string>read-only disk image</string>` +
    `<key>system-entities</key><array>${entities}</array><key>writeable</key><false/></dict>`
  );
}

/**
 * The whole answer of `hdiutil info -plist` for these images.
 */
function infoXml(...images: string[]): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n` +
    `<key>framework</key><string>683.160.3</string><key>images</key><array>` +
    images.join('\n') +
    `</array><key>vendor</key><string>Apple</string></dict></plist>\n`
  );
}

/**
 * A disk that holds exactly these paths (a name ending with `/` is a folder).
 */
function disk(...paths: string[]): (target: string) => PathFacts | null {
  return (target) => {
    if (paths.includes(`${target}/`))
      return { isFile: false, isDirectory: true, size: 0, mtimeMs: 1 };
    if (paths.includes(target)) return { isFile: true, isDirectory: false, size: 42, mtimeMs: 7.4 };
    return null;
  };
}

test('the mounted images: each one with its file and its volumes', () => {
  const xml = infoXml(
    imageXml('/Users/someone/Downloads/tweakable-desktop-1.0.471-macos-universal (1).dmg', [
      '/Volumes/Tweakable Desktop v1.0.471',
    ]),
    imageXml('/Users/someone/Downloads/R&amp;D &lt;2&gt; &#233;t&#xE9;/Install Worm Farm.dmg', [
      '/Volumes/Tweakable Desktop v1.4.0',
      '/Volumes/Second &quot;volume&quot;',
    ]),
    // Attached but not mounted, and an image with no file (a RAM disk).
    imageXml('/Users/someone/unmounted.dmg', []),
    imageXml(null, ['/Volumes/RAM']),
  );
  assert.deepEqual(parseMountedImages(xml), [
    {
      imagePath: '/Users/someone/Downloads/tweakable-desktop-1.0.471-macos-universal (1).dmg',
      mountPoints: ['/Volumes/Tweakable Desktop v1.0.471'],
    },
    {
      imagePath: '/Users/someone/Downloads/R&D <2> été/Install Worm Farm.dmg',
      mountPoints: ['/Volumes/Tweakable Desktop v1.4.0', '/Volumes/Second "volume"'],
    },
  ]);
  // No image, or text of another shape: none.
  assert.deepEqual(parseMountedImages(infoXml()), []);
  assert.deepEqual(parseMountedImages(''), []);
  assert.deepEqual(parseMountedImages('hdiutil: info failed'), []);
});

test('the app beside the image: found by its name alone, never by listing', () => {
  const folder =
    '/Users/someone/Downloads/worm-farm-2.1.0-with-tweakable-desktop-1.4.0-macos-universal';
  const image: MountedImage = {
    imagePath: `${folder}/Install Worm Farm.dmg`,
    mountPoints: ['/Volumes/Tweakable Desktop v1.4.0'],
  };
  const app = path.join(folder, 'data', 'Worm Farm.tweakable-desktop');
  const kitOnVolume = `${path.join('/Volumes/Tweakable Desktop v1.4.0', BUNDLE)}/`;
  const asked: string[] = [];
  const facts = (target: string): PathFacts | null => {
    asked.push(target);
    return disk(kitOnVolume, app)(target);
  };
  const lookup = { images: [image], bundleName: BUNDLE, kitSlug: KIT, handed: [], facts };
  const found = findMacBundledApp(lookup);
  assert.deepEqual(found, { file: app, key: `${app}|42|7` });
  // Two paths were asked about, nothing else: the Kit on the volume, the file.
  assert.deepEqual(asked, [path.join('/Volumes/Tweakable Desktop v1.4.0', BUNDLE), app]);

  // Handed over already: not again. The same bundle extracted again (another
  // moment, so another key) is another file.
  assert.equal(findMacBundledApp({ ...lookup, handed: [found!.key] }), null);
  assert.ok(findMacBundledApp({ ...lookup, handed: [`${app}|42|8`] }));

  // Other images of this Kit are mounted too: only the one with its file.
  const older: MountedImage = {
    imagePath: '/Users/someone/Downloads/tweakable-desktop-1.0.471-macos-universal.dmg',
    mountPoints: ['/Volumes/Tweakable Desktop v1.0.471'],
  };
  const both = disk(
    kitOnVolume,
    `${path.join('/Volumes/Tweakable Desktop v1.0.471', BUNDLE)}/`,
    app,
  );
  assert.equal(findMacBundledApp({ ...lookup, images: [older, image], facts: both })?.file, app);

  // Nothing to hand over: the image under its published name, no file where
  // the name says, a folder there instead, an image that does not hold this
  // Kit (another major's bundle name), no image at all.
  const none = (change: Partial<typeof lookup>): void =>
    assert.equal(findMacBundledApp({ ...lookup, ...change }), null);
  none({
    images: [{ ...image, imagePath: `${folder}/tweakable-desktop-1.4.0-macos-universal.dmg` }],
  });
  none({ facts: disk(kitOnVolume) });
  none({ facts: disk(kitOnVolume, `${app}/`) });
  none({ facts: disk(app) });
  none({ bundleName: 'Tweakable Desktop v2.app' });
  none({ images: [] });
  // Another Kit's own extension is looked for under that Kit's slug only.
  none({ kitSlug: 'acme-desktop' });
});

test('what the search looks for is what the export writes for macOS', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-mac-bundled-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bytes = installerBytes();
  const info = signedInfo(bytes, '1.4.0', { ...TARGET, os: 'macos', arch: 'universal' });
  const installer = path.join(dir, 'tweakable-desktop-1.4.0-macos-universal.dmg');
  fs.writeFileSync(installer, bytes);
  const appFile = path.join(dir, 'exported');
  fs.writeFileSync(appFile, 'the exported app');
  for (const appName of ['Worm farm', "Café d'Été (v2)", 'a/b:c "d"', '']) {
    const { file } = await writeKitBundle(
      {
        appFile,
        appName,
        appVersion: '2.1.0',
        kitName: 'Tweakable Desktop',
        installer: { file: installer, info },
        templatesDir: path.join(import.meta.dirname, '..', 'assets', 'with-kit'),
      },
      path.join(dir, 'out'),
    );
    // Extracted as Finder does: into a folder, the members where the zip says.
    const folder = path.join(dir, `extracted-${path.basename(file, '.zip')}`);
    for (const member of readZip(file)) {
      const target = path.join(folder, member.name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, member.data);
    }
    const [image] = fs.readdirSync(folder).filter((name) => name.endsWith('.dmg'));
    assert.match(image, /^Install .+\.dmg$/, appName);
    // The image mounted, the Kit on its volume.
    const volume = path.join(dir, 'Volumes', 'Tweakable Desktop v1.4.0');
    fs.mkdirSync(path.join(volume, BUNDLE), { recursive: true });
    const found = findMacBundledApp({
      images: [{ imagePath: path.join(folder, image), mountPoints: [volume] }],
      bundleName: BUNDLE,
      kitSlug: KIT,
      handed: [],
    });
    assert.ok(found, `found for ${JSON.stringify(appName)}`);
    assert.equal(fs.readFileSync(found.file, 'utf8'), 'the exported app');
    assert.deepEqual(fs.readdirSync(path.join(folder, 'data')), [path.basename(found.file)]);
    assert.equal(kitVolumeMounted(BUNDLE, path.join(dir, 'Volumes')), true);
  }
  // No volume holds this Kit: the system is not even asked for its images.
  assert.equal(kitVolumeMounted('Tweakable Desktop v2.app', path.join(dir, 'Volumes')), false);
  assert.equal(kitVolumeMounted(BUNDLE, path.join(dir, 'no-such-folder')), false);
});

test('the record of handovers: once per file, an unreadable record is none', (t) => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-mac-handed-'));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  const dir = path.join(store, 'not-yet-there');
  assert.deepEqual(readHandedBundledApps(dir), []);
  recordHandedBundledApp(dir, 'a|1|1');
  recordHandedBundledApp(dir, 'b|2|2');
  recordHandedBundledApp(dir, 'a|1|1');
  assert.deepEqual(readHandedBundledApps(dir), ['b|2|2', 'a|1|1']);
  assert.deepEqual(fs.readdirSync(dir), [BUNDLED_APP_RECORD_FILE]);
  // Not endless: the oldest go first.
  for (let n = 0; n < 60; n++) recordHandedBundledApp(dir, `file-${n}|1|1`);
  const kept = readHandedBundledApps(dir);
  assert.equal(kept.length, 50);
  assert.equal(kept[0], 'file-10|1|1');
  assert.equal(kept[49], 'file-59|1|1');
  // A damaged record, or one of another shape: none (the file is handed over
  // once more, never an error).
  fs.writeFileSync(path.join(dir, BUNDLED_APP_RECORD_FILE), '{ not json');
  assert.deepEqual(readHandedBundledApps(dir), []);
  fs.writeFileSync(path.join(dir, BUNDLED_APP_RECORD_FILE), '{"handed":[1,"x",null]}');
  assert.deepEqual(readHandedBundledApps(dir), ['x']);

  // The key: a real file's place, size and time.
  const file = path.join(store, 'app.tweakable-desktop');
  fs.writeFileSync(file, 'abc');
  const facts = pathFacts(file);
  assert.ok(facts?.isFile);
  assert.equal(bundledAppKey(file, facts), `${file}|3|${Math.round(facts.mtimeMs)}`);
  assert.equal(pathFacts(path.join(store, 'nope')), null);
  assert.equal(pathFacts(store)?.isDirectory, true);
});

test('a file is handed over only once it can be read', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-mac-readable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'app.tweakable-desktop');
  fs.writeFileSync(file, 'abc');
  assert.equal(await fileIsReadable(file), true);
  // An empty file is readable too (there is just nothing in it).
  fs.writeFileSync(path.join(dir, 'empty'), '');
  assert.equal(await fileIsReadable(path.join(dir, 'empty')), true);
  // Not there, or a folder: no.
  assert.equal(await fileIsReadable(path.join(dir, 'nope')), false);
  assert.equal(await fileIsReadable(dir), false);
  // Refused by the system (what "Don't Allow" gives on macOS): no. A file
  // mode means nothing to an administrator, nor on Windows.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    fs.chmodSync(file, 0o000);
    assert.equal(await fileIsReadable(file), false);
    fs.chmodSync(file, 0o600);
  }
});
