//==============================================================================
// /api/settings/layout - read + save the persisted UI layout (pane sizes +
// zoom).
//
// The page seeds its initial layout from the SSR load (+page.server.ts); this
// endpoint is what it PUTs to when the user resizes/zooms. GET is provided too
// (handy for the agent).
//==============================================================================

import { error, json } from '@sveltejs/kit';
import { ContextServer } from '$lib/server/context';
import { getLayout, saveLayout } from '$lib/server/settings/settingsService';
import type { RequestHandler } from './$types';

function contextFrom(url: URL) {
  return ContextServer.createBasic(url.searchParams.get('lang') ?? 'en');
}

export const GET: RequestHandler = async ({ url }) => {
  return json(await getLayout(contextFrom(url)));
};

export const PUT: RequestHandler = async ({ url, request }) => {
  const context = contextFrom(url);
  const body = await request.json().catch(() => null);
  try {
    await saveLayout(context, body);
    return json({ ok: true });
  } catch (err) {
    throw error(400, err instanceof Error ? err.message : 'Bad request');
  }
};
