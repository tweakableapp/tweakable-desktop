<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  The camera button's dialog: a screenshot of the app (the window the user last
  used - app-capture.ts), shown in full BEFORE it goes anywhere, so the user
  sees exactly what the Assistant will see and who receives it. Nothing is sent
  from here: "Attach" puts it in the composer as a pending attachment (the
  chat - sent with the next message, still removable), or pastes its file's path
  into the terminal agent's prompt (sent when the user presses Enter there).
  Cancel forgets it. App.svelte opens it.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getAssistantContext } from './context.svelte';
  import { frOf } from './ai-text';
  import Modal from './Modal.svelte';
  import type { AppScreenshot } from '../../src/shell-bridge';

  let {
    terminalAgentName,
    recipient,
    onattach,
    oncancel,
  }: {
    /**
     * The terminal agent the shot goes to (Claude Code / Codex); null = the
     * chat.
     */
    terminalAgentName: string | null;
    /**
     * Who receives the image (the AI provider); null = a local model (it stays
     * on this computer).
     */
    recipient: string | null;
    onattach: (shot: Extract<AppScreenshot, { ok: true }>) => void;
    oncancel: () => void;
  } = $props();

  const context = getAssistantContext();
  let shot = $state<AppScreenshot | null>(null);
  let taking = $state(true);

  async function take(): Promise<void> {
    taking = true;
    try {
      shot = await window.shell.appScreenshot();
    } catch {
      shot = { ok: false, reason: 'failed' };
    } finally {
      taking = false;
    }
  }

  function cancel(): void {
    void window.shell.discardAppScreenshot();
    oncancel();
  }

  /**
   * Why there is no screenshot, and what to do.
   */
  function failureText(s: Extract<AppScreenshot, { ok: false }>): string {
    switch (s.reason) {
      case 'not-running':
        return context.t(
          'The app is not running, so there is nothing to take a screenshot of.',
          "L'application n'est pas lancée : il n'y a rien à capturer.",
          'Die App läuft nicht, es gibt also nichts für einen Screenshot.',
          'La app no está en ejecución, así que no hay nada que capturar.',
          'アプリが実行されていないため、スクリーンショットを撮る対象がありません。',
        );
      case 'no-window':
        return context.t(
          "The app has no window on screen. Open it, then try again.",
          "L'application n'a aucune fenêtre à l'écran. Ouvrez-la, puis réessayez.",
          'Die App hat kein Fenster auf dem Bildschirm. Öffne sie und versuche es dann erneut.',
          'La app no tiene ninguna ventana en pantalla. Ábrela y vuelve a intentarlo.',
          'アプリのウィンドウが画面にありません。開いてから、もう一度お試しください。',
        );
      case 'minimized':
        return context.t(
          "The app's window is minimized. Bring it back on screen, then try again.",
          "La fenêtre de l'application est réduite. Affichez-la à nouveau, puis réessayez.",
          'Das Fenster der App ist minimiert. Hol es wieder auf den Bildschirm und versuche es dann erneut.',
          'La ventana de la app está minimizada. Vuelve a mostrarla en pantalla y vuelve a intentarlo.',
          'アプリのウィンドウが最小化されています。画面に戻してから、もう一度お試しください。',
        );
      case 'empty':
        return context.t(
          "The app's window is not drawn yet. Wait a moment, then try again.",
          "La fenêtre de l'application n'est pas encore dessinée. Patientez un instant, puis réessayez.",
          'Das Fenster der App ist noch nicht gezeichnet. Warte einen Moment und versuche es dann erneut.',
          'La ventana de la app aún no se ha dibujado. Espera un momento y vuelve a intentarlo.',
          'アプリのウィンドウがまだ描画されていません。少し待ってから、もう一度お試しください。',
        );
      case 'too-large':
        return context.t(
          `The screenshot is larger than the attachment limit (${s.maxMB ?? 10} MB, Settings > Chat).`,
          `La capture dépasse la limite des pièces jointes (${s.maxMB ?? 10} Mo, Paramètres > Discussion).`,
          `Der Screenshot ist größer als die Anhangsgrenze (${s.maxMB ?? 10} MB, Einstellungen > Chat).`,
          `La captura de pantalla supera el límite de archivos adjuntos (${s.maxMB ?? 10} MB, Ajustes > Chat).`,
          `スクリーンショットが添付ファイルの上限（${s.maxMB ?? 10} MB、設定 > チャット）を超えています。`,
        );
      default:
        return context.t(
          'The screenshot could not be taken. Try again in a moment.',
          "La capture d'écran n'a pas pu être prise. Réessayez dans un instant.",
          'Der Screenshot konnte nicht aufgenommen werden. Versuche es gleich noch einmal.',
          'No se pudo tomar la captura de pantalla. Inténtalo de nuevo en un momento.',
          'スクリーンショットを撮れませんでした。しばらくしてからもう一度お試しください。',
        );
    }
  }

  onMount(() => {
    void take();
  });
</script>

