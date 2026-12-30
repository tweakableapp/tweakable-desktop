import js from '@eslint/js';
import globals from 'globals';
import svelte from 'eslint-plugin-svelte';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';
import svelteConfig from './svelte.config.js';
import commentRules from './eslint.comment-rules.mjs';
import i18nRules from './eslint.i18n-rules.mjs';

// The app is a full-stack SvelteKit + Svelte 5 app in TypeScript (the `src/`
// sources are `.ts` and `<script lang="ts">`; only the build/runtime config
// files - svelte.config.js, vite.config.js - and the Electron main process
// under electron/ stay plain JS/CJS).
// Recommended JS rules + the Svelte plugin (svelte-eslint-parser for `.svelte`,
// handed the TypeScript parser for the `lang="ts"` blocks) +
// typescript-eslint's base (parser + plugin), with prettier last so formatting
// is left to Prettier. Server code (lib/server, routes/**/+server.ts) runs on
// Node; client code runs in the browser - so both global sets are enabled.
//
// no-floating-promises is TYPE-AWARE, so `.ts`/`.svelte` sources are linted
// with the TypeScript project service (projectService: true). Explicit `any` is
// allowed (an annotation escape hatch), so no-explicit-any is turned off - the
// safety that matters here is unhandled promises, not banning `any`.
export default tseslint.config(
  { ignores: ['node_modules/**', 'build/**', '.svelte-kit/**'] },
  js.configs.recommended,
  // Registers the @typescript-eslint plugin + the TS parser (no rules of its
  // own).
  tseslint.configs.base,
  ...svelte.configs.recommended,
  prettier,
  ...svelte.configs.prettier,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.browser, ...globals.node },
    },
    rules: {
      'prefer-const': 'error',
    },
  },
  {
    // Type-aware linting for the app's TypeScript + Svelte sources.
    files: ['**/*.ts', '**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
        extraFileExtensions: ['.svelte'],
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-explicit-any': 'off',
      // The core JS rule misfires on TypeScript-only constructs (param names
      // inside function TYPES, declaration-merging `interface`/`namespace` in
      // app.d.ts). TypeScript itself reports genuinely-unused values, so turn
      // the JS rule off for the typed sources - the same thing
      // typescript-eslint's own recommended config does.
      'no-unused-vars': 'off',
    },
  },
  {
    // Svelte components keep the svelte parser, handed the TS parser for
    // `<script lang="ts">`.
    files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser,
        svelteConfig,
      },
    },
  },
  {
    // The Playwright e2e specs (e2e/) and the test/build config files live
    // OUTSIDE src/, so they are not part of the svelte-kit TypeScript project.
    // Lint them WITHOUT the type-aware project service (which errors on
    // out-of-project files) - so the type-aware rule is off for them too. The
    // unit tests under src/**/*.test.ts stay fully type-aware (they ARE in the
    // project). Playwright + Node globals for these files.
    files: ['e2e/**/*.ts', 'playwright.config.ts', 'vitest.config.ts'],
    languageOptions: {
      parserOptions: { projectService: false, project: null },
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'off',
    },
  },
  // How comments are written (after prettier, which turns max-len off).
  ...commentRules,
  // The translated labels: a plain text in every language.
  ...i18nRules({ langs: ['en', 'fr', 'de', 'es', 'ja'] }),
);
