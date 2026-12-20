// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// egress-broker.ts - the EGRESS BROKER. The one legitimate outward channel for
// the confined agent is outbound HTTP(S) to an allow-list of hosts - everything
// else network-shaped (raw sockets, localhost/LAN, file:// / smb:// / ftp://,
// cloud metadata) is really file access wearing a network costume and must be
// impossible. Because the agent runs ARBITRARY tools (a spawned curl ignores
// any in-process wrapper), the guarantee cannot live in app JS: it sits in the
// SHELL (main process, OUTSIDE the cage), at the same level as the filesystem
// cage.
//
// This module is that channel: a forward proxy that speaks ONLY HTTP and
// HTTPS-via-CONNECT (so SMB/FTP/raw TCP cannot be tunnelled through it). It
// enforces, before any byte reaches upstream:
//   - a HOST ALLOW-LIST (the package registry + the hosts the user allowed,
//     plus a terminal agent's own vendor hosts; from the active scope),
//   - PORT 80/443 only - unless the host list is open ('*': "Allow all network
//     requests" or Unconfined), where ANY port passes except the
//     mail-submission ports (no spam relay),
//   - a block on loopback / private / link-local / CGNAT / multicast / reserved
//     IPs (this is what makes 169.254.169.254 and localhost servers
//     unreachable), and
//   - DNS RESOLVED HERE + PINNED to the checked IP (anti-rebinding).
// A per-session token (Proxy-Authorization) keeps OTHER local processes from
// using it as an open relay.
//
// Shared-core note: the allow-list is PER APP (Extended adds per-app hosts), so
// each launched app gets its OWN broker instance - its own loopback port +
// session token - scoped to that app's hosts. The per-session token already
// isolates them.
//
// It is the agent's ONLY egress: the agent's `run` tool and the terminal agents
// run in the cage with no direct sockets and this proxy in their environment
// (proxyEnv()). The trusted shell makes its own LLM calls directly
// (assistant.ts); the broker exists for the UNTRUSTED confined executor (and
// the web_fetch tool, web-fetch.ts).
//==============================================================================

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import { promises as dns } from 'node:dns';
import crypto from 'node:crypto';
import type { ContainmentScope } from './containment';
import { errorText } from './error-text';

const ALLOWED_PORTS = new Set([80, 443]);
/**
 * With an OPEN host list ('*') the port rule protects almost nothing: CONNECT
 * to any public host on 443 is already a raw TCP channel to a server an
 * attacker controls (the broker does not inspect what flows inside the tunnel).
 * So an open list lifts the 80/443 rule - streams and APIs on e.g. :8001 /
 * :8443 become reachable - EXCEPT the mail ports, so the agent can't be turned
 * into a spam relay. The private/loopback/metadata IP block still applies.
 */
const OPEN_LIST_BLOCKED_PORTS = new Set([25, 465, 587]);

function portAllowed(port: number, hosts: string[]): boolean {
  if (ALLOWED_PORTS.has(port)) return true;
  if (!Array.isArray(hosts) || !hosts.includes('*')) return false;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return !OPEN_LIST_BLOCKED_PORTS.has(port);
}

// ---- Host allow-list -------------------------------------------------------
/**
 * '*' anywhere in the list means "no host restriction" (Unconfined). An entry
 * beginning with '.' OR '*.' is a suffix match (".example.com" and
 * "*.example.com" both allow example.com and any subdomain - the "*." form is
 * what the settings UI stores and shows, the leading-dot form is an equivalent
 * spelling); everything else is an exact, case-insensitive hostname match.
 */
