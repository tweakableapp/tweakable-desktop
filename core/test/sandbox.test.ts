// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the sandbox MECHANISM's policy->argv/profile translation
// (sandbox.ts). The actual kernel enforcement (Landlock / Seatbelt /
// AppContainer) needs the native helper + the OS (the sandbox-*.test.ts kernel
// suites, which self-skip where it is missing). What is deterministic and
// testable HERE is the pure translation from a resolved scope into the exact
// arguments/profile handed to each OS backend - a bug there (a dropped --rw, a
// missing deny, a port hole opened too wide) is a silent cage hole.
//
// Under test: helperArgv (Linux), winHelperArgv (Windows), macProfile (SBPL),
// the per-app AppContainer profile name (stable + distinct), and
// enforcementStatus (Unconfined reads as danger). Pure string/argv builders,
// no spawning - except one macOS kernel test of the agents' signal rule.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  helperArgv,
  winHelperArgv,
  macProfile,
  macCanonicalPath,
  macConfinedArgv,
  enforcementStatus,
  osMechanism,
  networkConfinable,
  localSocketsConfinable,
  resolveRunNetMode,
  spawnConfined,
  netnsAvailable,
  LANDLOCK_NET_ABI,
  LANDLOCK_UNIX_ABI,
  MAC_OS_VERSION_FILE,
} from '../src/sandbox.ts';
import { macAgentCageScope, macAgentProfileOpts } from '../src/agent-cli.ts';
import type { ContainmentScope } from '../src/containment.ts';

/**
 * A resolved Confined-shaped scope (what computeScope produces): core
 * read-only, app read/write.
 */
const scope: ContainmentScope = {
  level: 'confined',
  unconfined: false,
  read: ['/opt/core', '/apps/appA'],
  write: ['/apps/appA'],
  hosts: ['api.anthropic.com'],
  grants: [],
};

test('helperArgv emits --ro per read dir then --rw per write dir, in order', () => {
  assert.deepEqual(helperArgv(scope), [
    '--ro',
    '/opt/core',
    '--ro',
    '/apps/appA',
    '--rw',
    '/apps/appA',
  ]);
});

test('helperArgv --deny-tcp punches exactly one hole per VALID port (the broker); junk dropped', () => {
  const argv = helperArgv(scope, { denyTcp: true, allowTcpPorts: [54321, 0, 70000, 1.5, -1] });
  assert.ok(argv.includes('--deny-tcp'));
  // Only the one legal port becomes a connect hole; 0 / >65535 / non-integer /
  // negative are dropped.
  const holes = argv.filter((_a, i) => argv[i - 1] === '--allow-tcp-connect');
  assert.deepEqual(holes, ['54321']);
});

test("helperArgv --allow-unix per ABSOLUTE socket folder (the core's own sockets); relative dropped", () => {
  const argv = helperArgv(scope, { allowUnix: ['/run/user/1000/tweakable-x', 'rel/dir'] });
  const holes = argv.filter((_a, i) => argv[i - 1] === '--allow-unix');
  assert.deepEqual(holes, ['/run/user/1000/tweakable-x']);
  // A unix grant never widens the file scope: still exactly the scope's --ro /
  // --rw.
  assert.deepEqual(
    argv.filter((a) => a === '--ro' || a === '--rw'),
    ['--ro', '--ro', '--rw'],
  );
  assert.ok(!helperArgv(scope).includes('--allow-unix'), 'no grant unless asked');
});

test('localSocketsConfinable: Linux needs Landlock ABI >= 9; macOS / Windows always', () => {
  assert.equal(
    LANDLOCK_UNIX_ABI,
    9,
    'the unix-socket ABI boundary (LANDLOCK_ACCESS_FS_RESOLVE_UNIX)',
  );
  for (const abi of [0, 1, 4, 8]) assert.equal(localSocketsConfinable('linux', abi), false);
  for (const abi of [9, 10]) assert.equal(localSocketsConfinable('linux', abi), true);
  assert.equal(localSocketsConfinable('darwin', 0), true);
  assert.equal(localSocketsConfinable('win32', 0), true);
});

test('helperArgv --allow-tcp-bind: port 0 (ephemeral) kept, junk dropped, only with denyTcp', () => {
  const argv = helperArgv(scope, { denyTcp: true, allowTcpBindPorts: [0, 65535, 70000, -1, 1.5] });
  const binds = argv.filter((_a, i) => argv[i - 1] === '--allow-tcp-bind');
  assert.deepEqual(binds, ['0', '65535']);
  assert.ok(!helperArgv(scope, { allowTcpBindPorts: [0] }).includes('--allow-tcp-bind'));
});

