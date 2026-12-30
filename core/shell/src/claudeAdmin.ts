// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The one-time Windows permission the Claude Code terminal needs, worded once
// for Settings > AI, the terminal panel and ClaudeAdminDialog.svelte: Claude
// Code runs in the AppContainer sandbox, and its PowerShell can only enter the
// app folder when the sandbox may read the ATTRIBUTES of the folders above it
// (C:\Users needs an administrator, once per computer).
//==============================================================================

import { namesList } from '../../src/i18n';
import type { Context } from './context.svelte';

export function claudeAdminExplanation(context: Context, folders: string[]): string {
  const list = namesList(folders.length ? folders : ['C:\\Users']);
  return context.t(
    `On Windows, Claude Code runs in Tweakable's sandbox, and its PowerShell can only enter the app folder if the sandbox may see the folders above it (${list.comma}). Allowing it adds one limited permission on those folders: the sandbox can see that they exist, but cannot list or read anything in them. Windows asks for an administrator's approval, once for this computer.`,
    `Sous Windows, Claude Code s'exécute dans le bac à sable de Tweakable, et son PowerShell ne peut entrer dans le dossier de l'application que si le bac à sable peut voir les dossiers au-dessus (${list.comma}). L'autoriser ajoute une permission limitée sur ces dossiers : le bac à sable peut voir qu'ils existent, mais ne peut rien y lister ni y lire. Windows demande l'approbation d'un administrateur, une seule fois pour cet ordinateur.`,
    `Unter Windows läuft Claude Code in der Sandbox von Tweakable, und seine PowerShell kann den App-Ordner nur betreten, wenn die Sandbox die darüberliegenden Ordner sehen darf (${list.comma}). Wenn du es erlaubst, erhalten diese Ordner eine eingeschränkte Berechtigung: Die Sandbox kann sehen, dass sie existieren, aber nichts darin auflisten oder lesen. Windows fragt einmalig für diesen Computer nach der Zustimmung eines Administrators.`,
    `En Windows, Claude Code se ejecuta en el sandbox de Tweakable, y su PowerShell solo puede entrar en la carpeta de la app si el sandbox puede ver las carpetas superiores (${list.comma}). Permitirlo añade un permiso limitado en esas carpetas: el sandbox puede ver que existen, pero no puede listar ni leer nada en ellas. Windows pide la aprobación de un administrador, una sola vez para este equipo.`,
    `Windowsでは、Claude CodeはTweakableのサンドボックス内で動作し、そのPowerShellは、サンドボックスがアプリフォルダーの上位フォルダー（${list.ja}）を参照できる場合にのみアプリフォルダーに入れます。許可すると、それらのフォルダーに限定的な権限が1つ追加されます：サンドボックスはフォルダーが存在することはわかりますが、中身を一覧表示したり読み取ったりすることはできません。Windowsは、このコンピューターについて1回だけ管理者の承認を求めます。`,
  );
}

/**
 * The answer of a declined / failed grant, for the user.
 */
export function claudeAdminFailure(
  context: Context,
  res: { cancelled?: boolean; error?: string },
): string {
  return res.cancelled
    ? context.t(
        'Not allowed. The Claude Code terminal cannot start until this permission is given.',
        "Non autorisé. Le terminal Claude Code ne peut pas démarrer tant que cette permission n'est pas accordée.",
        'Nicht erlaubt. Das Claude-Code-Terminal kann erst starten, wenn diese Berechtigung erteilt ist.',
        'No permitido. La terminal de Claude Code no puede iniciarse hasta que se conceda este permiso.',
        '許可されていません。この権限が与えられるまで、Claude Codeのターミナルは起動できません。',
      )
    : context.t(
        `The permission could not be given: ${res.error ?? ''}`,
        `La permission n'a pas pu être accordée : ${res.error ?? ''}`,
        `Die Berechtigung konnte nicht erteilt werden: ${res.error ?? ''}`,
        `No se pudo conceder el permiso: ${res.error ?? ''}`,
        `権限を付与できませんでした：${res.error ?? ''}`,
      );
}