export function hostAllowed(host: string, hosts: string[]): boolean {
  // Fail CLOSED on a malformed allow-list. A non-array `hosts` is never the
  // "unconfined" signal - an unconfined scope always carries an explicit ['*']
  // (computeScope), and start() defaults a missing scope to ['*'] before this
  // is ever called - so a non-array here can only mean a corrupt/absent list,
  // which must allow NOTHING, matching the fail-safe discipline of
  // ipBlocked/v4Blocked/v6Blocked. (Returning true here would erase the whole
  // SSRF allow-list.)
  if (!Array.isArray(hosts)) return false;
  if (hosts.includes('*')) return true;
  const h = String(host || '')
    .toLowerCase()
    .replace(/\.$/, ''); // drop a trailing root dot
  for (const raw of hosts) {
    const entry = String(raw || '')
      .toLowerCase()
      .replace(/\.$/, '');
    if (!entry) continue;
    // ".example.com" and "*.example.com" are equivalent suffix matches (apex +
    // subdomains).
    const suffix = entry.startsWith('*.') ? entry.slice(1) : entry.startsWith('.') ? entry : '';
    if (suffix) {
      if (h === suffix.slice(1) || h.endsWith(suffix)) return true;
    } else if (h === entry) {
      return true;
    }
  }
  return false;
}

// ---- IP-range blocks -------------------------------------------------------
/**
 * Reject any address that is not a public, routable unicast host. Covers
 * loopback, RFC1918 private, link-local (incl. the 169.254.169.254 metadata
 * endpoint), CGNAT, benchmarking, multicast and reserved space - for both IPv4
 * and IPv6 (including IPv4-mapped/embedded forms that would otherwise smuggle a
 * v4 target through v6).
 */
const V4_BLOCKS: [string, number][] = [
  ['0.0.0.0', 8], // "this" network / unspecified
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (cloud metadata lives here)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved / broadcast
];

function v4ToInt(ip: string): number | null {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function v4BlockedInt(n: number): boolean {
  return V4_BLOCKS.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) === ((v4ToInt(base) as number) & mask);
  });
}

function v4Blocked(ip: string): boolean {
  const n = v4ToInt(ip);
  if (n === null) return true; // unparseable -> treat as blocked (fail safe)
  return v4BlockedInt(n);
}

/**
 * Expand an IPv6 literal to its eight 16-bit hextets, or null if it does not
 * parse (only strings net.isIP() already classified as v6 reach here; null
 * still fails safe). Handles the "::" zero-run and a trailing embedded
 * dotted-IPv4 tail (::ffff:1.2.3.4).
 */
