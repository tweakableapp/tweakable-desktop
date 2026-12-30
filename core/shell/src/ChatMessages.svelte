<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  The conversation: the messages (the user's text and attachments, the
  assistant's Markdown and tool chips, the apply / discard / restore / stop
  notices), the "thinking" pill (with the usage-limit countdown), the "done"
  tick, the type-check link, the chat's "Git: ..." link, the error line, and the
  log's stick-to-bottom. Plus the right-click menu (copy the conversation or the
  last exchange), its "copied" bubble, and the image preview. App owns the chat
  and the state its flows write (the pills, the tick); this draws them.
-->
<script module lang="ts">
  /**
   * The chat's "Run type check" link, tied to ONE conversation. 'offer' = the
   * clickable link; 'running' = executing; 'ok' = a "Types OK" chip; 'none' =
   * there was nothing to check (the app declares no check/lint script) - shown
   * so a click never just vanishes with no result; 'error' = the check itself
   * could not run (its deps or runtime are missing, or an IPC/core error).
   */
  export type CheckPill = { convId: string; state: 'offer' | 'running' | 'ok' | 'none' | 'error' };
  /**
   * The chat's "Git: ..." link. 'done' = the result note after a commit started
   * from it. convId null = a new chat not saved yet.
   */
  export type GitOffer = {
    convId: string | null;
    state: 'offer' | 'done';
    text: string;
    /**
     * something to commit
     */
    commit: boolean;
    /**
     * changes in the folder this app doesn't have yet
     */
    import: boolean;
  };
</script>

