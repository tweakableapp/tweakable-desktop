// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// node-execpath-preload.cjs - make a Linux bundled node's children start the
// bundled node again.
//
// On Linux the bundled node is musl-linked and runs THROUGH its musl loader
// (node-runtime.ts: `<loader> --library-path <binDir> <node> ...`), so inside
// it process.execPath is the LOADER, not node. Anything that starts a node
// child with process.execPath - child_process.fork() (vitest's default worker
// pool, jest-worker, tinypool...), or a plain spawn(process.execPath,
// [script]) - then runs the loader with no program: it prints its usage and the
// child dies at once ("Worker exited unexpectedly"). Windows / macOS launch
// node directly and never hit this.
//
// The core points TWEAKABLE_NODE_EXEC at a `node` shim script that re-execs the
// bundled node through the loader (node-runtime.ts nodeShimScript), and loads
// this file through NODE_OPTIONS (`--require`), so every node in the tree -
// children included, they inherit both - reports the shim as its execPath. Only
// when this node really runs through a musl loader: a stray NODE_OPTIONS in any
// other node leaves it untouched. Never throws.
//==============================================================================

try {
  const shim = process.env.TWEAKABLE_NODE_EXEC;
  const base = require('node:path').basename(process.execPath);
  if (shim && base.startsWith('ld-musl-')) process.execPath = shim;
} catch {
  // leave execPath as is
}
