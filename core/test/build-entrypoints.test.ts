// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The core build (build-core.mjs) transpiles the main process with esbuild
// `bundle: false`: it emits ONLY its entry points, every top-level src/*.ts
// (tools/core-entry-points.mjs). A local module the core imports at run time
// from anywhere else (a sub-folder, the shell's sources) would never be
// emitted, and the packaged core would die at launch with "Cannot find module
// './<name>'" while tsc, eslint and every unit test stay green. This walks the
// real import graph from the entry points and fails on any such module.
//==============================================================================

import assert from 'node:assert/strict';
import { test, fs, path } from './helpers.ts';
import { mainEntryPoints } from '../tools/core-entry-points.mjs';

const CORE = path.resolve(import.meta.dirname, '..');

/**
 * The local modules a source file needs at RUN time: `import ... from './x'`
 * with at least one value specifier (an `import type` / all-`type` import is
 * erased), a side-effect `import './x'`, `export ... from './x'`,
 * `require('./x')` and `import('./x')`. Resolved to `src/...ts` paths that
 * exist.
 */
function runtimeLocalImports(rel: string): string[] {
  const file = path.join(CORE, rel);
  const text = fs.readFileSync(file, 'utf8');
  const specs: string[] = [];
  // `[^;]` keeps a clause inside its own statement (else an `import ... from
  // 'electron';` would run on into the next import's local path).
  const importRe = /^\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+'(\.[^']+)'/gm;
  for (const m of text.matchAll(importRe)) {
    if (m[2]) continue; // import type / export type
    const clause = m[3];
    const braces = clause.match(/\{([\s\S]*)\}/);
    const outsideBraces = clause
      .replace(/\{[\s\S]*\}/, '')
      .replace(/,/g, '')
      .trim();
    const valueInBraces = braces
      ? braces[1]
          .split(',')
          .map((s) => s.trim())
          .some((s) => s && !s.startsWith('type '))
      : false;
    if (outsideBraces || valueInBraces || clause.trim() === '*' || clause.includes('* as')) {
      specs.push(m[4]);
    }
  }
  for (const m of text.matchAll(/^\s*import\s+'(\.[^']+)'/gm)) specs.push(m[1]);
  for (const m of text.matchAll(/\b(?:require|import)\(\s*'(\.[^']+)'\s*\)/g)) specs.push(m[1]);
  const out: string[] = [];
  for (const spec of specs) {
    const target = path.join(path.dirname(file), spec.replace(/\.(js|ts)$/, '') + '.ts');
    if (fs.existsSync(target)) out.push(path.relative(CORE, target).split(path.sep).join('/'));
  }
  return out;
}

test('every local module the core imports at run time is a build entry point', () => {
  const entries = new Set<string>(mainEntryPoints(CORE));
  const missing = new Map<string, string>(); // module -> who imports it
  const seen = new Set<string>();
  const queue = [...entries].filter((e) => fs.existsSync(path.join(CORE, e)));
  while (queue.length) {
    const rel = queue.pop()!;
    if (seen.has(rel)) continue;
    seen.add(rel);
    for (const dep of runtimeLocalImports(rel)) {
      if (!entries.has(dep) && !missing.has(dep)) missing.set(dep, rel);
      queue.push(dep);
    }
  }
  assert.deepEqual(
    [...missing].map(([dep, by]) => `${dep} (imported by ${by})`),
    [],
    'move these to a top-level src/*.ts (the build emits only those), or the packaged core cannot find them',
  );
});

/**
 * The programs the bundled PLAIN node runs from app.asar.unpacked (the terminal
 * hook, `tweakable-repro`, `tweakable-data`, the copy's work-tree reader)
 * cannot read inside app.asar, so every local module they load at run time must
 * be unpacked too - else the packaged core fails with "Cannot find module
 * './<name>'" (tree-copy.js's './error-text' did, and the repro copy could not
 * start).
 * Every list of them must hold that whole closure, and the lists must agree.
 */