<script lang="ts">
  import type { Chat } from '@ai-sdk/svelte';
  import { createToaster } from '@yusufceng1z/ding';
  import type { UIMessage } from 'ai';
  import { getAssistantContext } from './context.svelte';
  import { GLYPH_PATH, gitLogo } from './icons.svelte';
  import {
    appEventText,
    conversationToText,
    displayError,
    isToolPart,
    lastExchangeIndex,
    partsOf,
    renderMarkdown,
    toolIcon,
    toolRunning,
  } from './chat-render';
  import type { AppEventMeta } from './chat-render';
  import type { AssistantPublicConfig } from '../../src/shell-bridge';
  import Toaster from './Toaster.svelte';

  let {
    chat,
    off,
    techLevel,
    conversationId,
    checkPill,
    gitOffer,
    doneTick,
    doneTickOn,
    cleanupBusy,
    rateWaitUntil,
    rateWaitSeconds,
    onruncheck,
    ongit,
  }: {
    chat: Chat<UIMessage>;
    /**
     * The terminal agent or the "Connect an AI" screen covers the chat: it
     * steps aside (kept mounted).
     */
    off: boolean;
    techLevel: AssistantPublicConfig['techLevel'];
    /**
     * The conversation on screen (null = a new chat not saved yet): the pills
     * show only for theirs.
     */
    conversationId: string | null;
    checkPill: CheckPill | null;
    gitOffer: GitOffer | null;
    /**
     * The "done" tick: mounted once shown (its space stays reserved), faded in
     * / out by App's flashDoneTick.
     */
    doneTick: boolean;
    doneTickOn: boolean;
    /**
     * "Clean up the code" runs the core's checks before its message is sent:
     * the thinking pill covers it.
     */
    cleanupBusy: boolean;
    /**
     * Waiting out the AI service's usage limit (0 = not), and the seconds left.
     */
    rateWaitUntil: number;
    rateWaitSeconds: number;
    onruncheck: () => void;
    ongit: () => void;
  } = $props();

  const context = getAssistantContext();

  /**
   * A full-size image preview (a lightbox), opened by clicking an image chip in
   * the chat.
   * Null = closed. Clicking the overlay or pressing Escape closes it.
   */
  let imagePreview = $state<{ url: string; name: string } | null>(null);

  function openImagePreview(url: string, name: string) {
    imagePreview = { url, name };
  }

  function closeImagePreview() {
    imagePreview = null;
  }

  /**
   * Right-click "Copy conversation" / "Copy last exchange only": a tiny custom
   * context menu over the message area (the panel draws all its own chrome, so
   * there is no native menu to extend).
   * Positioned at the cursor and clamped to stay on screen. Null = closed.
   */
  let convMenu = $state<{ x: number; y: number } | null>(null);
  const CTX_MENU_W = 210;
  const CTX_MENU_H = 80;

  function openConvMenu(e: MouseEvent) {
    e.preventDefault();
    // Nothing to copy from an empty chat - just suppress the (empty) default
    // menu.
    if (chat.messages.length === 0) {
      convMenu = null;
      return;
    }
    convMenu = {
      x: Math.min(e.clientX, window.innerWidth - CTX_MENU_W - 8),
      y: Math.min(e.clientY, window.innerHeight - CTX_MENU_H - 8),
    };
  }

  function closeConvMenu() {
    convMenu = null;
  }

  /**
   * Where the last exchange starts (the "Copy the last exchange" entry); -1 =
   * none yet.
   */
  const lastExchangeStart = $derived(lastExchangeIndex(chat.messages));

  /**
   * A brief "Copied" confirmation toast, shown after a copy (Toaster.svelte,
   * near the bottom of the chat).
   */
  const copiedToasts = createToaster();

  function copyConversation() {
    void copyToClipboard(conversationToText(context, chat.messages, techLevel), context.t(
      'Conversation copied',
      'Conversation copiée',
      'Unterhaltung kopiert',
      'Conversación copiada',
      '会話をコピーしました',
    ));
  }

  /**
   * Copy only the last exchange: the user's last input and everything after it
   * (the assistant's response, plus any notice that followed it, e.g. "You
   * stopped the assistant").
   */
  function copyLastExchange() {
    if (lastExchangeStart < 0) return closeConvMenu();
    void copyToClipboard(
      conversationToText(context, chat.messages.slice(lastExchangeStart), techLevel),
      context.t('Last exchange copied', 'Dernier échange copié', 'Letzter Austausch kopiert', 'Último intercambio copiado', '最後のやり取りをコピーしました'),
    );
  }

  async function copyToClipboard(text: string, toast: string) {
    closeConvMenu();
    if (!text) return;
    try {
      await window.shell.copyText(text);
    } catch {
      // Best-effort fallback if the bridge is unavailable (the shell scheme is
      // secure, so the Clipboard API is present) - never throw out of a menu
      // click.
      try {
        await navigator.clipboard?.writeText(text);
      } catch {
        /* ignore */
      }
    }
    copiedToasts.success(toast, { duration: 1600 });
  }

  /**
   * A message renders as an ordered list of parts: text the model wrote, and a
   * chip for each tool call it made (list/read/write/edit/run the app). The AI
   * SDK models a tool call as a `tool-<name>` part (or `dynamic-tool`, with the
   * name in `toolName`) and reports its progress via `state` (input... ->
   * output-available / output-error), plus the call's `input` and, once
   * finished, its `output` / `errorText`.
   * Which tool chips are expanded to show their output, keyed by tool-call id.
   */
  let expandedTools = $state<Record<string, boolean>>({});

  function toggleTool(id: string): void {
    expandedTools[id] = !expandedTools[id];
  }

  /**
   * Stick-to-bottom for the message log: new content keeps the newest message
   * in view, but if the user scrolls up we stop auto-scrolling (so they can
   * read history) and resume only when they scroll back to the very bottom.
   */
  let bodyEl: HTMLElement | undefined = $state();
  let stick = $state(true);
  /**
   * "very bottom" tolerance (sub-pixel rounding, zoom)
   */
  const AT_BOTTOM_PX = 4;
  /**
   * The last scrollTop we OBSERVED, so onBodyScroll can tell a real user
   * scroll-UP (scrollTop decreased) from a scroll event fired by our own pin or
   * by content growing below the viewport (neither of which lowers scrollTop).
   * Only a genuine up-scroll disengages stick: content or async layout growth
   * also fires scroll events with `dist > 4`, and those must not turn stick off
   * when the user never touched the wheel.
   */
  let lastScrollTop = 0;

  /**
   * Pin the log to the bottom and record the resulting position (so the scroll
   * event this triggers is not mistaken for a user scroll-up). Assigning
   * scrollHeight clamps to the max scrollTop - it only ever RAISES scrollTop,
   * never lowers it.
   */
  function pinToBottom(): void {
    if (!bodyEl) return;
    bodyEl.scrollTop = bodyEl.scrollHeight;
    lastScrollTop = bodyEl.scrollTop;
  }

  function onBodyScroll(): void {
    if (convMenu) closeConvMenu(); // a scroll would leave the menu floating over the wrong spot
    if (!bodyEl) return;
    const scrollTop = bodyEl.scrollTop;
    const dist = bodyEl.scrollHeight - bodyEl.clientHeight - scrollTop;
    if (dist <= AT_BOTTOM_PX) {
      stick = true; // at (or back to) the very bottom -> (re)engage auto-scroll
    } else if (scrollTop < lastScrollTop) {
      stick = false; // the user actively scrolled UP (scrollTop fell) -> let them read history
    }
    // A scroll event that neither reached the bottom nor lowered scrollTop (our
    // own pin, or content that grew BELOW the viewport) leaves `stick`
    // untouched.
    lastScrollTop = scrollTop;
  }

  /**
   * A cheap signal that changes as the log grows OR as a streamed message fills
   * in, so the auto-scroll effect re-runs on new tokens/tool steps, not just
   * new messages.
   */
  const contentTick = $derived.by(() => {
    let n = chat.messages.length;
    for (const m of chat.messages) {
      for (const p of m.parts) {
        if (p.type === 'text') n += (p as { text?: string }).text?.length ?? 0;
        else if (isToolPart(p.type)) n += (p as { state?: string }).state?.length ?? 0;
      }
    }
    // chat.status ('submitted'/'streaming'/'ready'/...) - its length shifts on
    // state change, so the thinking dots appearing/leaving also re-runs the
    // scroll effect.
    return n + chat.status.length;
  });

  // Runs after the DOM updates (so scrollHeight is current): when stuck, pin to
  // bottom. Then pin AGAIN on the next frame - rendered Markdown or images can
  // grow the content just after this synchronous pass (with no further
  // contentTick, e.g. right after the last streamed token), which would
  // otherwise leave the view a few px above the true bottom. The rAF re-checks
  // `stick`, so a user who scrolled up in the meantime is not yanked back down.
  $effect(() => {
    void contentTick; // track content growth
    if (!stick || !bodyEl) return;
    pinToBottom();
    const raf = requestAnimationFrame(() => {
      if (stick) pinToBottom();
    });
    return () => cancelAnimationFrame(raf);
  });

  // Re-pin when the CONTAINER resizes while stuck (window resize / zoom / the
  // composer growing an attachment strip shrinks the log's height) - a resize
  // fires no scroll event, so without this the view would drift off the bottom.
  // Observes bodyEl's own box, not its content (content growth is covered by
  // contentTick + the rAF above).
  $effect(() => {
    if (!bodyEl) return;
    const ro = new ResizeObserver(() => {
      if (stick) pinToBottom();
    });
    ro.observe(bodyEl);
    return () => ro.disconnect();
  });

  /**
   * Drive the "thinking" indicator off the AI SDK's own run state
   * (`chat.status`): `submitted` = request sent, no tokens yet; `streaming` =
   * tokens arriving. The rule is "always show SOME sign of life until the run
   * is 100% done": show the dots whenever the run is active, and stand them
   * down ONLY while the LAST part is itself visibly producing output - text
   * streaming in, or a tool chip spinning. The moment that part finishes (a
   * tool result lands, a text/reasoning step ends) the run keeps going but
   * nothing is animating for the ~second until the next step streams, so the
   * dots step back in to cover that lull.
   */
  let thinking = $derived.by(() => {
    // "Clean up the code" runs the type-check + lint in the core FIRST (a ~2s
    // wait before the message is even composed), so show the thinking pill
    // immediately during that gap - it hands off to chat.status the moment the
    // message is sent (cleanupBusy stays true until then).
    if (cleanupBusy) return true;
    if (chat.status === 'submitted') return true; // request sent, no tokens yet
    // Waiting out the AI service's usage limit: the pill carries the countdown.
    if (rateWaitUntil && chat.status === 'streaming') return true;
    if (chat.status !== 'streaming') return false; // ready / error / idle - not working
    const last = chat.messages[chat.messages.length - 1];
    if (!last || last.role !== 'assistant') return true; // assistant hasn't started its message
    const lastPart = last.parts[last.parts.length - 1];
    if (!lastPart) return true;
    // A tool still executing shows its own spinning chip - let it carry the
    // activity.
    if (isToolPart(lastPart.type)) return !toolRunning((lastPart as { state?: string }).state ?? '');
    // Text actively streaming shows the growing answer - let it carry the
    // activity. A finished ('done') or not-yet-filled text part while the run
    // continues = a lull, so show the dots.
    if (lastPart.type === 'text') {
      const tp = lastPart as { text?: string; state?: string };
      return !(tp.state === 'streaming' && !!tp.text);
    }
    // Any other last part while streaming (reasoning tokens, a step boundary -
    // none of which this panel renders) has no on-screen animation of its own,
    // so the dots are the only sign of life.
    return true;
  });

  /**
   * A message was just sent: jump the log to the bottom, wherever the user had
   * scrolled (the auto-scroll effect then pins the view as the message and the
   * reply render).
   */
  export function stickToBottom() {
    stick = true;
  }

  /**
   * A new or a past conversation: no tool chip stays expanded.
   */
  export function collapseTools() {
    expandedTools = {};
  }

  /**
   * Escape: close the right-click menu, else the image preview. App calls it
   * last in its Escape chain.
   */
  export function escape() {
    if (convMenu) closeConvMenu();
    else if (imagePreview) closeImagePreview();
  }
