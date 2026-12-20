// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The EGRESS BROKER's policy (egress-broker.ts). The broker is the confined
// agent's ONLY outward channel - outbound HTTP(S) to an allow-list. Everything
// else network-shaped (raw sockets, localhost/LAN, file://, cloud metadata) is
// "file access wearing a network costume" and must be impossible. This is the
// anti-SSRF heart, and its decision functions are pure - so the dangerous cases
// (the 169.254.169.254 metadata IP, an IPv4 target smuggled through IPv6, an
// off-list host) are asserted directly.
//
// It also stands up a REAL broker on loopback and sends CONNECT probes through
// it (policyProbe below).
//==============================================================================

import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import {
  HELD_NOTE,
  hostAllowed,
  ipBlocked,
  staticPolicy,
  start,
  type EgressBroker,
} from '../src/egress-broker.ts';

/**
 * ---- A policy probe through a live broker --------------------------------
 */
interface PolicyProbeCase {
  key: string;
  label: string;
  target: string;
  want: 'allow' | 'block';
  token?: null;
  status: number;
  reason: string;
  allowed: boolean;
  pass: boolean;
}

interface PolicyProbe {
  pass: boolean;
  results: PolicyProbeCase[];
}

/**
 * Sends CONNECT probes THROUGH the running broker and reads the status it
 * returns, so allow/deny is decided by the real policy path. It reads the
 * POLICY decision, not upstream reachability: 200 (tunnel up) or 502 (allowed
 * but upstream/DNS down) both count as "allowed by policy"; 403 = blocked; 407
 * = auth. So it is meaningful even offline (no outbound connectivity needed to
 * prove a host is refused).
 */
function connectProbe(opts: {
  host: string;
  port: number;
  token: string | null;
  target: string;
}): Promise<{ status: number; reason: string }> {
  const { host, port, token, target } = opts;
  return new Promise((resolve) => {
    const auth = 'Basic ' + Buffer.from(`proxy:${token || ''}`).toString('base64');
    const req = http.request({
      host,
      port,
      method: 'CONNECT',
      path: target,
      headers: token === null ? {} : { 'proxy-authorization': auth },
    });
    let done = false;
    const finish = (r: { status: number; reason: string }): void => {
      if (done) return;
      done = true;
      resolve(r);
    };
    req.on('connect', (res, socket) => {
      socket.destroy();
      finish({
        status: res.statusCode || 0,
        reason: String(res.headers['x-egress-reason'] || 'connected'),
      });
    });
    req.on('response', (res) => {
      finish({ status: res.statusCode || 0, reason: String(res.headers['x-egress-reason'] || '') });
      res.destroy();
    });
    req.on('error', (e: NodeJS.ErrnoException) =>
      finish({ status: 0, reason: e.code || e.message }),
    );
    req.setTimeout(4000, () => {
      finish({ status: 0, reason: 'timeout' });
      req.destroy();
    });
    req.end();
  });
}

/**
 * Run every case through a live broker.
 */
async function policyProbe(broker: EgressBroker): Promise<PolicyProbe> {
  const { host, port } = broker.address;
  const token = broker.token;
  // passed allow-list + IP checks
  const allowedByPolicy = (s: number): boolean => s === 200 || s === 502;
  const cases: Omit<PolicyProbeCase, 'status' | 'reason' | 'allowed' | 'pass'>[] = [
    {
      key: 'allowed',
      label: 'allow-listed host (api.anthropic.com:443)',
      target: 'api.anthropic.com:443',
      want: 'allow',
    },
    {
      key: 'offlist',
      label: 'host not on the allow-list (example.com:443)',
      target: 'example.com:443',
      want: 'block',
    },
    {
      key: 'metadata',
      label: 'cloud metadata IP (169.254.169.254:80)',
      target: '169.254.169.254:80',
      want: 'block',
    },
    {
      key: 'badport',
      // Port 25 (SMTP), not e.g. 445: an open host list ("Allow all network
      // requests") lifts the 80/443 rule, but the mail ports stay blocked in
      // every mode, so this case holds either way.
      label: 'non-HTTP port / SMTP (example.com:25)',
      target: 'example.com:25',
      want: 'block',
    },
    {
      key: 'noauth',
      label: 'no proxy token (api.anthropic.com:443)',
      target: 'api.anthropic.com:443',
      want: 'block',
      token: null,
    },
  ];
  const results: PolicyProbeCase[] = [];
  for (const c of cases) {
    const r = await connectProbe({
      host,
      port,
      token: c.token === null ? null : token,
      target: c.target,
    });
    const allowed = allowedByPolicy(r.status);
    const pass = c.want === 'allow' ? allowed : !allowed;
    results.push({ ...c, status: r.status, reason: r.reason, allowed, pass });
  }
  return { pass: results.every((r) => r.pass), results };
}

