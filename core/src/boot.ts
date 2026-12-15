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
import { probeInstanceReplySync } from './instance-probe-sync';
import { processLaunchInputs, useCoreUserDataNamespace } from './kit-identity';
import { forwardLaunch } from './launch-forward';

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
  app.exit(0);
} else {
  // The core. A real require, at this exact point: an `import` would load it
  // before the hand-over above.
  createRequire(__filename)('./main');
}
