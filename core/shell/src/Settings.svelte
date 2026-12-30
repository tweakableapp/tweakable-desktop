<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Settings: the frame around the sections - the section list (grouped: this
  app's, then the Kit-wide ones; locked to License while an expired trial needs
  a serial; the AI entry flags an AI not set up yet), its resize handle, the
  pane with the Settings toast, the section title. The section itself comes as
  children.
  Leaving a section goes through the leave guard (`onselect` / `onclose`,
  panel.svelte.ts guardLeave); its prompt shows here, above the frame.
-->
<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import { getAssistantContext } from './context.svelte';
  import Modal from './Modal.svelte';
  import {
    leave,
    leaveDiscard,
    leaveSave,
    panel,
    saveConfig,
    sectionGuard,
    settingsToasts,
    type SettingsSection,
  } from './panel.svelte';
  import LeaveDialog from './LeaveDialog.svelte';
  import { isMac } from './platform';
  import Toaster from './Toaster.svelte';

  let {
    sections,
    licenseLocked,
    aiNeedsSetup,
    aiLocked,
    onselect,
    onclose,
    children,
  }: {
    sections: { id: SettingsSection; label: string; global?: boolean }[];
    /**
     * An expired trial: only License can be opened, and Settings can't be
     * closed.
     */
    licenseLocked: boolean;
    /**
     * No usable AI (and not in terminal mode): the AI entry carries a warning.
     */
    aiNeedsSetup: boolean;
    /**
     * ...because the AI choice needs Tweakable Pro.
     */
    aiLocked: boolean;
    onselect: (id: SettingsSection) => void;
    onclose: () => void;
    children: Snippet;
  } = $props();

  const context = getAssistantContext();

  /**
   * Width of the section list, driven by dragging the divider at its right edge
   * (or the arrow keys on it).
   * Seeded from the persisted config and saved on drag end (panel.config
   * follows, so a reopened Settings keeps it). The drag also keeps the content
   * pane at least SET_PANE_MIN wide.
   */
  let setNavW = $state<number | null>(untrack(() => panel.config?.settingsNavW ?? null));
  let setBodyEl = $state<HTMLElement | null>(null);
  const SET_NAV_DEFAULT = 180;
  const SET_NAV_MIN = 120;
  const SET_NAV_MAX = 420;
  const SET_PANE_MIN = 320;

  function clampSetNavW(w: number): number {
    const body = setBodyEl?.getBoundingClientRect().width ?? Infinity;
    const max = Math.max(SET_NAV_MIN, Math.min(SET_NAV_MAX, body - SET_PANE_MIN));
    return Math.round(Math.max(SET_NAV_MIN, Math.min(max, w)));
  }

  function saveSetNavW(w: number) {
    setNavW = clampSetNavW(w);
    void saveConfig(context, { settingsNavW: setNavW }, false);
  }

  function onResizeSetNav(e: PointerEvent) {
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    const nav = handle.previousElementSibling as HTMLElement;
    const startX = e.clientX;
    const startW = nav.getBoundingClientRect().width;
    handle.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      setNavW = clampSetNavW(startW + (ev.clientX - startX));
    };
    const up = () => {
      handle.releasePointerCapture(e.pointerId);
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      if (setNavW != null) saveSetNavW(setNavW);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  }

  function onSetNavKey(e: KeyboardEvent) {
    const step = e.key === 'ArrowLeft' ? -16 : e.key === 'ArrowRight' ? 16 : 0;
    if (!step) return;
    e.preventDefault();
    saveSetNavW((setNavW ?? SET_NAV_DEFAULT) + step);
  }

  /**
   * The sections that set up the assistant itself, not the app: the only ones
   * that get the note under the title.
   */
  const ASSISTANT_ONLY_SECTIONS: ReadonlySet<string> = new Set([
    'assistant',
    'ai',
    'containment',
    'chat',
    'appearance',
  ]);
</script>

