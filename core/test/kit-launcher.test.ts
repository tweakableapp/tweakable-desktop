// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the Linux Kit's `tweakable-launch` (written by
// tools/kit-packaging/templates/install.sh, "The launcher").
//
// Runs the REAL launcher text from the template in a temp core dir, with the
// two Ubuntu AppArmor switches it reads pointed at temp files and fake zenity /
// kdialog / notify-send on PATH. Pins: a plain exec of the core when the
// restriction is off or the profile works; otherwise the fix shown in a dialog
// in the user's language, with zenity retried in C.UTF-8 when it refuses the
// text (a LANG naming a locale that is not installed - e.g. a stock Ubuntu
// 24.04 with LANG=fr_CA.UTF-8), and the next tool tried when a dialog tool
// fails.
//==============================================================================

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const TEMPLATE = path.join(
  import.meta.dirname,
  '..',
  'tools',
  'kit-packaging',
  'templates',
  'install.sh',
);
const RESTRICT_FILE = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';
const APPARMOR_ENABLED_FILE = '/sys/module/apparmor/parameters/enabled';

function launcherText(restrictFile: string, enabledFile: string): string {
  const template = readFileSync(TEMPLATE, 'utf8');
  const start = template.indexOf(`cat > "$core_launcher" <<'LAUNCHER'\n`);
  assert.ok(start >= 0, 'the launcher heredoc is in install.sh');
  const bodyStart = template.indexOf('\n', start) + 1;
  const body = template.slice(bodyStart, template.indexOf('\nLAUNCHER\n', bodyStart) + 1);
  assert.ok(
    body.includes(RESTRICT_FILE) && body.includes(APPARMOR_ENABLED_FILE),
    'the launcher reads both switches',
  );
  return body
    .replaceAll('@@KIT_NAME@@', 'Test Kit')
    .replaceAll('@@KIT_ARCH@@', 'x64')
    .replaceAll('@@CORE_EXE@@', 'tweakable')
    .replaceAll(RESTRICT_FILE, restrictFile)
    .replaceAll(APPARMOR_ENABLED_FILE, enabledFile);
}

function writeScript(file: string, text: string): void {
  writeFileSync(file, `#!/bin/sh\n${text}\n`);
  chmodSync(file, 0o755);
}

interface Run {
  status: number | null;
  stderr: string;
  calls: string[];
}

/**
 * Each fake dialog tool logs "<tool> LC_ALL=<value> <first arg>" and exits with
 * FAKE_<TOOL>_RC, or with FAKE_<TOOL>_RC_C under LC_ALL=C.UTF-8 when that is
 * set.
 */
