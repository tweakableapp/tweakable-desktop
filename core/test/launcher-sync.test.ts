// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: keeping an installed app's Start-menu entry in step with its
// name + icon (launcher-sync.ts).
//
// Checks the rule (a field follows the running copy only when the copy CHANGED
// it from the original; else the installed branding stays or comes back), the
// exact `.desktop` rewrite (only Name / Icon / the X-Tweakable-Original-*
// record, never Exec, never another group, a full restore gives back the
// installed text byte for byte), and the security guards (no newline can inject
// a key; an icon must really be a PNG / SVG; stale-icon cleanup never touches
// another app's icons).
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  assistantAppIdentity,
  assistantWindowTitle,
  MAX_ASSISTANT_ICON_BYTES,
  brandingNeedsRelaunch,
  DESKTOP_ORIGINAL_COMMENT_KEY,
  DESKTOP_ORIGINAL_ICON_KEY,
  DESKTOP_ORIGINAL_NAME_KEY,
  MAX_LAUNCHER_ICON_BYTES,
  customLauncherIconName,
  desktopEntryProgram,
  desktopEntryValue,
  manifestAppName,
  isCustomLauncherIconFile,
  isIdentityLauncherFor,
  isIdentityShortcutFor,
  isOwnLinuxAppLauncher,
  appMajorNameSuffix,
  isOwnMacLauncher,
  MAC_ORIGINAL_ICON_KEY,
  MAC_ORIGINAL_NAME_KEY,
  MAX_MAC_LAUNCHER_NAME_BYTES,
  macLauncherNameWithSuffix,
  macLauncherRecord,
  parseMacLauncherPlist,
  planMacLauncher,
  kitInstallGuid,
  parseRegShortcutName,
  parseWindowsShortcutRecord,
  macLauncherScriptProgram,
  pickMacLauncherBaseName,
  pickShortcutBaseName,
  type MacBundleAt,
  planLauncherBranding,
  planLinuxLauncherRemoval,
  planWindowsShortcut,
  pngSize,
  buildIco,
  rewriteDesktopEntryBranding,
  setDesktopEntryMimeTypes,
  setDesktopEntryWmClass,
  isCoreWindowEntry,
  isWindowEntryFor,
  syncedDesktopEntry,
  singleLineText,
  sniffLauncherIcon,
  windowsShortcutFileName,
  windowsShortcutNameWithSuffix,
} from '../src/launcher-sync.ts';
import { translator } from '../src/i18n.ts';
import { desktopEntryKey } from '../src/desktop-entry.ts';
import { macLauncherAppName } from '../src/install-app.ts';
import { SYMLINK_TEST } from './helpers.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PNG_B = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const svg = (s: string) => new TextEncoder().encode(s);

/**
 * The starter app's entry exactly as the Kit's install.sh writes it (the Kit
 * name + brand icon).
 */
const INSTALLED = [
  '[Desktop Entry]',
  'Type=Application',
  'Name=Tweakable Desktop v1',
  'Comment=Malleable applications development',
  'Exec="/home/u/.local/share/tweakable/tweakable-desktop/cores/1/tweakable" --app=starter-app %U',
  'Icon=tweakable-desktop-1',
  'Terminal=false',
  'Categories=Development;Utility;',
  'StartupWMClass=starter-app',
  '',
].join('\n');

const lineCount = (text: string, key: string) =>
  text.split('\n').filter((l) => l.startsWith(`${key}=`)).length;

test('singleLineText: one clean line, no escaping (the Windows shortcut description)', () => {
  assert.equal(singleLineText('Line one\r\nline\ttwo'), 'Line one line two');
  assert.equal(singleLineText('C:\\path'), 'C:\\path');
});

test('manifestAppName: the name the manifest declares, trimmed; else nothing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-manifest-name-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manifest = path.join(dir, 'tweakable.json');
  assert.equal(manifestAppName(dir), '');
  fs.writeFileSync(manifest, JSON.stringify({ name: '  Élevage de vers ' }));
  assert.equal(manifestAppName(dir), 'Élevage de vers');
  for (const text of [JSON.stringify({ name: '   ' }), JSON.stringify({ name: 7 }), '{', '[]']) {
    fs.writeFileSync(manifest, text);
    assert.equal(manifestAppName(dir), '', text);
  }
});

test('manifestAppName: a manifest planted as a link is not followed', SYMLINK_TEST, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-manifest-name-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, 'app');
  fs.mkdirSync(app);
  fs.writeFileSync(path.join(dir, 'outside.json'), JSON.stringify({ name: 'Outside' }));
  fs.symlinkSync(path.join(dir, 'outside.json'), path.join(app, 'tweakable.json'));
  assert.equal(manifestAppName(app), '');
});

test('desktopEntryValue: control characters can never start a new line (no key injection)', () => {
  assert.equal(desktopEntryValue('Notes app'), 'Notes app');
  assert.equal(desktopEntryValue('Notes\nExec=/bin/evil'), 'Notes Exec=/bin/evil');
  assert.equal(desktopEntryValue('a\r\nb\tc\u2028d\u0085e'), 'a b c d e');
  assert.equal(desktopEntryValue('  spaced   out  '), 'spaced out');
  assert.equal(desktopEntryValue('back\\slash'), 'back\\\\slash'); // escaped per the spec
  assert.equal(desktopEntryValue('\n\t '), '');
  assert.equal(Array.from(desktopEntryValue('x'.repeat(500))).length, 120);
});

test('sniffLauncherIcon: by content, PNG + SVG only, never empty or oversized', () => {
  assert.equal(sniffLauncherIcon(PNG), 'png');
  assert.equal(sniffLauncherIcon(svg('<svg xmlns="http://www.w3.org/2000/svg"/>')), 'svg');
  assert.equal(
    sniffLauncherIcon(
      svg('\uFEFF<?xml version="1.0"?>\n<!-- art -->\n<svg viewBox="0 0 1 1"></svg>'),
    ),
    'svg',
  );
  assert.equal(sniffLauncherIcon(JPEG), null);
  assert.equal(sniffLauncherIcon(svg('<html><svg></svg></html>')), null);
  assert.equal(sniffLauncherIcon(new Uint8Array()), null);
  const huge = new Uint8Array(MAX_LAUNCHER_ICON_BYTES + 1);
  huge.set(PNG);
  assert.equal(sniffLauncherIcon(huge), null);
});

test('customLauncherIconName: content-hashed per app; the cleanup match never crosses apps', () => {
  const a = customLauncherIconName('local-abc', PNG);
  assert.match(a, /^tweakable-custom-local-abc-[0-9a-f]{12}$/);
  assert.equal(customLauncherIconName('local-abc', PNG), a); // stable
  assert.notEqual(customLauncherIconName('local-abc', PNG_B), a); // a new icon -> a new name
  assert.ok(isCustomLauncherIconFile(`${a}.png`, 'local-abc'));
  assert.ok(isCustomLauncherIconFile(`${a}.svg`, 'local-abc'));
  // Another app whose slug starts the same, the receiver's installed icon,
  // other files: never matched.
  const other = customLauncherIconName('local-abc-def', PNG);
  assert.equal(isCustomLauncherIconFile(`${other}.png`, 'local-abc'), false);
  assert.equal(isCustomLauncherIconFile('tweakable-app-local-abc.png', 'local-abc'), false);
  assert.ok(isCustomLauncherIconFile(`${a}.ico`, 'local-abc')); // the Windows shortcut's .ico
  assert.equal(isCustomLauncherIconFile(`${a}.txt`, 'local-abc'), false);
});

test('planLauncherBranding: a field follows the copy only when the copy changed it', () => {
  const base = { copyName: 'Tweakable starter app', originalName: 'Tweakable starter app' };
  // Untouched copy: keep the installed branding.
  assert.deepEqual(planLauncherBranding({ ...base, copyIcon: PNG, originalIcon: PNG }), {
    name: null,
    comment: null,
    icon: null,
  });
  // A description the copy set (the original had none) follows; the same one as
  // the original does not.
  assert.equal(
    planLauncherBranding({
      ...base,
      copyDescription: 'My notes',
      copyIcon: null,
      originalIcon: null,
    }).comment,
    'My notes',
  );
  assert.equal(
    planLauncherBranding({
      ...base,
      copyDescription: 'My notes',
      originalDescription: 'My notes',
      copyIcon: null,
      originalIcon: null,
    }).comment,
    null,
  );
  // Renamed (whitespace-only differences do not count).
  assert.equal(
    planLauncherBranding({ ...base, copyName: 'Notes app', copyIcon: PNG, originalIcon: PNG }).name,
    'Notes app',
  );
  assert.equal(
    planLauncherBranding({
      ...base,
      copyName: ' Tweakable  starter app ',
      copyIcon: PNG,
      originalIcon: PNG,
    }).name,
    null,
  );
  // New icon (a real image) follows; a changed icon that is not a PNG/SVG does
  // not.
  const changed = planLauncherBranding({ ...base, copyIcon: PNG_B, originalIcon: PNG });
  assert.equal(changed.icon?.kind, 'png');
  assert.equal(planLauncherBranding({ ...base, copyIcon: JPEG, originalIcon: PNG }).icon, null);
  // No original to compare with (template gone): the copy's real icon is shown.
  assert.equal(
    planLauncherBranding({ ...base, copyIcon: PNG, originalIcon: null }).icon?.kind,
    'png',
  );
  // The name comes out escaped + single-line.
  assert.equal(
    planLauncherBranding({ ...base, copyName: 'X\nExec=evil', copyIcon: null, originalIcon: null })
      .name,
    'X Exec=evil',
  );
});