function v6Hextets(ip: string): number[] | null {
  let s = ip
    .toLowerCase()
    .split('%')[0]
    .replace(/^\[|\]$/g, ''); // strip zone id + brackets
  // Fold a trailing dotted-quad into two hextets so the remainder is pure hex
  // groups.
  const dotted = /^(.*:)((?:\d{1,3}\.){3}\d{1,3})$/.exec(s);
  if (dotted) {
    const v4 = v4ToInt(dotted[2]);
    if (v4 === null) return null;
    s = dotted[1] + ((v4 >>> 16) & 0xffff).toString(16) + ':' + (v4 & 0xffff).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : null;
  let groups: string[];
  if (tail === null) {
    groups = head;
  } else {
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    groups = [...head, ...new Array(fill).fill('0'), ...tail];
  }
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

/**
 * Block any IPv6 that is not a public, routable unicast host. Crucially this
 * decodes the IPv4-in-IPv6 forms and judges them by the EMBEDDED IPv4 -
 * IPv4-mapped (::ffff:a.b.c.d AND its hex spelling ::ffff:7f00:1),
 * IPv4-compatible (::a.b.c.d) and NAT64 (64:ff9b::a.b.c.d) - so a
 * loopback/metadata/private target can't be smuggled through as a v6 literal. A
 * regex-only check would miss the hex spellings, leaving ::ffff:7f00:1
 * (127.0.0.1) and ::ffff:a9fe:a9fe (169.254.169.254 metadata) reachable when
 * the host allow-list is open.
 */
function v6Blocked(ip: string): boolean {
  const h = v6Hextets(ip);
  if (!h) return true; // unparseable -> fail safe
  const hiZero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
  // :: (unspecified) and ::1 (loopback).
  if (hiZero && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
  // Embedded IPv4 -> decide by that v4 (covers hex AND dotted spellings):
  // ::ffff:v4 (mapped), ::v4 (compat, deprecated but still routes), 64:ff9b::v4
  // (NAT64).
  const embedsV4 =
    (hiZero && (h[5] === 0xffff || h[5] === 0)) ||
    (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0);
  if (embedsV4) return v4BlockedInt((((h[6] << 16) >>> 0) + h[7]) >>> 0);
  if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7  unique-local
  if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h[0] & 0xff00) === 0xff00) return true; // ff00::/8  multicast
  return false;
}

export function ipBlocked(ip: string): boolean {
  const fam = net.isIP(ip);
  if (fam === 4) return v4Blocked(ip);
  if (fam === 6) return v6Blocked(ip);
  return true; // not an IP literal at all
}

/**
 * A decision object; `ok:false` carries the HTTP status + short reason we
 * surface.
 */
type Decision = { ok: true } | { ok: false; status: number; reason: string };
const DENY = (status: number, reason: string): Decision => ({ ok: false, status, reason });
const OK: Decision = { ok: true };

/**
 * Static (no-DNS) part of the policy: auth, protocol/port, allow-list, and a
 * literal blocked-IP target. Returns OK to proceed to the DNS/pin step, or a
 * DENY.
 */
export function staticPolicy(opts: {
  host: string;
  port: number;
  authed: boolean;
  hosts: string[];
}): Decision {
  const { host, port, authed, hosts } = opts;
  if (!authed) return DENY(407, 'proxy authentication required');
  if (!host) return DENY(400, 'no host');
  if (!portAllowed(port, hosts)) {
    return DENY(
      403,
      OPEN_LIST_BLOCKED_PORTS.has(port)
        ? `port ${port} not allowed (mail ports are always blocked)`
        : `port ${port} not allowed (only 80/443 unless "Allow all network requests" is on)`,
    );
  }
  if (net.isIP(host) && ipBlocked(host)) {
    return DENY(403, 'target is a private/loopback/link-local address');
  }
  if (!hostAllowed(host, hosts)) return DENY(403, `host "${host}" is not on the allow-list`);
  return OK;
}

/**
 * Resolve `host` and return the public IPs to pin to. If every resolved address
 * is blocked (or resolution fails), the connection is refused - the
 * DNS-rebinding guard: we connect to a checked IP, never re-resolve.
 */
async function resolvePinned(host: string): Promise<{ ips: string[]; error?: string | null }> {
  if (net.isIP(host)) return { ips: [host] }; // already a literal (and already checked)
  let records: { address: string }[];
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return { ips: [], error: `dns lookup failed: ${err.code || err.message}` };
  }
  const ips = records.map((r) => r.address).filter((ip) => !ipBlocked(ip));
  return { ips, error: ips.length ? null : 'all resolved addresses are private/blocked' };
}

/**
 * Timing-safe compare of two short ASCII tokens.
 */
function tokenEq(a: string, b: string): boolean {
  const ab = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/**
 * Pull the token out of a `Proxy-Authorization: Basic base64("proxy:<token>")`
 * header (the form curl/npm/node emit when the proxy URL carries user:pass). We
 * accept any username; the password is the session token.
 */
function authOk(req: http.IncomingMessage, token: string): boolean {
  const h = req.headers['proxy-authorization'];
  if (!h) return false;
  const m = /^basic\s+(.+)$/i.exec(h.trim());
  if (!m) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(m[1], 'base64').toString('utf8');
  } catch {
    return false;
  }
  const pass = decoded.slice(decoded.indexOf(':') + 1);
  return tokenEq(pass, token);
}

function parseHostPort(hostport: string, defPort: number): { host: string; port: number } {
  // "host:port" or "[v6]:port" or bare host.
  const s = String(hostport || '');
  const v6 = /^\[([^\]]+)\]:(\d+)$/.exec(s);
  if (v6) return { host: v6[1], port: Number(v6[2]) };
  const bare6 = /^\[([^\]]+)\]$/.exec(s);
  if (bare6) return { host: bare6[1], port: defPort };
  const idx = s.lastIndexOf(':');
  if (idx > 0 && !s.slice(idx + 1).includes(':')) {
    const p = Number(s.slice(idx + 1));
    if (Number.isInteger(p)) return { host: s.slice(0, idx), port: p };
  }
  return { host: s, port: defPort };
}

