// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: every core source file starts with the license header
// (tools/license-headers.mjs), and the tool adds it the right way per file
// kind - after a shebang or a doctype, right above a `//====` banner, else
// followed by a blank line, never twice, a byte order mark kept at offset 0.
//==============================================================================

import assert from 'node:assert/strict';
import { test, path } from './helpers.ts';
import { missingHeaders, withHeader, hasHeader } from '../tools/license-headers.mjs';

const CORE = path.resolve(import.meta.dirname, '..');
const SPDX = 'SPDX-License-Identifier: LicenseRef-Tweakable';
const COPYRIGHT = 'Copyright (c) Tweakable - https://tweakable.app/license';

test('every core source file has the license header', () => {
  const missing = missingHeaders(CORE);
  assert.deepEqual(
    missing,
    [],
    `missing the license header (add it: node tools/license-headers.mjs --fix):\n${missing.join('\n')}`,
  );
});

test('a TypeScript file: the header right above its banner', () => {
  const src = '//====\n// x.ts - x.\n//====\n';
  const banner =
    '//==============================================================================\n';
  assert.equal(withHeader('x.ts', src), `// ${SPDX}\n// ${COPYRIGHT}\n\n${src}`);
  assert.equal(withHeader('x.ts', banner), `// ${SPDX}\n// ${COPYRIGHT}\n${banner}`);
});

test('a script with a shebang: the header after it', () => {
  const out = withHeader('x.sh', '#!/usr/bin/env bash\n# x.sh - x.\n');
  assert.equal(out, `#!/usr/bin/env bash\n# ${SPDX}\n# ${COPYRIGHT}\n\n# x.sh - x.\n`);
});

test('an HTML page: the header after the doctype; a stylesheet: block comments', () => {
  const html = withHeader('x.html', '<!doctype html>\n<html></html>\n');
  assert.equal(html, `<!doctype html>\n<!-- ${SPDX} -->\n<!-- ${COPYRIGHT} -->\n\n<html></html>\n`);
  const css = withHeader('x.css', 'a {}\n');
  assert.equal(css, `/* ${SPDX} */\n/* ${COPYRIGHT} */\n\na {}\n`);
});

test('a Svelte component: HTML comments above its <script>', () => {
  const out = withHeader('X.svelte', '<script lang="ts">\n</script>\n');
  assert.equal(out, `<!-- ${SPDX} -->\n<!-- ${COPYRIGHT} -->\n\n<script lang="ts">\n</script>\n`);
});

test('an older header is replaced, not stacked', () => {
  const old = '// SPDX-License-Identifier: LicenseRef-Old\n// Copyright (c) Someone\n//====\n';
  assert.equal(withHeader('x.ts', old), `// ${SPDX}\n// ${COPYRIGHT}\n//====\n`);
});

test('the header is added once', () => {
  const once = withHeader('x.mjs', 'export {};\n');
  assert.ok(hasHeader('x.mjs', once));
  assert.equal(withHeader('x.mjs', once), once);
});

test('a byte order mark stays at offset 0, in front of the header', () => {
  const bom = '\uFEFF';
  const out = withHeader('x.ps1', `${bom}#\n# x.ps1 - x.\n`);
  assert.equal(out, `${bom}# ${SPDX}\n# ${COPYRIGHT}\n\n#\n# x.ps1 - x.\n`);
  assert.ok(hasHeader('x.ps1', out));
  assert.equal(withHeader('x.ps1', out), out);
  const shebang = withHeader('x.sh', `${bom}#!/bin/sh\n`);
  assert.equal(shebang, `${bom}#!/bin/sh\n# ${SPDX}\n# ${COPYRIGHT}\n\n`);
  const old = `${bom}# SPDX-License-Identifier: LicenseRef-Old\n#\n`;
  assert.equal(withHeader('x.ps1', old), `${bom}# ${SPDX}\n# ${COPYRIGHT}\n#\n`);
});
