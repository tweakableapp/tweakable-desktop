// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: "make this app my default for <scheme>: links"
// (src/default-handler.ts) - the app's request line (untrusted: app code), the
// reply line, the freedesktop mimeapps.list rules, and the Windows reg output.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  defaultHandlerReplyLine,
  kdeEmailClient,
  kdeEmailClientIs,
  linuxDefaultFor,
  linuxEmaildefaultsFiles,
  linuxMimeappsFiles,
  mimeappsDefaults,
  parseDefaultHandlerRequest,
  parseRegProgIds,
  setKdeEmailClient,
  setMimeappsDefault,
  windowsDefaultAppsUri,
} from '../src/default-handler.ts';

test('parseDefaultHandlerRequest: a clean request', () => {
  assert.deepEqual(
    parseDefaultHandlerRequest(
      '[app] default handler {"id":"7","scheme":"MAILTO:","action":"status"}',
    ),
    { id: '7', scheme: 'mailto', action: 'status' },
  );
  assert.deepEqual(
    parseDefaultHandlerRequest(
      '  [app] default handler {"id":"a_b-1","scheme":"mailto","action":"set"}  ',
    ),
    { id: 'a_b-1', scheme: 'mailto', action: 'set' },
  );
});

test('parseDefaultHandlerRequest: anything else is not a request', () => {
  for (const line of [
    '[app] default handler',
    '[app] default handler not json',
    '[app] default handler {"id":"1","scheme":"https","action":"set"}',
    '[app] default handler {"id":"1","scheme":"mailto","action":"remove"}',
    '[app] default handler {"id":"a b","scheme":"mailto","action":"set"}',
    `[app] default handler {"id":"${'x'.repeat(33)}","scheme":"mailto","action":"set"}`,
    '[app] default handler {"scheme":"mailto","action":"set"}',
    '[app] default handler null',
    'log: [app] default handler {"id":"1","scheme":"mailto","action":"set"}',
  ]) {
    assert.equal(parseDefaultHandlerRequest(line), null, line);
  }
});

test('defaultHandlerReplyLine: one line', () => {
  const line = defaultHandlerReplyLine({
    id: '1',
    scheme: 'mailto',
    state: 'unavailable',
    reason: 'not-installed',
  });
  assert.equal(
    line,
    'tweakable:default-handler {"id":"1","scheme":"mailto","state":"unavailable","reason":"not-installed"}',
  );
});

test('defaultHandlerReplyLine: the page an app opens itself rides along (open)', () => {
  const uri = windowsDefaultAppsUri('Tweakable.my-kit.1.mail');
  assert.equal(uri, 'ms-settings:defaultapps?registeredAppUser=Tweakable.my-kit.1.mail');
  const line = defaultHandlerReplyLine({
    id: '2',
    scheme: 'mailto',
    state: 'not-default',
    opened: true,
    open: uri,
  });
  assert.ok(!line.includes('\n'), 'one line');
  assert.deepEqual(JSON.parse(line.slice('tweakable:default-handler '.length)).open, uri);
});

test('windowsDefaultAppsUri: the name is one encoded query value', () => {
  assert.equal(
    windowsDefaultAppsUri('a b&c=d'),
    'ms-settings:defaultapps?registeredAppUser=a%20b%26c%3Dd',
  );
});

test('linuxMimeappsFiles: desktop-specific first, config before data, user before system', () => {
  assert.deepEqual(
    linuxMimeappsFiles({ XDG_CURRENT_DESKTOP: 'KDE', XDG_CONFIG_DIRS: '/etc/xdg' }, '/home/u'),
    [
      '/home/u/.config/kde-mimeapps.list',
      '/home/u/.config/mimeapps.list',
      '/etc/xdg/kde-mimeapps.list',
      '/etc/xdg/mimeapps.list',
      '/home/u/.local/share/applications/kde-mimeapps.list',
      '/home/u/.local/share/applications/mimeapps.list',
      '/usr/local/share/applications/kde-mimeapps.list',
      '/usr/local/share/applications/mimeapps.list',
      '/usr/share/applications/kde-mimeapps.list',
      '/usr/share/applications/mimeapps.list',
    ],
  );
  assert.equal(
    linuxMimeappsFiles({ XDG_CONFIG_HOME: '/c', XDG_CURRENT_DESKTOP: '../x' }, '/home/u')[0],
    '/c/mimeapps.list',
    'an unsafe desktop name is ignored',
  );
});

