// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// containment-text.ts - Settings > Containment's wording: the agent's
// confinement levels' names and why a folder can't be shared. Pure (the panel's
// Context comes in), so it is unit-tested.
//==============================================================================

import type {
  ContainmentLevelId,
  EgressInfo,
  EnforcementInfo,
  SharedFolderProblem,
} from '../../src/shell-bridge';
import type { Translate } from './context.svelte';

export function levelTitle(context: Translate, id: ContainmentLevelId): string {
  if (id === 'confined') return context.t('Confined', 'Confiné', 'Isoliert', 'Aislado', '隔離');
  if (id === 'extended') return context.t('Extended', 'Étendu', 'Erweitert', 'Ampliado', '拡張');
  return context.t('Unconfined', 'Non confiné', 'Nicht isoliert', 'Sin aislar', '隔離なし');
}

export function levelShort(context: Translate, id: ContainmentLevelId): string {
  if (id === 'confined')
    return context.t(
      'this app folder only',
      'ce dossier d’application seulement',
      'nur dieser App-Ordner',
      'solo la carpeta de esta app',
      'このアプリフォルダーのみ',
    );
  if (id === 'extended') {
    return context.t(
      'app folder + read-only folders you share',
      'dossier d’application + dossiers partagés en lecture seule',
      'App-Ordner + freigegebene schreibgeschützte Ordner',
      'carpeta de la app + carpetas de solo lectura que compartes',
      'アプリフォルダー + 共有する読み取り専用フォルダー',
    );
  }
  return context.t(
    'full machine access',
    'accès complet à la machine',
    'vollständiger Zugriff auf den Computer',
    'acceso total al equipo',
    'マシン全体へのアクセス',
  );
}

/**
 * The "Now enforced" status line: what the cage does on this machine, in the
 * assistant language.
 */
export function enforcementText(context: Translate, e: EnforcementInfo): string {
  const m = e.mechanism;
  if (e.state === 'unconfined') {
    return context.t(
      'No sandbox - the assistant would have full access to this machine.',
      'Aucun bac à sable - l’assistant aurait un accès complet à cette machine.',
      'Keine Sandbox - der Assistent hätte vollen Zugriff auf diesen Rechner.',
      'Sin sandbox - el asistente tendría acceso total a este equipo.',
      'サンドボックスなし：アシスタントはこのマシンにフルアクセスできます。',
    );
  }
  if (e.state === 'files-only') {
    const abi = e.abi ?? '?';
    const net = e.netAbi ?? '?';
    return context.t(
      `${m} confines files on this kernel but cannot confine network (needs ABI ${net} / Linux 6.7+; this kernel is ABI ${abi}). See Network below for how the assistant’s Run tool reaches the network here.`,
      `${m} confine les fichiers sur ce noyau mais ne peut pas confiner le réseau (il faut l’ABI ${net} / Linux 6.7+ ; ce noyau est en ABI ${abi}). Voir Réseau ci-dessous pour savoir comment l’outil Run de l’assistant accède au réseau ici.`,
      `${m} isoliert Dateien auf diesem Kernel, kann aber das Netzwerk nicht isolieren (benötigt ABI ${net} / Linux 6.7+; dieser Kernel hat ABI ${abi}). Unter „Netzwerk“ weiter unten steht, wie das Run-Werkzeug des Assistenten hier das Netzwerk erreicht.`,
      `${m} aísla los archivos en este kernel pero no puede aislar la red (necesita ABI ${net} / Linux 6.7+; este kernel es ABI ${abi}). Consulta Red más abajo para ver cómo llega a la red aquí la herramienta Run del asistente.`,
      `${m}はこのカーネルでファイルを隔離しますが、ネットワークは隔離できません（ABI ${net} / Linux 6.7以降が必要です。このカーネルはABI ${abi}です）。アシスタントのRunツールがここでどのようにネットワークにアクセスするかは、下の「ネットワーク」を参照してください。`,
    );
  }
  if (e.state === 'ok') {
    return context.t(
      `The ${m} cage is available on this machine. It confines the assistant’s Run tool, the terminal agents and the app copies the assistant runs.`,
      `La cage ${m} est disponible sur cette machine. Elle confine l’outil Run de l’assistant, les agents du terminal et les copies de l’application que l’assistant lance.`,
      `Der ${m}-Käfig ist auf diesem Rechner verfügbar. Er isoliert das Run-Werkzeug des Assistenten, die Terminal-Agenten und die App-Kopien, die der Assistent ausführt.`,
      `La jaula ${m} está disponible en este equipo. Aísla la herramienta Run del asistente, los agentes de terminal y las copias de la app que ejecuta el asistente.`,
      `このコンピューターでは${m}ケージを利用できます。アシスタントのRunツール、ターミナルエージェント、アシスタントが実行するアプリのコピーを隔離します。`,
    );
  }
  const problem = cageProblemText(context, e);
  return context.t(
    `Cage not available - ${problem} The assistant’s edit tools run path-gated in-process, so nothing runs unconfined.`,
    `Cage non disponible - ${problem} Les outils de modification de l’assistant restent limités aux chemins autorisés, donc rien ne s’exécute sans confinement.`,
    `Käfig nicht verfügbar - ${problem} Die Bearbeitungswerkzeuge des Assistenten laufen pfadbeschränkt im Prozess, daher läuft nichts ohne Isolierung.`,
    `Jaula no disponible - ${problem} Las herramientas de edición del asistente se ejecutan dentro del proceso con control de rutas, así que nada se ejecuta sin aislar.`,
    `ケージを使用できません：${problem}アシスタントの編集ツールはプロセス内でパスを制限して実行されるため、隔離なしで実行されるものはありません。`,
  );
}

