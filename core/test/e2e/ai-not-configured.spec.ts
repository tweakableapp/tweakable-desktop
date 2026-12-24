// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: a fresh install with no AI. The panel must not leave a
// beginner with an error on their first message: it opens on the "Connect an
// AI" screen (shell ConnectAi.svelte) - up to five paths in a fixed order,
// the free one fitting this computer - and a key path saves the key only once
// a real call worked (assistant.ts connectWithKey). "Not now" falls back to
// the setup banner, which can reopen the screen ("Guided setup") or open
// Settings > AI.
//
// The core-launch harness boots with an isolated, throwaway HOME (no core.db,
// no saved key, no ~/.claude credentials), so nothing AI was ever chosen. A DEV
// core sends the API-key Anthropic calls to TWEAKABLE_DEV_ANTHROPIC_BASE_URL: a
// local fake that refuses one key and answers another, so the key test runs
// with no network. The assistant runs in the CORE process as a WebContentsView
// the _electron connection surfaces directly (assistantPage); at boot it is
// only WARMED off-window, so the test first summons it the way a user does -
// the app's assistant button, over a CDP second connection. Once connected, the
// first message meets a short 429 the core waits out (src/rate-limit-wait.ts).
//==============================================================================

import { test, expect, type ElectronApplication, type Browser, type Page } from '@playwright/test';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  collectOutput,
  assistantPage,
  killStrays,
  freePort,
  connectAppPage,
  visibleWindowCount,
  poll,
  closeCore,
} from './core-harness';
import { currentAntigravityPlatform } from '../../src/antigravity';
import { currentVibePlatform } from '../../src/vibe';
import { currentCodexPlatform } from '../../src/codex';

type Bridge = {
  assistant: {
    checkAiReady: () => Promise<{ ready: boolean }>;
    getConfig: () => Promise<{ aiChosen: boolean; provider: string; billing: string }>;
  };
};

const GOOD_KEY = 'sk-ant-e2e-good';

const AFTER_WAIT = 'Hello after the wait.';

/**
 * Anthropic's Messages API, faked: the good key gets a one-word answer, any
 * other a 401. A streamed call (the chat) is first refused with a 429 that
 * names its wait ONLY in the message text, the way Google's free tier does
 * ("Please retry in 2s", no Retry-After header), then answered over SSE.
 */
function startFakeAnthropic(): Promise<{
  url: string;
  keys: string[];
  streamed: () => number;
  close: () => void;
}> {
  const keys: string[] = [];
  let streamed = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const key = String(req.headers['x-api-key'] ?? '');
      keys.push(key);
      const stream = (JSON.parse(body || '{}') as { stream?: boolean }).stream === true;
      if (key === GOOD_KEY && stream) {
        streamed++;
        if (streamed === 1) {
          res.statusCode = 429;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'rate_limit_error',
                message: 'Free tier input tokens per minute exceeded. Please retry in 2s.',
              },
            }),
          );
          return;
        }
        res.setHeader('content-type', 'text/event-stream');
        const ev = (type: string, data: Record<string, unknown>) =>
          res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        ev('message_start', {
          message: {
            id: 'msg_s',
            type: 'message',
            role: 'assistant',
            model: 'fake',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        });
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: AFTER_WAIT } });
        ev('content_block_stop', { index: 0 });
        ev('message_delta', {
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 1 },
        });
        ev('message_stop', {});
        res.end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (key !== GOOD_KEY) {
        res.statusCode = 401;
        res.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'authentication_error', message: 'invalid x-api-key' },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: 'msg_e2e',
          type: 'message',
          role: 'assistant',
          model: 'fake',
          content: [{ type: 'text', text: 'OK' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        keys,
        streamed: () => streamed,
        close: () => server.close(),
      });
    });
  });
}

const ready = (a: Page) =>
  a.evaluate(() => (window as unknown as Bridge).assistant.checkAiReady().then((r) => r.ready));