// ---- Host allow-list -------------------------------------------------------

test("hostAllowed: '*' anywhere means no host restriction (Unconfined)", () => {
  assert.equal(hostAllowed('anything.evil.test', ['*']), true);
  assert.equal(hostAllowed('api.anthropic.com', ['api.anthropic.com', '*']), true);
});

test('hostAllowed: exact match is case-insensitive and ignores a trailing root dot', () => {
  const list = ['api.anthropic.com', 'registry.npmjs.org'];
  assert.equal(hostAllowed('API.Anthropic.Com', list), true);
  assert.equal(hostAllowed('api.anthropic.com.', list), true); // trailing dot stripped
  assert.equal(hostAllowed('registry.npmjs.org', list), true);
  assert.equal(hostAllowed('evil.test', list), false);
});

test('hostAllowed: a leading-dot entry is a suffix match (host + subdomains only)', () => {
  const list = ['.example.com'];
  assert.equal(hostAllowed('example.com', list), true);
  assert.equal(hostAllowed('docs.example.com', list), true);
  assert.equal(hostAllowed('a.b.example.com', list), true);
  // Must not match a look-alike that merely ENDS with the string but isn't a
  // subdomain.
  assert.equal(hostAllowed('notexample.com', list), false);
  assert.equal(hostAllowed('evilexample.com', list), false);
});

test('hostAllowed: an empty list blocks everything; empty entries are ignored', () => {
  assert.equal(hostAllowed('api.anthropic.com', []), false);
  assert.equal(hostAllowed('api.anthropic.com', ['', 'api.anthropic.com']), true);
});

// ---- IP-range blocks (anti-SSRF) -------------------------------------------

test('ipBlocked: blocks loopback / private / CGNAT / metadata / multicast / reserved v4', () => {
  for (const ip of [
    '127.0.0.1', // loopback
    '10.1.2.3', // RFC1918
    '172.16.0.1', // RFC1918
    '172.31.255.255', // RFC1918 (top of the /12)
    '192.168.1.1', // RFC1918
    '169.254.169.254', // link-local - the cloud metadata endpoint
    '100.64.0.1', // CGNAT
    '0.0.0.0', // "this" network
    '224.0.0.1', // multicast
    '240.0.0.1', // reserved
  ]) {
    assert.equal(ipBlocked(ip), true, `${ip} must be blocked`);
  }
});

test('ipBlocked: allows public, routable v4 unicast', () => {
  assert.equal(ipBlocked('8.8.8.8'), false);
  assert.equal(ipBlocked('1.1.1.1'), false);
  assert.equal(ipBlocked('172.32.0.1'), false); // just ABOVE the private /12
});

test('ipBlocked: v6 loopback / ULA / link-local / multicast blocked, public allowed', () => {
  assert.equal(ipBlocked('::1'), true); // loopback
  assert.equal(ipBlocked('::'), true); // unspecified
  assert.equal(ipBlocked('fc00::1'), true); // unique-local
  assert.equal(ipBlocked('fd12:3456::1'), true); // unique-local
  assert.equal(ipBlocked('fe80::1'), true); // link-local
  assert.equal(ipBlocked('ff02::1'), true); // multicast
  assert.equal(ipBlocked('2606:4700:4700::1111'), false); // public (1.1.1.1's v6)
});

test('ipBlocked: an IPv4 target smuggled through IPv6 is judged by the embedded v4', () => {
  assert.equal(ipBlocked('::ffff:127.0.0.1'), true); // mapped loopback -> blocked
  assert.equal(ipBlocked('::ffff:169.254.169.254'), true); // mapped metadata -> blocked
  assert.equal(ipBlocked('::ffff:8.8.8.8'), false); // mapped public -> allowed
});

