// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// web-fetch.ts - the assistant's `web_fetch` tool: fetch a URL and return its
// text.
//
// Unlike the file/`run` tools, this runs in the TRUSTED main process (like the
// LLM call in assistant.ts) rather than inside the Landlock cage. But it does
// NOT get free rein: it sends every request THROUGH the running egress broker
// (egress-broker.ts) using undici's ProxyAgent - the same loopback proxy the
// confined `run` tool uses. So the broker remains the single egress authority:
// the host allow-list (Confined = AI/registry only; "Allow all network
// requests" = any host; Extended = plus granted hosts), the HTTP(S)-only + port
// rule (80/443; any but the mail ports when all hosts are allowed), the
// private/loopback/ metadata IP block, and DNS-pinning ALL apply here with no
// policy duplication. A blocked host simply fails, and we tell the model why.
//
// undici is Node's own fetch implementation; `fetch(url, { dispatcher: new
// ProxyAgent(...) })` is the standard "native fetch through a proxy" pattern.
// We add HTML->text extraction and size/time caps so a page comes back as
// usable text without blowing up the context.
//==============================================================================

import { ProxyAgent, fetch as undiciFetch, type Response as UndiciResponse } from 'undici';
import { ALLOWED_HOSTS_SETTING, HELD_DATA, hostAllowed } from './egress-broker';
import { errorText } from './error-text';
import { outsideBlock } from './outside-text';

/**
 * The broker facts web_fetch needs, fetched fresh per call (the broker is
 * per-launch: its port + token change between runs). Null when no broker is
 * running.
 */
export interface WebFetchBroker {
  host: string;
  port: number;
  token: string;
}

export interface WebFetchDeps {
  broker: () => WebFetchBroker | null;
  /**
   * The User-Agent header to send, resolved fresh per call. Return an
   * empty/blank string (or omit the getter) to fall back to DEFAULT_USER_AGENT.
   * Lets the assistant settings override the UA for the rare site that serves
   * differently to a non-browser client.
   */
  userAgent?: () => string | null | undefined;
  /**
   * The broker's CURRENT host allow-list (egressBroker.status().hosts), read
   * fresh per call.
   * Used ONLY to give a precise error BEFORE fetching: a blocked HTTPS CONNECT
   * surfaces from undici as a generic "fetch failed" that is indistinguishable
   * from a site being down, so without this the tool can only guess (and the
   * model then misattributes the failure). We reuse the broker's own
   * `hostAllowed` + this live list, so there is no policy drift - the broker
   * still enforces; this only decides which explanation to hand back.
   * Null/absent => skip the pre-check (fall back to the hedged message).
   */
  allowedHosts?: () => string[] | null;
  /**
   * "Allow all network requests" is on but suspended (the outside-text guard,
   * outside-guard.ts: the assistant holds data of the user): a host refused
   * then gets the reason that is true.
   */
  allHeld?: () => boolean;
}

/**
 * The default User-Agent: a plausible current-browser string. Many sites gate
 * or degrade their response for a client that does not look like a browser
 * (bare tool UAs get 403s, captchas, or stripped-down HTML), so web_fetch
 * presents as one by default. The user can override it in the assistant's
 * Containment > Network settings when a site needs something specific. Kept as
 * a single named constant so the settings UI can show it as the default.
 */
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * What the web_fetch tool accepts. `url` is required; the rest help navigate a
 * large response without re-fetching: `search` returns the windows around
 * matches (grep-style), `start` paginates from a character offset, `maxChars`
 * overrides the per-call cap.
 */
export interface WebFetchInput {
  url: string;
  search?: string;
  start?: number;
  maxChars?: number;
}

const TIMEOUT_MS = 20_000;
/**
 * stop reading the body past this (guards against huge pages)
 */
const MAX_BYTES = 8 * 1024 * 1024;
/**
 * default slice handed back to the model
 */
const DEFAULT_CHARS = 60_000;
/**
 * Upper bound the model can request via maxChars. Kept under agent-tools.ts
 * TOOL_RESULT_MAX_CHARS (so this tool's own "call again with start=..." note is
 * never cut off).
 */
const MAX_CHARS_CAP = 64_000;
/**
 * chars of context on each side of a search match
 */
const SEARCH_WINDOW = 1500;
const SEARCH_MAX_MATCHES = 8;

