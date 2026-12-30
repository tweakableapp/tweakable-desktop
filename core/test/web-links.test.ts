// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// web-links.ts unit tests: the assistant panel opens web pages by NAME only, so
// an unknown name opens nothing; the website links follow the website in use
// and the language; the website is tweakable.app except on a dev launch with
// TWEAKABLE_DEV_SITE_URL.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { devSiteOverride, siteUrl, WEB_LINK_IDS, webLinkUrl } from '../src/web-links.ts';

const prod = { lang: 'en', site: 'https://tweakable.app', kitSlug: 'tweakable-desktop' };

test('webLinkUrl: every known name is an https page; anything else opens nothing', () => {
  for (const id of WEB_LINK_IDS) {
    const url = webLinkUrl(id, prod);
    assert.ok(url && new URL(url).protocol === 'https:', `${id} -> ${url}`);
  }
  for (const id of [
    '',
    'https://example.com',
    'file:///etc/passwd',
    undefined,
    42,
    { id: 'pro' },
  ]) {
    assert.equal(webLinkUrl(id, prod), null);
  }
});

test('webLinkUrl: the providers pages for keys and plans', () => {
  assert.equal(webLinkUrl('claude-keys', prod), 'https://platform.claude.com/settings/keys');
  assert.equal(webLinkUrl('gemini-keys', prod), 'https://aistudio.google.com/app/apikey');
  assert.equal(webLinkUrl('claude-plans', prod), 'https://claude.ai/');
});

test('webLinkUrl: the website pages follow the website, the language and the Kit', () => {
  assert.equal(webLinkUrl('pro', prod), 'https://tweakable.app/buy');
  assert.equal(
    webLinkUrl('quick-start', prod),
    'https://tweakable.app/kits/tweakable-desktop/quick-start#choose',
  );
  assert.equal(webLinkUrl('pro', { ...prod, lang: 'fr' }), 'https://tweakable.app/fr/buy');
  assert.equal(webLinkUrl('pro', { ...prod, lang: 'de' }), 'https://tweakable.app/de/buy');
  assert.equal(webLinkUrl('pro', { ...prod, lang: 'es' }), 'https://tweakable.app/es/buy');
  assert.equal(
    webLinkUrl('quick-start', { ...prod, lang: 'ja' }),
    'https://tweakable.app/ja/kits/tweakable-desktop/quick-start#choose',
  );
  // A language the website does not have: the English pages.
  assert.equal(webLinkUrl('pro', { ...prod, lang: 'it' }), 'https://tweakable.app/buy');
  assert.equal(
    webLinkUrl('quick-start', { ...prod, site: 'https://localhost:7777', lang: 'fr' }),
    'https://localhost:7777/fr/kits/tweakable-desktop/quick-start#choose',
  );
});

test('siteUrl: tweakable.app, or TWEAKABLE_DEV_SITE_URL on a dev launch only', () => {
  const env = { TWEAKABLE_DEV_SITE_URL: ' https://localhost:7777/ ' };
  assert.equal(siteUrl(true, {}), 'https://tweakable.app');
  assert.equal(siteUrl(false, {}), 'https://tweakable.app');
  assert.equal(siteUrl(false, { TWEAKABLE_DEV_SITE_URL: '  ' }), 'https://tweakable.app');
  assert.equal(siteUrl(false, env), 'https://localhost:7777');
  // A packaged core ignores it: it cannot be pointed at another website.
  assert.equal(siteUrl(true, env), 'https://tweakable.app');
  assert.equal(devSiteOverride(true, env), null);
  assert.equal(devSiteOverride(false, env), 'https://localhost:7777');
});
