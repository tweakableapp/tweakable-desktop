// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: an app that needs a newer Kit of its major
// (`targetKit.minVersion` in its tweakable.json, kit-min-version.ts) is
// REFUSED by the receiver, which says what to update; one that needs this Kit
// (or an older one) installs. The payloads are real Export files
// (install-app.ts buildExportedAppPayload), installed through the headless
// receiver, `--personal-confirmed` standing for the OK to the "not reviewed by
// Tweakable" warning.
//==============================================================================

import { test, expect } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { stageAppCopy, coreLaunchEnv, killStrays, CORE_DIR, KIT_ROOT, FLAGS } from './core-harness';
import { tweakableKitUserAppsRoot } from '../../src/app-location';
import { appPayloadExtension, buildExportedAppPayload } from '../../src/install-app';

const electronBinary = createRequire(__filename)('electron') as string;
const KIT_SLUG = (
  JSON.parse(fs.readFileSync(path.join(KIT_ROOT, 'tweakable.json'), 'utf8')) as { slug: string }
).slug;
const CORE_VERSION = (
  JSON.parse(fs.readFileSync(path.join(CORE_DIR, 'package.json'), 'utf8')) as { version: string }
).version;
const [CORE_MAJOR, CORE_MINOR] = CORE_VERSION.split('.').map(Number);
const SLUG = 'min-version-e2e';
const OS_TOKEN =
  process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';

test('the receiver refuses an app that needs a newer Kit minor, installs one that does not', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-min-version-'));
  const ud = path.join(home, 'ud');
  const staged = stageAppCopy(home, { debug: true });
  const env = coreLaunchEnv(home, staged, { env: { TWEAKABLE_ACCEPT_LICENSE: '1' } });
  delete env.KIT_APP_DIR;
  env.XDG_DATA_HOME = path.join(home, 'data');
  env.LOCALAPPDATA = path.join(home, 'data');
  const appsRoot = tweakableKitUserAppsRoot(
    KIT_SLUG,
    `local-${SLUG}`,
    CORE_MAJOR,
    process.platform,
    env,
    home,
  );

  // An Export of the staged starter whose tweakable.json needs `minVersion`.
  const exported = (name: string, minVersion: string): string => {
    const src = path.join(home, `src-${name}`);
    fs.cpSync(staged, src, { recursive: true });
    const file = path.join(src, 'tweakable.json');
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      targetKit?: Record<string, string>;
    };
    m.targetKit = { ...m.targetKit, minVersion };
    fs.writeFileSync(file, JSON.stringify({ ...m, slug: SLUG }, null, 2) + '\n');
    const outPath = path.join(home, `${name}${appPayloadExtension(KIT_SLUG)}`);
    buildExportedAppPayload({
      sourceAppDir: src,
      licenseSrcPath: null,
      includeData: false,
      descriptor: {
        slug: SLUG,
        version: '1.0.0',
        targetKitSlug: KIT_SLUG,
        coreMajor: CORE_MAJOR,
        os: OS_TOKEN,
        arch: process.arch,
        personalId: SLUG,
      },
      outPath,
    });
    return outPath;
  };
  const install = (file: string) =>
    spawnSync(
      electronBinary,
      [
        CORE_DIR,
        ...FLAGS,
        `--user-data-dir=${ud}`,
        '--install-app',
        file,
        '--headless',
        '--personal-confirmed',
      ],
      { env, encoding: 'utf8', timeout: 180_000 },
    );

  try {
    // A newer minor than this core: refused, nothing placed, the message says
    // which Kit to get.
    const tooNew = install(exported('too-new', `${CORE_MAJOR}.${CORE_MINOR + 1}`));
    const tooNewLog = `${tooNew.stdout}\n${tooNew.stderr}`;
    expect(tooNew.status, tooNewLog).not.toBe(0);
    expect(tooNewLog).toContain(`needs Tweakable Desktop ${CORE_MAJOR}.${CORE_MINOR + 1} or newer`);
    expect(tooNewLog).toContain(`this one is ${CORE_VERSION}`);
    expect(fs.existsSync(appsRoot), 'nothing installed').toBe(false);

    // A malformed one: refused too (fail closed).
    const malformed = install(exported('malformed', `${CORE_MAJOR}.${CORE_MINOR}.0`));
    expect(malformed.status).not.toBe(0);
    expect(`${malformed.stdout}\n${malformed.stderr}`).toContain('"targetKit.minVersion"');

    // This core's own minor: installed.
    const fits = install(exported('fits', `${CORE_MAJOR}.${CORE_MINOR}`));
    expect(fits.status, `${fits.stdout}\n${fits.stderr}`).toBe(0);
    expect(fs.existsSync(path.join(appsRoot, 'main', 'tweakable.json')), 'installed').toBe(true);
  } finally {
    killStrays(ud);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
