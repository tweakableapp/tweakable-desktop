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
  const from = $derived.by(() => {
    const at = dateTimeText(context, data.savedAt);
    const machine = data.machine;
    if (!at || !machine) return at || machine || '';
    return context.t(`${at} on ${machine}`, `${at} sur ${machine}`, `${at} auf ${machine}`, `${at} en ${machine}`, `${machine}で${at}`);
  });
  /**
   * " (version 1.4.2)" after the data's description, '' when unknown.
   */
  const dataVersion = $derived(
    data.appVersion
      ? context.t(` (version ${data.appVersion})`, ` (version ${data.appVersion})`, ` (Version ${data.appVersion})`, ` (versión ${data.appVersion})`, `（バージョン${data.appVersion}）`)
      : '',
  );
</script>

{#if data.problem === 'newer-format'}
  <p class="a-help"
    >{context.t(
      'The folder also holds data saved by a newer version of Tweakable - update Tweakable to restore it. Your current data is kept.',
      'Le dossier contient aussi des données enregistrées par une version plus récente de Tweakable - mettez Tweakable à jour pour les restaurer. Vos données actuelles sont conservées.',
      'Der Ordner enthält auch Daten, die von einer neueren Version von Tweakable gespeichert wurden - aktualisiere Tweakable, um sie wiederherzustellen. Deine aktuellen Daten bleiben erhalten.',
      'La carpeta también contiene datos guardados por una versión más reciente de Tweakable - actualiza Tweakable para restaurarlos. Tus datos actuales se conservan.',
      'フォルダーには、新しいバージョンのTweakableで保存されたデータもあります：復元するにはTweakableを更新してください。現在のデータは保持されます。',
    )}</p>
{:else if data.problem}
  <p class="a-help"
    >{context.t(
      'The folder also holds data that can’t be read (tweakable-data/meta.json) - your current data is kept.',
      'Le dossier contient aussi des données illisibles (tweakable-data/meta.json) - vos données actuelles sont conservées.',
      'Der Ordner enthält auch Daten, die nicht gelesen werden können (tweakable-data/meta.json) - deine aktuellen Daten bleiben erhalten.',
      'La carpeta también contiene datos que no se pueden leer (tweakable-data/meta.json) - tus datos actuales se conservan.',
      'フォルダーには、読み取れないデータ（tweakable-data/meta.json）もあります：現在のデータは保持されます。',
    )}</p>
{:else if data.newer}
  <p class="a-help"
    >{(from
      ? context.t(
          `The folder also holds this app’s data (saved ${from}), from a newer version of this app than the one here: it can’t go in with this code. Bring the newer code in first (pull it, then import), then the data. Your current data is kept.`,
          `Le dossier contient aussi les données de cette application (enregistrées le ${from}), d’une version plus récente de l’application que celle d’ici : elles ne peuvent pas aller avec ce code. Apportez d’abord le code plus récent (récupérez-le, puis importez), puis les données. Vos données actuelles sont conservées.`,
          `Der Ordner enthält auch die Daten dieser App (gespeichert am ${from}), aus einer neueren Version dieser App als der hier: Sie passen nicht zu diesem Code. Hol zuerst den neueren Code (pullen, dann importieren), dann die Daten. Deine aktuellen Daten bleiben erhalten.`,
          `La carpeta también contiene los datos de esta app (guardados el ${from}), de una versión de esta app más reciente que la de aquí: no pueden entrar con este código. Trae primero el código más reciente (haz pull y luego importa), y después los datos. Tus datos actuales se conservan.`,
          `フォルダーには、このアプリのデータ（${from}に保存）もありますが、ここにあるものより新しいバージョンのアプリのものです：このコードと一緒には取り込めません。先に新しいコードを取り込み（プルしてからインポート）、その後データを取り込んでください。現在のデータは保持されます。`,
        )
      : context.t(
          'The folder also holds this app’s data, from a newer version of this app than the one here: it can’t go in with this code. Bring the newer code in first (pull it, then import), then the data. Your current data is kept.',
          'Le dossier contient aussi les données de cette application, d’une version plus récente de l’application que celle d’ici : elles ne peuvent pas aller avec ce code. Apportez d’abord le code plus récent (récupérez-le, puis importez), puis les données. Vos données actuelles sont conservées.',
          'Der Ordner enthält auch die Daten dieser App, aus einer neueren Version dieser App als der hier: Sie passen nicht zu diesem Code. Hol zuerst den neueren Code (pullen, dann importieren), dann die Daten. Deine aktuellen Daten bleiben erhalten.',
          'La carpeta también contiene los datos de esta app, de una versión de esta app más reciente que la de aquí: no pueden entrar con este código. Trae primero el código más reciente (haz pull y luego importa), y después los datos. Tus datos actuales se conservan.',
          'フォルダーには、このアプリのデータもありますが、ここにあるものより新しいバージョンのアプリのものです：このコードと一緒には取り込めません。先に新しいコードを取り込み（プルしてからインポート）、その後データを取り込んでください。現在のデータは保持されます。',
        ))}</p>
{:else}
  <div class="a-data-choice">
    {#if !alone}
      <span class="a-help"
        >{(from
          ? context.t(
              `The folder also holds this app’s data, saved ${from}${dataVersion}.`,
              `Le dossier contient aussi les données de cette application, enregistrées le ${from}${dataVersion}.`,
              `Der Ordner enthält auch die Daten dieser App, gespeichert am ${from}${dataVersion}.`,
              `La carpeta también contiene los datos de esta app, guardados el ${from}${dataVersion}.`,
              `フォルダーには、${from}に保存されたこのアプリのデータ${dataVersion}もあります。`,
            )
          : context.t(
              `The folder also holds this app’s data${dataVersion}.`,
              `Le dossier contient aussi les données de cette application${dataVersion}.`,
              `Der Ordner enthält auch die Daten dieser App${dataVersion}.`,
              `La carpeta también contiene los datos de esta app${dataVersion}.`,
              `フォルダーには、このアプリのデータ${dataVersion}もあります。`,
            ))}</span>
    {:else if from || data.appVersion}
      <!-- Data only: the heading already says what it is - just when / where /
           which version. -->
      <span class="a-help"
        >{(from
          ? context.t(
              `Saved ${from}${dataVersion}.`,
              `Enregistrées le ${from}${dataVersion}.`,
              `Gespeichert am ${from}${dataVersion}.`,
              `Guardados el ${from}${dataVersion}.`,
              `保存日時：${from}${dataVersion}。`,
            )
          : context.t(
              `Saved${dataVersion}.`,
              `Enregistrées${dataVersion}.`,
              `Gespeichert${dataVersion}.`,
              `Guardados${dataVersion}.`,
              `保存済み${dataVersion}。`,
            ))}</span>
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
        'Die Daten dieser App damit ersetzen - deine aktuellen Daten werden zuerst als Exportdatei gesichert',
        'Reemplazar los datos de esta app con ellos - tus datos actuales se guardan primero como archivo de exportación',
        'このアプリのデータをこれで置き換える：現在のデータは先にエクスポートファイルとして保存されます',
      )}</label
    >
    <label
      ><input
        type="radio"
        name={`importData-${where}`}
        value="keep"
        checked={choice === 'keep'}
        onchange={() => onchoice('keep')} />
      {context.t('Keep my current data', 'Garder mes données actuelles', 'Meine aktuellen Daten behalten', 'Conservar mis datos actuales', '現在のデータを残す')}</label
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
