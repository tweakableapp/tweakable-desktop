// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the shell scripts' own languages. The Linux Kit's install.sh (and
// the launcher it writes) and the "with the Kit" bundle's install-with-kit.sh
// are standalone: each carries its copy of the language pick + `t EN FR DE ES
// JA`, and of the yes / no answers. These keep the copies identical and in step
// with the core's languages (src/i18n.ts), and runnable on the Mac's bash 3.2.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { LANGS, OFFERED_LANGS } from '../src/i18n.ts';

const CORE = path.resolve(import.meta.dirname, '..');
const INSTALL_SH = 'tools/kit-packaging/templates/install.sh';
const WITH_KIT_SH = 'assets/with-kit/install-with-kit.sh';

function read(rel: string): string {
  return fs.readFileSync(path.join(CORE, rel), 'utf8');
}

/**
 * Every language pick + t() of a script, its code lines without their indent
 * (no comment, no blank line): from the `case` on the locale variables to the
 * end of t().
 */
function langBlocks(text: string): string[] {
  const blocks = [
    ...text.matchAll(/^\s*case "\$\{LANGUAGE:-[\s\S]*?^\s*t\(\) \{[\s\S]*?^\s*\}$/gm),
  ];
  return blocks.map((m) =>
    m[0]
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .join('\n'),
  );
}

/**
 * The words of a script's `is_no` / `is_yes` case.
 */
function answerWords(text: string, fn: 'is_no' | 'is_yes'): string[] {
  const m = new RegExp(
    `^${fn}\\(\\) \\(\\n\\s*shopt -s nocasematch\\n\\s*case "\\$1" in ([^)]*)\\)`,
    'm',
  ).exec(text);
  assert.ok(m, `${fn} not found`);
  return m[1].split('|').map((w) => w.trim());
}

test('the language pick and t(): the same in every copy, in the order of the core languages', () => {
  const blocks = [...langBlocks(read(INSTALL_SH)), ...langBlocks(read(WITH_KIT_SH))];
  assert.equal(blocks.length, 3, 'install.sh, its launcher, install-with-kit.sh');
  for (const b of blocks.slice(1)) assert.equal(b, blocks[0]);
  const others = OFFERED_LANGS.filter((l) => l !== 'en');
  for (const [i, lang] of others.entries()) {
    assert.ok(blocks[0].includes(`\n${lang}*) ui_lang=${lang} ;;\n`), `${lang} picked`);
    assert.ok(
      blocks[0].includes(`\n${lang}) printf '%s' "$${i + 2}" ;;\n`),
      `${lang} = t's $${i + 2}`,
    );
  }
  assert.ok(blocks[0].includes(`\n*) ui_lang=en ;;\n`));
});

test('is_yes / is_no: the same in every copy, the yes and no of every core language', () => {
  const words = (key: 'yes' | 'no') => [...new Set(LANGS.flatMap((l) => l[key]))];
  for (const rel of [INSTALL_SH, WITH_KIT_SH]) {
    const text = read(rel);
    assert.deepEqual(answerWords(text, 'is_yes'), words('yes'), `${rel} is_yes`);
    assert.deepEqual(answerWords(text, 'is_no'), words('no'), `${rel} is_no`);
  }
});

test('bash 3.2: no ${x,,} / ${x^^}, no $name right before a non-ASCII character', () => {
  // The Mac's /bin/bash 3.2 (the tests run both scripts there) has no case
  // change in an expansion, and in a UTF-8 locale it reads the first byte of
  // "“" / "」" as part of the name ("app_name\xE2: unbound variable"): write
  // ${name}.
  for (const rel of [INSTALL_SH, WITH_KIT_SH]) {
    for (const [i, line] of read(rel).split('\n').entries()) {
      const at = `${rel}:${i + 1}`;
      assert.doesNotMatch(line, /\$\{[^}]*(,,?|\^\^?)\}/, `${at}: a case change`);
      assert.doesNotMatch(line, /\$[A-Za-z_][A-Za-z0-9_]*\P{ASCII}/u, `${at}: use \${name}`);
    }
  }
});
