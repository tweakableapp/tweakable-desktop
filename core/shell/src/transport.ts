// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// transport.ts - a custom ChatTransport for @ai-sdk/svelte's Chat.
//
// The default transports POST to an HTTP endpoint; DirectChatTransport would
// run the model in the browser. Neither works here: the panel has `connect-src
// 'none'`, and the model call must stay in the main process (the sole authority
// over the AI SDK core + tools). So this transport ferries the outgoing UI
// messages over IPC to main, and turns the UI-message chunks that come back
// into the ReadableStream the Chat class expects - one run id per send, so
// concurrent/aborted runs stay distinct.
//
// Smoothing: the model (or provider) can deliver a whole paragraph in a single
// `text-delta`, which the panel then paints as one block - the stream looks
// "choppy", big parts appearing one after another. So instead of forwarding
// each delta as-is, we buffer the streamed text and reveal it a few characters
// per animation frame, for a smooth type-out. The reveal rate is ADAPTIVE -
// proportional to how much text is still waiting - so a large burst drains
// within a handful of frames and we never fall meaningfully behind the model.
// The stream's *end* time is therefore essentially unchanged; only the
// within-a-burst bunching is spread out. Non-text chunks (tool calls,
// `text-end`, ...) are queued in order behind the buffered text, so nothing
// pops ahead of the text still typing out (this is also what smooths providers
// that send the entire message as one delta followed immediately by
// `text-end`).
//==============================================================================

import type { ChatTransport, UIMessage, UIMessageChunk } from 'ai';

/**
 * a text backlog drains toward empty over ~this many frames
 */
const DRAIN_FRAMES = 6;
/**
 * ...but always reveal at least this, so small buffers keep moving
 */
const MIN_CHARS_PER_FRAME = 3;

type TextDeltaChunk = Extract<UIMessageChunk, { type: 'text-delta' }>;

/**
 * A text run being typed out, or a non-text chunk (tool call, text-end, ...)
 * awaiting its turn.
 */
type Queued =
  | {
      kind: 'text';
      id: string;
      text: string;
      providerMetadata?: TextDeltaChunk['providerMetadata'];
    }
  | { kind: 'chunk'; chunk: UIMessageChunk };

export class IpcChatTransport implements ChatTransport<UIMessage> {
  /**
   * The panel supplies the active conversation id (for staging this run's
   * attachments into that conversation's folder). Read lazily so it always
   * reflects the current conversation.
   */
  constructor(private getConversationId: () => string | undefined = () => undefined) {}

  sendMessages(
    options: Parameters<ChatTransport<UIMessage>['sendMessages']>[0],
  ): Promise<ReadableStream<UIMessageChunk>> {
    const { messages, abortSignal } = options;
    const runId = crypto.randomUUID();
    const conversationId = this.getConversationId();

    let off = () => {};
    let raf = 0;
    const stopAll = () => {
      off();
      off = () => {};
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    };

    const stream = new ReadableStream<UIMessageChunk>({
      start(controller) {
        const queue: Queued[] = [];
        let ended = false; // upstream signalled done; close once the queue empties
        let killed = false; // controller errored/cancelled; stop enqueuing

        const pump = () => {
          raf = 0;
          if (killed) return;
          while (queue.length) {
            const head = queue[0];
            // Non-text chunks flow straight through (ordering preserved behind
            // pending text).
            if (head.kind === 'chunk') {
              controller.enqueue(head.chunk);
              queue.shift();
              continue;
            }
            // Reveal a share of the buffered text - more waiting means a bigger
            // bite, so a burst catches up fast; the floor keeps a
            // nearly-drained buffer moving.
            const n = Math.max(MIN_CHARS_PER_FRAME, Math.ceil(head.text.length / DRAIN_FRAMES));
            const out: TextDeltaChunk = {
              type: 'text-delta',
              id: head.id,
              delta: head.text.slice(0, n),
              providerMetadata: head.providerMetadata,
            };
            controller.enqueue(out);
            head.text = head.text.slice(n);
            if (!head.text) queue.shift();
            break; // one text reveal per frame
          }
          if (queue.length) raf = requestAnimationFrame(pump);
          else if (ended) controller.close();
        };
        const schedule = () => {
          if (!raf && !killed) raf = requestAnimationFrame(pump);
        };

        off = window.assistant.onChunk((msg) => {
          if (msg.runId !== runId) return;
          if (msg.error) {
            killed = true;
            stopAll();
            controller.error(new Error(msg.error));
            return;
          }
          if (msg.done) {
            off();
            off = () => {};
            ended = true;
            if (queue.length) schedule();
            else controller.close();
            return;
          }
          const chunk = msg.chunk as UIMessageChunk;
          if (chunk.type === 'text-delta') {
            const tail = queue.length ? queue[queue.length - 1] : undefined;
            if (tail && tail.kind === 'text' && tail.id === chunk.id) {
              tail.text += chunk.delta;
              tail.providerMetadata = chunk.providerMetadata ?? tail.providerMetadata;
            } else {
              queue.push({
                kind: 'text',
                id: chunk.id,
                text: chunk.delta,
                providerMetadata: chunk.providerMetadata,
              });
            }
            schedule();
            return;
          }
          queue.push({ kind: 'chunk', chunk });
          schedule();
        });
        abortSignal?.addEventListener('abort', () => window.assistant.abort(runId));
        // messages are Svelte reactive proxies; a proxy can't cross the
        // contextBridge / IPC structured-clone boundary ("An object could not
        // be cloned"). Send a plain JSON copy - the same shape the AI SDK's
        // HTTP transport serializes.
        window.assistant.startChat(runId, JSON.parse(JSON.stringify(messages)), conversationId);
      },
      cancel() {
        stopAll();
      },
    });

    return Promise.resolve(stream);
  }

  /**
   * No server-side stream to resume to - each run lives only for its IPC
   * lifetime.
   */
  reconnectToStream(): Promise<ReadableStream<UIMessageChunk> | null> {
    return Promise.resolve(null);
  }
}