<Modal
  class="a-set-full"
  label={context.t('Settings', 'Paramètres', 'Einstellungen', 'Ajustes', '設定')}
  title={context.t('Settings', 'Paramètres', 'Einstellungen', 'Ajustes', '設定')}
  onclose={licenseLocked ? undefined : onclose}
  closeLabel={context.t('Close settings', 'Fermer les paramètres', 'Einstellungen schließen', 'Cerrar ajustes', '設定を閉じる')}>
  <div class="a-set-body" bind:this={setBodyEl}>
    <nav
      class="a-set-nav"
      style={setNavW != null ? `flex-basis: ${setNavW}px` : undefined}
      aria-label={context.t('Settings sections', 'Sections des paramètres', 'Einstellungsbereiche', 'Secciones de los ajustes', '設定のセクション')}>
      {#each sections as s, i}
        {#if s.global && !sections[i - 1]?.global}
          <hr class="a-set-nav-sep" />
        {/if}
        {@const navLocked = licenseLocked && s.id !== 'license'}
        <!-- The AI entry carries a warning icon (amber, like the "Configure the
             AI" banner) while no AI is usable: setting it up is the first thing
             to fix. Same readiness signal as the banner. -->
        {@const needsSetup = s.id === 'ai' && aiNeedsSetup && !navLocked}
        <button
          class="a-set-nav-item"
          class:active={panel.section === s.id}
          class:needs-setup={needsSetup}
          type="button"
          disabled={navLocked}
          aria-disabled={navLocked ? 'true' : undefined}
          title={navLocked
            ? context.t(
                'Enter your serial to unlock the rest of Settings.',
                'Saisissez votre numéro de série pour débloquer le reste des paramètres.',
                'Gib deine Seriennummer ein, um die restlichen Einstellungen freizuschalten.',
                'Escribe tu número de serie para desbloquear el resto de los ajustes.',
                'シリアル番号を入力して、設定の残りの部分をロック解除してください。',
              )
            : needsSetup
              ? aiLocked
                ? context.t(
                    'Your AI choice needs Tweakable Pro - register a Pro serial or pick another option.',
                    'Votre choix d\'IA demande Tweakable Pro - enregistrez un numéro de série Pro ou choisissez une autre option.',
                    'Deine KI-Wahl erfordert Tweakable Pro - registriere eine Pro-Seriennummer oder wähle eine andere Option.',
                    'Tu elección de IA necesita Tweakable Pro - registra un número de serie Pro o elige otra opción.',
                    '選択したAIにはTweakable Proが必要です：Proのシリアル番号を登録するか、別のオプションを選んでください。',
                  )
                : context.t(
                    'The AI is not set up yet - configure it first.',
                    "L'IA n'est pas encore configurée - configurez-la d'abord.",
                    'Die KI ist noch nicht eingerichtet - richte sie zuerst ein.',
                    'La IA aún no está configurada - configúrala primero.',
                    'AIがまだ設定されていません：先に設定してください。',
                  )
              : undefined}
          aria-current={panel.section === s.id ? 'true' : undefined}
          onclick={() => {
            if (!navLocked) onselect(s.id);
          }}
          >{s.label}{#if needsSetup}<svg
              class="a-set-nav-warn"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true">
              <path d="M12 9v4" />
              <path d="M12 17h.01" />
              <path
                d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
            </svg>{/if}</button>
      {/each}
    </nav>
    <!-- Drag to resize the section list (double-click resets it; arrow keys
         when focused). The width is remembered in the core config, like the
         composer height. A focusable separator is an ARIA widget (it carries
         aria-valuenow), which Svelte's a11y check doesn't know. -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_no_noninteractive_tabindex -->
    <div
      class="a-set-nav-resize"
      role="separator"
      tabindex="0"
      aria-orientation="vertical"
      aria-valuemin={SET_NAV_MIN}
      aria-valuemax={SET_NAV_MAX}
      aria-valuenow={setNavW ?? SET_NAV_DEFAULT}
      aria-label={context.t(
        'Resize the section list (double-click to reset)',
        'Redimensionner la liste des sections (double-clic pour réinitialiser)',
        'Größe der Bereichsliste ändern (Doppelklick zum Zurücksetzen)',
        'Cambiar el tamaño de la lista de secciones (doble clic para restablecer)',
        'セクション一覧のサイズを変更（ダブルクリックでリセット）',
      )}
      onpointerdown={onResizeSetNav}
      ondblclick={() => saveSetNavW(SET_NAV_DEFAULT)}
      onkeydown={onSetNavKey}></div>

    <div class="a-set-pane">
    <Toaster toaster={settingsToasts} place="pane" {isMac} />
    <div class="a-set-col">
  <h1 class="a-set-page-title">{sections.find((s) => s.id === panel.section)?.label}</h1>
  <!-- Only on the sections that really are about the assistant itself.
       Malleability (how changes reach the app, its runtime mode, "Clean up the
       code", "Run tests"), License (the app's trial / Tweakable Pro), Changes
       history + Version control (the app's own versions and code) and Global
       (the installed apps) are about the app, so the note would be wrong there.
  -->
  {#if ASSISTANT_ONLY_SECTIONS.has(panel.section)}
    <p class="a-set-note">
      {context.t(
        'These control the assistant and its shell - not the app you are building.',
        "Ceci contrôle l'assistant et son shell - pas l'application que vous construisez.",
        'Diese steuern den Assistenten und seine Shell - nicht die App, die du baust.',
        'Estos ajustes controlan el asistente y su shell - no la app que estás creando.',
        'これらはアシスタントとそのシェルを制御します（作成中のアプリではありません）。',
      )}
    </p>
  {/if}

  {@render children()}
    </div>
    </div>
  </div>
</Modal>

{#if leave.prompt}
  <!-- Leaving a section that holds a change not saved / applied yet
       (guardLeave). Above the frame. -->
  {@const guard = sectionGuard(leave.prompt.section)}
  {@const blocked = guard?.blocked?.() ?? ''}
  <LeaveDialog
    apply={!!guard?.byRestart}
    items={leave.prompt.items}
    busy={leave.busy}
    error={leave.error}
    saveDisabled={!!guard?.busy?.() || !!blocked}
    blockedHint={blocked}
    onsave={leaveSave}
    ondiscard={leaveDiscard}
    onstay={() => (leave.prompt = null)} />
{/if}