</script>

<svelte:window
  onpointerdown={(e) => {
    // Any click outside the menu dismisses it (a click on the item runs its own
    // handler first).
    if (convMenu && !(e.target as HTMLElement)?.closest?.('.a-ctx-menu')) closeConvMenu();
  }}
  onresize={() => convMenu && closeConvMenu()} />

<!-- A message's role label ("You" / "Assistant"), led by a small monochrome
     icon (the label's own color): a plain person for the user, the Tweakable
     assistant mark for the assistant. -->
<!-- The Tweakable glyph in currentColor: the assistant's role label and the
     "thinking" mark (the titlebar (Header.svelte) and the Git dialog draw their
     own with GLYPH_PATH). The icon's shape in one colour, full: the head
     filled, the gear + slot cut out, the hub kept as a dot. `cls` = the
     caller's classes (they size + color it). -->
{#snippet tweakableGlyph(cls: string)}
  <svg class={cls} viewBox="0 0 24 24" aria-hidden="true">
    <path
      d={GLYPH_PATH}
      fill="currentColor" />
    <circle cx="14.75" cy="10" r="1.48" fill="currentColor" />
  </svg>
{/snippet}

{#snippet roleLabel(role: 'user' | 'assistant')}
  <span class="a-role">
    {#if role === 'user'}
      <svg class="a-role-icon" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="7" r="5" fill="currentColor" />
        <path d="M2.5 23a9.5 9.5 0 0 1 19 0z" fill="currentColor" />
      </svg>
      {context.t('You', 'Vous', 'Du', 'Tú', 'あなた')}
    {:else}
      {@render tweakableGlyph('a-role-icon')}
      {context.t('Assistant', 'Assistant', 'Assistent', 'Asistente', 'アシスタント')}
    {/if}
  </span>
{/snippet}

<main
  class="a-body"
  class:a-off={off}
  bind:this={bodyEl}
  onscroll={onBodyScroll}
  oncontextmenu={openConvMenu}>
  {#if chat.messages.length === 0}
    <p class="a-hint">
      {context.t(
        'Ask the assistant to help reshape this app. The panel stays open while the app restarts.',
        "Demandez à l'assistant de vous aider à remodeler cette application. Le panneau reste ouvert pendant le redémarrage de l'application.",
        'Bitte den Assistenten um Hilfe beim Umgestalten dieser App. Der Bereich bleibt offen, während die App neu startet.',
        'Pide al asistente que te ayude a transformar esta app. El panel sigue abierto mientras la app se reinicia.',
        'このアプリの作り変えをアシスタントに手伝ってもらいましょう。アプリが再起動しても、パネルは開いたままです。',
      )}
    </p>
  {/if}
  {#each chat.messages as message (message.id)}
    {@const eventMeta = (message.metadata ?? {}) as AppEventMeta}
    {@const appEvent = eventMeta.appEvent}
    {#if appEvent}
      <!-- Apply/Discard/Restore/Stopped notice: an in-conversation log entry
           (the assistant reads it next turn) rendered as a neutral centered
           line, not a chat bubble. -->
      <div class="a-msg-event" class:discarded={appEvent === 'discarded'}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          {#if appEvent === 'discarded'}
            <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M6 6l1 14a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-14" />
          {:else if appEvent === 'restored'}
            <path d="M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5" />
          {:else if appEvent === 'stopped'}
            <path d="M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM9 9h6v6H9z" />
          {:else}
            <path d="M20 6 9 17l-5-5" />
          {/if}
        </svg>
        <span>{appEventText(context, eventMeta)}</span>
      </div>
    {:else}
      <div class="a-msg a-msg-{message.role}">
        {@render roleLabel(message.role === 'user' ? 'user' : 'assistant')}
      {#each partsOf(context, message, techLevel) as item}
        {#if item.kind === 'text'}
          {#if item.text}
            {#if message.role === 'assistant'}
              <!-- The model writes Markdown; render our safe subset. User text
                   stays literal. -->
              <div class="a-text">{@html renderMarkdown(item.text)}</div>
            {:else}
              <div class="a-text">{item.text}</div>
            {/if}
          {/if}
        {:else if item.kind === 'image'}
          <button
            type="button"
            class="a-msg-file a-msg-image-chip"
            title={context.t('Click to preview', 'Cliquer pour prévisualiser', 'Klicken für Vorschau', 'Haz clic para previsualizar', 'クリックしてプレビュー')}
            onclick={() => openImagePreview(item.url, item.name)}>
            <img class="a-msg-thumb" src={item.url} alt="" />
            <span class="a-file-name">{item.name || context.t('image', 'image', 'Bild', 'imagen', '画像')}</span>
          </button>
        {:else if item.kind === 'file'}
          <div class="a-msg-file" title={item.name}>
            <svg viewBox="0 0 24 24" aria-hidden="true" class="a-file-icon">
              <path
                d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linejoin="round" />
              <path d="M14 2v6h6" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" />
            </svg>
            <span class="a-file-name">{item.name}</span>
          </div>
        {:else}
          <div class="a-tool-wrap">
            {#if item.detail}
              <button
                type="button"
                class="a-tool a-tool-btn"
                class:a-tool-done={item.state === 'output-available'}
                class:a-tool-err={item.state === 'output-error'}
                aria-expanded={!!expandedTools[item.id]}
                onclick={() => toggleTool(item.id)}>
                <span class="a-tool-icon" class:a-spin={toolRunning(item.state)}>{toolIcon(item.state)}</span>
                <span class="a-tool-label">{item.label}</span>
                <span class="a-tool-caret">{expandedTools[item.id] ? '▾' : '▸'}</span>
              </button>
              {#if expandedTools[item.id]}
                <pre class="a-tool-detail">{item.detail}</pre>
              {/if}
            {:else}
              <div
                class="a-tool"
                class:a-tool-done={item.state === 'output-available'}
                class:a-tool-err={item.state === 'output-error'}>
                <span class="a-tool-icon" class:a-spin={toolRunning(item.state)}>{toolIcon(item.state)}</span>
                <span class="a-tool-label">{item.label}</span>
              </div>
            {/if}
          </div>
        {/if}
      {/each}
      </div>
    {/if}
  {/each}
  {#if thinking}
    <!-- The "thinking" indicator is styled like the tool chips (a rounded pill
         with a spinning icon
         + label), so a lull reads as "the assistant is working" in the same
           visual language as its
         actions. Mid-turn (the last message is already the assistant's, e.g.
         this covers the lull after a tool result) drop the redundant
         "Assistant" label so the pill reads as a continuation of that turn;
         keep it when the pill opens a fresh turn. -->
    {@const midTurn = chat.messages[chat.messages.length - 1]?.role === 'assistant'}
    <div class="a-msg a-msg-assistant" class:a-msg-cont={midTurn}>
      {#if !midTurn}{@render roleLabel('assistant')}{/if}
      <div class="a-tool-wrap">
        <div
          class="a-tool"
          role="status"
          aria-label={context.t('Assistant is thinking', "L'assistant réfléchit", 'Assistent denkt nach', 'El asistente está pensando', 'アシスタントが考えています')}>
          <!-- The Tweakable assistant mark (same glyph as the titlebar), slowly
               pulsing, instead of a spinning glyph - a calmer, on-brand "the
               assistant is working" sign. currentColor comes from .a-tool-icon
               (brand orange). -->
          {@render tweakableGlyph('a-tool-icon a-think-mark a-pulse')}
          {#if rateWaitUntil}
            <span class="a-tool-label a-rate-wait" role="status">
              {context.t(
                `Usage limit reached, the AI service asks to wait - continuing in ${rateWaitSeconds}s`,
                `Limite d'utilisation atteinte, le service d'IA demande d'attendre - reprise dans ${rateWaitSeconds} s`,
                `Nutzungslimit erreicht, der KI-Dienst bittet um Geduld - weiter in ${rateWaitSeconds} s`,
                `Se alcanzó el límite de uso, el servicio de IA pide esperar - se reanuda en ${rateWaitSeconds}s`,
                `使用量の上限に達しました。AIサービスから待機を求められています：${rateWaitSeconds}秒後に続行します`,
              )}
            </span>
          {:else}
            <span class="a-tool-label">{context.t('Thinking…', 'Réflexion…', 'Denkt nach…', 'Pensando…', '考えています…')}</span>
          {/if}
        </div>
      </div>
    </div>
  {/if}
  {#if doneTick}
    <!-- A small, transient "done" tick shown when a turn finishes cleanly (see
         flashDoneTick). Right- aligned + muted so it reads as a quiet
         completion cue, not a status the user must act on; it fades itself out.
         role="status" so assistive tech announces the turn is done. -->
    <div class="a-check-row a-done-row" class:a-done-on={doneTickOn} role="status">
      <span class="a-done-tick">
        <svg viewBox="0 0 16 16" aria-hidden="true" class="a-done-check">
          <path
            d="M3.5 8.5l3 3 6-7"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round" />
        </svg>
        {context.t('Done', 'Terminé', 'Fertig', 'Listo', '完了')}
      </span>
    </div>
  {/if}
  <!-- The type-check affordance: after an applied change, the "Ask" type-check
       mode (Settings > Malleability) offers a check (so does "Automatic" once
       its fix budget is spent). Deliberately UNDERSTATED - a small, muted,
       right-aligned text link, not a chip - so it is easy to leave unclicked
       turn after turn. While it runs it shows a quiet note; a clean result
       leaves a "Types OK" note until the next turn. Hidden while a turn is
       active and tied to the current conversation.
       Errors it finds are handed to the assistant as a normal turn. -->
  {#if checkPill && checkPill.convId === conversationId && chat.status !== 'submitted' && chat.status !== 'streaming'}
    <div class="a-check-row">
      {#if checkPill.state === 'offer'}
        <button class="a-check-link" type="button" onclick={onruncheck}>
          {context.t('Run type check', 'Vérifier les types', 'Typprüfung ausführen', 'Comprobar tipos', '型チェックを実行')}
        </button>
      {:else if checkPill.state === 'running'}
        <span class="a-check-note" role="status">
          <span class="a-check-spin a-spin">↻</span>
          {context.t('Checking types…', 'Vérification des types…', 'Typen werden geprüft…', 'Comprobando tipos…', '型をチェックしています…')}
        </span>
      {:else if checkPill.state === 'ok'}
        <span class="a-check-note a-check-ok" role="status">
          {context.t('Types OK', 'Types OK', 'Typen OK', 'Tipos OK', '型チェックOK')}
        </span>
      {:else if checkPill.state === 'none'}
        <span class="a-check-note" role="status">
          {context.t(
            'Nothing to type-check (this app declares no check script).',
            'Rien à vérifier (cette application ne déclare pas de script de vérification).',
            'Keine Typprüfung möglich (diese App definiert kein Check-Skript).',
            'No hay nada que comprobar en los tipos (esta app no declara ningún script check).',
            '型チェックするものはありません（このアプリはcheckスクリプトを宣言していません）。',
          )}
        </span>
      {:else if checkPill.state === 'error'}
        <span class="a-check-note a-check-error" role="status">
          {context.t(
            'Could not run the type check - ask the assistant why.',
            'Impossible de lancer la vérification des types - demandez à l’assistant pourquoi.',
            'Die Typprüfung konnte nicht ausgeführt werden - frag den Assistenten nach dem Grund.',
            'No se pudo ejecutar la comprobación de tipos - pregunta al asistente por qué.',
            '型チェックを実行できませんでした。理由をアシスタントに尋ねてください。',
          )}
        </span>
      {/if}
    </div>
  {/if}
  <!-- "Git: …": after an approved change reached a linked Git folder, or when
       it holds changes to import. An orange-tinted chip with the Git logo, like
       the terminal mode's toolbar Git button, because a muted text link is too
       easy to miss. It opens the Git dialog and names its next step (Import
       comes before Commit). -->
  {#if gitOffer && gitOffer.convId === conversationId && chat.status !== 'submitted' && chat.status !== 'streaming'}
    <div class="a-check-row a-git-row">
      {#if gitOffer.state === 'offer'}
        <button class="a-git-chip" type="button" onclick={ongit}>
          {@render gitLogo()}
          {gitOffer.import
            ? context.t(
                'Git: bring your folder’s changes into the app…',
                'Git : apporter les changements de votre dossier dans l’application…',
                'Git: Änderungen deines Ordners in die App holen…',
                'Git: traer los cambios de tu carpeta a la app…',
                'Git：フォルダーの変更をアプリに取り込む…',
              )
            : context.t('Git: commit and push…', 'Git : valider et pousser…', 'Git: committen und pushen…', 'Git: hacer commit y push…', 'Git：コミットしてプッシュ…')}
        </button>
      {:else}
        <span class="a-check-note a-check-ok" role="status">{gitOffer.text}</span>
      {/if}
    </div>
  {/if}
  {#if chat.error}
    <!-- Rendered through renderMarkdown (which escapes HTML first) so our error
         messages can emphasize UI locations, e.g. **Settings** > **AI**.
         displayError guards against an empty or "[object Object]" message (a
         wrapped error the core could not unpack) reaching the user.
         Non-technical level: a raw provider/API error is folded under a plain
         sentence; our own guidance (it points at **Settings**) is already
         written for the user, so it shows as is. It names the section in the
         assistant's language (**Paramètres**, **設定**), so the test does too.
    -->
    {@const errText = displayError(context, chat.error)}
    {@const settingsMark = `**${context.t('Settings', 'Paramètres', 'Einstellungen', 'Ajustes', '設定')}**`}
    {#if techLevel === 'beginner' && !errText.includes(settingsMark)}
      <div class="a-error a-error-plain">
        <p>
          {context.t(
            'Something went wrong while the assistant was working. Please try again in a moment.',
            "Un problème est survenu pendant que l'assistant travaillait. Veuillez réessayer dans un instant.",
            'Während der Assistent arbeitete, ist etwas schiefgelaufen. Versuche es gleich noch einmal.',
            'Algo salió mal mientras el asistente trabajaba. Vuelve a intentarlo en un momento.',
            'アシスタントの作業中に問題が発生しました。しばらくしてからもう一度お試しください。',
          )}
        </p>
        <details>
          <summary>{context.t('Details', 'Détails', 'Details', 'Detalles', '詳細')}</summary>
          <p>{@html renderMarkdown(errText)}</p>
        </details>
      </div>
    {:else}
      <p class="a-error">{@html renderMarkdown(errText)}</p>
    {/if}
  {/if}
</main>

{#if convMenu}
  <!-- The message-area right-click menu: copy the whole conversation, or only
       the last exchange (the user's last input + the assistant's response). -->
  <div class="a-ctx-menu" style="left:{convMenu.x}px; top:{convMenu.y}px" role="menu">
    <button type="button" class="a-ctx-item" role="menuitem" onclick={copyConversation}>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true">
        <rect x="9" y="9" width="13" height="13" rx="2" />
        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
      </svg>
      <span>{context.t('Copy conversation', 'Copier la conversation', 'Unterhaltung kopieren', 'Copiar conversación', '会話をコピー')}</span>
    </button>
    {#if lastExchangeStart >= 0}
      <button type="button" class="a-ctx-item" role="menuitem" onclick={copyLastExchange}>
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
        <span>{context.t('Copy last exchange only', 'Copier le dernier échange seulement', 'Nur den letzten Austausch kopieren', 'Copiar solo el último intercambio', '最後のやり取りのみコピー')}</span>
      </button>
    {/if}
  </div>
{/if}

<Toaster toaster={copiedToasts} place="chat" closable={false} />

{#if imagePreview}
  <!-- Click-to-enlarge preview for an image attachment. A real <button> so it
       is keyboard-accessible; click the backdrop (or Escape) to close. -->
  <button
    type="button"
    class="a-img-overlay"
    aria-label={context.t('Close preview', 'Fermer la prévisualisation', 'Vorschau schließen', 'Cerrar vista previa', 'プレビューを閉じる')}
    onclick={closeImagePreview}>
    <img class="a-img-overlay-img" src={imagePreview.url} alt={imagePreview.name} />
  </button>
{/if}

<style>
  /*
   * Make everything below the title bar a bit larger by default. Scaling the
   * content sections (not the header) keeps their many absolute px sizes in
   * proportion without editing each rule. Tune this one number to taste - the
   * toolbar (Toolbar.svelte) and the composer (Composer.svelte) use the same.
   */
  .a-body {
    zoom: 1.15;
  }
  .a-body {
    flex: 1 1 auto;
    /*
     * Let the message list yield height to the composer (which grows when an
     * attachment strip appears) and scroll internally instead of overflowing
     * the whole panel. Without min-height:0 a flex child refuses to shrink
     * below its content, pushing the composer past the window edge.
     */
    min-height: 0;
    padding: 12px 20px;
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .a-hint {
    color: var(--text-label);
    font-size: 12px;
    margin: 0;
  }
  .a-msg {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  /*
   * A mid-turn "Thinking…" pill continues the assistant's current turn, so it
   * should hug the action pills above it with the same in-message spacing
   * (.a-msg gap) instead of the larger message-to-message gap (.a-body gap).
   * Pull it up by the difference so the space above it matches the space
   * between the pills.
   */
  .a-msg-cont {
    margin-top: -9px;
  }
  .a-role {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    font-weight: 600;
    color: light-dark(#888, #999);
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }
  .a-role-icon {
    flex: 0 0 auto;
    width: 12px;
    height: 12px;
  }
  .a-text {
    white-space: pre-wrap;
    word-break: break-word;
    font-family: Verdana, 'DejaVu Sans', sans-serif;
    font-size: 13px;
    line-height: 1.45;
  }
  .a-msg-user .a-text {
    background: light-dark(#f6e8e0, #3a2a22);
    padding: 8px 10px;
    border-radius: 8px;
    align-self: flex-start;
  }
  .a-tool-wrap {
    display: flex;
    flex-direction: column;
    align-self: flex-start;
    max-width: 100%;
    gap: 4px;
  }
  .a-tool {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    align-self: flex-start;
    max-width: 100%;
    padding: 4px 9px;
    font-size: 12px;
    color: light-dark(#555, #b8bcc4);
    background: var(--surface-alt);
    border: 1px solid var(--border-faint);
    border-radius: 999px;
  }
  /* A tool chip that carries expandable output is a real button. */
  .a-tool-btn {
    cursor: pointer;
    font-family: inherit;
    text-align: left;
  }
  .a-tool-btn:hover {
    background: light-dark(#eceef2, #33333a);
  }
  /*
   * The type-check affordance: understated on purpose (the user may ignore it
   * turn after turn). A right-aligned row holding a muted text link (offer) or
   * a quiet note (running / ok).
   */
  .a-check-row {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    margin-top: -4px; /* hug the message above it, like a continuation line */
    padding: 0 2px;
    min-height: 16px;
  }
  /*
   * The Git offer: an orange-tinted chip, the look of the terminal mode's
   * toolbar Git button (.a-tool-git).
   */
  .a-check-row.a-git-row {
    margin-top: 4px;
  }
  .a-git-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--accent-ink);
    background: var(--accent-tint);
    border: 1px solid var(--accent-tint-border);
    border-radius: 6px;
    cursor: pointer;
  }
  .a-git-chip:hover,
  .a-git-chip:focus-visible {
    background: var(--accent-tint-strong);
    border-color: var(--accent-tint-border-strong);
  }
  .a-git-chip :global(svg) {
    width: 14px;
    height: 14px;
    flex: 0 0 auto;
  }
  .a-check-note {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11.5px;
    line-height: 1.2;
    color: var(--text-faint);
  }
  .a-check-note.a-check-ok {
    color: light-dark(#1a8a3a, #4ac06a);
  }
  .a-check-note.a-check-error {
    color: #c0392b;
  }
  .a-done-row {
    /*
     * Fade the tick in, hold, then fade it back out (flashDoneTick drives the
     * timing). The row itself stays in the layout the whole time - only its
     * opacity changes - so when the tick disappears its space is kept and the
     * chat above it never shifts.
     */
    opacity: 0;
    transition: opacity 0.45s ease;
    pointer-events: none;
  }
  .a-done-row.a-done-on {
    opacity: 1;
  }
  .a-done-tick {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11.5px;
    line-height: 1.2;
    color: light-dark(#1a8a3a, #4ac06a); /* the same success green as "Types OK" */
  }
  .a-done-check {
    width: 13px;
    height: 13px;
    flex: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .a-done-row {
      transition: none; /* snap between shown/hidden; the row still keeps its space */
    }
  }
  .a-check-spin {
    display: inline-block;
    font-size: 11px;
    color: inherit;
  }
  .a-tool-caret {
    margin-left: 1px;
    font-size: 10px;
    color: #8a8f98;
  }
  .a-tool-detail {
    margin: 0;
    max-width: 100%;
    max-height: 220px;
    overflow: auto;
    padding: 8px 10px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11.5px;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-word;
    color: light-dark(#2d2f34, #d0d2d6);
    background: light-dark(#f7f8fa, #232327);
    border: 1px solid var(--border-faint);
    border-radius: 8px;
  }
  .a-tool-icon {
    display: inline-block;
    font-size: 12px;
    line-height: 1;
    color: var(--accent);
  }
  .a-tool-done .a-tool-icon {
    color: light-dark(#1a8a3a, #4ac06a);
  }
  .a-tool-err {
    color: var(--error-text);
  }
  .a-tool-err .a-tool-icon {
    color: var(--error-text);
  }
  .a-tool-label {
    word-break: break-word;
  }
  /*
   * The "Thinking…" mark: the Tweakable head glyph, sized to sit inline with
   * the label and slowly breathing (a-pulse) so a lull reads as a calm,
   * on-brand sign of life.
   */
  .a-think-mark {
    width: 13px;
    height: 13px;
    flex: 0 0 auto;
    vertical-align: -1px;
  }
  .a-pulse {
    animation: a-pulse 1.8s ease-in-out infinite;
    transform-origin: center;
  }
  @keyframes a-pulse {
    0%,
    100% {
      opacity: 1;
      transform: scale(1);
    }
    50% {
      opacity: 0.35;
      transform: scale(0.9);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    /*
     * Respect reduced-motion: drop the scale, keep only a gentle, slow opacity
     * breathe.
     */
    .a-pulse {
      animation: a-pulse-fade 2.6s ease-in-out infinite;
    }
    @keyframes a-pulse-fade {
      0%,
      100% {
        opacity: 1;
      }
      50% {
        opacity: 0.55;
      }
    }
  }
  /* A non-image attachment shown inside a sent message. */
  .a-msg-file {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    align-self: flex-start;
    max-width: 100%;
    padding: 6px 10px;
    border: 1px solid var(--border-faint);
    border-radius: 8px;
    background: light-dark(#f7f8fa, #2a2a2e);
    color: var(--file-text);
    font-size: 12px;
  }
  .a-msg-file .a-file-icon {
    width: 15px;
    height: 15px;
    flex: 0 0 auto;
  }
  /*
   * An image attachment shown as a chip (thumbnail + filename), not inlined
   * full-size.
   * It is a button: clicking opens the full-size preview overlay.
   */
  .a-msg-image-chip {
    font: inherit;
    cursor: pointer;
    text-align: left;
  }
  .a-msg-image-chip:hover {
    background: light-dark(#eceef2, #33333a);
  }
  .a-msg-thumb {
    width: 28px;
    height: 28px;
    flex: 0 0 auto;
    object-fit: cover;
    border-radius: 4px;
    border: 1px solid var(--image-border);
  }
  .a-file-name {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /*
   * The message-area right-click menu ("Copy conversation" / "Copy last
   * exchange only").
   * Positioned at the cursor.
   */
  .a-ctx-menu {
    position: fixed;
    z-index: 60;
    min-width: 190px;
    padding: 4px;
    background: var(--surface);
    border: 1px solid light-dark(#d7d9de, #3a3a40);
    border-radius: 10px;
    box-shadow: 0 10px 30px light-dark(rgba(0, 0, 0, 0.18), rgba(0, 0, 0, 0.5));
  }
  .a-ctx-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 7px 10px;
    border: none;
    background: transparent;
    color: light-dark(#2d2f34, #e6e7ea);
    font: inherit;
    font-size: 13px;
    text-align: left;
    border-radius: 6px;
    cursor: pointer;
  }
  .a-ctx-item:hover {
    background: light-dark(#f0f1f4, #3a3a40);
  }
  .a-ctx-item svg {
    flex: 0 0 auto;
    width: 16px;
    height: 16px;
    opacity: 0.75;
  }

  /* Full-size image preview overlay (lightbox). */
  .a-img-overlay {
    position: fixed;
    inset: 0;
    z-index: 50;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: rgba(0, 0, 0, 0.72);
    border: none;
    cursor: zoom-out;
  }
  .a-img-overlay-img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    border-radius: 6px;
    box-shadow: 0 8px 40px rgba(0, 0, 0, 0.5);
  }

  /*
   * The terminal agent or the "Connect an AI" screen covers the chat: the
   * message list steps aside (kept mounted, so the conversation survives).
   */
  .a-body.a-off {
    display: none;
  }

  /*
   * An Apply / Discard / Restore / Stop notice in the chat stream: a neutral
   * centered line (not a bubble).
   */
  .a-msg-event {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    margin: 4px auto;
    padding: 4px 12px;
    max-width: 90%;
    font-size: 11px;
    color: light-dark(#4b7d52, #7bb185);
    text-align: center;
  }
  .a-msg-event svg {
    flex: 0 0 auto;
    width: 13px;
    height: 13px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .a-msg-event.discarded {
    color: light-dark(#9a6b00, #d0a24e);
  }
  /*
   * Rendered-Markdown bits in assistant text (see renderMarkdown). These are
   * injected via {@html}, so the markup carries no Svelte scoping class - the
   * selectors must be :global to match it.
   */
  :global(.a-md-code) {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    background: light-dark(#f0f0f0, #33333a);
    padding: 1px 4px;
    border-radius: 4px;
  }
  :global(.a-md-pre) {
    margin: 6px 0;
    padding: 8px 10px;
    background: var(--surface-alt);
    border: 1px solid var(--code-border);
    border-radius: 6px;
    overflow-x: auto;
    white-space: pre;
  }
  :global(.a-md-pre code) {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    background: none;
    padding: 0;
  }
  /*
   * Non-technical level: a plain sentence, the raw error folded under
   * "Details".
   */
  .a-error-plain p {
    margin: 0;
  }
  .a-error-plain details {
    margin-top: 3px;
  }
  .a-error-plain summary {
    cursor: pointer;
    opacity: 0.8;
  }
</style>
