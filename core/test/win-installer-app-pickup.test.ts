// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the Windows Kit installer picks up an app file beside itself (an
// app exported "with the Kit"), and its finish page hands that file to the
// Core. What the installer looks for and what the export writes must stay the
// same thing: the folder's name, the file's extension, the Core's receiver.
//
// The installer itself runs only on Windows (docs: the Windows VM passes); here
// the template's text is pinned against the pieces it depends on.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appPayloadExtension } from '../src/install-app.ts';
import { KIT_BUNDLE_ZIP_APP_FOLDER, writeKitBundle } from '../src/kit-bundle.ts';
import { readZip } from './zip-readback.ts';
import { TARGET, installerBytes, signedInfo } from './kit-installer-fixture.ts';

const CORE = path.resolve(import.meta.dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(CORE, rel), 'utf8');
const TEMPLATE = read('tools/kit-packaging/templates/win-installer.nsh');

/**
 * The body of one `!macro <name> ... !macroend` of the template.
 */
function macro(name: string): string {
  const found = new RegExp(`\\n!macro ${name}\\n([\\s\\S]*?)\\n!macroend\\n`).exec(TEMPLATE);
  assert.ok(found, `the template has a ${name} macro`);
  return found[1];
}

test('the installer looks where the export puts the app: one folder beside it', async (t) => {
  // What the installer searches.
  const find = macro('tweakableFindAppFile');
  // The folder is the composer's own word for it (KIT_BUNDLE_ZIP_APP_FOLDER).
  const folder = `$EXEDIR\\${KIT_BUNDLE_ZIP_APP_FOLDER}\\`;
  assert.ok(find.includes(`FindFirst $0 $1 "${folder}*.@@APP_EXT@@"`), find);
  assert.ok(find.includes(`StrCpy $tweakableAppFile "${folder}$1"`), find);
  // @@APP_EXT@@ is the Kit's app extension without its dot.
  assert.match(
    read('tools/kit-packaging/build-windows-kit.mjs'),
    /'@@APP_EXT@@': brandedKitExtension\(KIT_SLUG\)/,
  );

  // What the export writes for Windows: the installer at the top, ONE app
  // file, in that folder, with the extension the installer searches.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-pickup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bytes = installerBytes();
  const info = signedInfo(bytes, '1.3.2', { ...TARGET, os: 'win' });
  const installer = path.join(dir, 'tweakable-desktop-1.3.2-win-x64.exe');
  fs.writeFileSync(installer, bytes);
  const appFile = path.join(dir, 'exported');
  fs.writeFileSync(appFile, 'the exported app');
  const { file } = await writeKitBundle(
    {
      appFile,
      appName: 'Worm farm',
      appVersion: '2.1.0',
      kitName: 'Tweakable Desktop',
      installer: { file: installer, info },
      templatesDir: path.join(CORE, 'assets', 'with-kit'),
    },
    path.join(dir, 'out'),
  );
  const names = readZip(file).map((member) => member.name);
  // The installer at the top, named after the app (a name is not what the
  // installer goes by: it finds itself, and the app beside it, by its path).
  assert.ok(names.includes('Install Worm farm.exe'), names.join(', '));
  const inApp = names.filter((name) => name.startsWith(`${KIT_BUNDLE_ZIP_APP_FOLDER}/`));
  assert.equal(inApp.length, 1, names.join(', '));
  assert.ok(inApp[0].endsWith(appPayloadExtension('tweakable-desktop')), inApp[0]);
  assert.ok(!inApp[0].slice(KIT_BUNDLE_ZIP_APP_FOLDER.length + 1).includes('/'), inApp[0]);
});

test('no pickup without a person: not in a silent install, not in an update', () => {
  const install = macro('customInstall');
  const step = install.slice(install.lastIndexOf('${IfNot} ${Silent}'));
  assert.match(
    step,
    /^\$\{IfNot\} \$\{Silent\}\n {2}\$\{AndIfNot\} \$\{isUpdated\}\n {4}!insertmacro tweakableFindAppFile\n/,
  );
  // The search starts from "no app file" (and a variable never set is empty).
  assert.match(macro('tweakableFindAppFile'), /^ {2}StrCpy \$tweakableAppFile ""\n/);
  // Nothing is run during the install itself: only the finish page starts it.
  assert.doesNotMatch(step, /Exec/);
  assert.doesNotMatch(macro('tweakableFindAppFile'), /Exec/);
});

