// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: Windows "Open with <app>" registration (open-with-win.ts). Every
// app gets its own ProgID running its own launcher copy (Windows merges entries
// that run the same exe), listed in the catch-all; the `.reg` text the core
// imports with the user's full rights must never let an app's (agent-editable)
// name escape its value.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildOpenWithRegFile,
  encodeRegFile,
  LINK_PROGID_MAX_LENGTH,
  OPEN_WITH_REG_FORMAT,
  openWithLinkProgId,
  openWithCommand,
  openWithLauncherPath,
  openWithName,
  openWithProgId,
  openWithStateText,
  recordedOpenWithExtensions,
  recordedOpenWithUrlSchemes,
  type OpenWithEntry,
} from '../src/open-with-win.ts';

const KEY = 'HKEY_CURRENT_USER\\Software\\Classes';

function entry(over: Partial<OpenWithEntry> = {}): OpenWithEntry {
  return {
    progId: 'Tweakable.my-kit.1.herb-garden',
    name: 'Herb garden',
    icon: 'C:\\Users\\u\\AppData\\Local\\Tweakable\\my-kit\\apps\\herb-garden\\1\\app-icon.ico,0',
    command:
      '"C:\\x\\open-with\\herb-garden.exe" "C:\\x\\cores\\1\\tweakable.exe" --app=herb-garden "%1"',
    extensions: [],
    ...over,
  };
}

test('openWithProgId: one per Kit + major + app; unsafe slugs refused', () => {
  assert.equal(openWithProgId('my-kit', 1, 'herb-garden'), 'Tweakable.my-kit.1.herb-garden');
  assert.notEqual(
    openWithProgId('my-kit', 1, 'app'),
    'Tweakable.my-kit.app',
    "never the Kit's own App-file ProgID",
  );
  for (const bad of ['', 'Herb', 'a.b', 'a\\b', '..', 'a b', 'a]']) {
    assert.throws(() => openWithProgId('my-kit', 1, bad), /invalid app slug/, bad);
  }
  assert.throws(() => openWithProgId('My Kit', 1, 'a'), /invalid Kit/);
  assert.throws(() => openWithProgId('my-kit', 0, 'a'), /invalid Kit/);
  assert.throws(() => openWithProgId('my-kit', 1.5, 'a'), /invalid Kit/);
});

test('openWithLauncherPath + openWithCommand: its own exe path, the file quoted', () => {
  const launcher = openWithLauncherPath('C:\\T\\my-kit\\apps\\herb\\1', 'herb');
  assert.equal(launcher, 'C:\\T\\my-kit\\apps\\herb\\1\\open-with\\herb.exe');
  assert.equal(
    openWithCommand(launcher, 'C:\\T\\my-kit\\cores\\1\\tweakable.exe', 'herb'),
    '"C:\\T\\my-kit\\apps\\herb\\1\\open-with\\herb.exe" "C:\\T\\my-kit\\cores\\1\\tweakable.exe" --app=herb "%1"',
  );
});

test('openWithName: one clean line, never empty', () => {
  assert.equal(openWithName('  My\r\napp\t2 ', 'slug'), 'My app 2');
  assert.equal(openWithName('\u2028\n', 'slug'), 'slug');
  assert.equal(openWithName(null, 'slug'), 'slug');
});

