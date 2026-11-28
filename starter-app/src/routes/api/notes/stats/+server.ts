//==============================================================================
// /api/notes/stats - the overview numbers (total, notes created in the last 7
// days, notes per color), computed by the database. The page re-fetches it
// after a note is added, removed or recolored.
//==============================================================================

import { json } from '@sveltejs/kit';
import { ContextServer } from '$lib/server/context';
import { getStats } from '$lib/server/notes/notesService';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url }) => {
  return json(await getStats(ContextServer.createBasic(url.searchParams.get('lang') ?? 'en')));
};
