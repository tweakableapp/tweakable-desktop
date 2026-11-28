// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// ai-turn-probe.mjs - check an AI SDK update end to end, with no real provider.
// Runs real assistant turns (startChat) + the one-shot summarizeChange through
// the BUILT core (dist/) and the installed AI SDK, against a fake Anthropic
// Messages API on loopback (TWEAKABLE_DEV_ANTHROPIC_BASE_URL, honored by an
// unpackaged core only). Turn 1: the model calls app_repro (screenshot) -> our
// tool returns a PNG -> the next request must carry it as an image -> the model
// answers. Turn 2: a history holding a provider `custom` part, which must reach
// neither the panel nor the model. Prints what the fake server received + the
// UI chunks.
// Compare its output before and after an update.
// Usage (Linux, from core/, after `npm run build`):
//   env -u ELECTRON_RUN_AS_NODE xvfb-run -a \
//     node_modules/electron/dist/electron --no-sandbox \
//     --ozone-platform=x11 tools/ai-turn-probe.mjs .
// (with no X server: drop `xvfb-run -a` and pass `--ozone-platform=headless`)
//==============================================================================

import { app } from 'electron';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

/**
 * The built core is CommonJS (dist/*.js).
 */
const load = createRequire(import.meta.url);

const coreDir = path.resolve(process.argv[process.argv.length - 1]);
const dist = path.join(coreDir, 'dist');
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}
const start = (id) => ({
  type: 'message_start',
  message: {
    id,
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 1 },
  },
});

const requests = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const json = JSON.parse(body || '{}');
    requests.push({ url: req.url, json });
    const n = requests.length;
    if (!json.stream) {
      // generateText (summarizeChange): a plain JSON message.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_t',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'Add a dark mode toggle' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 5, output_tokens: 5 },
        }),
      );
      return;
    }
    if (n === 1) {
      sse(res, [
        start('msg_1'),
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Let me look.' },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'app_repro', input: {} },
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"action":"screenshot"}' },
        },
        { type: 'content_block_stop', index: 1 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use', stop_sequence: null },
          usage: { output_tokens: 9 },
        },
        { type: 'message_stop' },
      ]);
    } else {
      sse(res, [
        start('msg_2'),
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'The page looks fine.' },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 6 },
        },
        { type: 'message_stop' },
      ]);
    }
  });
});

app.whenReady().then(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.TWEAKABLE_DEV_ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  // A blank value makes the AI SDK throw at import unless dropBlankBaseUrlEnv
  // (model-factory.ts) drops it.
  process.env.ANTHROPIC_BASE_URL = '';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-probe-'));
  const appDir = path.join(tmp, 'app');
  fs.mkdirSync(appDir);
  fs.writeFileSync(path.join(appDir, 'README.md'), 'probe app\n');
  load(path.join(dist, 'db.js')).initDb(tmp);
  const asst = load(path.join(dist, 'assistant.js'));
  asst.initAiSecrets();
  const context = load(path.join(dist, 'context-server.js')).ContextServer.createWithLang('en');
  load(path.join(dist, 'shell-config.js')).writeConfig(context, {
    aiProvider: 'anthropic',
    aiBilling: 'key',
    aiModel: 'claude-sonnet-5-5',
  });
  load(path.join(dist, 'ai-secrets.js')).writeAiKey(context, 'anthropic', 'sk-ant-probe');

  const chunks = [];
  const outcome = await new Promise((resolve) => {
    asst.startChat(context, {
      uiMessages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Is my page OK?' }] }],
      appDir,
      repro: async () => ({
        ok: true,
        text: 'Screenshot of the window.',
        png: Buffer.from(PNG_B64, 'base64'),
      }),
      onChunk: (c) => chunks.push(c),
      onDone: () => resolve('done'),
      onError: (m) => resolve(`error: ${m}`),
    });
  });
  const chunks2 = [];
  const outcome2 = await new Promise((resolve) => {
    asst.startChat(context, {
      uiMessages: [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Is my page OK?' }] },
        {
          id: 'a1',
          role: 'assistant',
          parts: [
            {
              type: 'custom',
              kind: 'anthropic.message_start',
              providerMetadata: { anthropic: { id: 'msg_1' } },
            },
            { type: 'text', text: 'The page looks fine.' },
          ],
        },
        { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'Thanks' }] },
      ],
      appDir,
      onChunk: (c) => chunks2.push(c),
      onDone: () => resolve('done'),
      onError: (m) => resolve(`error: ${m}`),
    });
  });
  const turn2Body = JSON.stringify(requests[requests.length - 1].json);
  console.log(
    'TURN2',
    JSON.stringify({
      outcome2,
      customForwarded: chunks2.filter((c) => c.type === 'custom').length,
      customInRequest: /message_start/.test(turn2Body),
      messages: requests[requests.length - 1].json.messages.length,
    }),
  );
  const title = await asst.summarizeChange(
    context,
    'Added a toggle that switches the app to dark colors.',
  );

  const second = requests.filter((r) => r.json.stream)[1]?.json;
  const toolResult = second?.messages
    ?.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .find((b) => b.type === 'tool_result');
  const first = requests[0]?.json;
  console.log(
    JSON.stringify(
      {
        outcome,
        title,
        requests: requests.length,
        paths: [...new Set(requests.map((r) => r.url))],
        firstRequest: {
          system: Array.isArray(first?.system)
            ? first.system.map((s) => (s.text || '').slice(0, 40))
            : typeof first?.system,
          tools: (first?.tools || []).map((t) => t.name),
          output_config: first?.output_config,
          thinking: first?.thinking,
        },
        toolResult: toolResult && {
          is_error: toolResult.is_error,
          content: (Array.isArray(toolResult.content)
            ? toolResult.content
            : [toolResult.content]
          ).map((b) =>
            typeof b === 'string'
              ? `string:${b.slice(0, 40)}`
              : b.type === 'image'
                ? `image:${b.source?.media_type}:${b.source?.data === PNG_B64 ? 'png-matches' : 'png-DIFFERS'}`
                : `${b.type}:${(b.text || '').slice(0, 40)}`,
          ),
        },
        customChunks: chunks.filter((c) => c.type === 'custom'),
        chunkTypes: chunks.map(
          (c) =>
            c.type +
            (c.type === 'tool-output-available' ? `(${String(c.output).slice(0, 30)})` : ''),
        ),
      },
      null,
      1,
    ),
  );
  server.close();
  app.exit(0);
});