/**
 * The line after the egress proxy's status (Settings > Containment > Network).
 */
export function egressNote(context: Translate, e: EgressInfo): string {
  if (!e.running) {
    return context.t(
      'The egress proxy is not running.',
      'Le proxy de sortie ne fonctionne pas.',
      'Der Egress-Proxy läuft nicht.',
      'El proxy de salida no está en ejecución.',
      '外部通信プロキシが実行されていません。',
    );
  }
  return e.unconfined
    ? context.t(
        'Unconfined: the sandboxed tools do not go through it - they have full network access.',
        'Non confiné : les outils confinés ne passent pas par lui - ils ont un accès complet au réseau.',
        'Nicht isoliert: Die Werkzeuge in der Sandbox laufen nicht darüber - sie haben vollen Netzwerkzugriff.',
        'Sin aislar: las herramientas del sandbox no pasan por ahí - tienen acceso total a la red.',
        '隔離なし：サンドボックス化されたツールはこれを経由せず、ネットワークにフルアクセスできます。',
      )
    : context.t(
        'It is the only way to the web for the assistant’s sandboxed tools.',
        'C’est le seul accès au web des outils confinés de l’assistant.',
        'Er ist der einzige Weg ins Web für die Sandbox-Werkzeuge des Assistenten.',
        'Es la única vía a la web para las herramientas del asistente dentro del sandbox.',
        'サンドボックス内のアシスタントのツールがWebにアクセスする唯一の経路です。',
      );
}

/**
 * Why there is no cage on this machine (the 'unavailable' status).
 */
function cageProblemText(context: Translate, e: EnforcementInfo): string {
  switch (e.problem) {
    case 'no-cage-os':
      return context.t(
        'there is no cage for this operating system.',
        'il n’y a pas de cage pour ce système d’exploitation.',
        'für dieses Betriebssystem gibt es keinen Käfig.',
        'no hay jaula para este sistema operativo.',
        'このOSにはケージがありません。',
      );
    case 'no-prebuilt-arch':
      return context.t(
        'there is no sandbox helper for this processor architecture.',
        'il n’y a pas d’outil de bac à sable pour cette architecture de processeur.',
        'für diese Prozessorarchitektur gibt es kein Sandbox-Hilfsprogramm.',
        'no hay auxiliar de sandbox para esta arquitectura de procesador.',
        'このプロセッサーアーキテクチャにはサンドボックスヘルパーがありません。',
      );
    case 'helper-not-built':
      return context.t(
        `the ${e.mechanism} helper is missing from this installation.`,
        `l’outil ${e.mechanism} est absent de cette installation.`,
        `das Hilfsprogramm ${e.mechanism} fehlt in dieser Installation.`,
        `falta el auxiliar ${e.mechanism} en esta instalación.`,
        `このインストールには${e.mechanism}ヘルパーがありません。`,
      );
    case 'kernel-unsupported':
      return context.t(
        'Landlock is not available in this kernel.',
        'Landlock n’est pas disponible dans ce noyau.',
        'Landlock ist in diesem Kernel nicht verfügbar.',
        'Landlock no está disponible en este kernel.',
        'このカーネルではLandlockを利用できません。',
      );
    case 'sandbox-exec-missing':
      return context.t(
        'macOS sandbox-exec is missing.',
        'l’outil sandbox-exec de macOS est absent.',
        'sandbox-exec von macOS fehlt.',
        'falta sandbox-exec de macOS.',
        'macOSのsandbox-execがありません。',
      );
    case 'appcontainer-failed':
      return context.t(
        'AppContainer could not be created on this system.',
        'AppContainer n’a pas pu être créé sur ce système.',
        'AppContainer konnte auf diesem System nicht erstellt werden.',
        'No se pudo crear AppContainer en este sistema.',
        'このシステムではAppContainerを作成できませんでした。',
      );
    default:
      return '';
  }
}

