//==============================================================================
// openWith.ts - the words of Settings > Open with (AppSettings.svelte): how to
// open any file with this app, and how to make it the default for a file type,
// in the user's OS's own menu wording. Making an app the default is always the
// user's own step (no app can do it for them), so the section says how.
//==============================================================================

import type { Label } from '$lib/common/i18n';

/**
 * The request "Ask the Assistant for a new file type" pre-fills in the
 * Assistant (the user finishes it).
 */
export const ASK_FOR_FILE_TYPE: Label = {
  en: 'Make this app open these files from my file manager: ',
  fr: 'Faites en sorte que cette application ouvre ces fichiers depuis mon gestionnaire de fichiers : ',
  de: 'Sorge dafür, dass diese App diese Dateien aus meinem Dateimanager öffnet: ',
  es: 'Hacer que esta app abra estos archivos desde mi gestor de archivos: ',
  ja: 'ファイルマネージャーからこれらのファイルをこのアプリで開けるようにしてください：',
};

/**
 * How to open any other file with the app (`other`) and how to make it the
 * default for a file type (`makeDefault`). `platform` =
 * window.tweakable.platform (Node's process.platform); anything else gets
 * generic wording.
 */
export function openWithSteps(platform: string | undefined): {
  other: Label;
  makeDefault: Label;
} {
  if (platform === 'win32') {
    return {
      other: {
        en: 'Any other file still opens with it: right-click it > Open with > Choose another app > this app.',
        fr: 'Tout autre fichier s’ouvre quand même avec elle : clic droit dessus > Ouvrir avec > Choisir une autre application > cette application.',
        de: 'Jede andere Datei lässt sich trotzdem damit öffnen: Rechtsklick darauf > Öffnen mit > Andere App auswählen > diese App.',
        es: 'Cualquier otro archivo se sigue abriendo con ella: haz clic derecho en él > Abrir con > Elegir otra aplicación > esta app.',
        ja: 'ほかのファイルも引き続きこのアプリで開けます：右クリックして「プログラムから開く」>「別のプログラムを選択」>このアプリを選びます。',
      },
      makeDefault: {
        en: 'Right-click a file of that type > Open with > Choose another app > pick this app > Always.',
        fr: 'Clic droit sur un fichier de ce type > Ouvrir avec > Choisir une autre application > choisissez cette application > Toujours.',
        de: 'Rechtsklick auf eine Datei dieses Typs > Öffnen mit > Andere App auswählen > wähle diese App > Immer.',
        es: 'Haz clic derecho en un archivo de ese tipo > Abrir con > Elegir otra aplicación > elige esta app > Siempre.',
        ja: 'その種類のファイルを右クリックして「プログラムから開く」>「別のプログラムを選択」>このアプリを選び、「常に使う」を押します。',
      },
    };
  }
  if (platform === 'darwin') {
    return {
      other: {
        en: 'Any other file still opens with it: right-click it > Open With > Other… > this app.',
        fr: 'Tout autre fichier s’ouvre quand même avec elle : clic droit dessus > Ouvrir avec > Autre… > cette application.',
        de: 'Jede andere Datei lässt sich trotzdem damit öffnen: Rechtsklick darauf > Öffnen mit > Andere… > diese App.',
        es: 'Cualquier otro archivo se sigue abriendo con ella: haz clic derecho en él > Abrir con > Otra… > esta app.',
        ja: 'ほかのファイルも引き続きこのアプリで開けます：右クリックして「このアプリケーションで開く」>「その他…」>このアプリを選びます。',
      },
      makeDefault: {
        en: 'Select a file of that type > File > Get Info > Open with: pick this app > Change All…',
        fr: 'Sélectionnez un fichier de ce type > Fichier > Lire les informations > Ouvrir avec : choisissez cette application > Tout modifier…',
        de: 'Wähle eine Datei dieses Typs > Ablage > Informationen > Öffnen mit: wähle diese App > Alle ändern…',
        es: 'Selecciona un archivo de ese tipo > Archivo > Obtener información > Abrir con: elige esta app > Cambiar todo…',
        ja: 'その種類のファイルを選択して「ファイル」>「情報を見る」を開き、「このアプリケーションで開く」でこのアプリを選んで「すべてを変更…」を押します。',
      },
    };
  }
  if (platform === 'linux') {
    return {
      other: {
        en: 'Any other file still opens with it: right-click it > Open With > Other Application > this app.',
        fr: 'Tout autre fichier s’ouvre quand même avec elle : clic droit dessus > Ouvrir avec > Autre application > cette application.',
        de: 'Jede andere Datei lässt sich trotzdem damit öffnen: Rechtsklick darauf > Öffnen mit > Andere Anwendung > diese App.',
        es: 'Cualquier otro archivo se sigue abriendo con ella: haz clic derecho en él > Abrir con > Otra aplicación > esta app.',
        ja: 'ほかのファイルも引き続きこのアプリで開けます：右クリックして「アプリケーションで開く」>「他のアプリケーション」>このアプリを選びます。',
      },
      makeDefault: {
        en: 'Right-click a file of that type > Open With > Other Application > pick this app, and check “Remember application association” (KDE) or “Always use for this file type” (GNOME).',
        fr: 'Clic droit sur un fichier de ce type > Ouvrir avec > Autre application > choisissez cette application, et cochez « Mémoriser l’association d’application » (KDE) ou « Toujours utiliser pour ce type de fichier » (GNOME).',
        de: 'Rechtsklick auf eine Datei dieses Typs > Öffnen mit > Andere Anwendung > wähle diese App und aktiviere „Anwendungszuordnung merken“ (KDE) oder „Immer für diesen Dateityp verwenden“ (GNOME).',
        es: 'Haz clic derecho en un archivo de ese tipo > Abrir con > Otra aplicación > elige esta app, y marca “Recordar la asociación de la aplicación” (KDE) o “Usar siempre para este tipo de archivo” (GNOME).',
        ja: 'その種類のファイルを右クリックして「アプリケーションで開く」>「他のアプリケーション」>このアプリを選び、「アプリケーションの関連付けを記憶する」（KDE）または「このファイルの種類に常に使用する」（GNOME）にチェックを入れます。',
      },
    };
  }
  return {
    other: {
      en: 'Any other file still opens with it: use your file manager’s “Open with” and pick this app.',
      fr: 'Tout autre fichier s’ouvre quand même avec elle : utilisez « Ouvrir avec » dans votre gestionnaire de fichiers et choisissez cette application.',
      de: 'Jede andere Datei lässt sich trotzdem damit öffnen: Nutze „Öffnen mit“ deines Dateimanagers und wähle diese App.',
      es: 'Cualquier otro archivo se sigue abriendo con ella: usa “Abrir con” de tu gestor de archivos y elige esta app.',
      ja: 'ほかのファイルも引き続きこのアプリで開けます：ファイルマネージャーの「プログラムから開く」でこのアプリを選んでください。',
    },
    makeDefault: {
      en: 'In your file manager, open a file of that type with this app and choose to always use it.',
      fr: 'Dans votre gestionnaire de fichiers, ouvrez un fichier de ce type avec cette application et choisissez de toujours l’utiliser.',
      de: 'Öffne in deinem Dateimanager eine Datei dieses Typs mit dieser App und lege fest, dass sie immer verwendet wird.',
      es: 'En tu gestor de archivos, abre un archivo de ese tipo con esta app y elige usarla siempre.',
      ja: 'ファイルマネージャーで、その種類のファイルをこのアプリで開き、常にこのアプリを使うよう選択してください。',
    },
  };
}
