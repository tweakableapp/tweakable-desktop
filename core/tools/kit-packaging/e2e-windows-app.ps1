# SPDX-License-Identifier: LicenseRef-Tweakable
# Copyright (c) Tweakable - https://tweakable.app/license

#requires -Version 5.1
<#
    e2e-windows-app.ps1 - the Windows APP-ALONE install, end to end (`npm run app:win:e2e`).
    The Windows peer of e2e-linux-app.sh. The App-alone download is a SINGLE per-Kit `.tweakable-<kitSlug>` file the
    ALREADY-INSTALLED Core RECEIVES via its `--install-app` argv mode (double-click / open-with / "Import an
    app..."). This drives the REAL built `.tweakable-<kitSlug>` payload (build-app.mjs output) through the REAL
    installed Core receiver and turns the verify + placement + uninstall rules into regressions:

      no signature => fail-closed  ->  --force installs anyway  ->  verify by sibling sidecar AND by the
      appended trailer (the website's single-file download), fail-closed on tamper  ->  install (template +
      initial copy + Start-menu .lnk)  ->  update keeps the user's copy  ->  a FOREIGN Kit is refused  ->  a
      same-Kit OTHER major re-execs that major's Core (or fails closed when it is absent)  ->  --uninstall-app
      removes the template + shortcut, KEEPS the copy + the Core

    DIFFERENCES from the Linux suite (deliberate):
      - The TTY launch-offer section is OMITTED: Windows has no cheap PTY and the GUI double-click path never
        prompts.
      - The receiver is a GUI-subsystem .exe, so its stdout/stderr do NOT reach a redirected parent pipe. Every
        PASS/FAIL check therefore asserts on the RECEIVER'S EXIT CODE + the RESULTING FILESYSTEM STATE (both
        fully reliable), not on log strings. Output is still captured to files for failure diagnostics.
      - The receiver is the INSTALLED Core (%LOCALAPPDATA%\Tweakable\<kit>\cores\<major>\tweakable.exe), since
        `npm run kit:win` deletes release\win-unpacked. It is invoked with a THROWAWAY profile ($env:LOCALAPPDATA
        overridden + --user-data-dir), so the real user data is never touched (temp tree, cleaned on exit); only
        its Start-menu shortcut lands in the real Start Menu, and the run removes it.

    Usage:
      powershell -ExecutionPolicy Bypass -File tools\kit-packaging\e2e-windows-app.ps1
      powershell -ExecutionPolicy Bypass -File tools\kit-packaging\e2e-windows-app.ps1 -Build
      powershell -ExecutionPolicy Bypass -File tools\kit-packaging\e2e-windows-app.ps1 -Build -App <folder>

    -Build (re)builds the payload from the Kit's starter app, or from the -App folder (a git checkout, e.g. the
    React starter's repo), (slug stamped to a dev marketplace slug) and, if a
    signing key is found (see the signing step below), SIGNS it. The dev kit signing key's public half is
    baked into the Core's trust ring; without a key the SIGNED sections (verify-OK / trailer / tamper) are
    SKIPPED and the unsigned sections (fail-closed, --force, routing, uninstall) still run in full.
#>

param(
    [switch]$Build,
    [string]$App
)

# 'Continue', deliberately: this harness runs native tools (node / tar / csc / the Core) that INTENTIONALLY
# exit non-zero and write to stderr (the reserved-slug refusal, the fail-closed installs). Under 'Stop',
# PowerShell wraps a redirected native stderr line as a terminating NativeCommandError, which would abort the
# run on an EXPECTED failure. Every check below asserts on an explicit exit code / filesystem state instead.
$ErrorActionPreference = 'Continue'

# The Core exe is an Electron binary: if ELECTRON_RUN_AS_NODE is set in the environment it runs as PLAIN NODE
# and rejects every Electron flag ("bad option: --install-app"), so nothing installs. Clear it for this
# process (inherited by every Core we spawn). The Linux peer does the same via `unset ELECTRON_RUN_AS_NODE`.
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