test('desktopEntryProgram: the Core an entry runs (quoted or not), so majors are told apart', () => {
  assert.equal(
    desktopEntryProgram(INSTALLED),
    '/home/u/.local/share/tweakable/tweakable-desktop/cores/1/tweakable',
  );
  // The other major's entry: same --app=starter-app, a different Core.
  const v2 = INSTALLED.replace('/cores/1/', '/cores/2/');
  assert.equal(isIdentityLauncherFor(v2, 'starter-app'), true);
  assert.notEqual(desktopEntryProgram(v2), desktopEntryProgram(INSTALLED));
  assert.equal(desktopEntryProgram('[Desktop Entry]\nExec=/x/tweakable --app=a\n'), '/x/tweakable');
  assert.equal(
    desktopEntryProgram('[Desktop Entry]\nExec="/my \\"odd\\" dir/tweakable" --app=a\n'),
    '/my "odd" dir/tweakable',
  );
  assert.equal(desktopEntryProgram('[Desktop Entry]\nExec="/unterminated --app=a\n'), null);
  assert.equal(desktopEntryProgram('[Desktop Entry]\nName=x\n'), null);
});

/**
 * The app uninstall runs on ONE Core; app-launchers.ts's isThisCoreExe compares
 * real paths, stubbed here by the major dir.
 */
const onCoreV1 = (program: string) => program.includes('/cores/1/');
const CORE_V1 = '/home/u/.local/share/tweakable/tweakable-desktop/cores/1/tweakable';

test('isOwnLinuxAppLauncher: THIS Core + this app (--app= or a per-copy --app-dir=), never another major', () => {
  assert.equal(isOwnLinuxAppLauncher(INSTALLED, 'starter-app', onCoreV1), true);
  // The other major's entry: same --app=starter-app, its own Core -> kept.
  const v2 = INSTALLED.replace('/cores/1/', '/cores/2/');
  assert.equal(isOwnLinuxAppLauncher(v2, 'starter-app', onCoreV1), false);
  // A per-copy entry through this app's on-disk dir, on this Core.
  const perCopy = `[Desktop Entry]\nExec="${CORE_V1}" --app-dir=/d/apps/starter-app/1/user-apps/work\n`;
  assert.equal(isOwnLinuxAppLauncher(perCopy, 'starter-app', onCoreV1), true);
  // Another app, a prefix of a longer slug, the Kit's --install-app handler, no
  // Exec: not this app's.
  assert.equal(isOwnLinuxAppLauncher(INSTALLED, 'other', onCoreV1), false);
  assert.equal(isOwnLinuxAppLauncher(INSTALLED, 'starter', onCoreV1), false);
  const handler = `[Desktop Entry]\nExec="${CORE_V1}" --install-app %f\n`;
  assert.equal(isOwnLinuxAppLauncher(handler, 'starter-app', onCoreV1), false);
  assert.equal(isOwnLinuxAppLauncher('[Desktop Entry]\nName=x\n', 'starter-app', onCoreV1), false);
  // Only the [Desktop Entry] group's Exec counts, not an action's.
  const action = `[Desktop Entry]\nExec=/usr/bin/other\n\n[Desktop Action x]\nExec="${CORE_V1}" --app=starter-app\n`;
  assert.equal(isOwnLinuxAppLauncher(action, 'starter-app', onCoreV1), false);
  // An invalid slug never matches (it would become a regex).
  assert.equal(isOwnLinuxAppLauncher(INSTALLED, '.*', onCoreV1), false);
});

test('planLinuxLauncherRemoval: removes this Core entries only; an icon a kept entry uses stays', () => {
  const entry = (major: number, icon: string, extra = '') =>
    [
      '[Desktop Entry]',
      `Exec="${CORE_V1.replace('/cores/1/', `/cores/${major}/`)}" --app=my-app %U`,
      `Icon=${icon}`,
      extra,
      '',
    ].join('\n');
  // Both majors' receiver entries share tweakable-app-my-app: uninstalling on
  // v1 keeps v2's entry AND the icon.
  const shared = planLinuxLauncherRemoval(
    [
      { file: 'a-1.desktop', text: entry(1, 'tweakable-app-my-app') },
      { file: 'a-2.desktop', text: entry(2, 'tweakable-app-my-app') },
    ],
    'my-app',
    onCoreV1,
  );
  assert.deepEqual(shared, { remove: ['a-1.desktop'], icons: [] });
  // Alone on this Core: the entry + its icon go. A synced custom icon also
  // takes the recorded installed one.
  const custom = planLinuxLauncherRemoval(
    [
      {
        file: 'a-1.desktop',
        text: entry(
          1,
          'tweakable-custom-my-app-0123456789ab',
          `${DESKTOP_ORIGINAL_ICON_KEY}=tweakable-app-my-app`,
        ),
      },
      { file: 'other.desktop', text: INSTALLED },
    ],
    'my-app',
    onCoreV1,
  );
  assert.deepEqual(custom, {
    remove: ['a-1.desktop'],
    icons: ['tweakable-custom-my-app-0123456789ab', 'tweakable-app-my-app'],
  });
  // The other major's entry, synced to a custom icon, still vouches for its
  // RECORDED installed icon.
  const keptOriginal = planLinuxLauncherRemoval(
    [
      { file: 'a-1.desktop', text: entry(1, 'tweakable-app-my-app') },
      {
        file: 'a-2.desktop',
        text: entry(
          2,
          'tweakable-custom-my-app-ba9876543210',
          `${DESKTOP_ORIGINAL_ICON_KEY}=tweakable-app-my-app`,
        ),
      },
    ],
    'my-app',
    onCoreV1,
  );
  assert.deepEqual(keptOriginal, { remove: ['a-1.desktop'], icons: [] });
  // A path-like Icon (absolute, relative, dot-led) is never handed back to be
  // joined under hicolor/.
  for (const icon of ['/usr/share/pixmaps/x.png', '../../evil', '.hidden', 'a\\b']) {
    assert.deepEqual(
      planLinuxLauncherRemoval([{ file: 'a-1.desktop', text: entry(1, icon) }], 'my-app', onCoreV1),
      { remove: ['a-1.desktop'], icons: [] },
    );
  }
  // `only` narrows what is removed (the receiver replaces the identity entry,
  // never a per-copy one); the per-copy entry kept this way still vouches for
  // its icon.
  const perCopy = `[Desktop Entry]\nExec="${CORE_V1}" --app-dir=/d/apps/my-app/1/user-apps/work\nIcon=shared\n`;
  assert.deepEqual(
    planLinuxLauncherRemoval(
      [
        { file: 'a-1.desktop', text: entry(1, 'shared') },
        { file: 'copy.desktop', text: perCopy },
      ],
      'my-app',
      onCoreV1,
      (text) => isIdentityLauncherFor(text, 'my-app'),
    ),
    { remove: ['a-1.desktop'], icons: [] },
  );
  // Nothing of this app on this Core: nothing removed.
  assert.deepEqual(
    planLinuxLauncherRemoval(
      [{ file: 'a-2.desktop', text: entry(2, 'tweakable-app-my-app') }],
      'my-app',
      onCoreV1,
    ),
    { remove: [], icons: [] },
  );
});

test('isIdentityLauncherFor: only the shared --app=<appSlug> entry of exactly that app', () => {
  assert.ok(isIdentityLauncherFor(INSTALLED, 'starter-app'));
  assert.equal(isIdentityLauncherFor(INSTALLED, 'starter'), false);
  assert.equal(
    isIdentityLauncherFor(
      INSTALLED.replace('--app=starter-app', '--app=starter-app-2'),
      'starter-app',
    ),
    false,
  );
  // A per-copy launcher and the Kit's file handler are not the app entry.
  assert.equal(
    isIdentityLauncherFor(
      '[Desktop Entry]\nExec=/x/tweakable --app-dir=/h/apps/starter-app/1/user-apps/copy\n',
      'starter-app',
    ),
    false,
  );
  assert.equal(
    isIdentityLauncherFor('[Desktop Entry]\nExec=/x/tweakable --install-app %f\n', 'starter-app'),
    false,
  );
  // Exec outside the [Desktop Entry] group does not count.
  assert.equal(
    isIdentityLauncherFor(
      '[Desktop Action x]\nExec=/x/tweakable --app=starter-app\n',
      'starter-app',
    ),
    false,
  );
});

