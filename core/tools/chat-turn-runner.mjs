// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// chat-turn-runner.mjs - one turn of Tweakable's OWN assistant (the chat agent,
// as the assistant panel runs it: dist/assistant.js startChat) on an app
// folder, against a REAL provider. An Electron main script (the built core
// needs Electron: safeStorage for the key store), run by app-request-probe.mjs
// for `--agent assistant`; not meant to be run by hand.
//
// Its one argument: a JSON file { appDir, request, history?, provider, model,
// out } - `history` = the conversation so far as texts, user and assistant in
// turn (app-request-probe.mjs --then). The provider's API key comes from the
// TWEAKABLE_PROBE_AI_KEY environment variable only. The core's settings + key
// store live in a throwaway folder, removed at the end. Writes to `out`: { ok,
// reply, toolCalls, requests, tokens, error }. The token counts are read from
// the provider's own responses (Gemini's usageMetadata) by wrapping fetch: the
// chat stream does not carry them.
//==============================================================================

import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const load = createRequire(import.meta.url);
const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const job = JSON.parse(fs.readFileSync(process.argv[process.argv.length - 1], 'utf8'));

/**
 * Every provider response's usage, summed over the turn's requests (one per
 * step).
 */
const usage = { requests: 0, input: 0, cacheRead: 0, output: 0 };

function recordGeminiUsage(text) {
  let last = null;
  for (const line of text.split('\n')) {
    const body = line.startsWith('data:') ? line.slice(5).trim() : line.trim();
    if (!body.startsWith('{')) continue;
    try {
      const json = JSON.parse(body);
      if (json.usageMetadata) last = json.usageMetadata;
    } catch {
      /* not a JSON line */
    }
  }
  if (!last) return;
  const cached = last.cachedContentTokenCount ?? 0;
  usage.input += (last.promptTokenCount ?? 0) - cached;
  usage.cacheRead += cached;
  usage.output += (last.candidatesTokenCount ?? 0) + (last.thoughtsTokenCount ?? 0);
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const res = await realFetch(input, init);
  const url = typeof input === 'string' ? input : (input?.url ?? String(input));
  if (url.includes('generativelanguage.googleapis.com') && /generatecontent/i.test(url)) {
    usage.requests++;
    void res
      .clone()
      .text()
      .then(recordGeminiUsage)
      .catch(() => {});
  }
  return res;
};

app.whenReady().then(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-turn-'));
  const result = { ok: false, reply: '', toolCalls: 0, requests: 0, tokens: null, error: null };
  try {
    load(path.join(dist, 'db.js')).initDb(tmp);
    const asst = load(path.join(dist, 'assistant.js'));
    asst.initAiSecrets();
    const context = load(path.join(dist, 'context-server.js')).ContextServer.createWithLang('en');
    load(path.join(dist, 'shell-config.js')).writeConfig(context, {
      aiProvider: job.provider,
      aiBilling: 'key',
      aiModel: job.model,
    });
    load(path.join(dist, 'ai-secrets.js')).writeAiKey(
      context,
      job.provider,
      process.env.TWEAKABLE_PROBE_AI_KEY ?? '',
    );

    const texts = new Map();
    let lastText = null;
    let streamError = null;
    const outcome = await new Promise((resolve) => {
      asst.startChat(context, {
        uiMessages: [...(job.history ?? []), job.request].map((text, i) => ({
          id: `m${i + 1}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          parts: [{ type: 'text', text }],
        })),
        appDir: job.appDir,
        applyMode: 'manual',
        onChunk: (c) => {
          if (c.type === 'text-delta') {
            texts.set(c.id, (texts.get(c.id) ?? '') + c.delta);
            lastText = c.id;
          } else if (c.type === 'tool-input-available') {
            result.toolCalls++;
          } else if (c.type === 'error') {
            // A provider error (e.g. 402 "credits depleted") arrives as a
            // stream chunk, not as onError - the panel shows it; here it must
            // fail the run instead of an empty "ok".
            streamError ??= c.errorText ?? 'error';
          }
        },
        onDone: () => resolve(null),
        onError: (m) => resolve(m),
      });
    });
    // Let the last response's usage be read.
    await new Promise((r) => setTimeout(r, 300));
    result.error = outcome ?? streamError;
    result.ok = result.error === null;
    result.reply = lastText ? texts.get(lastText) : '';
    result.requests = usage.requests;
    result.tokens = {
      input: usage.input,
      cacheWrite: 0,
      cacheRead: usage.cacheRead,
      output: usage.output,
    };
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  fs.writeFileSync(job.out, JSON.stringify(result, null, 2));
  app.exit(0);
});
