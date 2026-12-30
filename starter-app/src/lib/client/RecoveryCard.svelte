<script lang="ts">
  //============================================================================
  // Shared recovery UI for the app's error paths: src/routes/+error.svelte
  // (SvelteKit load/SSR errors + 404s) and the <svelte:boundary> in
  // +layout.svelte (client render crashes). Kept dependency-light on purpose -
  // it renders when part of the app has failed - so it talks to
  // window.tweakable directly. Both callers render inside +layout.svelte, which
  // has already set up the shared app Context, so the card speaks the app's own
  // language; the browser language is only the fallback when no Context exists.
  //
  // The Tweakable core's own crash-recovery dialog only fires when the app
  // PROCESS exits; these in-app errors keep the process alive, so the core
  // never sees them - this card is how the user gets help (reload / ask the
  // assistant / restore a working version via the assistant's History).
  //============================================================================

  import { getAppContext } from '$lib/common/context.svelte';
  import { langFromLocale } from '$lib/common/i18n';

  const { detail = '' }: { detail?: string } = $props();

  const tw = () => (typeof window !== 'undefined' ? window.tweakable : undefined);
  const browserLang = langFromLocale(typeof navigator !== 'undefined' ? navigator.language : '');
  const context = getAppContext(browserLang);

  // Report to the app's own main process (it prints it on the output the core
  // watches). Best-effort; client-only ($effect never runs during SSR).
  $effect(() => {
    try {
      tw()?.recovery?.report({ message: detail });
    } catch {
      /* the bridge may be unavailable - the on-screen card is the fallback */
    }
  });

  function reload() {
    window.location.reload();
  }

  function copy() {
    try {
      void navigator.clipboard?.writeText(detail);
    } catch {
      /* ignore - the error is shown selectable below */
    }
  }

  /**
   * One click to the fix path: copy the error AND open the assistant beside the
   * app, where the user can paste it ("please fix this") or use its History to
   * restore the last working version.
   */
  function askAssistant() {
    copy();
    try {
      tw()?.assistant?.summon();
    } catch {
      /*
       * standalone (no core): the assistant isn't available; Reload + Copy
       * still work
       */
    }
  }
</script>

<div class="tw-recover">
  <div class="tw-recover-card">
    <h1>
      {context.t(
        'This app ran into an error',
        'Cette application a rencontré une erreur',
        'In dieser App ist ein Fehler aufgetreten',
        'Esta app encontró un error',
        'このアプリでエラーが発生しました',
      )}
    </h1>
    <p>
      {context.t(
        'Something in the app broke while showing this page. Your data is safe. You can reload, or open the assistant to fix it or restore the last working version.',
        "Une erreur s'est produite pendant l'affichage de cette page. Vos données sont intactes. Vous pouvez recharger, ou ouvrir l'assistant pour corriger le problème ou restaurer la dernière version fonctionnelle.",
        'Beim Anzeigen dieser Seite ist in der App etwas schiefgelaufen. Deine Daten sind sicher. Du kannst neu laden oder den Assistenten öffnen, um es zu beheben oder die letzte funktionierende Version wiederherzustellen.',
        'Algo en la app falló al mostrar esta página. Tus datos están a salvo. Puedes recargar, o abrir el asistente para arreglarlo o restaurar la última versión que funcionaba.',
        'このページの表示中にアプリで問題が発生しました。データは安全です。再読み込みするか、アシスタントを開いて、修正するか最後に動作していたバージョンに戻すことができます。',
      )}
    </p>
    {#if detail}
      <pre>{detail}</pre>
    {/if}
    <div class="tw-recover-actions">
      <button type="button" class="primary" onclick={reload}>
        {context.t('Reload', 'Recharger', 'Neu laden', 'Recargar', '再読み込み')}
      </button>
      <button type="button" class="secondary" onclick={askAssistant}>
        {context.t(
          'Ask the assistant to fix it',
          "Demander à l'assistant de corriger",
          'Vom Assistenten beheben lassen',
          'Pedir al asistente que lo corrija',
          'アシスタントに修正を依頼',
        )}
      </button>
      <button type="button" class="secondary" onclick={copy}>
        {context.t(
          'Copy error',
          "Copier l'erreur",
          'Fehler kopieren',
          'Copiar el error',
          'エラーをコピー',
        )}
      </button>
    </div>
    <p class="tw-recover-hint">
      {context.t(
        'Opening the assistant copies the error to your clipboard - paste it and ask for a fix, or restore a working version in its Settings > Changes history.',
        "L'ouverture de l'assistant copie l'erreur dans votre presse-papiers - collez-la et demandez une correction, ou restaurez une version fonctionnelle dans ses Paramètres > Historique des modifications.",
        'Beim Öffnen des Assistenten wird der Fehler in deine Zwischenablage kopiert - füge ihn ein und bitte um eine Korrektur, oder stelle in den Einstellungen des Assistenten unter „Änderungsverlauf“ eine funktionierende Version wieder her.',
        'Al abrir el asistente, el error se copia en tu portapapeles: pégalo y pide que lo arregle, o restaura una versión que funcione en Ajustes > Historial de cambios del asistente.',
        'アシスタントを開くと、エラーがクリップボードにコピーされます。貼り付けて修正を依頼するか、アシスタントの設定 > 変更履歴から動作するバージョンを復元してください。',
      )}
    </p>
  </div>
</div>

<style>
  .tw-recover {
    min-height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    box-sizing: border-box;
    background: #f6f7f9;
    color: #1a1a1a;
    font-family:
      system-ui,
      -apple-system,
      sans-serif;
  }
  .tw-recover-card {
    max-width: 560px;
    width: 100%;
    background: #fff;
    border: 1px solid #e2e4e8;
    border-radius: 12px;
    padding: 28px;
    box-shadow: 0 8px 30px rgba(0, 0, 0, 0.08);
  }
  .tw-recover h1 {
    font-size: 20px;
    margin: 0 0 8px;
  }
  .tw-recover p {
    margin: 0 0 16px;
    line-height: 1.5;
    color: #444;
  }
  .tw-recover pre {
    background: #f2f3f5;
    border: 1px solid #e2e4e8;
    border-radius: 8px;
    padding: 12px;
    font-size: 12px;
    overflow: auto;
    max-height: 180px;
    white-space: pre-wrap;
    word-break: break-word;
    color: #333;
    margin: 0 0 4px;
  }
  .tw-recover-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin: 18px 0 12px;
  }
  .tw-recover-actions button {
    font: inherit;
    font-size: 14px;
    padding: 9px 16px;
    border-radius: 8px;
    border: 1px solid transparent;
    cursor: pointer;
  }
  .tw-recover-actions .primary {
    background: #2563eb;
    color: #fff;
  }
  .tw-recover-actions .secondary {
    background: #fff;
    color: #1a1a1a;
    border-color: #cdd0d6;
  }
  .tw-recover-hint {
    font-size: 13px;
    color: #666;
    margin: 0;
  }
  @media (prefers-color-scheme: dark) {
    .tw-recover {
      background: #1b1d21;
      color: #e8e8e8;
    }
    .tw-recover-card {
      background: #24262b;
      border-color: #34373d;
      box-shadow: 0 8px 30px rgba(0, 0, 0, 0.4);
    }
    .tw-recover p {
      color: #b9bcc2;
    }
    .tw-recover pre {
      background: #1b1d21;
      border-color: #34373d;
      color: #cfd2d8;
    }
    .tw-recover-actions .secondary {
      background: #2b2e34;
      color: #e8e8e8;
      border-color: #40444b;
    }
    .tw-recover-hint {
      color: #9498a0;
    }
  }
</style>
