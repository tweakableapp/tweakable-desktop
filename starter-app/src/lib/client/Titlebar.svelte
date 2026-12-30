<script lang="ts">
  //============================================================================
  // Titlebar.svelte - THIS APP's custom titlebar (template code, malleable).
  //
  // The app owns its whole window (electron/main.cjs, frameless), so this bar
  // is ordinary app UI: restyle it, recolor it, move things - it is yours. It
  // carries the drag region, the app name, the Assistant button, the Settings
  // gear, and the window controls, wired to the app's own main process through
  // the preload bridge (window.tweakable.win / .assistant).
  //
  // ONE RULE: the ASSISTANT BUTTON MUST NEVER BE REMOVED. Reaching the
  // assistant is the way this app stays reshapeable; the button may be restyled
  // or repositioned, but a build of this app without an assistant affordance is
  // broken by contract. (The core's global shortcut remains as a backstop
  // regardless.)
  //============================================================================

  import { onMount } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import AssistantMark from '$lib/client/AssistantMark.svelte';
  import { appearancePrefs, followAppearancePrefs } from '$lib/client/appearancePrefs.svelte';
  import { toVersions, versionLine } from '$lib/client/versionLine';

  const context = getAppContext();

  /**
   * The preload bridge (absent during SSR / plain-browser dev - guard every
   * use).
   */
  const tw = () => (typeof window !== 'undefined' ? window.tweakable : undefined);

  /**
   * macOS shows the real native traffic-light buttons (main.cjs titleBarStyle
   * 'hidden'): the titlebar hides its own minimize/maximize/close and insets
   * its content to clear them.
   */
  const isMac = tw()?.platform === 'darwin';

  let maximized = $state(false);
  /**
   * The window edge (html.window-edge in the global styles) while the window is
   * not maximized - not on macOS (its own frame draws one), and only once the
   * real state is known (no flash on a maximized start).
   */
  let maximizedKnown = $state(false);
  $effect(() => {
    document.documentElement.classList.toggle(
      'window-edge',
      !isMac && maximizedKnown && !maximized,
    );
  });
  let appName = $state('');
  let appIcon = $state('');
  /**
   * The icon's inner shape alone (assets/titlebar-glyph.png via the preload),
   * painted in the titlebar's text color. When present it replaces the full
   * icon before the name.
   */
  let appGlyph = $state('');
  /**
   * Window zoom: the persisted factor (main.cjs) and whether the titlebar shows
   * its - / % / + control. Ctrl/Cmd+wheel zoom (in +layout.svelte) works
   * regardless of the control's visibility. Bounds mirror electron/main.cjs
   * (clampZoom).
   */
  const ZOOM_MIN = 0.5;
  const ZOOM_MAX = 3;
  const ZOOM_STEP = 0.1;
  let zoom = $state(1);
  followAppearancePrefs();
  /**
   * The versions next to the app name: the app's own, the core's and the
   * official version the app is based on (verStr).
   */
  let versions = $state(toVersions(null));
  /**
   * The human-approval gate's pending count, fed by the core (it owns the git
   * history + the apply gate, so only it knows how many changes await review).
   * Shown as a "changes to review" pill so unapplied changes are visible right
   * in the titlebar; clicking it opens the assistant, where the changes are
   * reviewed + applied. 0 when changes apply automatically.
   */
  let pendingReview = $state(0);
  /**
   * Whether the assistant is mid-turn, fed by the core. While true the pending
   * set is still being written, so the pill goes inert (matching the assistant
   * window, whose Review button is disabled while the agent is busy) - the user
   * reviews once the turn finishes.
   */
  let agentBusy = $state(false);
  /**
   * The licensing badge from the core: a compact tag `trial:<days>` while this
   * paid app is on trial, '' when free or registered. Shown as a small pill so
   * the trial is visible right in the titlebar; clicking it opens the assistant
   * on its License settings, where you enter a serial.
   */
  let license = $state('');
  const trialDays = $derived(
    license.startsWith('trial:') ? parseInt(license.slice(6), 10) || 0 : null,
  );

  /**
   * The version line, per Settings > Appearance: the app's own version ("Show
   * app version") and the Tweakable versions - Tweakable's (the core's) and
   * the official version of the base app ("Show Tweakable versions"; its full
   * name is in Settings > About).
   */
  const verStr = $derived(
    versionLine(
      versions,
      appearancePrefs.appVersionShown,
      appearancePrefs.tweakableVersionsShown,
      context.t('Base app', 'App de base', 'Basis-App', 'App base', 'ベースアプリ'),
    ),
  );

  /**
   * The buttons whose name and tooltip are the same label.
   */
  const assistantLabel = $derived(
    context.t('Assistant', 'Assistant', 'Assistent', 'Asistente', 'アシスタント'),
  );
  const zoomOutLabel = $derived(
    context.t('Zoom out', 'Zoom arrière', 'Verkleinern', 'Alejar', '縮小'),
  );
  const zoomInLabel = $derived(context.t('Zoom in', 'Zoom avant', 'Vergrößern', 'Acercar', '拡大'));

  onMount(() => {
    const t = tw();
    appName = t?.appName || document.title || '';
    appIcon = t?.appIcon || '';
    appGlyph = t?.appGlyph || '';
    // A block body: the preload's bridge would have to copy a returned $state
    // value back and cannot ("An object could not be cloned").
    const setVersions = (v: any) => {
      versions = toVersions(v);
    };
    // A dev-runtime HMR apply updates the version without reloading the page,
    // and the official version may arrive after the page loaded - the main
    // process pushes the fresh versions and we re-render the line live.
    t?.onVersions?.(setVersions);
    setVersions(t?.readVersions?.() ?? { app: t?.appVersion, core: t?.coreVersion });
    // Licensing badge: initial value + live updates (a serial entered in the
    // assistant clears the pill).
    license = t?.license || '';
    t?.onLicense?.((v: string) => (license = v || ''));
    if (t?.win) {
      void t.win.isMaximized().then((m: boolean) => {
        maximized = m;
        maximizedKnown = true;
      });
      t.win.onMaximized((m: boolean) => (maximized = m));
      // Current zoom + live updates (the % display also follows Ctrl/Cmd+wheel
      // zoom).
      if (t.win.getZoom) {
        void t.win.getZoom().then((z: any) => (zoom = Number(z) || 1));
        t.win.onZoom?.((z: any) => (zoom = Number(z) || 1));
      }
    }
    // Pull the current pending count (covers a soft reload that re-mounts this
    // component) and subscribe to live updates from the core.
    if (t?.review) {
      void t.review.getPending().then((n: any) => (pendingReview = Number(n) || 0));
      t.review.onPending((n: number) => (pendingReview = n));
      // Same for the mid-turn "busy" state (stays false if the bridge does not
      // offer it).
      if (t.review.getBusy) void t.review.getBusy().then((b: any) => (agentBusy = !!b));
      t.review.onBusy?.((b: any) => (agentBusy = !!b));
    }
  });

  function zoomOut() {
    void tw()?.win?.zoomBy(-ZOOM_STEP);
  }

  function zoomIn() {
    void tw()?.win?.zoomBy(ZOOM_STEP);
  }

  function zoomReset() {
    void tw()?.win?.resetZoom();
  }

  function summonAssistant() {
    tw()?.assistant?.summon();
  }

  /**
   * The "changes to review" pill: open the assistant AND its Review-changes
   * panel directly (so the review is one click away, not two). Falls back to a
   * plain summon if the bridge lacks it.
   */
  function openReview() {
    const r = tw()?.review;
    if (r?.open) void r.open();
    else summonAssistant();
  }

  /**
   * The trial pill: open the assistant AND its Settings > License section
   * directly (so registering a serial is one click away, not two). Falls back
   * to a plain summon if the bridge lacks it.
   */
  function openLicense() {
    const a = tw()?.assistant;
    if (a?.summonLicense) void a.summonLicense();
    else summonAssistant();
  }

  function openSettings() {
    // AppSettings.svelte listens for this app-internal event.
    window.dispatchEvent(new CustomEvent('tweakable:open-settings'));
  }
