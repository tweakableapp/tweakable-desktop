// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The one-time Windows permission the Claude Code terminal needs, worded once
// for Settings > AI, the terminal panel and ClaudeAdminDialog.svelte: Claude
// Code runs in the AppContainer sandbox, and its PowerShell can only enter the
// app folder when the sandbox may read the ATTRIBUTES of the folders above it
// (C:\Users needs an administrator, once per computer).
//==============================================================================

import type { Context } from './context.svelte';

export function claudeAdminExplanation(context: Context, folders: string[]): string {
  const list = folders.join(', ') || 'C:\\Users';
  return context.t(
    `On Windows, Claude Code runs in Tweakable's sandbox, and its PowerShell can only enter the app folder if the sandbox may see the folders above it (${list}). Allowing it adds one limited permission on those folders: the sandbox can see that they exist, but cannot list or read anything in them. Windows asks for an administrator's approval, once for this computer.`,
    `Sous Windows, Claude Code s'exécute dans le bac à sable de Tweakable, et son PowerShell ne peut entrer dans le dossier de l'application que si le bac à sable peut voir les dossiers au-dessus (${list}). L'autoriser ajoute une permission limitée sur ces dossiers : le bac à sable peut voir qu'ils existent, mais ne peut rien y lister ni y lire. Windows demande l'approbation d'un administrateur, une seule fois pour cet ordinateur.`,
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
      )
    : context.t(
        `The permission could not be given: ${res.error ?? ''}`,
        `La permission n'a pas pu être accordée : ${res.error ?? ''}`,
      );
}