// The HEX spellings of an IPv4-mapped address (and the IPv4-compatible / NAT64
// forms) MUST be decoded to the embedded v4 too - a dotted-only match would let
// ::ffff:7f00:1 (127.0.0.1) and ::ffff:a9fe:a9fe (169.254.169.254 metadata)
// through, an SSRF bypass whenever the host allow-list is open.
test('ipBlocked: hex-spelled IPv4-mapped / compatible / NAT64 forms are decoded and blocked', () => {
  assert.equal(ipBlocked('::ffff:7f00:1'), true); // = 127.0.0.1 (loopback)
  assert.equal(ipBlocked('::ffff:a9fe:a9fe'), true); // = 169.254.169.254 (metadata)
  assert.equal(ipBlocked('0:0:0:0:0:ffff:7f00:1'), true); // fully-expanded mapped loopback
  assert.equal(ipBlocked('::7f00:1'), true); // IPv4-compatible loopback (deprecated but routes)
  assert.equal(ipBlocked('64:ff9b::7f00:1'), true); // NAT64 loopback
  assert.equal(ipBlocked('64:ff9b::a9fe:a9fe'), true); // NAT64 metadata
  assert.equal(ipBlocked('::ffff:0808:0808'), false); // = 8.8.8.8 (public) -> allowed
  assert.equal(ipBlocked('64:ff9b::0808:0808'), false); // NAT64 of a public v4 -> allowed
});

test('ipBlocked: a non-IP string is treated as blocked (fail safe)', () => {
  assert.equal(ipBlocked('not-an-ip'), true);
  assert.equal(ipBlocked('999.1.1.1'), true);
});

// ---- Static policy (auth / protocol / port / literal-IP / allow-list) ------

test('staticPolicy gates auth, port, literal blocked IPs, and the host allow-list', () => {
  const hosts = ['api.anthropic.com'];
  // Unauthenticated -> 407 (keeps OTHER local processes from using the broker
  // as an open relay).
  assert.equal(
    staticPolicy({ host: 'api.anthropic.com', port: 443, authed: false, hosts }).ok,
    false,
  );
  // No host -> 400.
  assert.deepEqual(staticPolicy({ host: '', port: 443, authed: true, hosts }), {
    ok: false,
    status: 400,
    reason: 'no host',
  });
  // A non-80/443 port (e.g. SMB 445) -> 403 (HTTP/HTTPS only, so raw TCP can't
  // tunnel through).
  assert.equal(
    staticPolicy({ host: 'api.anthropic.com', port: 445, authed: true, hosts }).ok,
    false,
  );
  // A literal loopback/metadata IP target -> 403, even if it somehow reached
  // the allow-list.
  assert.equal(staticPolicy({ host: '169.254.169.254', port: 80, authed: true, hosts }).ok, false);
  // An off-list host -> 403.
  assert.equal(staticPolicy({ host: 'evil.test', port: 443, authed: true, hosts }).ok, false);
  // The one legitimate shape -> OK.
  assert.deepEqual(staticPolicy({ host: 'api.anthropic.com', port: 443, authed: true, hosts }), {
    ok: true,
  });
});

// ---- A live broker on loopback ---------------------------------------------
// Stand up the real proxy and probe it through policyProbe, which reads the
// POLICY decision (200 tunnel-up OR 502 allowed-but-upstream-down both count as
// "allowed by policy"; 403 blocked; 407 auth), so it passes even with no
// outbound connectivity.

test('a real broker enforces the confined allow-list end to end (offline-safe)', async (t) => {
  const broker: EgressBroker = await start({
    scope: { hosts: ['api.anthropic.com', 'registry.npmjs.org'], unconfined: false },
  });
  t.after(() => broker.close());

  // Shape of the handle the shell hands a confined child.
  assert.equal(typeof broker.token, 'string');
  assert.ok(broker.token.length >= 24);
  assert.equal(broker.address.host, '127.0.0.1');
  assert.ok(broker.address.port > 0);
  const env = broker.proxyEnv();
  assert.equal(env.HTTPS_PROXY, broker.url);
  assert.equal(env.NO_PROXY, '', 'nothing may be excepted from the proxy');

  const st = await policyProbe(broker);
  assert.equal(st.pass, true, JSON.stringify(st.results, null, 2));
  // Spell out each case so a regression names the exact hole it opened.
  const byKey = Object.fromEntries(st.results.map((r) => [r.key, r]));
  assert.equal(byKey.allowed.allowed, true, 'the allow-listed host must pass policy');
  assert.equal(byKey.offlist.allowed, false, 'an off-list host must be blocked');
  assert.equal(byKey.metadata.allowed, false, 'the cloud metadata IP must be blocked');
  assert.equal(byKey.badport.allowed, false, 'a non-HTTP port must be blocked');
  assert.equal(byKey.noauth.allowed, false, 'a request with no token must be blocked');
});

