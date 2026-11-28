<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Import's question about the folder's tweakable-data/ (the app data saved in
  the linked folder): replace this app's data with the folder's, or keep it - or
  why it can't go in. Settings > Version control > Import and the Git dialog's
  import step. `where` names its radio group; `alone` = the import holds data
  only (its heading says so already).
-->
<script lang="ts">
  import type { IncomingData } from '../../src/shell-bridge';
  import { getAssistantContext } from './context.svelte';
  import { dateTimeText } from './format';

  let {
    data,
    choice,
    onchoice,
    where,
    alone = false,
  }: {
    data: IncomingData;
    choice: 'replace' | 'keep';
    onchoice: (c: 'replace' | 'keep') => void;
    where: string;
    alone?: boolean;
  } = $props();

  const context = getAssistantContext();
  /**
   * When + where the data was saved ("Nov 5, 2026, 3:42 p.m. on laptop").
   */
  const from = $derived(
    [dateTimeText(context, data.savedAt), data.machine].filter(Boolean).join(context.t(' on ', ' sur ')),
  );
</script>

{#if data.problem === 'newer-format'}
  <p class="a-help"
    >{context.t(
      'The folder also holds data saved by a newer version of Tweakable - update Tweakable to restore it. Your current data is kept.',
      'Le dossier contient aussi des données enregistrées par une version plus récente de Tweakable - mettez Tweakable à jour pour les restaurer. Vos données actuelles sont conservées.',
    )}</p>
{:else if data.problem}
  <p class="a-help"
    >{context.t(
      'The folder also holds data that can’t be read (tweakable-data/meta.json) - your current data is kept.',
      'Le dossier contient aussi des données illisibles (tweakable-data/meta.json) - vos données actuelles sont conservées.',
    )}</p>
{:else if data.newer}
  <p class="a-help"
    >{context.t(
      `The folder also holds this app’s data${from ? ` (saved ${from})` : ''}, from a newer version of this app than the one here: it can’t go in with this code. Bring the newer code in first (pull it, then import), then the data. Your current data is kept.`,
      `Le dossier contient aussi les données de cette application${from ? ` (enregistrées le ${from})` : ''}, d’une version plus récente de l’application que celle d’ici : elles ne peuvent pas aller avec ce code. Apportez d’abord le code plus récent (récupérez-le, puis importez), puis les données. Vos données actuelles sont conservées.`,
    )}</p>
{:else}
  <div class="a-data-choice">
    {#if !alone}
      <span class="a-help"
        >{context.t(
          `The folder also holds this app’s data${from ? `, saved ${from}` : ''}${data.appVersion ? ` (version ${data.appVersion})` : ''}.`,
          `Le dossier contient aussi les données de cette application${from ? `, enregistrées le ${from}` : ''}${data.appVersion ? ` (version ${data.appVersion})` : ''}.`,
        )}</span>
    {:else if from || data.appVersion}
      <!-- Data only: the heading already says what it is - just when / where /
           which version. -->
      <span class="a-help"
        >{context.t(
          `Saved${from ? ` ${from}` : ''}${data.appVersion ? ` (version ${data.appVersion})` : ''}.`,
          `Enregistrées${from ? ` le ${from}` : ''}${data.appVersion ? ` (version ${data.appVersion})` : ''}.`,
        )}</span>
    {/if}
    <label
      ><input
        type="radio"
        name={`importData-${where}`}
        value="replace"
        checked={choice === 'replace'}
        onchange={() => onchoice('replace')} />
      {context.t(
        'Replace this app’s data with it - your current data is first saved as an export file',
        'Remplacer les données de cette application par celles-ci - vos données actuelles sont d’abord enregistrées dans un fichier d’export',
      )}</label
    >
    <label
      ><input
        type="radio"
        name={`importData-${where}`}
        value="keep"
        checked={choice === 'keep'}
        onchange={() => onchoice('keep')} />
      {context.t('Keep my current data', 'Garder mes données actuelles')}</label
    >
  </div>
{/if}

<style>
  /*
   * Import's question about the folder's data: the line about it, then the two
   * choices.
   */
  .a-data-choice {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 8px 0;
  }
  .a-data-choice label {
    display: flex;
    gap: 6px;
    align-items: baseline;
  }
</style>
