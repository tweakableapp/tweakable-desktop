// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// outside-guard-text.ts - the words of the outside-text guard (core
// outside-guard.ts) in the Assistant window: the titlebar mark while something
// is held back, the banner over changes that wait although the apply mode is
// automatic, the line of a data request that is asked all the same, and the
// notes in Settings. Kept out of the components so the words unit-test
// (core/test/outside-guard.test.ts).
//==============================================================================

import type { OutsideGuardState } from '../../src/shell-bridge';
import type { Translate } from './context.svelte';

/**
 * Where outside text comes from, as said everywhere: one wording.
 */
export function outsideSources(context: Translate): string {
  return context.t(
    'your data, a web page or a screenshot of the app',
    "vos données, une page web ou une capture de l'application",
    'deine Daten, eine Webseite oder ein Screenshot der App',
    'tus datos, una página web o una captura de pantalla de la app',
    'データ、Webページ、またはアプリのスクリーンショット',
  );
}

/**
 * Is anything held back right now? (The titlebar mark shows then, and only
 * then: with the default settings nothing ever is.)
 */
export function guardHolds(state: OutsideGuardState | null): boolean {
  return !!state && (state.hotHeld || state.changesHeld || state.networkHeld);
}

/**
 * When what an AGENT holds ends: with its conversation (the built-in
 * assistant), or when it is restarted (a terminal one).
 */
function untilText(context: Translate, state: OutsideGuardState): string {
  const terminal = state.terminal.text || state.terminal.data;
  const assistant = state.assistant.text || state.assistant.data;
  if (terminal && assistant)
    return context.t(
      'until a new conversation, and until the terminal assistant is restarted',
      "jusqu'à une nouvelle conversation, et jusqu'au redémarrage de l'assistant du terminal",
      'bis zu einer neuen Unterhaltung und bis zum Neustart des Terminal-Assistenten',
      'hasta una nueva conversación y hasta que se reinicie el asistente de la terminal',
      '新しい会話を始めるまで、およびターミナルのアシスタントを再起動するまで',
    );
  return terminal
    ? context.t(
        'until the terminal assistant is restarted',
        "jusqu'au redémarrage de l'assistant du terminal",
        'bis zum Neustart des Terminal-Assistenten',
        'hasta que se reinicie el asistente de la terminal',
        'ターミナルのアシスタントが再起動されるまで',
      )
    : context.t(
        'until a new conversation',
        "jusqu'à une nouvelle conversation",
        'bis zu einer neuen Unterhaltung',
        'hasta una nueva conversación',
        '新しい会話を始めるまで',
      );
}

/**
 * The titlebar mark's explanation: why, then one line for each thing held
 * back and when it ends.
 */
export function guardTitle(context: Translate, state: OutsideGuardState): string {
  const sources = outsideSources(context);
  const until = untilText(context, state);
  const lines = [
    context.t(
      `The assistant has read text from outside (${sources}). Such text can be written to give it orders, so:`,
      `L'assistant a lu du texte venu de l'extérieur (${sources}). Un tel texte peut être écrit pour lui donner des ordres, alors :`,
      `Der Assistent hat Text von außen gelesen (${sources}). Solcher Text kann so geschrieben sein, dass er ihm Befehle erteilt, daher:`,
      `El asistente leyó texto de fuera (${sources}). Ese texto puede estar escrito para darle órdenes, así que:`,
      `アシスタントが外部のテキスト（${sources}）を読みました。そのようなテキストはアシスタントに命令するように書かれている可能性があるため：`,
    ),
  ];
  if (state.hotHeld)
    lines.push(
      context.t(
        '- its changes to the app wait for your review (until you apply or discard them);',
        "- ses changements à l'application attendent votre vérification (jusqu'à ce que vous les appliquiez ou les annuliez) ;",
        '- seine Änderungen an der App warten auf deine Prüfung (bis du sie übernimmst oder verwirfst);',
        '- sus cambios en la app esperan tu revisión (hasta que los apliques o descartes);',
        '- アプリへの変更は確認待ちになります（適用または破棄するまで）。',
      ),
    );
  if (state.changesHeld)
    lines.push(
      context.t(
        `- it asks you before it changes your data (${until});`,
        `- il vous demande avant de modifier vos données (${until}) ;`,
        `- er fragt dich, bevor er deine Daten ändert (${until});`,
        `- te pregunta antes de cambiar tus datos (${until});`,
        `- データを変更する前に確認を求めます（${until}）。`,
      ),
    );
  if (state.networkHeld)
    lines.push(
      context.t(
        `- "Allow all network requests" is paused: it only reaches the allowed hosts (${until}).`,
        `- « Autoriser toutes les requêtes réseau » est suspendu : il ne joint que les hôtes autorisés (${until}).`,
        `- „Alle Netzwerkanfragen erlauben“ ist pausiert: Nur die erlaubten Hosts sind erreichbar (${until}).`,
        `- “Permitir todas las solicitudes de red” está en pausa: solo llega a los hosts permitidos (${until}).`,
        `- 「すべてのネットワークリクエストを許可」は一時停止中です。許可されたホストにのみ接続します（${until}）。`,
      ),
    );
  return lines.join('\n');
}

