//==============================================================================
// /api/notes/order - save the left list's order (PUT { ids: [...] }, every note
// id, top first).
//==============================================================================

import { error, json } from '@sveltejs/kit';
import { ContextServer } from '$lib/server/context';
import { reorderNotes } from '$lib/server/notes/notesService';
import type { RequestHandler } from './$types';

export const PUT: RequestHandler = async ({ url, request }) => {
  const context = ContextServer.createBasic(url.searchParams.get('lang') ?? 'en');
  const body = await request.json().catch(() => ({}));
  try {
    await reorderNotes(context, body?.ids);
    return json({ ok: true });
  } catch (err) {
    throw error(400, err instanceof Error ? err.message : 'Bad request');
  }
};