test('buildOpenWithRegFile: replaces each ProgID, lists it in the catch-all', () => {
  const text = buildOpenWithRegFile({ register: [entry()], unregister: [] });
  assert.ok(text.startsWith('Windows Registry Editor Version 5.00\r\n'));
  assert.ok(!/[^\r]\n/.test(text), 'CRLF line ends only');
  const lines = text.split('\r\n');
  const key = `${KEY}\\Tweakable.my-kit.1.herb-garden`;
  const del = lines.indexOf(`[-${key}]`);
  assert.ok(del >= 0 && del < lines.indexOf(`[${key}]`), 'deleted first: nothing stale survives');
  assert.ok(lines.includes('@="Herb garden"'));
  assert.ok(lines.includes(`[${key}\\DefaultIcon]`));
  assert.ok(
    lines.includes(
      '@="C:\\\\Users\\\\u\\\\AppData\\\\Local\\\\Tweakable\\\\my-kit\\\\apps\\\\herb-garden\\\\1\\\\app-icon.ico,0"',
    ),
  );
  // The chooser's icon is Application\ApplicationIcon (DefaultIcon = the icon
  // of a file it opens).
  const app = lines.indexOf(`[${key}\\Application]`);
  assert.ok(app > del);
  assert.equal(lines[app + 1], '"ApplicationName"="Herb garden"');
  assert.match(lines[app + 2], /^"ApplicationIcon"="C:\\\\Users\\\\u\\\\.*app-icon\.ico,0"$/);
  assert.ok(lines.includes(`[${key}\\shell\\open]`));
  assert.ok(lines.includes('"FriendlyAppName"="Herb garden"'));
  assert.ok(
    lines.includes(
      '@="\\"C:\\\\x\\\\open-with\\\\herb-garden.exe\\" \\"C:\\\\x\\\\cores\\\\1\\\\tweakable.exe\\" --app=herb-garden \\"%1\\""',
    ),
  );
  const catchAll = lines.indexOf(`[${KEY}\\*\\OpenWithProgids]`);
  assert.ok(catchAll > del);
  assert.equal(lines[catchAll + 1], '"Tweakable.my-kit.1.herb-garden"=hex(0):');
  // No declared extension: no extension's list is touched.
  assert.ok(!lines.some((l) => l.startsWith(`[${KEY}\\.`)));
});

test('buildOpenWithRegFile: the declared extensions list the ProgID (suggested for those files)', () => {
  const lines = buildOpenWithRegFile({
    register: [entry({ extensions: ['mp3', 'flac'] })],
    unregister: [],
  }).split('\r\n');
  for (const ext of ['mp3', 'flac']) {
    const at = lines.indexOf(`[${KEY}\\.${ext}\\OpenWithProgids]`);
    assert.ok(at > 0, ext);
    assert.equal(lines[at + 1], '"Tweakable.my-kit.1.herb-garden"=hex(0):');
  }
  // The catch-all stays.
  assert.ok(lines.includes(`[${KEY}\\*\\OpenWithProgids]`));
});

test('buildOpenWithRegFile: an extension that is not a clean token never becomes a key', () => {
  const text = buildOpenWithRegFile({
    register: [
      entry({ extensions: ['mp3]\r\n[HKEY_CURRENT_USER\\Software\\Evil', '..\\x', 'ok'] }),
    ],
    unregister: [],
    removeExtensions: [{ progId: 'Tweakable.k.1.a', extensions: ['a]b', 'gone'] }],
  });
  const keys = text.split('\r\n').filter((l) => l.startsWith('['));
  assert.ok(!keys.some((l) => l.includes('Evil') || l.includes('..') || l.includes('a]b')));
  assert.ok(keys.includes(`[${KEY}\\.ok\\OpenWithProgids]`));
  assert.ok(keys.includes(`[${KEY}\\.gone\\OpenWithProgids]`));
});

test('buildOpenWithRegFile: removeExtensions takes only the ProgID out of those lists', () => {
  const text = buildOpenWithRegFile({
    register: [entry({ extensions: ['mp3'] })],
    unregister: [],
    removeExtensions: [{ progId: 'Tweakable.my-kit.1.herb-garden', extensions: ['wav'] }],
  });
  const lines = text.split('\r\n');
  const at = lines.indexOf(`[${KEY}\\.wav\\OpenWithProgids]`);
  assert.ok(at > 0);
  assert.equal(lines[at + 1], '"Tweakable.my-kit.1.herb-garden"=-');
  // The extension's key itself (other apps listed there) is never deleted.
  assert.ok(!lines.includes(`[-${KEY}\\.wav\\OpenWithProgids]`));
  assert.ok(!lines.includes(`[-${KEY}\\.wav]`));
  assert.ok(lines.includes(`[${KEY}\\.mp3\\OpenWithProgids]`));
});

test('recordedOpenWithExtensions: the extensions a state file recorded, cleaned; [] otherwise', () => {
  assert.deepEqual(
    recordedOpenWithExtensions(openWithStateText(entry({ extensions: ['mp3', 'flac'] }))),
    ['mp3', 'flac'],
  );
  assert.deepEqual(recordedOpenWithExtensions('{"format":2,"progId":"x"}'), []);
  assert.deepEqual(recordedOpenWithExtensions('{"extensions":["ok","a]b"]}'), ['ok']);
  assert.deepEqual(recordedOpenWithExtensions('null'), []);
  assert.deepEqual(recordedOpenWithExtensions('not json'), []);
  assert.deepEqual(recordedOpenWithExtensions(null), []);
});