function runLauncher(opts: {
  restricted: boolean;
  probeOk?: boolean;
  lang?: string;
  args?: string[];
  tools: Partial<Record<'zenity' | 'kdialog' | 'notify-send', { rc: number; rcInCUtf8?: number }>>;
}): Run {
  const root = mkdtempSync(path.join(tmpdir(), 'kit-launcher-'));
  try {
    const restrictFile = path.join(root, 'restrict');
    const enabledFile = path.join(root, 'enabled');
    writeFileSync(restrictFile, opts.restricted ? '1\n' : '0\n');
    writeFileSync(enabledFile, 'Y\n');

    const coreDir = path.join(root, 'cores', '1');
    const helperDir = path.join(
      coreDir,
      'resources',
      'native',
      'sandbox-helper',
      'prebuilt',
      'linux-x86_64',
    );
    mkdirSync(helperDir, { recursive: true });
    writeScript(path.join(helperDir, 'sandbox-helper'), `exit ${opts.probeOk ? 0 : 1}`);
    writeScript(path.join(coreDir, 'tweakable'), 'echo "core $*" >&2');
    const launcher = path.join(coreDir, 'tweakable-launch');
    writeScript(launcher, launcherText(restrictFile, enabledFile).replace(/^#!\/bin\/sh\n/, ''));

    // Only the fakes + the few utilities the launcher needs, so a real dialog
    // tool on this machine never runs.
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    for (const util of ['dirname', 'readlink', 'cat']) {
      symlinkSync(
        execFileSync('/bin/sh', ['-c', `command -v ${util}`], { encoding: 'utf8' }).trim(),
        path.join(bin, util),
      );
    }
    const log = path.join(root, 'calls.log');
    for (const [tool, behavior] of Object.entries(opts.tools)) {
      const cRc = behavior.rcInCUtf8 ?? behavior.rc;
      writeScript(
        path.join(bin, tool),
        `echo "${tool} LC_ALL=\${LC_ALL:-} $1" >> "${log}"\n[ "\${LC_ALL:-}" = C.UTF-8 ] && exit ${cRc}\nexit ${behavior.rc}`,
      );
    }

    const result = spawnSync('/bin/sh', [launcher, ...(opts.args ?? ['--app=starter-app'])], {
      env: { PATH: bin, LANG: opts.lang ?? 'en_US.UTF-8' },
      encoding: 'utf8',
    });
    let calls: string[] = [];
    try {
      calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
    } catch {
      // no dialog tool ran
    }
    return { status: result.status, stderr: result.stderr, calls };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const skip = process.platform === 'win32' ? 'the launcher is a Linux shell script' : false;

test(
  'no restriction, or a working profile: a plain exec of the core with its arguments',
  { skip },
  () => {
    for (const run of [
      runLauncher({ restricted: false, tools: { zenity: { rc: 0 } } }),
      runLauncher({ restricted: true, probeOk: true, tools: { zenity: { rc: 0 } } }),
    ]) {
      assert.equal(run.status, 0);
      // X11 unless the caller chose a display backend
      // (src/display-platform.ts).
      assert.match(run.stderr, /^core --ozone-platform=x11 --app=starter-app$/m);
      assert.deepEqual(run.calls, []);
    }
  },
);

test("a caller's own --ozone-platform is passed through unchanged", { skip }, () => {
  for (const args of [
    ['--ozone-platform=wayland', '--app=starter-app'],
    ['--app=starter-app', '--ozone-platform', 'wayland'],
  ]) {
    const run = runLauncher({ restricted: false, args, tools: {} });
    assert.equal(run.status, 0);
    assert.equal(run.stderr.trim(), `core ${args.join(' ')}`);
  }
});

test(
  'missing profile: the fix in a zenity dialog, in the user language, and the core never starts',
  { skip },
  () => {
    const en = runLauncher({ restricted: true, tools: { zenity: { rc: 0 }, kdialog: { rc: 0 } } });
    assert.equal(en.status, 1);
    assert.doesNotMatch(en.stderr, /^core /m);
    assert.match(en.stderr, /Test Kit cannot start/);
    assert.match(en.stderr, /tweakable-launch" --add-apparmor-profile/);
    assert.deepEqual(en.calls, ['zenity LC_ALL= --error']);

    const fr = runLauncher({ restricted: true, lang: 'fr_CA.UTF-8', tools: { zenity: { rc: 0 } } });
    assert.match(fr.stderr, /Test Kit ne peut pas démarrer/);
    assert.match(fr.stderr, /tweakable-launch" --add-apparmor-profile/);

    const de = runLauncher({ restricted: true, lang: 'de_DE.UTF-8', tools: { zenity: { rc: 0 } } });
    assert.match(de.stderr, /Test Kit kann nicht starten/);
    const ja = runLauncher({ restricted: true, lang: 'ja_JP.UTF-8', tools: { zenity: { rc: 0 } } });
    assert.match(ja.stderr, /Test Kitを起動できません/);
    assert.match(ja.stderr, /tweakable-launch" --add-apparmor-profile/);
  },
);

test(
  'zenity refusing the text (locale not installed): retried in C.UTF-8, then the next tool',
  { skip },
  () => {
    const retried = runLauncher({
      restricted: true,
      lang: 'fr_CA.UTF-8',
      tools: { zenity: { rc: 255, rcInCUtf8: 0 }, kdialog: { rc: 0 } },
    });
    assert.deepEqual(retried.calls, ['zenity LC_ALL= --error', 'zenity LC_ALL=C.UTF-8 --error']);

    const toKdialog = runLauncher({
      restricted: true,
      tools: { zenity: { rc: 255 }, kdialog: { rc: 0 }, 'notify-send': { rc: 0 } },
    });
    assert.deepEqual(toKdialog.calls, [
      'zenity LC_ALL= --error',
      'zenity LC_ALL=C.UTF-8 --error',
      'kdialog LC_ALL= --title',
    ]);

    const toNotify = runLauncher({
      restricted: true,
      tools: { kdialog: { rc: 1 }, 'notify-send': { rc: 0 } },
    });
    assert.deepEqual(toNotify.calls, [
      'kdialog LC_ALL= --title',
      'notify-send LC_ALL= Test Kit cannot start',
    ]);
  },
);

test('a dialog the user closes is not a failure: no second dialog', { skip }, () => {
  const run = runLauncher({ restricted: true, tools: { zenity: { rc: 1 }, kdialog: { rc: 0 } } });
  assert.equal(run.status, 1);
  assert.deepEqual(run.calls, ['zenity LC_ALL= --error']);
});
