// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// assistant-requests.ts - the requests the panel hands the assistant on the
// user's behalf: fix the type-check / lint problems, fix the build that made an
// Apply fail, "Clean up the code", fix the failing unit tests, "Undo just
// this" change, and finish combining a new official version with the user's
// changes. Each gives the message text and the short title naming the
// change it leads to (the history entry of a Claude Code terminal hand-off).
// Pure (the panel's Context comes in), so it is unit-tested.
//==============================================================================

import type { HistoryVersion, OfficialUpdateBrief } from '../../src/shell-bridge';
import { namesList } from '../../src/i18n';
import type { Translate } from './context.svelte';
import { versionLabel } from './history-text';

export type AssistantRequest = { text: string; title: string };

/**
 * A check / test result the core ran for the assistant (window.shell.checkApp /
 * testApp).
 */
export type RunResult = { ran: boolean; ok: boolean; output: string };

/**
 * The captured output as a fenced block between paragraphs.
 */
const fenced = (output: string): string => '\n\n```\n' + output.trim() + '\n```\n\n';

/**
 * The type-check / lint found problems (the check pill, or Automatic mode's
 * auto-fix).
 */
export function typeCheckFixRequest(context: Translate, output: string): AssistantRequest {
  const errors = fenced(output);
  return {
    text: context.t(
      `The type-check / lint found these problems - please fix them:${errors}Fix only these problems; keep the changes minimal and do not change the app version.`,
      `La vérification de types / le lint a trouvé ces problèmes - merci de les corriger :${errors}Corrige uniquement ces problèmes ; garde les changements minimaux et ne change pas la version de l’application.`,
      `Die Typprüfung / der Lint hat diese Probleme gefunden - bitte behebe sie:${errors}Behebe nur diese Probleme; halte die Änderungen minimal und ändere die App-Version nicht.`,
      `La comprobación de tipos / el lint encontró estos problemas - corrígelos:${errors}Corrige solo estos problemas; haz los cambios mínimos y no cambies la versión de la app.`,
      `型チェックまたはlintで次の問題が見つかりました。修正してください：${errors}これらの問題だけを修正してください。変更は最小限にし、アプリのバージョンは変更しないでください。`,
    ),
    title: context.t(
      'Fix type-check problems',
      'Corriger les problèmes de vérification',
      'Typprüfungsprobleme beheben',
      'Corregir los problemas de comprobación de tipos',
      '型チェックの問題を修正',
    ),
  };
}

/**
 * An Apply failed to build: hand the build output back so the assistant repairs
 * the code.
 */
export function applyFixRequest(context: Translate, detail: string): AssistantRequest {
  return {
    text: context.t(
      `The change you just made couldn't be applied - the app failed to build, so it's still running the previous version. Please find and fix what broke the build, then tell me when it's ready to apply again.

The build failed with:

${detail}`,
      `Le changement que tu viens de faire n'a pas pu être appliqué - l'application n'a pas pu se compiler, elle utilise donc toujours la version précédente. Trouve et corrige ce qui casse la compilation, puis dis-moi quand c'est prêt à appliquer.

Échec de la compilation :

${detail}`,
      `Die Änderung, die du gerade gemacht hast, konnte nicht übernommen werden - die App ließ sich nicht bauen, daher läuft noch die vorherige Version. Finde und behebe, was den Build kaputt gemacht hat, und sag mir dann Bescheid, wenn sie wieder übernommen werden kann.

Der Build schlug fehl mit:

${detail}`,
      `El cambio que acabas de hacer no se pudo aplicar - la app no se pudo compilar, así que sigue ejecutando la versión anterior. Busca y corrige lo que rompió la compilación y avísame cuando esté lista para aplicarse de nuevo.

La compilación falló con:

${detail}`,
      `直前の変更は適用できませんでした：アプリのビルドに失敗したため、以前のバージョンのまま動作しています。ビルドが壊れた原因を見つけて修正し、再び適用できるようになったら教えてください。

ビルドは次のエラーで失敗しました：

${detail}`,
    ),
    title: context.t(
      'Fix the build error',
      'Corriger l’erreur de compilation',
      'Build-Fehler beheben',
      'Corregir el error de compilación',
      'ビルドエラーを修正',
    ),
  };
}

/**
 * "Clean up the code": the tidy pass, with what the type-check + lint the core
 * ran reported (null = the check could not run: a plain tidy pass; a check that
 * did not run or gave no output adds nothing either).
 */
