<script lang="ts">
  //============================================================================
  // ShortcutsSettings.svelte - the list of the app's GLOBAL shortcuts in
  // Settings > Shortcuts: each one's key (click to change), "Default", and what
  // became of it. The shortcuts themselves are defined in the main process
  // (electron/global-shortcuts.cjs, globalShortcuts.define in main.cjs); this
  // only shows and edits them, through window.tweakable.shortcuts.
  //
  // AppSettings.svelte shows the section when the app has a shortcut, and puts
  // this inside its own card (so the heading and the card follow its styles).
  //
  // On Linux in a Wayland session the DESKTOP can hold the keys (see
  // global-shortcuts.cjs): `system` is set in what it reports then. The
  // desktop asks the user in a dialog of its own, so it is only asked from
  // here: the "Confirm with the system" button, or a changed key once it holds
  // keys for the app. When the desktop cannot hold them (`waylandFallback`), a
  // note says the keys may not work while another program is in front.
  //============================================================================
  import { onMount } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { accelFor, formatAccel, needsModifier } from '$lib/common/shortcutKeys';

  const context = getAppContext();

  /**
   * The app's own main-process bridge (absent in a plain browser).
   */
  const bridge = () => (typeof window !== 'undefined' ? window.tweakable?.shortcuts : undefined);

  /**
   * { shortcuts: [{ id, label, key, defaultKey, status, systemKey }], system,
   * waylandFallback } - see electron/global-shortcuts.cjs. null until it is
   * read.
   */
  let shortcuts: any = $state(null);
  /**
   * The id of the shortcut whose new key is being typed, or null.
   */
  let capturing: string | null = $state(null);
  let error = $state('');

  /**
   * How an accelerator reads on screen ('Ctrl+Alt+Num 0'); "None" when there is
   * no key.
   */
  const showAccel = (accel: string) =>
    formatAccel(accel) || context.t('None', 'Aucun', 'Keine', 'Ninguno', 'なし');

  /**
   * The key shown for a shortcut: the one the desktop really uses when it
   * holds it and names it (the user may have changed it there), else ours.
   */
  const showKey = (s: any) => (s.key && s.systemKey) || showAccel(s.key);

  async function startCapture(id: string) {
    error = '';
    capturing = id;
    // Release the keys meanwhile, or the combination being typed would never
    // reach us.
    shortcuts = (await bridge()?.suspend?.(true)) ?? shortcuts;
  }

  async function endCapture(id?: string, accel?: string) {
    capturing = null;
    error = ''; // a refused key's message goes with the capture
    // The key button keeps no focus, so the keyup of a typed Space/Enter cannot
    // click it again.
    (document.activeElement as HTMLElement | null)?.blur?.();
    const b = bridge();
    if (!b) return;
    shortcuts = id != null ? await b.set(id, accel) : await b.suspend(false);
  }

  /**
   * While capturing, every key press is the new combination (caught before the
   * Settings dialog's own Escape).
   */
  function onCaptureKey(e: KeyboardEvent) {
    if (!capturing) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const plain = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
    if (plain && e.key === 'Escape') return void endCapture();
    if (plain && (e.key === 'Backspace' || e.key === 'Delete')) {
      return void endCapture(capturing, '');
    }
    const accel = accelFor(e);
    if (!accel) return; // only modifiers so far
    // A plain key would be taken from every app: ask for a modifier, except
    // F-keys and media keys.
    if (needsModifier(accel)) {
      error = context.t(
        'Add Ctrl, Alt, Shift or Meta to the key (Escape cancels).',
        'Ajoutez Ctrl, Alt, Maj ou Méta à la touche (Échap annule).',
        'Füge der Taste Ctrl, Alt, Shift oder Meta hinzu (Escape bricht ab).',
        'Añade Ctrl, Alt, Shift o Meta a la tecla (Escape cancela).',
        'キーにCtrl、Alt、ShiftまたはMetaを組み合わせてください（Escapeでキャンセル）。',
      );
      return;
    }
    const other = shortcuts?.shortcuts?.find((s: any) => s.id !== capturing && s.key === accel);
    if (other) {
      const key = showAccel(accel);
      error = context.t(
        `${key} is already used by “${other.label}”.`,
        `${key} est déjà utilisé par « ${other.label} ».`,
        `${key} wird bereits von „${other.label}“ verwendet.`,
        `${key} ya lo usa “${other.label}”.`,
        `${key}はすでに「${other.label}」で使われています。`,
      );
      return;
    }
    void endCapture(capturing, accel);
  }

  onMount(() => {
    const b = bridge();
    void b?.get?.().then((s: any) => (shortcuts = s));
    // The desktop's answer about the keys comes later (it may ask the user).
    const off = b?.onChange?.((s: any) => (shortcuts = s));
    window.addEventListener('keydown', onCaptureKey, true);
    return () => {
      off?.();
      window.removeEventListener('keydown', onCaptureKey, true);
      // Settings closed in the middle of a capture: take the keys back.
      if (capturing) void b?.suspend?.(false);
    };
  });