test('rewriteDesktopEntryBranding: customize, stay idempotent, restore field by field, back to exact text', () => {
  const custom = rewriteDesktopEntryBranding(INSTALLED, {
    name: 'Notes app',
    iconName: 'tweakable-custom-starter-app-0123456789ab',
  });
  assert.equal(desktopEntryKey(custom, 'Name'), 'Notes app');
  assert.equal(desktopEntryKey(custom, 'Icon'), 'tweakable-custom-starter-app-0123456789ab');
  assert.equal(desktopEntryKey(custom, DESKTOP_ORIGINAL_NAME_KEY), 'Tweakable Desktop v1');
  assert.equal(desktopEntryKey(custom, DESKTOP_ORIGINAL_ICON_KEY), 'tweakable-desktop-1');
  // Exec (and every other key) is untouched.
  assert.equal(desktopEntryKey(custom, 'Exec'), desktopEntryKey(INSTALLED, 'Exec'));
  assert.equal(desktopEntryKey(custom, 'StartupWMClass'), 'starter-app');
  assert.ok(custom.endsWith('\n'));

  // Same branding again: the very same string (the caller then skips the
  // write + cache refresh).
  assert.equal(
    rewriteDesktopEntryBranding(custom, {
      name: 'Notes app',
      iconName: 'tweakable-custom-starter-app-0123456789ab',
    }),
    custom,
  );

  // Name back to the original, icon still custom: the name comes from the
  // record, which stays.
  const iconOnly = rewriteDesktopEntryBranding(custom, {
    name: null,
    iconName: 'tweakable-custom-starter-app-0123456789ab',
  });
  assert.equal(desktopEntryKey(iconOnly, 'Name'), 'Tweakable Desktop v1');
  assert.equal(desktopEntryKey(iconOnly, DESKTOP_ORIGINAL_ICON_KEY), 'tweakable-desktop-1');

  // Both back to the original: exactly the installed text (the record is
  // dropped).
  assert.equal(rewriteDesktopEntryBranding(iconOnly, { name: null, iconName: null }), INSTALLED);
  // An untouched entry asked for the installed branding is left as-is.
  assert.equal(rewriteDesktopEntryBranding(INSTALLED, { name: null, iconName: null }), INSTALLED);
});

/**
 * The receiver's entry for an app with no description of its own: the generic
 * Comment + its French variant.
 */
const RECEIVED = [
  '[Desktop Entry]',
  'Type=Application',
  'Name=Notes app',
  'Comment=A Tweakable app',
  'Comment[fr]=Une application Tweakable',
  'Exec="/x/tweakable" --app=local-abc %U',
  'Icon=tweakable-app-local-abc',
  'Terminal=false',
  '',
].join('\n');

test('rewriteDesktopEntryBranding: a custom description replaces Comment AND its locales, then restores them', () => {
  const custom = rewriteDesktopEntryBranding(RECEIVED, {
    name: null,
    iconName: null,
    comment: 'Notes for my garden',
  });
  // The French variant must not keep showing the generic text under a French
  // locale.
  assert.equal(desktopEntryKey(custom, 'Comment'), 'Notes for my garden');
  assert.equal(desktopEntryKey(custom, 'Comment[fr]'), 'Notes for my garden');
  assert.equal(desktopEntryKey(custom, DESKTOP_ORIGINAL_COMMENT_KEY), 'A Tweakable app');
  assert.equal(
    desktopEntryKey(custom, `${DESKTOP_ORIGINAL_COMMENT_KEY}[fr]`),
    'Une application Tweakable',
  );
  assert.equal(desktopEntryKey(custom, 'Name'), 'Notes app'); // untouched field
  // Idempotent, then back to the exact installed text (localized original
  // included).
  assert.equal(
    rewriteDesktopEntryBranding(custom, {
      name: null,
      iconName: null,
      comment: 'Notes for my garden',
    }),
    custom,
  );
  assert.equal(
    rewriteDesktopEntryBranding(custom, { name: null, iconName: null, comment: null }),
    RECEIVED,
  );
  // The starter's entry has no Comment[fr]: a custom description is just its
  // Comment.
  const starter = rewriteDesktopEntryBranding(INSTALLED, {
    name: null,
    iconName: null,
    comment: 'Mine',
  });
  assert.equal(desktopEntryKey(starter, 'Comment'), 'Mine');
  assert.equal(desktopEntryKey(starter, 'Comment[fr]'), undefined);
  assert.equal(
    rewriteDesktopEntryBranding(starter, { name: null, iconName: null, comment: null }),
    INSTALLED,
  );
});

// The same app installed on two Kit majors has two menu entries; they are told
// apart by the app's own version major, plus the Kit major only when both
// installs carry the same app major.
test('appMajorNameSuffix: the app major only when another Kit major has the app, Kit major on a tie', () => {
  const s = (
    own: number,
    installed: { kitMajor: number; appMajor: number | null }[],
    slug = 'my-app',
  ) => appMajorNameSuffix(slug, own, installed, 'starter-app');
  // One major only (the normal case), or this major not installed: no suffix.
  assert.equal(s(1, [{ kitMajor: 1, appMajor: 1 }]), '');
  assert.equal(s(1, [{ kitMajor: 2, appMajor: 2 }]), '');
  assert.equal(s(1, []), '');
  // Two majors with different app majors: each entry shows its own app major.
  const two = [
    { kitMajor: 1, appMajor: 1 },
    { kitMajor: 2, appMajor: 2 },
  ];
  assert.equal(s(1, two), '1');
  assert.equal(s(2, two), '2');
  // The app major does not follow the Kit major.
  assert.equal(
    s(2, [
      { kitMajor: 1, appMajor: 3 },
      { kitMajor: 2, appMajor: 4 },
    ]),
    '4',
  );
  // Same app major on both Kit majors (or an unreadable one): add the Kit
  // major.
  const tie = [
    { kitMajor: 1, appMajor: 1 },
    { kitMajor: 2, appMajor: 1 },
  ];
  assert.equal(s(1, tie), '1 (Kit v1)');
  assert.equal(s(2, tie), '1 (Kit v2)');
  assert.equal(
    s(2, [
      { kitMajor: 1, appMajor: null },
      { kitMajor: 2, appMajor: 2 },
    ]),
    '2 (Kit v2)',
  );
  assert.equal(
    s(2, [
      { kitMajor: 1, appMajor: 1 },
      { kitMajor: 2, appMajor: null },
    ]),
    '(Kit v2)',
  );
  // The Kit's starter: the Kit installer already names its launchers per Kit
  // major ("<Kit> v1").
  assert.equal(s(1, two, 'starter-app'), '');
});

test('rewriteDesktopEntryBranding: a name suffix on every Name, recorded without it, dropped back to exact text', () => {
  const installed = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=My app',
    'Name[fr]=Mon application',
    'Comment=A Tweakable app',
    'Exec="/d/cores/2/tweakable" --app=my-app %U',
    'Icon=tweakable-app-my-app-2',
    '',
  ].join('\n');
  const suffixed = rewriteDesktopEntryBranding(installed, {
    name: null,
    iconName: null,
    comment: null,
    nameSuffix: '2',
  });
  assert.equal(desktopEntryKey(suffixed, 'Name'), 'My app 2');
  assert.equal(desktopEntryKey(suffixed, 'Name[fr]'), 'Mon application 2');
  // The record holds the installed names, not the suffixed ones.
  assert.equal(desktopEntryKey(suffixed, `${DESKTOP_ORIGINAL_NAME_KEY}`), 'My app');
  assert.equal(desktopEntryKey(suffixed, `${DESKTOP_ORIGINAL_NAME_KEY}[fr]`), 'Mon application');
  // Idempotent; a renamed copy keeps the suffix; a new suffix replaces the old
  // one (never stacks).
  assert.equal(
    rewriteDesktopEntryBranding(suffixed, {
      name: null,
      iconName: null,
      comment: null,
      nameSuffix: '2',
    }),
    suffixed,
  );
  const renamed = rewriteDesktopEntryBranding(suffixed, {
    name: 'Veggie',
    iconName: null,
    comment: null,
    nameSuffix: '2',
  });
  assert.equal(desktopEntryKey(renamed, 'Name'), 'Veggie 2');
  assert.equal(desktopEntryKey(renamed, 'Name[fr]'), 'Veggie 2');
  const tie = rewriteDesktopEntryBranding(suffixed, {
    name: null,
    iconName: null,
    comment: null,
    nameSuffix: '1 (Kit v2)',
  });
  assert.equal(desktopEntryKey(tie, 'Name'), 'My app 1 (Kit v2)');
  // The other major uninstalled: no suffix -> exactly the installed text again.
  assert.equal(
    rewriteDesktopEntryBranding(suffixed, {
      name: null,
      iconName: null,
      comment: null,
      nameSuffix: '',
    }),
    installed,
  );
  // A hostile suffix stays on its line.
  const hostile = rewriteDesktopEntryBranding(installed, {
    name: null,
    iconName: null,
    comment: null,
    nameSuffix: '2\nExec=evil',
  });
  assert.equal(lineCount(hostile, 'Exec'), 1);
});