function proxyAuth(token: string): string {
  return 'Basic ' + Buffer.from(`proxy:${token}`).toString('base64');
}

/**
 * Crude but effective HTML -> text: drop script/style/comments, turn
 * block-level tags into newlines, strip the rest, decode the common entities,
 * and collapse whitespace. Enough to give the model a page's readable text (not
 * a perfect reader-mode extraction).
 */
function htmlToText(html: string): string {
  let s = html.replace(/<(script|style|noscript|template)[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(
    /<\/(p|div|section|article|header|footer|li|tr|h[1-6]|ul|ol|table|blockquote)>/gi,
    '\n',
  );
  s = s.replace(/<[^>]+>/g, ' ');
  s = s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  s = s
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/**
 * Read the response body up to `cap` bytes, cancelling the rest. Returns the
 * bytes read and whether it was cut short.
 */
async function readCapped(
  res: UndiciResponse,
  cap: number,
): Promise<{ buf: Buffer; truncated: boolean }> {
  if (!res.body) return { buf: Buffer.alloc(0), truncated: false };
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (total + value.length > cap) {
      chunks.push(Buffer.from(value.subarray(0, cap - total)));
      truncated = true;
      try {
        await reader.cancel();
      } catch {
        /* already closed */
      }
      break;
    }
    chunks.push(Buffer.from(value));
    total += value.length;
  }
  return { buf: Buffer.concat(chunks), truncated };
}

/**
 * Return the windows around each `search` match (case-insensitive), grep -C
 * style, so the model can pull the relevant slice out of a large response
 * without paging through it.
 */
function searchWindows(text: string, search: string): string {
  const hay = text.toLowerCase();
  const needle = search.toLowerCase();
  const parts: string[] = [];
  let from = 0;
  let count = 0;
  let more = false;
  for (;;) {
    const idx = hay.indexOf(needle, from);
    if (idx < 0) break;
    if (count >= SEARCH_MAX_MATCHES) {
      more = true;
      break;
    }
    const s = Math.max(0, idx - SEARCH_WINDOW);
    const e = Math.min(text.length, idx + needle.length + SEARCH_WINDOW);
    parts.push((s > 0 ? '…' : '') + text.slice(s, e) + (e < text.length ? '…' : ''));
    from = e;
    count += 1;
  }
  if (!count) return `(no match for "${search}" in the ${text.length}-char response)`;
  const head = `${count}${more ? '+' : ''} match(es) for "${search}":\n`;
  return head + parts.join('\n---\n');
}

/**
 * Slice the body for the model: either the search windows, or a
 * `start`..`start+maxChars` page with a pointer to the next page when there is
 * more.
 */
function present(text: string, input: WebFetchInput): string {
  const body = text.trim();
  if (!body) return '(empty body)';
  if (input.search) return searchWindows(body, input.search);
  const start = Number.isFinite(input.start) && input.start! > 0 ? Math.floor(input.start!) : 0;
  const cap = Math.min(
    MAX_CHARS_CAP,
    Number.isFinite(input.maxChars) && input.maxChars! > 0
      ? Math.floor(input.maxChars!)
      : DEFAULT_CHARS,
  );
  const slice = body.slice(start, start + cap);
  const nextStart = start + cap;
  const more = nextStart < body.length;
  const prefix = start > 0 ? `(from char ${start} of ${body.length})\n` : '';
  const note = more
    ? `\n… (${body.length - nextStart} more chars - call again with start=${nextStart}, ` +
      `or pass search="…" to jump to a section)`
    : '';
  return prefix + slice + note;
}

/**
 * "200 OK", or just "200" over HTTP/2 (no reason phrase; undici 8 negotiates h2
 * with the site).
 */
function statusLine(res: { status: number; statusText: string }): string {
  return res.statusText ? `${res.status} ${res.statusText}` : String(res.status);
}

/**
 * Build the web_fetch implementation bound to the live broker. Returns the
 * function agent-tools.ts wires as the `web_fetch` tool's execute(). Never
 * throws - failures come back as text the model can act on.
 */
export function makeWebFetcher(deps: WebFetchDeps): (input: WebFetchInput) => Promise<string> {
  return async (input) => {
    const broker = deps.broker();
    if (!broker) {
      return 'web_fetch: the network broker is not running, so web access is unavailable.';
    }
    let url: URL;
    try {
      url = new URL(String(input.url));
    } catch {
      return `web_fetch: "${input.url}" is not a valid URL.`;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return 'web_fetch: only http/https URLs are supported.';
    }

    // Authoritative allow-list pre-check: a blocked host is refused by the
    // broker, but over HTTPS that surfaces as a generic "fetch failed" we
    // cannot tell apart from a dead site.
    // Deciding it here (same list + matcher the broker uses) lets us give the
    // RIGHT reason and the RIGHT fix, instead of guessing. `*` in the list
    // (Allow all / Unconfined) passes.
    const allow = deps.allowedHosts?.();
    if (Array.isArray(allow) && !hostAllowed(url.hostname, allow)) {
      if (deps.allHeld?.())
        return (
          `web_fetch: blocked - "${url.hostname}" is not on this app's allowed-hosts list, and ` +
          `"Allow all network requests" is paused while you hold ${HELD_DATA}, so that it ` +
          `cannot leave. The site was never contacted. Tell the user why it is refused: they ` +
          `can add "${url.hostname}" under ${ALLOWED_HOSTS_SETTING}, or ask again in a new ` +
          `conversation. Do not look for another way out.`
        );
      return (
        `web_fetch: blocked - "${url.hostname}" is not on this app's allowed-hosts list, so the ` +
        `network policy refused the request (the site itself was never contacted). To allow it, ` +
        `open the assistant's Containment settings > Network and add "${url.hostname}" under ` +
        `"Allowed hosts" (it takes effect immediately, no restart) - or turn on "Allow all ` +
        `network requests" to permit any site. Then ask again.`
      );
    }

    const agent = new ProxyAgent({
      uri: `http://${broker.host}:${broker.port}`,
      token: proxyAuth(broker.token),
    });
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    const userAgent = (deps.userAgent?.() || '').trim() || DEFAULT_USER_AGENT;
    try {
      const res = await undiciFetch(url, {
        dispatcher: agent,
        signal: ac.signal,
        redirect: 'follow',
        headers: {
          'user-agent': userAgent,
          accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8',
        },
      });
      const ctype = res.headers.get('content-type') || '';
      const { buf, truncated } = await readCapped(res, MAX_BYTES);
      const rawText = buf.toString('utf8');
      const text = /html|xml/i.test(ctype) ? htmlToText(rawText) : rawText;
      const bytesNote = truncated ? ` (body truncated at ${MAX_BYTES} bytes)` : '';
      // The page is outside text (outside-text.ts): written by whoever runs
      // the site, or by anyone it publishes (a package's README, a comment).
      // The status text and the content type are the server's words too.
      return (
        `GET ${url.href} [${res.status}]${bytesNote}\n\n` +
        outsideBlock(
          `the web (${url.hostname})`,
          `${statusLine(res)} ${ctype}\n\n${present(text, input)}`,
          // For the guard (outside-guard.ts): a stranger's text.
          { guard: { text: true } },
        )
      );
    } catch (e) {
      if (ac.signal.aborted) {
        return `web_fetch: timed out after ${TIMEOUT_MS / 1000}s fetching ${url.href}.`;
      }
      const msg = errorText(e);
      // We reach here only AFTER the allow-list pre-check passed (or couldn't
      // run). If the pre-check ran, the host IS allowed, so do NOT blame the
      // policy - it is almost always the site being down / a DNS failure /
      // connection refused (or a local/loopback/non-80-443 target the broker
      // blocks for anti-SSRF reasons). If the pre-check could not run (no
      // broker list), keep a brief hedge pointing at the right, restart-free
      // control.
      const knewAllowed = Array.isArray(deps.allowedHosts?.());
      if (knewAllowed) {
        return (
          `web_fetch: could not reach ${url.href} (${msg}). "${url.hostname}" IS on your ` +
          `allowed-hosts list, so this is most likely the site being down or unreachable ` +
          `(DNS failure, connection refused, or a blocked local/loopback address) - not the ` +
          `network policy.`
        );
      }
      return (
        `web_fetch: could not reach ${url.href} (${msg}). If this app's network policy is ` +
        `blocking the host, add it in the assistant's Containment settings > Network > ` +
        `"Allowed hosts" (takes effect immediately, no restart), or turn on "Allow all network ` +
        `requests". Otherwise the site may simply be down.`
      );
    } finally {
      clearTimeout(timer);
      try {
        await agent.close();
      } catch {
        /* ignore */
      }
    }
  };
}
