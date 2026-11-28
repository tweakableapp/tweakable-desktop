//==============================================================================
// ideas.ts - the example requests shown in the "Try asking the Assistant" tab
// (AskIdeas.svelte).
// Reword, add or remove ideas freely to fit what the app has become.
//==============================================================================

export const IDEAS = [
  {
    id: 'due-date',
    en: 'Add a due date to notes and sort the list by it.',
    fr: "Ajoutez une date d'échéance aux notes et triez la liste selon cette date.",
  },
  {
    id: 'recipe-book',
    en: 'Turn this app into a recipe book, with ingredients and steps.',
    fr: 'Transformez cette application en livre de recettes, avec ingrédients et étapes.',
  },
  {
    id: 'green-theme',
    en: 'Use a dark green theme with rounded corners.',
    fr: 'Utilisez un thème vert foncé avec des coins arrondis.',
  },
  {
    id: 'weekly-calendar',
    en: 'Show the notes on a weekly calendar in the bottom panel.',
    fr: 'Affichez les notes dans un calendrier de la semaine dans le panneau du bas.',
  },
  {
    id: 'rename-app',
    en: "Rename this app to 'Note-taking app'.",
    fr: 'Renommez cette application en « Application de prise de notes ».',
  },
  {
    id: 'remove-ideas',
    en: "Remove the 'Try asking the Assistant' tab.",
    fr: "Supprimez l'onglet « Essayez de demander à l'Assistant ».",
  },
];

export type Idea = (typeof IDEAS)[number];
