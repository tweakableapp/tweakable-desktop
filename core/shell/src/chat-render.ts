// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// chat-render.ts - what the chat shows of a conversation: a message's parts as
// render items (text, an image, a file chip, a tool chip with its label), the
// assistant's Markdown subset as safe HTML, the error line, the apply / discard
// / restore notices, and the plain-text copy of a conversation. Plus the
// conversation's save / load helpers (title, attachment bytes stripped, unique
// ids). Pure (the panel's Context comes in), so it is unit-tested.
//==============================================================================

import type { UIMessage } from 'ai';
import type { AssistantPublicConfig } from '../../src/shell-bridge';
import type { Translate } from './context.svelte';

type TechLevel = AssistantPublicConfig['techLevel'];

export type RenderItem =
  | { kind: 'text'; text: string }
  | { kind: 'image'; url: string; name: string }
  | { kind: 'file'; name: string }
  | { kind: 'tool'; id: string; name: string; state: string; label: string; detail: string };

/**
 * A conversation log notice (a user-role message the assistant reads next
 * turn), shown as a centered line.
 */
export type AppEventMeta = {
  appEvent?: 'applied' | 'discarded' | 'restored' | 'stopped';
  title?: string;
  restarted?: 'identity' | 'code';
};

export function isToolPart(type: string): boolean {
  return type === 'dynamic-tool' || type.startsWith('tool-');
}

export const toolRunning = (state: string): boolean =>
  state !== 'output-available' && state !== 'output-error';