function unpackedProgramLists(): Map<string, string[]> {
  const read = (rel: string) => fs.readFileSync(path.join(CORE, rel), 'utf8');
  const lists = new Map<string, string[]>();
  const ymlBlocks = (rel: string, label: (i: number) => string) => {
    const blocks = [...read(rel).matchAll(/^(\s*)asarUnpack:\n((?:\1\s+- .*\n)+)/gm)];
    assert.ok(blocks.length > 0, `${rel} has an asarUnpack list`);
    blocks.forEach((b, i) =>
      lists.set(
        label(i),
        [...b[2].matchAll(/- dist\/(\S+)\.js/g)].map((m) => m[1]),
      ),
    );
  };
  ymlBlocks(
    'electron-builder.yml',
    (i) => `electron-builder.yml ${['linux', 'mac'][i] ?? i}.asarUnpack`,
  );
  ymlBlocks(
    'tools/kit-packaging/templates/electron-builder.win.yml.tmpl',
    () => 'electron-builder.win.yml.tmpl',
  );
  const jsArray = (rel: string, re: RegExp) => {
    const m = read(rel).match(re);
    assert.ok(m, `${rel} lists the unpacked programs`);
    return [...m[1].matchAll(/'([^']+)\.js'/g)].map((x) => x[1]);
  };
  lists.set(
    'build-mac-kit.mjs',
    jsArray(
      'tools/kit-packaging/build-mac-kit.mjs',
      /for \(const f of \[([^\]]*'repro-cli\.js'[^\]]*)\]/,
    ),
  );
  lists.set(
    'finalize-windows-kit.mjs UNPACKED_PROGRAMS',
    jsArray(
      'tools/kit-packaging/finalize-windows-kit.mjs',
      /const UNPACKED_PROGRAMS = \[([^\]]*)\]/,
    ),
  );
  return lists;
}

test('every list of the unpacked programs holds every local module they load at run time', () => {
  const lists = unpackedProgramLists();
  assert.equal(
    lists.size,
    5,
    'linux + mac blocks, the Windows template, the mac + Windows build checks',
  );
  const reference = lists.get('electron-builder.yml linux.asarUnpack')!;
  for (const must of [
    'claude-hook',
    'antigravity-mcp',
    'repro-cli',
    'data-cli',
    'data-change-runner',
    'repro-tree-reader',
  ])
    assert.ok(reference.includes(must), `${must}.js is unpacked`);
  for (const [where, names] of lists) {
    const closure = new Set<string>();
    const queue = names.map((n) => `src/${n}.ts`);
    while (queue.length) {
      const rel = queue.pop()!;
      if (closure.has(rel)) continue;
      closure.add(rel);
      queue.push(...runtimeLocalImports(rel));
    }
    const missing = [...closure]
      .map((rel) => rel.replace(/^src\/(.*)\.ts$/, '$1'))
      .filter((n) => !names.includes(n));
    assert.deepEqual(
      missing,
      [],
      `${where}: add dist/<name>.js for each (an unpacked program loads it)`,
    );
    assert.deepEqual([...names].sort(), [...reference].sort(), `${where} matches the linux list`);
  }
});

test('the main-process build takes its entry points from core-entry-points.mjs (every top-level src/*.ts)', () => {
  const build = fs.readFileSync(path.join(CORE, 'build-core.mjs'), 'utf8');
  assert.match(build, /entryPoints: mainEntryPoints\(process\.cwd\(\)\)/);
  const entries = mainEntryPoints(CORE);
  for (const must of ['src/main.ts', 'src/shell-preload.ts', 'src/license-preload.ts'])
    assert.ok(entries.includes(must), `${must} is an entry point`);
  assert.ok(
    entries.every((e: string) => /^src\/[^/]+\.ts$/.test(e) && !e.endsWith('.d.ts')),
    'only top-level src/*.ts files',
  );
});