/**
 * ---- Public types ----------------------------------------------------------
 */
export interface EgressProxyEnv {
  HTTP_PROXY: string;
  HTTPS_PROXY: string;
  http_proxy: string;
  https_proxy: string;
  ALL_PROXY: string;
  all_proxy: string;
  NO_PROXY: string;
  no_proxy: string;
}

export interface EgressStatus {
  listening: boolean;
  address: { host: string; port: number };
  /**
   * The list in force right now (the narrower one while `held`).
   */
  hosts: string[];
  unconfined: boolean;
  /**
   * "Allow all network requests" is on, and suspended (start's `heldTo`).
   */
  held: boolean;
}

/**
 * What the agent holds that suspends an open list, in the words its refusals
 * use (here and web-fetch.ts).
 */
export const HELD_DATA =
  'data of the user (rows of the app read, a test copy run on their data, a screenshot of the app)';

/**
 * Where the user adds a host, in the refusals' words.
 */
export const ALLOWED_HOSTS_SETTING =
  'Settings > Containment > Network > "Allowed hosts" (it applies at once)';

/**
 * Added to a refusal while an open list is suspended, for the agent to pass
 * on.
 */
export const HELD_NOTE =
  ` - "Allow all network requests" is paused while the assistant holds ${HELD_DATA}: the ` +
  `user can add this host under ${ALLOWED_HOSTS_SETTING}`;

export interface EgressBroker {
  address: { host: string; port: number };
  token: string;
  url: string;
  /**
   * Linux only: the unix-domain-socket path the broker ALSO listens on, for the
   * confined `run` child. In broker mode that child runs in an EMPTY network
   * namespace (no direct TCP/UDP to any host), so it reaches the broker over
   * this filesystem socket rather than a loopback TCP port + a Landlock port
   * hole (which leaves UDP open and the hole reachable on any host). Null when
   * no unix bridge was requested/possible (then the port hole is used).
   */
  unixPath: string | null;
  proxyEnv(): EgressProxyEnv;
  status(): EgressStatus;
  /**
   * Replace the host allow-list on the RUNNING broker (a user-approved "Allowed
   * host" change, applied live so no relaunch is needed). Network-only - the
   * file cage is untouched.
   */
  setHosts(next: string[]): void;
  close(): Promise<void>;
}

// ---- The broker ------------------------------------------------------------
/**
 * Start the egress broker on loopback. `scope` is the ACTIVE containment scope
 * from containment.computeScope (its `hosts` array is the allow-list;
 * `unconfined` means no restriction). Resolves to a handle with the proxy
 * address, the env vars to hand a confined child, a status snapshot, and a live
 * host-list setter.
 */