test('rewriteDesktopEntryBranding: a hostile name cannot add a line; other groups are untouched', () => {
  const withAction = `${INSTALLED}\n[Desktop Action new]\nName=New window\nExec=/x/tweakable --app=starter-app --new\n`;
  const hostile = rewriteDesktopEntryBranding(withAction, {
    name: desktopEntryValue('Notes\nExec=/bin/evil\nX=1'),
    iconName: null,
  });
  // Still exactly one Exec in the entry group and one in the action group; the
  // name stayed on its line.
  assert.equal(lineCount(hostile, 'Exec'), 2);
  assert.equal(desktopEntryKey(hostile, 'Exec'), desktopEntryKey(INSTALLED, 'Exec'));
  assert.equal(desktopEntryKey(hostile, 'Name'), 'Notes Exec=/bin/evil X=1');
  assert.ok(hostile.includes('[Desktop Action new]\nName=New window\n'));
  // The record keys land INSIDE the entry group (before the blank separator),
  // not in the action group.
  const groupText = hostile.split('[Desktop Action new]')[0];
  assert.ok(groupText.includes(`${DESKTOP_ORIGINAL_NAME_KEY}=Tweakable Desktop v1\n`));
  // No [Desktop Entry] group at all: nothing to do.
  assert.equal(rewriteDesktopEntryBranding('Name=x\n', { name: 'y', iconName: null }), 'Name=x\n');
});

test("setDesktopEntryWmClass: StartupWMClass follows the app's name (its Electron window class)", () => {
  // The installed slug -> the app name the window really carries; nothing else
  // in the file moves.
  const named = setDesktopEntryWmClass(INSTALLED, 'Tweakable starter app');
  assert.equal(desktopEntryKey(named, 'StartupWMClass'), 'Tweakable starter app');
  assert.equal(
    named,
    INSTALLED.replace('StartupWMClass=starter-app', 'StartupWMClass=Tweakable starter app'),
  );
  // Already right, or no usable name: the very same string back.
  assert.equal(setDesktopEntryWmClass(named, 'Tweakable starter app'), named);
  assert.equal(setDesktopEntryWmClass(INSTALLED, null), INSTALLED);
  assert.equal(setDesktopEntryWmClass(INSTALLED, ' \n '), INSTALLED);
  // No StartupWMClass yet: added inside the entry group, before the blank
  // line + the next group.
  const without = `${INSTALLED.replace('StartupWMClass=starter-app\n', '')}\n[Desktop Action new]\nName=New\n`;
  const added = setDesktopEntryWmClass(without, 'Notes');
  assert.equal(lineCount(added, 'StartupWMClass'), 1);
  assert.ok(added.split('[Desktop Action new]')[0].endsWith('StartupWMClass=Notes\n\n'));
  // Duplicates collapse to one; a hostile name stays on its own line (no
  // injected key).
  const dup = setDesktopEntryWmClass(`${INSTALLED}StartupWMClass=other\n`, 'Notes\nExec=/bin/evil');
  assert.equal(lineCount(dup, 'StartupWMClass'), 1);
  assert.equal(lineCount(dup, 'Exec'), 1);
  assert.equal(desktopEntryKey(dup, 'StartupWMClass'), 'Notes Exec=/bin/evil');
  // No [Desktop Entry] group at all: nothing to do.
  assert.equal(setDesktopEntryWmClass('Name=x\n', 'y'), 'Name=x\n');
});

/**
 * The starter app window's hidden entry exactly as the Kit's install.sh writes
 * it (the app's own name + icon).
 */
const WINDOW_ENTRY = [
  '[Desktop Entry]',
  'Type=Application',
  'Name=Tweakable starter app',
  'Exec="/home/u/.local/share/tweakable/tweakable-desktop/cores/1/tweakable-launch" --app=starter-app %U',
  'Icon=tweakable-desktop-1-app',
  'Terminal=false',
  'NoDisplay=true',
  'StartupWMClass=Tweakable starter app',
  'X-Tweakable-Window-Of=starter-app',
  '',
].join('\n');

test('syncedDesktopEntry: the hidden window entry always shows the copy, and claims its window', () => {
  assert.equal(isWindowEntryFor(WINDOW_ENTRY, 'starter-app'), true);
  assert.equal(isWindowEntryFor(WINDOW_ENTRY, 'other'), false);
  assert.equal(isWindowEntryFor(INSTALLED, 'starter-app'), false);
  const base = {
    appSlug: 'starter-app',
    plan: { name: null, comment: null },
    hasWindowEntry: true,
  };
  // Renamed + a new icon: name, icon AND class follow the copy.
  const renamed = syncedDesktopEntry(WINDOW_ENTRY, {
    ...base,
    plan: { name: 'Notes app', comment: null },
    iconName: 'tweakable-custom-starter-app-0123456789ab',
    appName: 'Notes app',
  });
  assert.equal(desktopEntryKey(renamed, 'Name'), 'Notes app');
  assert.equal(desktopEntryKey(renamed, 'Icon'), 'tweakable-custom-starter-app-0123456789ab');
  assert.equal(desktopEntryKey(renamed, 'StartupWMClass'), 'Notes app');
  assert.equal(desktopEntryKey(renamed, 'NoDisplay'), 'true');
  assert.equal(desktopEntryKey(renamed, 'Exec'), desktopEntryKey(WINDOW_ENTRY, 'Exec'));
  // Back to the original name + icon: exactly the installed text again.
  assert.equal(
    syncedDesktopEntry(renamed, { ...base, iconName: null, appName: 'Tweakable starter app' }),
    WINDOW_ENTRY,
  );
  // Unchanged copy: the very same string.
  assert.equal(
    syncedDesktopEntry(WINDOW_ENTRY, { ...base, iconName: null, appName: 'Tweakable starter app' }),
    WINDOW_ENTRY,
  );
});

/**
 * The core windows' hidden entry exactly as the Kit's install.sh writes it
 * (same Exec, the brand icon).
 */
const CORE_WINDOW_ENTRY = [
  '[Desktop Entry]',
  'Type=Application',
  'Name=Tweakable',
  'Exec="/home/u/.local/share/tweakable/tweakable-desktop/cores/1/tweakable-launch" --app=starter-app %U',
  'Icon=tweakable-desktop-1',
  'Terminal=false',
  'NoDisplay=true',
  'StartupWMClass=tweakable-desktop-core',
  '',
].join('\n');

test('syncedDesktopEntry: the core windows entry keeps the brand, and an older rebranding is undone', () => {
  const core = 'tweakable-desktop-core';
  assert.equal(isCoreWindowEntry(CORE_WINDOW_ENTRY, core), true);
  assert.equal(isCoreWindowEntry(WINDOW_ENTRY, core), false);
  assert.equal(isCoreWindowEntry(CORE_WINDOW_ENTRY, null), false);
  const input = {
    appSlug: 'starter-app',
    plan: { name: 'Audio player', comment: 'Plays music' },
    iconName: 'tweakable-custom-starter-app-0123456789ab',
    appName: 'Audio player',
    hasWindowEntry: true,
    nameSuffix: '2',
    coreWmClass: core,
  };
  // A renamed + re-iconed copy never reaches it: the very same string.
  assert.equal(syncedDesktopEntry(CORE_WINDOW_ENTRY, input), CORE_WINDOW_ENTRY);
  // What an older core wrote (the copy's name + icon on it): back to exactly
  // the installed text.
  const rebranded = syncedDesktopEntry(CORE_WINDOW_ENTRY, { ...input, coreWmClass: null });
  assert.equal(desktopEntryKey(rebranded, 'Icon'), 'tweakable-custom-starter-app-0123456789ab');
  assert.equal(syncedDesktopEntry(rebranded, input), CORE_WINDOW_ENTRY);
});

test('syncedDesktopEntry: the visible entry claims the window only when there is no hidden window entry', () => {
  const input = {
    appSlug: 'starter-app',
    plan: { name: 'Notes app', comment: null },
    iconName: null,
    appName: 'Notes app',
  };
  // The Kit's starter (a window entry exists): branded, but its class stays the
  // slug no window carries.
  const kit = syncedDesktopEntry(INSTALLED, { ...input, hasWindowEntry: true });
  assert.equal(desktopEntryKey(kit, 'Name'), 'Notes app');
  assert.equal(desktopEntryKey(kit, 'StartupWMClass'), 'starter-app');
  // An app installed from a file (its entry IS the app): it claims the window
  // by the app's name.
  const app = syncedDesktopEntry(INSTALLED, { ...input, hasWindowEntry: false });
  assert.equal(desktopEntryKey(app, 'Name'), 'Notes app');
  assert.equal(desktopEntryKey(app, 'StartupWMClass'), 'Notes app');
});

