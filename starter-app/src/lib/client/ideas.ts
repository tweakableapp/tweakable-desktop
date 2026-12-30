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
    de: 'Füge Notizen ein Fälligkeitsdatum hinzu und sortiere die Liste danach.',
    es: 'Añade una fecha límite a las notas y ordena la lista por ella.',
    ja: 'メモに期日を追加し、リストを期日順に並べ替えてください。',
  },
  {
    id: 'recipe-book',
    en: 'Turn this app into a recipe book, with ingredients and steps.',
    fr: 'Transformez cette application en livre de recettes, avec ingrédients et étapes.',
    de: 'Verwandle diese App in ein Rezeptbuch, mit Zutaten und Schritten.',
    es: 'Convierte esta app en un libro de recetas, con ingredientes y pasos.',
    ja: 'このアプリを、材料と手順付きのレシピ帳にしてください。',
  },
  {
    id: 'green-theme',
    en: 'Use a dark green theme with rounded corners.',
    fr: 'Utilisez un thème vert foncé avec des coins arrondis.',
    de: 'Verwende ein dunkelgrünes Design mit abgerundeten Ecken.',
    es: 'Usa un tema verde oscuro con esquinas redondeadas.',
    ja: '角丸のダークグリーンのテーマを使ってください。',
  },
  {
    id: 'weekly-calendar',
    en: 'Show the notes on a weekly calendar in the bottom panel.',
    fr: 'Affichez les notes dans un calendrier de la semaine dans le panneau du bas.',
    de: 'Zeige die Notizen in einem Wochenkalender im unteren Bereich.',
    es: 'Muestra las notas en un calendario semanal en el panel inferior.',
    ja: '下部パネルの週間カレンダーにメモを表示します。',
  },
  {
    id: 'rename-app',
    en: "Rename this app to 'Note-taking app'.",
    fr: 'Renommez cette application en « Application de prise de notes ».',
    de: 'Benenne diese App in „Notizen-App“ um.',
    es: 'Cambia el nombre de esta app a “App de notas”.',
    ja: 'このアプリの名前を「メモアプリ」に変更してください。',
  },
  {
    id: 'remove-ideas',
    en: "Remove the 'Try asking the Assistant' tab.",
    fr: "Supprimez l'onglet « Essayez de demander à l'Assistant ».",
    de: 'Entferne den Tab „Den Assistenten fragen“.',
    es: 'Quita la pestaña “Intenta pedirle al asistente”.',
    ja: '「アシスタントに頼んでみましょう」タブを削除してください。',
  },
];

export type Idea = (typeof IDEAS)[number];
