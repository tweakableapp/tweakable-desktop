//==============================================================================
// eslint.i18n-rules.mjs - the translated labels, the same in the core and in
// every app (this file is identical in each). A label is written with one text
// per language, in the order of `langs`: context.t('Settings', 'Paramètres',
// 'Einstellungen', 'Ajustes', '設定'), or t(...) / tt(lang, ...) /
// translate(lang, ...); a value is inline, `${n}`, each language with its own
// logic. The rule `i18n/labels` reports:
//   - a label that lacks a language;
//   - a translation whose inline values do not use a variable the English's
//     use (a helper of its own is fine);
//   - a label that is not a text (a variable, a call): a wrapper passing
//     its own parameters on, `(en, fr, de, es, ja) => context.t(en, fr, de,
//     es, ja)`, is fine; so is a label table's item, t(color.en, color.fr,
//     color.de, color.es, color.ja): the table's `{ en: 'Red', fr: 'Rouge', de:
//     'Rot', es: 'Rojo', ja: '赤' }` texts are the labels, checked like a
//     call's;
//   - a {name} slot (markup cut by labelParts) a translation lacks or adds
//     to the English's;
//   - an argument after the texts: a value goes inline in each text, never
//     in a separate argument.
// Use it in eslint.config.mjs: ...i18nRules({ langs: ['en', 'fr', 'de', 'es',
// 'ja'] }).
//==============================================================================

/**
 * The translation functions and where their English label is: t(en, ...), the
 * others take the language first.
 */
const CALLS = { t: 0, tt: 1, translate: 1 };
const PLACEHOLDER = /\{(\w+)\}/g;

/**
 * The languages every label has when the config does not say.
 */
const DEFAULT_LANGS = ['en', 'fr', 'de', 'es', 'ja'];

/**
 * The language names the messages use; another code is shown as is.
 */
const NAMES = Object.fromEntries([
  ['en', 'English'],
  ['fr', 'French'],
  ['de', 'German'],
  ['es', 'Spanish'],
  ['ja', 'Japanese'],
]);

function placeholders(text) {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]))];
}

function calleeName(node) {
  const c = node.callee;
  if (c.type === 'Identifier') return c.name;
  if (c.type === 'MemberExpression' && !c.computed && c.property.type === 'Identifier') {
    return c.property.name;
  }
  return null;
}

/**
 * What a label argument is: { text } (a plain text), { values } (a text with
 * inline values: their expressions) or { dynamic: true, name } (name = its
 * identifier when it is one).
 */
function labelOf(node) {
  if (node.type === 'Literal' && typeof node.value === 'string') return { text: node.value };
  if (node.type === 'TemplateLiteral') {
    if (node.expressions.length === 0) return { text: node.quasis[0].value.cooked ?? '' };
    return { values: node.expressions };
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const l = labelOf(node.left);
    const r = labelOf(node.right);
    if (l.text !== undefined && r.text !== undefined) return { text: l.text + r.text };
    const isText = (x) => x.text !== undefined || x.values;
    if (isText(l) || isText(r)) {
      // A text with a value glued on: the value's expression.
      const part = (x, n) => (x.text !== undefined ? [] : (x.values ?? [n]));
      return { values: [...part(l, node.left), ...part(r, node.right)] };
    }
  }
  return { dynamic: true, name: node.type === 'Identifier' ? node.name : null };
}

/**
 * The variables an inline value uses (`n > 1 ? 's' : ''` -> n, `dir.path` ->
 * dir).
 */
function variablesOf(exprs) {
  const names = new Set();
  const visit = (n, parent, key) => {
    if (!n || typeof n.type !== 'string') return;
    if (n.type === 'Identifier') {
      const isProp =
        (parent?.type === 'MemberExpression' && key === 'property' && !parent.computed) ||
        (parent?.type === 'Property' && key === 'key' && !parent.computed);
      if (!isProp && n.name !== 'undefined') names.add(n.name);
      return;
    }
    for (const [k, v] of Object.entries(n)) {
      if (k === 'parent' || k === 'loc' || k === 'range') continue;
      if (Array.isArray(v)) for (const c of v) visit(c, n, k);
      else if (v && typeof v === 'object') visit(v, n, k);
    }
  };
  for (const e of exprs) visit(e, null, null);
  return [...names].sort();
}

/**
 * Whether the label nodes are `x.en`, `x.fr`, ... of the same `x` (a label
 * table's item), one per language of `langs`.
 */
function isTablePair(nodes, langs) {
  const src = (n) =>
    JSON.stringify(n, (k, v) =>
      ['range', 'loc', 'start', 'end', 'parent'].includes(k) ? undefined : v,
    );
  let object = null;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (
      n.type !== 'MemberExpression' ||
      n.computed ||
      n.property.type !== 'Identifier' ||
      n.property.name !== langs[i]
    ) {
      return false;
    }
    const o = src(n.object);
    if (object !== null && o !== object) return false;
    object = o;
  }
  return true;
}

