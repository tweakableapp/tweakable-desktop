<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!-- Settings > Chat: the composer (Enter sends, how many sent messages the up
     arrow recalls) and attachments. -->
<script lang="ts">
  import { getAssistantContext } from './context.svelte';
  import { panel, saveConfig } from './panel.svelte';
  import ToggleRow from './ToggleRow.svelte';

  let {
    onhistorymax,
  }: {
    /**
     * The recall limit was saved: App trims the composer's in-memory list to
     * it.
     */
    onhistorymax: (max: number) => void;
  } = $props();

  const context = getAssistantContext();

  async function revealUploads() {
    await window.assistant.revealUploads();
  }

  /**
   * Max attachment size (MB). The core clamps to a sane range; we just send the
   * number.
   */
  async function setUploadMax(mb: number) {
    if (!Number.isFinite(mb)) return;
    await saveConfig(context, { uploadMaxMB: mb });
  }

  /**
   * How many sent messages the composer remembers for up-arrow recall (0-1000,
   * 0 = off). The core clamps + prunes; App trims the in-memory list to match
   * so recall respects it right away.
   */
  async function setChatHistoryMax(n: number) {
    if (!Number.isFinite(n)) return;
    onhistorymax((await saveConfig(context, { chatHistoryMax: n })).chatHistoryMax);
  }
</script>

<h2>{context.t('Composer', 'Zone de saisie', 'Eingabefeld', 'Cuadro de mensaje', '入力欄')}</h2>
<div class="a-field">
  <ToggleRow
    label={context.t('Press Enter to send', 'Appuyer sur Entrée pour envoyer', 'Mit Enter senden', 'Pulsa Enter para enviar', 'Enterで送信')}
    help={context.t(
        'When off, Enter inserts a newline and Ctrl/Cmd+Enter sends.',
        'Désactivé, Entrée insère un saut de ligne et Ctrl/Cmd+Entrée envoie.',
        'Wenn deaktiviert, fügt Enter einen Zeilenumbruch ein und Ctrl/Cmd+Enter sendet.',
        'Si está desactivado, Enter inserta un salto de línea y Ctrl/Cmd+Enter envía.',
        'オフにすると、Enterで改行し、Ctrl/Cmd+Enterで送信します。',
      )}
    checked={panel.config?.enterSend ?? true}
    onchange={(on) => saveConfig(context, { enterSend: on })} />
</div>

<div class="a-field">
  <span class="a-label"
    >{context.t('Remember sent messages', 'Mémoriser les messages envoyés', 'Gesendete Nachrichten merken', 'Recordar los mensajes enviados', '送信したメッセージを記憶')}</span>
  <input
    class="a-input"
    type="number"
    min="0"
    max="1000"
    step="1"
    value={panel.config?.chatHistoryMax ?? 50}
    onchange={(e) => setChatHistoryMax(Number(e.currentTarget.value))} />
  <span class="a-help"
    >{context.t(
      'How many sent messages to keep so the up arrow in the composer can recall them for a quick resend, like a terminal. 0-1000; 0 turns recall off.',
      "Nombre de messages envoyés à conserver pour que la flèche haut dans la zone de saisie puisse les rappeler et les renvoyer rapidement, comme dans un terminal. 0 à 1000 ; 0 désactive le rappel.",
      'Wie viele gesendete Nachrichten aufbewahrt werden, damit die Pfeil-nach-oben-Taste im Eingabefeld sie wie in einem Terminal zum schnellen erneuten Senden zurückholen kann. 0-1000; 0 schaltet das Zurückholen aus.',
      'Cuántos mensajes enviados conservar para que la flecha hacia arriba en el cuadro de mensaje pueda recuperarlos y reenviarlos rápido, como en una terminal. 0-1000; 0 desactiva la recuperación.',
      'ターミナルのように、入力欄で上矢印キーを押して呼び出し、すばやく再送信できるよう保持する送信済みメッセージの数です。0～1000。0で呼び出しをオフにします。',
    )}</span>
</div>

<h2>{context.t('Attachments', 'Pièces jointes', 'Anhänge', 'Archivos adjuntos', '添付ファイル')}</h2>
<div class="a-field">
  <ToggleRow
    label={context.t('Keep uploaded files', 'Conserver les fichiers importés', 'Hochgeladene Dateien behalten', 'Conservar los archivos subidos', 'アップロードしたファイルを保持')}
    help={context.t(
        'Keep attached files with their conversation, so reopening it from History still has them. Off = files are deleted after each run. Deleting a conversation always deletes its files.',
        "Conserver les fichiers joints avec leur conversation, pour les retrouver en la rouvrant depuis l'historique. Désactivé = les fichiers sont supprimés après chaque exécution. Supprimer une conversation supprime toujours ses fichiers.",
        'Angehängte Dateien bei ihrer Unterhaltung behalten, damit sie beim erneuten Öffnen aus dem Verlauf noch da sind. Aus = Dateien werden nach jedem Durchlauf gelöscht. Beim Löschen einer Unterhaltung werden ihre Dateien immer gelöscht.',
        'Conserva los archivos adjuntos con su conversación, para que sigan ahí al reabrirla desde el Historial. Desactivado = los archivos se eliminan después de cada ejecución. Eliminar una conversación siempre elimina sus archivos.',
        '添付ファイルを会話と一緒に保持し、履歴から開き直したときにも残るようにします。オフにすると、ファイルは実行のたびに削除されます。会話を削除すると、そのファイルも必ず削除されます。',
      )}
    checked={panel.config?.keepUploads ?? true}
    onchange={(on) => saveConfig(context, { keepUploads: on })} />
  <button class="a-btn a-btn-ghost" type="button" onclick={revealUploads}
    >{context.t('Open uploads folder', 'Ouvrir le dossier des fichiers', 'Upload-Ordner öffnen', 'Abrir la carpeta de subidas', 'アップロードフォルダーを開く')}</button>
</div>

<div class="a-field">
  <span class="a-label"
    >{context.t('Max attachment size (MB)', 'Taille max des pièces jointes (Mo)', 'Max. Anhanggröße (MB)', 'Tamaño máximo de archivo adjunto (MB)', '添付ファイルの最大サイズ（MB）')}</span>
  <input
    class="a-input"
    type="number"
    min="1"
    max="100"
    step="1"
    value={panel.config?.uploadMaxMB ?? 10}
    onchange={(e) => setUploadMax(Number(e.currentTarget.value))} />
  <span class="a-help"
    >{context.t(
      'The largest file you can attach for the assistant to save into the app. 1-100 MB.',
      "La taille maximale d'un fichier joint que l'assistant peut enregistrer dans l'application. 1 à 100 Mo.",
      'Die größte Datei, die du anhängen kannst, damit der Assistent sie in der App speichert. 1-100 MB.',
      'El archivo más grande que puedes adjuntar para que el asistente lo guarde en la app. 1-100 MB.',
      'アシスタントがアプリに保存できるよう、添付できるファイルの最大サイズです。1～100MB。',
    )}</span>
</div>