export async function start(
  opts: {
    scope?: Pick<ContainmentScope, 'hosts' | 'unconfined'>;
    /**
     * Linux: a filesystem path to ALSO listen on as a unix-domain socket,
     * reachable by a confined child running in an empty network namespace
     * (egress-actions.ts linuxEgressSocketPath picks a short path; the cage
     * allows connecting to its folder, agent-run.ts). Best-effort: if it can't
     * be bound the broker still runs on loopback TCP.
     */
    unixSocketPath?: string | null;
    /**
     * The outside-text guard (outside-guard.ts): while an agent holds the
     * user's data, an OPEN list ('*', "Allow all network requests") is not
     * honoured - this answers the list to use instead (the registry + the
     * hosts the user allowed), or null when nothing is held. Asked at every
     * request. Never used at Unconfined.
     */
    heldTo?: () => string[] | null;
  } = {},
): Promise<EgressBroker> {
  const scope = opts.scope;
  // `hosts` is the live allow-list. It is a `let`, not a `const`, so `setHosts`
  // can widen or narrow it IN PLACE for the running broker (the user adding an
  // "Allowed host" applies at once, no relaunch): `decide`/`status` close over
  // this binding and read its current value on every request. This is a
  // NETWORK-only relaxation - the file cage is set at spawn and is never
  // touched here.
  let hosts = scope && scope.hosts ? scope.hosts : ['*'];
  const token = crypto.randomBytes(24).toString('hex');
  // The list in force: `hosts`, or the narrower one while an open list is
  // suspended.
  const heldHosts = (): string[] | null => {
    if (!opts.heldTo || !scope || scope.unconfined || !hosts.includes('*')) return null;
    const to = opts.heldTo();
    return Array.isArray(to) ? to.filter((h) => typeof h === 'string' && h && h !== '*') : null;
  };

  // Decide policy for a target, then (if allowed) resolve + pin. Shared by the
  // CONNECT and plain-HTTP paths.
  async function decide(t: {
    host: string;
    port: number;
    authed: boolean;
  }): Promise<Decision & { ip?: string; port?: number }> {
    const held = heldHosts();
    const s = staticPolicy({ host: t.host, port: t.port, authed: t.authed, hosts: held ?? hosts });
    if (!s.ok) {
      // Refused only because the open list is suspended: say so.
      return held && staticPolicy({ host: t.host, port: t.port, authed: t.authed, hosts }).ok
        ? { ...s, reason: s.reason + HELD_NOTE }
        : s;
    }
    const { ips, error } = await resolvePinned(t.host);
    if (!ips.length) return DENY(502, error || 'no address');
    return { ok: true, ip: ips[0], port: t.port };
  }

  // Plain HTTP: the client sends an absolute-form request line (proxy style).
  // We apply the same policy, then forward to the pinned IP preserving the Host
  // header.
  const onRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    let target: URL;
    try {
      target = new URL(req.url || '');
    } catch {
      res.writeHead(400).end('bad request-URI');
      return;
    }
    if (target.protocol !== 'http:') {
      res.writeHead(403).end('only http/https are proxied');
      return;
    }
    const host = target.hostname;
    const port = Number(target.port) || 80;
    const d = await decide({ host, port, authed: authOk(req, token) });
    if (!d.ok) {
      console.log(`[egress] HTTP ${host}:${port} DENIED (${d.reason})`);
      res
        .writeHead(
          d.status,
          d.status === 407 ? { 'proxy-authenticate': 'Basic realm="egress"' } : undefined,
        )
        .end(d.reason);
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const up = http.request(
      {
        host: d.ip,
        port: d.port,
        method: req.method,
        path: target.pathname + target.search,
        headers,
        setHost: false,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    up.on('error', (e: NodeJS.ErrnoException) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(`upstream error: ${e.code || e.message}`);
    });
    req.pipe(up);
  };

  // HTTPS: the client asks to CONNECT host:443. We validate, then blindly
  // tunnel bytes to the PINNED IP - TLS stays end-to-end (we never see
  // plaintext), which is all a host-level allow-list needs (no MITM, no
  // injected CA).
  const onConnect = async (
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
  ): Promise<void> => {
    const { host, port } = parseHostPort(req.url || '', 443);
    const reply = (status: number, reason: string): void => {
      const line =
        status === 407
          ? 'Proxy Authentication Required'
          : status === 403
            ? 'Forbidden'
            : status === 502
              ? 'Bad Gateway'
              : 'Error';
      const extra = status === 407 ? 'Proxy-Authenticate: Basic realm="egress"\r\n' : '';
      try {
        clientSocket.write(
          `HTTP/1.1 ${status} ${line}\r\nX-Egress-Reason: ${reason}\r\n${extra}\r\n`,
        );
      } catch {
        /* client already gone */
      }
      clientSocket.destroy();
    };
    clientSocket.on('error', () => {}); // a client hang-up must not crash the broker

    const d = await decide({ host, port, authed: authOk(req, token) });
    if (!d.ok) {
      console.log(`[egress] CONNECT ${host}:${port} DENIED (${d.reason})`);
      return reply(d.status, d.reason);
    }
    const up = net.connect(d.port as number, d.ip as string, () => {
      clientSocket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (head && head.length) up.write(head);
      up.pipe(clientSocket);
      clientSocket.pipe(up);
      console.log(`[egress] CONNECT ${host}:${port} -> ${d.ip} established`);
    });
    up.on('error', (e: NodeJS.ErrnoException) =>
      reply(502, `upstream error: ${e.code || e.message}`),
    );
  };

  const onClientError = (_e: Error, socket: net.Socket): void => {
    try {
      socket.destroy();
    } catch {
      /* already gone */
    }
  };

  // Wire the same three handlers onto any server instance (the loopback-TCP
  // one, and the optional unix-socket one) so both enforce identical policy.
  const wire = (s: http.Server): http.Server => {
    s.on('request', onRequest);
    s.on('connect', onConnect);
    s.on('clientError', onClientError);
    return s;
  };

  // The loopback-TCP listener: the trusted web_fetch tool uses this, and so
  // does the confined child on macOS/Windows (mac profile / win pipe bridge).
  // REQUIRED.
  const server = wire(http.createServer());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const addr = server.address() as net.AddressInfo;
  const host = '127.0.0.1';
  const port = addr.port;
  const url = `http://proxy:${token}@${host}:${port}`;

  // The optional unix-socket listener: the Linux egress bridge for a confined
  // child in an empty netns. Best-effort - a bind failure (path too long,
  // EACCES, ...) just leaves the child on the loopback-port path instead
  // (agent-run falls back). Remove any stale socket first; the broker binds it
  // at launch, before any agent tool runs.
  let unixServer: http.Server | null = null;
  let unixPath: string | null = null;
  if (opts.unixSocketPath) {
    try {
      try {
        fs.rmSync(opts.unixSocketPath, { force: true });
      } catch {
        /* nothing to remove */
      }
      const us = wire(http.createServer());
      await new Promise<void>((resolve, reject) => {
        us.once('error', reject);
        us.listen(opts.unixSocketPath as string, () => {
          us.removeListener('error', reject);
          resolve();
        });
      });
      try {
        fs.chmodSync(opts.unixSocketPath, 0o600); // owner-only; the token still gates it too
      } catch {
        /* non-fatal */
      }
      unixServer = us;
      unixPath = opts.unixSocketPath;
    } catch (e) {
      console.warn(
        `[egress] unix bridge unavailable (${errorText(e)}); ` +
          'confined runs fall back to the loopback port + cage hole.',
      );
      unixServer = null;
      unixPath = null;
    }
  }

  console.log(
    `[egress] broker listening on ${host}:${port}${unixPath ? ` + unix:${unixPath}` : ''}; ` +
      `allow-list=[${hosts.join(', ')}]`,
  );

  return {
    address: { host, port },
    token,
    url,
    unixPath,
    // The env a confined child gets so ALL its HTTP(S) goes through the broker
    // and nothing is excepted. Lower- and upper-case, since tools disagree.
    proxyEnv(): EgressProxyEnv {
      return {
        HTTP_PROXY: url,
        HTTPS_PROXY: url,
        http_proxy: url,
        https_proxy: url,
        ALL_PROXY: url,
        all_proxy: url,
        NO_PROXY: '',
        no_proxy: '',
      };
    },
    status(): EgressStatus {
      const held = heldHosts();
      return {
        listening: server.listening,
        address: { host, port },
        hosts: [...(held ?? hosts)],
        unconfined: !!(scope && scope.unconfined),
        held: !!held,
      };
    },
    setHosts(next: string[]): void {
      if (!Array.isArray(next)) return;
      hosts = next.filter((h): h is string => typeof h === 'string' && h.length > 0);
      console.log(`[egress] allow-list updated live: [${hosts.join(', ')}]`);
    },
    close(): Promise<void> {
      return new Promise((res) => {
        const closeUnix = (): void => {
          if (!unixServer) return res();
          unixServer.close(() => {
            try {
              if (unixPath) fs.rmSync(unixPath, { force: true });
            } catch {
              /* already gone */
            }
            res();
          });
        };
        server.close(closeUnix);
      });
    },
  };
}
