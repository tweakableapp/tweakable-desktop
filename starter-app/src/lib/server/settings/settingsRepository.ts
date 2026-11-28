//==============================================================================
// settingsRepository.ts - db access for the generic key -> value settings
// store.
//
// SQL only (context first, as always). Values are opaque strings here; the
// service layer decides what JSON they hold.
//==============================================================================

import { execute, getRow } from '../dbUtils';
import type { ContextServer } from '../context';

/**
 * The stored value, or null if the key is unset.
 */
export async function getSetting(context: ContextServer, key: string): Promise<string | null> {
  const row = await getRow<{ value: string }>(context, 'SELECT value FROM settings WHERE key = ?', [
    key,
  ]);
  return row ? row.value : null;
}

/**
 * Insert or update one key.
 */
export async function upsertSetting(
  context: ContextServer,
  key: string,
  value: string,
): Promise<void> {
  await execute(
    context,
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, value],
  );
}