test('a Kit already installed is kept: the same or a newer one with an app, a newer one on a Yes', () => {
  const init = macro('customInit');
  // Only with a person, and never in an update the Core started.
  const guarded = init.slice(init.indexOf('${IfNot} ${Silent}'));
  assert.match(guarded, /^\$\{IfNot\} \$\{Silent\}\n {2}\$\{AndIfNot\} \$\{isUpdated\}\n/);
  // The installed version (this major's Apps & Features entry) against this
  // installer's, and the installed Core's program must still be there.
  assert.match(init, /ReadRegStr \$R0 HKCU "\$\{UNINSTALL_REGISTRY_KEY\}" "DisplayVersion"/);
  assert.match(init, /StrCpy \$R1 "\$\{TWEAKABLE_CORE_DIR\}\\\$\{APP_EXECUTABLE_FILENAME\}"/);
  assert.match(
    init,
    /\$\{AndIf\} \$\{FileExists\} "\$R1"\n\s+\$\{VersionCompare\} "\$R0" "\$\{VERSION\}" \$R2\n/,
  );
  // The same or a newer Kit (not 2 = older) + an app file: the app goes to the
  // INSTALLED Core, and the installer ends before anything is installed.
  assert.match(
    init,
    /\$\{If\} \$R2 != 2\n\s+!insertmacro tweakableFindAppFile\n\s+\$\{If\} \$tweakableAppFile != ""\n[\s\S]+?\$\{StdUtils\.ExecShellAsUser\} \$R3 "\$R1" "open" '--install-app "\$tweakableAppFile"'\n\s+Quit\n/,
  );
  // A newer Kit and no app file: a question, Yes (the default) keeps it.
  assert.match(
    init,
    /\$\{If\} \$R2 == 1\n[^\n]*\n\s+MessageBox MB_YESNO\|MB_ICONQUESTION\|MB_DEFBUTTON1 "\$\(tweakableKitNewer\)" \/SD IDYES IDNO \+2\n\s+Quit\n/,
  );
  // Its messages are generated, in the installer's languages, by the build.
  assert.match(
    read('tools/kit-packaging/build-windows-kit.mjs'),
    /'@@PICKUP_MESSAGES@@': pickupMessagesNsh\(KIT_NAME\)/,
  );
  assert.match(
    TEMPLATE,
    /\n!define TWEAKABLE_CORE_DIR "\$LOCALAPPDATA\\Tweakable\\@@KIT_SLUG@@\\cores\\@@CORE_MAJOR@@"\n/,
  );
});

test('the finish page hands the app file to the Core, else opens the app as before', () => {
  const finish = macro('customFinishPage');
  // Declared before the function that reads it (and before the sections).
  assert.ok(
    finish.indexOf('Var tweakableAppFile') < finish.indexOf('Function tweakableStartApp'),
    'the variable is declared first',
  );
  assert.match(
    finish,
    /\$\{If\} \$tweakableAppFile != ""\n\s+\$\{StdUtils\.ExecShellAsUser\} \$0 "\$appExe" "open" '--install-app "\$tweakableAppFile"'\n\s+\$\{Else\}/,
  );
  // The other branch is electron-builder's own action.
  assert.match(finish, /\$\{StdUtils\.ExecShellAsUser\} \$0 "\$launchLink" "open" "\$1"/);
  assert.match(finish, /StrCpy \$1 "--updated"/);
  assert.match(
    finish,
    /!define MUI_FINISHPAGE_RUN\n\s+!define MUI_FINISHPAGE_RUN_FUNCTION "tweakableStartApp"\n\s+!insertmacro MUI_PAGE_FINISH$/,
  );
  // The receiver the box starts is the Core's `--install-app`.
  assert.match(read('src/install-flow.ts'), /cliArgValueEitherForm\('--install-app'\)/);
});
