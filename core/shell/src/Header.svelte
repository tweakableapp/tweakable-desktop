<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  The assistant's titlebar: the app it belongs to (icon + name, a card with both
  on hover - so two open assistants tell apart), the Tweakable mark + title
  (with Pro, the licensee's name), the trial and network warning pills,
  Settings, the "always in front" pin, the zoom control, and the window controls
  (none on macOS, which has its own).
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getAssistantContext } from './context.svelte';
  import { net, outsideGuard } from './containment.svelte';
  import { guardHolds, guardTitle } from './outside-guard-text';
  import { license } from './license.svelte';
  import { GLYPH_PATH } from './icons.svelte';
  import { isMac } from './platform';
  import type { AssistantAppIdentity } from '../../src/shell-bridge';
  import { guardLeave, panel, setZoom, ZOOM_MAX, ZOOM_MIN, ZOOM_STEP } from './panel.svelte';

  let {
    onsettings,
    onlicense,
    onnet,
  }: {
    /**
     * The Settings icon (App toggles Settings, through its trial lock and the
     * leave guard).
     */
    onsettings: () => void;
    /**
     * The trial pill: Settings > License.
     */
    onlicense: () => void;
    /**
     * The network pill: Settings > Containment.
     */
    onnet: () => void;
  } = $props();

  const context = getAssistantContext();

  /**
   * The titlebar's network warning pill (net.info: containment.svelte.ts, App
   * seeds it on mount + follows the core's pushes). Show it when the machine
   * can't confine the agent's network (old kernel) AND we're not in the normal
   * broker mode, OR when a confined run's outbound UDP isn't actually blocked
   * (Linux: the egress broker's bridge into the empty network namespace is
   * down, so the run falls back to the TCP-only Landlock cage).
   */
  let showNetPill = $derived(
    !!net.info && ((!net.info.confinable && net.info.mode !== 'broker') || !net.info.udpContained),
  );

  /**
   * The assistant's titlebar. With Pro it names the licensee (a long name ends
   * in an ellipsis; the tooltip shows it whole).
   */
  let assistantTitle = $derived(
    license.info?.pro
      ? context.t(
          `Tweakable Pro - Registered to: ${license.info.pro.registeredName}`,
          `Tweakable Pro - Enregistrée à : ${license.info.pro.registeredName}`,
          `Tweakable Pro - Registriert für: ${license.info.pro.registeredName}`,
          `Tweakable Pro - Registrado a nombre de: ${license.info.pro.registeredName}`,
          `Tweakable Pro（登録者：${license.info.pro.registeredName}）`,
        )
      : context.t('Tweakable - assistant', 'Tweakable - assistant', 'Tweakable - Assistent', 'Tweakable - asistente', 'Tweakable：アシスタント'),
  );
  /**
   * The same title in parts (the words, the colon, the licensee's name), so the
   * words can give way in a narrow window while the colon + the name stay in
   * view.
   */
  let titleLead = $derived(
    license.info?.pro
      ? context.t('Tweakable Pro - Registered to', 'Tweakable Pro - Enregistrée à', 'Tweakable Pro - Registriert für', 'Tweakable Pro - Registrado a nombre de', 'Tweakable Pro：登録者')
      : assistantTitle,
  );

  /**
   * The app this assistant belongs to (its running copy's manifest name + icon;
   * the core pushes a change after an apply). The name is agent-editable text:
   * shown as text only, and capped so it never pushes the Pro licensee's name
   * out of view.
   */
  let appIdentity = $state<AssistantAppIdentity>({ name: '', icon: null, glyph: null });
  let appName = $derived(appIdentity.name || context.t('This app', 'Cette application', 'Diese App', 'Esta app', 'このアプリ'));

  /**
   * The maximize state, so the custom max/restore button tracks the real
   * window.
   */
  let maximized = $state(false);
  /**
   * Whether the assistant window is pinned "always in front" (the titlebar pin
   * toggle).
   */
  let pinned = $state(false);

  /**
   * Toggle the "always in front" pin: the assistant window stays above other
   * windows (so clicking the app leaves the assistant on top).
   * setAssistantPinned persists it + applies it live in the core; we mirror the
   * resolved value back for the button's on/off state.
   */
  async function togglePin() {
    pinned = await window.shell.setAssistantPinned(!pinned);
  }

  onMount(() => {
    void window.shell.winIsMaximized().then((m) => (maximized = m));
    const offMaximized = window.shell.onMaximized((m) => (maximized = m));
    void window.shell.getAssistantPinned().then((p) => (pinned = p));
    void window.shell.getAppIdentity().then((id) => (appIdentity = id));
    const offAppIdentity = window.shell.onAppIdentity((id) => (appIdentity = id));
    return () => {
      offMaximized();
      offAppIdentity();
    };
  });