test('buildOpenWithRegFile: an app name can never leave its value', () => {
  const evil = 'x"\r\n[HKEY_CURRENT_USER\\Software\\Evil]\r\n@="pwn" \\';
  const text = buildOpenWithRegFile({
    register: [entry({ name: openWithName(evil, 'slug') })],
    unregister: [],
  });
  const lines = text.split('\r\n');
  assert.ok(!lines.some((l) => l.startsWith('[HKEY_CURRENT_USER\\Software\\Evil')));
  assert.ok(!lines.includes('@="pwn" \\'));
  // The raw (unsanitized) name too: line breaks are dropped, `"` and `\`
  // escaped.
  const raw = buildOpenWithRegFile({ register: [entry({ name: evil })], unregister: [] });
  for (const l of raw.split('\r\n').filter((x) => x.startsWith('"FriendlyAppName"='))) {
    assert.match(l, /^"FriendlyAppName"="(?:[^"\\]|\\.)*"$/, 'one well-formed quoted value');
  }
  assert.ok(!raw.split('\r\n').some((l) => l.startsWith('[HKEY_CURRENT_USER\\Software\\Evil')));
});

test('buildOpenWithRegFile: unregister deletes the ProgIDs + their catch-all values', () => {
  const text = buildOpenWithRegFile({
    register: [],
    unregister: ['Tweakable.k.1.a', 'Tweakable.k.1.b'],
  });
  const lines = text.split('\r\n');
  assert.ok(lines.includes(`[-${KEY}\\Tweakable.k.1.a]`));
  assert.ok(lines.includes(`[-${KEY}\\Tweakable.k.1.b]`));
  assert.ok(lines.includes('"Tweakable.k.1.a"=-'));
  assert.ok(lines.includes('"Tweakable.k.1.b"=-'));
  assert.ok(!text.includes('hex(0)'));
  assert.ok(
    !buildOpenWithRegFile({ register: [], unregister: [] }).includes('OpenWithProgids'),
    'nothing to do -> the catch-all is not touched',
  );
});

test('encodeRegFile: UTF-16LE with a byte-order mark (what reg import reads)', () => {
  const b = encodeRegFile('Ab é');
  assert.deepEqual([...b.subarray(0, 2)], [0xff, 0xfe]);
  assert.equal(b.subarray(2).toString('utf16le'), 'Ab é');
});

test('openWithStateText: stable for the same entry, different when anything changes', () => {
  assert.equal(openWithStateText(entry()), openWithStateText(entry()));
  assert.notEqual(openWithStateText(entry()), openWithStateText(entry({ name: 'Other' })));
  assert.notEqual(openWithStateText(entry()), openWithStateText(entry({ icon: 'C:\\i.ico,0' })));
  assert.notEqual(openWithStateText(entry()), openWithStateText(entry({ extensions: ['mp3'] })));
  assert.equal(
    JSON.parse(openWithStateText(entry())).format,
    OPEN_WITH_REG_FORMAT,
    'a registry layout change rewrites older registrations',
  );
});

