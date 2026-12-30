<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  A data request, for the user to decide (Banners.svelte opens it; Settings >
  Containment "Your data" opens its Undo). The assistant cannot open the app's
  data: it proposes a change, and only the user can make it happen; or it asks
  to see rows, and only the user can share them.

  `request` = a change waiting: the AI's own title and explanation (labelled as
  such), the exact SQL (folded), then Try it (what it would do, on a copy: the
  rows per table and the first of them, before and after - shown here only),
  Run, or Don't run. The dialog keeps the request it was opened on: once the
  core has decided it (run, failed, replaced), it says what happened instead of
  following another request.

  `request` = rows asked for: the AI's own title and explanation, the exact
  query (folded), and what it finds on a copy of the data - run as the dialog
  opens, shown here first - then Share with the AI (exactly those rows) or
  Don't share.

  `undo` = the last request that ran: confirm putting the data back as it was.

  A request's dialog has the X of the top bar: closing it decides nothing (the
  request stays, with its banner).
-->
<script lang="ts">
  import { getAssistantContext } from './context.svelte';
  import { sentenceGap } from '../../src/i18n';
  import Modal from './Modal.svelte';
  import { dateTimeText } from './format';
  import {
    actionFailureText,
    effectSummary,
    hiddenText,
    readCountText,
    requestHeadline,
    requesterInSentence,
    tableEffectLine,
  } from './data-request-text';
  import { changeGuardedText } from './outside-guard-text';
  import type {
    DataCell,
    DataChangeDone,
    DataRequestActionResult,
    DataRequestPending,
    DataRowSample,
  } from '../../src/shell-bridge';

  let {
    request = null,
    undo = null,
    onclose,
  }: {
    /**
     * The request waiting, as the core has it NOW (null once it is decided).
     */
    request?: DataRequestPending | null;
    /**
     * The request to undo, when the dialog is its Undo.
     */
    undo?: DataChangeDone | null;
    onclose: () => void;
  } = $props();

  const context = getAssistantContext();
  const gap = $derived(sentenceGap(context));

  /**
   * The request this dialog was opened on: kept when the core's goes away, so
   * a failure or a replacement is said here, not by an empty dialog.
   */
  // svelte-ignore state_referenced_locally
  let opened = $state<DataRequestPending | null>(request);
  $effect(() => {
    if (request && opened && request.id === opened.id) opened = request;
  });
  const live = $derived(!!request && !!opened && request.id === opened.id);
  const change = $derived(opened?.kind === 'change' ? opened : null);
  const read = $derived(opened?.kind === 'read' ? opened : null);
  /**
   * Who asks, inside a sentence.
   */
  const requesterIn = $derived(requesterInSentence(context, opened?.agent ?? ''));

  let acting = $state<'try' | 'run' | 'share' | 'decline' | 'undo' | null>(null);
  let error = $state('');
  /**
   * The request is over and the dialog only has something left to say.
   */
  let over = $state(false);

  const busy = $derived(acting !== null || (live && request?.busy != null));

  /**
   * The X in the dialog's top bar: while the request waits, closing the dialog
   * decides nothing (the request stays, with its banner).
   */
  function closeLabel(): string {
    return live && !over
      ? context.t('Close - decide later', 'Fermer - décider plus tard', 'Schließen - später entscheiden', 'Cerrar - decidir más tarde', '閉じる（あとで決める）')
      : context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる');
  }

  async function act(
    what: 'try' | 'run' | 'share' | 'decline' | 'undo',
    call: () => Promise<DataRequestActionResult>,
  ): Promise<boolean> {
    if (busy) return false;
    acting = what;
    error = '';
    try {
      const res = await call();
      if (res.ok) return true;
      error = actionFailureText(context, res);
      // A failed run is told to the assistant and the request is over.
      if (res.reason !== 'busy') over = true;
      return false;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return false;
    } finally {
      acting = null;
    }
  }

  async function tryIt() {
    if (opened) await act('try', () => window.shell.tryDataRequest(opened!.id));
  }

  /**
   * A read request's query runs on a copy as soon as the dialog shows it:
   * the user sees the rows before deciding. Once per dialog.
   */
  let readAsked = false;
  $effect(() => {
    if (!read || !live || read.result || read.busy || readAsked) return;
    readAsked = true;
    void tryIt();
  });

  async function share() {
    if (opened && (await act('share', () => window.shell.shareDataRequest(opened!.id)))) onclose();
  }

  async function run() {
    if (opened && (await act('run', () => window.shell.runDataRequest(opened!.id)))) onclose();
  }

  async function decline() {
    if (opened && (await act('decline', () => window.shell.declineDataRequest(opened!.id))))
      onclose();
  }

  async function undoIt() {
    if (undo && (await act('undo', () => window.shell.undoDataRequest(undo!.id)))) onclose();
  }

  const cell = (v: DataCell): string => (v === null ? 'NULL' : String(v));

  /**
   * Which cells of a changed row differ.
   */
  const differs = (s: DataRowSample, k: number): boolean =>
    s.kind === 'changed' && !!s.before && !!s.after && s.before[k] !== s.after[k];
