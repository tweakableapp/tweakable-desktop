//==============================================================================
// /api/notes/[id] - update (PATCH, only the fields sent) or delete one note.
//==============================================================================

import { error, json } from '@sveltejs/kit';
import { ContextServer } from '$lib/server/context';
import { removeNote, updateNote } from '$lib/server/notes/notesService';
import type { RequestHandler } from './$types';

function contextFrom(url: URL) {
  return ContextServer.createBasic(url.searchParams.get('lang') ?? 'en');
}

export const PATCH: RequestHandler = async ({ params, url, request }) => {
  const context = contextFrom(url);
  const body = await request.json().catch(() => ({}));
  try {
    return json(await updateNote(context, params.id, body));
  } catch (err) {
    throw error(400, err instanceof Error ? err.message : 'Bad request');
  }
};

export const DELETE: RequestHandler = async ({ params, url }) => {
  try {
    await removeNote(contextFrom(url), params.id);
    return json({ ok: true });
  } catch (err) {
    throw error(400, err instanceof Error ? err.message : 'Bad request');
  }
};