/**
 * The banner over changes that wait for the user although they chose
 * "Apply automatically".
 */
export function hotHeldText(context: Translate): { title: string; body: string } {
  const sources = outsideSources(context);
  return {
    title: context.t(
      'Changes wait for your review',
      'Des changements attendent votre vérification',
      'Änderungen warten auf deine Prüfung',
      'Los cambios esperan tu revisión',
      '変更は確認待ちになります',
    ),
    body: context.t(
      `The assistant made them after reading text from outside (${sources}). Such text can be written to give it orders, so they are not applied automatically this time: review them, then apply or discard them.`,
      `L'assistant les a faits après avoir lu du texte venu de l'extérieur (${sources}). Un tel texte peut être écrit pour lui donner des ordres : ils ne sont donc pas appliqués automatiquement cette fois. Vérifiez-les, puis appliquez-les ou annulez-les.`,
      `Der Assistent hat sie vorgenommen, nachdem er Text von außen gelesen hat (${sources}). Solcher Text kann so geschrieben sein, dass er ihm Befehle erteilt, daher werden sie diesmal nicht automatisch übernommen: Prüfe sie und übernimm oder verwirf sie dann.`,
      `El asistente los hizo después de leer texto de fuera (${sources}). Ese texto puede estar escrito para darle órdenes, así que esta vez no se aplican automáticamente: revísalos y luego aplícalos o descártalos.`,
      `アシスタントは外部のテキスト（${sources}）を読んだ後にこれらの変更を加えました。そのようなテキストはアシスタントに命令するように書かれている可能性があるため、今回は自動的に適用されません：確認してから、適用または破棄してください。`,
    ),
  };
}

/**
 * In a change request's dialog: why it is asked although the user lets
 * changes run without asking.
 */
export function changeGuardedText(context: Translate): string {
  const sources = outsideSources(context);
  return context.t(
    `You let the assistant change your data without asking. This request waits for you all the same: the assistant has read text from outside in this conversation (${sources}), and such text can be written to give it orders. Check that this change is one you asked for.`,
    `Vous laissez l'assistant modifier vos données sans demander. Cette demande vous est tout de même soumise : l'assistant a lu du texte venu de l'extérieur dans cette conversation (${sources}), et un tel texte peut être écrit pour lui donner des ordres. Vérifiez que cette modification est bien celle que vous avez demandée.`,
    `Du lässt den Assistenten deine Daten ohne Nachfrage ändern. Diese Anfrage wartet trotzdem auf dich: Der Assistent hat in dieser Unterhaltung Text von außen gelesen (${sources}), und solcher Text kann so geschrieben sein, dass er ihm Befehle gibt. Prüfe, ob du diese Änderung wirklich angefordert hast.`,
    `Permitiste que el asistente cambiara tus datos sin preguntar. Aun así, esta solicitud te espera: el asistente leyó texto de fuera en esta conversación (${sources}), y ese texto puede estar escrito para darle órdenes. Comprueba que este cambio es uno que pediste.`,
    `アシスタントが確認なしでデータを変更することを許可していますが、このリクエストは確認を待っています：アシスタントはこの会話で外部のテキスト（${sources}）を読んでおり、そのようなテキストはアシスタントに指示を与えるように書かれている可能性があります。この変更が自分で依頼したものか確認してください。`,
  );
}

/**
 * Settings > Malleability, under "Apply automatically": what the mode costs,
 * and the one case where changes wait all the same.
 */
export function hotWarningText(context: Translate): string {
  const sources = outsideSources(context);
  return context.t(
    `Heads up: with automatic apply, code the assistant writes runs the moment it is written, with no review. One exception protects you: once the assistant has read text from outside in a conversation (${sources}) - text that can be written to give it orders - its changes wait for you to apply them. The assistant itself stays sandboxed (see Containment); this is about the app code it produces.`,
    `Attention : avec l'application automatique, le code que l'assistant écrit s'exécute dès qu'il est écrit, sans vérification. Une exception vous protège : dès que l'assistant a lu du texte venu de l'extérieur dans une conversation (${sources}) - un texte qui peut être écrit pour lui donner des ordres - ses changements attendent que vous les appliquiez. L'assistant lui-même reste dans le bac à sable (voir Confinement) ; il s'agit ici du code d'application qu'il produit.`,
    `Achtung: Beim automatischen Übernehmen läuft Code, den der Assistent schreibt, sofort, ohne Prüfung. Eine Ausnahme schützt dich: Sobald der Assistent in einer Unterhaltung Text von außen gelesen hat (${sources}) - Text, der so geschrieben sein kann, dass er ihm Befehle erteilt - warten seine Änderungen darauf, dass du sie übernimmst. Der Assistent selbst bleibt in der Sandbox (siehe Isolierung); hier geht es um den App-Code, den er erzeugt.`,
    `Atención: con la aplicación automática, el código que escribe el asistente se ejecuta en cuanto se escribe, sin revisión. Una excepción te protege: en cuanto el asistente ha leído texto de fuera en una conversación (${sources}), texto que puede estar escrito para darle órdenes, sus cambios esperan a que los apliques. El propio asistente sigue en el sandbox (ver Aislamiento); esto se refiere al código de la app que produce.`,
    `注意：自動適用では、アシスタントが書いたコードは書かれた瞬間に、確認なしで実行されます。ただし、保護のための例外が1つあります：会話の中でアシスタントが外部のテキスト（${sources}）を読んだ後は（そうしたテキストは指示を与えるように書かれている可能性があります）、変更はあなたが適用するまで待機します。アシスタント自体はサンドボックス内にとどまります（「隔離」を参照）。これはアシスタントが生成するアプリのコードについての話です。`,
  );
}