<Modal small alert class="a-shot" labelledby="a-shot-title">
  <div class="a-leave-body">
    <h2 id="a-shot-title">
      {context.t('Send a screenshot of the app?', "Envoyer une capture d'écran de l'application ?", 'Einen Screenshot der App senden?', '¿Enviar una captura de pantalla de la app?', 'アプリのスクリーンショットを送信しますか？')}
    </h2>
    {#if taking}
      <p class="a-help">{context.t('Taking the screenshot...', 'Capture en cours...', 'Screenshot wird aufgenommen...', 'Tomando la captura de pantalla...', 'スクリーンショットを撮っています...')}</p>
    {:else if shot && shot.ok}
      <div class="a-shot-frame">
        <img src={shot.url} alt={context.t(
          'Screenshot of the app',
          "Capture d'écran de l'application",
          'Screenshot der App',
          'Captura de pantalla de la app',
          'アプリのスクリーンショット',
        )} />
      </div>
      <p class="a-shot-meta">
        {shot.title ? `${shot.title} - ` : ''}{shot.width} x {shot.height}
      </p>
      <p>
        {recipient
          ? context.t(
              `The Assistant will see this picture of your app: it is sent to ${recipient}. Check that it shows nothing you want to keep private.`,
              `L'Assistant verra cette image de votre application : elle est envoyée à ${recipient}. Vérifiez qu'elle ne montre rien que vous voulez garder privé.`,
              `Der Assistent sieht dieses Bild deiner App: Es wird an ${recipient} gesendet. Stelle sicher, dass es nichts zeigt, was du privat halten möchtest.`,
              `El asistente verá esta imagen de tu app: se envía a ${recipient}. Comprueba que no muestre nada que quieras mantener en privado.`,
              `アシスタントにはこのアプリの画像が見えます：画像は${recipient}に送信されます。非公開にしたいものが写っていないか確認してください。`,
            )
          : context.t(
              'The Assistant will see this picture of your app. It stays on this computer: your AI runs locally.',
              "L'Assistant verra cette image de votre application. Elle reste sur cet ordinateur : votre IA fonctionne localement.",
              'Der Assistent sieht dieses Bild deiner App. Es bleibt auf diesem Computer: Deine KI läuft lokal.',
              'El asistente verá esta imagen de tu app. Se queda en este equipo: tu IA se ejecuta localmente.',
              'アシスタントにはこのアプリの画像が見えます。画像はこのコンピューターから出ません：AIはローカルで動作しています。',
            )}
      </p>
      <p class="a-help">
        {terminalAgentName
          ? context.t(
              `Its file is pasted into ${terminalAgentName}'s prompt: it is sent when you press Enter there.`,
              `Son fichier est collé dans l'invite ${frOf(terminalAgentName)} : il est envoyé quand vous y appuyez sur Entrée.`,
              `Seine Datei wird in die Eingabe von ${terminalAgentName} eingefügt: Sie wird gesendet, wenn du dort Enter drückst.`,
              `Su archivo se pega en el prompt de ${terminalAgentName}: se envía cuando pulses Enter ahí.`,
              `そのファイルは${terminalAgentName}のプロンプトに貼り付けられます：そこでEnterを押すと送信されます。`,
            )
          : context.t(
              'It is attached to your next message: you can still remove it before you send.',
              "Elle est jointe à votre prochain message : vous pouvez encore la retirer avant l'envoi.",
              'Er ist an deine nächste Nachricht angehängt: Du kannst ihn vor dem Senden noch entfernen.',
              'Se adjunta a tu próximo mensaje: aún puedes quitarlo antes de enviarlo.',
              '次のメッセージに添付されています。送信前ならまだ削除できます。',
            )}
      </p>
    {:else if shot && !shot.ok}
      <p>{failureText(shot)}</p>
    {/if}
    <div class="a-btn-row a-leave-actions">
      {#if shot && shot.ok && !taking}
        {@const ok = shot}
        <button class="a-btn" type="button" onclick={() => onattach(ok)}
          >{terminalAgentName
            ? context.t(
                `Paste into ${terminalAgentName}`,
                `Coller dans ${terminalAgentName}`,
                `In ${terminalAgentName} einfügen`,
                `Pegar en ${terminalAgentName}`,
                `${terminalAgentName}に貼り付け`,
              )
            : context.t('Attach to my message', 'Joindre à mon message', 'An meine Nachricht anhängen', 'Adjuntar a mi mensaje', 'メッセージに添付')}</button>
        <button class="a-btn a-btn-ghost" type="button" onclick={() => void take()}
          >{context.t('Take it again', 'Reprendre la capture', 'Erneut aufnehmen', 'Repetir captura', '撮り直す')}</button>
      {:else if shot && !taking}
        <button class="a-btn" type="button" onclick={() => void take()}
          >{context.t('Try again', 'Réessayer', 'Erneut versuchen', 'Reintentar', '再試行')}</button>
      {/if}
      <button class="a-btn a-btn-ghost" type="button" onclick={cancel}
        >{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button>
    </div>
  </div>
</Modal>

<style>
  /* Wider than the other small dialogs: the picture is what the user checks. */
  :global(.a-settings.a-leave.a-shot) {
    width: min(760px, 100%);
  }
  .a-shot-frame {
    max-height: 55vh;
    overflow: auto;
    border: 1px solid var(--image-border);
    border-radius: 6px;
    background: var(--surface);
  }
  .a-shot-frame img {
    display: block;
    width: 100%;
    height: auto;
  }
  .a-shot-meta {
    margin: -4px 0 0;
    font-size: 11.5px;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
