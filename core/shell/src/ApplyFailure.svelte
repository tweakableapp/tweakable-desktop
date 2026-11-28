<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  A failed Apply, in plain language (no build log / stack trace): the app is
  unchanged, the changes are still pending, and one click hands the error to the
  assistant to fix (the Review panel + Settings > Malleability).
-->
<script lang="ts">
  import type { NativeBuildFailure } from '../../src/shell-bridge';
  import { getAssistantContext } from './context.svelte';

  let {
    nativeBuild,
    onfix,
  }: {
    /**
     * Set when a native dependency could not be built: its own explanation.
     */
    nativeBuild?: NativeBuildFailure;
    /**
     * "Ask the assistant to fix it".
     */
    onfix: () => void;
  } = $props();

  const context = getAssistantContext();

  /**
   * The message for a NATIVE dependency install failure (a package that
   * compiles at install - node-gyp - and could not be built here): what
   * happened, what this machine has, and the options - in the user's language.
   * Rendered under the generic failed-Apply text wherever it appears.
   */
  function nativeBuildExplanation(f: NativeBuildFailure): string {
    const names = f.packages.map((p) => `"${p}"`).join(', ');
    const what =
      f.packages.length > 0
        ? context.t(
            `The package${f.packages.length > 1 ? 's' : ''} ${names} must be compiled on this computer, and that failed`,
            `Le${f.packages.length > 1 ? 's' : ''} paquet${f.packages.length > 1 ? 's' : ''} ${names} doi${f.packages.length > 1 ? 'vent' : 't'} être compilé${f.packages.length > 1 ? 's' : ''} sur cet ordinateur, et cela a échoué`,
          )
        : context.t(
            'A dependency must be compiled on this computer, and that failed',
            'Une dépendance doit être compilée sur cet ordinateur, et cela a échoué',
          );
    const yesNo = (v: string | null) => (v ? context.t('yes', 'oui') : context.t('no', 'non'));
    const probe = context.t(
      `Found here: C compiler ${yesNo(f.compiler)}, Python ${yesNo(f.python)}.`,
      `Présents ici : compilateur C ${yesNo(f.compiler)}, Python ${yesNo(f.python)}.`,
    );
    const alternative = context.t(
      'The usual fix is to ask the assistant to use a pure-JavaScript alternative instead - nothing to install, and the app stays portable.',
      "La solution habituelle : demander à l'assistant d'utiliser plutôt une alternative en pur JavaScript - rien à installer, et l'application reste portable.",
    );
    if (f.glibcLinked && f.glibcLinked.length > 0) {
      // The Linux NEEDED guard: the install worked, but an addon is linked
      // against glibc.
      const list = f.glibcLinked.map((g) => `"${g.package}"`).join(', ');
      return context.t(
        `The install succeeded, but it left native code linked against the system C library (glibc): ${list}. The app runs on Tweakable's bundled Node, which is musl-linked, so such an addon loads only by accident and can crash - the change was not applied. ${alternative} A package that publishes musl builds also works.`,
        `L'installation a réussi, mais elle a laissé du code natif lié à la bibliothèque C du système (glibc) : ${list}. L'application tourne sur le Node intégré de Tweakable, lié à musl, donc un tel module ne se charge que par accident et peut planter - le changement n'a pas été appliqué. ${alternative} Un paquet qui publie des versions musl fonctionne aussi.`,
      );
    }
    if (f.platform === 'linux' && f.toolchain === 'bundled') {
      return context.t(
        `${what}. It was compiled with Tweakable's bundled toolchain (nothing from this computer is used), so this is a build error in the package's own native code, not a missing tool. ${alternative} Or ask the assistant to read the compiler output and fix the build.`,
        `${what}. Il a été compilé avec la chaîne d'outils intégrée de Tweakable (rien de cet ordinateur n'est utilisé) : c'est donc une erreur de compilation dans le code natif du paquet lui-même, pas un outil manquant. ${alternative} Ou demandez à l'assistant de lire la sortie du compilateur et de corriger la compilation.`,
      );
    }
    if (f.platform === 'linux' && f.toolchain === 'missing') {
      return context.t(
        `${what}: this Tweakable build has no bundled toolchain, and the system compiler is never used for an app's native code. ${alternative}`,
        `${what} : cette version de Tweakable n'a pas de chaîne d'outils intégrée, et le compilateur du système n'est jamais utilisé pour le code natif d'une application. ${alternative}`,
      );
    }
    let install: string;
    if (f.platform === 'linux') {
      install = context.t(
        "Installing your distribution's build tools does not help: the app runs on Tweakable's bundled Node, which is musl-linked, and an addon built with the system compiler loads only by accident - it can crash at load or misbehave silently - so the system compiler is never used.",
        "Installer les outils de compilation de votre distribution n'aide pas : l'application tourne sur le Node intégré de Tweakable, lié à musl, et un module compilé avec le compilateur du système ne se charge que par accident - il peut planter au chargement ou se comporter de façon imprévisible - donc le compilateur du système n'est jamais utilisé.",
      );
    } else if (f.platform === 'darwin') {
      install = context.t(
        'Or install the Xcode Command Line Tools (run "xcode-select --install" in Terminal) and Python 3, then apply again.',
        'Ou installez les Xcode Command Line Tools (lancez « xcode-select --install » dans le Terminal) et Python 3, puis appliquez de nouveau.',
      );
    } else if (f.platform === 'win32') {
      install = context.t(
        'Or install Visual Studio Build Tools (the "Desktop development with C++" workload) and Python 3, then apply again.',
        'Ou installez Visual Studio Build Tools (la charge de travail « Développement Desktop en C++ ») et Python 3, puis appliquez de nouveau.',
      );
    } else {
      install = context.t(
        'Or install a C/C++ compiler and Python 3, then apply again.',
        'Ou installez un compilateur C/C++ et Python 3, puis appliquez de nouveau.',
      );
    }
    return `${what}. ${probe} ${alternative} ${install}`;
  }
</script>

<div class="a-apply-fail" role="alert">
  <p class="a-apply-fail-msg">
    {context.t(
      "This change couldn't be applied - the app didn't build, so it's still running the previous version. Your changes are safe and still pending.",
      "Ce changement n'a pas pu être appliqué - l'application ne s'est pas compilée, elle utilise donc toujours la version précédente. Vos changements sont intacts et toujours en attente.",
    )}
  </p>
  {#if nativeBuild}
    <p class="a-apply-fail-msg a-apply-fail-native">{nativeBuildExplanation(nativeBuild)}</p>
  {/if}
  <button class="a-btn a-apply-fix" type="button" onclick={onfix}>
    {context.t('Ask the assistant to fix it', "Demander à l'assistant de corriger")}
  </button>
</div>

<style>
  /*
   * Danger-toned like .a-status[data-kind='danger'], with room for the
   * one-click fix.
   */
  .a-apply-fail {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 10px;
    margin-bottom: 12px;
    font-size: 12px;
    line-height: 1.5;
    padding: 10px 12px;
    border-radius: 6px;
    border: 1px solid var(--danger-border);
    background: var(--danger-bg);
    color: var(--danger-text);
  }
  .a-apply-fail-msg {
    margin: 0;
  }
  /*
   * The native-dependency explanation: same tone, slightly quieter than the
   * headline.
   */
  .a-apply-fail-native {
    opacity: 0.9;
  }
  .a-apply-fix {
    flex: none;
  }
</style>
