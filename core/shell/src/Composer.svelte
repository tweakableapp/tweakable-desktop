<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  The message box under the chat: the text (Enter or Ctrl/Cmd+Enter sends, per
  Settings > Chat; the up arrow recalls the messages sent before), the pending
  attachments (picked, or pasted; any file type, images previewed), Attach, the
  camera (a screenshot of the app, through App's ScreenshotDialog), Send / Stop,
  and the divider above it that drags its height. App sends what it hands over
  (`onsend`) and sets the text for an "Undo just this", a new or a past
  conversation (`input` is bindable).
-->
<script module lang="ts">
  /**
   * A file attached to the next message: `url` is a data: URL.
   */
  export type Attachment = { name: string; mediaType: string; url: string };
</script>

<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { getAssistantContext } from './context.svelte';
  import { panel } from './panel.svelte';

  let {
    input = $bindable(''),
    composeH = $bindable(null),
    busy,
    off,
    onsend,
    onstop,
    onscreenshot,
  }: {
    /**
     * The draft.
     */
    input?: string;
    /**
     * The input row's dragged height (persisted in the config; null = not
     * loaded yet).
     */
    composeH?: number | null;
    /**
     * The assistant is answering: the box is read-only and Send becomes Stop.
     */
    busy: boolean;
    /**
     * The terminal agent replaces the chat: the box steps aside (kept mounted,
     * so the draft survives).
     */
    off: boolean;
    onsend: (text: string, files: Attachment[]) => void;
    onstop: () => void;
    /**
     * The camera button: App takes a screenshot of the app and shows it before
     * it is attached.
     */
    onscreenshot: () => void;
  } = $props();

  const context = getAssistantContext();

  /**
   * The message composer, focused when the assistant opens so the user can type
   * at once.
   */
  let composerEl = $state<HTMLTextAreaElement | null>(null);

  /**
   * Terminal-style compose history: the messages the user has SENT,
   * newest-first, so the up arrow in the composer recalls them for an easy
   * resend. Persisted per app in core.db and bounded by the "Remember sent
   * messages" setting; loaded once on mount. historyIndex is the position being
   * viewed (null = editing a fresh draft, not navigating); historyDraft stashes
   * the in-progress text so arrowing back down past the newest restores what
   * the user had typed.
   */
  let composeHistory = $state<string[]>([]);
  let historyIndex: number | null = null;
  let historyDraft = '';

  /**
   * The files the user attaches to the next message. Each is a file part ({
   * type:'file', mediaType, url }) - `url` is a data: URL, so the file travels
   * as base64 over IPC (no new network origin). The core writes it into the
   * conversation's uploads folder and keeps only images in the model call
   * (assistant.ts stageUploads), where convertToModelMessages turns them into
   * the provider's image input.
   */
  let attachments = $state<Attachment[]>([]);
  let fileInput = $state<HTMLInputElement | null>(null);
  /**
   * A transient note shown by the composer when an attachment is rejected (too
   * large).
   */
  let attachError = $state('');

  function readAsDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
  }

  /**
   * Draw an image's first frame to a PNG data URL. For an animated GIF this
   * captures the first frame (canvas has no notion of animation). We flatten
   * GIFs before sending because the model only ever sees a single still anyway,
   * and some GIFs don't attach cleanly - a PNG frame is the reliable thing to
   * hand the model.
   */
  function firstFrameToPng(dataUrl: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        if (!ctx) return reject(new Error('no 2d context'));
        ctx.drawImage(img, 0, 0);
        resolve(canvas.toDataURL('image/png'));
      };
      img.onerror = () => reject(new Error('image decode failed'));
      img.src = dataUrl;
    });
  }

  /**
   * Add files (from the picker or a paste) as pending attachments. ANY file
   * type is allowed: images are shown + sent to the model as vision, other
   * files are just staged so the agent can save them into the app via
   * save_upload. Files over the size cap are rejected with a note.
   */
  async function addFiles(files: Iterable<File>) {
    const maxMB = panel.config?.uploadMaxMB ?? 10;
    const maxBytes = maxMB * 1024 * 1024;
    for (const file of files) {
      if (file.size > maxBytes) {
        const name = file.name || context.t('file', 'fichier', 'Datei', 'archivo', 'ファイル');
        attachError = context.t(
          `"${name}" is too large - the limit is ${maxMB} MB.`,
          `« ${name} » est trop volumineux - la limite est de ${maxMB} Mo.`,
          `„${name}“ ist zu groß - die Grenze liegt bei ${maxMB} MB.`,
          `“${name}” es demasiado grande - el límite es ${maxMB} MB.`,
          `「${name}」は大きすぎます。上限は${maxMB}MBです。`,
        );
        continue;
      }
      const isImage = file.type.startsWith('image/');
      let mediaType = file.type || 'application/octet-stream';
      let url = await readAsDataUrl(file);
      if (file.type === 'image/gif') {
        // Flatten to a first-frame PNG so the model reliably receives the
        // image.
        try {
          url = await firstFrameToPng(url);
          mediaType = 'image/png';
        } catch {
          // Keep the GIF as-is if flattening fails; better a chance than
          // nothing.
        }
      }
      attachError = '';
      attachments = [
        ...attachments,
        { name: file.name || (isImage ? 'screenshot.png' : 'file'), mediaType, url },
      ];
    }
  }

  function removeAttachment(idx: number) {
    attachments = attachments.filter((_, i) => i !== idx);
  }

  async function onPickFiles(event: Event) {
    const el = event.target as HTMLInputElement;
    if (el.files) await addFiles(el.files);
    el.value = ''; // let the same file be picked again later
  }

  /**
   * Paste a screenshot straight into the composer (Ctrl/Cmd+V).
   */
  async function onComposePaste(event: ClipboardEvent) {
    const files = event.clipboardData?.files;
    if (files && files.length) {
      event.preventDefault();
      await addFiles(files);
    }
  }

  /**
   * Height of the composer area (`composeH`), driven by dragging the divider
   * above it. Seeded from the persisted config on load (App; null only until
   * then) and saved in the core's config on drag end, so the message-list vs
   * input split is remembered across restarts.
   * Dragging up grows the input and shrinks the message list above; dragging
   * down reverses it.
   */
  const COMPOSE_MIN = 52;
  const COMPOSE_MAX = 400;

  function onResizeCompose(e: PointerEvent) {
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    // composeH sizes the input row (textarea + Attach/Send), not the whole
    // form, so an attachment strip adds to the composer instead of eating the
    // row's height.
    const row = handle.parentElement?.querySelector('.a-compose-row') as HTMLElement;
    const startY = e.clientY;
    // Start from composeH (the height we actually set); measure the row (no
    // padding or border, so its rect matches what we set) only before the first
    // value loads.
    const startH = composeH ?? row.getBoundingClientRect().height;
    handle.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const next = startH + (startY - ev.clientY); // up = taller
      composeH = Math.max(COMPOSE_MIN, Math.min(COMPOSE_MAX, next));
    };
    const up = () => {
      handle.releasePointerCapture(e.pointerId);
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      // Persist the new split so it survives a restart (the core clamps it too:
      // assistant.ts composeHeight).
      if (composeH != null) void window.assistant.setConfig({ composeH });
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  }

  function handleSubmit(event: Event) {
    event.preventDefault();
    submitMessage();
  }

  function submitMessage() {
    const text = input.trim();
    const files = attachments;
    // Allow sending an image with no text, but never an empty message.
    if ((!text && files.length === 0) || busy) return;
    input = '';
    attachments = [];
    attachError = '';
    // Remember this send for terminal-style up-arrow recall. The core
    // persists + prunes to the configured limit; we mirror that locally (dedupe
    // the newest, cap to the limit) so recall works at once without a
    // round-trip. A limit of 0 disables recall entirely.
    if (text) {
      void window.assistant.addComposeMessage(text);
      const max = panel.config?.chatHistoryMax ?? 50;
      composeHistory =
        max > 0
          ? (composeHistory[0] === text ? composeHistory : [text, ...composeHistory]).slice(0, max)
          : [];
    }
    // Leaving the composer after a send: drop back to a fresh (empty) draft for
    // recall.
    historyIndex = null;
    historyDraft = '';
    onsend(text, files);
  }

  /**
   * Replace the composer's text from a history entry (or the restored draft)
   * and put the caret at the end once Svelte has flushed the new value in, so
   * the next keystroke continues there.
   */
  function setComposeFromHistory(text: string) {
    input = text;
    void tick().then(() => {
      const el = composerEl;
      if (!el) return;
      const end = el.value.length;
      el.setSelectionRange(end, end);
      el.focus();
    });
  }

  /**
   * A draft the APP sent (App's applyAppDraft: a suggested request clicked in
   * the app), never sent on its own: the user reviews it and presses Send. Text
   * the user typed is kept (the draft goes after it); a previous app draft left
   * untouched is replaced, so clicking several suggestions in a row doesn't
   * pile them up.
   */
  let lastAppDraft = '';

  export function putAppDraft(text: string) {
    const current = input.trim();
    const keep = current !== '' && current !== lastAppDraft.trim();
    lastAppDraft = text;
    historyIndex = null;
    input = keep ? `${input.trimEnd()}\n\n${text}` : text;
  }

  /**
   * Put the caret in the box.
   */
  export function focus() {
    composerEl?.focus();
  }

  /**
   * Put the caret at the end of the text once Svelte has flushed a new value in
   * (an app draft).
   */
  export function focusEnd() {
    void tick().then(() => {
      const el = composerEl;
      if (!el) return;
      const end = el.value.length;
      el.setSelectionRange(end, end);
      el.focus();
    });
  }

  /**
   * A screenshot of the app the user accepted (App's ScreenshotDialog): a
   * pending attachment like a pasted image, sent with the next message.
   */
  export function addAttachment(att: Attachment) {
    attachError = '';
    attachments = [...attachments.filter((a) => a.url !== att.url), att];
    focus();
  }

  /**
   * A new or a past conversation: no attachment carries over.
   */
  export function clearAttachments() {
    attachments = [];
    attachError = '';
  }

  /**
   * Settings > Chat lowered "Remember sent messages": keep only that many for
   * recall (0 = none).
   */
  export function trimHistory(max: number) {
    composeHistory = max > 0 ? composeHistory.slice(0, max) : [];
    historyIndex = null;
  }

  /**
   * Terminal-style history recall in the composer. ArrowUp walks to OLDER sent
   * messages, but only when the caret sits on the first line (so ordinary
   * multi-line editing still moves the caret up); ArrowDown walks back toward
   * the newest and finally restores the in-progress draft. Returns true when it
   * consumed the key. Plain arrows only (no modifiers), and only with a
   * collapsed caret (no active selection) so it never clobbers a selection.
   */
  function navigateHistory(event: KeyboardEvent): boolean {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
    if (composeHistory.length === 0) return false;
    const el = composerEl;
    if (!el) return false;
    const at = el.selectionStart;
    if (at !== el.selectionEnd) return false;
    const value = el.value;

    if (event.key === 'ArrowUp') {
      // Only recall from the first line (nothing but the caret before the first
      // newline).
      if (value.slice(0, at).includes('\n')) return false;
      if (historyIndex === null) {
        historyDraft = value; // stash the unsent draft to restore on the way back down
        historyIndex = 0;
      } else if (historyIndex < composeHistory.length - 1) {
        historyIndex += 1;
      }
      // else: already at the oldest - just consume the key so the caret does
      // not jump away.
      setComposeFromHistory(composeHistory[historyIndex]);
      event.preventDefault();
      return true;
    }

    // ArrowDown: only meaningful while navigating, and only from the last line.
    if (historyIndex === null) return false;
    if (value.slice(at).includes('\n')) return false;
    if (historyIndex > 0) {
      historyIndex -= 1;
      setComposeFromHistory(composeHistory[historyIndex]);
    } else {
      historyIndex = null;
      setComposeFromHistory(historyDraft);
      historyDraft = '';
    }
    event.preventDefault();
    return true;
  }

  /**
   * A manual edit drops out of history navigation, so the next ArrowUp starts
   * from the newest again. (Programmatic value changes via bind:value do not
   * fire 'input', so recall is safe.)
   */
  function onComposeInput() {
    historyIndex = null;
  }

  /**
   * Compose keydown honours the "Press Enter to send" setting. enterSend on:
   * Enter sends, Shift+Enter inserts a newline. enterSend off: Ctrl/Cmd+Enter
   * sends, plain Enter inserts a newline. IME composition Enter is always left
   * to the editor.
   */
  function onComposeKey(event: KeyboardEvent) {
    if (!event.isComposing && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      if (navigateHistory(event)) return;
    }
    if (event.key !== 'Enter' || event.isComposing) return;
    const enterSend = panel.config?.enterSend ?? true;
    const withMod = event.ctrlKey || event.metaKey;
    const shouldSend = enterSend ? !event.shiftKey && !withMod : withMod;
    if (!shouldSend) return;
    event.preventDefault();
    submitMessage();
  }

  /**
   * Load the sent-message history for up-arrow recall (per app, newest-first).
   * Best-effort: a failure just leaves recall empty. Called on mount; kept in
   * sync locally after each send.
   */
  async function loadComposeHistory() {
    try {
      composeHistory = await window.assistant.composeHistory();
    } catch {
      composeHistory = [];
    }
  }

  onMount(() => {
    void loadComposeHistory();
  });
