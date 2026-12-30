<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!-- Settings > Appearance: the panel's language, theme, and what its titlebar
     and toolbar show (panel.svelte.ts). -->
<script lang="ts">
  import { offeredLangs, type Lang } from '../../src/i18n';
  import { getAssistantContext } from './context.svelte';
  import { flashSaved, panel } from './panel.svelte';
  import ToggleRow from './ToggleRow.svelte';

  const context = getAssistantContext();

  async function setLang(next: Lang) {
    context.setLang(await window.shell.setAssistantLang(next));
    flashSaved(context);
  }

  async function setTheme(next: 'system' | 'light' | 'dark') {
    panel.theme = await window.shell.setAssistantTheme(next);
    flashSaved(context);
  }

  async function setZoomControlVisible(next: boolean) {
    panel.zoomControlVisible = await window.shell.setAssistantZoomControl(next);
    flashSaved(context);
  }

  async function setDevToolsButtonVisible(next: boolean) {
    panel.devToolsButtonVisible = await window.shell.setAssistantDevToolsButton(next);
    flashSaved(context);
  }
</script>

<h2>{context.t('Language', 'Langue', 'Sprache', 'Idioma', '言語')}</h2>
<p class="a-help">
  {context.t(
    'The assistant panel language. The app you are building has its own language (Settings > General in the app window).',
    "La langue du panneau de l'assistant. L'application que vous construisez a sa propre langue (Paramètres > Général dans la fenêtre de l'application).",
    'Die Sprache des Assistent-Bereichs. Die App, die du baust, hat ihre eigene Sprache (Einstellungen > Allgemein im App-Fenster).',
    'El idioma del panel del asistente. La app que estás creando tiene su propio idioma (Ajustes > General en la ventana de la app).',
    'アシスタントパネルの言語です。作成中のアプリには独自の言語があります（アプリのウィンドウの設定 > 一般）。',
  )}
</p>
<div class="a-field">
  <span class="a-label">{context.t('Interface language', "Langue de l'interface", 'Sprache der Oberfläche', 'Idioma de la interfaz', '表示言語')}</span>
  <!-- Each language in its own name (src/i18n.ts LANGS). -->
  {#each offeredLangs() as l (l.code)}
    <label lang={l.code}
      ><input
        type="radio"
        name="lang"
        checked={context.getCurrentLang() === l.code}
        onchange={() => setLang(l.code)} /> {l.name}</label
    >
  {/each}
</div>
<hr class="a-set-div" />
<h2 class="a-subhead">{context.t('Display', 'Affichage', 'Anzeige', 'Visualización', '表示')}</h2>
<p class="a-help">
  {context.t(
    'Applies to the assistant panel only. The app you are building has its own theme (Settings > Appearance in the app window).',
    "S'applique au panneau de l'assistant uniquement. L'application que vous construisez a son propre thème (Paramètres > Apparence dans la fenêtre de l'application).",
    'Gilt nur für den Assistent-Bereich. Die App, die du baust, hat ihr eigenes Design (Einstellungen > Darstellung im App-Fenster).',
    'Solo se aplica al panel del asistente. La app que estás creando tiene su propio tema (Ajustes > Apariencia en la ventana de la app).',
    'アシスタントパネルにのみ適用されます。作成中のアプリには独自のテーマがあります（アプリウィンドウの設定 > 外観）。',
  )}
</p>
<div class="a-field">
  <span class="a-label">{context.t('Theme', 'Thème', 'Design', 'Tema', 'テーマ')}</span>
  <label
    ><input
      type="radio"
      name="theme"
      checked={panel.theme === 'system'}
      onchange={() => setTheme('system')} /> {context.t('System', 'Système', 'System', 'Sistema', 'システム')}</label
  >
  <label
    ><input
      type="radio"
      name="theme"
      checked={panel.theme === 'light'}
      onchange={() => setTheme('light')} /> {context.t('Light', 'Clair', 'Hell', 'Claro', 'ライト')}</label
  >
  <label
    ><input
      type="radio"
      name="theme"
      checked={panel.theme === 'dark'}
      onchange={() => setTheme('dark')} /> {context.t('Dark', 'Sombre', 'Dunkel', 'Oscuro', 'ダーク')}</label
  >
</div>
<div class="a-field">
  <span class="a-label">{context.t('Title bar', 'Barre de titre', 'Titelleiste', 'Barra de título', 'タイトルバー')}</span>
  <ToggleRow
    label={context.t('Show zoom control', 'Afficher le contrôle de zoom', 'Zoom-Steuerung anzeigen', 'Mostrar control de zoom', 'ズームコントロールを表示')}
    help={context.t(
        'When hidden, you can still zoom with Ctrl + mouse wheel.',
        'Une fois masqué, vous pouvez toujours zoomer avec Ctrl + molette.',
        'Wenn sie ausgeblendet ist, kannst du weiterhin mit Ctrl + Mausrad zoomen.',
        'Si está oculto, puedes seguir haciendo zoom con Ctrl + rueda del ratón.',
        '非表示にしても、Ctrl+マウスホイールでズームできます。',
      )}
    checked={panel.zoomControlVisible}
    onchange={setZoomControlVisible} />
</div>
<div class="a-field">
  <span class="a-label">{context.t('Toolbar', "Barre d'outils", 'Symbolleiste', 'Barra de herramientas', 'ツールバー')}</span>
  <ToggleRow
    label={context.t('Show the "Dev Tools" button', 'Afficher le bouton « Outils dev »', 'Schaltfläche „Entwicklertools“ anzeigen', 'Mostrar el botón “Herramientas de desarrollo”', '「開発者ツール」ボタンを表示')}
    help={context.t(
        'It opens the developer tools of the app you are building - for developers.',
        "Il ouvre les outils de développement de l'application que vous construisez - pour les développeurs.",
        'Sie öffnet die Entwicklerwerkzeuge der App, die du baust - für Entwickler.',
        'Abre las herramientas de desarrollo de la app que estás creando, para desarrolladores.',
        '作成中のアプリの開発者ツールを開きます（開発者向け）。',
      )}
    checked={panel.devToolsButtonVisible}
    onchange={setDevToolsButtonVisible} />
</div>