export function cleanupRequest(context: Translate, check: RunResult | null): AssistantRequest {
  let checkBlock = '';
  if (check?.ran && !check.ok && check.output.trim()) {
    const output = fenced(check.output);
    checkBlock = context.t(
      `I ran the type-check and lint for you; here is what they reported - fix these:${output}`,
      `J’ai lancé la vérification de types et le lint pour toi ; voici ce qu’ils ont signalé - corrige ceci :${output}`,
      `Ich habe die Typprüfung und den Lint für dich ausgeführt; das haben sie gemeldet - behebe Folgendes:${output}`,
      `Ejecuté por ti la comprobación de tipos y el lint; esto es lo que informaron. Corrige esto:${output}`,
      `型チェックとlintを実行しました。報告された内容は次のとおりです。これらを修正してください：${output}`,
    );
  } else if (check?.ran && check.ok) {
    checkBlock = context.t(
      'I ran the type-check and lint for you and they passed - no type or lint errors to fix.\n\n',
      'J’ai lancé la vérification de types et le lint pour toi et ils passent - aucune erreur de type ou de lint à corriger.\n\n',
      'Ich habe die Typprüfung und den Lint für dich ausgeführt, und sie waren erfolgreich - keine Typ- oder Lint-Fehler zu beheben.\n\n',
      'Ejecuté por ti la comprobación de tipos y el lint, y pasaron: no hay errores de tipos ni de lint que corregir.\n\n',
      '型チェックとlintを実行し、どちらも合格しました。修正が必要な型エラーやlintエラーはありません。\n\n',
    );
  }
  return {
    text: context.t(
      `Please tidy up this app's code without changing what it does.

${checkBlock}Then remove code you are confident is dead and unreachable - but only FLAG (do not delete) anything that looks like exported API or unfinished scaffolding the app might still need, and read a file to confirm a symbol is truly unused before deleting it.

You do NOT need to run \`npm run check\` or \`npm run lint\` yourself - they were already run for you (your sandbox cannot run them). Do NOT change the app version. Keep every change minimal and behavior-preserving, and give me a short summary of what you changed when you are done.`,
      `Merci de nettoyer le code de cette application sans changer ce qu'elle fait.

${checkBlock}Ensuite, supprime le code dont tu es certain qu’il est mort et inatteignable - mais contente-toi de SIGNALER (sans supprimer) tout ce qui ressemble à une API exportée ou à une ébauche inachevée dont l’application pourrait encore avoir besoin, et lis le fichier pour confirmer qu’un symbole est vraiment inutilisé avant de le supprimer.

Tu n’as PAS besoin de lancer \`npm run check\` ou \`npm run lint\` toi-même - ils ont déjà été lancés pour toi (ton bac à sable ne peut pas les exécuter). Ne change PAS la version de l’application. Garde chaque changement minimal et sans effet sur le comportement, et donne-moi un bref résumé de ce que tu as changé une fois terminé.`,
      `Bitte räume den Code dieser App auf, ohne zu ändern, was sie tut.

${checkBlock}Entferne dann Code, bei dem du sicher bist, dass er tot und unerreichbar ist - aber MARKIERE nur (lösche nicht) alles, was nach exportierter API oder unfertigem Gerüst aussieht, das die App noch brauchen könnte, und lies eine Datei, um zu bestätigen, dass ein Symbol wirklich ungenutzt ist, bevor du es löschst.

Du musst \`npm run check\` oder \`npm run lint\` NICHT selbst ausführen - sie wurden bereits für dich ausgeführt (deine Sandbox kann sie nicht ausführen). Ändere NICHT die App-Version. Halte jede Änderung minimal und verhaltenserhaltend, und gib mir eine kurze Zusammenfassung deiner Änderungen, wenn du fertig bist.`,
      `Ordena el código de esta app sin cambiar lo que hace.

${checkBlock}Luego elimina el código que tengas claro que está muerto y es inalcanzable - pero solo SEÑALA (no borres) lo que parezca una API exportada o una estructura sin terminar que la app aún pueda necesitar, y lee un archivo para confirmar que un símbolo de verdad no se usa antes de borrarlo.

NO necesitas ejecutar \`npm run check\` ni \`npm run lint\` tú mismo - ya se ejecutaron por ti (tu sandbox no puede ejecutarlos). NO cambies la versión de la app. Haz que cada cambio sea mínimo y conserve el comportamiento, y dame un breve resumen de lo que cambiaste cuando termines.`,
      `このアプリの動作を変えずに、コードを整理してください。

${checkBlock}次に、使われておらず到達不能だと確信できるコードを削除してください。ただし、エクスポートされたAPIや、アプリがまだ必要とするかもしれない未完成の土台のように見えるものは、指摘するだけにしてください（削除しないでください）。また、シンボルを削除する前に、ファイルを読んで本当に使われていないことを確認してください。

\`npm run check\`や\`npm run lint\`を自分で実行する必要はありません：すでに代わりに実行済みです（サンドボックスでは実行できません）。アプリのバージョンは変更しないでください。どの変更も最小限にとどめて動作を変えないようにし、終わったら何を変更したかを短くまとめてください。`,
    ),
    title: context.t(
      'Clean up the code',
      'Nettoyer le code',
      'Code aufräumen',
      'Limpiar el código',
      'コードをクリーンアップ',
    ),
  };
}