# Windows' own tar (bsdtar). A bare `tar` can resolve to Git for Windows' GNU tar (its usr\bin on PATH, e.g.
# when started from Git Bash), which reads `C:\...` as a remote host `C:` and extracts nothing.
$Tar = Join-Path $env:SystemRoot 'System32\tar.exe'
if (-not (Test-Path $Tar)) { $Tar = 'tar.exe' }

$Here = $PSScriptRoot
$CoreRoot = (Resolve-Path (Join-Path $Here '..\..')).Path
$AppOut = Join-Path $CoreRoot 'release\app'
$BuildApp = if ($App) { (Resolve-Path $App).Path } else { (Join-Path $CoreRoot '..\starter-app') }
$BuildSlug = 'standin'
# The REAL data root of the machine - where the installed Core lives. Captured BEFORE we override
# $env:LOCALAPPDATA with a throwaway profile below (which redirects where the Core PLACES apps).
$RealLocalAppData = $env:LOCALAPPDATA
# The REAL roaming AppData: the Core writes its Start-menu shortcut under getPath('appData')\Microsoft\...,
# which is NOT redirectable by env (Electron uses the OS known folder), so shortcut checks target it directly.
$RealAppData = $env:APPDATA
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'

# Write UTF-8 WITHOUT a BOM. PowerShell 5.1's `Set-Content -Encoding UTF8` prepends a BOM, which the Node
# JSON parsers (build-app.mjs / the receiver) reject with "Unexpected token '﻿'".
function Write-NoBom([string]$Path, [string]$Text) {
    [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

$script:pass = 0
$script:fail = 0
function Check([string]$desc, [bool]$ok) {
    if ($ok) { Write-Host "  PASS  $desc" -ForegroundColor Green; $script:pass++ }
    else { Write-Host "  FAIL  $desc" -ForegroundColor Red; $script:fail++ }
}
function Section([string]$s) { Write-Host ''; Write-Host "== $s ==" -ForegroundColor Cyan }

# ---------------------------------------------------------------------------------------------------
# Build + (optionally) sign the payload.
if ($Build) {
    Section 'Build + sign the App payload (-Build)'
    if (-not (Test-Path (Join-Path $BuildApp 'tweakable.json'))) {
        Write-Host "ERROR: no app source at $BuildApp" -ForegroundColor Red; exit 1
    }
    # Stage a clean copy of the app source with its manifest slug rewritten to a dev marketplace slug (a listed
    # App carries its own slug, never a starter's). git ls-files -> tracked source only.
    $buildSrc = Join-Path $env:TEMP ("twk-e2e-appsrc-" + [guid]::NewGuid())
    New-Item -ItemType Directory -Force -Path $buildSrc | Out-Null
    Push-Location $BuildApp
    try { $tracked = & git -c core.quotepath=false ls-files } finally { Pop-Location }
    foreach ($rel in $tracked) {
        if (-not $rel) { continue }
        $from = Join-Path $BuildApp ($rel -replace '/', '\')
        if (-not (Test-Path -LiteralPath $from)) { continue }
        $to = Join-Path $buildSrc ($rel -replace '/', '\')
        $toDir = Split-Path $to -Parent
        if (-not (Test-Path -LiteralPath $toDir)) { New-Item -ItemType Directory -Force -Path $toDir | Out-Null }
        Copy-Item -LiteralPath $from -Destination $to -Force
    }
    $twk = Join-Path $buildSrc 'tweakable.json'
    $m = Get-Content -Raw $twk | ConvertFrom-Json
    $m.slug = $BuildSlug
    Write-NoBom $twk ($m | ConvertTo-Json -Depth 20)

    # The reserved starter slug must be refused (an App-alone download can never claim a bundled app slug).
    $reservedSrc = Join-Path $env:TEMP ("twk-e2e-reserved-" + [guid]::NewGuid())
    New-Item -ItemType Directory -Force -Path $reservedSrc | Out-Null
    Copy-Item -Path (Join-Path $buildSrc '*') -Destination $reservedSrc -Recurse -Force
    $rtwk = Join-Path $reservedSrc 'tweakable.json'
    $rm = Get-Content -Raw $rtwk | ConvertFrom-Json
    $rm.slug = 'starter-app'
    Write-NoBom $rtwk ($rm | ConvertTo-Json -Depth 20)
    $reservedOut = Join-Path $env:TEMP ("twk-e2e-reservedout-" + [guid]::NewGuid())
    New-Item -ItemType Directory -Force -Path $reservedOut | Out-Null
    & node (Join-Path $CoreRoot 'tools\kit-packaging\build-app.mjs') --os win --app $reservedSrc --out $reservedOut *> $null
    Check 'builder refuses the reserved starter slug (starter-app)' ($LASTEXITCODE -ne 0)
    Remove-Item -Recurse -Force $reservedSrc, $reservedOut -ErrorAction SilentlyContinue

    & node (Join-Path $CoreRoot 'tools\kit-packaging\build-app.mjs') --os win --app $buildSrc --name 'Standin' --out $AppOut
    if ($LASTEXITCODE -ne 0) { Write-Host 'build failed' -ForegroundColor Red; Remove-Item -Recurse -Force $buildSrc -EA SilentlyContinue; exit 1 }
    Remove-Item -Recurse -Force $buildSrc -ErrorAction SilentlyContinue

    # Sign it with the first key found: core\.dev-keys\kit-signing.json, else $env:TWKB_SIGNING_KEY, else the
    # dev kit signing key of a website checkout ($env:TWEAKABLE_WEBSITE_DIR; its privateKeyDerB64, passed to
    # sign-app.mjs through the environment for this call only). No key -> built UNSIGNED and the signed
    # sections are skipped.
    $keyFromWebsite = $null
    $haveKey = (Test-Path (Join-Path $CoreRoot '.dev-keys\kit-signing.json')) -or [bool]$env:TWKB_SIGNING_KEY
    if (-not $haveKey) {
        $websiteDir = if ($env:TWEAKABLE_WEBSITE_DIR) { $env:TWEAKABLE_WEBSITE_DIR } else { Join-Path $CoreRoot '..\..\..\tweakable-website' }
        $siteKey = Join-Path $websiteDir '.dev-keys\kit-signing.json'
        if (Test-Path $siteKey) {
            try { $keyFromWebsite = [string]((Get-Content -Raw $siteKey | ConvertFrom-Json).privateKeyDerB64) } catch {}
        }
        $haveKey = [bool]$keyFromWebsite
    }
    if ($haveKey) {
        $newest = Get-ChildItem -Path $AppOut -Filter "$BuildSlug-*-win-x64.tweakable-*" -EA SilentlyContinue |
            Where-Object { $_.Name -notlike '*.tweakable-sig.json' -and $_.Name -notlike '*.minisig' } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        $prevKey = $env:TWKB_SIGNING_KEY
        try {
            if ($keyFromWebsite) { $env:TWKB_SIGNING_KEY = $keyFromWebsite }
            & node (Join-Path $CoreRoot 'tools\kit-packaging\sign-app.mjs') --file $newest.FullName
            $signExit = $LASTEXITCODE
        }
        finally { $env:TWKB_SIGNING_KEY = $prevKey }
        if ($signExit -ne 0) { Write-Host 'signing failed' -ForegroundColor Red; exit 1 }
    }
    else {
        Write-Host '  NOTE  no signing key (core\.dev-keys, $env:TWKB_SIGNING_KEY or the website .dev-keys) - built UNSIGNED (signed sections will be skipped).' -ForegroundColor DarkYellow
    }
}

# Newest payload first, excluding the sidecar files (their names also start with the payload name).
$PAYLOAD = Get-ChildItem -Path $AppOut -Filter '*-win-x64.tweakable-*' -EA SilentlyContinue |
    Where-Object { $_.Name -notlike '*.tweakable-sig.json' -and $_.Name -notlike '*.minisig' } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $PAYLOAD) { Write-Host "ERROR: no App payload (*-win-x64.tweakable-*) in $AppOut - run with -Build." -ForegroundColor Red; exit 1 }
$PAYLOAD = $PAYLOAD.FullName
$SIDECAR = "$PAYLOAD.tweakable-sig.json"
$signed = Test-Path $SIDECAR
Write-Host "payload: $PAYLOAD"
Write-Host ("signed:  " + $(if ($signed) { 'yes (sidecar present)' } else { 'NO (signed sections will be skipped)' }))

# Read slug + coreMajor + targetKitSlug + os/arch out of the payload's app.json (extract to a temp dir).
$metaDir = Join-Path $env:TEMP ("twk-e2e-meta-" + [guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $metaDir | Out-Null
& $Tar -xzf $PAYLOAD -C $metaDir '.tweakable/app.json' 2>$null
if (-not (Test-Path (Join-Path $metaDir '.tweakable\app.json'))) { & $Tar -xzf $PAYLOAD -C $metaDir 2>$null }
$appjson = Get-Content -Raw (Join-Path $metaDir '.tweakable\app.json') | ConvertFrom-Json
$SLUG = [string]$appjson.slug
$MAJOR = [int]$appjson.coreMajor
$TARGET_KIT = [string]$appjson.targetKitSlug
# The branded App extension for TARGET_KIT: a slug already starting with `tweakable-` is used as-is, else
# `tweakable-` is prefixed (mirrors kit-identity.mjs brandedKitExtension / the Core's install-app.ts).
$APP_EXT = if ($TARGET_KIT -like 'tweakable-*') { $TARGET_KIT } else { "tweakable-$TARGET_KIT" }
$ENV_OS = [string]$appjson.os
$ENV_ARCH = [string]$appjson.arch
$HAS_APPID = ($appjson.PSObject.Properties.Name -contains 'appId')
Remove-Item -Recurse -Force $metaDir -ErrorAction SilentlyContinue
Write-Host "slug=$SLUG coreMajor=$MAJOR targetKit=$TARGET_KIT os=$ENV_OS arch=$ENV_ARCH"

# The receiver = the INSTALLED Core for this Kit + major (under the REAL LOCALAPPDATA, captured above).
$REAL_CORE = Join-Path $RealLocalAppData "Tweakable\$TARGET_KIT\cores\$MAJOR\tweakable.exe"
if (-not (Test-Path $REAL_CORE)) {
    Write-Host "ERROR: no installed Core at $REAL_CORE - build + install the Kit first (npm run kit:win, then run the installer)." -ForegroundColor Red
    exit 1
}

Section 'Envelope identity'
Check 'app.json carries slug + targetKitSlug from the manifest' (($SLUG) -and ($TARGET_KIT) -and ($TARGET_KIT -ne 'undefined'))
Check 'app.json carries no appId (the slug IS the identity)' (-not $HAS_APPID)
Check 'app.json carries os=win + a real arch (the website hard-matches them against the staged target)' (($ENV_OS -eq 'win') -and (($ENV_ARCH -eq 'x64') -or ($ENV_ARCH -eq 'arm64')))
Check 'the download extension IS the Kit (.tweakable-<kitSlug>)' ($PAYLOAD.EndsWith(".$APP_EXT"))

# Throwaway profile. The Core's DATA ROOT honors $env:LOCALAPPDATA (app-location.ts), so redirect it here.
# Its userData (core.db / per-clone private store) uses Electron's getPath('userData'), which ignores the env
# var - redirect that with the --user-data-dir switch (added in Invoke-Core). The Start-menu SHORTCUT uses
# getPath('appData') = the REAL roaming Start Menu (a real Start Menu entry, by design) and is NOT
# redirectable, so shortcut checks target the REAL Programs dir and we sweep our OWN .lnks (identified by
# their --app=<slug> args) on every Reset-Profile + in the finally, to never leave one behind.
$T = Join-Path $env:TEMP ("twk-e2e-app-" + [guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $T | Out-Null
$env:LOCALAPPDATA = Join-Path $T 'LocalAppData'
$UDD = Join-Path $T 'UserData'
New-Item -ItemType Directory -Force -Path $env:LOCALAPPDATA, $UDD | Out-Null
$DATA = Join-Path $env:LOCALAPPDATA 'Tweakable'
$KITROOT = Join-Path $DATA $TARGET_KIT
$APPDIR = Join-Path $KITROOT "apps\$SLUG\$MAJOR"
$TEMPLATE = Join-Path $APPDIR 'template'
$COPYMAIN = Join-Path $APPDIR 'user-apps\main'
$PROGRAMS = Join-Path $RealAppData 'Microsoft\Windows\Start Menu\Programs'

try {

    # Invoke the REAL Core receiver, headless (no GUI, no dialog) and --no-launch (do not open the app).
    # Deadline-guarded (120s): a receiver that never exits must FAIL a check, not hang the run. Returns the
    # exit code; output is captured to files under $T for diagnostics (a GUI-subsystem exe does not pipe its
    # console to us, so checks assert on exit code + filesystem state, never on captured strings).
    function Invoke-Core {
        param([string[]]$CoreArgs, [string]$Tag = 'core')
        $out = Join-Path $T "$Tag.out"; $errf = Join-Path $T "$Tag.err"
        # --user-data-dir isolates the Core's userData (core.db / per-clone private store) into the throwaway
        # profile; --no-sandbox/--disable-gpu keep a headless Electron happy (e.g. in a VM without a GPU).
        $all = @('--no-sandbox', '--disable-gpu', "--user-data-dir=$UDD") + $CoreArgs
        $p = Start-Process -FilePath $REAL_CORE -ArgumentList $all -PassThru -NoNewWindow `
            -RedirectStandardOutput $out -RedirectStandardError $errf
        # Cache the handle: without this, Start-Process -PassThru leaves $p.ExitCode $null after exit (the
        # object drops the OS handle), which would read as "non-zero" everywhere. With it, ExitCode is real.
        $null = $p.Handle
        if (-not $p.WaitForExit(120000)) { try { $p.Kill() } catch {}; return 124 }
        $p.WaitForExit()
        return $p.ExitCode
    }
    function Install-App {
        param([string]$File, [string[]]$Extra = @(), [string]$Tag = 'i')
        Invoke-Core -CoreArgs (@('--install-app', $File, '--headless', '--no-launch') + $Extra) -Tag $Tag
    }
    # A fresh "download" dir holding ONLY the payload (no sidecar) - the Core then finds no signature.
    function Bare-Dl([string]$dir) {
        Remove-Item -Recurse -Force $dir -EA SilentlyContinue; New-Item -ItemType Directory -Force -Path $dir | Out-Null
        Copy-Item $PAYLOAD $dir -Force
        return (Join-Path $dir (Split-Path $PAYLOAD -Leaf))
    }
    # A fresh "download" dir holding the payload + its sibling sidecar (the "manually signed" / bundle shape).
    function Sidecar-Dl([string]$dir) {
        $f = Bare-Dl $dir; Copy-Item $SIDECAR $dir -Force; return $f
    }
    # The single Start-menu .lnk the receiver placed for this app slug (named by the app's DISPLAY name, so we
    # scan). Matches by the --app=<slug> args (read through WScript), so the arbitrary display-name filename
    # does not matter.
    function Get-AppLnk {
        $sh = New-Object -ComObject WScript.Shell
        Get-ChildItem -Path $PROGRAMS -Filter '*.lnk' -EA SilentlyContinue | Where-Object {
            try { $sh.CreateShortcut($_.FullName).Arguments -like "*--app=$SLUG*" } catch { $false }
        } | Select-Object -First 1
    }
    # Remove OUR app's shortcut(s) from the REAL Start Menu (the Core writes there and it is not redirectable),
    # so a partial run never leaves one behind. Matches on the --app=<slug> args, never on a name.
    function Remove-OurLnks {
        $sh = New-Object -ComObject WScript.Shell
        Get-ChildItem -Path $PROGRAMS -Filter '*.lnk' -EA SilentlyContinue | ForEach-Object {
            try { if ($sh.CreateShortcut($_.FullName).Arguments -like "*--app=$SLUG*") { Remove-Item $_.FullName -Force } } catch {}
        }
    }
    function Reset-Profile {
        Remove-Item -Recurse -Force $KITROOT -EA SilentlyContinue
        Remove-OurLnks
    }
    # An "expected-success" install: use the signed sidecar when we have one, else bare + --force. Lets the
    # placement / update / uninstall sections run even without the dev key.
    function Install-Ok([string]$dir, [string]$Tag) {
        if ($signed) { return Install-App -File (Sidecar-Dl $dir) -Tag $Tag }
        else { return Install-App -File (Bare-Dl $dir) -Extra @('--force') -Tag $Tag }
    }
    Section 'No signature -> fail closed'
    $bare = Bare-Dl (Join-Path $T 'bare')
    $rc = Install-App -File $bare -Tag 'ns'
    Check 'install exits non-zero with no signature' ($rc -ne 0)
    Check 'places nothing (no template)' (-not (Test-Path $TEMPLATE))

    Section '--force installs even without a signature'
    $rc = Install-App -File $bare -Extra @('--force') -Tag 'nf'
    Check '--force exits 0' ($rc -eq 0)
    Check '--force places the template' (Test-Path $TEMPLATE)
    Reset-Profile

    if ($signed) {
        Section 'Install (signature via a sibling sidecar)'
        $sdl = Sidecar-Dl (Join-Path $T 'download')
        $rc = Install-App -File $sdl -Tag 'i'
        Check 'install exits 0' ($rc -eq 0)
        Check 'immutable template placed' (Test-Path $TEMPLATE)
        Check "initial 'main' copy materialized" (Test-Path $COPYMAIN)
        $lnk = Get-AppLnk
        Check 'Start-menu .lnk created' ($null -ne $lnk)
        if ($lnk) {
            $tp = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk.FullName).TargetPath
            Check 'shortcut targets a Tweakable Core (tweakable.exe)' ($tp -like '*tweakable.exe')
            Check "shortcut is identity-bound (--app=$SLUG)" $true  # matched by Get-AppLnk's arg scan
        }

        Section 'Install (signature via the appended trailer - the marketplace single-file shape)'
        Reset-Profile
        $trailerDir = Join-Path $T 'trailer'; New-Item -ItemType Directory -Force -Path $trailerDir | Out-Null
        $trailer = Join-Path $trailerDir (Split-Path $PAYLOAD -Leaf)
        # Append the sidecar as a MAGIC-framed trailer, as the website's download does (the Core reads it in
        # install-app.ts, APP_SIG_TRAILER_MAGIC): [MAGIC 16B][uint32LE len][sidecar JSON][uint32LE len][MAGIC 16B].
        # From a script FILE, not `node -e`: Windows PowerShell 5.1 does not escape the `"` inside a native
        # command's argument, so node would get broken JS and write no trailered file.
        $trailerJs = Join-Path $T 'make-trailer.cjs'
        Write-NoBom $trailerJs @'
const fs = require('fs');
const MAGIC = Buffer.from('5f2ac1e07d9b4e3a8c6f1b0d34e9a7c2', 'hex');
const head = fs.readFileSync(process.argv[2]);
const json = fs.readFileSync(process.argv[3]);
const len = Buffer.alloc(4);
len.writeUInt32LE(json.length, 0);
fs.writeFileSync(process.argv[4], Buffer.concat([head, MAGIC, len, json, len, MAGIC]));
'@
        & node $trailerJs $PAYLOAD $SIDECAR $trailer
        Check 'the trailered download was written' (Test-Path $trailer)
        $rc = Install-App -File $trailer -Tag 'tr'
        Check 'install exits 0 from a single trailered file' ($rc -eq 0)
        Check 'template placed' (Test-Path $TEMPLATE)

        Section 'Tampered download -> fail closed'
        Reset-Profile
        $tdl = Sidecar-Dl (Join-Path $T 'tampered')
        # Flip a byte in the gzip HEADER (offset 5): still extractable, but its sha256 then differs from the
        # signed manifest - the tamper only the signature catches.
        $b = [System.IO.File]::ReadAllBytes($tdl); $b[5] = 0xff; [System.IO.File]::WriteAllBytes($tdl, $b)
        $rc = Install-App -File $tdl -Tag 't'
        Check 'tampered -> install exits non-zero (fail-closed)' ($rc -ne 0)
        Check 'tampered -> template NOT placed' (-not (Test-Path $TEMPLATE))
        $rc = Install-App -File $tdl -Extra @('--force') -Tag 'tf'
        Check 'tampered + --force -> installs anyway' (($rc -eq 0) -and (Test-Path $TEMPLATE))
    }
    else {
        Section 'Signed sections (sidecar / trailer / tamper) - SKIPPED (no dev key -> no signed payload)'
        Write-Host '  (run -Build on a machine with .dev-keys\kit-signing.json to exercise these)' -ForegroundColor DarkYellow
    }

    Section 'Update refreshes the template but keeps the user copy + idempotency'
    Reset-Profile
    Install-Ok (Join-Path $T 'u1') 'i2' | Out-Null
    Set-Content -Encoding UTF8 (Join-Path $COPYMAIN 'MY-EDIT.txt') 'USER EDIT'
    $rc = Install-Ok (Join-Path $T 'u2') 'u'
    Check 'reinstall exits 0 (idempotent)' ($rc -eq 0)
    Check "user's copy edit survived the update" (Test-Path (Join-Path $COPYMAIN 'MY-EDIT.txt'))

    # Craft a payload with an edited .tweakable/app.json (routing tests; --skip-verify since the bytes change).
    function Craft-Payload([string]$outFile, [string]$field, $value) {
        $d = Join-Path $env:TEMP ("twk-e2e-craft-" + [guid]::NewGuid())
        New-Item -ItemType Directory -Force -Path $d | Out-Null
        & $Tar -xzf $PAYLOAD -C $d 2>$null
        $p = Join-Path $d '.tweakable\app.json'
        $mm = Get-Content -Raw $p | ConvertFrom-Json
        $mm.$field = $value
        Write-NoBom $p ($mm | ConvertTo-Json -Depth 20)
        & $Tar -czf $outFile -C $d '.' 2>$null
        Remove-Item -Recurse -Force $d -EA SilentlyContinue
    }

    Section 'A FOREIGN Kit is refused (never driven by our Core)'
    Reset-Profile
    $foreign = Join-Path $T 'foreign.tweakable-some-other-kit'
    Craft-Payload $foreign 'targetKitSlug' 'some-other-kit'
    $rc = Install-App -File $foreign -Extra @('--skip-verify') -Tag 'fk'
    Check 'foreign Kit -> install exits non-zero' ($rc -ne 0)
    Check 'foreign Kit -> nothing placed for us' (-not (Test-Path $TEMPLATE))

    Section 'Same Kit, OTHER major -> re-exec that major Core'
    Reset-Profile
    $OTHER = $MAJOR + 1
    $otherPayload = Join-Path $T "other-major.$APP_EXT"
    Craft-Payload $otherPayload 'coreMajor' $OTHER
    # A stub Core for the other major: records that it was re-exec'd (proving the routing), then exits 0. A real
    # .exe is required (the Core spawns cores\<major>\tweakable.exe directly), so compile a tiny C# stub.
    $otherCoreDir = Join-Path $KITROOT "cores\$OTHER"; New-Item -ItemType Directory -Force -Path $otherCoreDir | Out-Null
    $marker = Join-Path $T 'other-core-invoked'
    $env:STUB_MARKER = $marker
    $stubCs = Join-Path $T 'stub.cs'
    Set-Content -Encoding UTF8 $stubCs @'
using System;using System.IO;
class Stub{static int Main(string[] a){try{var m=Environment.GetEnvironmentVariable("STUB_MARKER");if(m!=null)File.WriteAllText(m,"stub "+string.Join(" ",a));}catch{}return 0;}}
'@
    if (Test-Path $csc) {
        & $csc /nologo "/out:$(Join-Path $otherCoreDir 'tweakable.exe')" $stubCs 2>$null | Out-Null
    }
    if (Test-Path (Join-Path $otherCoreDir 'tweakable.exe')) {
        $rc = Install-App -File $otherPayload -Extra @('--skip-verify') -Tag 'mm'
        Check 're-exec exits 0 (the other Core handled it)' ($rc -eq 0)
        Check 'the other-major Core was actually invoked with --install-app' ((Test-Path $marker) -and ((Get-Content -Raw $marker) -like '*--install-app*'))

        Section 'Same Kit, OTHER major ABSENT -> fail closed'
        Remove-Item -Force (Join-Path $otherCoreDir 'tweakable.exe') -EA SilentlyContinue
        Remove-Item -Force $marker -EA SilentlyContinue
        $rc = Install-App -File $otherPayload -Extra @('--skip-verify') -Tag 'mm2'
        Check 'absent other major -> exits non-zero' ($rc -ne 0)
    }
    else {
        Write-Host '  (skipped: no csc.exe to compile the other-major stub)' -ForegroundColor DarkYellow
    }

    Section 'Uninstall keeps the copy + the Core'
    Reset-Profile
    Install-Ok (Join-Path $T 'd1') 'di' | Out-Null
    Set-Content -Encoding UTF8 (Join-Path $COPYMAIN 'MY-EDIT.txt') 'USER EDIT'
    $lnkBefore = Get-AppLnk
    $rc = Invoke-Core -CoreArgs @("--uninstall-app=$SLUG") -Tag 'd'
    Check 'uninstall exits 0' ($rc -eq 0)
    Check 'as-downloaded template removed' (-not (Test-Path $TEMPLATE))
    Check 'the user copy + its edit are KEPT' (Test-Path (Join-Path $COPYMAIN 'MY-EDIT.txt'))
    Check 'Start-menu .lnk removed' (($null -ne $lnkBefore) -and ($null -eq (Get-AppLnk)))
    Check 'the shared Core is untouched' (Test-Path $REAL_CORE)

}
finally {
    # Sweep any of OUR app shortcuts left in the REAL Start Menu (not redirectable), then the throwaway tree.
    try {
        $sh = New-Object -ComObject WScript.Shell
        Get-ChildItem -Path $PROGRAMS -Filter '*.lnk' -EA SilentlyContinue | ForEach-Object {
            try { if ($sh.CreateShortcut($_.FullName).Arguments -like "*--app=$SLUG*") { Remove-Item $_.FullName -Force } } catch {}
        }
    }
    catch {}
    Remove-Item -Recurse -Force $T -ErrorAction SilentlyContinue
}

Section 'Result'
Write-Host "  $script:pass passed, $script:fail failed"
if ($script:fail -ne 0) { exit 1 }