/**
 * Settings > Malleability, while the automatic mode is held.
 */
export function hotHeldNowText(context: Translate): string {
  return context.t(
    'Right now, changes wait for you: the assistant made some after reading text from outside. Automatic apply resumes once you have applied or discarded them.',
    "En ce moment, les changements vous attendent : l'assistant en a fait après avoir lu du texte venu de l'extérieur. L'application automatique reprend une fois que vous les avez appliqués ou annulés.",
    'Gerade warten Änderungen auf dich: Der Assistent hat welche vorgenommen, nachdem er Text von außen gelesen hatte. Das automatische Übernehmen geht weiter, sobald du sie übernommen oder verworfen hast.',
    'Ahora mismo, los cambios te esperan: el asistente hizo algunos tras leer texto de fuera. La aplicación automática se reanuda cuando los hayas aplicado o descartado.',
    '現在、変更はあなたの確認を待っています：アシスタントが外部のテキストを読んだ後に変更を加えたためです。それらを適用または破棄すると、自動適用が再開されます。',
  );
}

/**
 * Settings > Containment, after "Let it read and change without asking".
 */
export function changesGuardNote(context: Translate): string {
  const sources = outsideSources(context);
  return context.t(
    `One exception: once it has read text from outside in a conversation (${sources}), a change asks you first - such text can be written to give it orders. Rows of numbers and dates alone do not count.`,
    `Une exception : dès qu'il a lu du texte venu de l'extérieur dans une conversation (${sources}), une modification vous est d'abord soumise - un tel texte peut être écrit pour lui donner des ordres. Des lignes de nombres et de dates seules ne comptent pas.`,
    `Eine Ausnahme: Sobald er in einer Unterhaltung Text von außen gelesen hat (${sources}), legt er dir eine Änderung zuerst vor - solcher Text kann so geschrieben sein, dass er ihm Befehle erteilt. Reine Zahlen- und Datumszeilen zählen nicht.`,
    `Una excepción: cuando ha leído texto de fuera en una conversación (${sources}), un cambio te pregunta primero - ese texto puede estar escrito para darle órdenes. Las filas que solo tienen números y fechas no cuentan.`,
    `例外が1つあります：会話の中で外部のテキスト（${sources}）を読んだ後は、変更の前に確認を求めます。そうしたテキストには、アシスタントに命令するような内容が書かれている可能性があるためです。数字や日付だけの行は対象外です。`,
  );
}

/**
 * Settings > Containment > Network, under "Allow all network requests".
 */
export function networkGuardNote(context: Translate, heldNow: boolean): string {
  const rule = context.t(
    'While the assistant holds some of your data (rows it read, a test copy run on your data, a screenshot of the app), this is paused, so that your data cannot be sent to any site: it then only reaches the allowed hosts.',
    "Tant que l'assistant détient une partie de vos données (des lignes qu'il a lues, une copie de test lancée sur vos données, une capture de l'application), ce réglage est suspendu, pour que vos données ne puissent pas être envoyées vers n'importe quel site : il ne joint alors que les hôtes autorisés.",
    'Solange der Assistent einige deiner Daten hat (gelesene Zeilen, eine Testkopie mit deinen Daten, einen Screenshot der App), ist dies pausiert, damit deine Daten nicht an irgendeine Website gesendet werden können: Er erreicht dann nur die erlaubten Hosts.',
    'Mientras el asistente tenga algunos de tus datos (filas que leyó, una copia de prueba ejecutada con tus datos, una captura de pantalla de la app), esto queda en pausa, para que tus datos no se puedan enviar a ningún sitio: entonces solo llega a los hosts permitidos.',
    'アシスタントがデータの一部（読み取った行、データを使って実行したテスト用コピー、アプリのスクリーンショット）を保持している間は、データがどのサイトにも送信されないよう、これは一時停止されます：その間は許可されたホストにのみ接続します。',
  );
  return heldNow
    ? context.t(
        `Paused right now. ${rule}`,
        `Suspendu en ce moment. ${rule}`,
        `Gerade pausiert. ${rule}`,
        `En pausa ahora mismo. ${rule}`,
        `現在一時停止中です。${rule}`,
      )
    : rule;
}
