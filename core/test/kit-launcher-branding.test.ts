// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: a Kit reinstall keeps the running copy's branding on the app's
// menu entries (tools/kit-packaging/templates/install.sh
// keep_launcher_branding).
//
// Runs the REAL function from the template against entries shaped like the ones
// install.sh writes, with the "old" entry produced by the core's own launcher
// sync (launcher-sync.ts syncedDesktopEntry). Pins: the carried-over entry is
// exactly what the core's sync would write on the fresh entry (so the next
// launch's sync changes nothing), the new install's values become the recorded
// originals, and an entry that was never customized, belongs to another app, or
// whose custom icon is missing keeps (that part of) the fresh text.
//==============================================================================

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { syncedDesktopEntry } from '../src/launcher-sync';

const TEMPLATE = path.join(
  import.meta.dirname,
  '..',
  'tools',
  'kit-packaging',
  'templates',
  'install.sh',
);
/**
 * install.sh is the Linux installer; on Windows `bash` is usually the WSL stub
 * (no distro = exit 1).
 */
const LINUX_ONLY = process.platform === 'win32' && 'install.sh is the Linux installer';
const SLUG = 'starter-app';
const CORE_WM_CLASS = 'tweakable-desktop-core';
const CUSTOM_ICON = 'tweakable-custom-starter-app-9ce6f8cfa19d';
const EXEC =
  'Exec="/home/u/.local/share/tweakable/kit/cores/1/tweakable-launch" --app=starter-app %U';

function functionText(): string {
  const template = readFileSync(TEMPLATE, 'utf8');
  const start = template.indexOf('# >>> keep_launcher_branding');
  const end = template.indexOf('# <<< keep_launcher_branding');
  assert.ok(start >= 0 && end > start, 'the keep_launcher_branding block is in install.sh');
  return template.slice(start, end);
}

/**
 * The visible entry install.sh writes (cat > "$desktop_file").
 */
function visibleEntry(kitName = 'Tweakable Desktop v1', extra = ''): string {
  return (
    '[Desktop Entry]\nType=Application\n' +
    `Name=${kitName}\n${extra}Comment=Malleable applications development\n${EXEC}\n` +
    'Icon=tweakable-desktop-1\nTerminal=false\nCategories=Development;Utility;\n' +
    `StartupWMClass=${SLUG}\n`
  );
}

/**
 * The hidden window entry install.sh writes (cat > "$app_window_desktop_file").
 */
function windowEntry(appName = 'Tweakable starter app'): string {
  return (
    `[Desktop Entry]\nType=Application\nName=${appName}\n${EXEC}\n` +
    'Icon=tweakable-desktop-1-app\nTerminal=false\nNoDisplay=true\n' +
    `StartupWMClass=${appName}\nX-Tweakable-Window-Of=${SLUG}\n`
  );
}

/**
 * What the core's launcher sync makes of an entry, for a copy with these fields
 * (null = as installed).
 */
function synced(
  text: string,
  copy: {
    name: string | null;
    comment?: string | null;
    icon?: string | null;
    appName?: string;
    mimeTypes?: string[];
  },
): string {
  return syncedDesktopEntry(text, {
    appSlug: SLUG,
    plan: { name: copy.name, comment: copy.comment ?? null },
    iconName: copy.icon ?? null,
    nameSuffix: '',
    appName: copy.appName ?? copy.name,
    hasWindowEntry: true,
    coreWmClass: CORE_WM_CLASS,
    mimeTypes: copy.mimeTypes,
  });
}

/**
 * Write `fresh` as install.sh does, run keep_launcher_branding with the entry
 * as it was, return the result.
 */