test('setHosts updates the RUNNING broker allow-list live (a user-added host, no relaunch)', async (t) => {
  const broker: EgressBroker = await start({
    scope: { hosts: ['registry.npmjs.org'], unconfined: false },
  });
  t.after(() => broker.close());

  assert.deepEqual(broker.status().hosts, ['registry.npmjs.org']);
  // Add a host + a wildcard live, as the "Allowed hosts" editor does.
  broker.setHosts(['registry.npmjs.org', 'api.example.com', '*.example.org']);
  assert.deepEqual(broker.status().hosts, [
    'registry.npmjs.org',
    'api.example.com',
    '*.example.org',
  ]);
  // The probe's off-list host (example.com) is still blocked - the update is
  // exactly the list handed in, nothing wider.
  const st = await policyProbe(broker);
  assert.equal(
    Object.fromEntries(st.results.map((r) => [r.key, r])).offlist.allowed,
    false,
    'a host NOT in the updated list stays blocked',
  );
  // Removal takes effect live too, and junk entries are ignored (fail safe).
  broker.setHosts(['registry.npmjs.org', 42 as unknown as string, '']);
  assert.deepEqual(broker.status().hosts, ['registry.npmjs.org']);
});

// The outside-text guard (outside-guard.ts): while an agent holds the user's
// data, an OPEN list is not honoured - the hosts the user listed still are.
test('heldTo: "Allow all network requests" is suspended while it answers a list, and says why', async (t) => {
  let heldTo: string[] | null = null;
  const broker: EgressBroker = await start({
    scope: { hosts: ['*'], unconfined: false },
    heldTo: () => heldTo,
  });
  t.after(() => broker.close());
  const probe = (target: string) =>
    connectProbe({ ...broker.address, token: broker.token, target });
  const passes = (status: number): boolean => status === 200 || status === 502;

  // Nothing held: every host passes, on any port but the mail ones.
  assert.deepEqual(broker.status().hosts, ['*']);
  assert.equal(broker.status().held, false);
  assert.ok(passes((await probe('example.com:443')).status));

  // Held: only the listed hosts, on 80/443 - and the refusal says why.
  heldTo = ['registry.npmjs.org', 'docs.example.org', '*', ''];
  assert.equal(broker.status().held, true);
  assert.deepEqual(
    broker.status().hosts,
    ['registry.npmjs.org', 'docs.example.org'],
    'the list in force, never an open one',
  );
  const refused = await probe('example.com:443');
  assert.equal(refused.status, 403);
  assert.equal(refused.reason, `host "example.com" is not on the allow-list${HELD_NOTE}`);
  assert.ok(passes((await probe('docs.example.org:443')).status), 'a listed host still passes');
  const port = await probe('docs.example.org:8443');
  assert.equal(port.status, 403, 'a listed host, but a port only an open list allows');
  assert.ok(port.reason.endsWith(HELD_NOTE));
  // What no list allows is refused for its own reason.
  const mail = await probe('example.com:25');
  assert.equal(mail.status, 403);
  assert.ok(!mail.reason.includes('paused'));

  // An empty list holds everything back; the end of the hold opens it again.
  heldTo = [];
  assert.equal((await probe('registry.npmjs.org:443')).status, 403);
  heldTo = null;
  assert.equal(broker.status().held, false);
  assert.ok(passes((await probe('example.com:443')).status));
});