/**
 * Why a folder can't be shared (Extended's read-only shared folders), in the
 * assistant language.
 */
export function folderProblemText(context: Translate, pr: SharedFolderProblem): string {
  if (pr.reason === 'missing') {
    return context.t(
      'This folder can’t be found right now (moved, deleted, or on a drive that isn’t connected) - it is skipped until it is back.',
      'Ce dossier est introuvable pour le moment (déplacé, supprimé, ou sur un disque non connecté) - il est ignoré jusqu’à son retour.',
      'Dieser Ordner wird gerade nicht gefunden (verschoben, gelöscht oder auf einem nicht verbundenen Laufwerk) - er wird übersprungen, bis er wieder da ist.',
      'No se encuentra esta carpeta en este momento (se movió, se eliminó o está en una unidad que no está conectada) - se omite hasta que vuelva a estar disponible.',
      '現在このフォルダーが見つかりません（移動または削除されたか、接続されていないドライブ上にあります）：見つかるまでスキップされます。',
    );
  }
  if (pr.reason === 'not-absolute') {
    return context.t(
      'Choose a full folder path.',
      'Choisissez un chemin de dossier complet.',
      'Wähle einen vollständigen Ordnerpfad.',
      'Elige una ruta de carpeta completa.',
      'フォルダーの完全なパスを選んでください。',
    );
  }
  if (pr.reason === 'data-dump') {
    return context.t(
      'This folder holds a copy of an app’s data (a tweakable-data folder, written by “Commit the data too”). It can’t be shared: the assistant has no access to your data, and could read it there - choose another folder.',
      'Ce dossier contient une copie des données d’une application (un dossier tweakable-data, écrit par « Valider aussi les données »). Il ne peut pas être partagé : l’assistant n’a pas accès à vos données, et pourrait les y lire - choisissez un autre dossier.',
      'Dieser Ordner enthält eine Kopie der Daten einer App (einen tweakable-data-Ordner, geschrieben von „Auch die Daten committen“). Er kann nicht freigegeben werden: Der Assistent hat keinen Zugriff auf deine Daten und könnte sie dort lesen - wähle einen anderen Ordner.',
      'Esta carpeta contiene una copia de los datos de una app (una carpeta tweakable-data, escrita por “Hacer commit también de los datos”). No se puede compartir: el asistente no tiene acceso a tus datos y podría leerlos ahí - elige otra carpeta.',
      'このフォルダーにはアプリのデータのコピー（「データもコミット」で書き込まれたtweakable-dataフォルダー）が含まれています。共有はできません：アシスタントはデータにアクセスできませんが、ここでは読めてしまいます。別のフォルダーを選んでください。',
    );
  }
  if (pr.reason === 'whole-drive') {
    return context.t(
      'A whole drive can’t be shared - choose a specific folder.',
      'Un disque entier ne peut pas être partagé - choisissez un dossier précis.',
      'Ein ganzes Laufwerk kann nicht freigegeben werden - wähle einen bestimmten Ordner.',
      'No se puede compartir una unidad entera - elige una carpeta concreta.',
      'ドライブ全体は共有できません。特定のフォルダーを選んでください。',
    );
  }
  if (pr.reason === 'same') {
    return pr.what === 'private-data'
      ? context.t(
          'This is Tweakable’s private data folder, which can’t be shared - choose another folder.',
          'Ce dossier est celui des données privées de Tweakable, qui ne peut pas être partagé - choisissez un autre dossier.',
          'Das ist der private Datenordner von Tweakable, der nicht freigegeben werden kann - wähle einen anderen Ordner.',
          'Esta es la carpeta de datos privados de Tweakable, que no se puede compartir - elige otra carpeta.',
          'これはTweakableの非公開データフォルダーで、共有できません：別のフォルダーを選んでください。',
        )
      : pr.what === 'installed-apps'
        ? context.t(
            'This is the folder of your installed apps, which can’t be shared - choose another folder.',
            'Ce dossier est celui de vos applications installées, qui ne peut pas être partagé - choisissez un autre dossier.',
            'Das ist der Ordner deiner installierten Apps, der nicht freigegeben werden kann - wähle einen anderen Ordner.',
            'Esta es la carpeta de tus apps instaladas, que no se puede compartir - elige otra carpeta.',
            'これはインストール済みアプリのフォルダーで、共有できません：別のフォルダーを選んでください。',
          )
        : pr.what === 'linked-folder'
          ? context.t(
              'This is an app’s version control folder (Settings > Version control). It can’t be shared: the assistant could read your version control credentials there.',
              'Ce dossier est le dossier de gestion de versions d’une application (Paramètres > Gestion de versions). Il ne peut pas être partagé : l’assistant pourrait y lire vos identifiants de gestion de versions.',
              'Das ist der Versionsverwaltungsordner einer App (Einstellungen > Versionsverwaltung). Er kann nicht freigegeben werden: Der Assistent könnte dort deine Zugangsdaten für die Versionsverwaltung lesen.',
              'Esta es la carpeta de control de versiones de una app (Ajustes > Control de versiones). No se puede compartir: el asistente podría leer ahí tus credenciales de control de versiones.',
              'これはアプリのバージョン管理フォルダー（設定 > バージョン管理）です。共有はできません：アシスタントがそこでバージョン管理の認証情報を読めてしまいます。',
            )
          : context.t(
              'This is this app’s own folder - the assistant already works in it. Choose another folder.',
              'Ce dossier est celui de cette application - l’assistant y travaille déjà. Choisissez un autre dossier.',
              'Das ist der eigene Ordner dieser App - der Assistent arbeitet bereits darin. Wähle einen anderen Ordner.',
              'Esta es la carpeta propia de esta app - el asistente ya trabaja en ella. Elige otra carpeta.',
              'これはこのアプリ自身のフォルダーです：アシスタントはすでにここで作業しています。別のフォルダーを選んでください。',
            );
  }
  const what =
    pr.what === 'private-data'
      ? context.t(
          'Tweakable’s private data',
          'les données privées de Tweakable',
          'die privaten Daten von Tweakable',
          'Datos privados de Tweakable',
          'Tweakableの非公開データ',
        )
      : pr.what === 'installed-apps'
        ? context.t(
            'your installed apps',
            'vos applications installées',
            'deine installierten Apps',
            'tus apps instaladas',
            'インストール済みのアプリ',
          )
        : pr.what === 'linked-folder'
          ? context.t(
              'an app’s version control folder',
              'le dossier de gestion de versions d’une application',
              'der Versionsverwaltungsordner einer App',
              'la carpeta de control de versiones de una app',
              'アプリのバージョン管理フォルダー',
            )
          : context.t('this app', 'cette application', 'diese App', 'esta app', 'このアプリ');
  return pr.reason === 'inside'
    ? context.t(
        `This folder is inside ${what}, which can’t be shared - choose another folder.`,
        `Ce dossier se trouve dans ${what}, qui ne peut pas être partagé - choisissez un autre dossier.`,
        `Dieser Ordner liegt in einem Ordner, der nicht freigegeben werden kann (${what}) - wähle einen anderen Ordner.`,
        `Esta carpeta está dentro de ${what}, que no se puede compartir - elige otra carpeta.`,
        `このフォルダーは${what}の中にあり、共有できません：別のフォルダーを選んでください。`,
      )
    : context.t(
        `This folder contains ${what}, which can’t be shared - choose a more specific folder.`,
        `Ce dossier contient ${what}, qui ne peut pas être partagé - choisissez un dossier plus précis.`,
        `Dieser Ordner enthält einen Ordner, der nicht freigegeben werden kann (${what}) - wähle einen spezifischeren Ordner.`,
        `Esta carpeta contiene ${what}, que no se puede compartir - elige una carpeta más específica.`,
        `このフォルダーには${what}が含まれており、共有できません：より限定したフォルダーを選んでください。`,
      );
}
