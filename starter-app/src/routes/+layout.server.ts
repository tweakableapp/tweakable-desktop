//==============================================================================
// +layout.server.ts - seed the app's interface language for the first render.
//
// The app owns its language (Settings > General, persisted in the app's own
// database). We read it on the SERVER so the very first paint - titlebar, page,
// settings - is already in the right language (no flash, no client round-trip).
// +layout.svelte hands it to the shared Context. Like the layout sizes, this is
// stable across launches because it lives in the DB, not localStorage (whose
// loopback origin changes every launch).
//==============================================================================

import { ContextServer } from '$lib/server/context';
import { getLang } from '$lib/server/settings/settingsService';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async () => {
  return { lang: await getLang(ContextServer.createBasic()) };
};