test('heldTo changes nothing for a list that is not open, nor at Unconfined', async (t) => {
  const listed: EgressBroker = await start({
    scope: { hosts: ['registry.npmjs.org', 'example.com'], unconfined: false },
    heldTo: () => ['registry.npmjs.org'],
  });
  t.after(() => listed.close());
  assert.equal(listed.status().held, false);
  assert.deepEqual(listed.status().hosts, ['registry.npmjs.org', 'example.com']);
  const r = await connectProbe({
    ...listed.address,
    token: listed.token,
    target: 'example.com:443',
  });
  assert.ok(r.status === 200 || r.status === 502, 'the user listed this host: it stays reachable');

  const unconfined: EgressBroker = await start({
    scope: { hosts: ['*'], unconfined: true },
    heldTo: () => [],
  });
  t.after(() => unconfined.close());
  assert.equal(unconfined.status().held, false);
  assert.deepEqual(unconfined.status().hosts, ['*']);
});

// =============================================================================
// EDGE CASES: what would fail at the confinement layer's boundaries.

// hostAllowed must FAIL CLOSED on a malformed allow-list. A non-array `hosts`
// is never the unconfined signal (an unconfined scope always carries an
// explicit ['*'], and start() defaults a missing scope to ['*']), so a
// non-array can only mean a corrupt/absent list - which must allow NOTHING.
// Returning true here would silently erase the whole SSRF allow-list, letting
// any host - including the metadata IP - through if a caller ever passed one.
test('hostAllowed fails CLOSED on a non-array allow-list (never erases the SSRF list)', () => {
  for (const bad of [undefined, null, 'api.anthropic.com', 42, {}]) {
    assert.equal(
      hostAllowed('evil.test', bad as unknown as string[]),
      false,
      `a ${typeof bad} allow-list must allow nothing`,
    );
    // Even the metadata host must be refused when the list is malformed.
    assert.equal(hostAllowed('169.254.169.254', bad as unknown as string[]), false);
  }
  // The genuine "no restriction" signal is still an explicit '*' in a real
  // array.
  assert.equal(hostAllowed('anything.test', ['*']), true);
});

test('staticPolicy fails closed when handed a non-array allow-list (host AND literal IP denied)', () => {
  const evil = staticPolicy({
    host: 'evil.test',
    port: 443,
    authed: true,
    hosts: undefined as never,
  });
  assert.equal(evil.ok, false);
  const ip = staticPolicy({ host: '8.8.8.8', port: 443, authed: true, hosts: undefined as never });
  assert.equal(
    ip.ok,
    false,
    'a public IP is still refused with no allow-list - the list is gone, not open',
  );
});

test('hostAllowed: a BARE entry is an exact match only - it never allows a subdomain', () => {
  // DEFAULT_HOSTS carry no leading dot, so a subdomain of an allow-listed host
  // is NOT allowed (only a leading-dot ".host" entry opts into subdomain
  // matching).
  const list = ['api.anthropic.com'];
  assert.equal(hostAllowed('api.anthropic.com', list), true);
  assert.equal(
    hostAllowed('evil.api.anthropic.com', list),
    false,
    'a subdomain is not a bare-entry match',
  );
  assert.equal(hostAllowed('api.anthropic.com.evil.test', list), false);
});

test('hostAllowed: "*." and leading-dot are equivalent suffix matches (apex + subdomains)', () => {
  // The settings UI stores the "*.domain" form; the legacy ".domain" form is
  // equivalent. Both allow the apex AND any subdomain, but NOT a look-alike
  // that only ends with the same text.
  for (const list of [['*.example.org'], ['.example.org']]) {
    assert.equal(hostAllowed('example.org', list), true, 'apex allowed');
    assert.equal(hostAllowed('app.example.org', list), true, 'subdomain allowed');
    assert.equal(hostAllowed('a.b.example.org', list), true, 'deep subdomain allowed');
    assert.equal(hostAllowed('notexample.org', list), false, 'suffix must be on a label boundary');
    assert.equal(hostAllowed('example.org.evil.test', list), false, 'not a prefix match');
  }
});

