// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// web-links.ts - the few web pages the assistant panel may open in the user's
// browser (assistant-actions.ts 'assistant:open-web'), by NAME: the panel asks
// for "gemini-keys", never a URL, so nothing it renders (a model's reply, an
// app's text) can make the core open an arbitrary page. Today: the "Connect an
// AI" screen's links (shell ConnectAi.svelte) - where to get a key, a Claude
// plan, Tweakable Pro, and the website's step-by-step Quick Start.
// Electron-free + pure so it unit-tests under node --test.
//==============================================================================

export const WEB_LINK_IDS = [
  'claude-keys',
  'claude-plans',
  'gemini-keys',
  'pro',
  'quick-start',
] as const;
export type WebLinkId = (typeof WEB_LINK_IDS)[number];

/**
 * The website. A packaged core always uses tweakable.app. A dev launch (an
 * unpackaged core) uses it too, unless TWEAKABLE_DEV_SITE_URL names a local
 * copy of the website (e.g. `https://localhost:7777`): then these links and the
 * serial check (license-actions.ts) go there.
 */
export const SITE = 'https://tweakable.app';

/**
 * The dev website from TWEAKABLE_DEV_SITE_URL (no trailing slash), or null.
 * Never for a packaged core.
 */
export function devSiteOverride(packaged: boolean, env: NodeJS.ProcessEnv): string | null {
  if (packaged) return null;
  const url = String(env.TWEAKABLE_DEV_SITE_URL ?? '')
    .trim()
    .replace(/\/+$/, '');
  return url || null;
}

/**
 * The website this core talks to.
 */
export function siteUrl(packaged: boolean, env: NodeJS.ProcessEnv): string {
  return devSiteOverride(packaged, env) ?? SITE;
}

/**
 * The page for a link name, or null for an unknown one. `lang` picks the
 * website's French pages (the site's optional /fr prefix); the providers' pages
 * pick their language themselves.
 */
export function webLinkUrl(
  id: unknown,
  opts: { lang: string; site: string; kitSlug: string },
): string | null {
  const site = opts.site + (opts.lang === 'fr' ? '/fr' : '');
  switch (id) {
    case 'claude-keys':
      return 'https://platform.claude.com/settings/keys';
    case 'claude-plans':
      return 'https://claude.ai/';
    case 'gemini-keys':
      return 'https://aistudio.google.com/app/apikey';
    case 'pro':
      return `${site}/buy`;
    case 'quick-start':
      return `${site}/kits/${encodeURIComponent(opts.kitSlug)}/quick-start#choose`;
    default:
      return null;
  }
}