/**
 * "Run tests" found failures: hand the `npm test` output over to fix.
 */
export function failingTestsRequest(context: Translate, output: string): AssistantRequest {
  const errors = fenced(output);
  return {
    text: context.t(
      `I ran this app's unit tests (\`npm test\`) for you and some FAILED - here is the output:${errors}Please look at the failures and fix them: usually the app code is wrong, but if a test is genuinely out of date for an intended change, update the test instead. You do NOT run \`npm test\` yourself (your sandbox cannot) - it was run for you. Do NOT change the app version. Keep changes minimal, and give me a short summary when you are done.`,
      `J’ai lancé les tests unitaires de cette application (\`npm test\`) pour toi et certains ont ÉCHOUÉ - voici la sortie :${errors}Regarde les échecs et corrige-les : en général c’est le code de l’application qui est en cause, mais si un test est réellement dépassé pour un changement voulu, mets plutôt le test à jour. Tu ne lances PAS \`npm test\` toi-même (ton bac à sable ne peut pas) - il a été lancé pour toi. Ne change PAS la version de l’application. Garde les changements minimaux, et donne-moi un bref résumé une fois terminé.`,
      `Ich habe die Unit-Tests dieser App (\`npm test\`) für dich ausgeführt, und einige sind FEHLGESCHLAGEN - hier ist die Ausgabe:${errors}Sieh dir die Fehlschläge an und behebe sie: Meist ist der App-Code falsch, aber wenn ein Test für eine beabsichtigte Änderung wirklich veraltet ist, aktualisiere stattdessen den Test. Du führst \`npm test\` NICHT selbst aus (deine Sandbox kann das nicht) - es wurde für dich ausgeführt. Ändere die App-Version NICHT. Halte die Änderungen minimal und gib mir eine kurze Zusammenfassung, wenn du fertig bist.`,
      `Ejecuté por ti las pruebas unitarias de esta app (\`npm test\`) y algunas FALLARON. Esta es la salida:${errors}Revisa los fallos y corrígelos: normalmente el código de la app está mal, pero si una prueba está realmente desactualizada por un cambio intencionado, actualiza la prueba. NO ejecutes \`npm test\` tú mismo (tu sandbox no puede): ya se ejecutó por ti. NO cambies la versión de la app. Haz los cambios mínimos y dame un breve resumen cuando termines.`,
      `このアプリの単体テスト（\`npm test\`）を実行したところ、一部が失敗しました。出力は次のとおりです：${errors}失敗を確認して修正してください。通常はアプリのコードが間違っていますが、意図した変更に対してテストが本当に古くなっている場合は、代わりにテストを更新してください。\`npm test\`を自分で実行しないでください（サンドボックスでは実行できません）。すでに実行済みです。アプリのバージョンは変更しないでください。変更は最小限にとどめ、終わったら短い要約を教えてください。`,
    ),
    title: context.t(
      'Fix the failing tests',
      'Corriger les tests en échec',
      'Fehlgeschlagene Tests beheben',
      'Corregir las pruebas que fallan',
      '失敗したテストを修正',
    ),
  };
}

/**
 * "Undo just this change" (Settings > Changes history): reverse only that one
 * change, keep everything since.
 */
