// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: the weekly serial check, against a STUB website.
//
// A dev core holding a Pro serial (TWEAKABLE_SERIAL, checked at once like a
// serial entered in Settings) asks the stub (TWEAKABLE_SERIAL_CHECK_URL) about
// it, with a one-time nonce + its random installation id. The stub signs its
// answers with the dev serial signing key, the way the website signs them.
// Observed through a PAID app: `unlocked-serial` while the serial counts, its
// trial once the serial is revoked.
//
//   1. "valid"                      -> Pro (unlocked-serial)
//   2. a FORGED "revoked" (another key signed it) -> refused, still Pro
//   3. a signed "revoked"           -> no Pro (the paid app runs on its trial)
//   4. the website unreachable      -> STILL no Pro: the revocation is sealed
//                                      in the store (sticky offline)
//   5. a signed "valid" (an undo)   -> Pro again
// Every check carries the same installation id (saved once) and a fresh nonce.
//==============================================================================

import { test, expect, _electron as electron } from '@playwright/test';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import {
  stageAppCopy,
  coreLaunchEnv,
  collectOutput,
  closeCore,
  killStrays,
  devKitSigningKey,
  devSerialSigningKey,
  devProSerial,
  installPaidApp,
  CORE_DIR,
  FLAGS,
} from './core-harness';
import { canonicalSerialStatusString, SERIAL_STATUS_TYPE } from '../../src/serial-status';
import { parseSerialToken } from '../../src/serial-token';

const PAID_APP = 'notes-pro';

type StubMode = 'valid' | 'forged' | 'revoked' | 'down';

interface SeenCheck {
  serial: string;
  nonce: string;
  install: string;
}

/**
 * The stub website: POST /api/serials/check, answers per `mode`, records every
 * check it gets.
 */
async function startStub(signer: { keyid: string; privateKey: crypto.KeyObject }): Promise<{
  url: string;
  setMode: (m: StubMode) => void;
  seen: SeenCheck[];
  close: () => Promise<void>;
}> {
  let mode: StubMode = 'valid';
  const seen: SeenCheck[] = [];
  const fakeKey = crypto.generateKeyPairSync('ed25519').privateKey;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/api/serials/check') {
        res.writeHead(404).end();
        return;
      }
      const body = JSON.parse(raw) as SeenCheck;
      seen.push(body);
      if (mode === 'down') {
        res.writeHead(503).end();
        return;
      }
      const sid = parseSerialToken(body.serial)?.payload.sid ?? '';
      const answer = {
        type: SERIAL_STATUS_TYPE,
        kid: signer.keyid,
        sid,
        nonce: body.nonce,
        status: mode === 'valid' ? ('valid' as const) : ('revoked' as const),
        at: Math.floor(Date.now() / 1000),
      };
      const key = mode === 'forged' ? fakeKey : signer.privateKey;
      const sig = crypto
        .sign(null, Buffer.from(canonicalSerialStatusString(answer), 'utf8'), key)
        .toString('base64');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ answer, sig }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/api/serials/check`,
    setMode: (m) => (mode = m),
    seen,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test('a revoked serial stops unlocking, stays revoked offline, and an undo brings it back', async () => {
  test.setTimeout(600_000);
  const kitSigner = devKitSigningKey();
  const serialSigner = devSerialSigningKey();
  const serial = devProSerial();
  test.skip(
    !kitSigner || !serialSigner || !serial,
    'needs the dev kit + serial signing keys (.dev-keys/ or their TWEAKABLE_* variables)',
  );
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-serial-revocation-'));
  const ud = path.join(home, 'ud');
  const stub = await startStub(serialSigner!);
  let core: Awaited<ReturnType<typeof electron.launch>> | null = null;
  try {
    const staged = stageAppCopy(home, { debug: false });
    const env = coreLaunchEnv(home, staged);
    delete env.KIT_APP_DIR;
    env.XDG_DATA_HOME = path.join(home, 'data');
    env.LOCALAPPDATA = path.join(home, 'data');
    env.TWEAKABLE_SERIAL = serial!;
    env.TWEAKABLE_SERIAL_CHECK_URL = stub.url;
    // Only the entry-time check runs during the spec (the background pass would
    // add checks of its own).
    env.TWEAKABLE_SERIAL_CHECK_DELAY_MS = String(60 * 60 * 1000);
    const { major, mainOf } = installPaidApp(home, staged, env, PAID_APP, kitSigner!);
    const line = `[license] app "${PAID_APP}" m${major}: `;

    // One launch with the stub in `mode`: the gate line it prints, after
    // exactly one more check.
    const launchWith = async (mode: StubMode, expected: string) => {
      stub.setMode(mode);
      const before = stub.seen.length;
      core = await electron.launch({
        args: [CORE_DIR, ...FLAGS, `--user-data-dir=${ud}`, `--app-dir=${mainOf(PAID_APP)}`],
        env,
        timeout: 60_000,
      });
      const out = collectOutput(core);
      expect(await out.sawMarker(`${line}${expected}`, 120_000), `${mode}: ${out.dump()}`).toBe(
        true,
      );
      expect(stub.seen.length, `${mode}: one check per launch`).toBe(before + 1);
      expect(await out.sawMarker('[app] window shown', 120_000), out.dump()).toBe(true);
      await closeCore(core);
      core = null;
      killStrays(ud);
    };

    await launchWith('valid', 'unlocked-serial');
    await launchWith('forged', 'unlocked-serial');
    await launchWith('revoked', 'trial (');
    await launchWith('down', 'trial (');
    await launchWith('valid', 'unlocked-serial');

    // What the stub saw: the whole serial, a fresh nonce each time, ONE
    // installation id throughout.
    expect(stub.seen.every((c) => c.serial === serial)).toBe(true);
    expect(new Set(stub.seen.map((c) => c.nonce)).size).toBe(stub.seen.length);
    expect(stub.seen.every((c) => /^[0-9a-f]{32}$/.test(c.nonce))).toBe(true);
    expect(new Set(stub.seen.map((c) => c.install)).size).toBe(1);
    expect(stub.seen[0].install).toMatch(/^[0-9a-f]{32}$/);
  } finally {
    if (core) await closeCore(core).catch(() => {});
    killStrays(ud);
    await stub.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
