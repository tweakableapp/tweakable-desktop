// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// app-source.mjs - copy an app folder's SOURCE into a release: what the three
// Kit builders (build-linux-kit.mjs, build-mac-kit.mjs, build-windows-kit.mjs -
// the starter app) and the App installer builder (build-app.mjs) ship.
// What is left out is the core's own rule (src/app-source-skip.ts), which the
// core's Export follows too: the database, the developer's local state,
// generated output, `.env` secrets, OS clutter.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { isSkippedAppEntry } from '../../src/app-source-skip.ts';

export {
  APP_SOURCE_SKIP_ANYWHERE,
  APP_SOURCE_SKIP_TOP,
  APP_SOURCE_SKIP_TOP_PATHS,
  isSkippedAppEntry,
} from '../../src/app-source-skip.ts';

/**
 * Copy the app SOURCE in `src` to `dst` (created), leaving out everything
 * isSkippedAppEntry names.
 */
export function copyAppSource(src, dst) {
  copyDir(src, dst, '');
}

/**
 * `rel` = the folder's path inside the app (POSIX, '' = the app's top).
 */
function copyDir(src, dst, rel) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (isSkippedAppEntry(e.name, rel)) continue;
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d, rel ? `${rel}/${e.name}` : e.name);
    else if (e.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(s), d);
    else fs.copyFileSync(s, d);
  }
}