export function undoJustThisRequest(
  context: Translate,
  entry: Pick<HistoryVersion, 'name' | 'base' | 'title'>,
): AssistantRequest {
  const label = versionLabel(context, entry);
  return {
    text: context.t(
      `Please undo just this one change - "${label}" - and keep every change I've made since then.`,
      `Peux-tu annuler uniquement ce changement - « ${label} » - en gardant tous les changements faits depuis ?`,
      `Bitte mach nur diese eine Änderung rückgängig - „${label}“ - und behalte alle Änderungen, die ich seitdem gemacht habe.`,
      `Deshaz solo este cambio - “${label}” - y conserva todos los cambios que he hecho desde entonces.`,
      `この1つの変更「${label}」だけを元に戻し、それ以降に行ったすべての変更はそのまま残してください。`,
    ),
    title: context.t(
      `Undo: ${label}`,
      `Annulation : ${label}`,
      `Rückgängig: ${label}`,
      `Deshacer: ${label}`,
      `元に戻す：${label}`,
    ),
  };
}

/**
 * What the Assistant finds in each conflicted file, and what to do with it
 * (official-update.ts placeForAssistant), one line per file.
 */
function conflictLine(context: Translate, c: OfficialUpdateBrief['conflicts'][number]): string {
  const p = '`' + c.path + '`';
  switch (c.kind) {
    case 'text':
      return context.t(
        `${p}: we both changed the same lines - the file holds conflict markers (<<<<<<< yours, ||||||| original, =======, >>>>>>> new version) around each such block.`,
        `${p} : nous avons changé les mêmes lignes - le fichier contient des marqueurs de conflit (<<<<<<< yours, ||||||| original, =======, >>>>>>> new version) autour de chacun de ces blocs.`,
        `${p}: Wir haben beide dieselben Zeilen geändert - die Datei enthält um jeden solchen Block Konfliktmarker (<<<<<<< yours, ||||||| original, =======, >>>>>>> new version).`,
        `${p}: ambos cambiamos las mismas líneas - el archivo contiene marcadores de conflicto (<<<<<<< yours, ||||||| original, =======, >>>>>>> new version) alrededor de cada uno de esos bloques.`,
        `${p}：私と新しいバージョンが同じ行を変更しました。ファイルには、そのような各ブロックを囲むコンフリクトマーカー（<<<<<<< yours、||||||| original、=======、>>>>>>> new version）があります。`,
      );
    case 'deleted-by-you':
      return context.t(
        `${p}: I had deleted this file and the new version changed it - the new version's file is back; delete it again unless the rest of the new version needs it.`,
        `${p} : j'avais supprimé ce fichier et la nouvelle version l'a modifié - le fichier de la nouvelle version est revenu ; supprime-le à nouveau, sauf si le reste de la nouvelle version en a besoin.`,
        `${p}: Ich hatte diese Datei gelöscht und die neue Version hat sie geändert - die Datei der neuen Version ist wieder da; lösche sie erneut, es sei denn, der Rest der neuen Version braucht sie.`,
        `${p}: yo había eliminado este archivo y la nueva versión lo cambió - el archivo de la nueva versión ha vuelto; vuelve a eliminarlo salvo que el resto de la nueva versión lo necesite.`,
        `${p}：私が削除したこのファイルを新しいバージョンが変更しました。新しいバージョンのファイルが戻っています。新しいバージョンの他の部分が必要としていなければ、もう一度削除してください。`,
      );
    case 'deleted-by-update':
      return context.t(
        `${p}: the new version deleted this file, which I had changed - my version is still there; remove it if the new version replaced it, else make it work with the new version.`,
        `${p} : la nouvelle version a supprimé ce fichier, que j'avais modifié - ma version est toujours là ; supprime-le si la nouvelle version l'a remplacé, sinon fais-le fonctionner avec la nouvelle version.`,
        `${p}: Die neue Version hat diese Datei gelöscht, die ich geändert hatte - meine Version ist noch da; entferne sie, wenn die neue Version sie ersetzt hat, sonst passe sie an die neue Version an.`,
        `${p}: la nueva versión eliminó este archivo, que yo había cambiado - mi versión sigue ahí; quítala si la nueva versión la reemplazó, si no, hazla funcionar con la nueva versión.`,
        `${p}：私が変更したこのファイルを新しいバージョンが削除しました。私のバージョンはまだ残っています。新しいバージョンで置き換えられたなら削除し、そうでなければ新しいバージョンで動作するようにしてください。`,
      );
    case 'binary':
      return context.t(
        `${p}: a binary file (an image, a font...) we both changed - my version is kept.`,
        `${p} : un fichier binaire (une image, une police...) que nous avons tous les deux changé - ma version est gardée.`,
        `${p}: eine Binärdatei (ein Bild, eine Schriftart...), die wir beide geändert haben - meine Version bleibt erhalten.`,
        `${p}: un archivo binario (una imagen, una fuente...) que ambos cambiamos - se conserva mi versión.`,
        `${p}：私と新しいバージョンの両方が変更したバイナリファイル（画像、フォント...）です。私のバージョンが保持されています。`,
      );
    case 'lockfile':
      return context.t(
        `${p}: my packages differ from the new version's - once package.json holds both, run npm install so this lockfile matches it.`,
        `${p} : mes paquets diffèrent de ceux de la nouvelle version - une fois que package.json contient les deux, lance npm install pour que ce fichier de verrouillage lui corresponde.`,
        `${p}: Meine Pakete weichen von denen der neuen Version ab - sobald package.json beide enthält, führe npm install aus, damit diese Lock-Datei dazu passt.`,
        `${p}: mis paquetes difieren de los de la nueva versión - cuando package.json contenga ambos, ejecuta npm install para que este lockfile coincida con él.`,
        `${p}：私のパッケージが新しいバージョンのものと異なります。package.jsonに両方が含まれたら、このロックファイルが一致するようにnpm installを実行してください。`,
      );
  }
}