</script>

<form class="a-compose" class:a-off={off} onsubmit={handleSubmit}>
  <div
    class="a-resize-y"
    onpointerdown={onResizeCompose}
    ondblclick={() => (composeH = null)}
    role="separator"
    aria-orientation="horizontal"
    aria-label={context.t(
      'Resize the message input (double-click to reset)',
      'Redimensionner la zone de message (double-clic pour réinitialiser)',
      'Größe des Nachrichtenfelds ändern (Doppelklick zum Zurücksetzen)',
      'Cambiar el tamaño del campo de mensaje (doble clic para restablecer)',
      'メッセージ入力欄のサイズを変更（ダブルクリックでリセット）',
    )}
  ></div>
  {#if attachError}
    <div class="a-attach-error">{attachError}</div>
  {/if}
  {#if attachments.length}
    <div class="a-attach-row">
      {#each attachments as att, i (att.url)}
        {#if att.mediaType.startsWith('image/')}
          <div class="a-attach">
            <img class="a-attach-thumb" src={att.url} alt={att.name} />
            <button
              type="button"
              class="a-attach-x"
              aria-label={context.t('Remove attachment', 'Retirer la pièce jointe', 'Anhang entfernen', 'Quitar archivo adjunto', '添付ファイルを削除')}
              onclick={() => removeAttachment(i)}>×</button>
          </div>
        {:else}
          <div class="a-attach a-attach-file" title={att.name}>
            <svg viewBox="0 0 24 24" aria-hidden="true" class="a-file-icon">
              <path
                d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linejoin="round" />
              <path d="M14 2v6h6" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" />
            </svg>
            <span class="a-attach-fname">{att.name}</span>
            <button
              type="button"
              class="a-attach-x"
              aria-label={context.t('Remove attachment', 'Retirer la pièce jointe', 'Anhang entfernen', 'Quitar archivo adjunto', '添付ファイルを削除')}
              onclick={() => removeAttachment(i)}>×</button>
          </div>
        {/if}
      {/each}
    </div>
  {/if}
  <!-- The dragged height (composeH) sizes THIS input row, not the whole form:
       the optional attachment strip / error above it then grows the composer
       (the message list yields) instead of squeezing the row and pushing Send
       past the bottom padding. -->
  <div class="a-compose-row" style={composeH != null ? `height:${composeH}px` : ''}>
    <textarea
      class="a-input a-grow a-composebox"
      placeholder={context.t('Message the assistant', "Écrire à l'assistant", 'Nachricht an den Assistenten', 'Escribe un mensaje al asistente', 'アシスタントへのメッセージ')}
      rows="1"
      spellcheck="false"
      bind:this={composerEl}
      bind:value={input}
      onkeydown={onComposeKey}
      oninput={onComposeInput}
      onpaste={onComposePaste}
      disabled={busy}></textarea>
    <input
      class="a-file-hidden"
      type="file"
      multiple
      bind:this={fileInput}
      onchange={onPickFiles} />
    <!-- Attach + Send/Stop. A right-aligned flex row placed under the textarea
         at every width (the a-compose-row is a column). -->
    <div class="a-compose-actions">
      <button
        class="a-btn a-attach-btn"
        type="button"
        aria-label={context.t(
          'Attach a file (image, icon, data, ...)',
          'Joindre un fichier (image, icône, données, ...)',
          'Datei anhängen (Bild, Symbol, Daten, ...)',
          'Adjuntar un archivo (imagen, icono, datos, ...)',
          'ファイルを添付（画像、アイコン、データなど）',
        )}
        title={context.t(
          'Attach a file (image, icon, data, ...)',
          'Joindre un fichier (image, icône, données, ...)',
          'Datei anhängen (Bild, Symbol, Daten, ...)',
          'Adjuntar un archivo (imagen, icono, datos, ...)',
          'ファイルを添付（画像、アイコン、データなど）',
        )}
        onclick={() => fileInput?.click()}
        disabled={busy}>
        <svg viewBox="0 0 24 24" aria-hidden="true" class="a-attach-icon">
          <path
            d="M21 12.5l-8.5 8.5a5 5 0 0 1-7-7L14 5.5a3.5 3.5 0 0 1 5 5L10.5 19a2 2 0 0 1-3-3L15 8.5" />
        </svg>
      </button>
      <button
        class="a-btn a-attach-btn"
        type="button"
        aria-label={context.t(
          'Send a screenshot of the app',
          "Envoyer une capture d'écran de l'application",
          'Einen Screenshot der App senden',
          'Enviar una captura de pantalla de la app',
          'アプリのスクリーンショットを送信',
        )}
        title={context.t(
          'Send a screenshot of the app (you see it first)',
          "Envoyer une capture d'écran de l'application (vous la voyez d'abord)",
          'Einen Screenshot der App senden (du siehst ihn zuerst)',
          'Enviar una captura de pantalla de la app (la ves primero)',
          'アプリのスクリーンショットを送信（送信前に確認できます）',
        )}
        onclick={onscreenshot}
        disabled={busy}>
        <svg viewBox="0 0 24 24" aria-hidden="true" class="a-attach-icon">
          <path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" />
          <circle cx="12" cy="13.5" r="3.5" />
        </svg>
      </button>
      {#if busy}
        <button class="a-btn" type="button" onclick={onstop}>{context.t('Stop', 'Arrêter', 'Stoppen', 'Detener', '停止')}</button>
      {:else}
        <button class="a-btn" type="submit" disabled={!input.trim() && attachments.length === 0}
          >{context.t('Send', 'Envoyer', 'Senden', 'Enviar', '送信')}</button>
      {/if}
    </div>
  </div>
</form>

<style>
  /*
   * Scaled like the chat above it (ChatMessages.svelte), not like the header.
   */
  .a-compose {
    zoom: 1.15;
  }
  .a-compose {
    position: relative;
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px;
    border-top: 1px solid var(--border-subtle);
  }
  /*
   * The input line: textarea above, attach + Send/Stop below. It carries the
   * dragged height (composeH) itself - the (optional) attachment strip is added
   * on top rather than taken out of it - so the textarea's `height: 100%`
   * resolves against a definite box and never runs away.
   */
  .a-compose-row {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
  }
  /*
   * Every composer button (Send / Stop / attach) is forced to the SAME fixed
   * height. box-sizing:border-box folds padding + border into the 36px, so text
   * and icon buttons come out identical regardless of their content. flex-end
   * pins them to the bottom when the composer is tall.
   */
  .a-compose .a-btn {
    align-self: flex-end;
    box-sizing: border-box;
    height: 36px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding-top: 0;
    padding-bottom: 0;
  }
  /*
   * Attach + Send/Stop always sit in their own right-aligned row beneath the
   * textarea, at every window width (the a-compose-row is a column).
   */
  .a-compose-actions {
    display: flex;
    gap: 6px;
    justify-content: flex-end;
  }

  /* Pending attachments: a strip of thumbnails above the input row. */
  .a-attach-row {
    flex: 0 0 auto;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .a-attach {
    position: relative;
    /*
     * Size to the thumbnail so a small image is shown at its natural size
     * (never upscaled) while a large one is capped at 52px by .a-attach-thumb
     * below.
     */
    display: inline-flex;
  }
  .a-attach-thumb {
    display: block;
    width: auto;
    height: auto;
    max-width: 52px;
    max-height: 52px;
    border-radius: 6px;
    border: 1px solid var(--image-border);
  }
  .a-attach-x {
    position: absolute;
    top: -6px;
    right: -6px;
    width: 18px;
    height: 18px;
    padding: 0;
    line-height: 16px;
    font-size: 13px;
    border: none;
    border-radius: 50%;
    background: #000;
    color: #fff;
    cursor: pointer;
  }
  /*
   * A non-image attachment in the compose row: a small named chip instead of a
   * thumb.
   */
  .a-attach-file {
    align-items: center;
    gap: 5px;
    max-width: 160px;
    padding: 5px 8px;
    border: 1px solid var(--image-border);
    border-radius: 6px;
    background: var(--surface-sunken);
    color: var(--file-text);
    font-size: 11px;
  }
  .a-attach-file .a-file-icon {
    width: 14px;
    height: 14px;
    flex: 0 0 auto;
  }
  .a-attach-fname {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /*
   * The terminal agent is showing: the composer steps aside (kept mounted, so
   * the draft survives).
   */
  .a-compose.a-off {
    display: none;
  }
  /* Composer note when an attachment is rejected (too large). */
  .a-attach-error {
    flex: 0 0 auto;
    color: var(--error-text);
    font-size: 11px;
  }
  .a-file-hidden {
    display: none;
  }
  /*
   * Icon-only, so it needs less horizontal padding than the text buttons.
   * Height comes from the shared `.a-compose .a-btn` rule, so it always matches
   * Send/Stop. It is a secondary action, so it stays a subtle ghost
   * (transparent, muted icon) rather than a filled button - clearly quieter
   * than the Send button's solid orange. The 1px border is kept transparent so
   * the border-box height still matches Send.
   * NB: qualified with `.a-compose` so it outranks the shared `.a-btn` fill
   * (shared.css).
   */
  .a-compose .a-attach-btn {
    padding-left: 9px;
    padding-right: 9px;
    border-color: transparent;
    background: transparent;
    box-shadow: none;
    color: #8a8a93;
  }
  .a-compose .a-attach-btn:hover:not(:disabled) {
    background: var(--hover-bg);
    color: light-dark(#555, #d0d0d6);
  }
  .a-attach-icon {
    width: 18px;
    height: 18px;
    display: block;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  /*
   * Draggable divider between the message list and the composer. An 8px hit
   * strip sitting on the composer's top border, with a 2px line that accents on
   * hover.
   */
  .a-resize-y {
    position: absolute;
    top: -4px;
    left: 0;
    width: 100%;
    height: 8px;
    cursor: ns-resize;
    z-index: 5;
    touch-action: none;
  }
  .a-resize-y::before {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    top: 50%;
    transform: translateY(-50%);
    height: 2px;
    background: transparent;
    transition: background 0.12s ease;
  }
  .a-resize-y:hover::before,
  .a-resize-y:active::before {
    background: var(--accent);
  }
  /*
   * Selector is intentionally .a-composebox.a-input (two classes): the textarea
   * also carries .a-input, whose `font: inherit` shorthand resets font-family
   * back to the shell's system-ui. Matching both classes outranks .a-input so
   * the Verdana stack - and thus a size that matches the chat's .a-text -
   * actually wins the cascade.
   */
  .a-composebox.a-input {
    resize: none;
    min-height: 36px;
    /*
     * Fill the composer area, whose height is set by dragging the divider
     * above.
     */
    height: 100%;
    line-height: 1.4;
    /*
     * Match the chat message text (.a-text) so what you type reads the same as
     * what appears.
     */
    font-family: Verdana, 'DejaVu Sans', sans-serif;
  }
</style>