function reinstall(
  old: string,
  fresh: string,
  opts: { window?: boolean; iconPresent?: boolean } = {},
): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'tw-launcher-branding-'));
  try {
    const file = path.join(dir, 'entry.desktop');
    const icons = path.join(dir, 'icons');
    writeFileSync(file, fresh);
    if (opts.iconPresent !== false) {
      mkdirSync(path.join(icons, '512x512', 'apps'), { recursive: true });
      writeFileSync(path.join(icons, '512x512', 'apps', `${CUSTOM_ICON}.png`), 'png');
    }
    const r = spawnSync(
      'bash',
      [
        '-c',
        `set -euo pipefail\n${functionText()}\n` +
          'keep_launcher_branding "$TW_OLD" "$TW_FILE" "$TW_WINDOW" "$TW_SLUG" "$TW_ICONS"',
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          TW_OLD: old,
          TW_FILE: file,
          TW_WINDOW: opts.window ? '1' : '0',
          TW_SLUG: SLUG,
          TW_ICONS: icons,
        },
      },
    );
    assert.equal(r.status, 0, `keep_launcher_branding failed: ${r.stderr}`);
    return readFileSync(file, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const COPY = {
  name: 'Tweakable Audio Player',
  comment: 'Plays my radios',
  icon: CUSTOM_ICON,
};

test(
  'a reinstall keeps the copy name, icon + comment on the visible entry, as the core syncs them',
  { skip: LINUX_ONLY },
  () => {
    const old = synced(visibleEntry(), COPY);
    assert.match(old, /^X-Tweakable-Original-Name=/m, 'the fixture is a customized entry');
    const out = reinstall(old, visibleEntry());
    assert.equal(out, synced(visibleEntry(), COPY));
    assert.equal(synced(out, COPY), out, "the next launch's sync has nothing to change");
  },
);

test(
  'the NEW install values become the recorded originals (a renamed Kit)',
  { skip: LINUX_ONLY },
  () => {
    const old = synced(visibleEntry('Old Kit name v1'), COPY);
    const out = reinstall(old, visibleEntry('New Kit name v1'));
    assert.equal(out, synced(visibleEntry('New Kit name v1'), COPY));
    assert.match(out, /^X-Tweakable-Original-Name=New Kit name v1$/m);
    assert.match(out, /^Name=Tweakable Audio Player$/m);
  },
);

test(
  'the hidden window entry keeps the copy name, icon and window class',
  { skip: LINUX_ONLY },
  () => {
    const copy = { name: COPY.name, icon: CUSTOM_ICON };
    const old = synced(windowEntry(), copy);
    const out = reinstall(old, windowEntry(), { window: true });
    assert.equal(out, synced(windowEntry(), copy));
    assert.match(out, /^StartupWMClass=Tweakable Audio Player$/m);
  },
);

test('only the fields the copy changed are kept', { skip: LINUX_ONLY }, () => {
  const copy = { name: COPY.name };
  const out = reinstall(synced(visibleEntry(), copy), visibleEntry());
  assert.equal(out, synced(visibleEntry(), copy));
  assert.match(out, /^Icon=tweakable-desktop-1$/m);
  assert.match(out, /^Comment=Malleable applications development$/m);
});

test(
  'a custom icon whose file is gone falls back to the installed icon; the name is still kept',
  { skip: LINUX_ONLY },
  () => {
    const out = reinstall(synced(visibleEntry(), COPY), visibleEntry(), { iconPresent: false });
    assert.equal(out, synced(visibleEntry(), { ...COPY, icon: null }));
  },
);

test('a kept name replaces its localized variants too', { skip: LINUX_ONLY }, () => {
  const fresh = visibleEntry('Kit v1', 'Name[fr]=Trousse v1\nComment[fr]=Développement\n');
  const out = reinstall(synced(fresh, COPY), fresh);
  assert.equal(out, synced(fresh, COPY));
  assert.match(out, /^Name\[fr\]=Tweakable Audio Player$/m);
  assert.match(out, /^X-Tweakable-Original-Name\[fr\]=Trousse v1$/m);
});

test(
  'an entry that was never customized, another app entry or no entry at all: the fresh text stays',
  { skip: LINUX_ONLY },
  () => {
    // As installed (no record) - the sync had nothing to change.
    assert.equal(reinstall(visibleEntry(), visibleEntry()), visibleEntry());
    // Another app's customized entry at that path: never carried into this
    // app's entry.
    const other = synced(visibleEntry(), COPY).replace('--app=starter-app', '--app=other-app');
    assert.equal(reinstall(other, visibleEntry()), visibleEntry());
    // A first install.
    assert.equal(reinstall('', visibleEntry()), visibleEntry());
  },
);

test(
  "a reinstall keeps the visible entry's declared file types, customized or not, as the core syncs them",
  { skip: LINUX_ONLY },
  () => {
    const types = ['audio/mpeg', 'application/x-tweakable-ext-mine'];
    for (const copy of [
      { name: null, mimeTypes: types },
      { ...COPY, mimeTypes: types },
    ]) {
      const old = synced(visibleEntry(), copy);
      assert.match(old, /^MimeType=audio\/mpeg;application\/x-tweakable-ext-mine;$/m);
      const out = reinstall(old, visibleEntry());
      assert.equal(out, synced(visibleEntry(), copy));
      assert.equal(synced(out, copy), out, "the next launch's sync has nothing to change");
    }
  },
);

test(
  'declared file types: never on the hidden window entry, never from another app, never an unclean value',
  { skip: LINUX_ONLY },
  () => {
    const typed = `${visibleEntry()}MimeType=audio/mpeg;\n`;
    // The window entry never carries them (the sync never writes them there
    // either).
    assert.ok(!reinstall(typed, windowEntry(), { window: true }).includes('MimeType='));
    // Another app's entry at that path.
    const other = typed.replace('--app=starter-app', '--app=other-app');
    assert.equal(reinstall(other, visibleEntry()), visibleEntry());
    // A hand-edited value with a space or quote is not carried over.
    const odd = `${visibleEntry()}MimeType=audio/mpeg; "x\n`;
    assert.equal(reinstall(odd, visibleEntry()), visibleEntry());
  },
);
