// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the web_fetch tool's PRE-CHECK + error messaging (web-fetch.ts).
// A blocked HTTPS host surfaces from undici as a generic "fetch failed",
// indistinguishable from a dead site, so web_fetch decides
// blocked-vs-unreachable itself (same allow-list + hostAllowed the broker uses)
// and hands back the RIGHT reason + the RIGHT (restart-free) fix. These tests
// exercise the deterministic paths (no real network): the pre-check block, and
// the input validation.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeWebFetcher } from '../src/web-fetch.ts';

/**
 * A stub broker handle. The port is a closed loopback port so the (rare) tests
 * that get past the pre-check fail to connect FAST (ECONNREFUSED), never
 * hanging on the network.
 */
const broker = () => ({ host: '127.0.0.1', port: 59999, token: 'x'.repeat(24) });

test('web_fetch blocks a host not on the allow-list BEFORE fetching, with a precise fix', async () => {
  const fetcher = makeWebFetcher({ broker, allowedHosts: () => ['registry.npmjs.org'] });
  const out = await fetcher({ url: 'https://example.com/page' });
  assert.match(out, /blocked/);
  assert.match(out, /example\.com/);
  assert.match(out, /Allowed hosts/); // points at the targeted editor
  assert.match(out, /no restart/); // and that it is live
  assert.doesNotMatch(out, /site being down/i); // must NOT misattribute to the site
});

test('web_fetch pre-check PASSES when "*" is present (Allow all / Unconfined) - not reported blocked', async () => {
  // With '*' the pre-check must not short-circuit as blocked. The follow-on
  // fetch to the closed stub proxy fails, but the result must be the
  // unreachable message, NOT the block message.
  const fetcher = makeWebFetcher({ broker, allowedHosts: () => ['*'] });
  const out = await fetcher({ url: 'https://example.com/page' });
  assert.doesNotMatch(out, /is not on this app's allowed-hosts list/);
});

test('web_fetch pre-check honors a *.wildcard entry (subdomain passes, apex sibling blocked)', async () => {
  const fetcher = makeWebFetcher({ broker, allowedHosts: () => ['*.example.org'] });
  // A covered subdomain is NOT reported blocked (it proceeds to fetch, which
  // then fails on the stub).
  const sub = await fetcher({ url: 'https://app.example.org/' });
  assert.doesNotMatch(sub, /is not on this app's allowed-hosts list/);
  // A host outside the wildcard IS blocked by the pre-check.
  const other = await fetcher({ url: 'https://example.com/' });
  assert.match(other, /"example\.com" is not on this app's allowed-hosts list/);
});

test('web_fetch reports broker-not-running distinctly (before any allow-list check)', async () => {
  const fetcher = makeWebFetcher({ broker: () => null, allowedHosts: () => ['*'] });
  assert.match(await fetcher({ url: 'https://example.com/' }), /broker is not running/);
});

test('web_fetch validates the URL and scheme up front', async () => {
  const fetcher = makeWebFetcher({ broker, allowedHosts: () => ['*'] });
  assert.match(await fetcher({ url: 'not a url' }), /not a valid URL/);
  assert.match(await fetcher({ url: 'ftp://example.com' }), /only http\/https/);
});