</script>

<!-- The request in the AI's own words, labelled as such. -->
{#snippet aiWords(asked: DataRequestPending)}
  <div class="a-dr-ai">
    <span class="a-dr-by">{context.t('Written by the AI', "Écrit par l'IA", 'Von der KI geschrieben', 'Escrito por la IA', 'AIが作成')}</span>
    <strong class="a-dr-title">{asked.title}</strong>
    <p class="a-dr-why">{asked.explanation}</p>
  </div>
{/snippet}

<!-- What ended the request while the dialog was open: the core decided it
     (replaced, run elsewhere), or an action on it failed. -->
{#snippet outcome()}
  {#if !live && !over && !error}
    <p class="a-error" role="alert">
      {actionFailureText(context, { ok: false, reason: 'gone' })}
    </p>
  {/if}
  {#if error}<p class="a-error" role="alert">{error}</p>{/if}
{/snippet}

<!-- The request is over: the dialog only closes. -->
{#snippet closeRow()}
  <div class="a-btn-row a-leave-actions">
    <button class="a-btn" type="button" onclick={onclose}>
      {context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}
    </button>
  </div>
{/snippet}

{#if undo}
  {@const ranAt = dateTimeText(context, undo.ranAt)}
  <Modal small alert labelledby="a-dr-undo-title">
    <div class="a-leave-body">
      {#if undo.count > 1}
        <!-- Several requests ran in a row without asking: one Undo for all of
             them (the data as it was before the first). -->
        <h2 id="a-dr-undo-title">
          {context.t(
            `Undo these ${undo.count} changes to your data?`,
            `Annuler ces ${undo.count} modifications de vos données ?`,
            `Diese ${undo.count} Änderungen an deinen Daten rückgängig machen?`,
            `¿Deshacer estos ${undo.count} cambios en tus datos?`,
            `データへのこれら${undo.count}件の変更を元に戻しますか？`,
          )}
        </h2>
        {@const firstRanAt = dateTimeText(context, undo.firstRanAt)}
        <p class="a-help">
          {context.t(
            `They ran without asking, from ${firstRanAt} to ${ranAt} - undoing them puts your data back as it was just before the first one. They cannot be undone one by one.`,
            `Elles ont été exécutées sans demander, du ${firstRanAt} au ${ranAt} - les annuler remet vos données comme elles étaient juste avant la première. Elles ne peuvent pas être annulées une par une.`,
            `Sie liefen ohne Nachfrage, von ${firstRanAt} bis ${ranAt} - wenn du sie rückgängig machst, sind deine Daten wieder so wie kurz vor der ersten. Sie lassen sich nicht einzeln rückgängig machen.`,
            `Se ejecutaron sin preguntar, entre ${firstRanAt} y ${ranAt} - deshacerlos devuelve tus datos a como estaban justo antes del primero. No se pueden deshacer uno por uno.`,
            `これらは確認なしで${firstRanAt}から${ranAt}まで実行されました：元に戻すと、データは最初の変更の直前の状態に戻ります。1つずつ元に戻すことはできません。`,
          )}
        </p>
        <ul class="a-help a-dr-series">
          {#each [...undo.earlier, undo] as one, k (k)}
            {@const summary = effectSummary(context, one.tables)}
            <li>
              {context.t(
                `"${one.title}" - ${summary}`,
                `« ${one.title} » - ${summary}`,
                `„${one.title}“ - ${summary}`,
                `“${one.title}” - ${summary}`,
                `「${one.title}」：${summary}`,
              )}
            </li>
          {/each}
        </ul>
        {@const older = undo.count - undo.earlier.length - 1}
        {#if older > 0}
          <p class="a-help">
            {context.t(
              `(and ${older} earlier ones)`,
              `(et ${older} plus anciennes)`,
              `(und ${older} ältere)`,
              `(y ${older} anteriores)`,
              `（ほか、それ以前の${older}件）`,
            )}
          </p>
        {/if}
      {:else}
        <h2 id="a-dr-undo-title">
          {context.t(
            'Undo this change to your data?',
            'Annuler cette modification de vos données ?',
            'Diese Änderung an deinen Daten rückgängig machen?',
            '¿Deshacer este cambio en tus datos?',
            'データへのこの変更を元に戻しますか？',
          )}
        </h2>
        <p class="a-help">
          {context.t(
            `"${undo.title}" ran on ${ranAt} - undoing it puts your data back as it was just before.`,
            `« ${undo.title} » a été exécutée le ${ranAt} - l'annuler remet vos données comme elles étaient juste avant.`,
            `„${undo.title}“ wurde am ${ranAt} ausgeführt - wenn du es rückgängig machst, sind deine Daten wieder so wie kurz davor.`,
            `“${undo.title}” se ejecutó el ${ranAt} - deshacerlo devuelve tus datos a como estaban justo antes.`,
            `「${undo.title}」は${ranAt}に実行されました。元に戻すと、データは実行直前の状態に戻ります。`,
          )}
        </p>
      {/if}
      <p class="a-help">
        <strong
          >{context.t(
            'Everything entered in the app since then will no longer be in it.',
            "Tout ce qui a été saisi dans l'application depuis n'y sera plus.",
            'Alles, was seitdem in die App eingegeben wurde, ist dann nicht mehr darin enthalten.',
            'Todo lo que se haya introducido en la app desde entonces ya no estará en ella.',
            'それ以降にアプリに入力したものはすべてなくなります。',
          )}</strong>{gap}{context.t(
          'Tweakable keeps a copy of it for 30 days. The app closes for a moment, then reopens.',
          "Tweakable en garde une copie pendant 30 jours. L'application se ferme un instant, puis se rouvre.",
          'Tweakable bewahrt 30 Tage lang eine Kopie davon auf. Die App schließt sich kurz und öffnet sich dann wieder.',
          'Tweakable guarda una copia durante 30 días. La app se cierra un momento y luego se vuelve a abrir.',
          'Tweakableはそのコピーを30日間保管します。アプリは一時的に閉じてから、再び開きます。',
        )}
      </p>
      {#if error}<p class="a-error" role="alert">{error}</p>{/if}
      <div class="a-btn-row a-leave-actions">
        <button class="a-btn a-btn-danger" type="button" disabled={busy} onclick={undoIt}>
          {acting === 'undo'
            ? context.t('Undoing...', 'Annulation...', 'Wird rückgängig gemacht...', 'Deshaciendo...', '元に戻しています...')
            : undo.count > 1
              ? context.t('Undo the changes', 'Annuler les modifications', 'Änderungen rückgängig machen', 'Deshacer los cambios', '変更を元に戻す')
              : context.t('Undo the change', 'Annuler la modification', 'Änderung rückgängig machen', 'Deshacer el cambio', '変更を元に戻す')}
        </button>
        <button class="a-btn a-btn-ghost" type="button" disabled={busy} onclick={onclose}>
          {undo.count > 1
            ? context.t('Keep them', 'Les garder', 'Behalten', 'Conservarlos', '残す')
            : context.t('Keep it', 'La garder', 'Behalten', 'Conservarlo', '残す')}
        </button>
      </div>
    </div>
  </Modal>
{:else if read}
  <Modal
    small
    alert
    class="a-dr"
    labelledby="a-dr-title"
    title={requestHeadline(context, read)}
    titleId="a-dr-title"
    {onclose}
    closeLabel={closeLabel()}
    closeDisabled={busy}>
    <div class="a-leave-body">
      <p class="a-help">
        {context.t(
          'The assistant cannot open your data. It asks to see the rows this query finds: you see them first, and nothing is sent to the AI unless you share them.',
          "L'assistant ne peut pas ouvrir vos données. Il demande à voir les lignes que trouve cette requête : vous les voyez d'abord, et rien n'est envoyé à l'IA tant que vous ne les partagez pas.",
          'Der Assistent kann deine Daten nicht öffnen. Er möchte die Zeilen sehen, die diese Abfrage findet: Du siehst sie zuerst, und nichts wird an die KI gesendet, solange du sie nicht teilst.',
          'El asistente no puede abrir tus datos. Pide ver las filas que encuentra esta consulta: tú las ves primero, y no se envía nada a la IA a menos que las compartas.',
          'アシスタントはデータを開けません。このクエリで見つかる行を見せるよう求めています：まずあなたが確認し、共有しない限りAIには何も送信されません。',
        )}
      </p>

      {@render aiWords(read)}

      <details class="a-dr-sql">
        <summary>{context.t('The exact query', 'La requête exacte', 'Die genaue Abfrage', 'La consulta exacta', '実際のクエリ')}</summary>
        <pre>{read.sql}</pre>
      </details>

      {#if !read.result}
        {#if live}
          <p class="a-help" role="status">
            {context.t('Reading a copy of your data...', "Lecture d'une copie de vos données...", 'Kopie deiner Daten wird gelesen...', 'Leyendo una copia de tus datos...', 'データのコピーを読んでいます...')}
          </p>
        {/if}
      {:else if !read.result.ok}
        <div class="a-dr-tried a-dr-failed" role="status">
          <strong>
            {context.t(
              'On a copy of your data, the query fails.',
              'Sur une copie de vos données, la requête échoue.',
              'Auf einer Kopie deiner Daten schlägt die Abfrage fehl.',
              'En una copia de tus datos, la consulta falla.',
              'データのコピーでは、このクエリは失敗します。',
            )}
          </strong>
          <span class="a-dr-err">{read.result.error}</span>
          <span>
            {context.t(
              'Choose "Don\'t share": the assistant is then told why, and can write a query that works.',
              "Choisissez « Ne pas partager » : l'assistant apprend alors pourquoi, et peut écrire une requête qui fonctionne.",
              'Wähle „Nicht teilen“: Der Assistent erfährt dann den Grund und kann eine Abfrage schreiben, die funktioniert.',
              'Elige “No compartir”: así se le explica al asistente el motivo, y puede escribir una consulta que funcione.',
              '「共有しない」を選んでください。理由がアシスタントに伝えられ、うまくいくクエリを書き直せます。',
            )}
          </span>
        </div>
      {:else}
        <div class="a-dr-tried a-dr-read" role="status">
          <strong>{readCountText(context, read.result)}</strong>
          {#if read.result.rows.length}
            <div class="a-dr-rows a-dr-read-rows">
              <table>
                <thead>
                  <tr>
                    {#each read.result.columns as c, k (k)}<th>{c}</th>{/each}
                  </tr>
                </thead>
                <tbody>
                  {#each read.result.rows as r, i (i)}
                    <tr>
                      {#each r as v, k (k)}<td>{cell(v)}</td>{/each}
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {/if}
          {#if read.result.textsCut}
            <span class="a-dr-more">
              {context.t(
                'A long text is cut, and ends with "..." (the AI would get it cut too).',
                "Un texte long est coupé, et se termine par « ... » (l'IA le recevrait coupé aussi).",
                'Ein langer Text wird gekürzt und endet mit „...“ (die KI würde ihn ebenfalls gekürzt erhalten).',
                'Un texto largo se corta y termina en “...” (la IA también lo recibiría cortado).',
                '長いテキストは途中で切られ、末尾が「...」になります（AIにも切られた状態で渡されます）。',
              )}
            </span>
          {/if}
          {#if read.result.hidden}
            <span class="a-dr-more a-dr-hidden">{hiddenText(context, read.result.hidden)}</span>
          {/if}
        </div>
      {/if}

      {@render outcome()}

      {#if live && !over}
        {#if read.result?.ok}
          <p class="a-help">
            {context.t(
              `Sharing sends exactly these rows to the AI service ${requesterIn} uses. For this request only: a later one asks you again.`,
              `Partager envoie exactement ces lignes au service d'IA qu'utilise ${requesterIn}. Pour cette demande seulement : une prochaine vous sera de nouveau soumise.`,
              `Beim Teilen werden genau diese Zeilen an den KI-Dienst gesendet, den ${requesterIn} nutzt. Nur für diese Anfrage: Bei einer späteren wirst du erneut gefragt.`,
              `Al compartir se envían exactamente estas filas al servicio de IA que usa ${requesterIn}. Solo para esta solicitud: en una próxima se te volverá a preguntar.`,
              `共有すると、これらの行だけが${requesterIn}の使うAIサービスに送信されます。このリクエストに限ります：次回のリクエストでは再度確認します。`,
            )}
          </p>
        {/if}
        <div class="a-btn-row a-leave-actions">
          {#if read.result?.ok}
            <button class="a-btn" type="button" disabled={busy} onclick={share}>
              {acting === 'share'
                ? context.t('Sharing...', 'Partage...', 'Wird geteilt...', 'Compartiendo...', '共有中...')
                : context.t('Share with the AI', "Partager avec l'IA", 'Mit der KI teilen', 'Compartir con la IA', 'AIと共有')}
            </button>
          {/if}
          <button class="a-btn a-btn-ghost" type="button" disabled={busy} onclick={decline}>
            {context.t("Don't share", 'Ne pas partager', 'Nicht teilen', 'No compartir', '共有しない')}
          </button>
        </div>
      {:else}
        {@render closeRow()}
      {/if}
    </div>
  </Modal>
{:else if change}
  <Modal
    small
    alert
    class="a-dr"
    labelledby="a-dr-title"
    title={requestHeadline(context, change)}
    titleId="a-dr-title"
    {onclose}
    closeLabel={closeLabel()}
    closeDisabled={busy}>
    <div class="a-leave-body">
      <p class="a-help">
        {context.t(
          'The assistant cannot open or change your data itself. It wrote this request: nothing changes unless you run it.',
          "L'assistant ne peut ni ouvrir ni modifier vos données lui-même. Il a écrit cette demande : rien ne change tant que vous ne l'exécutez pas.",
          'Der Assistent kann deine Daten nicht selbst öffnen oder ändern. Er hat diese Anfrage geschrieben: Nichts ändert sich, solange du sie nicht ausführst.',
          'El asistente no puede abrir ni cambiar tus datos por sí mismo. Escribió esta solicitud: nada cambia a menos que la ejecutes.',
          'アシスタントはデータ自体を開いたり変更したりできません。アシスタントがこのリクエストを作成しました：実行しない限り何も変わりません。',
        )}
      </p>
      {#if change.guarded}
        <!-- Asked although the user lets changes run without asking: its agent
             has read text a stranger may have written (core
             outside-guard.ts). -->
        <p class="a-warn a-dr-guarded" role="note">{changeGuardedText(context)}</p>
      {/if}

      {@render aiWords(change)}

      <details class="a-dr-sql">
        <summary>
          {(change.statements > 1
            ? context.t(
                `The exact request (${change.statements} SQL statements)`,
                `La demande exacte (${change.statements} instructions SQL)`,
                `Die genaue Anfrage (${change.statements} SQL-Anweisungen)`,
                `La solicitud exacta (${change.statements} sentencias SQL)`,
                `実際のリクエスト（SQL文${change.statements}個）`,
              )
            : context.t(
                `The exact request (${change.statements} SQL statement)`,
                `La demande exacte (${change.statements} instruction SQL)`,
                `Die genaue Anfrage (${change.statements} SQL-Anweisung)`,
                `La solicitud exacta (${change.statements} sentencia SQL)`,
                `実際のリクエスト（SQL文${change.statements}個）`,
              ))}
        </summary>
        <pre>{change.sql}</pre>
      </details>

      {#if change.tried}
        <div class="a-dr-tried" class:a-dr-failed={!change.tried.ok} role="status">
          {#if !change.tried.ok}
            <strong>
              {context.t(
                'Tried on a copy of your data: the request fails.',
                'Essayée sur une copie de vos données : la demande échoue.',
                'An einer Kopie deiner Daten ausprobiert: Die Anfrage schlägt fehl.',
                'Probado en una copia de tus datos: la solicitud falla.',
                'データのコピーで試しました：リクエストは失敗します。',
              )}
            </strong>
            <span class="a-dr-err">{change.tried.error}</span>
            <span>
              {context.t(
                'Choose "Don\'t run": the assistant is then told why, and can write a request that works.',
                "Choisissez « Ne pas exécuter » : l'assistant apprend alors pourquoi, et peut écrire une demande qui fonctionne.",
                'Wähle „Nicht ausführen“: Der Assistent erfährt dann den Grund und kann eine Anfrage schreiben, die funktioniert.',
                'Elige “No ejecutar”: así se le explica al asistente el motivo, y puede escribir una solicitud que funcione.',
                '「実行しない」を選んでください。理由がアシスタントに伝えられ、うまくいくリクエストを書き直せます。',
              )}
            </span>
          {:else}
            <strong>
              {context.t(
                'Tried on a copy of your data (nothing is changed yet). It would change:',
                "Essayée sur une copie de vos données (rien n'est encore modifié). Elle modifierait :",
                'An einer Kopie deiner Daten ausprobiert (noch ist nichts geändert). Es würde Folgendes ändern:',
                'Probado en una copia de tus datos (aún no se ha cambiado nada). Cambiaría:',
                'データのコピーで試しました（まだ何も変更されていません）。次の変更が行われます：',
              )}
            </strong>
            {#if change.tried.tables.length === 0}
              <span>{context.t('No row at all.', 'Aucune ligne.', 'Überhaupt keine Zeile.', 'Ninguna fila.', '変更される行はありません。')}</span>
            {/if}
            {#each change.tried.tables as e (e.table)}
              <div class="a-dr-table">
                <span class="a-dr-count">
                  {tableEffectLine(context, e)}{#if !e.exact}{context.t(
                      ' (writes counted, not rows)',
                      ' (écritures comptées, pas les lignes)',
                      ' (gezählt werden Schreibvorgänge, nicht Zeilen)',
                      ' (se cuentan escrituras, no filas)',
                      '（行数ではなく書き込み回数）',
                    )}{/if}
                </span>
                {#if e.samples.length}
                  <div class="a-dr-rows">
                    <table>
                      <thead>
                        <tr>
                          <th></th>
                          {#each e.columns as c (c)}<th>{c}</th>{/each}
                        </tr>
                      </thead>
                      <tbody>
                        {#each e.samples as s, i (i)}
                          {#if s.before}
                            <tr class="a-dr-was">
                              <td>
                                {s.kind === 'deleted'
                                  ? context.t('deleted', 'supprimée', 'gelöscht', 'eliminada', '削除')
                                  : context.t('before', 'avant', 'vorher', 'antes', '変更前')}
                              </td>
                              {#each s.before as v, k (k)}
                                <td class:a-dr-diff={differs(s, k)}>{cell(v)}</td>
                              {/each}
                            </tr>
                          {/if}
                          {#if s.after}
                            <tr class="a-dr-now">
                              <td>
                                {s.kind === 'added'
                                  ? context.t('added', 'ajoutée', 'hinzugefügt', 'añadida', '追加')
                                  : context.t('after', 'après', 'nachher', 'después', '変更後')}
                              </td>
                              {#each s.after as v, k (k)}
                                <td class:a-dr-diff={differs(s, k)}>{cell(v)}</td>
                              {/each}
                            </tr>
                          {/if}
                        {/each}
                      </tbody>
                    </table>
                  </div>
                  {#if e.added + e.changed + e.deleted > e.samples.length}
                    <span class="a-dr-more">
                      {context.t(
                        'The first rows are shown.',
                        'Les premières lignes sont affichées.',
                        'Die ersten Zeilen werden angezeigt.',
                        'Se muestran las primeras filas.',
                        '最初の数行のみ表示しています。',
                      )}
                    </span>
                  {/if}
                {/if}
              </div>
            {/each}
          {/if}
        </div>
      {/if}

      {@render outcome()}

      {#if live && !over}
        <p class="a-help">
          {context.t(
            'Try it makes the change on a copy of your data and shows what it would do: your data itself is not changed.',
            'Essayer sur une copie fait la modification sur une copie de vos données et montre ce qu’elle ferait : vos données elles-mêmes ne sont pas modifiées.',
            '„Ausprobieren“ führt die Änderung an einer Kopie deiner Daten aus und zeigt, was sie bewirken würde: Deine Daten selbst werden nicht verändert.',
            '“Probar” hace el cambio en una copia de tus datos y muestra lo que haría: tus datos en sí no cambian.',
            '「試す」は、データのコピー上で変更を行い、その結果を表示します：データそのものは変更されません。',
          )}
        </p>
        <p class="a-help">
          {context.t(
            'Run saves your data first, closes the app for a moment, makes the change, then reopens the app. You can undo it afterwards.',
            "Exécuter enregistre d'abord vos données, ferme l'application un instant, fait la modification, puis rouvre l'application. Vous pourrez l'annuler ensuite.",
            '„Ausführen“ sichert zuerst deine Daten, schließt die App kurz, nimmt die Änderung vor und öffnet die App dann wieder. Du kannst es danach rückgängig machen.',
            '“Ejecutar” guarda primero tus datos, cierra la app un momento, hace el cambio y luego vuelve a abrir la app. Puedes deshacerlo después.',
            '「実行」は、まずデータを保存し、アプリをいったん閉じて変更を加えてから、アプリを再び開きます。あとで元に戻せます。',
          )}
        </p>
        <div class="a-btn-row a-leave-actions">
          <button class="a-btn a-btn-ghost" type="button" disabled={busy} onclick={tryIt}>
            {acting === 'try' || request?.busy === 'try'
              ? context.t('Trying...', 'Essai sur une copie...', 'Wird ausprobiert...', 'Probando...', '試しています...')
              : context.t('Try it', 'Essayer sur une copie', 'Ausprobieren', 'Probar', '試す')}
          </button>
          <button class="a-btn" type="button" disabled={busy} onclick={run}>
            {acting === 'run' || request?.busy === 'run'
              ? context.t('Running...', 'Exécution...', 'Wird ausgeführt...', 'Ejecutando...', '実行中...')
              : context.t('Run', 'Exécuter', 'Ausführen', 'Ejecutar', '実行')}
          </button>
          <button class="a-btn a-btn-ghost" type="button" disabled={busy} onclick={decline}>
            {context.t("Don't run", 'Ne pas exécuter', 'Nicht ausführen', 'No ejecutar', '実行しない')}
          </button>
        </div>
      {:else}
        {@render closeRow()}
      {/if}
    </div>
  </Modal>
{/if}

<style>
  .a-dr-series {
    margin: 0;
    padding-left: 18px;
    max-height: 160px;
    overflow-y: auto;
  }
  .a-dr-ai {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--surface-alt);
  }
  .a-dr-by {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted);
  }
  .a-dr-title {
    font-size: 14px;
    overflow-wrap: anywhere;
  }
  .a-dr-why {
    margin: 0;
    font-size: 13px;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .a-dr-sql summary {
    cursor: pointer;
    font-size: 12.5px;
    color: var(--text-muted);
  }
  .a-dr-sql pre {
    margin: 6px 0 0;
    padding: 8px 10px;
    max-height: 220px;
    overflow: auto;
    border-radius: 6px;
    border: 1px solid var(--border);
    font-size: 12px;
    line-height: 1.45;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .a-dr-tried {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 6px;
    font-size: 12.5px;
    line-height: 1.45;
    border: 1px solid light-dark(#b9d6d1, #344341);
    background: light-dark(#eef5f4, #212a29);
  }
  .a-dr-tried.a-dr-failed {
    border-color: var(--warn-border);
    background: var(--warn-bg);
    color: var(--warn-text);
  }
  .a-dr-err {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  .a-dr-count {
    font-weight: 600;
  }
  .a-dr-table {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .a-dr-rows {
    overflow: auto;
    max-height: 200px;
  }
  .a-dr-rows table {
    border-collapse: collapse;
    font-size: 11.5px;
  }
  .a-dr-rows th,
  .a-dr-rows td {
    padding: 2px 8px;
    text-align: left;
    vertical-align: top;
    border: 1px solid var(--border);
    max-width: 260px;
    overflow-wrap: break-word;
  }
  /* A column is as wide as its name: the strip scrolls sideways. */
  .a-dr-rows th {
    font-weight: 600;
    white-space: nowrap;
  }
  .a-dr-was td:first-child,
  .a-dr-now td:first-child {
    color: var(--text-muted);
    white-space: nowrap;
  }
  .a-dr-was .a-dr-diff {
    background: light-dark(#fde2e2, #4a2626);
  }
  .a-dr-now .a-dr-diff {
    background: light-dark(#dcf3df, #223d27);
  }
  .a-dr-more {
    color: var(--text-muted);
  }
  /* The rows a read request found: the whole of what would be shared. */
  .a-dr-read-rows {
    max-height: 320px;
  }
  .a-dr-read-rows td {
    white-space: pre-wrap;
  }
</style>