test('brandingNeedsRelaunch: a new name / icon (path or bytes) relaunches; version + description do not', () => {
  const m = (o: object) => JSON.stringify({ name: 'Notes app', icon: 'assets/icon.png', ...o });
  const base = m({});
  // Only a version bump / a description / other files: the in-place reload is
  // enough.
  assert.equal(brandingNeedsRelaunch(['tweakable.json'], base, m({ version: '1.2.4' })), false);
  assert.equal(brandingNeedsRelaunch(['tweakable.json'], base, m({ description: 'Mine' })), false);
  assert.equal(brandingNeedsRelaunch(['src/routes/+page.svelte'], base, base), false);
  // A rename (trim-insensitive) and an icon path change do.
  assert.equal(brandingNeedsRelaunch(['tweakable.json'], base, m({ name: 'Garden' })), true);
  assert.equal(brandingNeedsRelaunch(['tweakable.json'], base, m({ name: ' Notes app ' })), false);
  // macOS's menu-bar name (shortName) too: the app bundle is rebuilt at the
  // restart.
  assert.equal(brandingNeedsRelaunch(['tweakable.json'], base, m({ shortName: 'Notes' })), true);
  assert.equal(
    brandingNeedsRelaunch(
      ['tweakable.json'],
      m({ shortName: 'Notes' }),
      m({ shortName: 'Notes ' }),
    ),
    false,
  );
  assert.equal(
    brandingNeedsRelaunch(['tweakable.json'], base, m({ icon: 'assets/new.png' })),
    true,
  );
  assert.equal(
    brandingNeedsRelaunch(['tweakable.json'], base, m({ icon: './assets/icon.png' })),
    false,
  );
  // The same icon path overwritten with new bytes (the file is in the diff)
  // does too.
  assert.equal(brandingNeedsRelaunch(['assets/icon.png'], base, base), true);
  // An unreadable / missing manifest on one side counts as a change of
  // identity.
  assert.equal(brandingNeedsRelaunch(['tweakable.json'], base, '{ not json'), true);
  assert.equal(brandingNeedsRelaunch([], null, null), false);
});

// ---- Windows: the `.lnk` shortcuts ------------------------------------------

const CORE_EXE =
  'C:\\Users\\u\\AppData\\Local\\Tweakable\\tweakable-desktop\\cores\\1\\tweakable.exe';

/**
 * The starter's Start-menu shortcut as the Kit's NSIS installer makes it (the
 * Kit name + the exe's icon).
 */
const INSTALLED_LNK = {
  name: 'Tweakable Desktop v1.0.8',
  description: 'Malleable applications development',
  icon: CORE_EXE,
  iconIndex: 0,
};

/**
 * A PNG signature + IHDR of a given size (enough for pngSize / buildIco, which
 * never decode pixels).
 */