/**
 * The most files named for one change in the brief: past it, "and N more".
 */
const CHANGE_FILES_SHOWN = 12;

/**
 * One of the user's changes in the brief: its title, then the files it
 * touched.
 */
function changeLine(context: Translate, c: OfficialUpdateBrief['changes'][number]): string {
  if (!c.files.length) return c.title;
  const shown = namesList(c.files.slice(0, CHANGE_FILES_SHOWN).map((f) => '`' + f + '`'));
  const more = c.files.length - CHANGE_FILES_SHOWN;
  return more > 0
    ? context.t(
        `${c.title} (files: ${shown.comma} and ${more} more)`,
        `${c.title} (fichiers : ${shown.comma} et ${more} autres)`,
        `${c.title} (Dateien: ${shown.comma} und ${more} weitere)`,
        `${c.title} (archivos: ${shown.comma} y ${more} más)`,
        `${c.title}（ファイル：${shown.ja}ほか${more}件）`,
      )
    : context.t(
        `${c.title} (files: ${shown.comma})`,
        `${c.title} (fichiers : ${shown.comma})`,
        `${c.title} (Dateien: ${shown.comma})`,
        `${c.title} (archivos: ${shown.comma})`,
        `${c.title}（ファイル：${shown.ja}）`,
      );
}

/**
 * A new official version of the app could not be combined with the user's
 * changes on its own: the Assistant finishes it (Banners.svelte, "Let the
 * Assistant combine them"). Everything else is already combined in the files.
 */
