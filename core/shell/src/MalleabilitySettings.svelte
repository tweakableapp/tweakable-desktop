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
  import { getAssistantContext } from './context.svelte';
  import { closeToast, flashSaved, loadTypeCheckMode, panel, toastError } from './panel.svelte';
  import ApplyFailure from './ApplyFailure.svelte';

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
              )
            : context.t(
                'Saved. The app now runs in stable-mode.',
                "Enregistré. L'application tourne maintenant en mode stable.",
              ),
        );
      } else {
        toastError(
          res.error ||
          context.t(
            'The runtime could not be switched. The app is still on its previous mode.',
            "Le mode d'exécution n'a pas pu être changé. L'application utilise toujours son mode précédent.",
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
            )
          : panel.typeCheckMode === 'never'
            ? context.t(
                'Saved. No type check after a change.',
                'Enregistré. Aucune vérification des types après un changement.',
              )
            : context.t(
                'Saved. A type check is offered after each change.',
                'Enregistré. Une vérification des types est proposée après chaque changement.',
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
  )}
</p>

<h2 class="a-subhead">{context.t('Runtime', 'Mode d’exécution')}</h2>
{#if supportsEditMode}
  <p class="a-help">
    {context.t(
      'The same app can run two ways. Switch to edit-mode before making a lot of changes - each approved change then appears almost instantly, without losing what you were doing - then switch back to stable-mode when you are done. Both run the very same app; stable-mode is just this app when nobody is editing.',
    "La même application peut s’exécuter de deux façons. Passez en mode édition avant de faire beaucoup de changements - chaque changement approuvé apparaît alors presque instantanément, sans perdre ce que vous faisiez - puis revenez en mode stable une fois terminé. Les deux exécutent exactement la même application ; le mode stable, c’est simplement cette application quand personne ne l’édite.",
  )}
</p>

<div class="a-field">
  <span class="a-label">{context.t('Mode', 'Mode')}</span>
  <label class="a-radio">
    <input
      type="radio"
      name="runtimeMode"
      value="prod"
      checked={runtimeMode === 'prod'}
      disabled={applyState.applying}
      onchange={() => setRuntimeMode('prod')} />
    <span>
      <strong>{context.t('Stable-mode', 'Mode stable')}</strong>
      - {context.t(
        'the default: lean and hardened, the way the app normally runs. Best when you are not actively making changes.',
        "le choix par défaut : léger et renforcé, la façon dont l’application s’exécute normalement. Idéal quand vous ne faites pas activement de changements.",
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
      <strong>{context.t('Edit-mode', 'Mode édition')}</strong>
      - {context.t(
        'for a lot of changes: approved changes apply almost instantly - a change to how things look even keeps your place (other changes reload the page) - at the cost of more memory and a slower startup (the app takes a second or two longer to open). Turn it on while reshaping, off when you are done.',
        "pour beaucoup de changements : les changements approuvés s’appliquent presque instantanément - un changement d’apparence conserve même votre contexte (les autres rechargent la page) - au prix de plus de mémoire et d’un démarrage plus lent (l’application met une ou deux secondes de plus à s’ouvrir). Activez-le pendant le remodelage, désactivez-le une fois terminé.",
      )}
    </span>
  </label>
</div>

{#if applyState.applying}
  <div class="a-status" data-kind="info">
    {context.t('Switching the runtime…', "Changement du mode d’exécution…")}
  </div>
{/if}
{#if runtimeMode === 'dev'}
  <div class="a-status" data-kind="info">
    {context.t(
      'Edit-mode is on. Changes still need your approval before they run - only the speed changes, not the safety.',
      "Le mode édition est activé. Les changements nécessitent toujours votre approbation avant de s’exécuter - seule la vitesse change, pas la sécurité.",
    )}
  </div>
{/if}
{:else}
  <p class="a-help">
    {context.t(
      'This app runs in stable-mode only - it declares no dev server, so edit-mode is not available. Approved changes still apply; the app is rebuilt and reloaded to run them.',
      "Cette application s’exécute uniquement en mode stable - elle ne déclare aucun serveur de développement, donc le mode édition n’est pas disponible. Les changements approuvés s’appliquent quand même ; l’application est recompilée et rechargée pour les exécuter.",
    )}
  </p>
{/if}

<hr class="a-set-div" />
<h2 class="a-subhead">{context.t('Applying changes', 'Application des changements')}</h2>
<p class="a-help">
  {context.t(
    'The assistant always saves its edits to history. This setting decides WHEN those changes go live - when the app is rebuilt and its backend restarts to run the new code. Per-app. Choose "Wait for me to apply" to review each change before it goes live; choose "Apply automatically" only if you trust the AI assistant.',
    "L'assistant enregistre toujours ses modifications dans l'historique. Ce réglage décide QUAND ces changements sont appliqués - lorsque l'application est recompilée et que son backend redémarre pour exécuter le nouveau code. Par application. Choisissez « Attendre que j'applique » pour vérifier chaque changement avant qu'il ne soit appliqué ; ne choisissez « Appliquer automatiquement » que si vous faites confiance à l'assistant IA.",
  )}
</p>

<div class="a-field">
  <span class="a-label">{context.t('Mode', 'Mode')}</span>
  <label class="a-radio">
    <input
      type="radio"
      name="applyMode"
      value="manual"
      checked={applyState.mode === 'manual'}
      disabled={applyBusy}
      onchange={() => onapplymode('manual')} />
    <span>
      <strong>{context.t('Wait for me to apply', "Attendre que j'applique")}</strong>
      - {context.t(
        'the safe default: the assistant writes changes, but the running app keeps its current code until you click Apply. Gives you a moment to review before new (powerful) backend code runs.',
        "le choix sûr par défaut : l'assistant écrit les changements, mais l'application en cours garde son code actuel jusqu'à ce que vous cliquiez sur Appliquer. Vous laisse un instant pour vérifier avant que du nouveau code backend (puissant) ne s'exécute.",
      )}
    </span>
  </label>
  <label class="a-radio">
    <input
      type="radio"
      name="applyMode"
      value="hot"
      checked={applyState.mode === 'hot'}
      disabled={applyBusy}
      onchange={() => onapplymode('hot')} />
    <span>
      <strong>{context.t('Apply automatically', 'Appliquer automatiquement')}</strong>
      - {context.t(
        'fastest: every edit rebuilds and restarts the app immediately. No review step.',
        "le plus rapide : chaque modification recompile et redémarre l'application immédiatement. Aucune étape de vérification.",
      )}
    </span>
  </label>
</div>

{#if applyState.mode === 'hot'}
  <div class="a-warn">
    {context.t(
      'Heads up: with automatic apply, code the assistant writes runs the moment it is written. If a bad instruction slips into what the assistant reads, its changes take effect with no review. The assistant itself stays sandboxed (see Containment); this is about the app code it produces.',
      "Attention : avec l'application automatique, le code que l'assistant écrit s'exécute dès qu'il est écrit. Si une mauvaise instruction se glisse dans ce que lit l'assistant, ses changements prennent effet sans vérification. L'assistant lui-même reste dans le bac à sable (voir Confinement) ; il s'agit ici du code d'application qu'il produit.",
    )}
  </div>
{/if}

{#if applyState.pending}
  <div class="a-field">
    <div class="a-status" data-kind="info">
      {applyState.count > 1
        ? context.t(
            `${applyState.count} pending changes are waiting to be applied.`,
            `${applyState.count} changements en attente d'application.`,
          )
        : context.t(
            'A pending change is waiting to be applied.',
            "Un changement est en attente d'application.",
          )}
      {context.t(
        'The running app is still on its previous code.',
        "L'application en cours utilise toujours son code précédent.",
      )}
    </div>
    {#if applyError}
      <ApplyFailure nativeBuild={applyError.nativeBuild} onfix={onfixapply} />
    {/if}
    <div class="a-row">
      <button class="a-btn" type="button" disabled={agentBusy} onclick={onapply}>
        {context.t('Apply now', 'Appliquer maintenant')}
      </button>
    </div>
  </div>
{:else}
  <div class="a-status" data-kind="ok">
    {context.t('The running app is up to date.', "L'application en cours est à jour.")}
  </div>
{/if}

<hr class="a-set-div" />
<h2 class="a-subhead">
  {context.t('Type-checking', 'Vérification des types')}
</h2>
<p class="a-help">
  {context.t(
    'After the assistant changes the app, its type-checker and linter can run to catch mistakes. Type errors are stripped at build time, so this never slows down applying a change - only running the check itself takes a moment. Any problems found are handed back to the assistant to fix, through your normal review/apply gate. Per-app.',
    'Après que l’assistant a modifié l’application, son vérificateur de types et son linter peuvent s’exécuter pour repérer les erreurs. Les erreurs de type sont supprimées à la compilation, donc cela ne ralentit jamais l’application d’un changement - seule l’exécution de la vérification prend un instant. Les problèmes trouvés sont renvoyés à l’assistant pour correction, via votre vérification/application habituelle. Par application.',
  )}
</p>

<div class="a-field">
  <span class="a-label">{context.t('When to check', 'Quand vérifier')}</span>
  <label class="a-radio">
    <input
      type="radio"
      name="typeCheckMode"
      value="ask"
      checked={panel.typeCheckMode === 'ask'}
      onchange={() => setTypeCheckMode('ask')} />
    <span>
      <strong>{context.t('Ask me', 'Me demander')}</strong>
      - {context.t(
        'the default: after each change a “Run type check” button appears in the chat. One click runs the check and fixes anything it finds. No waiting unless you ask for it.',
        'le choix par défaut : après chaque changement, un bouton « Vérifier les types » apparaît dans la conversation. Un clic lance la vérification et corrige ce qu’elle trouve. Aucune attente sauf si vous le demandez.',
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
      <strong>{context.t('Automatically', 'Automatiquement')}</strong>
      - {context.t(
        'after each change the check runs on its own and the assistant fixes what it finds. Hands-off, at the cost of a short pause after each change.',
        'après chaque changement, la vérification s’exécute d’elle-même et l’assistant corrige ce qu’elle trouve. Sans intervention, au prix d’une courte pause après chaque changement.',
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
      <strong>{context.t('Never', 'Jamais')}</strong>
      - {context.t(
        'do not check after changes. You can still run a full check any time with “Clean up the code” below.',
        'ne pas vérifier après les changements. Vous pouvez toujours lancer une vérification complète à tout moment avec « Nettoyer le code » ci-dessous.',
      )}
    </span>
  </label>
</div>

<hr class="a-set-div" />
<h2 class="a-subhead">
  {context.t('Clean up', 'Nettoyage')}
</h2>
<p class="a-help">
  {context.t(
    'Run the app’s type-checker, fix what it finds, tidy up the linting and remove obviously-dead code - all in one pass. The assistant does it right here in the conversation, and its changes go through your normal review/apply gate like any other edit.',
    'Lance le vérificateur de types de l’application, corrige ce qu’il trouve, nettoie le linting et supprime le code manifestement mort - le tout en une seule passe. L’assistant le fait ici même dans la conversation, et ses changements passent par votre vérification/application habituelle comme toute autre modification.',
  )}
</p>
<div class="a-row">
  <button
    class="a-btn"
    type="button"
    onclick={oncleanup}
    disabled={cleanupBusy || chatBusy}>
    {cleanupBusy
      ? context.t('Checking the code…', 'Vérification du code…')
      : context.t('Clean up the code', 'Nettoyer le code')}
  </button>
</div>

{#if testsOffered}
  <hr class="a-set-div" />
  <h2 class="a-subhead">
    {context.t('Tests', 'Tests')}
  </h2>
  <p class="a-help">
    {context.t(
      'Run the app’s unit tests. If they all pass you’ll see it here; if any fail, the assistant fixes them right here in the conversation, through your normal review/apply gate. Browser (end-to-end) tests need a real browser, so run those in a terminal with “npm run test:e2e”.',
      'Lance les tests unitaires de l’application. S’ils passent tous, vous le verrez ici ; si l’un échoue, l’assistant le corrige ici même dans la conversation, via votre vérification/application habituelle. Les tests navigateur (bout en bout) nécessitent un vrai navigateur : lancez-les dans un terminal avec « npm run test:e2e ».',
    )}
  </p>
  <div class="a-row">
    <button
      class="a-btn"
      type="button"
      onclick={onruntests}
      disabled={runTestsBusy || chatBusy}>
      {runTestsBusy
        ? context.t('Running the tests…', 'Exécution des tests…')
        : context.t('Run tests', 'Lancer les tests')}
    </button>
  </div>
{/if}