</script>

<header class="tb" class:is-mac={isMac} style="--tb-zoom: {zoom}">
  <div class="tb-left">
    {#if appGlyph}
      <span class="tb-app-glyph" style:--tb-glyph={`url("${appGlyph}")`} aria-hidden="true"></span>
    {:else if appIcon}
      <img class="tb-app-icon" src={appIcon} alt="" />
    {/if}
    <span class="tb-name">{appName}</span>
    {#if verStr}<span class="tb-ver">{verStr}</span>{/if}
    <!-- Trial badge: shown only while this paid app is on trial (the core sends
         the tag). Clicking it opens the assistant on its Settings > License
         section, where a serial is entered. -->
    {#if trialDays !== null}
      <button
        class="tb-trial"
        type="button"
        title={context.t(
          'This is a paid app on trial. Click to open the assistant and enter your serial.',
          "Ceci est une application payante en essai. Cliquez pour ouvrir l'assistant et saisir votre numéro de série.",
          'Dies ist eine kostenpflichtige App in der Testphase. Klicke, um den Assistenten zu öffnen und deine Seriennummer einzugeben.',
          'Esta es una app de pago en prueba. Haz clic para abrir el asistente y escribir tu número de serie.',
          'これは試用期間中の有料アプリです。クリックしてアシスタントを開き、シリアル番号を入力してください。',
        )}
        onclick={openLicense}
      >
        {trialDays > 0
          ? context.t(
              `Trial - ${trialDays}d`,
              `Essai - ${trialDays}j`,
              `Testphase - ${trialDays} T.`,
              `Prueba - ${trialDays}d`,
              `試用期間：残り${trialDays}日`,
            )
          : context.t(
              'Trial ended',
              'Essai terminé',
              'Testphase abgelaufen',
              'Prueba terminada',
              '試用期間終了',
            )}
      </button>
    {/if}
  </div>
  <div class="tb-actions">
    <!-- Changes-to-review indicator: shown only when the agent has written
         changes not yet applied (manual apply mode). Clicking it opens the
         assistant, where the changes are reviewed + applied. The count comes
         from the core (window.tweakable.review). -->
    {#if pendingReview > 0}
      <button
        class="tb-pending"
        class:is-busy={agentBusy}
        type="button"
        disabled={agentBusy}
        aria-label={context.t(
          'Review pending changes',
          'Examiner les changements en attente',
          'Ausstehende Änderungen prüfen',
          'Revisar cambios pendientes',
          '保留中の変更を確認',
        )}
        title={agentBusy
          ? context.t(
              'The assistant is still working - you can review the changes once it finishes.',
              "L'assistant travaille encore - vous pourrez examiner les changements une fois terminé.",
              'Der Assistent arbeitet noch - du kannst die Änderungen prüfen, sobald er fertig ist.',
              'El asistente sigue trabajando: podrás revisar los cambios cuando termine.',
              'アシスタントはまだ作業中です：終了したら変更を確認できます。',
            )
          : context.t(
              'The app has changes that are not applied yet - click to review and approve them.',
              "L'application a des changements non encore appliqués - cliquez pour les examiner et les approuver.",
              'Die App hat noch nicht übernommene Änderungen - klicke, um sie zu prüfen und zu genehmigen.',
              'La app tiene cambios que aún no se han aplicado: haz clic para revisarlos y aprobarlos.',
              'アプリにまだ適用されていない変更があります：クリックして確認し、承認してください。',
            )}
        onclick={openReview}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
          <path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4Z" />
        </svg>
        <span
          >{context.t(
            `Changes to review (${pendingReview})`,
            `Changements à examiner (${pendingReview})`,
            `Zu prüfende Änderungen (${pendingReview})`,
            `Cambios por revisar (${pendingReview})`,
            `確認待ちの変更（${pendingReview}）`,
          )}</span
        >
      </button>
    {/if}
    <!-- The assistant: the heart of a Tweakable app. NEVER remove this button.
         The glyph is the Tweakable assistant mark (headset person + gear,
         AssistantMark.svelte). -->
    <button
      class="tb-icon tb-assistant"
      type="button"
      aria-label={assistantLabel}
      title={assistantLabel}
      onclick={summonAssistant}
    >
      <AssistantMark />
    </button>
    <button
      class="tb-icon"
      type="button"
      aria-label={context.t('Settings', 'Paramètres', 'Einstellungen', 'Ajustes', '設定')}
      title={context.t(
        'App Settings',
        "Paramètres de l'application",
        'App-Einstellungen',
        'Ajustes de la app',
        'アプリの設定',
      )}
      onclick={openSettings}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="3" />
        <path
          d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
        />
      </svg>
    </button>
    <!-- Window zoom control (- / % / +). Hiding it (Settings > Appearance)
         keeps Ctrl/Cmd+wheel zoom working. The % resets to 100% on click. -->
    {#if appearancePrefs.zoomControl}
      <div class="tb-zoom">
        <button
          class="tb-zoom-btn"
          type="button"
          aria-label={zoomOutLabel}
          title={zoomOutLabel}
          disabled={zoom <= ZOOM_MIN + 0.001}
          onclick={zoomOut}>&minus;</button
        >
        <button
          class="tb-zoom-pct"
          type="button"
          aria-label={context.t(
            'Reset zoom',
            'Réinitialiser le zoom',
            'Zoom zurücksetzen',
            'Restablecer zoom',
            'ズームをリセット',
          )}
          title={context.t(
            'Reset zoom to 100%',
            'Réinitialiser le zoom à 100%',
            'Zoom auf 100 % zurücksetzen',
            'Restablecer el zoom al 100%',
            'ズームを100%にリセット',
          )}
          onclick={zoomReset}>{Math.round(zoom * 100)}%</button
        >
        <button
          class="tb-zoom-btn"
          type="button"
          aria-label={zoomInLabel}
          title={zoomInLabel}
          disabled={zoom >= ZOOM_MAX - 0.001}
          onclick={zoomIn}>+</button
        >
      </div>
    {/if}
    <!-- Window controls: hidden on macOS, where the native traffic-light
         buttons (top-left) provide minimize/zoom/close instead. -->
    {#if !isMac}
      <div class="tb-winctrls">
        <button
          class="tb-win"
          type="button"
          aria-label={context.t('Minimize', 'Réduire', 'Minimieren', 'Minimizar', '最小化')}
          onclick={() => tw()?.win?.minimize()}
        >
          <svg viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        </button>
        <button
          class="tb-win"
          type="button"
          aria-label={maximized
            ? context.t('Restore', 'Restaurer', 'Wiederherstellen', 'Restaurar', '復元')
            : context.t('Maximize', 'Agrandir', 'Maximieren', 'Maximizar', '最大化')}
          onclick={() => tw()?.win?.toggleMaximize()}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            aria-hidden="true"
          >
            <rect x="5" y="5" width="14" height="14" rx="1.5" />
          </svg>
        </button>
        <button
          class="tb-win tb-win-close"
          type="button"
          aria-label={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}
          onclick={() => tw()?.win?.close()}
        >
          <svg viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <line x1="6" y1="6" x2="18" y2="18" /><line x1="18" y1="6" x2="6" y2="18" />
          </svg>
        </button>
      </div>
    {/if}
  </div>
</header>

<style>
  .tb {
    --tb-bg: #e8e8ea;
    --tb-text: #1a1a1a;
    --tb-muted: #6b6b70;
    --tb-border: #d4d4d8;
    --tb-border-strong: #c4c4cc;
    --tb-hover: rgba(0, 0, 0, 0.06);
    --tb-accent: #c2542c;

    height: 32px;
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 2px 0 12px;
    background: var(--tb-bg);
    color: var(--tb-text);
    border-bottom: 1px solid var(--tb-border);
    font-family: system-ui, sans-serif;
    -webkit-app-region: drag;
    user-select: none;
  }
  /*
   * macOS: leave room on the left for the native traffic-light buttons
   * (overlaid by the OS at trafficLightPosition), so the app name never sits
   * under them; and add right padding, since the custom window controls that
   * sit flush to the edge elsewhere are hidden here. The buttons are a FIXED OS
   * size (they don't scale with the app zoom), so dividing 88px by --tb-zoom
   * holds a CONSTANT ~88 REAL-pixel clearance at every zoom: it clears the
   * buttons below 100% and keeps the title close to them above 100% (a plain
   * 88px would render at 88*zoom px and drift far away).
   */
  .tb.is-mac {
    padding-left: calc(88px / var(--tb-zoom, 1));
    padding-right: 10px;
  }
  @media (prefers-color-scheme: dark) {
    .tb {
      --tb-bg: #232327;
      --tb-text: #f0f0f2;
      --tb-muted: #a0a0a8;
      --tb-border: #3a3a40;
      --tb-border-strong: #45454d;
      --tb-hover: rgba(255, 255, 255, 0.08);
    }
  }
  .tb button {
    -webkit-app-region: no-drag;
    background: none;
    border: none;
    color: inherit;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border-radius: 6px;
  }
  .tb button:hover:not(:disabled) {
    background: var(--tb-hover);
  }
  .tb button:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .tb-left {
    display: flex;
    align-items: baseline;
    min-width: 0;
    overflow: hidden;
  }
  /*
   * The app icon before the name (the manifest icon, via the preload). Centered
   * on the bar, not on the text baseline the rest of the row follows.
   */
  .tb-app-icon {
    align-self: center;
    flex: 0 0 auto;
    width: 18px;
    height: 18px;
    margin-right: 7px;
  }
  /*
   * The icon's inner shape alone, in the titlebar's text color (currentColor
   * through the glyph as a mask), so it matches the name in both themes. The
   * glyph is drawn for an 18 px box: its transparent padding sets how big the
   * shape looks (the assistant's titlebar draws it the same way).
   */
  .tb-app-glyph {
    /*
     * On the name's letters, not on the bar: its bottom on the text's baseline,
     * then lowered so its middle meets the capitals' middle (centered on the
     * bar, an 18px box would sit ~3px below the letters).
     */
    align-self: baseline;
    position: relative;
    top: 4px;
    flex: 0 0 auto;
    width: 18px;
    height: 18px;
    margin-right: 6px;
    background-color: currentColor;
    -webkit-mask: var(--tb-glyph) center / contain no-repeat;
    mask: var(--tb-glyph) center / contain no-repeat;
  }
  .tb-name {
    font-size: 13px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /*
   * Version(s) next to the name, muted, with a thin divider before them.
   * flex: 0 0 auto so the name ellipsizes first when the titlebar is tight.
   */
  .tb-ver {
    font-size: 12px;
    color: var(--tb-muted);
    white-space: nowrap;
    flex: 0 0 auto;
  }
  .tb-ver::before {
    content: '';
    display: inline-block;
    width: 1px;
    height: 12px;
    margin: 0 8px;
    background: var(--tb-border);
    vertical-align: -1px;
  }
  /*
   * Trial badge: a small amber pill next to the version. Clickable (no-drag) -
   * it summons the assistant, whose License settings is where a serial is
   * entered. Amber tint + adaptive text so it reads on both the light and dark
   * titlebar. `button` scope beats the `.tb button` catch-all.
   */
  .tb button.tb-trial {
    -webkit-app-region: no-drag;
    height: 20px;
    margin-left: 8px;
    padding: 0 9px;
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
    color: var(--tb-text);
    background: rgba(217, 119, 6, 0.16);
    border: 1px solid rgba(217, 119, 6, 0.6);
    border-radius: 999px;
    cursor: pointer;
    flex: 0 0 auto;
  }
  .tb button.tb-trial:hover {
    background: rgba(217, 119, 6, 0.28);
  }
  .tb-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    height: 100%;
  }
  /*
   * Changes-to-review pill: a filled brand-orange pill, white-on-orange so it
   * reads on the titlebar in both themes. Only rendered when there are
   * unapplied changes. Selectors are scoped with `button` so they beat the `.tb
   * button` catch-all above (which would otherwise strip the
   * background/color/radius).
   */
  .tb button.tb-pending {
    height: 24px;
    margin-right: 4px;
    padding: 0 11px;
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
    color: #fff;
    background: #c2542c;
    border-radius: 999px;
  }
  .tb button.tb-pending:hover {
    background: #a8461f;
  }
  /*
   * Inert while the assistant is mid-turn: the pending set is still being
   * written, so review has to wait (same as the assistant window's disabled
   * Review button). Dimmed + no hover.
   */
  .tb button.tb-pending.is-busy,
  .tb button.tb-pending.is-busy:hover {
    opacity: 0.5;
    background: #c2542c;
    cursor: default;
  }
  .tb button.tb-pending svg {
    width: 14px;
    height: 14px;
    flex: 0 0 auto;
  }
  /*
   * Zoom control cluster: - / % / +. Sits with the other titlebar actions and
   * scales with the window zoom (the whole webContents zooms), so it stays
   * proportional.
   */
  .tb-zoom {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    margin: 0 4px;
  }
  /*
   * Each of the three parts gets its own border + radius, matching the bottom
   * pane's zoom cluster and the assistant titlebar's zoom control. Scoped under
   * .tb-zoom so these win over the generic ".tb button { border: none;
   * border-radius: 6px }" rule.
   */
  .tb-zoom .tb-zoom-btn,
  .tb-zoom .tb-zoom-pct {
    box-sizing: border-box;
    height: 24px;
    background: transparent;
    color: var(--tb-muted);
    border: 1px solid var(--tb-border-strong);
    border-radius: 4px;
    line-height: 1;
  }
  .tb-zoom .tb-zoom-btn {
    width: 24px;
    font-size: 16px;
  }
  .tb-zoom .tb-zoom-pct {
    min-width: 44px;
    padding: 0 6px;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .tb-zoom .tb-zoom-btn:hover:not(:disabled),
  .tb-zoom .tb-zoom-pct:hover:not(:disabled) {
    background: var(--tb-hover);
    color: var(--tb-text);
  }
  .tb-zoom .tb-zoom-btn:disabled,
  .tb-zoom .tb-zoom-pct:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .tb-icon {
    width: 32px;
    height: 26px;
  }
  .tb-icon :global(svg) {
    width: 17px;
    height: 17px;
  }
  /*
   * The assistant mark turns brand orange on hover (its filled parts follow
   * currentColor).
   */
  .tb button.tb-assistant:hover {
    color: var(--tb-accent);
  }
  .tb-winctrls {
    display: flex;
    align-items: center;
    height: 100%;
    margin-left: 6px;
  }
  .tb-win {
    width: 40px;
    height: 100%;
    border-radius: 0;
  }
  .tb-win svg {
    width: 15px;
    height: 15px;
  }
  .tb-win-close:hover {
    background: #d3352b;
  }
</style>