test('helperArgv --netns: forwarder to the broker socket (+ the inbound socket); bad input throws', () => {
  const argv = helperArgv(scope, {
    denyTcp: true,
    allowTcpPorts: [40000],
    netns: {
      proxyPort: 40000,
      proxySocket: '/run/user/1/t/claude-egress.sock',
      inboundSocket: '/tmp/h/cb.sock',
    },
  });
  const i = argv.indexOf('--netns');
  assert.ok(i >= 0);
  assert.deepEqual(argv.slice(i, i + 5), [
    '--netns',
    '--netns-proxy',
    '40000:/run/user/1/t/claude-egress.sock',
    '--netns-inbound',
    '/tmp/h/cb.sock',
  ]);
  assert.ok(argv.includes('--deny-tcp'), 'the Landlock TCP rules stay on inside the namespace');
  assert.throws(() => helperArgv(scope, { netns: { proxyPort: 0, proxySocket: '/s' } }));
  assert.throws(() => helperArgv(scope, { netns: { proxyPort: 1, proxySocket: 'rel.sock' } }));
  assert.throws(() =>
    helperArgv(scope, { netns: { proxyPort: 1, proxySocket: '/s', inboundSocket: 'rel' } }),
  );
  assert.ok(!helperArgv(scope).includes('--netns'));
});

test('helperArgv privateProc: its own PID namespace + a fresh /proc, only when asked', () => {
  const argv = helperArgv(scope, { privateProc: true });
  const i = argv.indexOf('--pidns');
  assert.ok(i >= 0);
  assert.equal(argv[i + 1], '--private-proc');
  assert.ok(!helperArgv(scope).includes('--pidns'));
  assert.ok(!helperArgv(scope, { privateProc: false }).includes('--private-proc'));
});

test('helperArgv without denyTcp adds no network flags', () => {
  const argv = helperArgv(scope);
  assert.ok(!argv.includes('--deny-tcp'));
  assert.ok(!argv.includes('--allow-tcp-connect'));
});

test('winHelperArgv leads with a per-app profile + --no-lpac, then the scope dirs', () => {
  // Every command runs as a regular AppContainer (--no-lpac): node/npm/npx need
  // it (winsock), and a real LPAC would not tighten the System32 read surface
  // anyway (those files carry the ALL_RESTRICTED_APPLICATION_PACKAGES ACE by
  // design).
  const argv = winHelperArgv(scope, { denyTcp: true });
  assert.equal(argv[0], '--profile');
  assert.match(argv[1], /^Tweakable\.Cage\.[0-9a-f]{16}$/);
  assert.equal(argv[2], '--no-lpac');
  assert.ok(argv.includes('--ro') && argv.includes('--rw'));
  assert.ok(argv.includes('--deny-tcp'));
  // An AppContainer cannot reach loopback TCP, so no port hole is forwarded
  // (the pipe bridge is its egress channel instead) - passing
  // --allow-tcp-connect would be a no-op wart.
  assert.ok(!argv.includes('--allow-tcp-connect'));
});

test('winHelperArgv marks the core installDir --ro-preauth (not re-ACLed) but keeps other reads --ro', () => {
  // scope.read = ['/opt/core' (=installDir), '/apps/appA']. With installDir
  // passed, core must become --ro-preauth (granted once at install, never
  // re-ACLed per run) while the user-owned app dir stays a normal per-run --ro
  // grant. The writable app dir is unchanged.
  const argv = winHelperArgv(scope, {}, '/opt/core');
  const at = (flag: string): string => argv[argv.indexOf(flag) + 1];
  assert.ok(argv.includes('--ro-preauth'), 'core must be passed as --ro-preauth');
  assert.equal(at('--ro-preauth'), '/opt/core');
  assert.equal(at('--ro'), '/apps/appA', 'the app dir keeps the per-run --ro grant');
  // core must NOT also appear under a plain --ro (it is granted once at install
  // instead).
  const roValues = argv.filter((_a, i) => argv[i - 1] === '--ro');
  assert.ok(!roValues.includes('/opt/core'), 'core must not get a per-run --ro grant');
  assert.equal(at('--rw'), '/apps/appA');
});

test('winHelperArgv without installDir keeps every read as --ro (backwards compatible)', () => {
  const argv = winHelperArgv(scope);
  assert.ok(!argv.includes('--ro-preauth'));
  const roValues = argv.filter((_a, i) => argv[i - 1] === '--ro');
  assert.deepEqual(roValues, ['/opt/core', '/apps/appA']);
});

test('winHelperArgv per-app profile name is STABLE for one app and DISTINCT across apps', () => {
  const a1 = winHelperArgv(scope)[1];
  const a2 = winHelperArgv({ ...scope, read: ['/opt/core'] })[1]; // same write[0]=/apps/appA
  assert.equal(a1, a2, 'profile name derives from the app folder, so it is stable');
  const other = winHelperArgv({ ...scope, write: ['/apps/appB'] })[1];
  assert.notEqual(a1, other, 'a different app must get a different AppContainer SID/profile');
});