const USER_LIST = [
  '[Added Associations]',
  'x-scheme-handler/mailto=email-client.desktop;org.mozilla.Thunderbird.desktop;',
  '',
  '[Default Applications]',
  'text/html=firefox.desktop',
  'x-scheme-handler/mailto=email-client.desktop;org.mozilla.Thunderbird.desktop;',
  '',
].join('\n');

test('mimeappsDefaults + linuxDefaultFor: the first EXISTING default wins, in file order', () => {
  assert.deepEqual(mimeappsDefaults(USER_LIST, 'x-scheme-handler/mailto'), [
    'email-client.desktop',
    'org.mozilla.Thunderbird.desktop',
  ]);
  assert.deepEqual(mimeappsDefaults(USER_LIST, 'image/png'), []);
  const exists = (id: string): boolean => id !== 'email-client.desktop';
  assert.equal(
    linuxDefaultFor([null, USER_LIST], 'x-scheme-handler/mailto', exists),
    'org.mozilla.Thunderbird.desktop',
    'a deleted desktop file is skipped',
  );
  assert.equal(
    linuxDefaultFor(
      ['[Default Applications]\nx-scheme-handler/mailto=a.desktop', USER_LIST],
      'x-scheme-handler/mailto',
      () => true,
    ),
    'a.desktop',
  );
  assert.equal(
    linuxDefaultFor([], 'x-scheme-handler/mailto', () => true),
    null,
  );
});

test('setMimeappsDefault: replaces the line in [Default Applications] only, keeps the rest', () => {
  const out = setMimeappsDefault(
    USER_LIST,
    'x-scheme-handler/mailto',
    'tweakable-app-mail-1.desktop',
  );
  assert.equal(
    out,
    [
      '[Added Associations]',
      'x-scheme-handler/mailto=email-client.desktop;org.mozilla.Thunderbird.desktop;',
      '',
      '[Default Applications]',
      'text/html=firefox.desktop',
      'x-scheme-handler/mailto=tweakable-app-mail-1.desktop;',
      '',
    ].join('\n'),
  );
  assert.deepEqual(mimeappsDefaults(out, 'x-scheme-handler/mailto'), [
    'tweakable-app-mail-1.desktop',
  ]);
});

test('setMimeappsDefault: adds the line to the group, or the group itself', () => {
  assert.equal(
    setMimeappsDefault(
      '[Default Applications]\ntext/html=f.desktop\n\n[Other]\na=b\n',
      'x-scheme-handler/mailto',
      'm.desktop',
    ),
    '[Default Applications]\ntext/html=f.desktop\nx-scheme-handler/mailto=m.desktop;\n\n[Other]\na=b\n',
  );
  assert.equal(
    setMimeappsDefault('[Added Associations]\na=b;\n', 'x-scheme-handler/mailto', 'm.desktop'),
    '[Added Associations]\na=b;\n\n[Default Applications]\nx-scheme-handler/mailto=m.desktop;\n',
  );
  assert.equal(
    setMimeappsDefault('', 'x-scheme-handler/mailto', 'm.desktop'),
    '[Default Applications]\nx-scheme-handler/mailto=m.desktop;\n',
  );
  assert.equal(
    setMimeappsDefault(
      '[Default Applications]\nx-scheme-handler/mailto=a.desktop\nx-scheme-handler/mailto=b.desktop\n',
      'x-scheme-handler/mailto',
      'm.desktop',
    ),
    '[Default Applications]\nx-scheme-handler/mailto=m.desktop;\n',
    'a duplicate line is dropped',
  );
});

/**
 * KDE's file as its Default Applications setting leaves it (a real one).
 */
