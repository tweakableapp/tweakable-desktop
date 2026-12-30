// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import commentRules from './eslint.comment-rules.mjs';
import i18nRules from './eslint.i18n-rules.mjs';

// The recommended JS + TypeScript rules, with prettier last so formatting is
// left to Prettier. Types are checked separately (npm run typecheck: `tsc
// --noEmit`, and svelte-check for the assistant window's Svelte components,
// which ESLint does not cover here).
export default tseslint.config(
  // Build output, generated files and third-party copies - not our source.
  {
    ignores: [
      'dist/**',
      // electron-builder + Kit builder output.
      'release/**',
      // build-windows-kit.mjs's staging copy of the starter app (it has its own
      // ESLint config).
      '.kit-staging-win/**',
      'node_modules/**',
      'shell/assistant.bundle.js',
      // The assistant window's Svelte components: svelte-check covers them.
      '**/*.svelte',
      // The native payloads: prebuilt binaries, their sources, and two plain
      // CommonJS preloads the bundled node `--require`s (shipped as they are,
      // require() on purpose).
      'native/**',
      // tools/verify-win-cage/build.mjs's output (a self-contained copy with
      // its own node + npm tree).
      'tools/verify-win-cage/_bundle/**',
      // Minimal Electron apps the end-to-end specs launch (CommonJS, like a
      // real app's electron/main.cjs).
      'test/e2e/fixtures/**',
      // Playwright output (screenshots / traces), regenerated each run.
      'test/e2e/artifacts/**',
      'test-results/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      'prefer-const': 'error',
      // Explicit `any` is allowed (an escape hatch for annotations): the safety
      // that matters here is unhandled promises, not banning `any`.
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    // Type-aware linting of the main process: unhandled ("floating") promises
    // are a real hazard in this async-heavy code. Needs the TypeScript project
    // service, so it covers what tsconfig.json includes.
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },
  {
    // The license and splash windows' plain browser scripts (shell/license.js,
    // shell/splash.js).
    files: ['shell/**/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: { ...globals.browser },
    },
  },
  {
    // The assistant window's TypeScript modules (its .svelte files:
    // svelte-check). Browser globals: this code runs in the renderer, not in
    // Node.
    files: ['shell/src/**/*.ts'],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
  prettier,
  // How comments are written (after prettier, which turns max-len off).
  ...commentRules,
  // The translated labels: a plain text in every language.
  ...i18nRules({ langs: ['en', 'fr', 'de', 'es', 'ja'] }),
);