test('macProfile is deny-by-default, imports the OS base, and never grants user data', () => {
  const p = macProfile(scope);
  assert.match(p, /^\(version 1\)/);
  assert.ok(p.includes('(deny default)'));
  assert.ok(p.includes('(import "system.sb")'));
  assert.ok(p.includes('(allow process-exec*)'));
  // No /Users or home path is ever emitted (user secrets stay kernel-refused by
  // deny-default).
  assert.ok(!/\/Users\b/.test(p));
});

test('macProfile system-read floor is TIGHT: only /usr/lib; /System/Library denied (iteration 3), no /etc, /bin, /sbin', () => {
  const p = macProfile(scope);
  // The only system-lib READ grant is /usr/lib; frameworks resolve from the
  // dyld shared cache.
  assert.ok(p.includes('(subpath "/usr/lib")'), 'keeps /usr/lib for system dylibs');
  // /System/Library is not granted as files - it is explicitly DENIED
  // (frameworks load from the shared cache), with only the pre-Ventura in-place
  // dyld cache dir re-allowed after it.
  assert.ok(
    p.includes('(deny file-read* (subpath "/System/Library"))'),
    'denies /System/Library files (iteration 3 experiment)',
  );
  assert.ok(
    p.includes('(allow file-read* (subpath "/System/Library/dyld"))'),
    're-allows the in-place dyld cache dir so the deny can never cut the shared cache',
  );
  assert.ok(
    p.indexOf('(deny file-read* (subpath "/System/Library"))') <
      p.indexOf('(allow file-read* (subpath "/System/Library/dyld"))'),
    'the dyld re-allow is emitted AFTER the /System/Library deny (last-match-wins keeps the cache)',
  );
  // No grant lets `cat /etc/hosts` through: /private/etc appears ONLY in a
  // deny, never in an allow.
  assert.ok(
    !/\(allow file-read\*[^)]*"\/private\/etc"/.test(p),
    'NO /etc read grant - closed the cat /etc/hosts leak',
  );
  assert.ok(!p.includes('(subpath "/bin")'), 'NO /bin - we exec only our own bundled toolbox');
  assert.ok(!p.includes('(subpath "/sbin")'), 'NO /sbin');
  assert.ok(
    !/\(subpath "\/usr"\)/.test(p),
    'NO wholesale /usr (excludes /usr/bin, /usr/local, /usr/share)',
  );
  assert.ok(!/\(subpath "\/System"\)/.test(p), 'NO wholesale /System');
});

test('macProfile explicitly DENIES the account/config paths system.sb still grants (iteration 2)', () => {
  const p = macProfile(scope);
  // system.sb's own grants (passwd/group/localtime + the dslocal account store)
  // let a caged `cat /etc/passwd` succeed; an appended deny overrides them
  // (SBPL last-match-wins).
  assert.ok(
    p.includes('(deny file-read* (subpath "/private/etc"))'),
    'denies /private/etc - closes the residual cat /etc/passwd leak',
  );
  assert.ok(
    p.includes('(deny file-read* (subpath "/private/var/db/dslocal"))'),
    'denies the dslocal local-account store',
  );
  // The deny must come AFTER the import (else it would not override the base
  // grant).
  assert.ok(
    p.indexOf('(import "system.sb")') < p.indexOf('(deny file-read* (subpath "/private/etc"))'),
    'the /etc deny is emitted after the system.sb import so last-match-wins makes it stick',
  );
});

test('macProfile grants read on read dirs and read+write on write dirs (write implies read)', () => {
  const p = macProfile(scope);
  assert.ok(p.includes('(allow file-read* (subpath "/opt/core"))'));
  // The writable app dir gets a file-write* AND file-read* grant.
  assert.ok(p.includes('(allow file-write* file-read* (subpath "/apps/appA"))'));
});

test('macProfile grants file-read-METADATA on the scoped paths ancestors (so realpath / node:sqlite works)', () => {
  // A /Users-style scope: the fix must let stat traverse the deep ancestor
  // chain.
  const deep: ContainmentScope = {
    ...scope,
    read: ['/Users/j/dev/app', '/opt/core'],
    write: ['/Users/j/dev/app'],
  };
  const p = macProfile(deep);
  // Each ancestor of a scoped path is granted stat-only, as a LITERAL (not a
  // subpath subtree).
  for (const anc of ['/Users/j/dev', '/Users/j', '/Users', '/opt']) {
    assert.ok(
      p.includes(`(allow file-read-metadata (literal "${anc}"))`),
      `ancestor ${anc} must be stat-able (file-read-metadata literal)`,
    );
  }
  // Metadata only: no ancestor is granted a data read or a subpath (which would
  // leak contents/listing).
  assert.ok(!/\(allow file-read\* \(subpath "\/Users"\)\)/.test(p), 'no /Users data/subtree read');
  assert.ok(
    !p.includes('(allow file-read-metadata (subpath'),
    'ancestors are literals, never subpaths',
  );
});

