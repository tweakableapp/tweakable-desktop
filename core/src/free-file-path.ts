// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// free-file-path.ts - a name in a folder that is not taken yet: the name
// itself, else the same with -2, -3... before its extension. For the files
// the core writes where the user's own files are (an upload for the agent, a
// data save before an update or a restore): never one written over.
//
// Electron-free.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';

/**
 * `name` in `dir`, or name-2.ext, name-3.ext... the first one `taken` says is
 * free (default: a file that does not exist).
 */
export function freeFilePath(
  dir: string,
  name: string,
  taken: (file: string) => boolean = fs.existsSync,
): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; ; i++) {
    const candidate = path.join(dir, i === 1 ? name : `${stem}-${i}${ext}`);
    if (!taken(candidate)) return candidate;
  }
}
