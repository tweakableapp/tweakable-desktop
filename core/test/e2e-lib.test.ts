// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// tools/kit-packaging/e2e-lib.sh, the library the e2e-linux-*.sh scripts
// source: the PASS / FAIL tally and its result, reading an envelope's JSON, and
// the headless re-run under xvfb-run with the script's own arguments.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LIB = path.resolve(import.meta.dirname, '..', 'tools', 'kit-packaging', 'e2e-lib.sh');
const unix = process.platform !== 'win32';

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-e2e-lib-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function bash(script: string, env: NodeJS.ProcessEnv = process.env, args: string[] = []) {
  return spawnSync('bash', ['-c', script, 'test-script', ...args], { encoding: 'utf8', env });
}

test(
  'the tally: PASS / FAIL lines, then a GREEN result exiting 0 or a RED one exiting 1',
  { skip: !unix },
  () => {
    const green = bash(`source "${LIB}"; check "one" 1; check "two" 1; e2e_result "Thing"`);
    assert.equal(green.status, 0);
    assert.match(
      green.stdout,
      / {2}PASS {2}one\n {2}PASS {2}two\n\n== Result ==\n {2}2 passed, 0 failed\n {2}Thing: GREEN/,
    );
    const red = bash(
      `source "${LIB}"; check "one" 1; check "two" 0; check "three" ""; e2e_result "Thing"`,
    );
    assert.equal(red.status, 1);
    assert.match(
      red.stdout,
      / {2}FAIL {2}two\n {2}FAIL {2}three\n[\s\S]*1 passed, 2 failed\n {2}Thing: RED/,
    );
  },
);

test(
  "an envelope's JSON is read with or without a leading ./ in the archive",
  { skip: !unix },
  (t) => {
    const dir = tmpDir(t);
    fs.mkdirSync(path.join(dir, 'src', '.tweakable'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', '.tweakable', 'app.json'),
      '{"slug":"notes","coreMajor":1}',
    );
    spawnSync('tar', [
      '-czf',
      path.join(dir, 'bare.tar.gz'),
      '-C',
      path.join(dir, 'src'),
      '.tweakable',
    ]);
    spawnSync('tar', ['-czf', path.join(dir, 'dotted.tar.gz'), '-C', path.join(dir, 'src'), '.']);
    for (const archive of ['bare.tar.gz', 'dotted.tar.gz']) {
      const r = bash(
        `source "${LIB}"; e2e_envelope_json "${path.join(dir, archive)}" app.json > "${dir}/out.json"; ` +
          `json_field "${dir}/out.json" slug; json_field "${dir}/out.json" coreMajor`,
      );
      assert.equal(r.stdout, 'notes\n1\n', archive);
    }
  },
);

test(
  'without a display the script re-runs under xvfb-run, with its own arguments, once',
  { skip: !unix },
  (t) => {
    const dir = tmpDir(t);
    // A stand-in xvfb-run: drops its own `-a`, notes the call, runs the rest
    // with a fake display.
    fs.writeFileSync(
      path.join(dir, 'xvfb-run'),
      `#!/usr/bin/env bash\nshift\necho "xvfb-run $*" >> "${dir}/calls"\nDISPLAY=:99 exec "$@"\n`,
      { mode: 0o755 },
    );
    const script = path.join(dir, 'probe.sh');
    fs.writeFileSync(
      script,
      `source "${LIB}"\ne2e_headless "$@"\necho "args=$* display=$DISPLAY run_as_node=\${ELECTRON_RUN_AS_NODE:-unset}"\n`,
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      ELECTRON_RUN_AS_NODE: '1',
    };
    delete env.DISPLAY;
    delete env.E2E_XVFB;
    const r = spawnSync('bash', [script, '--bundle', 'a b.tar.gz'], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'args=--bundle a b.tar.gz display=:99 run_as_node=unset\n');
    assert.equal(
      fs.readFileSync(path.join(dir, 'calls'), 'utf8'),
      `xvfb-run bash ${script} --bundle a b.tar.gz\n`,
    );

    // With a display: no re-run.
    const withDisplay = spawnSync('bash', [script, 'x'], {
      encoding: 'utf8',
      env: { ...env, DISPLAY: ':5' },
    });
    assert.equal(withDisplay.stdout, 'args=x display=:5 run_as_node=unset\n');
    assert.equal(
      fs.readFileSync(path.join(dir, 'calls'), 'utf8').split('\n').length,
      2,
      'still one call',
    );
  },
);