test(
  'macProfile also grants a symlinked scope path in its RESOLVED form (the one Seatbelt matches)',
  {
    // Needs REAL on-disk paths (it resolves a symlink), and a Seatbelt profile
    // holds POSIX paths.
    skip: process.platform === 'win32' && 'a Seatbelt profile over real paths needs a POSIX host',
  },
  (t) => {
    // macOS's own /tmp and /var (so os.tmpdir()) are symlinks into /private;
    // Seatbelt matches the resolved vnode path, so a rule written only for the
    // symlinked form would deny everything.
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-sbpl-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    fs.mkdirSync(path.join(base, 'real/app'), { recursive: true });
    fs.symlinkSync(path.join(base, 'real'), path.join(base, 'link'));
    const viaLink = path.join(base, 'link/app');
    const resolved = path.join(base, 'real/app');
    assert.equal(macCanonicalPath(viaLink), resolved);
    // A not-yet-existing tail keeps its name under the resolved ancestor.
    assert.equal(macCanonicalPath(path.join(viaLink, 'new/x')), path.join(resolved, 'new/x'));
    // Nothing resolvable: unchanged.
    assert.equal(macCanonicalPath('/no-such-root/a/b'), '/no-such-root/a/b');

    const p = macProfile({ ...scope, read: [viaLink], write: [viaLink] });
    for (const dir of [viaLink, resolved]) {
      assert.ok(p.includes(`(allow file-read* (subpath "${dir}"))`), `read ${dir}`);
      assert.ok(p.includes(`(allow file-write* file-read* (subpath "${dir}"))`), `write ${dir}`);
    }
    // Both ancestor chains stay stat-able (the symlink itself, then the real
    // dir it points to).
    for (const anc of [path.join(base, 'link'), path.join(base, 'real')]) {
      assert.ok(p.includes(`(allow file-read-metadata (literal "${anc}"))`), `ancestor ${anc}`);
    }
    // A path with no symlink is emitted once, not duplicated.
    const plain = macProfile({ ...scope, read: [resolved], write: [] });
    assert.equal(plain.split(`(subpath "${resolved}")`).length - 1, 1);
  },
);

test('macProfile network: denyTcp denies all then re-allows only the broker port(s)', () => {
  const denied = macProfile(scope, { denyTcp: true, allowTcpPorts: [7777, 99999] });
  assert.ok(denied.includes('(deny network*)'));
  assert.ok(denied.includes('(allow network-outbound (remote ip "localhost:7777"))'));
  assert.ok(!denied.includes('99999'), 'an out-of-range port must not open a hole');
  // Without denyTcp the profile leaves the network open (used e.g. by the
  // file-only self-test).
  const open = macProfile(scope);
  assert.ok(open.includes('(allow network*)'));
  assert.ok(!open.includes('(deny network*)'));
});

test('macProfile signals: itself only, unless the tree may signal its own processes', () => {
  const plain = macProfile(scope, { denyTcp: true });
  assert.ok(plain.includes('(allow signal (target self))'));
  assert.ok(!plain.includes('same-sandbox'));
  const own = macProfile(scope, { denyTcp: true, signalSameSandbox: true });
  assert.ok(own.includes('(allow signal (target self))'));
  assert.ok(own.includes('(allow signal (target same-sandbox))'));
  assert.ok(!own.includes('(target children)'));
});