</script>

<header class="a-header" class:is-mac={isMac} style="--a-zoom: {panel.zoom}">
  <span class="a-brand">
    <!-- The app this assistant belongs to. no-drag so it gets the hover (a drag
         region swallows the mouse). -->
    <span class="a-app" role="img" aria-label={context.t(
      `Assistant for ${appName}`,
      `Assistant de ${appName}`,
      `Assistent für ${appName}`,
      `Asistente de ${appName}`,
      `${appName}のアシスタント`,
    )}>
      {#snippet appIcon(size: 'chip' | 'card')}
        <span
          class="a-app-icon"
          class:has-img={!!appIdentity.icon || (size === 'chip' && !!appIdentity.glyph)}
          class:has-glyph={size === 'chip' && !!appIdentity.glyph}
          data-size={size}
        >
          {#if size === 'chip' && appIdentity.glyph}
            <!-- On the bar: the icon's inner shape alone, in the bar's text
                 color (the hover card keeps the real icon). -->
            <span class="a-app-glyph" style:--a-glyph={`url("${appIdentity.glyph}")`}></span>
          {:else if appIdentity.icon}
            <img src={appIdentity.icon} alt="" draggable="false" />
          {:else}
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <path d="M3 9h18" />
              <path d="M7 6.5h.01M10 6.5h.01" />
            </svg>
          {/if}
        </span>
      {/snippet}
      {@render appIcon('chip')}
      <span class="a-app-name">{appName}</span>
      <span class="a-app-card" aria-hidden="true">
        {@render appIcon('card')}
        <span class="a-app-card-text">
          <span class="a-app-card-name">{appName}</span>
          <span class="a-app-card-sub">{context.t(
            'This assistant changes this app',
            'Cet assistant modifie cette application',
            'Dieser Assistent ändert diese App',
            'Este asistente modifica esta app',
            'このアシスタントはこのアプリを変更します',
          )}</span>
        </span>
      </span>
    </span>
    <span class="a-sep" aria-hidden="true"></span>
    <svg class="a-mark" viewBox="0 0 24 24" aria-hidden="true">
      <path d={GLYPH_PATH} fill="currentColor" />
      <circle cx="14.75" cy="10" r="1.48" fill="currentColor" />
    </svg>
    <!-- With Pro, the licensee's name is always in view (core-owned: neither
         the user nor the agent can hide it). -->
    <span class="a-title" class:is-pro={!!license.info?.pro} title={assistantTitle}>
      <span class="a-title-lead">{titleLead}</span>
      {#if license.info?.pro}
        <span class="a-title-colon">{context.t(':', '\u00a0:', ':', ':', '：')}</span>
        <span class="a-title-name">{license.info.pro.registeredName}</span>
      {/if}
    </span>
  </span>
  <div class="a-actions">
    {#if license.info?.badge && (license.info.badge.kind === 'trial' || license.info.badge.kind === 'expired')}
      <button
        class="a-netpill"
        type="button"
        data-kind={license.info.badge.kind === 'expired' ? 'danger' : 'warn'}
        onclick={onlicense}
        title={context.t(
          'This is a paid app on trial. Click to enter your serial.',
          "Ceci est une application payante en essai. Cliquez pour saisir votre numéro de série.",
          'Das ist eine kostenpflichtige App in der Testphase. Klicke, um deine Seriennummer einzugeben.',
          'Esta es una app de pago en prueba. Haz clic para escribir tu número de serie.',
          'これは試用期間中の有料アプリです。クリックしてシリアル番号を入力してください。',
        )}>
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true">
          <circle cx="7.5" cy="15.5" r="4.5" />
          <path d="M10.7 12.3 21 2" />
          <path d="M17 6l3 3" />
          <path d="M14 9l3 3" />
        </svg>
        <span
          >{license.info.badge.kind === 'expired'
            ? context.t('Trial ended', 'Essai terminé', 'Testphase abgelaufen', 'Prueba terminada', '試用期間終了')
            : context.t(
                `Trial - ${license.info.badge.trialDaysLeft ?? 0}d`,
                `Essai - ${license.info.badge.trialDaysLeft ?? 0}j`,
                `Testphase - ${license.info.badge.trialDaysLeft ?? 0} T.`,
                `Prueba - ${license.info.badge.trialDaysLeft ?? 0}d`,
                `試用期間：残り${license.info.badge.trialDaysLeft ?? 0}日`,
              )}</span>
      </button>
    {/if}
    {#if outsideGuard.state && guardHolds(outsideGuard.state)}
      <!-- The outside-text guard holds something back (core outside-guard.ts):
           the assistant has read text a stranger may have written. Its
           tooltip says what waits and until when. -->
      <button
        class="a-netpill a-guardpill"
        type="button"
        data-kind="warn"
        onclick={onnet}
        title={guardTitle(context, outsideGuard.state)}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 3 4 6v6c0 4.5 3.2 8 8 9 4.8-1 8-4.5 8-9V6l-8-3Z" />
          <path d="M12 9v4" />
          <path d="M12 16h.01" />
        </svg>
        <span>{context.t('Careful mode', 'Mode prudent', 'Vorsichtsmodus', 'Modo prudente', '慎重モード')}</span>
      </button>
    {/if}
    {#if showNetPill && net.info}
      <button
        class="a-netpill"
        type="button"
        data-kind={!net.info.udpContained ? 'warn' : net.info.mode === 'none' ? 'warn' : 'danger'}
        onclick={onnet}
        title={!net.info.udpContained
          ? context.t(
              'The network bridge is unavailable on this machine, so the sandboxed Run tool’s outbound UDP is NOT blocked (TCP and HTTP still go only through the egress allow-list). Click to review.',
              'Le pont réseau est indisponible sur cette machine : l’UDP sortant de l’outil Run n’est PAS bloqué (le TCP et le HTTP passent toujours uniquement par la liste d’autorisation). Cliquez pour gérer.',
              'Die Netzwerkbrücke ist auf diesem Rechner nicht verfügbar, daher wird ausgehendes UDP des Run-Werkzeugs in der Sandbox NICHT blockiert (TCP und HTTP laufen weiterhin nur über die Egress-Zulassungsliste). Klicke zum Prüfen.',
              'El puente de red no está disponible en este equipo, así que el UDP saliente de la herramienta Run en el sandbox NO está bloqueado (TCP y HTTP siguen pasando solo por la lista de salida permitida). Haz clic para revisar.',
              'このマシンではネットワークブリッジが使えないため、サンドボックス化されたRunツールの外向きUDPはブロックされません（TCPとHTTPは引き続き外部通信の許可リストだけを通ります）。クリックして確認してください。',
            )
          : net.info.mode === 'none'
            ? context.t(
                'This kernel is too old to confine the assistant’s network, so the sandboxed Run tool has NO network. Click to review or allow it.',
                'Ce noyau est trop ancien pour confiner le réseau de l’assistant : l’outil Run n’a AUCUN accès réseau. Cliquez pour gérer.',
                'Dieser Kernel ist zu alt, um das Netzwerk des Assistenten zu isolieren, daher hat das Run-Werkzeug in der Sandbox KEIN Netzwerk. Klicke, um das zu prüfen oder es zu erlauben.',
                'Este kernel es demasiado antiguo para aislar la red del asistente, así que la herramienta Run del sandbox NO tiene red. Haz clic para revisarlo o permitirla.',
                'このカーネルは古すぎてアシスタントのネットワークを隔離できないため、サンドボックス化されたRunツールはネットワークを一切使えません。クリックして確認するか、許可してください。',
              )
            : net.info.mode === 'open'
              ? context.t(
                  'Network confinement is OFF: the sandboxed Run tool can reach any host (you approved this). Click to review.',
                  'Confinement réseau DÉSACTIVÉ : l’outil Run peut joindre n’importe quel hôte (approuvé). Cliquez pour gérer.',
                  'Netzwerk-Isolierung ist AUS: Das Run-Werkzeug in der Sandbox kann jeden Host erreichen (du hast das genehmigt). Klicke zum Prüfen.',
                  'El aislamiento de red está DESACTIVADO: la herramienta Run del sandbox puede conectarse a cualquier host (lo aprobaste tú). Haz clic para revisarlo.',
                  'ネットワークの隔離がオフです：サンドボックス内のRunツールはどのホストにも接続できます（承認済み）。クリックして確認してください。',
                )
              : context.t(
                  'The sandboxed Run tool is disabled: this kernel can neither confine nor cut its network. Click to review.',
                  'L’outil Run est désactivé : ce noyau ne peut ni confiner ni couper son réseau. Cliquez pour gérer.',
                  'Das Run-Werkzeug in der Sandbox ist deaktiviert: Dieser Kernel kann es weder isolieren noch vom Netzwerk trennen. Klicke zum Prüfen.',
                  'La herramienta Run del sandbox está desactivada: este kernel no puede aislarla ni cortar su red. Haz clic para revisarlo.',
                  'サンドボックス化されたRunツールは無効です：このカーネルではそのネットワークを隔離することも遮断することもできません。クリックして確認してください。',
                )}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
        <span
          >{!net.info.udpContained
            ? context.t('UDP not blocked', 'UDP non bloqué', 'UDP nicht blockiert', 'UDP no bloqueado', 'UDPはブロックされていません')
            : net.info.mode === 'none'
              ? context.t('No network', 'Sans réseau', 'Kein Netzwerk', 'Sin red', 'ネットワークなし')
              : net.info.mode === 'open'
                ? context.t('Network unconfined', 'Réseau non confiné', 'Netzwerk nicht isoliert', 'Red sin aislar', 'ネットワークの隔離なし')
                : context.t('Run disabled', 'Exécution désactivée', 'Run deaktiviert', 'Run desactivada', 'Runツール無効')}</span>
      </button>
    {/if}
    <button
      class="a-icon"
      type="button"
      aria-label={context.t('Settings', 'Paramètres', 'Einstellungen', 'Ajustes', '設定')}
      title={context.t('Settings', 'Paramètres', 'Einstellungen', 'Ajustes', '設定')}
      onclick={onsettings}>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true">
        <circle cx="12" cy="12" r="3" />
        <path
          d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
      </svg>
    </button>
    <!-- "Always in front" pin: keep the assistant window above the app (and
         other windows) so clicking the app leaves the assistant on top.
         Highlighted while active. -->
    <button
      class="a-icon"
      class:a-icon-on={pinned}
      type="button"
      aria-pressed={pinned}
      aria-label={context.t('Always in front', 'Toujours au premier plan', 'Immer im Vordergrund', 'Siempre encima', '常に手前に表示')}
      title={pinned
        ? context.t('Always in front: on', 'Toujours au premier plan : activé', 'Immer im Vordergrund: an', 'Siempre encima: activado', '常に手前に表示：オン')
        : context.t('Always in front: off', 'Toujours au premier plan : désactivé', 'Immer im Vordergrund: aus', 'Siempre encima: desactivado', '常に手前に表示：オフ')}
      onclick={togglePin}>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true">
        <path d="M12 17v5" />
        <path
          d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
      </svg>
    </button>
    {#if panel.zoomControlVisible}
      <div class="a-zoom">
        <button
          class="a-zoom-btn"
          type="button"
          aria-label={context.t('Zoom out', 'Zoom arrière', 'Verkleinern', 'Alejar', '縮小')}
          disabled={panel.zoom <= ZOOM_MIN + 0.001}
          onclick={() => setZoom(panel.zoom - ZOOM_STEP)}>&minus;</button>
        <button
          class="a-zoom-pct"
          type="button"
          aria-label={context.t('Reset zoom', 'Réinitialiser le zoom', 'Zoom zurücksetzen', 'Restablecer zoom', 'ズームをリセット')}
          onclick={() => setZoom(1)}>{Math.round(panel.zoom * 100)}%</button>
        <button
          class="a-zoom-btn"
          type="button"
          aria-label={context.t('Zoom in', 'Zoom avant', 'Vergrößern', 'Acercar', '拡大')}
          disabled={panel.zoom >= ZOOM_MAX - 0.001}
          onclick={() => setZoom(panel.zoom + ZOOM_STEP)}>+</button>
      </div>
    {/if}
    <!-- Window controls: hidden on macOS, where the native traffic-light
         buttons (top-left) provide minimize/zoom/close instead. -->
    {#if !isMac}
    <div class="a-winctrls">
      <!-- Minimize the assistant window to the taskbar. -->
      <button
        class="a-win"
        type="button"
        aria-label={context.t('Minimize', 'Réduire', 'Minimieren', 'Minimizar', '最小化')}
        title={context.t('Minimize', 'Réduire', 'Minimieren', 'Minimizar', '最小化')}
        onclick={() => window.shell.winMinimize()}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <line x1="6" y1="12" x2="18" y2="12" />
        </svg>
      </button>
      <button
        class="a-win"
        type="button"
        aria-label={maximized
          ? context.t('Restore', 'Restaurer', 'Wiederherstellen', 'Restaurar', '復元')
          : context.t('Maximize', 'Agrandir', 'Maximieren', 'Maximizar', '最大化')}
        onclick={() => window.shell.winToggleMaximize()}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="5" y="5" width="14" height="14" rx="1.5" />
        </svg>
      </button>
      <!-- Close hides the assistant window (never destroys the conversation);
           the app's Assistant button and the global shortcut bring it back.
           With no app running, closing it quits the core instead
           (src/assistant-window.ts closeAssistant). -->
      <button
        class="a-win"
        type="button"
        aria-label={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}
        title={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}
        onclick={() => guardLeave(() => window.shell.hideAssistant())}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <line x1="6" y1="6" x2="18" y2="18" /><line x1="18" y1="6" x2="6" y2="18" />
        </svg>
      </button>
    </div>
    {/if}
  </div>
</header>

<style>
  .a-header {
    height: 32px;
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 2px 0 10px;
    background: var(--accent);
    color: #fff;
    -webkit-app-region: drag;
    user-select: none;
  }
  /*
   * macOS: leave room on the left for the native traffic-light buttons
   * (overlaid by the OS at trafficLightPosition), so the brand/title never sits
   * under them; and add right padding, since there are no custom window
   * controls flush to the right edge on macOS. The buttons are a FIXED OS size
   * (they don't scale with the panel zoom), so dividing 88px by --a-zoom holds
   * a CONSTANT ~88 REAL-pixel clearance at every zoom: it clears the buttons
   * below 100% and keeps the app icon a little away from them above 100% (a
   * plain 88px would render at 88*zoom px and drift).
   */
  .a-header.is-mac {
    padding-left: calc(88px / var(--a-zoom, 1));
    padding-right: 10px;
  }
  .a-header button {
    -webkit-app-region: no-drag;
  }
  .a-brand {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  /*
   * The app this assistant belongs to: its icon (drawn as is; only the generic
   * fallback glyph sits on a light chip) + its name.
   * The name gives way first in a narrow window (flex-shrink 4 vs the
   * title's 1) and is capped, so the Pro licensee's name stays in view.
   */
  .a-app {
    position: relative;
    display: flex;
    align-items: center;
    gap: 7px;
    flex: 0 4 auto;
    min-width: 22px;
    margin-left: -3px;
    padding: 2px 6px 2px 3px;
    border-radius: 6px;
    -webkit-app-region: no-drag;
  }
  .a-app:hover {
    background: rgba(255, 255, 255, 0.16);
  }
  .a-app-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
    background: rgba(255, 255, 255, 0.94);
    color: var(--accent);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
  }
  .a-app-icon[data-size='chip'] {
    width: 22px;
    height: 22px;
    border-radius: 5px;
  }
  .a-app-icon[data-size='card'] {
    width: 44px;
    height: 44px;
    border-radius: 9px;
    border: 1px solid var(--border);
    box-shadow: none;
  }
  /*
   * A real app icon is drawn bare, full size - no light chip / border around it
   * (the app's own titlebar shows it the same way). The chip above stays for
   * the generic fallback glyph only. The bar's text color comes back too (the
   * titlebar glyph is painted in it).
   */
  .a-app-icon.has-img {
    color: inherit;
    background: none;
    border: none;
    box-shadow: none;
  }
  .a-app-icon img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  /*
   * On the accent bar itself the icon goes grayscale (a colored icon fights the
   * orange); the hover card keeps its real colors.
   */
  .a-app-icon[data-size='chip'] img {
    filter: grayscale(1);
  }
  .a-app-icon svg {
    width: 70%;
    height: 70%;
  }
  /*
   * The app's titlebar glyph on the bar: its inner shape alone, painted in the
   * bar's text color (currentColor through the glyph as a mask). Drawn for an
   * 18 px box, like the app's own titlebar - the glyph's transparent padding
   * sets how big the shape looks. Its chip is narrowed to the glyph (no 22 px
   * box around it), so the name sits as close as in the app's own titlebar.
   */
  .a-app-icon[data-size='chip'].has-glyph {
    width: 18px;
    margin-right: -1px;
  }
  .a-app-glyph {
    width: 18px;
    height: 18px;
    background-color: currentColor;
    -webkit-mask: var(--a-glyph) center / contain no-repeat;
    mask: var(--a-glyph) center / contain no-repeat;
  }
  .a-app-name {
    max-width: 16em;
    min-width: 0;
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /*
   * The hover card: the app's icon large + its full name (the titlebar's may be
   * cut short). Opens after a short pause so a pointer crossing the titlebar
   * does not flash it; closes at once.
   */
  .a-app-card {
    position: absolute;
    top: calc(100% + 8px);
    left: 0;
    z-index: 50;
    display: flex;
    align-items: center;
    gap: 12px;
    width: max-content;
    max-width: min(340px, calc(100vw - 24px));
    padding: 10px 14px 10px 10px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface);
    color: var(--text);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22);
    opacity: 0;
    visibility: hidden;
    transform: translateY(-3px);
    transition:
      opacity 0.12s ease,
      transform 0.12s ease,
      visibility 0s linear 0.12s;
    pointer-events: none;
  }
  .a-app:hover .a-app-card {
    opacity: 1;
    visibility: visible;
    transform: none;
    transition:
      opacity 0.14s ease 0.25s,
      transform 0.14s ease 0.25s,
      visibility 0s linear 0.25s;
  }
  .a-app-card-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .a-app-card-name {
    font-size: 14px;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .a-app-card-sub {
    font-size: 12px;
    font-weight: 400;
    color: var(--text-muted);
  }
  .a-sep {
    flex: 0 0 auto;
    width: 1px;
    height: 16px;
    background: rgba(255, 255, 255, 0.4);
  }
  .a-mark {
    width: 16px;
    height: 16px;
    flex: 0 0 auto;
  }
  /*
   * The title shrinks after the app name (flex-shrink 1 vs 4). With Pro, the
   * words before the licensee's name give way first, so the name itself stays
   * in view (only a very long one ends in an ellipsis); the tooltip shows the
   * whole title.
   */
  .a-title {
    display: flex;
    align-items: center;
    min-width: 0;
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
  }
  .a-title-lead,
  .a-title-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /*
   * With Pro: the words, the colon and the licensee's name share one lighter
   * look.
   */
  .a-title.is-pro .a-title-lead,
  .a-title-colon,
  .a-title-name {
    font-weight: 500;
    opacity: 0.88;
  }
  .a-title-colon {
    flex: 0 0 auto;
  }
  .a-title-name {
    flex: 0 0 auto;
    max-width: 14em;
    margin-left: 0.3em;
  }
  .a-actions {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  /*
   * The titlebar's warning pills: the trial, and the agent's network
   * confinement. warn = a trial running, "no network" (the safe default) or UDP
   * not blocked; danger = the trial ended, or the network unconfined / the Run
   * tool disabled. -webkit-app-region no-drag so it stays clickable on the
   * draggable titlebar.
   */
  .a-netpill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 22px;
    margin-right: 4px;
    padding: 0 8px;
    border: 1px solid transparent;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    -webkit-app-region: no-drag;
  }
  .a-netpill svg {
    width: 13px;
    height: 13px;
    flex: none;
  }
  .a-netpill[data-kind='warn'] {
    background: #fef3c7;
    color: #92400e;
    border-color: #fcd34d;
  }
  .a-netpill[data-kind='warn']:hover {
    background: #fde68a;
  }
  .a-netpill[data-kind='danger'] {
    background: #fee2e2;
    color: #991b1b;
    border-color: #fca5a5;
  }
  .a-netpill[data-kind='danger']:hover {
    background: #fecaca;
  }
  /*
   * The titlebar's icon buttons: the Settings gear and the "always in front"
   * pin.
   */
  .a-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 26px;
    padding: 0;
    border: none;
    background: transparent;
    color: #fff;
    cursor: pointer;
    border-radius: 6px;
  }
  .a-icon svg {
    width: 16px;
    height: 16px;
  }
  .a-icon:hover {
    background: rgba(255, 255, 255, 0.2);
  }
  /*
   * Active/pressed state for a toggle icon (e.g. the "always in front" pin): a
   * filled pill so the on-state reads clearly against the titlebar.
   */
  .a-icon-on {
    background: rgba(255, 255, 255, 0.28);
  }
  .a-icon-on:hover {
    background: rgba(255, 255, 255, 0.38);
  }
  /* Zoom cluster: - / percent / +. */
  .a-zoom {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    margin: 0 2px;
  }
  /*
   * Each of the three parts gets its own border, with a strong alpha so the
   * outline reads clearly on the titlebar color.
   */
  .a-zoom-btn,
  .a-zoom-pct {
    border: 1px solid rgba(255, 255, 255, 0.55);
    background: transparent;
    color: #fff;
    cursor: pointer;
    border-radius: 4px;
    line-height: 1;
  }
  .a-zoom-btn {
    width: 24px;
    height: 24px;
    font-size: 16px;
  }
  .a-zoom-pct {
    min-width: 44px;
    height: 24px;
    padding: 0 6px;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .a-zoom-btn:hover,
  .a-zoom-pct:hover {
    background: rgba(255, 255, 255, 0.2);
  }
  .a-zoom-btn:disabled {
    opacity: 0.4;
    cursor: default;
    background: transparent;
  }
  /* Window controls: minimize / maximize / close. */
  .a-winctrls {
    display: flex;
    align-items: center;
    margin-left: 2px;
  }
  .a-win {
    width: 34px;
    height: 32px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: none;
    background: transparent;
    color: #fff;
    cursor: pointer;
  }
  .a-win svg {
    width: 15px;
    height: 15px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
  }
  .a-win:hover {
    background: rgba(255, 255, 255, 0.2);
  }
</style>
