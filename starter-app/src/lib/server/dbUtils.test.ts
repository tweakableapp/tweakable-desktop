//==============================================================================
// Unit test for the transactional context (dbUtils.ts + context.ts): the async
// runInTransaction on node:sqlite's single connection, taken in turns. Runs
// against a THROWAWAY SQLite database (TWEAKABLE_APP_DIR points at a temp
// folder - see notes/notesService.test.ts for how that works).
//==============================================================================

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextServer } from './context';
import { closeDb } from './db';
import { execute, getRows, runInTransaction } from './dbUtils';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'tweakable-app-unit-'));
  process.env.TWEAKABLE_APP_DIR = tmpDir;
});

afterAll(() => {
  closeDb(); // Windows cannot delete the folder while data.db is still open
  rmSync(tmpDir, { recursive: true, force: true });
});

/**
 * Resolves after `ms` milliseconds: lets other async work run meanwhile.
 */
const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * The keys in the settings table, sorted.
 */
const keys = async (): Promise<string[]> =>
  (
    await getRows<{ key: string }>(
      ContextServer.createBasic(),
      'SELECT key FROM settings ORDER BY key',
    )
  ).map((r) => r.key);

/**
 * Inserts a settings row with this key, through this context.
 */
const put = (ctx: ContextServer, key: string): Promise<void> =>
  execute(ctx, 'INSERT INTO settings (key, value) VALUES (?, ?)', [key, '1']);

/**
 * Empties the settings table.
 */
const clear = (): Promise<void> => execute(ContextServer.createBasic(), 'DELETE FROM settings');

describe('runInTransaction', () => {
  it('nested services share one transaction; an error anywhere rolls the whole chain back', async () => {
    await clear();
    const outer = ContextServer.createBasic();

    // serviceA -> serviceB (declares its own transaction) -> serviceD, with
    // awaits in between.
    const serviceD = (ctx: ContextServer, fail: boolean) =>
      runInTransaction(ctx, async (inner) => {
        await tick();
        await put(inner, 'd');
        if (fail) throw new Error('D failed');
      });
    const serviceB = (ctx: ContextServer, fail: boolean) =>
      runInTransaction(ctx, async (inner) => {
        await put(inner, 'b');
        await serviceD(inner, fail);
      });
    const serviceA = (fail: boolean) =>
      runInTransaction(outer, async (ctx) => {
        await put(ctx, 'a');
        await serviceB(ctx, fail);
        await put(ctx, 'c');
      });

    await expect(serviceA(true)).rejects.toThrow(/D failed/);
    expect(await keys()).toEqual([]);
    await serviceA(false);
    expect(await keys()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('an outside query waits for the open transaction: it never lands in it nor reads its rows', async () => {
    await clear();
    const events: string[] = [];
    const tx = runInTransaction(ContextServer.createBasic(), async (ctx) => {
      await put(ctx, 'in-tx');
      await tick(20); // another request arrives meanwhile
      events.push('tx ends');
      throw new Error('rolled back');
    }).catch(() => {});
    await tick();
    const outside = ContextServer.createBasic();
    const seen = getRows<{ key: string }>(outside, 'SELECT key FROM settings');
    const write = put(outside, 'outside').then(() => events.push('outside write'));
    await Promise.all([tx, write]);
    expect(events).toEqual(['tx ends', 'outside write']);

    // The uncommitted row was never visible, and the rollback did not take the
    // outside write.
    expect(await seen).toEqual([]);
    expect(await keys()).toEqual(['outside']);
  });

  it('inside a transaction, a call with the outer context throws instead of hanging', async () => {
    await clear();
    const outer = ContextServer.createBasic();
    await expect(
      runInTransaction(outer, async (ctx) => {
        await put(ctx, 'kept?');
        await put(outer, 'wrong context');
      }),
    ).rejects.toThrow(/pass the transaction's context/);

    // The transaction was rolled back.
    expect(await keys()).toEqual([]);
  });

  it('work the block started that outlives the transaction may use a fresh context', async () => {
    await clear();
    let late: Promise<void> = Promise.resolve();
    await runInTransaction(ContextServer.createBasic(), async (ctx) => {
      await put(ctx, 'tx');
      late = tick(10).then(() => put(ContextServer.createBasic(), 'later'));
    });
    await late;
    expect(await keys()).toEqual(['later', 'tx']);
  });

  it('context.t follows the language; one the app does not have is English', () => {
    const hello = ['Hello', 'Bonjour', 'Hallo', 'Hola', 'こんにちは'] as const;
    expect(ContextServer.createBasic('fr').t(...hello)).toBe('Bonjour');
    expect(ContextServer.createBasic('ja').t(...hello)).toBe('こんにちは');
    expect(ContextServer.createBasic('it').t(...hello)).toBe('Hello');
    expect(ContextServer.createBasic().getCurrentLang()).toBe('en');
  });
});