export function officialUpdateRequest(
  context: Translate,
  brief: OfficialUpdateBrief,
): AssistantRequest {
  const v = brief.version ?? '?';
  const files = brief.conflicts.map((c) => `- ${conflictLine(context, c)}`).join('\n');
  const changes = brief.changes.length
    ? context.t(
        'The changes I made to the app, newest first, with the files each one touched:\n',
        "Les changements que j'ai faits à l'application, du plus récent au plus ancien, avec les fichiers que chacun a touchés :\n",
        'Die Änderungen, die ich an der App vorgenommen habe, die neueste zuerst, mit den Dateien, die jede berührt hat:\n',
        'Los cambios que hice en la app, del más reciente al más antiguo, con los archivos que tocó cada uno:\n',
        '私がアプリに加えた変更です（新しい順）。それぞれが変更したファイルも記載しています：\n',
      ) +
      brief.changes.map((c) => `- ${changeLine(context, c)}`).join('\n') +
      '\n\n'
    : '';

  // A dropped change goes with all its parts, also those combined cleanly.
  const parts = brief.changes.length
    ? context.t(
        ' A change of mine that you drop goes with all its parts: also undo it in the other files it touched (listed with it above), even where they combined on their own, so that nothing still depends on it - and tell me in which files you undid it.',
        " Un de mes changements que tu abandonnes part avec toutes ses parties : annule-le aussi dans les autres fichiers qu'il a touchés (listés avec lui ci-dessus), même là où ils se sont combinés tout seuls, pour que plus rien n'en dépende - et dis-moi dans quels fichiers tu l'as annulé.",
        ' Wenn du eine meiner Änderungen verwirfst, dann vollständig: Mach sie auch in den anderen Dateien rückgängig, die sie berührt hat (oben bei ihr aufgeführt), auch dort, wo diese von selbst zusammengeführt wurden, damit nichts mehr davon abhängt - und sag mir, in welchen Dateien du sie rückgängig gemacht hast.',
        ' Un cambio mío que descartes se va con todas sus partes: deshazlo también en los otros archivos que tocó (listados con él arriba), incluso donde se combinaron por sí solos, para que nada siga dependiendo de él - y dime en qué archivos lo deshiciste.',
        '私の変更を取り下げる場合は、その一部だけでなく全体を取り下げてください。その変更が触れたほかのファイル（上に一緒に記載されています）でも、自動的に結合された箇所を含めて元に戻し、それに依存するものが何も残らないようにしてください。また、どのファイルで元に戻したかを教えてください。',
      )
    : '';
  return {
    text: context.t(
      `A new official version of this app (${v}) is being combined with the changes I made to it. Most files are already combined; these ones are not:

${files}

${changes}Finish combining them: keep BOTH the new version's changes and mine, and remove every conflict marker. When the two truly cannot both be kept, keep the new version's and tell me which of my changes I need to ask for again.${parts} Do not change the app version. Give me a short summary when you are done.`,
      `Une nouvelle version officielle de cette application (${v}) est en train d'être combinée avec les changements que j'y ai faits. La plupart des fichiers sont déjà combinés ; ceux-ci ne le sont pas :

${files}

${changes}Termine de les combiner : garde À LA FOIS les changements de la nouvelle version et les miens, et retire tous les marqueurs de conflit. Quand les deux ne peuvent vraiment pas être gardés, garde ceux de la nouvelle version et dis-moi lesquels de mes changements je dois redemander.${parts} Ne change pas la version de l'application. Donne-moi un bref résumé une fois terminé.`,
      `Eine neue offizielle Version dieser App (${v}) wird mit den Änderungen zusammengeführt, die ich daran vorgenommen habe. Die meisten Dateien sind bereits zusammengeführt, diese hier nicht:

${files}

${changes}Schließe das Zusammenführen ab: Behalte SOWOHL die Änderungen der neuen Version als auch meine und entferne alle Konfliktmarker. Wenn sich wirklich nicht beide behalten lassen, behalte die der neuen Version und sag mir, welche meiner Änderungen ich erneut anfordern muss.${parts} Ändere die App-Version nicht. Gib mir eine kurze Zusammenfassung, wenn du fertig bist.`,
      `Se está combinando una nueva versión oficial de esta app (${v}) con los cambios que le hice. La mayoría de los archivos ya están combinados; estos no:

${files}

${changes}Termina de combinarlos: conserva TANTO los cambios de la nueva versión como los míos, y quita todos los marcadores de conflicto. Cuando de verdad no se puedan conservar los dos, conserva los de la nueva versión y dime cuáles de mis cambios tengo que volver a pedir.${parts} No cambies la versión de la app. Dame un breve resumen cuando termines.`,
      `このアプリの新しい公式バージョン（${v}）を、私が加えた変更と結合しています。ほとんどのファイルはすでに結合済みですが、次のファイルはまだです：

${files}

${changes}結合を完了してください。新しいバージョンの変更と私の変更の「両方」を残し、コンフリクトマーカーをすべて削除してください。どうしても両方を残せない場合は、新しいバージョンのほうを残し、私の変更のうちどれをもう一度依頼する必要があるかを教えてください。${parts}アプリのバージョンは変更しないでください。終わったら短い要約を伝えてください。`,
    ),
    title: context.t(
      `Update to version ${v} (your changes kept)`,
      `Mise à jour vers la version ${v} (vos modifications gardées)`,
      `Update auf Version ${v} (deine Änderungen bleiben erhalten)`,
      `Actualizar a la versión ${v} (se conservan tus cambios)`,
      `バージョン${v}に更新（変更は保持）`,
    ),
  };
}