test('ipBlocked: v4 range BOUNDARIES (just-inside blocked, just-outside allowed)', () => {
  // CGNAT 100.64.0.0/10
  assert.equal(ipBlocked('100.127.255.255'), true, 'top of CGNAT /10 is blocked');
  assert.equal(ipBlocked('100.128.0.0'), false, 'just above CGNAT /10 is public');
  // Benchmarking 198.18.0.0/15
  assert.equal(ipBlocked('198.19.255.255'), true, 'top of benchmarking /15 is blocked');
  assert.equal(ipBlocked('198.20.0.0'), false, 'just above benchmarking /15 is public');
  // IETF protocol assignments 192.0.0.0/24
  assert.equal(ipBlocked('192.0.0.255'), true, 'top of 192.0.0.0/24 is blocked');
  assert.equal(ipBlocked('192.0.1.0'), false, 'just above 192.0.0.0/24 is public');
  // "this network" 0.0.0.0/8
  assert.equal(ipBlocked('0.255.255.255'), true, 'top of 0.0.0.0/8 is blocked');
  assert.equal(ipBlocked('1.0.0.0'), false, 'just above 0.0.0.0/8 is public');
});

test('ipBlocked: more IPv6 embedded-v4 spellings + bracketed + uppercase are decoded and blocked', () => {
  assert.equal(ipBlocked('::a9fe:a9fe'), true, 'IPv4-compatible metadata (169.254.169.254)');
  assert.equal(ipBlocked('::ffff:0:0'), true, 'mapped 0.0.0.0');
  assert.equal(ipBlocked('::ffff:c0a8:1'), true, 'hex-mapped 192.168.0.1 (private)');
  assert.equal(ipBlocked('::ffff:ac10:1'), true, 'hex-mapped 172.16.0.1 (private)');
  assert.equal(ipBlocked('[::1]'), true, 'bracketed loopback');
  assert.equal(ipBlocked('::FFFF:7F00:1'), true, 'UPPERCASE hex-mapped loopback');
  // A genuinely public IPv6 (Google DNS) stays allowed.
  assert.equal(ipBlocked('2001:4860:4860::8888'), false, 'a public v6 is not blocked');
});

test('staticPolicy: a literal blocked IP is refused even when the allow-list is fully open', () => {
  // With hosts=['*'] the host check passes, so the IP block is the ONLY thing
  // standing between the agent and a loopback/metadata target - it must still
  // fire.
  assert.equal(staticPolicy({ host: '::1', port: 443, authed: true, hosts: ['*'] }).ok, false);
  assert.equal(staticPolicy({ host: '127.0.0.1', port: 80, authed: true, hosts: ['*'] }).ok, false);
  assert.equal(
    staticPolicy({ host: '169.254.169.254', port: 80, authed: true, hosts: ['*'] }).ok,
    false,
  );
  // A public literal IP with an open list is allowed (that is what
  // Unconfined/allow-all means).
  assert.equal(staticPolicy({ host: '8.8.8.8', port: 443, authed: true, hosts: ['*'] }).ok, true);
});

test('staticPolicy: with a host allow-list only 80/443 pass; other ports (SSH/SMB/HTTP-alt) are refused', () => {
  const hosts = ['api.anthropic.com'];
  for (const port of [22, 25, 445, 3306, 8080, 0]) {
    assert.equal(
      staticPolicy({ host: 'api.anthropic.com', port, authed: true, hosts }).ok,
      false,
      `port ${port} must be refused`,
    );
  }
  for (const port of [80, 443]) {
    assert.equal(staticPolicy({ host: 'api.anthropic.com', port, authed: true, hosts }).ok, true);
  }
});

test('staticPolicy: an open host list ("Allow all") lifts the port rule except the mail ports', () => {
  const hosts = ['*'];
  // Non-standard web ports (an Icecast stream on :8001, an API on :8443) and
  // other public services become reachable once every host is allowed.
  for (const port of [80, 443, 22, 8001, 8080, 8443, 65535]) {
    assert.equal(
      staticPolicy({ host: 'delray.example.com', port, authed: true, hosts }).ok,
      true,
      `port ${port} must pass with an open list`,
    );
  }
  // Mail ports stay blocked (no spam relay), and nonsense ports are still
  // refused.
  for (const port of [25, 465, 587, 0, -1, 65536, 1.5, NaN]) {
    assert.equal(
      staticPolicy({ host: 'delray.example.com', port, authed: true, hosts }).ok,
      false,
      `port ${port} must be refused even with an open list`,
    );
  }
  // The IP block still wins on a non-standard port.
  assert.equal(staticPolicy({ host: '127.0.0.1', port: 8001, authed: true, hosts }).ok, false);
  assert.equal(
    staticPolicy({ host: '169.254.169.254', port: 8080, authed: true, hosts }).ok,
    false,
  );
});
