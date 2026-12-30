//==============================================================================
// /api/settings/lang - read + save the app's own interface language (one of
// i18n.ts LANGS).
//
// The app owns its language (stored in its own database). The layout seeds the
// initial value on the server (+layout.server.ts); the Settings PUT here
// when the user switches, and updates the client Context live so the change
// needs no reload.
//==============================================================================

import { error, json } from '@sveltejs/kit';
import { ContextServer } from '$lib/server/context';
import { getLang, saveLang } from '$lib/server/settings/settingsService';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async () => {
  return json({ lang: await getLang(ContextServer.createBasic()) });
};

export const PUT: RequestHandler = async ({ request }) => {
  const body = await request.json().catch(() => null);
  try {
    const lang = await saveLang(ContextServer.createBasic(), body?.lang);
    return json({ lang });
  } catch (err) {
    throw error(400, err instanceof Error ? err.message : 'Bad request');
  }
};
