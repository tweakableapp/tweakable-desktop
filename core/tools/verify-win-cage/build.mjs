// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// build.mjs - assemble the self-contained Windows cage-verification bundle
// (verify.ts).
//
// esbuild-bundles verify.ts (pulling in the REAL containment / sandbox /
// egress-broker / node-runtime code) into verify.cjs, then lays the runtime
// assets around it so the whole thing is self-contained: the prebuilt
// AppContainer helper, the bundled win node.exe + npm, the node-proxy preload,
// and undici. Output goes to _bundle/win-cage-verify/ (gitignored - it holds an
// ~87 MB node.exe copy). Copy that folder to a Windows x64 machine and run
// win-cage-verify\run.bat.
//
// Run from the core dir:  node tools/verify-win-cage/build.mjs
//==============================================================================

import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const toolDir = path.dirname(fileURLToPath(import.meta.url));
/**
 * The core folder: core/ in the Kit repo.
 */
const coreDir = path.resolve(toolDir, '..', '..');
const outRoot = path.join(toolDir, '_bundle');
const bundle = path.join(outRoot, 'win-cage-verify');

const req = (rel) => {
  const p = path.join(coreDir, rel);
  if (!fs.existsSync(p)) {
    throw new Error(
      `missing ${rel} - build the core first (npm run build in ${coreDir}) so the win node ` +
        `tarball is extracted and the helper prebuilt is present.`,
    );
  }
  return p;
};

/**
 * Fail early with a clear message if any required input is absent.
 */
const helper = req('native/sandbox-helper/prebuilt/win-x64/sandbox-helper.exe');
const nodeBin = req('native/node/win-x64/bin/node.exe');
const npmCli = req('native/node/win-x64/lib/node_modules/npm/bin/npm-cli.js');
const preload = req('native/node-proxy-preload.cjs');
const undici = req('node_modules/undici');
void helper;
void nodeBin;
void npmCli;

console.log(`[verify-build] output -> ${bundle}`);
fs.rmSync(outRoot, { recursive: true, force: true });
fs.mkdirSync(bundle, { recursive: true });

// 1. Bundle the harness. bundle:true inlines the imported core modules; they
//    use only node builtins, so the single verify.cjs runs under the bundled
//    node.exe with no deps.
await esbuild.build({
  entryPoints: [path.join(toolDir, 'verify.ts')],
  outfile: path.join(bundle, 'verify.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  logLevel: 'info',
});

/**
 * 2. Runtime assets, laid out exactly where verify.ts / sandbox.ts /
 *    node-runtime.ts look.
 */
const copy = (src, relDest) => {
  const dest = path.join(bundle, relDest);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
  console.log(`[verify-build] + ${relDest}`);
};
copy(
  path.join(coreDir, 'native/sandbox-helper/prebuilt/win-x64'),
  'native/sandbox-helper/prebuilt/win-x64',
);
copy(path.join(coreDir, 'native/node/win-x64'), 'native/node/win-x64');
copy(preload, 'native/node-proxy-preload.cjs');
copy(undici, 'node_modules/undici');

/**
 * 3. run.bat - launches verify.cjs with the BUNDLED node.exe (the machine needs
 *    no node).
 *    CRLF, since it is a Windows batch file (this is generated output, not a
 *    repo source).
 */
const bat =
  [
    '@echo off',
    'setlocal',
    'rem Windows AppContainer cage verification - run on a Windows x64 machine.',
    '"%~dp0native\\node\\win-x64\\bin\\node.exe" "%~dp0verify.cjs" %*',
    'echo.',
    'echo (exit code %ERRORLEVEL%)',
    'pause',
  ].join('\r\n') + '\r\n';
fs.writeFileSync(path.join(bundle, 'run.bat'), bat);
console.log('[verify-build] + run.bat');

const readme =
  [
    'Tweakable - Windows AppContainer cage verification',
    '==================================================',
    '',
    'Proves the bundled node.exe runs INSIDE the AppContainer cage and `npm install`',
    'reaches registry.npmjs.org ONLY through the named-pipe egress bridge.',
    '',
    'Requirements on the Windows machine:',
    '  - Windows 10/11 x64',
    '  - working internet access (the broker resolves + reaches registry.npmjs.org)',
    '',
    'Run:',
    '  1. Copy this whole win-cage-verify\\ folder onto the Windows machine.',
    '  2. Double-click run.bat  (or:  run.bat  from a cmd prompt).',
    '',
    'What it does:',
    '  - stages native\\ + undici to %TEMP%\\tweakable-cage-verify (shared folders often',
    '    cannot hold the cage ACLs; set TWEAKABLE_VERIFY_INPLACE=1 to cage in place),',
    '  - probes the cage (helper --check),',
    '  - starts the egress broker + the pipe bridge,',
    '  - runs `node.exe npm install left-pad` confined (attempt A = the real agent-run',
    '    env; attempt B adds the Windows npm cache/profile redirect if A fails),',
    '  - negative control: a direct socket from inside the cage must be refused.',
    '',
    'PASS prints on the last line with exit code 0.',
  ].join('\r\n') + '\r\n';
fs.writeFileSync(path.join(bundle, 'README.txt'), readme);
console.log('[verify-build] + README.txt');

console.log('[verify-build] done.');
