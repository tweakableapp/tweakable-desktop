<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Settings > Malleability: how this app runs while it is reshaped and when the
  assistant's changes take effect - the runtime (edit-mode / stable-mode), the
  apply mode (wait for me / automatic) with what is pending, the type-check
  cadence - plus "Clean up the code" and "Run tests". Everything saves at once.
  The apply state and the actions that go through the chat stay in App.svelte
  (props + callbacks); App.svelte's post-turn trigger reads panel.typeCheckMode.
-->
<script lang="ts">
  import { untrack } from 'svelte';
  import type {
    ApplyMode,
    ApplyState,
    NativeBuildFailure,
    RuntimeMode,
    TypeCheckMode,
  } from '../../src/shell-bridge';
  import { ai } from './ai.svelte';
  import { getAssistantContext } from './context.svelte';
  import { optionSep } from '../../src/i18n';
  import { closeToast, flashSaved, loadTypeCheckMode, panel, toastError } from './panel.svelte';
  import ApplyFailure from './ApplyFailure.svelte';
  import { hotHeldNowText, hotWarningText } from './outside-guard-text';

  let {
    applyState,
    applyBusy,
    applyError,
    agentBusy,
    chatBusy,
    cleanupBusy,
    runTestsBusy,
    onapplymode,
    onapply,
    onfixapply,
    oncleanup,
    onruntests,
  }: {
    /**
     * the apply gate (App.svelte follows the core's pushes)
     */
    applyState: ApplyState;
    /**
     * an apply-mode change is in flight
     */
    applyBusy: boolean;
    /**
     * the last Apply failed
     */
    applyError: { nativeBuild?: NativeBuildFailure } | null;
    /**
     * the assistant is mid-turn: no Apply now
     */
    agentBusy: boolean;
    /**
     * a chat turn is running: no clean-up / tests now
     */
    chatBusy: boolean;
    cleanupBusy: boolean;
    runTestsBusy: boolean;
    onapplymode: (mode: ApplyMode) => void;
    /**
     * "Apply now"
     */
    onapply: () => void;
    /**
     * a failed Apply: ask the assistant to fix it
     */
    onfixapply: () => void;
    /**
     * "Clean up the code"
     */
    oncleanup: () => void;
    /**
     * "Run tests"
     */
    onruntests: () => void;
  } = $props();

  const context = getAssistantContext();

  /**
   * --- Runtime mode: the SAME malleable app runs either as a lean/hardened
   *     built server (stable-mode, default) or a Vite dev server + HMR for a
   *     much faster, state-preserving apply loop (edit-mode). Shell-owned + per
   *     app; switching it stops one server, starts the other, and reloads the
   *     window - no full relaunch. The switch reuses the apply machinery, so
   *     applyState.applying gates the toggle.
   */
  let runtimeMode = $state<RuntimeMode>('prod');
  /**
   * Whether THIS app can run edit-mode at all: it needs a dev server (manifest
   * dev.command). When false the runtime toggle is hidden - the app is
   * stable-mode only.
   */
  let supportsEditMode = $state(true);

  async function loadRuntimeMode() {
    try {
      const s = await window.shell.getRuntimeMode();
      runtimeMode = s.mode;
      supportsEditMode = s.supportsEditMode !== false;
    } catch {
      /* leave the last known value */
    }
  }

  async function setRuntimeMode(mode: RuntimeMode) {
    // applyState.applying is raised for the whole switch (it reuses the apply
    // flow), so block a second toggle mid-switch. No-op if already in that
    // mode.
    if (applyState.applying || mode === runtimeMode) return;
    closeToast();
    const previous = runtimeMode;
    runtimeMode = mode; // optimistic
    try {
      const res = await window.shell.setRuntimeMode(mode);
      runtimeMode = res.mode; // the core is the source of truth (rolls back on a build failure)
      if (res.ok) {
        flashSaved(context, 
          res.mode === 'dev'
            ? context.t(
                'Saved. The app now runs in edit-mode.',
                "Enregistré. L'application tourne maintenant en mode édition.",
                'Gespeichert. Die App läuft jetzt im Bearbeitungsmodus.',
                'Guardado. Ahora la app se ejecuta en modo de edición.',
                '保存しました。アプリは今後、編集モードで動作します。',
              )
            : context.t(
                'Saved. The app now runs in stable-mode.',
                "Enregistré. L'application tourne maintenant en mode stable.",
                'Gespeichert. Die App läuft jetzt im stabilen Modus.',
                'Guardado. Ahora la app se ejecuta en modo estable.',
                '保存しました。アプリは今後、安定モードで動作します。',
              ),
        );
      } else {
        toastError(
          res.error ||
          context.t(
            'The runtime could not be switched. The app is still on its previous mode.',
            "Le mode d'exécution n'a pas pu être changé. L'application utilise toujours son mode précédent.",
            'Der Ausführungsmodus konnte nicht umgeschaltet werden. Die App läuft noch in ihrem vorherigen Modus.',
            'No se pudo cambiar el modo de ejecución. La app sigue en su modo anterior.',
            '実行モードを切り替えられませんでした。アプリは以前のモードのままです。',
          ));
      }
    } catch (e) {
      runtimeMode = previous;
      toastError(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * --- Type-check mode: the CADENCE of the check-and-fix routine. 'never' =
   *     only via "Clean up the code"; 'ask' (default) = a "Run type check" link
   *     appears in the chat after each assistant modification; 'automatic' = it
   *     runs itself. All modes share ONE routine (App.svelte
   *     runTypeCheckAndFix): the CORE runs the app's type-check + lint uncaged
   *     (window.shell.checkApp) and any errors are handed to the assistant to
   *     fix through the normal chat + approval gate.
   * Shell-owned + per app; the core accepts the setter only from the shell. The
   * value is panel.typeCheckMode (App.svelte's post-turn trigger reads it). ---
   */
  async function setTypeCheckMode(mode: TypeCheckMode) {
    if (mode === panel.typeCheckMode) return;
    const previous = panel.typeCheckMode;
    panel.typeCheckMode = mode; // optimistic
    try {
      panel.typeCheckMode = await window.shell.setTypeCheckMode(mode);
      flashSaved(context, 
        panel.typeCheckMode === 'automatic'
          ? context.t(
              'Saved. The type check now runs by itself after each change.',
              "Enregistré. La vérification des types se lance maintenant d'elle-même après chaque changement.",
              'Gespeichert. Die Typprüfung läuft jetzt nach jeder Änderung von selbst.',
              'Guardado. Ahora la comprobación de tipos se ejecuta sola después de cada cambio.',
              '保存しました。今後、型チェックは変更のたびに自動で実行されます。',
            )
          : panel.typeCheckMode === 'never'
            ? context.t(
                'Saved. No type check after a change.',
                'Enregistré. Aucune vérification des types après un changement.',
                'Gespeichert. Keine Typprüfung nach einer Änderung.',
                'Guardado. Sin comprobación de tipos después de un cambio.',
                '保存しました。変更後の型チェックは行いません。',
              )
            : context.t(
                'Saved. A type check is offered after each change.',
                'Enregistré. Une vérification des types est proposée après chaque changement.',
                'Gespeichert. Nach jeder Änderung wird eine Typprüfung angeboten.',
                'Guardado. Se ofrece una comprobación de tipos después de cada cambio.',
                '保存しました。変更のたびに型チェックが提案されます。',
              ),
      );
    } catch (e) {
      panel.typeCheckMode = previous;
      toastError(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * "Run tests" exists on dev launches only (shell:app-testable)
   */
  let testsOffered = $state(false);

  // (Re)load on open and whenever App.svelte asks the open section to read its
  // data again.
  $effect(() => {
    void panel.reload;
    untrack(() => {
      void loadRuntimeMode();
      void loadTypeCheckMode();
      void window.shell
        .appTestable()
        .then((offered) => (testsOffered = offered))
        .catch(() => (testsOffered = false));
    });
  });
</script>

<p class="a-help">
  {context.t(
    'How this app runs while you reshape it, and when the assistant’s changes take effect. Both are per-app.',
    "Comment cette application s’exécute pendant que vous la remodelez, et quand les changements de l’assistant prennent effet. Les deux sont par application.",
    'Wie diese App läuft, während du sie umgestaltest, und wann die Änderungen des Assistenten wirksam werden. Beides gilt pro App.',
    'Cómo se ejecuta esta app mientras la transformas, y cuándo surten efecto los cambios del asistente. Ambos son por app.',
    '作り変えている間のこのアプリの動作と、アシスタントの変更が反映されるタイミングです。どちらもアプリごとの設定です。',
  )}
</p>

<h2 class="a-subhead">{context.t('Runtime', 'Mode d’exécution', 'Ausführungsmodus', 'Modo de ejecución', '実行モード')}</h2>
{#if supportsEditMode}
  <p class="a-help">
    {context.t(
      'The same app can run two ways. Switch to edit-mode before making a lot of changes - each approved change then appears almost instantly, without losing what you were doing - then switch back to stable-mode when you are done. Both run the very same app; stable-mode is just this app when nobody is editing.',
    "La même application peut s’exécuter de deux façons. Passez en mode édition avant de faire beaucoup de changements - chaque changement approuvé apparaît alors presque instantanément, sans perdre ce que vous faisiez - puis revenez en mode stable une fois terminé. Les deux exécutent exactement la même application ; le mode stable, c’est simplement cette application quand personne ne l’édite.",
    'Dieselbe App kann auf zwei Arten laufen. Wechsle vor vielen Änderungen in den Bearbeitungsmodus - jede genehmigte Änderung erscheint dann fast sofort, ohne dass verloren geht, was du gerade getan hast - und wechsle danach zurück in den stabilen Modus. Beide führen genau dieselbe App aus; der stabile Modus ist einfach diese App, wenn niemand sie bearbeitet.',
    'La misma app puede ejecutarse de dos maneras. Cambia al modo de edición antes de hacer muchos cambios - cada cambio aprobado aparece entonces casi al instante, sin perder lo que estabas haciendo - y vuelve al modo estable cuando termines. Ambos ejecutan exactamente la misma app; el modo estable es simplemente esta app cuando nadie la está editando.',
    '同じアプリを2つの方法で実行できます。多くの変更を加える前に編集モードに切り替えてください：承認した変更がそれぞれほぼ即座に反映され、作業中の内容も失われません。終わったら安定モードに戻してください。どちらもまったく同じアプリを実行します。安定モードは、誰も編集していないときのこのアプリにすぎません。',
  )}
</p>

<div class="a-field">
  <span class="a-label">{context.t('Mode', 'Mode', 'Modus', 'Modo', 'モード')}</span>
  <label class="a-radio">
    <input
      type="radio"
      name="runtimeMode"
      value="prod"
      checked={runtimeMode === 'prod'}
      disabled={applyState.applying}
      onchange={() => setRuntimeMode('prod')} />
    <span>
      <strong>{context.t('Stable-mode', 'Mode stable', 'Stabiler Modus', 'Modo estable', '安定モード')}</strong>{optionSep(context)}{context.t(
        'the default: lean and hardened, the way the app normally runs. Best when you are not actively making changes.',
        "le choix par défaut : léger et renforcé, la façon dont l’application s’exécute normalement. Idéal quand vous ne faites pas activement de changements.",
        'die Standardeinstellung: schlank und gehärtet, so wie die App normalerweise läuft. Am besten, wenn du gerade keine Änderungen vornimmst.',
        'la opción por defecto: ligera y reforzada, como se ejecuta normalmente la app. Lo mejor cuando no estás haciendo cambios.',
        '既定：軽量で堅牢な、アプリの通常の実行方法です。積極的に変更を加えていないときに最適です。',
      )}
    </span>
  </label>
  <label class="a-radio">
    <input
      type="radio"
      name="runtimeMode"
      value="dev"
      checked={runtimeMode === 'dev'}
      disabled={applyState.applying}
      onchange={() => setRuntimeMode('dev')} />
    <span>
      <strong>{context.t('Edit-mode', 'Mode édition', 'Bearbeitungsmodus', 'Modo de edición', '編集モード')}</strong>{optionSep(context)}{context.t(
        'for a lot of changes: approved changes apply almost instantly - a change to how things look even keeps your place (other changes reload the page) - at the cost of more memory and a slower startup (the app takes a second or two longer to open). Turn it on while reshaping, off when you are done.',
        "pour beaucoup de changements : les changements approuvés s’appliquent presque instantanément - un changement d’apparence conserve même votre contexte (les autres rechargent la page) - au prix de plus de mémoire et d’un démarrage plus lent (l’application met une ou deux secondes de plus à s’ouvrir). Activez-le pendant le remodelage, désactivez-le une fois terminé.",
        'für viele Änderungen: Genehmigte Änderungen werden fast sofort übernommen - eine Änderung am Aussehen behält sogar deine Position (andere Änderungen laden die Seite neu) - auf Kosten von mehr Speicher und einem langsameren Start (die App braucht ein bis zwei Sekunden länger zum Öffnen). Schalte ihn beim Umgestalten ein und danach wieder aus.',
        'para muchos cambios: los cambios aprobados se aplican casi al instante - un cambio de aspecto incluso conserva tu posición (otros cambios recargan la página) - a cambio de más memoria y un inicio más lento (la app tarda uno o dos segundos más en abrirse). Actívalo mientras la remodelas y desactívalo al terminar.',
        '変更が多いとき：承認した変更がほぼ即座に適用されます（見た目の変更なら表示位置もそのまま保たれ、その他の変更ではページが再読み込みされます）。その代わり、メモリの使用量が増え、起動が遅くなります（アプリが開くまでに1、2秒長くかかります）。作り変えている間はオンにし、終わったらオフにしてください。',
      )}
    </span>
  </label>
</div>

{#if applyState.applying}
  <div class="a-status" data-kind="info">
    {context.t('Switching the runtime…', "Changement du mode d’exécution…", 'Ausführungsmodus wird gewechselt…', 'Cambiando el modo de ejecución…', '実行モードを切り替えています…')}
  </div>
{/if}
{#if runtimeMode === 'dev'}
  <div class="a-status" data-kind="info">
    {context.t(
      'Edit-mode is on. Changes still need your approval before they run - only the speed changes, not the safety.',
      "Le mode édition est activé. Les changements nécessitent toujours votre approbation avant de s’exécuter - seule la vitesse change, pas la sécurité.",
      'Der Bearbeitungsmodus ist an. Änderungen brauchen weiterhin deine Zustimmung, bevor sie laufen - nur die Geschwindigkeit ändert sich, nicht die Sicherheit.',
      'El modo de edición está activado. Los cambios siguen necesitando tu aprobación antes de ejecutarse: solo cambia la velocidad, no la seguridad.',
      '編集モードがオンです。変更は実行前に引き続き承認が必要です。変わるのは速度だけで、安全性は変わりません。',
    )}
  </div>
{/if}
{:else}
  <p class="a-help">
    {context.t(
      'This app runs in stable-mode only - it declares no dev server, so edit-mode is not available. Approved changes still apply; the app is rebuilt and reloaded to run them.',
      "Cette application s’exécute uniquement en mode stable - elle ne déclare aucun serveur de développement, donc le mode édition n’est pas disponible. Les changements approuvés s’appliquent quand même ; l’application est recompilée et rechargée pour les exécuter.",
      'Diese App läuft nur im stabilen Modus - sie deklariert keinen Dev-Server, daher ist der Bearbeitungsmodus nicht verfügbar. Genehmigte Änderungen werden trotzdem übernommen; die App wird dafür neu gebaut und neu geladen.',
      'Esta app solo se ejecuta en modo estable - no declara ningún servidor de desarrollo, así que el modo de edición no está disponible. Los cambios aprobados se siguen aplicando; la app se recompila y se recarga para ejecutarlos.',
      'このアプリは安定モードでのみ実行されます：開発サーバーを宣言していないため、編集モードは利用できません。承認された変更は引き続き適用されます：アプリが再ビルドされ、再読み込みされて実行されます。',
    )}
  </p>
{/if}

<hr class="a-set-div" />
<h2 class="a-subhead">{context.t('Applying changes', 'Application des changements', 'Änderungen übernehmen', 'Aplicar cambios', '変更の適用')}</h2>
<p class="a-help">
  {context.t(
    'The assistant always saves its edits to history. This setting decides WHEN those changes go live - when the app is rebuilt and its backend restarts to run the new code. Per-app. Choose "Wait for me to apply" to review each change before it goes live; choose "Apply automatically" only if you trust the AI assistant.',
    "L'assistant enregistre toujours ses modifications dans l'historique. Ce réglage décide QUAND ces changements sont appliqués - lorsque l'application est recompilée et que son backend redémarre pour exécuter le nouveau code. Par application. Choisissez « Attendre que j'applique » pour vérifier chaque changement avant qu'il ne soit appliqué ; ne choisissez « Appliquer automatiquement » que si vous faites confiance à l'assistant IA.",
    'Der Assistent speichert seine Änderungen immer im Verlauf. Diese Einstellung legt fest, WANN diese Änderungen live gehen - wenn die App neu gebaut wird und ihr Backend neu startet, um den neuen Code auszuführen. Pro App. Wähle „Warten, bis ich übernehme“, um jede Änderung zu prüfen, bevor sie live geht; wähle „Automatisch übernehmen“ nur, wenn du dem KI-Assistenten vertraust.',
    'El asistente siempre guarda sus ediciones en el historial. Este ajuste decide CUÁNDO esos cambios entran en funcionamiento - cuando la app se recompila y su backend se reinicia para ejecutar el código nuevo. Por app. Elige “Esperar a que yo aplique” para revisar cada cambio antes de que entre en funcionamiento; elige “Aplicar automáticamente” solo si confías en el asistente de IA.',
    'アシスタントは編集を必ず履歴に保存します。この設定は、その変更がいつ反映されるか（アプリが再ビルドされ、新しいコードを実行するためにバックエンドが再起動されるタイミング）を決めます。アプリごとの設定です。反映前に各変更を確認するには「自分で適用するまで待つ」を選び、AIアシスタントを信頼できる場合にのみ「自動的に適用」を選んでください。',
  )}
</p>

<div class="a-field">
  <span class="a-label">{context.t('Mode', 'Mode', 'Modus', 'Modo', 'モード')}</span>
  <label class="a-radio">
    <input
      type="radio"
      name="applyMode"
      value="manual"
      checked={applyState.chosen === 'manual'}
      disabled={applyBusy}
      onchange={() => onapplymode('manual')} />
    <span>
      <strong>{context.t('Wait for me to apply', "Attendre que j'applique", 'Warten, bis ich übernehme', 'Esperar a que yo aplique', '自分で適用するまで待つ')}</strong>{optionSep(context)}{context.t(
        'the safe default: the assistant writes changes, but the running app keeps its current code until you click Apply. Gives you a moment to review before new (powerful) backend code runs.',
        "le choix sûr par défaut : l'assistant écrit les changements, mais l'application en cours garde son code actuel jusqu'à ce que vous cliquiez sur Appliquer. Vous laisse un instant pour vérifier avant que du nouveau code backend (puissant) ne s'exécute.",
        'die sichere Standardeinstellung: Der Assistent schreibt Änderungen, aber die laufende App behält ihren aktuellen Code, bis du auf „Übernehmen“ klickst. So hast du einen Moment zum Prüfen, bevor neuer (mächtiger) Backend-Code läuft.',
        'la opción segura por defecto: el asistente escribe los cambios, pero la app en ejecución mantiene su código actual hasta que hagas clic en Aplicar. Te da un momento para revisar antes de que se ejecute nuevo código de backend (potente).',
        '安全な既定：アシスタントが変更を書き込みますが、「適用」をクリックするまで実行中のアプリは現在のコードのままです。新しい（強力な）バックエンドコードが実行される前に確認する時間があります。',
      )}
    </span>
  </label>
  <label class="a-radio">
    <input
      type="radio"
      name="applyMode"
      value="hot"
      checked={applyState.chosen === 'hot'}
      disabled={applyBusy}
      onchange={() => onapplymode('hot')} />
    <span>
      <strong>{context.t('Apply automatically', 'Appliquer automatiquement', 'Automatisch übernehmen', 'Aplicar automáticamente', '自動的に適用')}</strong>{optionSep(context)}{context.t(
        'fastest: every edit rebuilds and restarts the app immediately. No review step.',
        "le plus rapide : chaque modification recompile et redémarre l'application immédiatement. Aucune étape de vérification.",
        'am schnellsten: Jede Bearbeitung baut die App sofort neu und startet sie neu. Kein Prüfschritt.',
        'lo más rápido: cada edición recompila y reinicia la app de inmediato. Sin paso de revisión.',
        '最速：編集のたびにアプリがすぐに再ビルドされて再起動します。確認の手順はありません。',
      )}
    </span>
  </label>
</div>

{#if applyState.chosen === 'hot'}
  <div class="a-warn">{hotWarningText(context)}</div>
  {#if applyState.held}
    <div class="a-status a-hot-held" data-kind="info" role="status">{hotHeldNowText(context)}</div>
  {/if}
{/if}

{#if applyState.pending}
  <div class="a-field">
    <div class="a-status" data-kind="info">
      {applyState.count > 1
        ? context.t(
            `${applyState.count} pending changes are waiting to be applied. The running app is still on its previous code.`,
            `${applyState.count} changements en attente d'application. L'application en cours utilise toujours son code précédent.`,
            `${applyState.count} ausstehende Änderungen warten darauf, übernommen zu werden. Die laufende App verwendet noch ihren vorherigen Code.`,
            `Hay ${applyState.count} cambios pendientes esperando a aplicarse. La app en ejecución sigue con su código anterior.`,
            `${applyState.count}件の保留中の変更が適用を待っています。実行中のアプリはまだ以前のコードのままです。`,
          )
        : context.t(
            'A pending change is waiting to be applied. The running app is still on its previous code.',
            "Un changement est en attente d'application. L'application en cours utilise toujours son code précédent.",
            'Eine ausstehende Änderung wartet darauf, übernommen zu werden. Die laufende App verwendet noch ihren vorherigen Code.',
            'Hay un cambio pendiente esperando a aplicarse. La app en ejecución sigue con su código anterior.',
            '保留中の変更が適用を待っています。実行中のアプリはまだ以前のコードのままです。',
          )}
    </div>
    {#if applyError}
      <ApplyFailure nativeBuild={applyError.nativeBuild} onfix={onfixapply} />
    {/if}
    <div class="a-row">
      <button class="a-btn" type="button" disabled={agentBusy} onclick={onapply}>
        {context.t('Apply now', 'Appliquer maintenant', 'Jetzt übernehmen', 'Aplicar ahora', '今すぐ適用')}
      </button>
    </div>
  </div>
{:else}
  <div class="a-status" data-kind="ok">
    {context.t('The running app is up to date.', "L'application en cours est à jour.", 'Die laufende App ist auf dem neuesten Stand.', 'La app en ejecución está actualizada.', '実行中のアプリは最新です。')}
  </div>
{/if}

<hr class="a-set-div" />
<h2 class="a-subhead">
  {context.t('Type-checking', 'Vérification des types', 'Typprüfung', 'Comprobación de tipos', '型チェック')}
</h2>
<p class="a-help">
  {context.t(
    'After the assistant changes the app, its type-checker and linter can run to catch mistakes. Types are stripped at build time (nothing is type-checked then), so this never slows down applying a change - only running the check itself takes a moment. Any problems found are handed back to the assistant to fix, through your normal review/apply gate. Per-app.',
    'Après que l’assistant a modifié l’application, son vérificateur de types et son linter peuvent s’exécuter pour repérer les erreurs. Les types sont retirés à la compilation (rien n’y est vérifié), donc cela ne ralentit jamais l’application d’un changement - seule l’exécution de la vérification prend un instant. Les problèmes trouvés sont renvoyés à l’assistant pour correction, via votre vérification/application habituelle. Par application.',
    'Nachdem der Assistent die App geändert hat, können ihr Typprüfer und ihr Linter laufen, um Fehler zu finden. Typen werden beim Build entfernt (dort wird nichts geprüft), daher verlangsamt dies das Übernehmen einer Änderung nie - nur die Prüfung selbst dauert einen Moment. Gefundene Probleme gehen zur Behebung an den Assistenten zurück, über dein gewohntes Prüfen und Übernehmen. Pro App.',
    'Después de que el asistente cambie la app, su comprobador de tipos y su linter pueden ejecutarse para detectar errores. Los tipos se eliminan al compilar (en ese momento no se comprueba nada), así que esto nunca ralentiza aplicar un cambio - solo ejecutar la comprobación en sí tarda un momento. Los problemas encontrados se devuelven al asistente para que los corrija, a través de tu paso habitual de revisión y aplicación. Por app.',
    'アシスタントがアプリを変更したあと、型チェッカーとリンターを実行してミスを見つけることができます。型はビルド時に取り除かれる（その時点では型チェックしない）ため、変更の適用が遅くなることはありません。時間がかかるのはチェック自体の実行だけです。見つかった問題は、通常の確認／適用の手順を通じてアシスタントに渡され、修正されます。アプリごとの設定です。',
  )}
</p>

<!-- A terminal agent replaces the chat, where these choices act (App.svelte
     maybeOfferCheck): only "Clean up the code" hands the check over then. -->
{#if ai.terminalMode}
  {@const name = ai.terminalAgentName}
  <div class="a-status" data-kind="info">
    {context.t(
      `${name} runs in a terminal, so nothing is checked after a change: these choices apply to the chat. To check the code, use “Clean up the code” below.`,
      `${name} s’exécute dans un terminal : rien n’est vérifié après un changement, ces choix valent pour la conversation. Pour vérifier le code, utilisez « Nettoyer le code » ci-dessous.`,
      `${name} läuft in einem Terminal, daher wird nach einer Änderung nichts geprüft: Diese Auswahl gilt für den Chat. Um den Code zu prüfen, nutze unten „Code aufräumen“.`,
      `${name} se ejecuta en una terminal, así que no se comprueba nada después de un cambio: estas opciones son para el chat. Para comprobar el código, usa “Limpiar el código” abajo.`,
      `${name}はターミナルで動作するため、変更後のチェックは行われません。これらの設定はチャット用です。コードをチェックするには、下の「コードをクリーンアップ」を使ってください。`,
    )}
  </div>
{/if}

<div class="a-field">
  <span class="a-label">{context.t('When to check', 'Quand vérifier', 'Wann prüfen', 'Cuándo comprobar', 'チェックするタイミング')}</span>
  <label class="a-radio">
    <input
      type="radio"
      name="typeCheckMode"
      value="ask"
      checked={panel.typeCheckMode === 'ask'}
      onchange={() => setTypeCheckMode('ask')} />
    <span>
      <strong>{context.t('Ask me', 'Me demander', 'Mich fragen', 'Preguntarme', '確認する')}</strong>{optionSep(context)}{context.t(
        'the default: after each change a “Run type check” button appears in the chat. One click runs the check and fixes anything it finds. No waiting unless you ask for it.',
        'le choix par défaut : après chaque changement, un bouton « Vérifier les types » apparaît dans la conversation. Un clic lance la vérification et corrige ce qu’elle trouve. Aucune attente sauf si vous le demandez.',
        'die Standardeinstellung: Nach jeder Änderung erscheint im Chat eine Schaltfläche „Typprüfung ausführen“. Ein Klick startet die Prüfung und behebt alles, was sie findet. Kein Warten, außer du forderst es an.',
        'la opción por defecto: después de cada cambio aparece un botón “Comprobar tipos” en el chat. Un clic ejecuta la comprobación y corrige lo que encuentre. Sin esperas salvo que lo pidas.',
        '既定：変更のたびにチャットに「型チェックを実行」ボタンが表示されます。1回クリックするとチェックが実行され、見つかった問題が修正されます。求めない限り待ち時間はありません。',
      )}
    </span>
  </label>
  <label class="a-radio">
    <input
      type="radio"
      name="typeCheckMode"
      value="automatic"
      checked={panel.typeCheckMode === 'automatic'}
      onchange={() => setTypeCheckMode('automatic')} />
    <span>
      <strong>{context.t('Automatically', 'Automatiquement', 'Automatisch', 'Automáticamente', '自動的に')}</strong>{optionSep(context)}{context.t(
        'after each change the check runs on its own and the assistant fixes what it finds. Hands-off, at the cost of a short pause after each change.',
        'après chaque changement, la vérification s’exécute d’elle-même et l’assistant corrige ce qu’elle trouve. Sans intervention, au prix d’une courte pause après chaque changement.',
        'nach jeder Änderung läuft die Prüfung von selbst und der Assistent behebt, was sie findet. Ohne dein Zutun, um den Preis einer kurzen Pause nach jeder Änderung.',
        'después de cada cambio la comprobación se ejecuta sola y el asistente corrige lo que encuentra. Sin intervención, a cambio de una breve pausa tras cada cambio.',
        '変更のたびにチェックが自動で実行され、見つかった問題をアシスタントが修正します。手間はかかりませんが、変更のたびに少し待ち時間が生じます。',
      )}
    </span>
  </label>
  <label class="a-radio">
    <input
      type="radio"
      name="typeCheckMode"
      value="never"
      checked={panel.typeCheckMode === 'never'}
      onchange={() => setTypeCheckMode('never')} />
    <span>
      <strong>{context.t('Never', 'Jamais', 'Nie', 'Nunca', 'しない')}</strong>{optionSep(context)}{context.t(
        'do not check after changes. You can still run a full check any time with “Clean up the code” below.',
        'ne pas vérifier après les changements. Vous pouvez toujours lancer une vérification complète à tout moment avec « Nettoyer le code » ci-dessous.',
        'nach Änderungen nicht prüfen. Eine vollständige Prüfung kannst du jederzeit unten mit „Code aufräumen“ starten.',
        'no comprobar después de los cambios. Aun así puedes ejecutar una comprobación completa cuando quieras con “Limpiar el código” abajo.',
        '変更後にチェックしません。下の「コードをクリーンアップ」でいつでも完全なチェックを実行できます。',
      )}
    </span>
  </label>
</div>

<hr class="a-set-div" />
<h2 class="a-subhead">
  {context.t('Clean up', 'Nettoyage', 'Aufräumen', 'Limpiar', 'クリーンアップ')}
</h2>
<p class="a-help">
  {context.t(
    'Run the app’s type-checker, fix what it finds, tidy up the linting and remove obviously-dead code - all in one pass. The assistant does it right here in the conversation, and its changes go through your normal review/apply gate like any other edit.',
    'Lance le vérificateur de types de l’application, corrige ce qu’il trouve, nettoie le linting et supprime le code manifestement mort - le tout en une seule passe. L’assistant le fait ici même dans la conversation, et ses changements passent par votre vérification/application habituelle comme toute autre modification.',
    'Führt die Typprüfung der App aus, behebt, was sie findet, räumt das Linting auf und entfernt offensichtlich toten Code - alles in einem Durchgang. Der Assistent erledigt das direkt hier in der Unterhaltung, und seine Änderungen durchlaufen wie jede andere Bearbeitung deine übliche Prüfung und Übernahme.',
    'Ejecuta el comprobador de tipos de la app, corrige lo que encuentre, corrige los avisos del linter y elimina el código claramente muerto - todo de una vez. El asistente lo hace aquí mismo en la conversación, y sus cambios pasan por tu revisión/aplicación habitual como cualquier otra edición.',
    'アプリの型チェックを実行し、見つかった問題を修正し、リントを整え、明らかに使われていないコードを削除します：すべて1回で行います。アシスタントがこの会話の中で行い、その変更はほかの編集と同じく、通常の確認と適用の手順を通ります。',
  )}
</p>
<div class="a-row">
  <button
    class="a-btn"
    type="button"
    onclick={oncleanup}
    disabled={cleanupBusy || chatBusy}>
    {cleanupBusy
      ? context.t('Checking the code…', 'Vérification du code…', 'Code wird geprüft…', 'Comprobando el código…', 'コードをチェックしています…')
      : context.t('Clean up the code', 'Nettoyer le code', 'Code aufräumen', 'Limpiar el código', 'コードをクリーンアップ')}
  </button>
</div>

{#if testsOffered}
  <hr class="a-set-div" />
  <h2 class="a-subhead">
    {context.t('Tests', 'Tests', 'Tests', 'Pruebas', 'テスト')}
  </h2>
  <p class="a-help">
    {context.t(
      'Run the app’s unit tests. If they all pass you’ll see it here; if any fail, the assistant fixes them right here in the conversation, through your normal review/apply gate. Browser (end-to-end) tests need a real browser, so run those in a terminal with “npm run test:e2e”.',
      'Lance les tests unitaires de l’application. S’ils passent tous, vous le verrez ici ; si l’un échoue, l’assistant le corrige ici même dans la conversation, via votre vérification/application habituelle. Les tests navigateur (bout en bout) nécessitent un vrai navigateur : lancez-les dans un terminal avec « npm run test:e2e ».',
      'Führt die Unit-Tests der App aus. Wenn alle bestehen, siehst du es hier; wenn welche fehlschlagen, behebt der Assistent sie direkt hier in der Unterhaltung, über deine übliche Prüfung und Übernahme. Browser-Tests (End-to-End) brauchen einen echten Browser, führe sie daher in einem Terminal mit „npm run test:e2e“ aus.',
      'Ejecuta las pruebas unitarias de la app. Si todas pasan, lo verás aquí; si alguna falla, el asistente la corrige aquí mismo en la conversación, mediante tu revisión/aplicación habitual. Las pruebas de navegador (de extremo a extremo) necesitan un navegador real, así que ejecútalas en una terminal con “npm run test:e2e”.',
      'アプリの単体テストを実行します。すべて成功すればここに表示されます。失敗したものがあれば、アシスタントがこの会話の中で、通常の確認と適用の手順を通して修正します。ブラウザー（エンドツーエンド）テストには実際のブラウザーが必要なため、ターミナルで「npm run test:e2e」を実行してください。',
    )}
  </p>
  <div class="a-row">
    <button
      class="a-btn"
      type="button"
      onclick={onruntests}
      disabled={runTestsBusy || chatBusy}>
      {runTestsBusy
        ? context.t('Running the tests…', 'Exécution des tests…', 'Tests werden ausgeführt…', 'Ejecutando las pruebas…', 'テストを実行しています…')
        : context.t('Run tests', 'Lancer les tests', 'Tests ausführen', 'Ejecutar pruebas', 'テストを実行')}
    </button>
  </div>
{/if}
