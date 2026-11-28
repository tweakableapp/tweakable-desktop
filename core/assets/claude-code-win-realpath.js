// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// claude-code-win-realpath.js - preloaded into Claude Code on Windows only
// (BUN_OPTIONS=--preload, set by the core: claude-code.ts claudeCodeEnv). A
// STOP-GAP until Claude Code / Bun fix it upstream: in the AppContainer cage,
// Bun's native realpath ALWAYS fails (EPERM): GetFinalPathNameByHandleW with
// DOS names asks the volume mount manager, which no AppContainer may open.
// Claude Code's bundled chokidar then walks a watched folder's parents up to
// the drive root and re-adds the root forever (100% CPU). On that refusal ONLY,
// this resolves the path in JavaScript instead (lstat each part, follow links),
// like Node's non-native fs.realpath. Nothing else in Claude Code is touched.
//==============================================================================

'use strict';
(() => {
  if (process.platform !== 'win32') return;
  const fs = process.getBuiltinModule('node:fs');
  const fsp = process.getBuiltinModule('node:fs/promises');
  const path = process.getBuiltinModule('node:path');
  const url = process.getBuiltinModule('node:url');
  const MAX_LINKS = 40;
  const refused = (e) => !!e && (e.code === 'EPERM' || e.code === 'EACCES');
  const asString = (p) =>
    typeof p === 'string'
      ? p
      : p instanceof URL
        ? url.fileURLToPath(p)
        : Buffer.isBuffer(p)
          ? p.toString()
          : String(p);
  const encoded = (r, opts) => {
    const enc = typeof opts === 'string' ? opts : opts && opts.encoding;
    return enc === 'buffer' ? Buffer.from(r) : r;
  };
  const loop = () =>
    Object.assign(new Error('too many levels of symbolic links'), { code: 'ELOOP' });
  const split = (p) => {
    const abs = path.resolve(asString(p));
    const root = path.parse(abs).root;
    return {
      root,
      parts: abs
        .slice(root.length)
        .split(/[\\/]+/)
        .filter(Boolean),
    };
  };

  function resolveSync(p, links = 0) {
    const { root, parts } = split(p);
    if (parts.length === 0) {
      try {
        fs.statSync(root);
      } catch (e) {
        if (!refused(e)) throw e; // the cage may not read the drive root itself
      }
      return root;
    }
    let out = root;
    for (let i = 0; i < parts.length; i++) {
      const next = path.join(out, parts[i]);
      if (fs.lstatSync(next).isSymbolicLink()) {
        if (links >= MAX_LINKS) throw loop();
        const target = path.resolve(out, fs.readlinkSync(next), ...parts.slice(i + 1));
        return resolveSync(target, links + 1);
      }
      out = next;
    }
    return out;
  }

  async function resolveAsync(p, links = 0) {
    const { root, parts } = split(p);
    if (parts.length === 0) {
      try {
        await fsp.stat(root);
      } catch (e) {
        if (!refused(e)) throw e;
      }
      return root;
    }
    let out = root;
    for (let i = 0; i < parts.length; i++) {
      const next = path.join(out, parts[i]);
      if ((await fsp.lstat(next)).isSymbolicLink()) {
        if (links >= MAX_LINKS) throw loop();
        const target = path.resolve(out, await fsp.readlink(next), ...parts.slice(i + 1));
        return resolveAsync(target, links + 1);
      }
      out = next;
    }
    return out;
  }

  const syncFallback = (orig) =>
    function realpathSync(p, opts) {
      try {
        return orig.call(this, p, opts);
      } catch (e) {
        if (!refused(e)) throw e;
        return encoded(resolveSync(p), opts);
      }
    };
  const promiseFallback = (orig) =>
    async function realpath(p, opts) {
      try {
        return await orig.call(this, p, opts);
      } catch (e) {
        if (!refused(e)) throw e;
        return encoded(await resolveAsync(p), opts);
      }
    };
  const callbackFallback = (orig) =>
    function realpath(p, opts, cb) {
      if (typeof opts === 'function') [opts, cb] = [undefined, opts];
      orig.call(this, p, opts, (err, r) => {
        if (!refused(err)) return cb(err, r);
        resolveAsync(p).then(
          (x) => cb(null, encoded(x, opts)),
          (e) => cb(e),
        );
      });
    };

  const sync = syncFallback(fs.realpathSync);
  sync.native = syncFallback(fs.realpathSync.native);
  fs.realpathSync = sync;
  const cb = callbackFallback(fs.realpath);
  cb.native = callbackFallback(fs.realpath.native);
  fs.realpath = cb;
  for (const p of new Set([fs.promises, fsp])) p.realpath = promiseFallback(p.realpath);

  // Proof for the core's update self-test that this ran (claude-code-check.ts),
  // then keep both variables out of everything Claude Code starts (the user's
  // own Bun programs must not get it).
  const mark = process.env.TWEAKABLE_PRELOAD_MARK;
  if (mark) {
    try {
      fs.writeFileSync(mark, 'realpath-fallback\n');
    } catch {
      /* the self-test then reports it missing */
    }
  }
  delete process.env.TWEAKABLE_PRELOAD_MARK;
  delete process.env.BUN_OPTIONS;
})();
