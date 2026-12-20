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
    );
  return terminal
    ? context.t(
        'until the terminal assistant is restarted',
        "jusqu'au redémarrage de l'assistant du terminal",
      )
    : context.t('until a new conversation', "jusqu'à une nouvelle conversation");
}

/**
 * The titlebar mark's explanation: why, then one line for each thing held
 * back and when it ends.
 */
export function guardTitle(context: Translate, state: OutsideGuardState): string {
  const until = untilText(context, state);
  const lines = [
    context.t(
      `The assistant has read text from outside (${outsideSources(context)}). Such text can be written to give it orders, so:`,
      `L'assistant a lu du texte venu de l'extérieur (${outsideSources(context)}). Un tel texte peut être écrit pour lui donner des ordres, alors :`,
    ),
  ];
  if (state.hotHeld)
    lines.push(
      context.t(
        '- its changes to the app wait for your review (until you apply or discard them);',
        "- ses changements à l'application attendent votre vérification (jusqu'à ce que vous les appliquiez ou les annuliez) ;",
      ),
    );
  if (state.changesHeld)
    lines.push(
      context.t(
        `- it asks you before it changes your data (${until});`,
        `- il vous demande avant de modifier vos données (${until}) ;`,
      ),
    );
  if (state.networkHeld)
    lines.push(
      context.t(
        `- "Allow all network requests" is paused: it only reaches the allowed hosts (${until}).`,
        `- « Autoriser toutes les requêtes réseau » est suspendu : il ne joint que les hôtes autorisés (${until}).`,
      ),
    );
  return lines.join('\n');
}

/**
 * The banner over changes that wait for the user although they chose
 * "Apply automatically".
 */
export function hotHeldText(context: Translate): { title: string; body: string } {
  return {
    title: context.t(
      'Changes wait for your review',
      'Des changements attendent votre vérification',
    ),
    body: context.t(
      `The assistant made them after reading text from outside (${outsideSources(context)}). Such text can be written to give it orders, so they are not applied automatically this time: review them, then apply or discard them.`,
      `L'assistant les a faits après avoir lu du texte venu de l'extérieur (${outsideSources(context)}). Un tel texte peut être écrit pour lui donner des ordres : ils ne sont donc pas appliqués automatiquement cette fois. Vérifiez-les, puis appliquez-les ou annulez-les.`,
    ),
  };
}

/**
 * In a change request's dialog: why it is asked although the user lets
 * changes run without asking.
 */
export function changeGuardedText(context: Translate): string {
  return context.t(
    `You let the assistant change your data without asking. This request waits for you all the same: the assistant has read text from outside in this conversation (${outsideSources(context)}), and such text can be written to give it orders. Check that this change is one you asked for.`,
    `Vous laissez l'assistant modifier vos données sans demander. Cette demande vous est tout de même soumise : l'assistant a lu du texte venu de l'extérieur dans cette conversation (${outsideSources(context)}), et un tel texte peut être écrit pour lui donner des ordres. Vérifiez que cette modification est bien celle que vous avez demandée.`,
  );
}

/**
 * Settings > Malleability, under "Apply automatically": what the mode costs,
 * and the one case where changes wait all the same.
 */
export function hotWarningText(context: Translate): string {
  return context.t(
    `Heads up: with automatic apply, code the assistant writes runs the moment it is written, with no review. One exception protects you: once the assistant has read text from outside in a conversation (${outsideSources(context)}) - text that can be written to give it orders - its changes wait for you to apply them. The assistant itself stays sandboxed (see Containment); this is about the app code it produces.`,
    `Attention : avec l'application automatique, le code que l'assistant écrit s'exécute dès qu'il est écrit, sans vérification. Une exception vous protège : dès que l'assistant a lu du texte venu de l'extérieur dans une conversation (${outsideSources(context)}) - un texte qui peut être écrit pour lui donner des ordres - ses changements attendent que vous les appliquiez. L'assistant lui-même reste dans le bac à sable (voir Confinement) ; il s'agit ici du code d'application qu'il produit.`,
  );
}

/**
 * Settings > Malleability, while the automatic mode is held.
 */
export function hotHeldNowText(context: Translate): string {
  return context.t(
    'Right now, changes wait for you: the assistant made some after reading text from outside. Automatic apply resumes once you have applied or discarded them.',
    "En ce moment, les changements vous attendent : l'assistant en a fait après avoir lu du texte venu de l'extérieur. L'application automatique reprend une fois que vous les avez appliqués ou annulés.",
  );
}

/**
 * Settings > Containment, after "Let it read and change without asking".
 */
export function changesGuardNote(context: Translate): string {
  return context.t(
    `One exception: once it has read text from outside in a conversation (${outsideSources(context)}), a change asks you first - such text can be written to give it orders. Rows of numbers and dates alone do not count.`,
    `Une exception : dès qu'il a lu du texte venu de l'extérieur dans une conversation (${outsideSources(context)}), une modification vous est d'abord soumise - un tel texte peut être écrit pour lui donner des ordres. Des lignes de nombres et de dates seules ne comptent pas.`,
  );
}

/**
 * Settings > Containment > Network, under "Allow all network requests".
 */
export function networkGuardNote(context: Translate, heldNow: boolean): string {
  const rule = context.t(
    'While the assistant holds some of your data (rows it read, a test copy run on your data, a screenshot of the app), this is paused, so that your data cannot be sent to any site: it then only reaches the allowed hosts.',
    "Tant que l'assistant détient une partie de vos données (des lignes qu'il a lues, une copie de test lancée sur vos données, une capture de l'application), ce réglage est suspendu, pour que vos données ne puissent pas être envoyées vers n'importe quel site : il ne joint alors que les hôtes autorisés.",
  );
  return heldNow ? `${context.t('Paused right now.', 'Suspendu en ce moment.')} ${rule}` : rule;
}
