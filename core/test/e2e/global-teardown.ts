// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Playwright globalTeardown: on Windows, remove the "Open with" registrations
// the run's cores left in the REAL registry. Every spec runs in a throwaway
// home under os.tmpdir() (`tw-*`) with APPDATA / LOCALAPPDATA / USERPROFILE
// redirected there (core-harness.ts coreLaunchEnv), but HKCU\Software\Classes
// is per user, not per folder: a core that installs an app writes its ProgID
// `Tweakable.<kit>.<major>.<app>` there (src/open-with-win.ts), and the spec
// then deletes the home it points into - without this cleanup, a dead choice in
// Explorer's "Open with" on the test machine. Only entries whose launcher lies
// in a deleted `tw-*` temp home are removed - with their values in
// `*\OpenWithProgids`, `.<ext>\OpenWithProgids` and RegisteredApplications,
// and an app's short link ProgID `Tweakable.url.<hash>` (same command) - so a
// real install is never touched. Runs after the whole run, so an interrupted
// run's leftovers go at the next one.
//==============================================================================

import { spawnSync } from 'node:child_process';
import os from 'node:os';

const SCRIPT = String.raw`
$classes = 'HKCU:\Software\Classes'
$tmp = $env:TW_E2E_TMPDIR.TrimEnd('\') + '\tw-*'
$dead = @(Get-ChildItem $classes | Where-Object { $_.PSChildName -match '^Tweakable\.([a-z0-9-]+\.\d+\.[a-z0-9-]+|url\.[0-9a-f]{10})$' } |
  Where-Object {
    $cmd = (Get-ItemProperty -LiteralPath (Join-Path $_.PSPath 'shell\open\command') -ErrorAction SilentlyContinue).'(default)'
    $cmd -match '^"([^"]+)"' -and $Matches[1] -like $tmp -and -not (Test-Path -LiteralPath $Matches[1])
  } | ForEach-Object { $_.PSChildName })
if ($dead.Count -eq 0) { exit 0 }
$lists = @(Get-Item -LiteralPath "$classes\*\OpenWithProgids" -ErrorAction SilentlyContinue) +
  @(Get-ChildItem $classes | Where-Object { $_.PSChildName -like '.*' } | ForEach-Object {
    $k = Join-Path $_.PSPath 'OpenWithProgids'
    if (Test-Path -LiteralPath $k) { Get-Item -LiteralPath $k }
  })
$apps = Get-Item -LiteralPath 'HKCU:\Software\RegisteredApplications' -ErrorAction SilentlyContinue
foreach ($p in $dead) {
  foreach ($l in $lists) { if ($l -and $l.Property -contains $p) { Remove-ItemProperty -LiteralPath $l.PSPath -Name $p } }
  if ($apps -and $apps.Property -contains $p) { Remove-ItemProperty -LiteralPath $apps.PSPath -Name $p }
  Remove-Item -LiteralPath "$classes\$p" -Recurse
  Write-Output $p
}
`;

export default function globalTeardown(): void {
  if (process.platform !== 'win32') return;
  const r = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(SCRIPT, 'utf16le').toString('base64'),
    ],
    { encoding: 'utf8', env: { ...process.env, TW_E2E_TMPDIR: os.tmpdir() }, timeout: 60_000 },
  );
  const removed = (r.stdout ?? '').split(/\r?\n/).filter(Boolean);
  if (removed.length)
    console.log(
      `[e2e teardown] removed ${removed.length} test "Open with" entries: ${removed.join(', ')}`,
    );
  if (r.status !== 0)
    console.warn(`[e2e teardown] "Open with" cleanup failed: ${(r.stderr ?? '').trim()}`);
}
