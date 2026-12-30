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
  import { quotedNames } from '../../src/i18n';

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
    const names = quotedNames(f.packages);
    const what =
      f.packages.length > 0
        ? (f.packages.length > 1
            ? context.t(
                `The packages ${names.en} must be compiled on this computer, and that failed`,
                `Les paquets ${names.fr} doivent être compilés sur cet ordinateur, et cela a échoué`,
                `Die Pakete ${names.de} müssen auf diesem Computer kompiliert werden, und das ist fehlgeschlagen`,
                `Los paquetes ${names.es} deben compilarse en este equipo, y eso falló`,
                `パッケージ${names.ja}はこのコンピューターでコンパイルする必要がありますが、失敗しました`,
              )
            : context.t(
                `The package ${names.en} must be compiled on this computer, and that failed`,
                `Le paquet ${names.fr} doit être compilé sur cet ordinateur, et cela a échoué`,
                `Das Paket ${names.de} muss auf diesem Computer kompiliert werden, und das ist fehlgeschlagen`,
                `El paquete ${names.es} debe compilarse en este equipo, y eso falló`,
                `パッケージ${names.ja}はこのコンピューターでコンパイルする必要がありますが、失敗しました`,
              ))
        : context.t(
            'A dependency must be compiled on this computer, and that failed',
            'Une dépendance doit être compilée sur cet ordinateur, et cela a échoué',
            'Eine Abhängigkeit muss auf diesem Computer kompiliert werden, und das ist fehlgeschlagen',
            'Una dependencia debe compilarse en este equipo, y eso falló',
            '依存関係をこのコンピューターでコンパイルする必要がありますが、失敗しました',
          );
    const yesNo = (v: string | null) => (v ? context.t('yes', 'oui', 'ja', 'sí', 'はい') : context.t('no', 'non', 'nein', 'no', 'いいえ'));
    const compiler = yesNo(f.compiler);
    const python = yesNo(f.python);
    const probe = context.t(
      `Found here: C compiler ${compiler}, Python ${python}.`,
      `Présents ici : compilateur C ${compiler}, Python ${python}.`,
      `Hier gefunden: C-Compiler ${compiler}, Python ${python}.`,
      `Encontrado aquí: compilador de C ${compiler}, Python ${python}.`,
      `検出結果（Cコンパイラー：${compiler}、Python：${python}）。`,
    );
    const alternative = context.t(
      'The usual fix is to ask the assistant to use a pure-JavaScript alternative instead - nothing to install, and the app stays portable.',
      "La solution habituelle : demander à l'assistant d'utiliser plutôt une alternative en pur JavaScript - rien à installer, et l'application reste portable.",
      'Die übliche Lösung: Bitte den Assistenten, stattdessen eine Alternative in reinem JavaScript zu verwenden - nichts zu installieren, und die App bleibt portabel.',
      'La solución habitual es pedirle al asistente que use en su lugar una alternativa en JavaScript puro - no hay nada que instalar y la app sigue siendo portable.',
      '通常の解決策は、代わりに純粋なJavaScriptの代替手段を使うようアシスタントに頼むことです。インストールは不要で、アプリの移植性も保たれます。',
    );
    if (f.glibcLinked && f.glibcLinked.length > 0) {
      // The Linux NEEDED guard: the install worked, but an addon is linked
      // against glibc.
      const list = quotedNames(f.glibcLinked.map((g) => g.package));
      return context.t(
        `The install succeeded, but it left native code linked against the system C library (glibc): ${list.en}. The app runs on Tweakable's bundled Node, which is musl-linked, so such an addon loads only by accident and can crash - the change was not applied. ${alternative} A package that publishes musl builds also works.`,
        `L'installation a réussi, mais elle a laissé du code natif lié à la bibliothèque C du système (glibc) : ${list.fr}. L'application tourne sur le Node intégré de Tweakable, lié à musl, donc un tel module ne se charge que par accident et peut planter - le changement n'a pas été appliqué. ${alternative} Un paquet qui publie des versions musl fonctionne aussi.`,
        `Die Installation war erfolgreich, hat aber nativen Code hinterlassen, der gegen die C-Bibliothek des Systems (glibc) gelinkt ist: ${list.de}. Die App läuft auf dem mitgelieferten Node von Tweakable, das gegen musl gelinkt ist, daher lädt ein solches Addon nur zufällig und kann abstürzen - die Änderung wurde nicht übernommen. ${alternative} Ein Paket, das musl-Builds veröffentlicht, funktioniert ebenfalls.`,
        `La instalación se completó, pero dejó código nativo enlazado con la biblioteca C del sistema (glibc): ${list.es}. La app se ejecuta en el Node incluido en Tweakable, que está enlazado con musl, así que un complemento así solo carga por casualidad y puede fallar - el cambio no se aplicó. ${alternative} Un paquete que publique compilaciones para musl también funciona.`,
        `インストールは成功しましたが、システムのCライブラリ（glibc）にリンクされたネイティブコードが残りました：${list.ja}。アプリはTweakableに同梱のNode（muslリンク）で動作するため、このようなアドオンは偶然にしか読み込まれず、クラッシュする可能性があります。そのため、変更は適用されませんでした。${alternative}muslビルドを公開しているパッケージも使えます。`,
      );
    }
    if (f.platform === 'linux' && f.toolchain === 'bundled') {
      return context.t(
        `${what}. It was compiled with Tweakable's bundled toolchain (nothing from this computer is used), so this is a build error in the package's own native code, not a missing tool. ${alternative} Or ask the assistant to read the compiler output and fix the build.`,
        `${what}. Il a été compilé avec la chaîne d'outils intégrée de Tweakable (rien de cet ordinateur n'est utilisé) : c'est donc une erreur de compilation dans le code natif du paquet lui-même, pas un outil manquant. ${alternative} Ou demandez à l'assistant de lire la sortie du compilateur et de corriger la compilation.`,
        `${what}. Es wurde mit der mitgelieferten Toolchain von Tweakable kompiliert (nichts von diesem Computer wird verwendet), also ist dies ein Build-Fehler im eigenen nativen Code des Pakets, kein fehlendes Werkzeug. ${alternative} Oder bitte den Assistenten, die Compiler-Ausgabe zu lesen und den Build zu reparieren.`,
        `${what}. Se compiló con la cadena de herramientas incluida en Tweakable (no se usa nada de este equipo), así que es un error de compilación en el código nativo del propio paquete, no una herramienta que falte. ${alternative} O pide al asistente que lea la salida del compilador y arregle la compilación.`,
        `${what}。Tweakableに同梱のツールチェーンでコンパイルされたため（このコンピューターのものは何も使われていません）、これはツールの不足ではなく、パッケージ自体のネイティブコードのビルドエラーです。${alternative}または、アシスタントにコンパイラーの出力を読んでビルドを修正するよう依頼してください。`,
      );
    }
    if (f.platform === 'linux' && f.toolchain === 'missing') {
      return context.t(
        `${what}: this Tweakable build has no bundled toolchain, and the system compiler is never used for an app's native code. ${alternative}`,
        `${what} : cette version de Tweakable n'a pas de chaîne d'outils intégrée, et le compilateur du système n'est jamais utilisé pour le code natif d'une application. ${alternative}`,
        `${what}: Dieser Tweakable-Build hat keine mitgelieferte Toolchain, und der System-Compiler wird nie für den nativen Code einer App verwendet. ${alternative}`,
        `${what}: esta compilación de Tweakable no incluye cadena de herramientas, y el compilador del sistema nunca se usa para el código nativo de una app. ${alternative}`,
        `${what}：このTweakableビルドにはツールチェーンが同梱されておらず、アプリのネイティブコードにシステムのコンパイラーが使われることはありません。${alternative}`,
      );
    }
    let install: string;
    if (f.platform === 'linux') {
      install = context.t(
        "Installing your distribution's build tools does not help: the app runs on Tweakable's bundled Node, which is musl-linked, and an addon built with the system compiler loads only by accident - it can crash at load or misbehave silently - so the system compiler is never used.",
        "Installer les outils de compilation de votre distribution n'aide pas : l'application tourne sur le Node intégré de Tweakable, lié à musl, et un module compilé avec le compilateur du système ne se charge que par accident - il peut planter au chargement ou se comporter de façon imprévisible - donc le compilateur du système n'est jamais utilisé.",
        'Die Build-Werkzeuge deiner Distribution zu installieren hilft nicht: Die App läuft auf dem mitgelieferten Node von Tweakable, das gegen musl gelinkt ist, und ein mit dem System-Compiler gebautes Addon lädt nur zufällig - es kann beim Laden abstürzen oder sich unbemerkt fehlerhaft verhalten - daher wird der System-Compiler nie verwendet.',
        'Instalar las herramientas de compilación de tu distribución no ayuda: la app se ejecuta en el Node incluido en Tweakable, que está enlazado con musl, y un complemento compilado con el compilador del sistema solo carga por casualidad (puede fallar al cargar o comportarse mal sin avisar), así que el compilador del sistema nunca se usa.',
        'ディストリビューションのビルドツールをインストールしても解決しません：アプリはTweakableに同梱されたNode（muslリンク）で動作するため、システムのコンパイラーでビルドしたアドオンはたまたま読み込めるだけで、読み込み時にクラッシュしたり、気づかないうちに誤動作したりする可能性があります。そのため、システムのコンパイラーは使用されません。',
      );
    } else if (f.platform === 'darwin') {
      install = context.t(
        'Or install the Xcode Command Line Tools (run "xcode-select --install" in Terminal) and Python 3, then apply again.',
        'Ou installez les Xcode Command Line Tools (lancez « xcode-select --install » dans le Terminal) et Python 3, puis appliquez de nouveau.',
        'Oder installiere die Xcode Command Line Tools (führe „xcode-select --install“ im Terminal aus) und Python 3 und übernimm dann erneut.',
        'O instala las Xcode Command Line Tools (ejecuta “xcode-select --install” en Terminal) y Python 3, y luego vuelve a aplicar.',
        'または、Xcode Command Line Tools（ターミナルで「xcode-select --install」を実行）とPython 3をインストールしてから、もう一度適用してください。',
      );
    } else if (f.platform === 'win32') {
      install = context.t(
        'Or install Visual Studio Build Tools (the "Desktop development with C++" workload) and Python 3, then apply again.',
        'Ou installez Visual Studio Build Tools (la charge de travail « Développement Desktop en C++ ») et Python 3, puis appliquez de nouveau.',
        'Oder installiere die Visual Studio Build Tools (die Workload „Desktopentwicklung mit C++“) und Python 3 und übernimm dann erneut.',
        'O instala Visual Studio Build Tools (la carga de trabajo “Desarrollo para el escritorio con C++”) y Python 3, y luego vuelve a aplicar.',
        'または、Visual Studio Build Tools（「C++によるデスクトップ開発」ワークロード）とPython 3をインストールしてから、もう一度適用してください。',
      );
    } else {
      install = context.t(
        'Or install a C/C++ compiler and Python 3, then apply again.',
        'Ou installez un compilateur C/C++ et Python 3, puis appliquez de nouveau.',
        'Oder installiere einen C/C++-Compiler und Python 3 und übernimm dann erneut.',
        'O instala un compilador de C/C++ y Python 3, y luego vuelve a aplicar.',
        'または、C/C++コンパイラーとPython 3をインストールしてから、もう一度適用してください。',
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
      'Diese Änderung konnte nicht übernommen werden - die App ließ sich nicht bauen, daher läuft noch die vorherige Version. Deine Änderungen sind sicher und weiterhin ausstehend.',
      'No se pudo aplicar este cambio - la app no se compiló, así que sigue ejecutando la versión anterior. Tus cambios están a salvo y siguen pendientes.',
      'この変更を適用できませんでした：アプリをビルドできなかったため、以前のバージョンのまま実行されています。変更は失われておらず、保留中のままです。',
    )}
  </p>
  {#if nativeBuild}
    <p class="a-apply-fail-msg a-apply-fail-native">{nativeBuildExplanation(nativeBuild)}</p>
  {/if}
  <button class="a-btn a-apply-fix" type="button" onclick={onfix}>
    {context.t('Ask the assistant to fix it', "Demander à l'assistant de corriger", 'Vom Assistenten beheben lassen', 'Pedir al asistente que lo corrija', 'アシスタントに修正を依頼')}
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
