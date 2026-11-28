// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// node-proxy-preload.cjs - make a caged node reach the egress broker, whatever
// it uses to connect.
//
// The confined `run` tool injects the egress broker's HTTP(S)_PROXY vars into
// node's env, but Node's built-in fetch/undici IGNORES those vars by default -
// so `node -e "fetch(...)"` inside the cage would try a direct socket (which
// the cage denies) even for an allow-listed host. npm works only because IT
// reads the proxy env itself.
//
// This preload (NODE_OPTIONS="--require <this>", agent-run.ts nodeProxyEnv)
// closes that gap in three independent parts, each wrapped in try/catch so that
// on any surprise it no-ops and node runs unchanged (it can never break `run` /
// `npm`):
//   1. the broker redial (below): a host:port connect to the broker goes to its
//      bridge path;
//   2. the in-cage fs shims (Windows + macOS): realpath / lstat on the cage's
//      denied ancestors;
//   3. the fetch dispatcher (last): global fetch() goes through the broker as a
//      ProxyAgent.
//
// 1. A caged child may have no way to reach the broker's loopback TCP port: a
//    Windows
// AppContainer has NO sockets at all - not even to loopback - and on Linux the
// empty network namespace has its own loopback. So the run tool sets
// TWEAKABLE_BROKER_PIPE to the broker's bridge: the helper's named pipe
// (\\.\pipe\...) on Windows, the broker's unix socket on Linux. Every tool
// still SEES the broker as the host:port in HTTP(S)_PROXY (npm, undici, https
// all parse that), so the single choke point net.Socket.prototype.connect is
// patched to redial exactly that host:port to the bridge path. Node's net
// connects to a pipe or unix socket path natively and never touches TCP for
// it - so npm/node/fetch all reach the broker unchanged. On any surprise it
// no-ops (the connect then fails closed inside the cage rather than escaping
// it).
//==============================================================================

try {
  const pipe = process.env.TWEAKABLE_BROKER_PIPE;
  const proxyUrl =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy;
  if (pipe && proxyUrl) {
    const bu = new URL(proxyUrl);
    const brokerHost = bu.hostname; // '127.0.0.1'
    const brokerPort = Number(bu.port);
    const net = require('node:net');
    const orig = net.Socket.prototype.connect;
    const isBroker = (host, port) =>
      Number(port) === brokerPort &&
      (host === brokerHost || host === 'localhost' || host === undefined);
    net.Socket.prototype.connect = function (...args) {
      try {
        // Normalized options form: connect(options[, cb]) or connect([options,
        // cb]).
        let opts = args[0];
        if (Array.isArray(opts)) opts = opts[0];
        if (opts && typeof opts === 'object' && !opts.path && isBroker(opts.host, opts.port)) {
          const cb = args.find((a) => typeof a === 'function');
          return orig.call(this, { path: pipe }, cb);
        }
        // Legacy positional form: connect(port[, host][, cb]).
        if (typeof args[0] === 'number' || /^\d+$/.test(String(args[0]))) {
          const host = typeof args[1] === 'string' ? args[1] : undefined;
          if (isBroker(host, Number(args[0]))) {
            const cb = args.find((a) => typeof a === 'function');
            return orig.call(this, { path: pipe }, cb);
          }
        }
      } catch {
        /* fall through to the original untouched */
      }
      return orig.apply(this, args);
    };
  }
} catch {
  // No pipe / bad proxy URL - leave net as-is (fail closed inside the cage).
}