test('buildOpenWithRegFile: link schemes = a Capabilities key listed in RegisteredApplications', () => {
  const lines = buildOpenWithRegFile({
    register: [entry({ urlSchemes: ['mailto', 'https', 'a"b'] })],
    unregister: [],
  }).split('\r\n');
  const key = `${KEY}\\Tweakable.my-kit.1.herb-garden`;
  const caps = lines.indexOf(`[${key}\\Capabilities]`);
  assert.ok(caps > lines.indexOf(`[-${key}]`), 'under the ProgID: deleted with it');
  assert.equal(lines[caps + 1], '"ApplicationName"="Herb garden"');
  // The links' handler is the SHORT link ProgID (Windows ignores a longer one).
  const link = openWithLinkProgId('Tweakable.my-kit.1.herb-garden');
  const urls = lines.indexOf(`[${key}\\Capabilities\\URLAssociations]`);
  assert.equal(lines[urls + 1], `"mailto"="${link}"`);
  assert.equal(lines[urls + 2], '', 'https and junk are never registered');
  const reg = lines.indexOf('[HKEY_CURRENT_USER\\Software\\RegisteredApplications]');
  assert.ok(reg > 0);
  assert.equal(
    lines[reg + 1],
    '"Tweakable.my-kit.1.herb-garden"="Software\\\\Classes\\\\Tweakable.my-kit.1.herb-garden\\\\Capabilities"',
  );
  // The link ProgID: replaced (deleted first), same name, icon and command.
  const linkKey = `${KEY}\\${link}`;
  const linkDel = lines.indexOf(`[-${linkKey}]`);
  const linkAt = lines.indexOf(`[${linkKey}]`);
  assert.ok(linkDel >= 0 && linkDel < linkAt, 'deleted first: nothing stale survives');
  assert.equal(lines[linkAt + 1], '@="Herb garden"');
  const appAt = lines.indexOf(`[${linkKey}\\Application]`);
  assert.equal(lines[appAt + 1], '"ApplicationName"="Herb garden"');
  assert.ok(lines.includes(`[${linkKey}\\DefaultIcon]`));
  const cmd = lines.indexOf(`[${linkKey}\\shell\\open\\command]`);
  assert.equal(
    lines[cmd + 1],
    '@="\\"C:\\\\x\\\\open-with\\\\herb-garden.exe\\" \\"C:\\\\x\\\\cores\\\\1\\\\tweakable.exe\\" --app=herb-garden \\"%1\\""',
  );
  // Never offered for files: the file lists name only the app's ProgID.
  assert.ok(!lines.includes(`"${link}"=hex(0):`));
});

test('openWithLinkProgId: short enough for Windows, stable, one per Kit + major + app', () => {
  const long = openWithProgId('tweakable-desktop', 1, 'tweakable-email-client');
  const link = openWithLinkProgId(long);
  assert.match(link, /^Tweakable\.url\.[0-9a-f]{10}$/);
  assert.ok(link.length <= LINK_PROGID_MAX_LENGTH, link);
  assert.ok(long.length > LINK_PROGID_MAX_LENGTH, 'the case it exists for: a long app ProgID');
  assert.equal(openWithLinkProgId(long), link, 'the same every launch');
  const others = [
    openWithProgId('tweakable-desktop', 2, 'tweakable-email-client'),
    openWithProgId('tweakable-desktop', 1, 'tweakable-alarms'),
    openWithProgId('other-kit', 1, 'tweakable-email-client'),
  ].map(openWithLinkProgId);
  assert.equal(new Set([link, ...others]).size, 4, 'another major, app or Kit: another ProgID');
});

test('buildOpenWithRegFile: no link scheme (any more) = out of RegisteredApplications', () => {
  const lines = buildOpenWithRegFile({ register: [entry()], unregister: [] }).split('\r\n');
  assert.ok(!lines.some((l) => l.includes('Capabilities')));
  const reg = lines.indexOf('[HKEY_CURRENT_USER\\Software\\RegisteredApplications]');
  assert.equal(lines[reg + 1], '"Tweakable.my-kit.1.herb-garden"=-');
  // A link ProgID left by an earlier registration goes too.
  const link = `${KEY}\\${openWithLinkProgId('Tweakable.my-kit.1.herb-garden')}`;
  assert.ok(lines.includes(`[-${link}]`));
  assert.ok(!lines.includes(`[${link}]`));
  const un = buildOpenWithRegFile({ register: [], unregister: ['Tweakable.k.1.a'] }).split('\r\n');
  const unReg = un.indexOf('[HKEY_CURRENT_USER\\Software\\RegisteredApplications]');
  assert.equal(un[unReg + 1], '"Tweakable.k.1.a"=-');
  assert.ok(un.includes(`[-${KEY}\\${openWithLinkProgId('Tweakable.k.1.a')}]`), 'unregister too');
});

test('recordedOpenWithUrlSchemes: the link schemes a state file recorded, cleaned', () => {
  assert.deepEqual(
    recordedOpenWithUrlSchemes(openWithStateText(entry({ urlSchemes: ['mailto'] }))),
    ['mailto'],
  );
  assert.deepEqual(recordedOpenWithUrlSchemes(openWithStateText(entry())), []);
  assert.deepEqual(recordedOpenWithUrlSchemes('{"urlSchemes":["http","x"]}'), []);
  assert.deepEqual(recordedOpenWithUrlSchemes(null), []);
});
