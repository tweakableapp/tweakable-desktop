//==============================================================================
// eslint.comment-rules.mjs - how comments are written, the same in the core and
// in every app (this file is identical in each):
//   - a comment on something a developer can hover (a top-level declaration, a
//     class / interface / type / enum member, a property of a top-level object
//     constant) is a JSDoc block, so the editor shows it on every reference;
//     `//` stays the form inside functions and for section comments (a blank
//     line between the comment and the code);
//   - a JSDoc block is never on one line (`/** text */`), except a lone type
//     tag (`/** @type {...} */`);
//   - a comment line is at most 80 characters, a code line at most 100 (the
//     code is Prettier's; a comment at the end of a code line counts as code;
//     a Svelte file's markup - SVG paths, long text - is not checked);
//   - a function declaration (with its comment) has a blank line above it,
//     unless it opens its block (blankLineBeforeFunction below).
// Spread it LAST in eslint.config.mjs: eslint-config-prettier turns max-len
// off.
//==============================================================================

import stylistic from '@stylistic/eslint-plugin';
import jsdoc from 'eslint-plugin-jsdoc';

/**
 * Where a module's own declarations sit: the top level (a Svelte component's
 * `<script>` included), an `export`, a `declare module` / `namespace` block.
 */
const TOP = [
  'Program',
  'Program > ExportNamedDeclaration',
  'Program > ExportDefaultDeclaration',
  'SvelteScriptElement',
  'SvelteScriptElement > ExportNamedDeclaration',
  'TSModuleBlock',
  'TSModuleBlock > ExportNamedDeclaration',
];
const DECLARATIONS = [
  'FunctionDeclaration',
  'TSDeclareFunction',
  'ClassDeclaration',
  'VariableDeclaration',
  'TSInterfaceDeclaration',
  'TSTypeAliasDeclaration',
  'TSEnumDeclaration',
  'TSModuleDeclaration',
];
/**
 * Members, outside function bodies (a local class or type stays free).
 */
const MEMBERS = [
  'ClassBody:not(:function *) > PropertyDefinition',
  'ClassBody:not(:function *) > MethodDefinition',
  'ClassBody:not(:function *) > TSAbstractMethodDefinition',
  'ClassBody:not(:function *) > TSIndexSignature',
  'TSInterfaceBody:not(:function *) > TSPropertySignature',
  'TSInterfaceBody:not(:function *) > TSMethodSignature',
  'TSTypeLiteral:not(:function *) > TSPropertySignature',
  'TSTypeLiteral:not(:function *) > TSMethodSignature',
  'TSEnumMember',
];
const TOP_VARIABLES = [
  'Program > VariableDeclaration > VariableDeclarator',
  'Program > ExportNamedDeclaration > VariableDeclaration > VariableDeclarator',
  'SvelteScriptElement > VariableDeclaration > VariableDeclarator',
];
/**
 * The properties of a top-level object constant (and of its nested objects).
 */
const OBJECT_PROPERTIES = TOP_VARIABLES.flatMap((v) => [
  `${v} > ObjectExpression > Property`,
  `${v} > TSAsExpression > ObjectExpression > Property`,
  `${v} > TSSatisfiesExpression > ObjectExpression > Property`,
  `${v} > ObjectExpression > Property > ObjectExpression > Property`,
]);

const BEFORE = [
  ...TOP.flatMap((t) => DECLARATIONS.map((d) => `${t} > ${d}`)),
  ...MEMBERS,
  ...OBJECT_PROPERTIES,
];
/**
 * A comment at the end of the line: the members, the properties and the
 * top-level variables. `:matches()` keeps each selector distinct from its
 * BEFORE twin (the same selector in both lists registers one handler only).
 */
const AFTER = [
  ...MEMBERS,
  ...OBJECT_PROPERTIES,
  ...TOP.map((t) => `${t} > VariableDeclaration`),
].map((s) => `:matches(${s})`);

const MAX_LEN = {
  code: 100,
  comments: 80,
  tabWidth: 2,
  ignoreUrls: true,
  ignoreStrings: true,
  ignoreTemplateLiterals: true,
  ignoreRegExpLiterals: true,
  /**
   * A comment line holding one unbreakable word (a long path), or an example
   * command's quoted argument (`--request '...'`).
   */
  ignorePattern: "^\\s*(//|\\*)\\s*\\S+$|^\\s*//\\s+--[\\w-]+ '",
};

/**
 * A blank line above every function declaration (exported or not, in any block,
 * a Svelte component's `<script>` included), above its comment when it has one.
 * Not above the first statement of a block, nor between TypeScript overload
 * signatures and their implementation. (@stylistic's
 * padding-line-between-statements does not see a Svelte script's statements.)
 */
const blankLineBeforeFunction = {
  meta: {
    type: 'layout',
    fixable: 'whitespace',
    schema: [],
    messages: { missing: 'A blank line goes above a function (and above its comment).' },
  },
  create(context) {
    const source = context.sourceCode;
    const unwrap = (n) =>
      n.type === 'ExportNamedDeclaration' || n.type === 'ExportDefaultDeclaration'
        ? (n.declaration ?? n)
        : n;
    return {
      FunctionDeclaration(fn) {
        const stmt = fn.parent.type.startsWith('Export') ? fn.parent : fn;
        const parent = stmt.parent;
        const list = Array.isArray(parent?.body) ? parent.body : parent?.consequent;
        if (!Array.isArray(list)) return;
        const i = list.indexOf(stmt);
        if (i <= 0) return;
        const prev = list[i - 1];
        if (unwrap(prev).type === 'TSDeclareFunction') return;
        // The function's own comments: those below the previous statement.
        const own = source
          .getCommentsBefore(stmt)
          .filter((c) => c.loc.start.line > prev.loc.end.line);
        const top = own[0] ?? stmt;
        if (top.loc.start.line - prev.loc.end.line >= 2) return;
        context.report({
          node: fn,
          messageId: 'missing',
          fix: (fixer) => {
            const at = source.getIndexFromLoc({ line: top.loc.start.line, column: 0 });
            return fixer.insertTextBeforeRange([at, at], '\n');
          },
        });
      },
    };
  },
};

export default [
  {
    plugins: {
      jsdoc,
      '@stylistic': stylistic,
      local: { rules: { 'blank-line-before-function': blankLineBeforeFunction } },
    },
    rules: {
      'jsdoc/convert-to-jsdoc-comments': [
        'error',
        {
          contexts: BEFORE,
          contextsAfter: AFTER,
          contextsBeforeAndAfter: [],
          // Tool directives stay line comments (the plugin's list + Svelte's).
          allowedPrefixes: [
            '@ts-',
            '@license',
            '@license-end',
            'istanbul ',
            'c8 ',
            'v8 ',
            'eslint',
            'prettier-',
            'svelte-ignore',
          ],
          enforceJsdocLineStyle: 'multi',
        },
      ],
      'jsdoc/multiline-blocks': [
        'error',
        {
          noSingleLineBlocks: true,
          singleLineTags: ['type', 'satisfies', 'typedef', 'import', 'lends', 'template'],
        },
      ],
      '@stylistic/max-len': ['error', MAX_LEN],
      'local/blank-line-before-function': 'error',
    },
  },
  {
    // A Svelte file mixes markup into its lines: only its comment lines count.
    files: ['**/*.svelte'],
    rules: {
      '@stylistic/max-len': ['error', { ...MAX_LEN, code: Number.MAX_SAFE_INTEGER }],
    },
  },
];
