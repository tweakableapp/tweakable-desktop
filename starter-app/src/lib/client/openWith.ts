//==============================================================================
// openWith.ts - the words of Settings > Open with (AppSettings.svelte): how to
// open any file with this app, and how to make it the default for a file type,
// in the user's OS's own menu wording. Making an app the default is always the
// user's own step (no app can do it for them), so the section says how.
//==============================================================================

type Text = { en: string; fr: string };

/**
 * The request "Ask the Assistant for a new file type" pre-fills in the
 * Assistant (the user finishes it).
 */
export const ASK_FOR_FILE_TYPE: Text = {
  en: 'Make this app open these files from my file manager: ',
  fr: 'Faites en sorte que cette application ouvre ces fichiers depuis mon gestionnaire de fichiers : ',
};

/**
 * `platform` = window.tweakable.platform (Node's process.platform); anything
 * else gets generic wording.
 */
export function openWithSteps(platform: string | undefined): { other: Text; makeDefault: Text } {
  if (platform === 'win32') {
    return {
      other: {
        en: 'right-click it > Open with > Choose another app > this app.',
        fr: 'clic droit dessus > Ouvrir avec > Choisir une autre application > cette application.',
      },
      makeDefault: {
        en: 'Right-click a file of that type > Open with > Choose another app > pick this app > Always.',
        fr: 'Clic droit sur un fichier de ce type > Ouvrir avec > Choisir une autre application > choisissez cette application > Toujours.',
      },
    };
  }
  if (platform === 'darwin') {
    return {
      other: {
        en: 'right-click it > Open With > Other… > this app.',
        fr: 'clic droit dessus > Ouvrir avec > Autre… > cette application.',
      },
      makeDefault: {
        en: 'Select a file of that type > File > Get Info > Open with: pick this app > Change All…',
        fr: 'Sélectionnez un fichier de ce type > Fichier > Lire les informations > Ouvrir avec : choisissez cette application > Tout modifier…',
      },
    };
  }
  if (platform === 'linux') {
    return {
      other: {
        en: 'right-click it > Open With > Other Application > this app.',
        fr: 'clic droit dessus > Ouvrir avec > Autre application > cette application.',
      },
      makeDefault: {
        en: 'Right-click a file of that type > Open With > Other Application > pick this app, and check “Remember application association” (KDE) or “Always use for this file type” (GNOME).',
        fr: 'Clic droit sur un fichier de ce type > Ouvrir avec > Autre application > choisissez cette application, et cochez « Mémoriser l’association d’application » (KDE) ou « Toujours utiliser pour ce type de fichier » (GNOME).',
      },
    };
  }
  return {
    other: {
      en: 'use your file manager’s “Open with” and pick this app.',
      fr: 'utilisez « Ouvrir avec » dans votre gestionnaire de fichiers et choisissez cette application.',
    },
    makeDefault: {
      en: 'In your file manager, open a file of that type with this app and choose to always use it.',
      fr: 'Dans votre gestionnaire de fichiers, ouvrez un fichier de ce type avec cette application et choisissez de toujours l’utiliser.',
    },
  };
}
