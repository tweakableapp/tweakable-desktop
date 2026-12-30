<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Settings > License (trial / Tweakable Pro): the registered Pro licenses (and
  revoked ones), each paid item's state (free / trial / unlocked / ended),
  "Export this app" once its trial ended, and the serial entry. The license info
  is license.svelte.ts (the titlebar's pills and the trial lock read it too).
-->
<script lang="ts">
  import { untrack } from 'svelte';
  import type { LicenseItemState } from '../../src/shell-bridge';
  // Why a registered Pro does not unlock a paid item (this section says it).
  import { proUnlockBlocker } from '../../src/pro-unlock-blocker';
  import { getAssistantContext } from './context.svelte';
  import { closeToast, panel, toastError, toastOk } from './panel.svelte';
  import { license, loadLicensing } from './license.svelte';
  import { apps, exportApp, loadApps } from './apps.svelte';

  let {
    onregistered,
  }: {
    /**
     * a serial was accepted: App.svelte re-reads the config + the AI readiness
     */
    onregistered: () => void;
  } = $props();

  const context = getAssistantContext();

  /**
   * the "enter a serial" input
   */
  let serialDraft = $state('');
  /**
   * an enterSerial round-trip is in flight
   */
  let serialBusy = $state(false);

  /**
   * Human label for an item's licensing state.
   */
  function licenseStateLabel(s: LicenseItemState, daysLeft?: number): string {
    if (s === 'unlocked-free') return context.t('Free', 'Gratuit', 'Kostenlos', 'Gratis', '無料');
    if (s === 'unlocked-serial') return context.t('Unlocked by Pro', 'Débloqué par Pro', 'Durch Pro freigeschaltet', 'Desbloqueado con Pro', 'Proでロック解除済み');
    if (s === 'trial') {
      const d = daysLeft ?? 0;
      return d === 1
        ? context.t('Trial - 1 day left', 'Essai - 1 jour restant', 'Testphase - noch 1 Tag', 'Prueba - queda 1 día', '試用期間：残り1日')
        : context.t(`Trial - ${d} days left`, `Essai - ${d} jours restants`, `Testphase - noch ${d} Tage`, `Prueba - quedan ${d} días`, `試用期間：残り${d}日`);
    }
    return context.t('Trial ended', 'Essai terminé', 'Testphase abgelaufen', 'Prueba terminada', '試用期間終了');
  }

  async function submitSerial() {
    const token = serialDraft.trim();
    if (!token || serialBusy) return;
    serialBusy = true;
    closeToast();
    try {
      const res = await window.shell.enterSerial(token);
      license.info = res.info;
      if (!res.ok && res.reason === 'revoked') {
        toastError(context.t(
          'This Pro serial was revoked by Tweakable, so it unlocks nothing. If you think this is a mistake, contact us on tweakable.app.',
          "Ce numéro de série Pro a été révoqué par Tweakable : il ne débloque donc rien. Si vous pensez qu'il s'agit d'une erreur, contactez-nous sur tweakable.app.",
          'Diese Pro-Seriennummer wurde von Tweakable widerrufen und schaltet daher nichts frei. Wenn du das für einen Fehler hältst, kontaktiere uns auf tweakable.app.',
          'Tweakable revocó este número de serie Pro, así que no desbloquea nada. Si crees que es un error, contáctanos en tweakable.app.',
          'このProシリアル番号はTweakableによって取り消されたため、ロック解除できるものはありません。誤りだと思われる場合は、tweakable.appからお問い合わせください。',
        ));
      } else if (!res.ok && res.reason === 'nameless') {
        toastError(context.t(
          'That serial carries no registered name, so it cannot be used.',
          "Ce numéro de série ne porte aucun nom enregistré et ne peut donc pas être utilisé.",
          'Diese Seriennummer enthält keinen registrierten Namen und kann daher nicht verwendet werden.',
          'Ese número de serie no tiene un nombre registrado, así que no se puede usar.',
          'そのシリアル番号には登録名がないため、使用できません。',
        ));
      } else if (!res.ok) {
        toastError(context.t(
          'That serial is not valid. Check you copied it whole.',
          "Ce numéro de série n'est pas valide. Vérifiez que vous l'avez copié en entier.",
          'Diese Seriennummer ist ungültig. Prüfe, ob du sie vollständig kopiert hast.',
          'Ese número de serie no es válido. Comprueba que lo copiaste entero.',
          'そのシリアル番号は無効です。すべてコピーしたか確認してください。',
        ));
      } else if (!res.matched) {
        toastError(context.t(
          'Your Pro serial is registered, but this version was released after its included updates ended. Renewing Pro unlocks it.',
          "Votre numéro de série Pro est enregistré, mais cette version est sortie après la fin de ses mises à jour incluses. Renouveler Pro la débloque.",
          'Deine Pro-Seriennummer ist registriert, aber diese Version erschien nach dem Ende ihrer enthaltenen Updates. Eine Verlängerung von Pro schaltet sie frei.',
          'Tu número de serie Pro está registrado, pero esta versión salió después de que terminaran sus actualizaciones incluidas. Renovar Pro la desbloquea.',
          'Proのシリアル番号は登録されていますが、このバージョンは含まれるアップデートの期間が終わった後にリリースされました。Proを更新するとロック解除されます。',
        ));
      } else {
        serialDraft = '';
        toastOk(context.t('Serial accepted - thank you!', 'Numéro de série accepté - merci !', 'Seriennummer akzeptiert - danke!', 'Número de serie aceptado - ¡gracias!', 'シリアル番号を受け付けました。ありがとうございます！'));
        // Pro may unlock the current AI choice (ai-pro.ts): App.svelte re-reads
        // it + the banner. (Containment re-reads the Extended level when it
        // opens.)
        onregistered();
      }
    } catch {
      toastError(context.t(
        'Could not register the serial.',
        "Impossible d'enregistrer le numéro de série.",
        'Die Seriennummer konnte nicht registriert werden.',
        'No se pudo registrar el número de serie.',
        'シリアル番号を登録できませんでした。',
      ));
    } finally {
      serialBusy = false;
    }
  }

  // (Re)load on open and whenever App.svelte asks the open section to read its
  // data again.
  $effect(() => {
    void panel.reload;
    untrack(() => {
      void loadLicensing();
      void loadApps(); // the "Export this app" offer once a trial has ended
    });
  });
</script>

<p class="a-help">
  {context.t(
    'Tweakable Pro is one license for all of your own computers. It unlocks every paid app released during its included year of updates, for good, and the Pro features (the linked folder, "Commit and push", the Claude Code terminal, every other AI option beyond OpenAI, Claude with an API key and Google Gemini, and the Extended containment level). Without it, each paid app and the Claude Code terminal run as a free trial on each computer. Enter your Pro serial on each computer you use.',
    "Tweakable Pro est une seule licence pour tous vos ordinateurs. Elle débloque pour de bon chaque application payante sortie pendant son année de mises à jour incluses, ainsi que les fonctionnalités Pro (le dossier lié, « Valider et pousser », le terminal Claude Code, toutes les autres options d'IA au-delà d'OpenAI, de Claude avec une clé API et de Google Gemini, et le niveau de confinement Étendu). Sans elle, chaque application payante et le terminal Claude Code fonctionnent en essai gratuit sur chaque ordinateur. Saisissez votre numéro de série Pro sur chaque ordinateur que vous utilisez.",
    'Tweakable Pro ist eine Lizenz für alle deine eigenen Computer. Sie schaltet jede kostenpflichtige App, die während ihres enthaltenen Update-Jahres erscheint, dauerhaft frei, dazu die Pro-Funktionen (den verknüpften Ordner, „Committen und pushen“, das Claude-Code-Terminal, jede weitere KI-Option über OpenAI, Claude mit API-Schlüssel und Google Gemini hinaus sowie die Isolierungsstufe „Erweitert“). Ohne sie laufen jede kostenpflichtige App und das Claude-Code-Terminal auf jedem Computer in einer kostenlosen Testphase. Gib deine Pro-Seriennummer auf jedem Computer ein, den du verwendest.',
    'Tweakable Pro es una sola licencia para todos tus propios equipos. Desbloquea para siempre cada app de pago publicada durante su año de actualizaciones incluido, y las funciones Pro (la carpeta vinculada, “Hacer commit y push”, la terminal de Claude Code, todas las demás opciones de IA además de OpenAI, Claude con una clave de API y Google Gemini, y el nivel de aislamiento Ampliado). Sin ella, cada app de pago y la terminal de Claude Code funcionan como prueba gratuita en cada equipo. Escribe tu número de serie Pro en cada equipo que uses.',
    'Tweakable Proは、ご自身のすべてのコンピューターで使える1つのライセンスです。含まれる1年間のアップデート期間中にリリースされたすべての有料アプリを永久にロック解除し、Pro機能（リンクされたフォルダー、「コミットしてプッシュ」、Claude Codeのターミナル、OpenAI、APIキーを使ったClaude、Google Gemini以外のすべてのAIオプション、「拡張」隔離レベル）も使えるようにします。Proがない場合、各有料アプリとClaude Codeのターミナルは、コンピューターごとに無料試用として動作します。使用する各コンピューターでProシリアル番号を入力してください。',
  )}
</p>
{#if license.info}
  <div class="a-field">
    <span class="a-label">Tweakable Pro</span>
    <!-- One card per license, the licensee's name in large type: a serial that
         is not yours reads as someone else's at a glance. -->
    {#each license.info.licenses as l}
      <div class="a-status a-license-card" data-kind="ok">
        <span class="a-license-for">{context.t('Registered to', 'Enregistrée à', 'Registriert für', 'Registrada a nombre de', '登録者')}</span>
        <span class="a-license-name">{l.registeredName}</span>
        <span class="a-license-detail">
          {context.t(
            `Tweakable Pro - includes everything released until ${l.updatesUntil}.`,
            `Tweakable Pro - inclut tout ce qui est sorti jusqu'au ${l.updatesUntil}.`,
            `Tweakable Pro - enthält alles, was bis zum ${l.updatesUntil} erschienen ist.`,
            `Tweakable Pro - incluye todo lo publicado hasta el ${l.updatesUntil}.`,
            `Tweakable Pro：${l.updatesUntil}までにリリースされたすべてを含みます。`,
          )}
        </span>
      </div>
    {:else}
      <div class="a-status" data-kind="info">
        {context.t('No Pro license on this computer.', 'Aucune licence Pro sur cet ordinateur.', 'Keine Pro-Lizenz auf diesem Computer.', 'No hay ninguna licencia Pro en este equipo.', 'このコンピューターにはProライセンスがありません。')}
      </div>
    {/each}
    {#each license.info.revoked as r}
      <div class="a-status a-license-card" data-kind="danger">
        <span class="a-license-for">{context.t('Revoked', 'Révoquée', 'Widerrufen', 'Revocada', '取り消し済み')}</span>
        <span class="a-license-name">{r.registeredName}</span>
        <span class="a-license-detail">
          {context.t(
            `This Pro license was revoked by Tweakable on ${r.since}, so it unlocks nothing. If you think this is a mistake, contact us on tweakable.app.`,
            `Cette licence Pro a été révoquée par Tweakable le ${r.since} : elle ne débloque donc rien. Si vous pensez qu'il s'agit d'une erreur, contactez-nous sur tweakable.app.`,
            `Diese Pro-Lizenz wurde am ${r.since} von Tweakable widerrufen und schaltet daher nichts frei. Wenn du das für einen Fehler hältst, kontaktiere uns auf tweakable.app.`,
            `Tweakable revocó esta licencia Pro el ${r.since}, así que no desbloquea nada. Si crees que es un error, contáctanos en tweakable.app.`,
            `このProライセンスは${r.since}にTweakableによって取り消されたため、ロック解除できるものはありません。誤りだと思われる場合は、tweakable.appからお問い合わせください。`,
          )}
        </span>
      </div>
    {/each}
  </div>

  {#each license.info.items.filter((i) => i.paid) as it}
    {@const blocker = proUnlockBlocker(it, !!license.info.pro)}
    <div class="a-field">
      <span class="a-label">
        {it.itemType === 'kit'
          ? context.t(
            `Kit: ${it.itemName} (version ${it.major})`,
            `Kit : ${it.itemName} (version ${it.major})`,
            `Kit: ${it.itemName} (Version ${it.major})`,
            `Kit: ${it.itemName} (versión ${it.major})`,
            `Kit：${it.itemName}（バージョン${it.major}）`,
          )
          : context.t(
            `App: ${it.itemName} (version ${it.major})`,
            `Application : ${it.itemName} (version ${it.major})`,
            `App: ${it.itemName} (Version ${it.major})`,
            `App: ${it.itemName} (versión ${it.major})`,
            `アプリ：${it.itemName}（バージョン${it.major}）`,
          )}
      </span>
      <div
        class="a-status"
        data-kind={it.state === 'expired'
          ? 'danger'
          : it.state === 'trial'
            ? 'info'
            : 'ok'}>
        {licenseStateLabel(it.state, it.trialDaysLeft)}
      </div>
      {#if it.clockBehind}
        <p class="a-help">
          {context.t(
            "Your computer's date looks earlier than the last time this was used: the trial is on hold, not used up. Set the right date and time to resume it.",
            "La date de votre ordinateur semble antérieure à la dernière utilisation : l'essai est en pause, pas épuisé. Corrigez la date et l'heure pour le reprendre.",
            'Das Datum deines Computers liegt anscheinend vor der letzten Verwendung: Die Testphase ist pausiert, nicht aufgebraucht. Stelle Datum und Uhrzeit richtig ein, um sie fortzusetzen.',
            'La fecha de tu equipo parece anterior a la última vez que se usó esto: la prueba está en pausa, no agotada. Ajusta la fecha y la hora correctas para reanudarla.',
            'コンピューターの日付が前回の使用時より前になっているようです：試用期間は使い切られたのではなく、一時停止中です。正しい日付と時刻を設定すると再開します。',
          )}
        </p>
      {/if}
      {#if blocker === 'released-after-updates'}
        <p class="a-help">
          {context.t(
            `This version was released on ${it.proSince}, after your included updates ended: renewing Pro unlocks it.`,
            `Cette version est sortie le ${it.proSince}, après la fin de vos mises à jour incluses : renouveler Pro la débloque.`,
            `Diese Version ist am ${it.proSince} erschienen, nach dem Ende deiner enthaltenen Updates: Eine Verlängerung von Pro schaltet sie frei.`,
            `Esta versión se publicó el ${it.proSince}, después de que terminaran tus actualizaciones incluidas: renovar Pro la desbloquea.`,
            `このバージョンは、含まれるアップデートの期間が終了した後の${it.proSince}にリリースされました：Proを更新するとロック解除されます。`,
          )}
        </p>
      {:else if blocker === 'no-release-date'}
        <!-- Paid, but no VERIFIED release day: its signed licensing marker is
             missing or does not verify here (src/pro-unlock-blocker.ts), so Pro
             can never unlock this copy. -->
        <p class="a-help">
          {it.itemType === 'kit'
            ? context.t(
                "Tweakable Pro cannot unlock this Kit: its signed license information is missing or could not be verified on this computer. Install the Kit again from its file on tweakable.app.",
                "Tweakable Pro ne peut pas débloquer ce Kit : ses informations de licence signées sont absentes ou n'ont pas pu être vérifiées sur cet ordinateur. Installez de nouveau le Kit à partir de son fichier sur tweakable.app.",
                'Tweakable Pro kann dieses Kit nicht freischalten: Seine signierten Lizenzinformationen fehlen oder konnten auf diesem Computer nicht überprüft werden. Installiere das Kit erneut aus seiner Datei auf tweakable.app.',
                'Tweakable Pro no puede desbloquear este Kit: falta su información de licencia firmada o no se pudo verificar en este equipo. Vuelve a instalar el Kit desde su archivo en tweakable.app.',
                'Tweakable ProではこのKitをロック解除できません：署名されたライセンス情報がないか、このコンピューターで検証できませんでした。tweakable.appにあるファイルからKitをもう一度インストールしてください。',
              )
            : context.t(
                "Tweakable Pro cannot unlock this app: its signed license information is missing or could not be verified on this computer. Install the app again from its file on tweakable.app.",
                "Tweakable Pro ne peut pas débloquer cette application : ses informations de licence signées sont absentes ou n'ont pas pu être vérifiées sur cet ordinateur. Installez de nouveau l'application à partir de son fichier sur tweakable.app.",
                'Tweakable Pro kann diese App nicht freischalten: Ihre signierten Lizenzinformationen fehlen oder konnten auf diesem Computer nicht überprüft werden. Installiere die App erneut aus ihrer Datei auf tweakable.app.',
                'Tweakable Pro no puede desbloquear esta app: falta su información de licencia firmada o no se pudo verificar en este equipo. Vuelve a instalar la app desde su archivo en tweakable.app.',
                'Tweakable Proではこのアプリをロック解除できません：署名されたライセンス情報がないか、このコンピューターで検証できませんでした。tweakable.appにあるファイルからアプリをもう一度インストールしてください。',
              )}
        </p>
      {/if}
    </div>
  {/each}

  {#if license.info.items.some((i) => i.itemType === 'app' && i.state === 'expired')}
    {@const currentApp = apps.list.find((a) => a.current)}
    <!-- Kind expiry: an ended trial never holds the user's work hostage - the
         app + its data can always be exported. -->
    <div class="a-field">
      <span class="a-label">{context.t('Your data', 'Vos données', 'Deine Daten', 'Tus datos', 'データ')}</span>
      <p class="a-help">
        {context.t(
          'The trial has ended, but your work is yours: export this app with its data to keep it.',
          "L'essai est terminé, mais votre travail vous appartient : exportez cette application avec ses données pour la conserver.",
          'Die Testphase ist abgelaufen, aber deine Arbeit gehört dir: Exportiere diese App mit ihren Daten, um sie zu behalten.',
          'La prueba ha terminado, pero tu trabajo es tuyo: exporta esta app con sus datos para conservarlo.',
          '試用期間は終了しましたが、作業内容はあなたのものです：残すには、このアプリをデータと一緒にエクスポートしてください。',
        )}
      </p>
      {#if currentApp}
        <div class="a-row">
          <button
            class="a-btn"
            type="button"
            disabled={apps.busy}
            onclick={() => void exportApp(context, currentApp.slug, true)}>
            {context.t(
              'Export this app and its data…',
              'Exporter cette application et ses données…',
              'Diese App und ihre Daten exportieren…',
              'Exportar esta app y sus datos…',
              'このアプリとデータをエクスポート…',
            )}
          </button>
        </div>
      {/if}
    </div>
  {/if}

  <div class="a-field">
    <span class="a-label">{context.t(
      'Enter a Pro serial number',
      'Saisir un numéro de série Pro',
      'Pro-Seriennummer eingeben',
      'Escribe un número de serie Pro',
      'Proシリアル番号を入力',
    )}</span>
    <input
      class="a-input"
      type="text"
      spellcheck="false"
      autocomplete="off"
      placeholder="twkb6..."
      bind:value={serialDraft}
      onkeydown={(e) => {
        // A key that confirms an IME composition (Japanese) is not a submit.
        if (e.isComposing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          void submitSerial();
        }
      }} />
    <div class="a-row">
      <button
        class="a-btn"
        type="button"
        onclick={() => void submitSerial()}
        disabled={serialBusy || !serialDraft.trim()}>
        {serialBusy
          ? context.t('Checking…', 'Vérification…', 'Wird geprüft…', 'Comprobando…', 'チェック中…')
          : context.t('Register', 'Enregistrer', 'Registrieren', 'Registrar', '登録')}
      </button>
    </div>
    <p class="a-help">
      {context.t(
        'About once a week, Tweakable checks with tweakable.app that your Pro license is still valid. It sends the license and a random number for this installation, nothing else. If tweakable.app cannot be reached, your license keeps working.',
        "Environ une fois par semaine, Tweakable vérifie auprès de tweakable.app que votre licence Pro est toujours valide. Il envoie la licence et un numéro aléatoire propre à cette installation, rien d'autre. Si tweakable.app est injoignable, votre licence continue de fonctionner.",
        'Etwa einmal pro Woche prüft Tweakable bei tweakable.app, ob deine Pro-Lizenz noch gültig ist. Dabei werden die Lizenz und eine Zufallszahl für diese Installation gesendet, sonst nichts. Ist tweakable.app nicht erreichbar, funktioniert deine Lizenz weiter.',
        'Más o menos una vez por semana, Tweakable comprueba con tweakable.app que tu licencia Pro sigue siendo válida. Envía la licencia y un número aleatorio de esta instalación, nada más. Si no se puede conectar con tweakable.app, tu licencia sigue funcionando.',
        'Tweakableは週に1回程度、Proライセンスがまだ有効かをtweakable.appに確認します。送信するのはライセンスと、このインストール用のランダムな番号だけです。tweakable.appに接続できない場合も、ライセンスは引き続き使えます。',
      )}
    </p>
  </div>

  {#if !license.info.pro}
    <p class="a-help">
      {context.t(
        'No Pro serial yet? Get Tweakable Pro on tweakable.app: a single payment, no subscription.',
        'Pas encore de numéro de série Pro ? Obtenez Tweakable Pro sur tweakable.app : un seul paiement, sans abonnement.',
        'Noch keine Pro-Seriennummer? Hol dir Tweakable Pro auf tweakable.app: eine einmalige Zahlung, kein Abo.',
        '¿Aún no tienes un número de serie Pro? Consigue Tweakable Pro en tweakable.app: un solo pago, sin suscripción.',
        'Proのシリアル番号をまだお持ちでない場合は、tweakable.appでTweakable Proを入手してください：1回払いで、サブスクリプションはありません。',
      )}
    </p>
  {/if}
{/if}

<style>
  /*
   * Settings > License: one card per Pro license, the licensee's name in large
   * type (colors from .a-status).
   */
  .a-license-card {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 12px 14px;
  }
  .a-license-for {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    opacity: 0.8;
  }
  .a-license-name {
    font-size: 22px;
    font-weight: 700;
    line-height: 1.25;
    overflow-wrap: anywhere;
  }
  .a-license-detail {
    font-size: 12px;
  }
</style>
