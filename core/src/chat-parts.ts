// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// chat-parts.ts - the conversation's UI message parts, as the assistant hands
// them to the model.
// Electron-free (unit-tested under node --test).
//==============================================================================

import type { UIMessage } from 'ai';

/**
 * AI SDK 7 streams a provider's own per-step metadata as a `custom` part
 * (Anthropic: `anthropic.message_start`) and sends it back to the model on the
 * next turn. We use none of it, and a provider that does not know the part
 * refuses the whole request (Mistral: "Unsupported content type in assistant
 * message: custom") - after a switch of provider in the middle of a
 * conversation. So the panel never gets one (a conversation stores none), and
 * any already in a history are dropped before the model sees it.
 */
export function withoutCustomParts(messages: UIMessage[]): UIMessage[] {
  return messages.map((m) =>
    m.parts.some((p) => p.type === 'custom')
      ? { ...m, parts: m.parts.filter((p) => p.type !== 'custom') }
      : m,
  );
}