const KDE_EMAILDEFAULTS = [
  '[Defaults]',
  'Profile=Default',
  '',
  '[PROFILE_Default]',
  'EmailAddress=',
  'EmailClient[$e]=org.mozilla.Thunderbird.desktop',
  'FullName=Ann',
  'TerminalClient=false',
  '',
].join('\n');

test('linuxEmaildefaultsFiles: the user config dir first, then each system one', () => {
  assert.deepEqual(linuxEmaildefaultsFiles({}, '/home/u'), [
    '/home/u/.config/emaildefaults',
    '/etc/xdg/emaildefaults',
  ]);
  assert.deepEqual(
    linuxEmaildefaultsFiles({ XDG_CONFIG_HOME: '/c', XDG_CONFIG_DIRS: '/a:rel:/b' }, '/home/u'),
    ['/c/emaildefaults', '/a/emaildefaults', '/b/emaildefaults'],
  );
});

test('kdeEmailClient: the profile client, flags dropped, user file before system', () => {
  assert.deepEqual(kdeEmailClient([KDE_EMAILDEFAULTS]), {
    profile: 'Default',
    client: 'org.mozilla.Thunderbird.desktop',
  });
  assert.deepEqual(
    kdeEmailClient(['[Defaults]\nProfile=Default\n', '[PROFILE_Default]\nEmailClient=kmail\n']),
    { profile: 'Default', client: 'kmail' },
    'a key the user file lacks comes from a system file',
  );
  assert.deepEqual(
    kdeEmailClient(['[Defaults]\nProfile=Work\n\n[PROFILE_Default]\nEmailClient=x.desktop\n']),
    { profile: 'Work', client: '' },
    'only the named profile counts',
  );
  assert.equal(kdeEmailClient([null, '[PROFILE_Default]\nEmailClient=x.desktop\n']), null);
  assert.equal(kdeEmailClient([]), null);
});

test('kdeEmailClientIs: none, or the app itself (desktop id or command first word)', () => {
  assert.equal(kdeEmailClientIs('', 'm.desktop'), true);
  assert.equal(kdeEmailClientIs('m.desktop', 'm.desktop'), true);
  assert.equal(kdeEmailClientIs('m.desktop %u', 'm.desktop'), true);
  assert.equal(kdeEmailClientIs('org.mozilla.Thunderbird.desktop', 'm.desktop'), false);
  assert.equal(kdeEmailClientIs('thunderbird %u', 'm.desktop'), false);
});

test('setKdeEmailClient: replaces the client in the profile, keeps the rest', () => {
  const out = setKdeEmailClient(KDE_EMAILDEFAULTS, 'Default', 'tweakable-app-mail-1.desktop');
  assert.equal(
    out,
    KDE_EMAILDEFAULTS.replace(
      'EmailClient[$e]=org.mozilla.Thunderbird.desktop',
      'EmailClient[$e]=tweakable-app-mail-1.desktop',
    ),
  );
  assert.deepEqual(kdeEmailClient([out]), {
    profile: 'Default',
    client: 'tweakable-app-mail-1.desktop',
  });
  assert.equal(
    setKdeEmailClient(
      '[PROFILE_Default]\nEmailClient=a\nEmailClient[$e]=b\n',
      'Default',
      'm.desktop',
    ),
    '[PROFILE_Default]\nEmailClient[$e]=m.desktop\n\n[Defaults]\nProfile=Default\n',
    'a duplicate is dropped, a missing profile line added',
  );
  assert.equal(
    setKdeEmailClient('', 'Default', 'm.desktop'),
    '[Defaults]\nProfile=Default\n\n[PROFILE_Default]\nEmailClient[$e]=m.desktop\n',
  );
});

test('parseRegProgIds: the ProgId values of a reg query output', () => {
  const out = [
    '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\mailto\\UserChoice',
    '    Hash    REG_SZ    abc=',
    '    ProgId    REG_SZ    Tweakable.tweakable-desktop.1.tweakable-email-client',
    '',
  ].join('\r\n');
  assert.deepEqual(parseRegProgIds(out), ['Tweakable.tweakable-desktop.1.tweakable-email-client']);
  assert.deepEqual(parseRegProgIds('ERROR: not found'), []);
});