</script>

{#if shortcuts}
  {#each shortcuts.shortcuts as s (s.id)}
    {@const status = capturing == null ? s.status : ''}
    <div class="row">
      <span class="name">{s.label}</span>
      <button
        class="key"
        class:capturing={capturing === s.id}
        type="button"
        onclick={() => (capturing === s.id ? endCapture() : startCapture(s.id))}
        >{capturing === s.id
          ? context.t(
              'Press the keys…',
              'Tapez les touches…',
              'Tasten drücken…',
              'Pulsa las teclas…',
              'キーを押してください…',
            )
          : showKey(s)}</button
      >
      <button
        class="btn"
        type="button"
        disabled={capturing != null || s.key === s.defaultKey}
        onclick={() => endCapture(s.id, s.defaultKey)}
        >{context.t('Default', 'Par défaut', 'Standard', 'Predeterminado', '既定')}</button
      >
      {#if status === 'taken'}
        <span class="note bad"
          >{context.t(
            'Not available: another app or the system already uses this combination.',
            'Indisponible : une autre application ou le système utilise déjà cette combinaison.',
            'Nicht verfügbar: Eine andere App oder das System verwendet diese Kombination bereits.',
            'No disponible: otra app o el sistema ya usa esta combinación.',
            '使用できません：ほかのアプリかシステムがすでにこの組み合わせを使っています。',
          )}</span
        >
      {:else if status === 'pending'}
        <span class="note"
          >{context.t(
            'Waiting for the system to confirm this key…',
            'En attente de la confirmation de cette touche par le système…',
            'Warten, bis das System diese Taste bestätigt…',
            'Esperando a que el sistema confirme esta tecla…',
            'システムがこのキーを確認するのを待っています…',
          )}</span
        >
      {:else if status === 'unset'}
        <span class="note bad"
          >{context.t(
            "No key is set for it in the system's keyboard settings.",
            'Aucune touche ne lui est attribuée dans les réglages de clavier du système.',
            'Diesem Tastenkürzel ist in den Tastatureinstellungen des Systems keine Taste zugewiesen.',
            'No tiene ninguna tecla asignada en los ajustes de teclado del sistema.',
            'システムのキーボード設定でキーが割り当てられていません。',
          )}</span
        >
      {:else if status === 'shared'}
        <span class="note"
          >{context.t(
            'Not confirmed by the system.',
            'Non confirmée par le système.',
            'Vom System nicht bestätigt.',
            'No confirmado por el sistema.',
            'システムで確認されていません。',
          )}</span
        >
      {/if}
    </div>
  {/each}
  {#if error}
    <p class="note bad">{error}</p>
  {/if}
  {#if shortcuts.system}
    <p class="note">
      {#if shortcuts.system.toConfirm > 0}
        {context.t(
          'On this desktop the system can hold these keys, so that nothing else reacts to them. Until it has confirmed a key, that key may also act in the app in front, or not come through at all. The system will show its own window to confirm them.',
          "Sur ce bureau, le système peut détenir ces touches, pour que rien d'autre n'y réagisse. Tant qu'il n'a pas confirmé une touche, celle-ci peut aussi agir dans l'application au premier plan, ou ne pas passer du tout. Le système affichera sa propre fenêtre pour les confirmer.",
          'Auf diesem Desktop kann das System diese Tasten für sich reservieren, damit nichts anderes auf sie reagiert. Solange es eine Taste nicht bestätigt hat, kann sie auch in der App im Vordergrund wirken oder gar nicht ankommen. Das System zeigt ein eigenes Fenster, um sie zu bestätigen.',
          'En este escritorio, el sistema puede reservar estas teclas para que nada más reaccione a ellas. Hasta que confirme una tecla, esa tecla puede actuar también en la app en primer plano, o no llegar en absoluto. El sistema mostrará su propia ventana para confirmarlas.',
          'このデスクトップでは、システムがこれらのキーを確保して、ほかのものが反応しないようにできます。システムがキーを確認するまでは、そのキーが前面のアプリでも動作したり、まったく届かなかったりすることがあります。確認のため、システムが独自のウィンドウを表示します。',
        )}
      {:else}
        {context.t(
          'On this desktop the system holds these keys: it asks you to confirm a new one, and they can also be changed in its own keyboard settings.',
          "Sur ce bureau, c'est le système qui détient ces touches : il vous demande de confirmer une nouvelle touche, et elles peuvent aussi être changées dans ses propres réglages de clavier.",
          'Auf diesem Desktop reserviert das System diese Tasten: Es bittet dich, eine neue zu bestätigen, und sie lassen sich auch in seinen eigenen Tastatureinstellungen ändern.',
          'En este escritorio, el sistema reserva estas teclas: te pide que confirmes cada tecla nueva, y también se pueden cambiar en sus propios ajustes de teclado.',
          'このデスクトップでは、システムがこれらのキーを管理しています：新しいキーには確認を求められます。また、システムのキーボード設定でも変更できます。',
        )}
      {/if}
    </p>
    <div class="actions">
      {#if shortcuts.system.toConfirm > 0}
        <button
          class="btn"
          type="button"
          disabled={capturing != null}
          onclick={async () => (shortcuts = (await bridge()?.confirm?.()) ?? shortcuts)}
          >{context.t(
            'Confirm with the system',
            'Confirmer avec le système',
            'Mit dem System bestätigen',
            'Confirmar con el sistema',
            'システムで確認',
          )}</button
        >
      {/if}
      {#if shortcuts.system.canConfigure}
        <button class="btn" type="button" onclick={() => void bridge()?.configure?.()}
          >{context.t(
            "Open the system's keyboard settings",
            'Ouvrir les réglages de clavier du système',
            'Tastatureinstellungen des Systems öffnen',
            'Abrir los ajustes de teclado del sistema',
            'システムのキーボード設定を開く',
          )}</button
        >
      {/if}
    </div>
  {/if}
  {#if shortcuts.waylandFallback}
    <p class="note">
      {context.t(
        'On this desktop, these keys may not work while another program is in front.',
        "Sur ce bureau, ces touches peuvent ne pas fonctionner lorsqu'un autre programme est au premier plan.",
        'Auf diesem Desktop funktionieren diese Tasten eventuell nicht, während ein anderes Programm im Vordergrund ist.',
        'En este escritorio, puede que estas teclas no funcionen mientras otro programa esté en primer plano.',
        'このデスクトップでは、ほかのプログラムが前面にあるときに、これらのキーが動作しないことがあります。',
      )}
    </p>
  {/if}
{/if}

<style>
  /*
   * One shortcut: its name, its key (click to change), Default; a note below.
   */
  .row {
    display: grid;
    grid-template-columns: minmax(110px, 160px) minmax(150px, 190px) auto;
    align-items: center;
    gap: 6px 10px;
  }
  .name {
    font-size: 13px;
  }
  .key {
    font: inherit;
    font-family: ui-monospace, 'DejaVu Sans Mono', monospace;
    font-size: 12px;
    padding: 6px 9px;
    border: 1px solid #c4c4cc;
    border-radius: 6px;
    background: #fff;
    color: inherit;
    text-align: left;
    cursor: pointer;
  }
  .key:hover {
    border-color: #a9a9b3;
  }
  .key.capturing {
    outline: 2px solid #565663;
    outline-offset: -1px;
    font-family: inherit;
    color: #6b6b73;
  }
  .btn {
    font: inherit;
    font-size: 13px;
    padding: 5px 10px;
    justify-self: start;
    border: 1px solid #c6c6ce;
    border-radius: 6px;
    background: linear-gradient(#fff, #f1f1f4);
    color: #1f1f26;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
    cursor: pointer;
  }
  .btn:hover:not(:disabled) {
    background: linear-gradient(#fafafb, #e8e8ec);
    border-color: #b4b4bd;
  }
  .btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .note {
    grid-column: 2 / -1;
    margin: 0;
    font-size: 11px;
    color: #6b6b73;
  }
  .note.bad {
    font-size: 12px;
    color: #cf2331;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  @media (prefers-color-scheme: dark) {
    .key {
      background: #1b1b1f;
      border-color: #45454d;
    }
    .key:hover {
      border-color: #5a5a63;
    }
    .key.capturing {
      outline-color: #8a8a96;
      color: #a0a0a8;
    }
    .btn {
      background: linear-gradient(#46464e, #393940);
      color: #ededf1;
      border-color: #55555e;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);
    }
    .btn:hover:not(:disabled) {
      background: linear-gradient(#4f4f58, #424249);
      border-color: #66666f;
    }
    .note {
      color: #a0a0a8;
    }
    .note.bad {
      color: #ff6b6b;
    }
  }
</style>