const labelsRule = {
  meta: {
    type: 'problem',
    docs: { description: 'Translated labels have a plain text in every language' },
    schema: [
      {
        type: 'object',
        properties: { langs: { type: 'array', items: { type: 'string' }, minItems: 2 } },
        additionalProperties: false,
      },
    ],
    messages: {
      missing: 'This label has no {{langs}} text.',
      variable: 'The {{lang}} text of this label does not use {{name}}, which the {{base}} does.',
      dynamic:
        'This label is not a text, so its languages cannot be checked: write the text itself in the call.',
      argument:
        'A label takes one text per language and nothing else: write the value inline in each text (`${n}`).',
      lacks: 'The {{lang}} text of this label lacks {{name}}.',
      extra: 'The {{lang}} text of this label has {{name}}, which the {{base}} does not.',
    },
  },
  create(context) {
    const langs = context.options[0]?.langs ?? DEFAULT_LANGS;
    const nameOf = (code) => NAMES[code] ?? code;
    const names = (codes) => codes.map(nameOf).join(', ');
    // The first language (English): what every translation is checked
    // against.
    const base = nameOf(langs[0]);

    // The placeholders of the plain texts: every translation has the first
    // text's, and no other.
    const checkPlaceholders = (texts, node) => {
      const first = placeholders(texts[0]);
      for (let i = 1; i < texts.length; i++) {
        const lang = nameOf(langs[i]);
        const has = placeholders(texts[i]);
        for (const p of first) {
          if (!has.includes(p)) {
            context.report({ node, messageId: 'lacks', data: { lang, name: `{${p}}` } });
          }
        }
        for (const p of has) {
          if (!first.includes(p)) {
            context.report({ node, messageId: 'extra', data: { lang, name: `{${p}}`, base } });
          }
        }
      }
    };

    // Each label must be a text (plain or with inline values); the labels
    // when all are, else null.
    const textLabels = (nodes) => {
      let ok = true;
      const labels = [];
      for (const at of nodes) {
        const label = labelOf(at);
        if (label.dynamic) {
          context.report({ node: at, messageId: 'dynamic' });
          ok = false;
        }
        labels.push(label);
      }
      return ok ? labels : null;
    };

    // Inline values: each language its own logic, over every variable of the
    // English's. Plain texts: their {name} placeholders.
    const checkLabels = (labels, node) => {
      const enVars = labels[0].values ? variablesOf(labels[0].values) : [];
      for (let i = 1; i < labels.length; i++) {
        const has = labels[i].values ? variablesOf(labels[i].values) : [];
        for (const name of enVars) {
          if (!has.includes(name)) {
            const lang = nameOf(langs[i]);
            context.report({ node, messageId: 'variable', data: { lang, name, base } });
          }
        }
      }
      if (labels.some((l) => l.text === undefined)) return;
      checkPlaceholders(
        labels.map((l) => l.text),
        node,
      );
    };

    return {
      CallExpression(node) {
        const name = calleeName(node);
        if (!name || !Object.hasOwn(CALLS, name)) return;
        const first = CALLS[name];
        const args = node.arguments;
        if (args.length < first + 2) return;
        const nodes = args.slice(first, first + langs.length);
        for (const extra of args.slice(first + langs.length)) {
          context.report({ node: extra, messageId: 'argument' });
        }
        // A wrapper passing its own parameters on.
        if (nodes.every((n) => n.type === 'Identifier')) return;
        if (nodes.length < langs.length) {
          const data = { langs: names(langs.slice(nodes.length)) };
          context.report({ node, messageId: 'missing', data });
          return;
        }
        if (isTablePair(nodes, langs)) return; // a label table's item (below)
        const labels = textLabels(nodes);
        if (labels) checkLabels(labels, nodes[0]);
      },
      // A label table's item: { id: 'red', en: 'Red', fr: 'Rouge', de: 'Rot',
      // es: 'Rojo', ja: '赤' }, shown with t(item.en, item.fr, item.de,
      // item.es, item.ja) - its texts are the labels. An object is one when
      // its first language's key is a text and it has another language's key.
      ObjectExpression(node) {
        const props = {};
        for (const p of node.properties) {
          if (p.type !== 'Property' || p.computed) continue;
          const key = p.key.type === 'Identifier' ? p.key.name : p.key.value;
          if (langs.includes(key)) props[key] = p.value;
        }
        const first = props[langs[0]];
        if (!first || labelOf(first).dynamic) return;
        if (!langs.slice(1).some((l) => props[l])) return;
        const lacking = langs.filter((l) => !props[l]);
        if (lacking.length) {
          context.report({ node, messageId: 'missing', data: { langs: names(lacking) } });
          return;
        }
        const labels = textLabels(langs.map((l) => props[l]));
        if (labels) checkLabels(labels, first, null);
      },
    };
  },
};

/**
 * The ESLint config: `i18n/labels` on the sources (not on the tests, whose
 * labels are made up), every label in each language of `langs`.
 */
export default function i18nRules({ langs } = {}) {
  return [
    {
      files: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,svelte}'],
      ignores: [
        '**/*.test.*',
        '**/*.spec.*',
        '**/test/**',
        '**/tests/**',
        '**/e2e/**',
        '**/eslint.i18n-rules.mjs',
      ],
      plugins: { i18n: { rules: { labels: labelsRule } } },
      rules: { 'i18n/labels': ['error', langs ? { langs } : {}] },
    },
  ];
}