function pngOf(width: number, height: number, extra = 4): Uint8Array {
  const b = Buffer.alloc(24 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return new Uint8Array(b);
}

test('isIdentityShortcutFor: this Core exe (any case / slash) + --app=<appSlug> as a whole token', () => {
  const link = { target: CORE_EXE, args: '--app=starter-app' };
  assert.equal(isIdentityShortcutFor(link, CORE_EXE, 'starter-app'), true);
  const upperSlashed = CORE_EXE.toUpperCase().replace(/\\/g, '/');
  assert.equal(isIdentityShortcutFor(link, upperSlashed, 'starter-app'), true);
  // Another major's Core (its own exe) is NOT this app's entry on this Core.
  const v2 = CORE_EXE.replace('\\cores\\1\\', '\\cores\\2\\');
  assert.equal(isIdentityShortcutFor(link, v2, 'starter-app'), false);
  // A prefix of a longer slug, a per-copy --app-dir shortcut, no args, another
  // program: not matched.
  const other = (target: string, args?: string) =>
    isIdentityShortcutFor({ target, args }, CORE_EXE, 'starter-app');
  assert.equal(other(CORE_EXE, '--app=starter-app2'), false);
  assert.equal(other(CORE_EXE, '--app-dir=C:\\x'), false);
  assert.equal(other(CORE_EXE), false);
  assert.equal(other('C:\\Windows\\notepad.exe', '--app=starter-app'), false);
  // An invalid slug never matches (it would become a regex).
  assert.equal(isIdentityShortcutFor(link, CORE_EXE, '.*'), false);
});

test('windowsShortcutFileName: a safe file name, or null', () => {
  assert.equal(windowsShortcutFileName('Notes app'), 'Notes app');
  assert.equal(windowsShortcutFileName('a/b\\c:d*e?f"g<h>i|j'), 'abcdefghij');
  assert.equal(windowsShortcutFileName('Line\none'), 'Line one');
  assert.equal(windowsShortcutFileName('Trailing dots...  '), 'Trailing dots');
  // separators gone: no traversal
  assert.equal(windowsShortcutFileName('..\\..\\evil'), '....evil');
  for (const bad of ['', '   ', '...', '<>|', 'CON', 'nul', 'Com1', 'LPT9', 'aux.txt', 'nul .x']) {
    assert.equal(windowsShortcutFileName(bad), null, JSON.stringify(bad));
  }
  // only the exact device names are reserved
  assert.equal(windowsShortcutFileName('Console'), 'Console');
});

test('planWindowsShortcut: a changed field follows the copy, the installed values are recorded', () => {
  const ico = 'C:\\apps\\starter-app\\1\\tweakable-custom-starter-app-0123456789ab.ico';
  const plan = planLauncherBranding({
    copyName: 'Garden planner',
    originalName: 'Tweakable starter app',
    copyDescription: 'Plan my garden',
    originalDescription: undefined,
    copyIcon: PNG_B,
    originalIcon: PNG,
  });
  const r = planWindowsShortcut({ current: INSTALLED_LNK, recorded: null, plan, customIcon: ico });
  assert.deepEqual(r.next, {
    name: 'Garden planner',
    description: 'Plan my garden',
    icon: ico,
    iconIndex: 0,
  });
  assert.deepEqual(
    r.record,
    INSTALLED_LNK,
    'the installed values are recorded on the first change',
  );
});

test('planWindowsShortcut: unchanged fields keep / get back the installed values; all back = no record', () => {
  const unchanged = planLauncherBranding({
    copyName: 'Tweakable starter app',
    originalName: 'Tweakable starter app',
    copyIcon: PNG,
    originalIcon: PNG,
  });
  // Never customized: nothing moves, nothing is recorded.
  assert.deepEqual(
    planWindowsShortcut({
      current: INSTALLED_LNK,
      recorded: null,
      plan: unchanged,
      customIcon: null,
    }),
    { next: INSTALLED_LNK, record: null },
  );
  // A copy back to the original after a rename: the recorded values come back
  // and the record goes.
  const renamed = { ...INSTALLED_LNK, name: 'Garden planner', description: 'Plan my garden' };
  assert.deepEqual(
    planWindowsShortcut({
      current: renamed,
      recorded: INSTALLED_LNK,
      plan: unchanged,
      customIcon: null,
    }),
    { next: INSTALLED_LNK, record: null },
  );
  // Only the name changed: icon + description stay installed, and the record is
  // kept - taken from the RECORD, not from the current shortcut (which already
  // shows a custom name).
  const onlyName = planLauncherBranding({
    copyName: 'Other',
    originalName: 'Tweakable starter app',
    copyIcon: PNG,
    originalIcon: PNG,
  });
  const r = planWindowsShortcut({
    current: renamed,
    recorded: INSTALLED_LNK,
    plan: onlyName,
    customIcon: null,
  });
  assert.deepEqual(r.next, { ...INSTALLED_LNK, name: 'Other' });
  assert.deepEqual(r.record, INSTALLED_LNK);
});

test('planWindowsShortcut: an unusable name or a non-convertible icon keeps the installed one', () => {
  const plan = planLauncherBranding({
    copyName: 'CON',
    originalName: 'Tweakable starter app',
    copyIcon: svg('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    originalIcon: PNG,
  });
  // The SVG icon has no .ico (customIcon null) and the reserved name is
  // refused: nothing changes.
  assert.deepEqual(
    planWindowsShortcut({ current: INSTALLED_LNK, recorded: null, plan, customIcon: null }),
    { next: INSTALLED_LNK, record: null },
  );
  // A backslash in a description shows as ONE backslash (the .desktop escaping
  // is undone).
  const desc = planLauncherBranding({
    copyName: null,
    originalName: null,
    copyDescription: 'C:\\data',
    originalDescription: '',
    copyIcon: null,
    originalIcon: null,
  });
  const r = planWindowsShortcut({
    current: INSTALLED_LNK,
    recorded: null,
    plan: desc,
    customIcon: null,
  });
  assert.equal(r.next.description, 'C:\\data');
});

test('windowsShortcutNameWithSuffix: the per-major suffix after the name, none = the name alone', () => {
  assert.equal(windowsShortcutNameWithSuffix('My app', ''), 'My app');
  assert.equal(windowsShortcutNameWithSuffix('My app', undefined), 'My app');
  assert.equal(windowsShortcutNameWithSuffix('My app', '2'), 'My app 2');
  assert.equal(windowsShortcutNameWithSuffix('My app', '1 (Kit v2)'), 'My app 1 (Kit v2)');
  // A long name: the NAME is shortened (by whole characters), the suffix
  // stays - else two majors' shortcuts of a 108+ character name would get the
  // same name.
  for (const long of [
    'a'.repeat(250),
    '界'.repeat(150),
    `${'b'.repeat(106)} x`,
    `${'c'.repeat(115)}.`,
  ]) {
    const shown = windowsShortcutNameWithSuffix(long, '2 (Kit v3)');
    assert.ok(shown.endsWith(' 2 (Kit v3)'), shown);
    assert.ok(Array.from(shown).length <= 120, shown);
    assert.equal(windowsShortcutFileName(shown), shown, 'still a valid .lnk base name');
  }
  // Two majors of the same long name stay distinct.
  const long = 'L'.repeat(200);
  assert.notEqual(
    windowsShortcutNameWithSuffix(long, '1'),
    windowsShortcutNameWithSuffix(long, '2'),
  );
});

// The same rule on Windows: the same app on two Kit majors has one shortcut per
// major, named with the app's version major; the record keeps the name WITHOUT
// the suffix.
test('planWindowsShortcut: a name suffix is shown but never recorded; dropping it restores the installed name', () => {
  const APP_LNK = {
    name: 'My app',
    description: 'A Tweakable app',
    icon: 'C:\\apps\\local-abc\\1\\app-icon.ico',
    iconIndex: 0,
  };
  const unchanged = planLauncherBranding({
    copyName: 'My app',
    originalName: 'My app',
    copyIcon: PNG,
    originalIcon: PNG,
  });
  // The app shows up on another Kit major: this major's plain shortcut gets the
  // suffix, the plain name is recorded.
  assert.deepEqual(
    planWindowsShortcut({
      current: APP_LNK,
      recorded: null,
      plan: unchanged,
      customIcon: null,
      nameSuffix: '1',
    }),
    { next: { ...APP_LNK, name: 'My app 1' }, record: APP_LNK },
  );
  // The receiver already named it "My app 2" and recorded the plain name:
  // nothing moves, the record stays.
  const suffixed = { ...APP_LNK, name: 'My app 2' };
  assert.deepEqual(
    planWindowsShortcut({
      current: suffixed,
      recorded: APP_LNK,
      plan: unchanged,
      customIcon: null,
      nameSuffix: '2',
    }),
    { next: suffixed, record: APP_LNK },
  );
  // A copy's own name carries the suffix too; an unusable one falls back to the
  // installed name + suffix.
  const renamed = planLauncherBranding({
    copyName: 'Garden planner',
    originalName: 'My app',
    copyIcon: PNG,
    originalIcon: PNG,
  });
  assert.equal(
    planWindowsShortcut({
      current: suffixed,
      recorded: APP_LNK,
      plan: renamed,
      customIcon: null,
      nameSuffix: '2 (Kit v3)',
    }).next.name,
    'Garden planner 2 (Kit v3)',
  );
  const reserved = planLauncherBranding({
    copyName: 'CON',
    originalName: 'My app',
    copyIcon: PNG,
    originalIcon: PNG,
  });
  assert.equal(
    planWindowsShortcut({
      current: suffixed,
      recorded: APP_LNK,
      plan: reserved,
      customIcon: null,
      nameSuffix: '2',
    }).next.name,
    'My app 2',
  );
  // The other major is not installed (no suffix): the installed name comes
  // back, the record goes.
  assert.deepEqual(
    planWindowsShortcut({
      current: suffixed,
      recorded: APP_LNK,
      plan: unchanged,
      customIcon: null,
      nameSuffix: '',
    }),
    { next: APP_LNK, record: null },
  );
});

test('parseWindowsShortcutRecord: only well-formed entries survive', () => {
  assert.deepEqual(parseWindowsShortcutRecord(null), {});
  assert.deepEqual(parseWindowsShortcutRecord('{ not json'), {});
  assert.deepEqual(parseWindowsShortcutRecord('[1,2]'), {});
  const mixed = {
    startMenu: INSTALLED_LNK,
    desktop: { ...INSTALLED_LNK, iconIndex: 1.5 },
    other: INSTALLED_LNK,
  };
  assert.deepEqual(parseWindowsShortcutRecord(JSON.stringify(mixed)), { startMenu: INSTALLED_LNK });
  const emptyName = { startMenu: { ...INSTALLED_LNK, name: '' } };
  assert.deepEqual(parseWindowsShortcutRecord(JSON.stringify(emptyName)), {});
});

test('pngSize + buildIco: a valid ICONDIR with PNG entries, 256+ written as 0', () => {
  assert.deepEqual(pngSize(pngOf(48, 32)), { width: 48, height: 32 });
  assert.equal(pngSize(JPEG), null);
  const a = pngOf(16, 16);
  const b = pngOf(256, 256, 10);
  const ico = buildIco([a, b]);
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1); // an icon
  assert.equal(ico.readUInt16LE(4), 2); // two images
  // Entry 1: 16x16, 32 bpp, its bytes right after the 6 + 2*16 header.
  assert.equal(ico.readUInt8(6), 16);
  assert.equal(ico.readUInt16LE(6 + 6), 32);
  assert.equal(ico.readUInt32LE(6 + 8), a.length);
  assert.equal(ico.readUInt32LE(6 + 12), 38);
  // Entry 2: 256 -> 0, placed after entry 1's bytes.
  assert.equal(ico.readUInt8(22), 0);
  assert.equal(ico.readUInt8(23), 0);
  assert.equal(ico.readUInt32LE(22 + 12), 38 + a.length);
  assert.ok(Buffer.from(ico.subarray(38, 38 + a.length)).equals(Buffer.from(a)));
  assert.equal(ico.length, 38 + a.length + b.length);
  assert.throws(() => buildIco([JPEG]), /not a PNG/);
});

test('isCustomLauncherIconFile also recognizes the Windows .ico of exactly this app', () => {
  const is = (f: string) => isCustomLauncherIconFile(f, 'starter-app');
  assert.equal(is('tweakable-custom-starter-app-0123456789ab.ico'), true);
  assert.equal(is('tweakable-custom-starter-app-x-0123456789ab.ico'), false);
  assert.equal(is('app-icon.ico'), false);
});

test('kitInstallGuid: the same per-major NSIS GUID the Windows Kit build sets (nsis.guid)', () => {
  // The value build-windows-kit.mjs generates for our Kit's major 1
  // (build/electron-builder.win.generated.yml, and the HKCU\Software\<guid> key
  // of an install): the Core must derive exactly the same.
  assert.equal(kitInstallGuid('tweakable-desktop', 1), '1ab54e91-44a9-590a-93fa-221c3fbc4a59');
  assert.match(kitInstallGuid('tweakable-desktop', 2), /^8993cab7-/); // major 2
  assert.notEqual(kitInstallGuid('other-kit', 1), kitInstallGuid('tweakable-desktop', 1));
});

test('parseRegShortcutName: the value out of a `reg query` output, else null', () => {
  const out =
    '\r\nHKEY_CURRENT_USER\\Software\\1ab54e91-44a9-590a-93fa-221c3fbc4a59\r\n' +
    '    ShortcutName    REG_SZ    Garden planner 2\r\n\r\n';
  assert.equal(parseRegShortcutName(out), 'Garden planner 2');
  assert.equal(parseRegShortcutName('ERROR: The system was unable to find the value.'), null);
  assert.equal(parseRegShortcutName(''), null);
});

test('pickShortcutBaseName: never another app\'s shortcut - the name, else "(2)", "(3)", ...', () => {
  // Free name: used as is.
  assert.equal(
    pickShortcutBaseName('export test', () => true),
    'export test',
  );
  // Taken by another app (e.g. the Kit starter copy renamed the same): the next
  // free one.
  const taken = new Set(['export test', 'export test (2)']);
  assert.equal(
    pickShortcutBaseName('export test', (b) => !taken.has(b)),
    'export test (3)',
  );
  // Nothing free in the first 99: null (the caller falls back to a
  // slug-qualified name).
  assert.equal(
    pickShortcutBaseName('x', () => false),
    null,
  );
});

/**
 * macOS wrapper `.app` launchers (createMacAppLauncher /
 * removeMacLaunchersForAppSlug, app-launchers.ts).
 */
const MAC_CORE_V1 =
  '/Users/u/Library/Application Support/Tweakable/tweakable-desktop/cores/1/Tweakable.app/Contents/MacOS/tweakable';
const MAC_CORE_V2 = MAC_CORE_V1.replace('/cores/1/', '/cores/2/');
const macScript = (coreExe: string, appSlug: string) =>
  `#!/bin/sh\nexec "${coreExe}" --app=${appSlug}\n`;
const onV1 = (p: string) => p === MAC_CORE_V1;

test("macLauncherScriptProgram: the exec line's program, unquoted the sh way", () => {
  assert.equal(macLauncherScriptProgram(macScript(MAC_CORE_V1, 'reactize')), MAC_CORE_V1);
  assert.equal(
    macLauncherScriptProgram('#!/bin/sh\nexec /usr/bin/true --app=x\n'),
    '/usr/bin/true',
  );
  assert.equal(macLauncherScriptProgram('#!/bin/sh\nexec "/a \\"b\\"/c" --app=x\n'), '/a "b"/c');
  assert.equal(macLauncherScriptProgram('#!/bin/sh\necho hi\n'), null); // no exec line
  assert.equal(macLauncherScriptProgram('exec "/unterminated --app=x'), null);
  assert.equal(macLauncherScriptProgram(''), null);
});

test('isOwnMacLauncher: THIS Core + --app=<appSlug> as a whole token, never another major / app', () => {
  assert.equal(isOwnMacLauncher(macScript(MAC_CORE_V1, 'reactize'), 'reactize', onV1), true);
  // Another Kit major's wrapper for the SAME app: its own Core -> not ours
  // (never replaced / uninstalled).
  assert.equal(isOwnMacLauncher(macScript(MAC_CORE_V2, 'reactize'), 'reactize', onV1), false);
  // Another app on this Core, including a longer slug that merely starts with
  // ours.
  assert.equal(isOwnMacLauncher(macScript(MAC_CORE_V1, 'other-app'), 'reactize', onV1), false);
  assert.equal(isOwnMacLauncher(macScript(MAC_CORE_V1, 'reactize-2'), 'reactize', onV1), false);
  // `--app=` only counts as an argument, not somewhere inside the quoted
  // program path.
  const inPath = '#!/bin/sh\nexec "/x/--app=reactize/tweakable" --app=other\n';
  assert.equal(
    isOwnMacLauncher(inPath, 'reactize', (p) => p === '/x/--app=reactize/tweakable'),
    false,
  );
  // No launch script (a real app in ~/Applications, or unreadable) is never
  // ours.
  assert.equal(isOwnMacLauncher(null, 'reactize', onV1), false);
  assert.equal(
    isOwnMacLauncher('#!/bin/sh\necho --app=reactize\n', 'reactize', () => true),
    false,
  );
  // An invalid slug never matches (it is spliced into a regex).
  assert.equal(
    isOwnMacLauncher(macScript(MAC_CORE_V1, 'x'), '.*', () => true),
    false,
  );
});

test('pickMacLauncherBaseName: never deletes another bundle - own wrapper reused, else "(2)", "(3)", ...', () => {
  const pick = (bundles: Record<string, string | null>, name = 'Garden planner') =>
    pickMacLauncherBaseName(
      name,
      'local-abc',
      (base): MacBundleAt =>
        base in bundles ? { exists: true, script: bundles[base] } : { exists: false },
      onV1,
    );
  // Nothing there: the plain name.
  assert.equal(pick({}), 'Garden planner');
  // A re-import: THIS app's own wrapper on this Core is rewritten in place.
  assert.equal(pick({ 'Garden planner': macScript(MAC_CORE_V1, 'local-abc') }), 'Garden planner');
  // Taken by another app's wrapper (e.g. the starter copy renamed alike), a
  // real app (no launch script) or this app's wrapper on ANOTHER major: the
  // next free name, never a delete.
  assert.equal(
    pick({ 'Garden planner': macScript(MAC_CORE_V1, 'starter-app') }),
    'Garden planner (2)',
  );
  assert.equal(pick({ 'Garden planner': null }), 'Garden planner (2)');
  assert.equal(
    pick({ 'Garden planner': macScript(MAC_CORE_V2, 'local-abc') }),
    'Garden planner (2)',
  );
  // Our own wrapper sitting at "(2)" behind a foreign bundle: found and reused,
  // no third wrapper.
  assert.equal(
    pick({ 'Garden planner': null, 'Garden planner (2)': macScript(MAC_CORE_V1, 'local-abc') }),
    'Garden planner (2)',
  );
  // All 99 numbered names taken: the slug-qualified fallback, and null when
  // even that is taken.
  const full: Record<string, string | null> = { x: null };
  for (let n = 2; n <= 99; n++) full[`x (${n})`] = null;
  assert.equal(pick(full, 'x'), 'x (local-abc)');
  assert.equal(pick({ ...full, 'x (local-abc)': null }, 'x'), null);
});

test('isCustomLauncherIconFile also recognizes the macOS .icns of exactly this app', () => {
  const name = customLauncherIconName('local-abc', PNG);
  assert.equal(isCustomLauncherIconFile(`${name}.icns`, 'local-abc'), true);
  assert.equal(isCustomLauncherIconFile(`${name}.icns`, 'local'), false);
  // the installed one stays
  assert.equal(isCustomLauncherIconFile('icon.icns', 'local-abc'), false);
});

test('parseMacLauncherPlist + macLauncherRecord: our flat pairs, a usable record only', () => {
  const keys = parseMacLauncherPlist(
    [
      '<plist version="1.0">',
      '<dict>',
      '  <key>CFBundleName</key><string>A &amp; B &lt;x&gt; &quot;q&quot; &apos;s&apos;</string>',
      '  <key>CFBundleIconFile</key><string>icon</string>',
      '  <key>LSFlag</key><true/>',
      '</dict>',
      '</plist>',
    ].join('\n'),
  );
  assert.deepEqual(keys, { CFBundleName: 'A & B <x> "q" \'s\'', CFBundleIconFile: 'icon' });
  const rec = (name: string, icon: string) =>
    macLauncherRecord({ [MAC_ORIGINAL_NAME_KEY]: name, [MAC_ORIGINAL_ICON_KEY]: icon });
  assert.deepEqual(rec('Garden', 'icon'), { name: 'Garden', iconFile: 'icon' });
  assert.equal(rec('', 'icon'), null);
  assert.equal(rec('Garden', ''), null);
  // A hand-edited record can never point CFBundleIconFile out of
  // Contents/Resources.
  assert.equal(rec('Garden', '../../evil'), null);
  assert.equal(rec('Garden', '.hidden'), null);
  assert.equal(macLauncherRecord({ [MAC_ORIGINAL_NAME_KEY]: 'Garden' }), null);
});

test('planMacLauncher: a changed field follows the copy, the installed values are recorded, then restored', () => {
  const installed = { name: 'Garden', iconFile: 'icon' };
  const custom = 'tweakable-custom-local-abc-0123456789ab';
  const plan = (name: string | null, icon: boolean) => ({
    name,
    comment: null,
    icon: icon ? { kind: 'png' as const, bytes: PNG } : null,
  });
  // Nothing customized: as installed, nothing recorded.
  assert.deepEqual(
    planMacLauncher({
      current: installed,
      recorded: null,
      plan: plan(null, false),
      customIconFile: null,
    }),
    { next: installed, record: null },
  );
  // Rename + re-icon: both follow, the installed values are recorded.
  const renamed = planMacLauncher({
    current: installed,
    recorded: null,
    plan: plan('Veggie \\\\ plot', true), // planLauncherBranding's `.desktop` escaping is undone
    customIconFile: custom,
  });
  assert.deepEqual(renamed, {
    next: { name: 'Veggie \\ plot', iconFile: custom },
    record: installed,
  });
  // Later: only the icon still customized - the name comes back from the
  // RECORD, not the current wrapper.
  assert.deepEqual(
    planMacLauncher({
      current: renamed.next,
      recorded: installed,
      plan: plan(null, true),
      customIconFile: custom,
    }),
    { next: { name: 'Garden', iconFile: custom }, record: installed },
  );
  // Everything back: the installed values, the record dropped.
  assert.deepEqual(
    planMacLauncher({
      current: renamed.next,
      recorded: installed,
      plan: plan(null, false),
      customIconFile: null,
    }),
    { next: installed, record: null },
  );
  // An icon that could not become an .icns (an SVG, a sips failure): the
  // installed icon stays.
  assert.deepEqual(
    planMacLauncher({
      current: installed,
      recorded: null,
      plan: plan(null, true),
      customIconFile: null,
    }),
    { next: installed, record: null },
  );
});

test('macLauncherNameWithSuffix: the per-major suffix after the name, never cut from a long name', () => {
  assert.equal(macLauncherNameWithSuffix('My app', ''), 'My app');
  assert.equal(macLauncherNameWithSuffix('My app', undefined), 'My app');
  assert.equal(macLauncherNameWithSuffix('My app', '2'), 'My app 2');
  assert.equal(macLauncherNameWithSuffix('My app', '1 (Kit v2)'), 'My app 1 (Kit v2)');
  // A long name: the NAME is shortened (by whole characters), the suffix
  // stays - in the plist name (singleLineText's character cap) AND the bundle
  // folder name built from it (macLauncherAppName's bytes).
  for (const long of ['a'.repeat(250), '界'.repeat(150), `${'b'.repeat(106)} x`, 'a\nb']) {
    const shown = macLauncherNameWithSuffix(long, '2 (Kit v3)');
    assert.ok(shown.endsWith(' 2 (Kit v3)'), shown);
    assert.ok(Buffer.byteLength(shown) <= MAX_MAC_LAUNCHER_NAME_BYTES);
    assert.equal(singleLineText(shown), shown);
    assert.equal(macLauncherAppName(shown, 'local-abc'), shown);
  }
  assert.equal(macLauncherNameWithSuffix('a\nb', '2'), 'a b 2');
});

test('planMacLauncher: a name suffix is shown but never recorded; dropping it restores the installed name', () => {
  const installed = { name: 'My app', iconFile: 'icon' };
  const suffixed = { name: 'My app 2', iconFile: 'icon' };
  const unchanged = planLauncherBranding({
    copyName: 'My app',
    originalName: 'My app',
    copyIcon: PNG,
    originalIcon: PNG,
  });
  // The receiver wrote the suffixed wrapper + the unsuffixed record; the sync
  // keeps both as they are.
  assert.deepEqual(
    planMacLauncher({
      current: suffixed,
      recorded: installed,
      plan: unchanged,
      customIconFile: null,
      nameSuffix: '2',
    }),
    { next: suffixed, record: installed },
  );
  // A wrapper written before the other major appeared (plain, no record) gets
  // the suffix; the record is the plain installed name.
  assert.deepEqual(
    planMacLauncher({
      current: installed,
      recorded: null,
      plan: unchanged,
      customIconFile: null,
      nameSuffix: '1',
    }),
    { next: { name: 'My app 1', iconFile: 'icon' }, record: installed },
  );
  // A copy's own name carries the suffix too.
  const renamed = planLauncherBranding({
    copyName: 'Garden planner',
    originalName: 'My app',
    copyIcon: PNG,
    originalIcon: PNG,
  });
  assert.equal(
    planMacLauncher({
      current: suffixed,
      recorded: installed,
      plan: renamed,
      customIconFile: null,
      nameSuffix: '2 (Kit v3)',
    }).next.name,
    'Garden planner 2 (Kit v3)',
  );
  // The other major is not installed (no suffix): the installed name comes
  // back, the record goes.
  assert.deepEqual(
    planMacLauncher({
      current: suffixed,
      recorded: installed,
      plan: unchanged,
      customIconFile: null,
      nameSuffix: '',
    }),
    { next: installed, record: null },
  );
});

test("setDesktopEntryMimeTypes: the app's declared types, added / replaced / removed - nothing else moves", () => {
  const typed = setDesktopEntryMimeTypes(INSTALLED, ['audio/mpeg', 'audio/flac']);
  assert.equal(typed, `${INSTALLED}MimeType=audio/mpeg;audio/flac;\n`);
  assert.equal(setDesktopEntryMimeTypes(typed, ['audio/mpeg', 'audio/flac']), typed);
  assert.equal(setDesktopEntryMimeTypes(typed, ['image/png']), `${INSTALLED}MimeType=image/png;\n`);
  // None declared: the line goes, the file is exactly the installed text again.
  assert.equal(setDesktopEntryMimeTypes(typed, []), INSTALLED);
  assert.equal(setDesktopEntryMimeTypes(INSTALLED, []), INSTALLED);
  // Inside the entry group, before the blank line + the next group.
  const grouped = `${INSTALLED}\n[Desktop Action new]\nName=New\n`;
  assert.ok(
    setDesktopEntryMimeTypes(grouped, ['text/plain'])
      .split('[Desktop Action new]')[0]
      .endsWith('MimeType=text/plain;\n\n'),
  );
  // A value that could end the line or the list is dropped, never written.
  const hostile = setDesktopEntryMimeTypes(INSTALLED, [
    'a/b\nExec=/bin/evil',
    'a/b;c',
    'a b/c',
    'x',
    'ok/y',
  ]);
  assert.equal(lineCount(hostile, 'Exec'), 1);
  assert.equal(desktopEntryKey(hostile, 'MimeType'), 'ok/y;');
  assert.equal(setDesktopEntryMimeTypes(INSTALLED, ['bad']), INSTALLED);
  assert.equal(setDesktopEntryMimeTypes('Name=x\n', ['a/b']), 'Name=x\n');
});

test('syncedDesktopEntry: the declared types go on the visible entry only', () => {
  const input = {
    appSlug: 'starter-app',
    plan: { name: null, comment: null },
    iconName: null,
    appName: 'Tweakable starter app',
    hasWindowEntry: true,
    coreWmClass: 'tweakable-desktop-core',
    mimeTypes: ['audio/mpeg'],
  };
  const visible = syncedDesktopEntry(INSTALLED, input);
  assert.equal(desktopEntryKey(visible, 'MimeType'), 'audio/mpeg;');
  // Not customized otherwise: no record, only the MimeType line was added.
  assert.equal(visible, `${INSTALLED}MimeType=audio/mpeg;\n`);
  assert.equal(syncedDesktopEntry(WINDOW_ENTRY, input), WINDOW_ENTRY);
  assert.equal(syncedDesktopEntry(CORE_WINDOW_ENTRY, input), CORE_WINDOW_ENTRY);
  // Dropped from the declaration: removed; absent (the caller does not say):
  // left as it is.
  assert.equal(syncedDesktopEntry(visible, { ...input, mimeTypes: [] }), INSTALLED);
  assert.equal(syncedDesktopEntry(visible, { ...input, mimeTypes: undefined }), visible);
});

// The assistant's titlebar chip (assistantAppIdentity): the name as one clean
// line, the icon as a data: URL only when it really is a PNG / SVG of a sane
// size.
test('assistantAppIdentity: a PNG / SVG icon becomes a typed data: URL', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const svg = new TextEncoder().encode(
    '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  assert.deepEqual(assistantAppIdentity('Notes', png), {
    name: 'Notes',
    icon: `data:image/png;base64,${Buffer.from(png).toString('base64')}`,
    glyph: null,
  });
  assert.equal(
    assistantAppIdentity('Notes', svg).icon,
    `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
  );
});

test('assistantAppIdentity: no icon for a missing, non-image, empty or oversized file', () => {
  assert.equal(assistantAppIdentity('A', null).icon, null);
  assert.equal(assistantAppIdentity('A', undefined).icon, null);
  assert.equal(assistantAppIdentity('A', new Uint8Array()).icon, null);
  // A JPEG (or anything else) is refused by content, whatever its file name.
  assert.equal(assistantAppIdentity('A', Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])).icon, null);
  // A <script> page is not an SVG.
  assert.equal(
    assistantAppIdentity('A', new TextEncoder().encode('<html><script>x()</script>')).icon,
    null,
  );
  const big = new Uint8Array(MAX_ASSISTANT_ICON_BYTES + 1);
  big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(assistantAppIdentity('A', big).icon, null);
});

test('assistantAppIdentity: the titlebar glyph follows the icon rules', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 5, 6]);
  assert.equal(
    assistantAppIdentity('A', null, png).glyph,
    `data:image/png;base64,${Buffer.from(png).toString('base64')}`,
  );
  // Independent of the icon: a glyph alone, an icon alone.
  assert.equal(assistantAppIdentity('A', null, png).icon, null);
  assert.equal(assistantAppIdentity('A', png).glyph, null);
  // Refused like an icon: not an image, empty, oversized.
  assert.equal(assistantAppIdentity('A', null, Uint8Array.from([0xff, 0xd8, 0xff])).glyph, null);
  assert.equal(assistantAppIdentity('A', null, new Uint8Array()).glyph, null);
  const big = new Uint8Array(MAX_ASSISTANT_ICON_BYTES + 1);
  big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(assistantAppIdentity('A', null, big).glyph, null);
});

test('assistantAppIdentity: the name is one clean, capped line; none declared = empty', () => {
  assert.equal(assistantAppIdentity('  My\n\tNotes\u2028app  ', null).name, 'My Notes app');
  assert.equal(assistantAppIdentity('x'.repeat(500), null).name.length, 120);
  assert.equal(assistantAppIdentity(null, null).name, '');
  assert.equal(assistantAppIdentity(undefined, null).name, '');
  assert.equal(assistantAppIdentity('   ', null).name, '');
});

test('assistantWindowTitle: the app name first, the plain title when none is declared', () => {
  assert.equal(assistantWindowTitle('Notes', translator('en')), 'Notes - Tweakable assistant');
  assert.equal(assistantWindowTitle('', translator('en')), 'Tweakable assistant');
  // In the assistant's language.
  assert.equal(assistantWindowTitle('Notes', translator('de')), 'Notes - Tweakable-Assistent');
  assert.equal(assistantWindowTitle('Notes', translator('ja')), 'Notes：Tweakableアシスタント');
});
