<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!-- Settings > Appearance: the panel's language, theme, and what its titlebar
     and toolbar show (panel.svelte.ts). -->
<script lang="ts">
  import { getAssistantContext } from './context.svelte';
  import { flashSaved, panel } from './panel.svelte';
  import ToggleRow from './ToggleRow.svelte';

  const context = getAssistantContext();

  async function setLang(next: 'en' | 'fr') {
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

<h2>{context.t('Language', 'Langue')}</h2>
<p class="a-help">
  {context.t(
    'The assistant panel language. The app you are building has its own language (Settings > General in the app window).',
    "La langue du panneau de l'assistant. L'application que vous construisez a sa propre langue (Paramètres > Général dans la fenêtre de l'application).",
  )}
</p>
<div class="a-field">
  <span class="a-label">{context.t('Interface language', "Langue de l'interface")}</span>
  <label
    ><input
      type="radio"
      name="lang"
      checked={context.getCurrentLang() === 'en'}
      onchange={() => setLang('en')} /> English</label
  >
  <label
    ><input
      type="radio"
      name="lang"
      checked={context.getCurrentLang() === 'fr'}
      onchange={() => setLang('fr')} /> Français</label
  >
</div>
<hr class="a-set-div" />
<h2 class="a-subhead">{context.t('Display', 'Affichage')}</h2>
<p class="a-help">
  {context.t(
    'Applies to the assistant panel only. The app you are building has its own theme (Settings > Appearance in the app window).',
    "S'applique au panneau de l'assistant uniquement. L'application que vous construisez a son propre thème (Paramètres > Apparence dans la fenêtre de l'application).",
  )}
</p>
<div class="a-field">
  <span class="a-label">{context.t('Theme', 'Thème')}</span>
  <label
    ><input
      type="radio"
      name="theme"
      checked={panel.theme === 'system'}
      onchange={() => setTheme('system')} /> {context.t('System', 'Système')}</label
  >
  <label
    ><input
      type="radio"
      name="theme"
      checked={panel.theme === 'light'}
      onchange={() => setTheme('light')} /> {context.t('Light', 'Clair')}</label
  >
  <label
    ><input
      type="radio"
      name="theme"
      checked={panel.theme === 'dark'}
      onchange={() => setTheme('dark')} /> {context.t('Dark', 'Sombre')}</label
  >
</div>
<div class="a-field">
  <span class="a-label">{context.t('Title bar', 'Barre de titre')}</span>
  <ToggleRow
    label={context.t('Show zoom control', 'Afficher le contrôle de zoom')}
    help={context.t(
        'When hidden, you can still zoom with Ctrl + mouse wheel.',
        'Une fois masqué, vous pouvez toujours zoomer avec Ctrl + molette.',
      )}
    checked={panel.zoomControlVisible}
    onchange={setZoomControlVisible} />
</div>
<div class="a-field">
  <span class="a-label">{context.t('Toolbar', "Barre d'outils")}</span>
  <ToggleRow
    label={context.t('Show the "Dev Tools" button', 'Afficher le bouton « Outils dev »')}
    help={context.t(
        'It opens the developer tools of the app you are building - for developers.',
        "Il ouvre les outils de développement de l'application que vous construisez - pour les développeurs.",
      )}
    checked={panel.devToolsButtonVisible}
    onchange={setDevToolsButtonVisible} />
</div>
