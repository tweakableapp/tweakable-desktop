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

<h2>{context.t('Composer', 'Zone de saisie')}</h2>
<div class="a-field">
  <ToggleRow
    label={context.t('Press Enter to send', 'Appuyer sur Entrée pour envoyer')}
    help={context.t(
        'When off, Enter inserts a newline and Ctrl/Cmd+Enter sends.',
        'Désactivé, Entrée insère un saut de ligne et Ctrl/Cmd+Entrée envoie.',
      )}
    checked={panel.config?.enterSend ?? true}
    onchange={(on) => saveConfig(context, { enterSend: on })} />
</div>

<div class="a-field">
  <span class="a-label"
    >{context.t('Remember sent messages', 'Mémoriser les messages envoyés')}</span>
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
    )}</span>
</div>

<h2>{context.t('Attachments', 'Pièces jointes')}</h2>
<div class="a-field">
  <ToggleRow
    label={context.t('Keep uploaded files', 'Conserver les fichiers importés')}
    help={context.t(
        'Keep attached files with their conversation, so reopening it from History still has them. Off = files are deleted after each run. Deleting a conversation always deletes its files.',
        "Conserver les fichiers joints avec leur conversation, pour les retrouver en la rouvrant depuis l'historique. Désactivé = les fichiers sont supprimés après chaque exécution. Supprimer une conversation supprime toujours ses fichiers.",
      )}
    checked={panel.config?.keepUploads ?? true}
    onchange={(on) => saveConfig(context, { keepUploads: on })} />
  <button class="a-btn a-btn-ghost" type="button" onclick={revealUploads}
    >{context.t('Open uploads folder', 'Ouvrir le dossier des fichiers')}</button>
</div>

<div class="a-field">
  <span class="a-label"
    >{context.t('Max attachment size (MB)', 'Taille max des pièces jointes (Mo)')}</span>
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
    )}</span>
</div>
