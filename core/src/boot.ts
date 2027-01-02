// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// boot.ts - the core's entry point (package.json `main`): the fast hand-over,
// then the core itself.
//
// A launch of a copy that already runs only has to tell the running core what
// it was asked (come to the front, open these files) and end. That is done
// here, with a handful of small modules loaded, instead of after the whole
// core is (launch-forward.ts has the why and the numbers). Every other launch
// loads main.ts right below, in the same tick: nothing here waits, so
// everything main.ts sets up before Electron is ready still runs before it.
//
// Keep this file's imports few and light: each one is paid by every launch.
//==============================================================================

import { app } from 'electron';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isDevNull, startCoreLogFile } from './core-log-file';
import { probeInstanceReplySync } from './instance-probe-sync';
import { processLaunchInputs, readCoreVersion, useCoreUserDataNamespace } from './kit-identity';
import { forwardLaunch } from './launch-forward';

/**
 * Linux: a core whose stdout goes nowhere (a core relaunched by Electron gets
 * /dev/null) logs to a file instead, from its first line on
 * (core-log-file.ts). Never for an app process run on this binary: its output
 * is the core's to read. The file's path, or null.
 */
const coreLogFile =
  process.platform === 'linux' &&
  !process.argv.some((a) => a.startsWith('--run-app-dist=')) &&
  isDevNull(1)
    ? (() => {
        useCoreUserDataNamespace();
        return startCoreLogFile({ dir: path.join(app.getPath('userData'), 'logs') });
      })()
    : null;
if (coreLogFile) {
  console.log(
    `[core] boot: pid=${process.pid} ppid=${process.ppid} core ${readCoreVersion() || '?'} - ` +
      `stdout goes nowhere, logging to ${coreLogFile}`,
  );
  console.log(`[core] boot: argv=${JSON.stringify(process.argv.slice(1))}`);
}

const handedOver = forwardLaunch(
  {
    // Only the macOS Kit bundle is itself an app's launcher (install-flow.ts
    // resolveAppDir), and the fast hand-over is not for macOS.
    ...processLaunchInputs(null),
    defaultApp: !!process.defaultApp,
    cwd: process.cwd(),
    userDataDir: () => {
      // The same private store as the launch itself (main.ts does this too).
      useCoreUserDataNamespace();
      return app.getPath('userData');
    },
  },
  probeInstanceReplySync,
);

if (handedOver) {
  // Written straight to the descriptor: the process ends on the next line,
  // and a stream may not have flushed by then.
  try {
    fs.writeSync(1, `${handedOver.message}\n`);
  } catch {
    // no stdout to write to (a GUI launch): the hand-over is done all the same
  }
  // The log file's copy (synchronous too): fs.writeSync bypasses it.
  if (coreLogFile) console.log(handedOver.message);
  app.exit(0);
} else {
  if (coreLogFile) console.log('[core] boot: no running copy to hand over to - loading the core');
  // The core. A real require, at this exact point: an `import` would load it
  // before the hand-over above.
  createRequire(__filename)('./main');
}