test('macProfile OS version file: that one file of /System/Library, on demand, after the deny', () => {
  const rule = `(allow file-read* (literal "${MAC_OS_VERSION_FILE}"))`;
  assert.ok(!macProfile(scope).includes(MAC_OS_VERSION_FILE), 'not read by default');
  const p = macProfile(scope, { macOsVersionFile: true });
  assert.ok(p.includes(rule));
  assert.ok(
    p.indexOf('(deny file-read* (subpath "/System/Library"))') < p.indexOf(rule),
    'emitted AFTER the /System/Library deny (last-match-wins)',
  );
  // Nothing else of /System/Library comes with it.
  assert.equal(p.match(/\(allow [^)]*"\/System\/Library[^"]*"/g)?.length, 2);
});

test(
  'macOS kernel: the OS version file is readable caged only with its option',
  { skip: process.platform !== 'darwin' && 'needs Seatbelt (/usr/bin/sandbox-exec)' },
  () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-osver-')));
    try {
      const cage = macAgentCageScope(
        { level: 'confined', unconfined: false, read: [dir], write: [dir], hosts: [], grants: [] },
        { installDir: dir, configDir: dir, hosts: [] },
      );
      const read = (file: string, opts: Parameters<typeof macConfinedArgv>[3]) => {
        const c = macConfinedArgv(cage, '/bin/cat', [file], opts);
        return spawnSync(c.file, c.args, {
          cwd: dir,
          encoding: 'utf8',
          env: { PATH: '/usr/bin:/bin' },
        });
      };
      const agent = macAgentProfileOpts(9, []);
      assert.notEqual(read(MAC_OS_VERSION_FILE, agent).status, 0, 'refused by default');
      const allowed = read(MAC_OS_VERSION_FILE, { ...agent, macOsVersionFile: true });
      assert.equal(allowed.status, 0, allowed.stderr);
      assert.match(allowed.stdout, /ProductVersion/);
      // Its neighbours stay refused.
      const other = '/System/Library/CoreServices/SystemVersionCompat.plist';
      assert.notEqual(read(other, { ...agent, macOsVersionFile: true }).status, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('macAgentProfileOpts: one port out, the core sockets, signals inside the cage; listening on demand', () => {
  assert.deepEqual(macAgentProfileOpts(4000, ['/tmp/hooks']), {
    denyTcp: true,
    allowTcpPorts: [4000],
    allowUnix: ['/tmp/hooks'],
    allowLoopbackListen: false,
    signalSameSandbox: true,
  });
  const strict = macProfile(scope, macAgentProfileOpts(4000, ['/tmp/hooks']));
  assert.ok(strict.includes('(allow signal (target same-sandbox))'));
  assert.ok(strict.includes('(allow network-outbound (remote ip "localhost:4000"))'));
  assert.ok(!strict.includes('network-bind'));
  const listening = macProfile(scope, macAgentProfileOpts(4000, [], true));
  assert.ok(listening.includes('network-bind'));
  assert.ok(listening.includes('(allow signal (target same-sandbox))'));
});

test(
  'macOS kernel: a caged agent stops the commands it started, and nothing outside its cage',
  { skip: process.platform !== 'darwin' && 'needs Seatbelt (/usr/bin/sandbox-exec)' },
  () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-signal-')));
    const outside = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    const started: number[] = [];
    // A child in the agent's own process group, one in a group of its own (how
    // agents start their commands), then a process outside the cage.
    const script = [
      'sleep 30 >/dev/null 2>&1 & a=$!',
      'set -m; sleep 30 >/dev/null 2>&1 & b=$!; set +m',
      'echo "pids $a $b"',
      'kill "$a" 2>/dev/null; echo "child $?"',
      'kill -- "-$b" 2>/dev/null; echo "group $?"',
      'kill "$OUTSIDE" 2>/dev/null; echo "outside $?"',
    ].join('\n');
    const run = (opts: Parameters<typeof macConfinedArgv>[3]) => {
      const cage = macAgentCageScope(
        { level: 'confined', unconfined: false, read: [dir], write: [dir], hosts: [], grants: [] },
        { installDir: dir, configDir: dir, hosts: [] },
      );
      const c = macConfinedArgv(cage, '/bin/bash', ['-c', script], opts);
      const r = spawnSync(c.file, c.args, {
        cwd: dir,
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', HOME: dir, TMPDIR: dir, OUTSIDE: String(outside.pid) },
      });
      const answers: Record<string, string> = {};
      for (const line of r.stdout.split('\n')) {
        const [name, ...rest] = line.split(' ');
        if (name === 'pids') started.push(...rest.map(Number));
        else if (name) answers[name] = rest[0] === '0' ? 'allowed' : 'refused';
      }
      return answers;
    };
    try {
      // An agent's profile: both of its commands stop.
      assert.deepEqual(run(macAgentProfileOpts(9, [])), {
        child: 'allowed',
        group: 'allowed',
        outside: 'refused',
      });
      // Why it has the rule: without it, it cannot stop its own command.
      assert.deepEqual(run({ denyTcp: true, allowTcpPorts: [9] }), {
        child: 'refused',
        group: 'refused',
        outside: 'refused',
      });
      assert.equal(outside.exitCode, null);
      assert.equal(outside.signalCode, null);
    } finally {
      outside.kill('SIGKILL');
      for (const pid of started) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already stopped.
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('macProfile listening: no loopback listener unless asked for', () => {
  const rule = '(allow network-bind network-inbound (local ip "localhost:*"))';
  assert.ok(!macProfile(scope, { denyTcp: true, allowTcpPorts: [7777] }).includes(rule));
  const listening = macProfile(scope, {
    denyTcp: true,
    allowTcpPorts: [7777],
    allowLoopbackListen: true,
  });
  assert.ok(listening.includes(rule));
  // Still one way out only: the listener adds no outbound rule.
  assert.equal(listening.match(/network-outbound \(remote ip/g)?.length, 1);
});

test('macProfile SBPL-escapes quotes and backslashes in a path (no profile injection)', () => {
  const weird: ContainmentScope = {
    ...scope,
    read: ['/apps/we"ird\\dir'],
    write: [],
  };
  const p = macProfile(weird);
  // The double-quote and backslash are escaped so the path can't break out of
  // its SBPL literal.
  assert.ok(p.includes('(allow file-read* (subpath "/apps/we\\"ird\\\\dir"))'));
});

test('enforcementStatus reports Unconfined as an explicit danger, not ready', () => {
  const s = enforcementStatus('unconfined', '/opt/core');
  assert.equal(s.ready, false);
  assert.equal(s.kind, 'danger');
  assert.equal(s.state, 'unconfined');
});

// --- network confinability: the ABI-4 boundary the egress guarantee depends on
// On Linux, Landlock can only deny TCP at ABI >= 4 (kernel 6.7+). Below that
// the FILE cage still holds but --deny-tcp is silently a no-op, so a "confined"
// `run` child would have UNRESTRICTED direct network - the egress broker
// bypassed. spawnConfined fails closed on that (refuses denyTcp when
// !networkConfinable), so the exact boundary is security-critical.

test('networkConfinable: Linux needs ABI >= 4; below it, network cannot be confined', () => {
  assert.equal(LANDLOCK_NET_ABI, 4, 'the net-rule ABI boundary must stay 4 (kernel 6.7+)');
  // The dangerous range: FS cage works, network does NOT - must be reported as
  // NOT confinable.
  for (const abi of [1, 2, 3]) {
    assert.equal(networkConfinable('linux', abi), false, `Linux ABI ${abi} cannot confine network`);
  }
  // ABI 4+ can enforce the deny-TCP + broker-hole policy.
  for (const abi of [4, 5, 9]) {
    assert.equal(networkConfinable('linux', abi), true, `Linux ABI ${abi} can confine network`);
  }
});

test('networkConfinable: macOS + Windows enforce network in their profile/AppContainer (any version)', () => {
  // Seatbelt (deny network*) and AppContainer (no net capability) do not depend
  // on a Landlock ABI.
  assert.equal(networkConfinable('darwin', 0), true);
  assert.equal(networkConfinable('win32', 0), true);
  // An unknown platform is not confinable (fail safe).
  assert.equal(networkConfinable('freebsd', 99), false);
});

test('resolveRunNetMode: the run tool network mode across kernel + approval + userns', () => {
  const mode = (o: Partial<Parameters<typeof resolveRunNetMode>[0]>) =>
    resolveRunNetMode({
      platform: 'linux',
      linuxAbi: 4,
      approvedUnconfined: false,
      netnsAvailable: true,
      ...o,
    });
  // Network-confinable kernel/OS -> always the broker, regardless of
  // approval/userns.
  assert.equal(mode({ linuxAbi: 4 }), 'broker');
  assert.equal(mode({ linuxAbi: 9 }), 'broker');
  assert.equal(
    resolveRunNetMode({
      platform: 'darwin',
      linuxAbi: 0,
      approvedUnconfined: false,
      netnsAvailable: false,
    }),
    'broker',
  );
  assert.equal(
    resolveRunNetMode({
      platform: 'win32',
      linuxAbi: 0,
      approvedUnconfined: false,
      netnsAvailable: false,
    }),
    'broker',
  );
  // Old kernel (ABI < 4), NOT approved: default to "no network" when an empty
  // netns is possible.
  assert.equal(mode({ linuxAbi: 3, approvedUnconfined: false, netnsAvailable: true }), 'none');
  assert.equal(mode({ linuxAbi: 1, approvedUnconfined: false, netnsAvailable: true }), 'none');
  // Old kernel, not approved, and NO userns -> can't do "no network" either:
  // refuse (fail closed).
  assert.equal(mode({ linuxAbi: 3, approvedUnconfined: false, netnsAvailable: false }), 'refuse');
  // Old kernel, user APPROVED unconfined network -> open (host network); userns
  // irrelevant.
  assert.equal(mode({ linuxAbi: 3, approvedUnconfined: true, netnsAvailable: false }), 'open');
  assert.equal(mode({ linuxAbi: 1, approvedUnconfined: true, netnsAvailable: true }), 'open');
  // Approval NEVER downgrades a confinable kernel away from the broker (it's
  // ignored there).
  assert.equal(mode({ linuxAbi: 9, approvedUnconfined: true }), 'broker');
});

test('enforcementStatus reports a Linux net-confinement gap honestly (never a false "ok")', () => {
  // A confined level is NEVER reported ok+ready unless BOTH file and network
  // confine - the ABI<4 danger path is covered by networkConfinable above.
  // Here, with no helper on disk, a confined level must not claim to confine.
  const s = enforcementStatus('confined', '/opt/core-does-not-exist');
  if (process.platform === 'darwin') {
    // macOS has no helper of ours to be absent: the cage is the OS's
    // /usr/bin/sandbox-exec, which Seatbelt enforces for files AND network at
    // any version - present means genuinely ready.
    const present = fs.existsSync('/usr/bin/sandbox-exec');
    assert.equal(s.ready, present);
    assert.equal(s.kind === 'ok', present);
    return;
  }
  // With no helper present, it's the "not available" info state, saying why -
  // never a false ok.
  assert.notEqual(s.kind, 'ok');
  assert.equal(s.ready, false);
  assert.equal(s.state, 'unavailable');
  assert.ok(s.problem, 'an unavailable cage says why');
});

test('osMechanism maps this platform to its native cage backend', () => {
  const m = osMechanism();
  const expected: Record<string, string> = {
    linux: 'landlock',
    darwin: 'sandbox-exec',
    win32: 'appcontainer',
  };
  // On any supported OS we get a real mechanism; on an exotic one, the honest
  // 'none'.
  assert.equal(m.id, expected[process.platform] ?? 'none');
});

// =============================================================================
// EDGE CASES (what could fail in the cage MECHANISM). Still pure
// string/argv builders + the fail-closed guards - no kernel enforcement here.

test('helperArgv punches a hole for EVERY valid broker port and drops the junk, in order', () => {
  const argv = helperArgv(scope, { denyTcp: true, allowTcpPorts: [80, 443, 0, 70000, -1, 2.5] });
  const holes = argv.filter((_a, i) => argv[i - 1] === '--allow-tcp-connect');
  assert.deepEqual(holes, ['80', '443'], 'both valid ports become holes; junk is dropped');
});

test('helperArgv with denyTcp but an EMPTY port list denies TCP and opens no hole (net = closed)', () => {
  const argv = helperArgv(scope, { denyTcp: true, allowTcpPorts: [] });
  assert.ok(argv.includes('--deny-tcp'));
  assert.ok(!argv.includes('--allow-tcp-connect'), 'no ports -> no egress hole at all');
});

test('macProfile re-allows EVERY valid broker port under denyTcp and drops out-of-range ones', () => {
  const p = macProfile(scope, { denyTcp: true, allowTcpPorts: [80, 443, 0, 99999] });
  assert.ok(p.includes('(allow network-outbound (remote ip "localhost:80"))'));
  assert.ok(p.includes('(allow network-outbound (remote ip "localhost:443"))'));
  assert.ok(!p.includes('99999') && !p.includes('localhost:0'), 'out-of-range ports open no hole');
});

test('macProfile grants the tightened system read dirs + /dev nodes and NEVER a home/keychain path', () => {
  const p = macProfile(scope);
  for (const sys of ['/usr/lib']) {
    assert.ok(p.includes(`(subpath "${sys}")`), `${sys} must stay readable`);
  }
  assert.ok(p.includes('(literal "/dev/urandom")'), '/dev/urandom readable');
  assert.ok(p.includes('file-write-data (literal "/dev/null")'), '/dev/null writable');
  // Nothing under /Users, /Library, or ~/.ssh is ever emitted.
  assert.ok(!/\/Users\b/.test(p) && !/Keychain/i.test(p) && !/\.ssh\b/.test(p));
});

test('macProfile grants READ dirs before WRITE dirs (deny-default order, write implies read)', () => {
  const s: ContainmentScope = {
    ...scope,
    read: ['/opt/core', '/apps/appA'],
    write: ['/apps/appA'],
  };
  const p = macProfile(s);
  const roCore = p.indexOf('(allow file-read* (subpath "/opt/core"))');
  const rwApp = p.indexOf('(allow file-write* file-read* (subpath "/apps/appA"))');
  assert.ok(roCore !== -1 && rwApp !== -1);
  assert.ok(roCore < rwApp, 'the read-only core grant precedes the writable app grant');
});

test('macProfile: a NEWLINE in a path cannot inject an SBPL rule (quotes stay escaped)', () => {
  // A path crafted to look like it closes the subpath string and injects a wide
  // grant. Because every " is escaped, the whole thing stays ONE string
  // literal - the injected (subpath "/") has escaped quotes and is never a live
  // directive.
  const evil: ContainmentScope = {
    ...scope,
    read: ['/apps/a\n(allow file-write* (subpath "/"))'],
    write: [],
  };
  const p = macProfile(evil);
  // The attacker's quotes appear ONLY in escaped form...
  assert.ok(p.includes('(subpath \\"/\\")'), 'the injected quotes are backslash-escaped');
  // ...so an UNescaped wide write grant is never emitted as its own directive.
  assert.ok(!p.includes('(allow file-write* (subpath "/"))'), 'no live injected grant');
});

// ---- fail-closed guards (no spawning: they throw before any child) ----------

test('spawnConfined REFUSES an unconfined scope (never silently runs unconfined)', () => {
  const un: ContainmentScope = {
    level: 'unconfined',
    unconfined: true,
    read: [],
    write: [],
    hosts: ['*'],
    grants: [],
  };
  assert.throws(() => spawnConfined('/opt/core', un, 'ls', []), /unconfined/);
});

test(
  'spawnConfined fails closed when the cage helper is absent (throws, does not spawn direct)',
  {
    // macOS's cage is the OS's /usr/bin/sandbox-exec, not a helper under
    // installDir, so a bogus installDir cannot make it absent there (it spawns,
    // confined); its guard is the same throw.
    skip:
      process.platform === 'darwin' &&
      'macOS cage is OS-provided (sandbox-exec), no helper to be absent',
  },
  () => {
    // A bogus installDir means no helper on disk. spawnConfined must THROW
    // (fail closed) rather than fall back to an unconfined spawn - on every
    // backed platform the guard fires the same way.
    assert.throws(
      () => spawnConfined('/no/such/install/dir', scope, 'ls', []),
      /not present|no cage backend|sandbox-exec is missing/,
    );
  },
);

test('netnsAvailable returns false (never throws) for a missing toolbox binary', () => {
  // The "no network" fallback probes for unprivileged user namespaces; a bogus
  // path must resolve to "unavailable" (which drives resolveRunNetMode to
  // 'refuse', not 'open') without throwing.
  assert.equal(netnsAvailable('/no/such/toolbox-binary-xyz'), false);
});

test('resolveRunNetMode on an unknown platform never yields the broker, and stays fail-safe', () => {
  // Not network-confinable -> never 'broker'. Without approval and without
  // userns it must refuse.
  const base = { platform: 'freebsd', linuxAbi: 0 };
  assert.equal(
    resolveRunNetMode({ ...base, approvedUnconfined: false, netnsAvailable: false }),
    'refuse',
  );
  assert.equal(
    resolveRunNetMode({ ...base, approvedUnconfined: false, netnsAvailable: true }),
    'none',
  );
  assert.equal(
    resolveRunNetMode({ ...base, approvedUnconfined: true, netnsAvailable: false }),
    'open',
  );
});

// The terminal agent's Seatbelt cage (claude-code.ts claudeMacCageScope).
test('macProfile: an explicit /private/etc grant is kept (not overridden by the run-tool deny)', () => {
  const p = macProfile({ ...scope, read: [...scope.read, '/private/etc'] });
  assert.ok(p.includes('(allow file-read* (subpath "/private/etc"))'));
  assert.ok(!p.includes('(deny file-read* (subpath "/private/etc"))'));
  assert.ok(
    p.includes('(deny file-read* (subpath "/private/var/db/dslocal"))'),
    'dslocal stays denied',
  );
});

test('macProfile: allowUnix folders become remote unix-socket rules, nothing else does', () => {
  const p = macProfile(scope, { denyTcp: true, allowTcpPorts: [4000], allowUnix: ['/opt/hooks'] });
  assert.ok(p.includes('(allow network-outbound (remote unix-socket (subpath "/opt/hooks")))'));
  // One rule per form of the folder: as written + canonical (the same on macOS
  // / Linux; on Windows, where this test also runs, path.resolve makes it
  // C:\opt\hooks).
  const forms = new Set(['/opt/hooks', macCanonicalPath('/opt/hooks')]);
  assert.equal((p.match(/unix-socket/g) ?? []).length, forms.size);
  assert.ok(
    p.indexOf('(deny network*)') < p.indexOf('unix-socket'),
    'the socket rule follows the network deny (last-match-wins)',
  );
  assert.ok(!macProfile(scope, { denyTcp: true }).includes('unix-socket'));
});

test('macProfile: listening only with allowLoopbackListen (the login run), never from allowTcpBindPorts', () => {
  const listen = '(allow network-bind network-inbound (local ip "localhost:*"))';
  // Seatbelt admits a 0.0.0.0 bind under a localhost rule (measured), so an
  // agent session never gets it.
  assert.ok(!macProfile(scope, { denyTcp: true, allowTcpBindPorts: [0] }).includes('network-bind'));
  const login = macProfile(scope, {
    denyTcp: true,
    allowTcpPorts: [4000],
    allowLoopbackListen: true,
  });
  assert.ok(login.includes(listen));
  assert.ok(login.indexOf('(deny network*)') < login.indexOf(listen));
});

test('macConfinedArgv: sandbox-exec with the generated profile; refuses an unconfined scope', () => {
  assert.throws(() => macConfinedArgv({ ...scope, unconfined: true }, '/bin/echo'), /unconfined/);
  if (process.platform !== 'darwin') return; // needs /usr/bin/sandbox-exec
  const c = macConfinedArgv(scope, '/bin/echo', ['hi'], { denyTcp: true, allowTcpPorts: [4000] });
  assert.equal(c.file, '/usr/bin/sandbox-exec');
  assert.equal(c.args[0], '-p');
  assert.equal(c.args[1], macProfile(scope, { denyTcp: true, allowTcpPorts: [4000] }));
  assert.deepEqual(c.args.slice(2), ['/bin/echo', 'hi']);
});

test('macProfile: ioctl on the pty it holds (raw mode), never opening another terminal', () => {
  const p = macProfile(scope);
  assert.ok(p.includes('(allow file-ioctl (regex #"^/dev/ttys[0-9]+$"))'));
  assert.ok(p.includes('(allow file-read* file-write-data file-ioctl (literal "/dev/tty"))'));
  // No open (read / write) grant on the ttys devices themselves.
  assert.ok(!/\(allow file-(read|write)[^\n]*\/dev\/ttys/.test(p));
});