const config = (a: Page) => a.evaluate(() => (window as unknown as Bridge).assistant.getConfig());

test('ai guard: a fresh install opens on "Connect an AI", and a working key connects', async () => {
  test.setTimeout(150_000);
  const fake = await startFakeAnthropic();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-ai-guard-e2e-'));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { TWEAKABLE_DEV_ANTHROPIC_BASE_URL: fake.url },
  });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;

  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const a = await assistantPage(app);

    // A fresh install: nothing chosen, nothing usable.
    expect(await ready(a), 'a fresh install is not ready' + dump()).toBe(false);
    expect((await config(a)).aiChosen).toBe(false);

    // The screen replaces the empty chat (and the bare banner).
    const screen = a.locator('section.cx');
    await expect(screen, 'the Connect an AI screen shows by itself').toBeVisible({
      timeout: 15_000,
    });
    await expect(screen.getByRole('heading', { name: 'Connect an AI' })).toBeVisible();
    await expect(a.locator('.a-body')).toBeHidden();
    await expect(a.locator('.a-setup[role="alert"]')).toHaveCount(0);

    // Up to six paths, in order: the recommended Claude subscription (the
    // Claude Code terminal, a free trial on a fresh install - its end is
    // claude-code-trial.spec.ts), a Claude key, a Grok subscription (the Grok
    // Build terminal, offered on all three OSes - no Pro), a Google account
    // (the Antigravity terminal, where the core offers it: antigravity.ts
    // currentAntigravityPlatform), a Mistral account (the Mistral Vibe
    // terminal, where the core offers it: vibe.ts currentVibePlatform), the
    // free start - a ChatGPT account where the
    // core offers Codex (codex.ts currentCodexPlatform); where it does not
    // (Windows) that Google account IS the free start, one card tagged Free
    // (else a free Gemini key).
    const codex = !!currentCodexPlatform();
    const google = !!currentAntigravityPlatform();
    const googleCard = google && codex;
    const vibe = !!currentVibePlatform();
    const cards = screen.locator('button.cx-card');
    await expect(cards).toHaveCount(4 + (googleCard ? 1 : 0) + (vibe ? 1 : 0));
    await expect(cards.nth(0)).toContainText('A Claude subscription');
    await expect(cards.nth(0)).toContainText('Recommended');
    await expect(cards.nth(0)).toContainText('Free 14-day trial');
    await expect(cards.nth(0)).not.toContainText('Needs Pro');
    await expect(cards.nth(1)).toContainText('A Claude API key');
    await expect(cards.nth(2)).toContainText('A Grok subscription');
    await expect(cards.nth(2)).toContainText('No Pro needed');
    if (googleCard) {
      await expect(cards.nth(3)).toContainText('A Google account');
      await expect(cards.nth(3)).toContainText('No Pro needed');
      await expect(cards.nth(3)).toContainText('Free with any Google account');
    }
    if (vibe) {
      const mistral = cards.nth(googleCard ? 4 : 3);
      await expect(mistral).toContainText('A Mistral account');
      await expect(mistral).toContainText('No Pro needed');
      await expect(mistral).toContainText('Free with any Mistral account');
    }
    await expect(cards.last()).toContainText('Free');
    await expect(cards.last()).toContainText(
      codex ? 'A free ChatGPT account' : google ? 'A Google account' : 'A free Google Gemini key',
    );
    if (!codex && google) {
      await expect(cards.last()).toContainText('Free with any Google account');
      await expect(cards.last()).not.toContainText('No Pro needed');
    }

    // The subscription path: its trial, then the terminal or a Claude plan.
    await cards.nth(0).click();
    await expect(cards.nth(0)).toHaveAttribute('aria-expanded', 'true');
    await expect(screen).toContainText('Free for 14 days on this computer');
    await expect(screen.getByRole('button', { name: 'Use my Claude subscription' })).toBeVisible();
    await expect(screen.getByRole('button', { name: 'Get a Claude plan' })).toBeVisible();
    await expect(screen.getByRole('button', { name: 'Get Tweakable Pro' })).toHaveCount(0);
    // One path open at a time: the Grok one closes it (its own button picks
    // the terminal - grok-terminal.spec.ts).
    await cards.nth(2).click();
    await expect(cards.nth(0)).toHaveAttribute('aria-expanded', 'false');
    await expect(screen.getByRole('button', { name: 'Use my Grok subscription' })).toBeVisible();
    if (google) {
      // The Google account path names Antigravity and the pasted code; its
      // button picks the terminal.
      await (googleCard ? cards.nth(3) : cards.last()).click();
      await expect(cards.nth(2)).toHaveAttribute('aria-expanded', 'false');
      await expect(screen).toContainText('paste a code from your browser');
      await expect(screen.getByRole('button', { name: 'Use my Google account' })).toBeVisible();
    }

    // "Not now": the setup banner takes over, and its "Guided setup" brings the
    // screen back.
    await screen.getByRole('button', { name: 'Not now' }).click();
    await expect(screen).toBeHidden();
    const banner = a.locator('.a-setup[role="alert"]');
    await expect(banner).toContainText(/configure the ai/i);
    // Its first button opens Settings > AI, whose nav entry carries the only
    // warning icon.
    await banner.getByRole('button', { name: 'Configure the AI' }).click();
    await expect(a.locator('.a-settings')).toBeVisible();
    const navAi = a.locator('.a-set-nav-item', { hasText: /^AI$/ });
    await expect(navAi).toHaveClass(/needs-setup/);
    await expect(a.locator('.a-set-nav-item.needs-setup')).toHaveCount(1);
    await a.getByRole('button', { name: 'Close settings' }).click();
    await banner.getByRole('button', { name: 'Guided setup' }).click();
    await expect(screen).toBeVisible();

    // The Claude key path: a refused key is said plainly and saves nothing.
    await cards.nth(1).click();
    const keyField = screen.getByLabel('Claude API key');
    await keyField.fill('sk-ant-e2e-typo');
    await screen.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(screen.locator('.cx-error')).toContainText('The AI service refused this key', {
      timeout: 30_000,
    });
    expect(await ready(a)).toBe(false);
    expect((await config(a)).aiChosen, 'a refused key saves nothing').toBe(false);

    // A working key connects: tested first (the fake saw it), then saved - the
    // screen goes away and the panel asks its first-run question.
    await keyField.fill(GOOD_KEY);
    await screen.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(screen).toBeHidden({ timeout: 30_000 });
    expect(fake.keys).toContain(GOOD_KEY);
    expect(await ready(a), 'the saved key makes the AI ready' + dump()).toBe(true);
    expect(await config(a)).toMatchObject({
      aiChosen: true,
      provider: 'anthropic',
      billing: 'key',
    });
    await expect(a.locator('.a-body')).toBeVisible();
    await expect(a.locator('.a-setup-info')).toContainText('How comfortable are you with code?');

    // The first message hits the AI service's short usage limit (a free plan's
    // per-minute cap): the core waits the time named in the error
    // (src/rate-limit-wait.ts) with a visible countdown, then carries on - no
    // "Failed after 3 attempts".
    const composer = a.locator('textarea.a-composebox');
    await composer.fill('Hello');
    await composer.press('Enter');
    await expect(a.locator('.a-rate-wait')).toContainText(
      /Usage limit reached.*continuing in \ds/,
      {
        timeout: 30_000,
      },
    );
    await expect(a.getByText(AFTER_WAIT)).toBeVisible({ timeout: 30_000 });
    await expect(a.locator('.a-rate-wait')).toHaveCount(0);
    await expect(a.locator('.a-error')).toHaveCount(0);
    expect(fake.streamed(), 'one refused call, one retry after the wait').toBe(2);
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
    fake.close();
  }
});