// 2. In-cage fs shims: node's JS realpath lstats EVERY ancestor from the root
//    down. A Windows
// AppContainer cannot stat C:\ (the root grants the user but carries no
// ALL_APPLICATION_PACKAGES ACE), and the macOS Seatbelt cage cannot stat the
// ungranted ancestors of the app/core dirs (/Users, /), so any runtime realpath
// dies with EPERM.
// Linux is exempt: Landlock does not gate stat, so ancestor lstat just
// succeeds - hence this is scoped to win32 + darwin + the cage. The "in-cage"
// signal is the broker env the run tool injects:
// TWEAKABLE_BROKER_PIPE on Windows (named-pipe bridge), or the HTTP_PROXY
// broker env on macOS (the broker is a loopback port there, so there is no pipe
// var) - the same proxy env the fetch dispatcher (part 3) keys off. Two shims:
//   (a) fs.realpath/realpathSync/promises.realpath -> the NATIVE realpath, and
//      on EPERM/EACCES fall back to the resolved input path (best effort). This
//      is what fixes caged `npm` on both OSes.
//   (b) lstat on a BARE DRIVE ROOT that comes back EPERM -> the Stats of
//      %SystemRoot% (readable): walkers (npm's arborist) only ask "is the root
//      a symlink?" - a real dir Stats answers that.
//      This is Windows-specific: the isDriveRoot test never matches a POSIX
//      path, so on macOS (b) is a harmless no-op and only (a) does the work.
// The module LOADER's own realpath cannot be patched here (internal modules
// capture fs.realpathSync at bootstrap, before preloads), so caged win32/darwin
// children ALSO get --preserve-symlinks --preserve-symlinks-main in
// NODE_OPTIONS (agent-run.ts nodeProxyEnv, node-runtime.ts
// CAGED_REALPATH_FLAGS).
try {
  if (
    (process.platform === 'win32' || process.platform === 'darwin') &&
    (process.env.TWEAKABLE_BROKER_PIPE || process.env.HTTP_PROXY || process.env.http_proxy)
  ) {
    const fs = require('node:fs');
    const path = require('node:path');
    const eperm = (e) => e && (e.code === 'EPERM' || e.code === 'EACCES');
    const isDriveRoot = (p) => /^[A-Za-z]:[\\/]?$/.test(String(p));

    // (a) realpath family -> native, EPERM fallback to the resolved input.
    const rpSyncNative = fs.realpathSync.native;
    const rpNative = fs.realpath.native;
    const patchedSync = (p, options) => {
      try {
        return rpSyncNative(p, options);
      } catch (e) {
        if (eperm(e)) return path.resolve(String(p));
        throw e;
      }
    };
    patchedSync.native = rpSyncNative;
    fs.realpathSync = patchedSync;
    const patchedCb = (p, options, cb) => {
      if (typeof options === 'function') {
        cb = options;
        options = undefined;
      }
      rpNative(p, options, (err, resolved) => {
        if (err && eperm(err)) return cb(null, path.resolve(String(p)));
        cb(err, resolved);
      });
    };
    patchedCb.native = rpNative;
    fs.realpath = patchedCb;
    fs.promises.realpath = (p, options) =>
      new Promise((resolve, reject) =>
        patchedCb(p, options, (err, r) => (err ? reject(err) : resolve(r))),
      );

    // (b) drive-root lstat -> a readable directory's Stats (SystemRoot) instead
    //     of EPERM.
    let rootStats = null;
    const rootStatsFor = () => {
      if (!rootStats) rootStats = fs.statSync(process.env.SystemRoot || 'C:\\Windows');
      return rootStats;
    };
    const lstatSyncOrig = fs.lstatSync;
    fs.lstatSync = (p, options) => {
      try {
        return lstatSyncOrig(p, options);
      } catch (e) {
        if (eperm(e) && isDriveRoot(p)) return rootStatsFor();
        throw e;
      }
    };
    const lstatCbOrig = fs.lstat;
    fs.lstat = (p, options, cb) => {
      if (typeof options === 'function') {
        cb = options;
        options = undefined;
      }
      lstatCbOrig(p, options ?? {}, (err, st) => {
        if (err && eperm(err) && isDriveRoot(p)) {
          try {
            return cb(null, rootStatsFor());
          } catch (e2) {
            return cb(e2);
          }
        }
        cb(err, st);
      });
    };
    const lstatPromOrig = fs.promises.lstat;
    fs.promises.lstat = async (p, options) => {
      try {
        return await lstatPromOrig(p, options);
      } catch (e) {
        if (eperm(e) && isDriveRoot(p)) return rootStatsFor();
        throw e;
      }
    };
  }
} catch {
  // Any surprise -> leave fs untouched (the caged run then fails visibly, not
  // silently).
}

// 3. The fetch dispatcher: a ProxyAgent pointed at the broker, so a plain
//    `fetch()` routes
// through the broker exactly like the web_fetch tool. undici is required by
// ABSOLUTE path from the core's own node_modules (no NODE_PATH pollution of the
// app's resolution).
try {
  const path = require('node:path');
  // <installDir>/native/node-proxy-preload.cjs ->
  // <installDir>/node_modules/undici
  const { ProxyAgent, setGlobalDispatcher, fetch: undiciFetch } = require(
    path.join(__dirname, '..', 'node_modules', 'undici'),
  );
  const proxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy;
  if (proxy) {
    const u = new URL(proxy);
    const token = u.username
      ? 'Basic ' +
        Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString(
          'base64',
        )
      : undefined;
    const agent = new ProxyAgent({ uri: `${u.protocol}//${u.host}`, token });
    // setGlobalDispatcher only affects THIS (userland) undici instance, which
    // is NOT the one Node's built-in globalThis.fetch uses. So ALSO replace
    // globalThis.fetch with the userland undici's fetch bound to the proxy
    // agent - that is what actually makes a plain `fetch(...)` in the agent's
    // script route through the broker.
    setGlobalDispatcher(agent);
    globalThis.fetch = (input, init) => undiciFetch(input, { ...(init || {}), dispatcher: agent });
  }
} catch {
  // No undici / no proxy / bad proxy URL - leave fetch as-is.
}