export function toolIcon(state: string): string {
  if (state === 'output-available') return '✓';
  if (state === 'output-error') return '✕';
  return '↻';
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * The model emits Markdown by convention; the AI SDK carries it as raw text in
 * `text` parts and ships NO renderer - presentation is the app's job. Rather
 * than a full Markdown library, this is a small, safe subset: escape everything
 * first, protect code, then apply inline emphasis. Whitespace is preserved by
 * .a-text's pre-wrap, so we stay line-based and emit no block elements except
 * <pre> for fenced code. Used for the assistant's text and the chat's error
 * line (ChatMessages.svelte), never for user text.
 */
export function renderMarkdown(src: string): string {
  const codes: string[] = [];
  // Protect fenced ``` blocks first so their contents aren't formatted or
  // re-escaped (each one held as a private-use placeholder, a character
  // ordinary text never holds; NUL, the usual pick, trips no-control-regex).
  let text = src.replace(/```[^\n]*\n?([\s\S]*?)```/g, (_m, c: string) => {
    codes.push(`<pre class="a-md-pre"><code>${escapeHtml(c.replace(/\n$/, ''))}</code></pre>`);
    return `\uE000${codes.length - 1}\uE000`;
  });
  text = escapeHtml(text);
  // Inline `code` (content already escaped by the step above).
  text = text.replace(/`([^`\n]+)`/g, (_m, c: string) => `<code class="a-md-code">${c}</code>`);
  // Bold before italic, so `**` is not consumed by the single-`*` rule.
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  // Fallback: a line that OPENS bold but never closes it (a common model
  // glitch, e.g. "**What I can do:") would otherwise show a literal `**`. Bold
  // it to end of line.
  // Only triggers at the start of a line, so mid-text `**` is left alone.
  text = text.replace(/^([ \t]*)\*\*(?!\*)([^\n]+?)\*{0,2}[ \t]*$/gm, '$1<strong>$2</strong>');
  // Line-based: ATX headings become a bold line; `-`/`*` bullets get a bullet
  // glyph.
  text = text
    .split('\n')
    .map((line) => {
      const h = line.match(/^\s{0,3}#{1,6}\s+(.*)$/);
      if (h) return `<strong>${h[1]}</strong>`;
      const b = line.match(/^(\s*)[-*]\s+(.*)$/);
      if (b) return `${b[1]}• ${b[2]}`;
      return line;
    })
    .join('\n');
  // Restore protected code blocks.
  return text.replace(/\uE000(\d+)\uE000/g, (_m, i: string) => codes[Number(i)]);
}

/**
 * The chat error, cleaned for display. The core already extracts a readable
 * message (error-text.ts), but if some path still yields an empty or "[object
 * Object]" message (a wrapped error nothing could unpack), show a sensible
 * fallback instead of leaking that placeholder to the user.
 */
export function displayError(context: Translate, err: Error): string {
  const m = (err?.message ?? '').trim();
  if (!m || m === '[object Object]') {
    return context.t(
      'The request failed. Please try again.',
      'La requête a échoué. Veuillez réessayer.',
    );
  }
  return m;
}

/**
 * Best-effort text of a tool result (our tools return a string; be defensive).
 */
export function asText(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

/**
 * Join a command + args into a readable line, e.g. `grep -rn TODO src`. Long
 * args are left intact - the label wraps, and the full output is one click away
 * in the details.
 */
export function runLine(input: Record<string, unknown>): string {
  const cmd = typeof input.command === 'string' ? input.command : '';
  const args = Array.isArray(input.args) ? input.args.map((a) => String(a)) : [];
  return [cmd, ...args].join(' ').trim();
}

function toolVerbs(context: Translate): Record<string, string> {
  return {
    list_files: context.t('Listing files', 'Liste des fichiers'),
    read_file: context.t('Reading', 'Lecture'),
    search: context.t('Searching', 'Recherche'),
    write_file: context.t('Writing', 'Écriture'),
    edit_file: context.t('Editing', 'Modification'),
    delete_file: context.t('Deleting', 'Suppression'),
    read_app_log: context.t("Reading the app's log", "Lecture du journal de l'application"),
    app_repro: context.t('Trying a copy of the app', "Essai d'une copie de l'application"),
  };
}

export function toolLabel(
  context: Translate,
  name: string,
  input: Record<string, unknown>,
): string {
  if (name === 'run') {
    const line = runLine(input);
    return line ? `${context.t('Run', 'Exécuter')}: ${line}` : context.t('Run', 'Exécuter');
  }
  const verb = toolVerbs(context)[name] ?? name;
  // search shows its pattern (e.g. `Searching: Globe`), which is far more
  // telling than a path.
  if (name === 'search') {
    const pattern = typeof input.pattern === 'string' ? input.pattern : '';
    return pattern ? `${verb}: ${pattern}` : verb;
  }
  // app_repro has no path; its action (start, screenshot, click...) says what
  // it does.
  if (name === 'app_repro') {
    const action = typeof input.action === 'string' ? input.action : '';
    return action ? `${verb}: ${action}` : verb;
  }
  const rawPath = typeof input.path === 'string' ? input.path : '';
  // "." is the app root - reads cleaner as just the verb than "Listing files
  // .".
  const path = rawPath && rawPath !== '.' ? rawPath : '';
  return path ? `${verb} ${path}` : verb;
}

/**
 * Non-technical level: a tool chip says what the assistant is doing in plain
 * words ("Looking at the app"), never a path or a command, and has no
 * raw-output expander. A run of consecutive chips that read the same collapses
 * into one (ten "Looking at the app" in a row is noise), showing the latest
 * call's state.
 */
function plainToolLabels(context: Translate): Record<string, string> {
  return {
    list_files: context.t('Looking at the app', "Examen de l'application"),
    read_file: context.t('Looking at the app', "Examen de l'application"),
    search: context.t('Looking at the app', "Examen de l'application"),
    write_file: context.t('Making a change', 'Modification en cours'),
    edit_file: context.t('Making a change', 'Modification en cours'),
    delete_file: context.t('Removing a part of the app', "Suppression d'un élément"),
    run: context.t('Working behind the scenes', 'Travail en coulisses'),
    web_fetch: context.t('Reading a web page', "Lecture d'une page web"),
    save_upload: context.t('Adding your file to the app', "Ajout de votre fichier à l'application"),
    read_app_log: context.t('Looking at the app', "Examen de l'application"),
    app_repro: context.t('Trying the app in a copy', "Essai de l'application dans une copie"),
  };
}

export function plainToolItems(context: Translate, items: RenderItem[]): RenderItem[] {
  const labels = plainToolLabels(context);
  const out: RenderItem[] = [];
  for (const item of items) {
    if (item.kind !== 'tool') {
      out.push(item);
      continue;
    }
    const label = labels[item.name] ?? context.t('Working', 'Travail en cours');
    const prev = out[out.length - 1];
    if (prev?.kind === 'tool' && prev.label === label) {
      out[out.length - 1] = { ...prev, state: item.state };
    } else {
      out.push({ ...item, label, detail: '' });
    }
  }
  return out;
}

export function partsOf(
  context: Translate,
  message: UIMessage,
  techLevel: TechLevel,
): RenderItem[] {
  const items: RenderItem[] = [];
  for (const p of message.parts) {
    if (p.type === 'text') {
      items.push({ kind: 'text', text: (p as { text: string }).text });
    } else if (p.type === 'file') {
      // A file the user attached. Images get an inline preview; any other file
      // shows as a named chip (the agent can save it into the app with
      // save_upload).
      const fp = p as { mediaType?: string; url?: string; filename?: string };
      if ((fp.mediaType ?? '').startsWith('image/') && fp.url) {
        items.push({ kind: 'image', url: fp.url, name: fp.filename ?? '' });
      } else {
        items.push({
          kind: 'file',
          name: fp.filename || context.t('attached file', 'fichier joint'),
        });
      }
    } else if (isToolPart(p.type)) {
      const tp = p as {
        type: string;
        toolName?: string;
        toolCallId?: string;
        state?: string;
        input?: unknown;
        output?: unknown;
        errorText?: string;
      };
      const name = tp.toolName ?? tp.type.slice('tool-'.length);
      const input = (tp.input ?? {}) as Record<string, unknown>;
      const state = tp.state ?? '';
      // What the expander shows: the result once the call finished, else
      // nothing yet.
      const detail =
        state === 'output-available'
          ? asText(tp.output)
          : state === 'output-error'
            ? asText(tp.errorText)
            : '';
      items.push({
        kind: 'tool',
        id: tp.toolCallId ?? `${message.id}:${items.length}`,
        name,
        state,
        label: toolLabel(context, name, input),
        detail,
      });
    }
  }
  return techLevel === 'beginner' ? plainToolItems(context, items) : items;
}

/**
 * The "applied" notice, saying so when the app had to RESTART to take the
 * change (a new name / icon is read once at startup; main-process code too) -
 * so a window closing and reopening is never a surprise.
 */
export function appliedEventText(
  context: Translate,
  restarted: 'identity' | 'code' | undefined,
): string {
  if (restarted === 'identity')
    return context.t(
      'You applied the pending changes - the app restarted to show its new name or icon',
      "Vous avez appliqué les changements en attente - l'application a redémarré pour afficher son nouveau nom ou sa nouvelle icône",
    );
  if (restarted === 'code')
    return context.t(
      'You applied the pending changes - the app restarted to load them',
      "Vous avez appliqué les changements en attente - l'application a redémarré pour les charger",
    );
  return context.t(
    'You applied the pending changes',
    'Vous avez appliqué les changements en attente',
  );
}

/**
 * Serialize the whole conversation to plain text, mirroring what is on screen:
 * each message as a "You:" / "Assistant:" block, its text kept as-is (assistant
 * text is the original Markdown), with attachments and tool calls noted as
 * bracketed lines. Apply/Discard notices copy as their on-screen wording. Tool
 * OUTPUT is left out - this is the readable transcript, not the full tool logs.
 * Reuses partsOf so the copy tracks the rendering.
 */
export function conversationToText(
  context: Translate,
  messages: UIMessage[],
  techLevel: TechLevel,
): string {
  const blocks: string[] = [];
  for (const message of messages) {
    const meta = message.metadata as AppEventMeta | undefined;
    const appEvent = meta?.appEvent;
    // A notice copies as its on-screen line only, never as the "[System] ..."
    // text the assistant reads.
    if (appEvent) {
      blocks.push(
        appEvent === 'stopped'
          ? context.t('You stopped the assistant', "Vous avez arrêté l'assistant")
          : appEvent === 'restored'
            ? context.t(
                'You restored an earlier version',
                'Vous avez restauré une version antérieure',
              ) + (meta?.title ? `: ${meta.title}` : '')
            : appEvent === 'discarded'
              ? context.t(
                  'You discarded the pending changes',
                  'Vous avez annulé les changements en attente',
                )
              : appliedEventText(context, meta?.restarted),
      );
      continue;
    }
    const role =
      message.role === 'user' ? context.t('You', 'Vous') : context.t('Assistant', 'Assistant');
    const lines: string[] = [];
    for (const item of partsOf(context, message, techLevel)) {
      if (item.kind === 'text') {
        if (item.text.trim()) lines.push(item.text.trim());
      } else if (item.kind === 'image') {
        lines.push(`[${context.t('image', 'image')}${item.name ? `: ${item.name}` : ''}]`);
      } else if (item.kind === 'file') {
        lines.push(`[${item.name}]`);
      } else if (item.kind === 'tool') {
        lines.push(`[${item.label}]`);
      }
    }
    if (lines.length === 0) continue;
    blocks.push(`${role}:\n${lines.join('\n')}`);
  }
  return blocks.join('\n\n');
}

/**
 * Where the last exchange starts: the last message the user actually typed
 * (apply / discard / restore / stop notices are user-role messages too, so they
 * are skipped). -1 = none yet.
 */
export function lastExchangeIndex(messages: UIMessage[]): number {
  return messages.findLastIndex(
    (m) => m.role === 'user' && !(m.metadata as AppEventMeta | undefined)?.appEvent,
  );
}

/**
 * A short title from the first user message.
 */
export function titleFrom(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 48 ? `${t.slice(0, 48)}…` : t;
}

/**
 * Strip attachment BYTES (data: URLs) before persisting - the files live on
 * disk under the conversation's folder; the DB keeps only a reference
 * (type/mediaType/filename).
 */
export function stripAttachments(messages: unknown[]): unknown[] {
  return messages.map((m) => {
    const msg = m as { parts?: unknown[] };
    if (!msg || !Array.isArray(msg.parts)) return m;
    const parts = msg.parts.map((p) => {
      const part = p as { type?: string; url?: string };
      if (part?.type === 'file' && typeof part.url === 'string' && part.url.startsWith('data:')) {
        return { ...part, url: '' };
      }
      return p;
    });
    return { ...msg, parts };
  });
}

/**
 * A stored conversation is data read from disk and may carry duplicate message
 * ids. The message list is keyed by id, and a duplicate key throws inside
 * Svelte's flush, so without this the conversation could not open. Re-id later
 * duplicates, keep every message.
 */
export function withUniqueMessageIds(messages: unknown[]): unknown[] {
  const seen = new Set<string>();
  return messages.map((m) => {
    const msg = m as { id?: unknown };
    if (!msg || typeof msg.id !== 'string') return m;
    let id = msg.id;
    for (let n = 2; seen.has(id); n += 1) id = `${msg.id}-${n}`;
    seen.add(id);
    return id === msg.id ? m : { ...msg, id };
  });
}
