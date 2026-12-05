# SPDX-License-Identifier: LicenseRef-Tweakable
# Copyright (c) Tweakable - https://tweakable.app/license

#requires -Version 5.1
<#
    reconstruct-native-windows.ps1 - rebuild core/native/ for Windows (x64 or arm64) from pinned,
    hash-verified upstreams, so a source-only copy of the Kit (its native/ binaries left out, as in the
    `npm run kit:source` snapshot) can be built on Windows. The Windows peer of
    tools/kit-packaging/reconstruct-native-linux.sh; native/*/BUILD.md holds the provenance this script
    mirrors.

    Four pieces (see the per-piece functions below and native/*/BUILD.md):
      node           - FETCH the official node-win-<arch> zip (nodejs.org, SHA-256 pinned) and reshape it into
                       native/node/node-win-<arch>.tar.gz (bin/node.exe + empty openssl.cnf +
                       lib/node_modules/npm). No compiler needed.
      toolbox        - BUILD the six uutils + bsdtar binaries in native/toolbox/win-<arch>/ from pinned sources.
                       Needs git, Rust (cargo) and cmake, plus MSVC Build Tools.
      sandbox-helper - compile native/sandbox-helper/sandbox-helper-win.c + the cage-pipe-shim DLL (both with the
                       vendored Detours, native/detours/) with MSVC (/MT /Brepro) into
                       native/sandbox-helper/prebuilt/win-<arch>/{sandbox-helper.exe,cage-pipe-shim.dll}, plus
                       win-arm64/cage-pipe-shim-x64.dll (the shim for the x64 programs Windows on ARM
                       emulates). Needs MSVC Build Tools (+ the x64 tools for arm64). Recipe in
                       native/sandbox-helper/BUILD.md.
      open-with-launcher - compile native/open-with-launcher/open-with-launcher.c with MSVC (/MT /Brepro) into
                       native/open-with-launcher/prebuilt/win-<arch>/open-with-launcher.exe (the per-app "Open
                       with" launcher). Needs MSVC Build Tools.

    Usage:
      reconstruct-native-windows.ps1 [-Part node|toolbox|sandbox-helper|open-with-launcher|all] [-Arch x64|arm64]
    Default: -Part node -Arch x64. All parts are implemented for BOTH win-x64 and win-arm64.

    CROSS builds (target arch != this machine's arch, e.g. building win-arm64 on an x64 host): the
    produced binaries are a foreign ISA, so they are assembled/compiled and statically inspected here
    (dumpbin imports = the System32-only cage gate; the pinned upstream hashes) but NOT executed - the
    run-smoke gates (node -v, toolbox --version, sandbox-helper --check) are SKIPPED for a cross build and
    must be exercised on real <target>-arch Windows hardware. A cross build needs the target's toolchain
    installed: `rustup target add aarch64-pc-windows-msvc` and the MSVC "ARM64 build tools" + ARM64 SDK
    component (vcvarsall picks the amd64_arm64 cross toolset).
#>

param(
    [ValidateSet('node', 'toolbox', 'sandbox-helper', 'open-with-launcher', 'all')]
    [string]$Part = 'node',
    [ValidateSet('x64', 'arm64')]
    [string]$Arch = 'x64',
    # Where the reconstructed native/ tree is written. Defaults to the real core/native/ (what the build
    # needs). Override to a scratch dir to test without touching the fetched (release-asset) native/ files.
    [string]$OutRoot = ''
)

$ErrorActionPreference = 'Stop'

# Windows' own tar (bsdtar). A bare `tar.exe` can resolve to Git for Windows' GNU tar (its usr\bin on PATH, e.g.
# when started from Git Bash), which reads `C:\...` as a remote host `C:`.
$Tar = Join-Path $env:SystemRoot 'System32\tar.exe'
if (-not (Test-Path $Tar)) { $Tar = 'tar.exe' }

$HERE = $PSScriptRoot
$CORE_ROOT = (Resolve-Path (Join-Path $HERE '..\..')).Path    # core
$NATIVE = if ($OutRoot) { $OutRoot } else { Join-Path $CORE_ROOT 'native' }

# Arch of THIS build machine (win32 process arch). If it differs from -Arch this is a CROSS build:
# the output is a foreign ISA that we can build + statically inspect here but cannot execute, so the
# run-smoke gates below are skipped (see the header). AMD64 -> x64, ARM64 -> arm64.
$HOST_ARCH = switch ("$env:PROCESSOR_ARCHITEW6432$env:PROCESSOR_ARCHITECTURE") {
    { $_ -match 'ARM64' } { 'arm64'; break }
    default { 'x64' }
}
$IsCross = ($Arch -ne $HOST_ARCH)

# --- Pins (mirror native/*/BUILD.md; keep in sync there) -----------------------------------------
$NODE_VER = '22.23.2'
# Official nodejs.org SHASUMS256.txt for v22.23.2, node-v22.23.2-win-<arch>.zip (native/node/BUILD.md).
$NODE_WIN_SHA = @{
    'x64'   = '1177b4137ba5adaa56354ae40f1080c7450e8ae09cecb47da459d1c52ac99f97'
    'arm64' = 'fec025a6da31757e3b6af84c5a1628e9d38442ca99a2161091d78f2fcfa35ef3'
}

# toolbox pins (mirror native/toolbox/BUILD.md "Pinned build"). The five uutils tools are built from these
# exact upstream commits; bsdtar is libarchive at the pinned release, linked against a static zlib.
# The Rust MSVC target is per arch (uutils cross/native build).
$RUST_TARGETS = @{ 'x64' = 'x86_64-pc-windows-msvc'; 'arm64' = 'aarch64-pc-windows-msvc' }
$RUST_TARGET = $RUST_TARGETS[$Arch]
$UUTILS = @(
    @{ Name = 'coreutils'; Url = 'https://github.com/uutils/coreutils'; Commit = 'c33da236f3171137a81caac9efffd8e798603f81'; Exes = @('coreutils.exe') },
    @{ Name = 'findutils'; Url = 'https://github.com/uutils/findutils'; Commit = '1f19cdd22ec0009b6451510c130437d1204b5106'; Exes = @('find.exe', 'xargs.exe') },
    @{ Name = 'grep'; Url = 'https://github.com/uutils/grep'; Commit = '7936d44fd1630e08dca714a1f4490cd42cff9237'; Exes = @('grep.exe') },
    @{ Name = 'sed'; Url = 'https://github.com/uutils/sed'; Commit = '3b464d115afddedf2271ff7b3d9564aa2103d752'; Exes = @('sed.exe') }
)
$ZLIB_VER = '1.3.1'
$ZLIB_SHA = '9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23'
$LIBARCHIVE_VER = '3.8.9'
$LIBARCHIVE_SHA = '7b20200203d08866b62373dd51417798427ec67852928d71f142bfe578e9ea75'

function Say([string]$m) { Write-Host "`n[native] $m" -ForegroundColor Cyan }

# Locate the MSVC "Desktop development with C++" toolchain via vswhere and return the vcvarsall.bat
# invocation for a HOST_ARCH -> $Target build ($Target defaults to $Arch; native or cross). Throws with an install hint if no
# VS/Build Tools instance carries the C++ tools. Used by sandbox-helper (cl), the toolbox (bsdtar
# cmake/nmake) and, for a cross build, cargo's link.exe. Returns @{ Bat = <vcvarsall path>; Arg =
# <amd64 | amd64_arm64 | arm64 | arm64_amd64> }; use VcVarsCall to render the `call "..." <arg>` line.
function Find-VcVars([string]$Target = $Arch) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path $vswhere)) {
        throw "vswhere.exe not found ($vswhere). Install Visual Studio Build Tools with 'Desktop development with C++'."
    }
    $install = (& $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
            -property installationPath) | Select-Object -First 1
    if (-not $install) {
        throw "No Visual Studio / Build Tools instance with the C++ tools (VC.Tools.x86.x64) was found. " +
        "Install VS Build Tools and select 'Desktop development with C++'."
    }
    $vcvarsall = Join-Path $install 'VC\Auxiliary\Build\vcvarsall.bat'
    if (-not (Test-Path $vcvarsall)) { throw "vcvarsall.bat not found under $install" }
    # vcvarsall arch token: 'amd64'/'arm64' for a native build, '<host>_<target>' for a cross build
    # (e.g. 'amd64_arm64' = x64 host producing arm64). Modern VS accepts both x64 and amd64 spellings;
    # use amd64 to be safe across toolsets.
    $tok = @{ 'x64' = 'amd64'; 'arm64' = 'arm64' }
    $arg = if ($HOST_ARCH -eq $Target) { $tok[$Target] } else { "$($tok[$HOST_ARCH])_$($tok[$Target])" }
    return @{ Bat = $vcvarsall; Arg = $arg }
}

# Render the batch `call "<vcvarsall>" <arg>` line that puts the host->target MSVC env on PATH/LIB/INCLUDE.
function VcVarsCall($vc) { return "call `"$($vc.Bat)`" $($vc.Arg)" }

# Assert a PE file's COFF machine field matches $ExpectArch (x64 -> 0x8664 AMD64, arm64 -> 0xAA64 ARM64).
# The run-smoke gates cannot execute a cross-built (foreign-ISA) binary, so this is how a cross build
# proves it produced the RIGHT ISA. Reads e_lfanew at 0x3C, then the 2-byte Machine at PE-header+4.
function Assert-PeMachine([string]$Exe, [string]$ExpectArch) {
    $expect = @{ 'x64' = 0x8664; 'arm64' = 0xAA64 }[$ExpectArch]
    $fs = [System.IO.File]::OpenRead($Exe)
    try {
        $br = New-Object System.IO.BinaryReader($fs)
        $fs.Position = 0x3C
        $peOff = $br.ReadInt32()          # e_lfanew: offset of the PE header
        $fs.Position = $peOff
        if ($br.ReadUInt32() -ne 0x00004550) { throw "not a PE file (bad 'PE\0\0' signature): $Exe" }
        $machine = $br.ReadUInt16()       # COFF header Machine field
        if ($machine -ne $expect) {
            throw ("PE machine mismatch for $Exe : got 0x{0:X4}, expected 0x{1:X4} ({2})" -f $machine, $expect, $ExpectArch)
        }
        Write-Host ("   ok   PE machine 0x{0:X4} == {1}" -f $machine, $ExpectArch)
    }
    finally { $fs.Close() }
}

# Read the expected sha256 for a path (e.g. 'win-x64/sandbox-helper.exe') from a committed SHA256SUMS file.
# Returns $null if the file or the line is absent (so a scratch OutRoot / a stripped tree just skips the check).
function Get-ExpectedSha([string]$SumsFile, [string]$RelPath) {
    if (-not (Test-Path $SumsFile)) { return $null }
    $needle = ($RelPath -replace '\\', '/')
    foreach ($line in Get-Content -LiteralPath $SumsFile) {
        $parts = $line -split '\s+', 2
        if ($parts.Count -eq 2 -and ($parts[1].Trim() -replace '\\', '/') -eq $needle) {
            return $parts[0].Trim().ToLower()
        }
    }
    return $null
}

function Get-Verified([string]$Url, [string]$OutFile, [string]$ExpectedSha) {
    Say "fetch $Url"
    # TLS 1.2 for older PS defaults; Invoke-WebRequest with a progress-less, fast download.
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $oldPref = $ProgressPreference; $ProgressPreference = 'SilentlyContinue'
    try { Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing }
    finally { $ProgressPreference = $oldPref }
    $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $OutFile).Hash.ToLower()
    if ($got -ne $ExpectedSha.ToLower()) {
        throw "SHA-256 mismatch for $Url`n  expected $ExpectedSha`n  got      $got"
    }
    Write-Host "   ok   sha256 $got"
}

#==================================================================================================
# node - fetch the official win-<arch> zip + reshape into the shared bin/ + lib/node_modules/npm layout.
# Mirrors native/node/BUILD.md "Assemble - Windows". NOT byte-reproducible (tar timestamps); the trust
# anchor is the pinned upstream zip SHA-256 (verified above) + the shipped-tarball hash in SHA256SUMS.
#==================================================================================================
function Reconstruct-Node {
    Say "node $NODE_VER (win-$Arch): fetch official zip (hash-pinned) + reshape"
    if (-not (Get-Command $Tar -ErrorAction SilentlyContinue)) {
        throw "tar.exe not found (Windows 10 1803+ ships bsdtar as tar.exe). Needed to write node-win-$Arch.tar.gz."
    }
    $work = Join-Path ([System.IO.Path]::GetTempPath()) ("twkb-native-node-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    try {
        $zip = Join-Path $work "node.zip"
        Get-Verified "https://nodejs.org/dist/v$NODE_VER/node-v$NODE_VER-win-$Arch.zip" $zip $NODE_WIN_SHA[$Arch]
        Expand-Archive -LiteralPath $zip -DestinationPath $work -Force
        $srcDir = Join-Path $work "node-v$NODE_VER-win-$Arch"

        # Shape the shared bundle: slim/bin/node.exe + empty openssl.cnf + slim/lib/node_modules/npm.
        $slim = Join-Path $work 'slim'
        $slimBin = Join-Path $slim 'bin'
        $slimNm = Join-Path $slim 'lib\node_modules'
        New-Item -ItemType Directory -Force -Path $slimBin, $slimNm | Out-Null
        Copy-Item -LiteralPath (Join-Path $srcDir 'node.exe') -Destination (Join-Path $slimBin 'node.exe') -Force
        # Empty openssl.cnf (OPENSSL_CONF points here so OpenSSL never reads a system config - BUILD.md).
        [System.IO.File]::WriteAllText((Join-Path $slimBin 'openssl.cnf'), '')
        # npm only (not the npm.cmd/npx.cmd shims - the core invokes node.exe on npm-cli.js directly).
        Copy-Item -LiteralPath (Join-Path $srcDir 'node_modules\npm') -Destination (Join-Path $slimNm 'npm') -Recurse -Force

        $outDir = Join-Path $NATIVE 'node'
        New-Item -ItemType Directory -Force -Path $outDir | Out-Null
        $outTar = Join-Path $outDir "node-win-$Arch.tar.gz"
        if (Test-Path $outTar) { Remove-Item $outTar -Force }
        # tar czf node-win-<arch>.tar.gz -C slim .  (bsdtar/tar.exe writes forward-slash paths in the tar).
        & $Tar czf $outTar -C $slim .
        if ($LASTEXITCODE -ne 0) { throw "tar failed writing $outTar (exit $LASTEXITCODE)" }

        # Verify the bundle actually runs: extract bin/node.exe and print its version.
        $check = Join-Path $work 'check'
        New-Item -ItemType Directory -Force -Path $check | Out-Null
        & $Tar xzf $outTar -C $check
        $nodeExe = Join-Path $check 'bin\node.exe'
        if (-not (Test-Path $nodeExe)) { throw "reshaped bundle has no bin/node.exe" }
        if ($IsCross) {
            # A foreign-ISA node.exe cannot run here; verify it is a genuine PE for $Arch instead of -v.
            Assert-PeMachine $nodeExe $Arch
            $ver = "v$NODE_VER (not run: cross)"
        }
        else {
            $ver = (& $nodeExe -v).Trim()
            if ($ver -ne "v$NODE_VER") { throw "reshaped node reports $ver, expected v$NODE_VER" }
        }
        $npmCli = Join-Path $check 'lib\node_modules\npm\bin\npm-cli.js'
        if (-not (Test-Path $npmCli)) { throw "reshaped bundle has no lib/node_modules/npm (npm-cli.js missing)" }

        $size = (Get-Item $outTar).Length
        Write-Host "   ok   node $ver; npm present"
        Write-Host "   ->   $outTar  ($([math]::Round($size/1MB,1)) MB)"
    }
    finally {
        Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
    }
}

#==================================================================================================
# toolbox - build the six binaries native/toolbox/win-<arch>/{coreutils,find,xargs,grep,sed}.exe + bsdtar.exe
# NATIVELY on Windows (MSVC), from pinned sources. Peer of the Linux cross-build in native/toolbox/BUILD.md.
#   - coreutils/find/xargs/grep/sed: uutils repos at pinned commits, built with
#     `cargo build --release --target <x86_64|aarch64>-pc-windows-msvc` and RUSTFLAGS=-C target-feature=+crt-static
#     (STATIC CRT - without it the .exe imports VCRUNTIME140.dll, which is not in System32 and breaks the cage)
#     + --remap-path-prefix of the cargo home (no builder home path inside the binaries).
#   - bsdtar.exe: a static zlib (madler) + libarchive at the pinned release, cmake/NMake, /MT, tar+gzip only.
# Not byte-reproducible (Rust/C release builds carry toolchain variation) - trust anchor = the pins +
# native/toolbox/SHA256SUMS. The hard gate here is that every produced binary imports ONLY System32 DLLs.
#==================================================================================================

function FS([string]$p) { return ($p -replace '\\', '/') }   # cmake wants forward slashes (a '\U' etc. is an escape)

# Run a .bat (git/cargo/cmake) and gate on its exit code. cmd relays the child's stderr, which under the
# script's $ErrorActionPreference='Stop' would surface as a terminating error (git/cargo/cmake all write
# progress to stderr) before we could read $LASTEXITCODE - so run these with EAP='Continue' and check the code.
function Invoke-Cmd([string]$Bat, [string]$FailMsg) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & cmd.exe /c "`"$Bat`"" 2>&1 | ForEach-Object { Write-Host ($_ -as [string]) } }
    finally { $ErrorActionPreference = $prev }
    if ($LASTEXITCODE -ne 0) { throw "$FailMsg (exit $LASTEXITCODE)" }
}

# Make a just-installed rustup/cmake visible in THIS shell (their installers set the registry PATH, which a
# running process does not see), then confirm git + cargo + cmake are on PATH.
function Assert-ToolboxToolchain {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $cargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
    $env:Path = (($machine, $user, $cargoBin) | Where-Object { $_ }) -join ';'
    # The C++ workload of VS Build Tools ships its own CMake: use it when none is installed on its own.
    if (-not (Get-Command cmake -ErrorAction SilentlyContinue)) {
        $vsRoot = Join-Path (Split-Path (Find-VcVars).Bat) '..\..\..'
        $vsCmake = Join-Path $vsRoot 'Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin'
        if (Test-Path (Join-Path $vsCmake 'cmake.exe')) { $env:Path += ';' + (Resolve-Path $vsCmake).Path }
    }
    foreach ($t in 'git', 'cargo', 'cmake') {
        if (-not (Get-Command $t -ErrorAction SilentlyContinue)) {
            throw ("'$t' not found on PATH. The toolbox needs git, Rust (rustup -> cargo), and CMake. Install: " +
                "winget install -e --id Rustlang.Rustup ; winget install -e --id Kitware.CMake")
        }
    }
}

# For a cross build, the target's Rust std library must be installed (rustup target add). A missing target
# makes cargo fail late with a confusing "can't find crate for `std`"; check up front with a clear hint.
function Assert-RustTarget([string]$Target) {
    $installed = & rustup target list --installed 2>$null
    if ($LASTEXITCODE -ne 0) { throw "rustup not found on PATH (needed to cross-compile the uutils toolbox)." }
    if ($installed -notcontains $Target) {
        throw ("Rust target '$Target' is not installed (required to cross-build the uutils toolbox). " +
            "Install it with:  rustup target add $Target")
    }
}

# List the DLLs an .exe imports (via dumpbin) and return those that are NOT cage-safe: anything that is
# neither an api-ms-win-* apiset nor present in %SystemRoot%\System32. A non-empty result = a cage break
# (e.g. VCRUNTIME140.dll from a dynamic CRT, or zlib1.dll from a dynamic zlib).
function Get-NonSystem32Deps([string]$Exe, $Vcvars) {
    $prefix = VcVarsCall $Vcvars
    $out = & cmd.exe /c "$prefix >nul 2>&1 && dumpbin /dependents `"$Exe`"" 2>&1
    $bad = @()
    foreach ($line in $out) {
        $m = [regex]::Match([string]$line, '^\s+([A-Za-z0-9_.\-]+\.dll)\s*$')
        if (-not $m.Success) { continue }
        $dll = $m.Groups[1].Value
        if ($dll -like 'api-ms-win-*') { continue }
        # The Visual C++ runtime is NOT part of Windows: a build machine has it in System32 (Visual Studio installs
        # the redistributable there), a user's machine may not - so it never counts as a System32 DLL.
        if ($dll -match '^(vcruntime|msvcp|concrt|vccorlib|vcomp)\d') { $bad += $dll; continue }
        if (-not (Test-Path (Join-Path $env:SystemRoot "System32\$dll"))) { $bad += $dll }
    }
    return , $bad
}

# Build one uutils repo at its pinned commit and copy the expected .exe(s) into $OutDir. For a CROSS
# build ($Vcvars set) the cargo step runs inside the host->target MSVC env so link.exe resolves the
# target-arch import libs; for a native build cargo finds the MSVC linker on its own ($Vcvars is $null).
function Build-UutilsRepo([hashtable]$U, [string]$OutDir, [string]$Work, $Vcvars) {
    $short = $U.Commit.Substring(0, 8)
    Say "toolbox: $($U.Name) @ $short  (cargo --release --target $RUST_TARGET, static CRT)"
    $repo = Join-Path $Work $U.Name
    New-Item -ItemType Directory -Force $repo | Out-Null
    $vcLine = if ($Vcvars) { VcVarsCall $Vcvars } else { 'rem native build: cargo locates MSVC itself' }
    # Keep the builder's home folder out of the binaries: rustc embeds the cargo registry's source paths
    # (panic locations), so map the cargo home to a neutral /cargo (as build-darwin-toolbox.sh does).
    $cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
    # git + cargo run inside cmd so their stderr progress stays out of PowerShell's error stream.
    $bat = Join-Path $Work "$($U.Name).bat"
    $c = @"
@echo off
$vcLine >nul 2>&1
cd /d "$repo" || exit /b 1
git init -q . || exit /b 1
git config core.longpaths true || exit /b 1
git config core.autocrlf false || exit /b 1
git remote add origin $($U.Url) || exit /b 1
git fetch --depth 1 origin $($U.Commit) || exit /b 1
git -c advice.detachedHead=false checkout -q FETCH_HEAD || exit /b 1
set RUSTFLAGS=-C target-feature=+crt-static --remap-path-prefix=$cargoHome=/cargo
cargo build --release --target $RUST_TARGET || exit /b 1
"@
    Set-Content -LiteralPath $bat -Value $c -Encoding ascii
    Invoke-Cmd $bat "$($U.Name): git/cargo build failed"
    $rel = Join-Path $repo "target\$RUST_TARGET\release"
    foreach ($exe in $U.Exes) {
        $srcExe = Join-Path $rel $exe
        if (-not (Test-Path $srcExe)) { throw "$($U.Name): expected output '$exe' not found at $srcExe" }
        Copy-Item -LiteralPath $srcExe -Destination (Join-Path $OutDir $exe) -Force
        Write-Host "   ok   $exe ($([math]::Round((Get-Item $srcExe).Length/1MB,1)) MB)"
    }
}

# Patch libarchive so bsdtar can CREATE an archive inside the cage. Reading files from disk, it asks
# GetDiskFreeSpaceW for the volume's sector size (only to align its reads) and gives up when that fails -
# and an AppContainer may not query the drive root, so every `tar -c` failed with "GetDiskFreeSpace
# failed: 5". The patch keeps 4096 (a multiple of every common sector size) instead. Exact-text match:
# a libarchive bump that changes this code fails here, to be looked at again.
function Set-LibarchiveSectorFallback([string]$Src) {
    $file = Join-Path $Src 'libarchive\archive_read_disk_windows.c'
    $text = [System.IO.File]::ReadAllText($file)
    $nl = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
    $old = (
        "`t    &(t->current_filesystem->bytesPerSector), NULL, NULL)) {",
        "`t`tt->current_filesystem->bytesPerSector = 0;",
        "`t`tarchive_set_error(&a->archive, ARCHIVE_ERRNO_MISC,",
        "                        `"GetDiskFreeSpace failed: %d`", (int)GetLastError());",
        "`t`treturn (ARCHIVE_FAILED);",
        "`t}") -join $nl
    $new = (
        "`t    &(t->current_filesystem->bytesPerSector), NULL, NULL)) {",
        "`t`t/* Tweakable: a sandboxed process may not query the drive root. */",
        "`t`tt->current_filesystem->bytesPerSector = 4096;",
        "`t}") -join $nl
    $at = $text.IndexOf($old)
    if ($at -lt 0 -or $text.IndexOf($old, $at + 1) -ge 0) {
        throw "libarchive patch: the GetDiskFreeSpace block of $file is not the expected one (libarchive changed?)"
    }
    [System.IO.File]::WriteAllText($file, $text.Replace($old, $new))
    Write-Host "   ok   libarchive patched: sector-size fallback (bsdtar -c inside the cage)"
}

# Build a static zlib, then libarchive's bsdtar linked against it (static /MT, tar+gzip only), into $OutDir.
function Build-Bsdtar([string]$OutDir, [string]$Work) {
    Say "toolbox: bsdtar  (libarchive $LIBARCHIVE_VER + static zlib $ZLIB_VER, cmake/MSVC, static /MT)"
    $vcvars = Find-VcVars
    $vcCall = VcVarsCall $vcvars
    # Cross build (host arch != $Arch): tell CMake it is cross-compiling so it does NOT try to RUN a
    # target-arch probe binary (which can't execute on the host). CMAKE_SYSTEM_NAME=Windows +
    # CMAKE_SYSTEM_PROCESSOR sets CMAKE_CROSSCOMPILING=TRUE; the compiler is the amd64_arm64 cross cl
    # already on PATH from vcvarsall. Native build: leave empty (CMake auto-detects the host toolset).
    $crossFlags = if ($IsCross) {
        $proc = @{ 'x64' = 'AMD64'; 'arm64' = 'ARM64' }[$Arch]
        "-DCMAKE_SYSTEM_NAME=Windows -DCMAKE_SYSTEM_PROCESSOR=$proc"
    }
    else { '' }

    # --- static zlib -> zlibstatic.lib ---
    $ztgz = Join-Path $Work 'zlib.tgz'
    Get-Verified "https://github.com/madler/zlib/releases/download/v$ZLIB_VER/zlib-$ZLIB_VER.tar.gz" $ztgz $ZLIB_SHA
    & $Tar xzf $ztgz -C $Work
    if ($LASTEXITCODE -ne 0) { throw "failed to extract zlib" }
    $zsrc = Join-Path $Work "zlib-$ZLIB_VER"
    $zbld = Join-Path $Work 'zbuild'
    $zbat = Join-Path $Work 'zbuild.bat'
    $zc = @"
@echo off
$vcCall >nul 2>&1
cmake -S "$(FS $zsrc)" -B "$(FS $zbld)" -G "NMake Makefiles" -DCMAKE_BUILD_TYPE=Release -DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded -DCMAKE_POLICY_DEFAULT_CMP0091=NEW $crossFlags || exit /b 1
cmake --build "$(FS $zbld)" --target zlibstatic || exit /b 1
"@
    Set-Content -LiteralPath $zbat -Value $zc -Encoding ascii
    Invoke-Cmd $zbat "zlib static build failed"
    $zlibLib = Join-Path $zbld 'zlibstatic.lib'
    if (-not (Test-Path $zlibLib)) { throw "zlibstatic.lib not produced at $zlibLib" }
    # zlib's headers: zlib.h from the source tree + the generated zconf.h from the build tree, in one dir.
    $zinc = Join-Path $Work 'zinc'
    New-Item -ItemType Directory -Force $zinc | Out-Null
    Copy-Item -LiteralPath (Join-Path $zsrc 'zlib.h') -Destination $zinc -Force
    Copy-Item -LiteralPath (Join-Path $zbld 'zconf.h') -Destination $zinc -Force

    # --- libarchive -> bsdtar.exe ---
    $lzip = Join-Path $Work 'libarchive.zip'
    Get-Verified "https://github.com/libarchive/libarchive/releases/download/v$LIBARCHIVE_VER/libarchive-$LIBARCHIVE_VER.zip" $lzip $LIBARCHIVE_SHA
    Expand-Archive -LiteralPath $lzip -DestinationPath $Work -Force
    $lsrc = Join-Path $Work "libarchive-$LIBARCHIVE_VER"
    Set-LibarchiveSectorFallback $lsrc
    $lbld = Join-Path $Work 'lbuild'
    $cfg = "cmake -S `"$(FS $lsrc)`" -B `"$(FS $lbld)`" -G `"NMake Makefiles`" $crossFlags " +
    "-DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded " +
    "-DCMAKE_POLICY_DEFAULT_CMP0091=NEW -DZLIB_INCLUDE_DIR=`"$(FS $zinc)`" -DZLIB_LIBRARY=`"$(FS $zlibLib)`" " +
    "-DENABLE_TEST=OFF -DENABLE_OPENSSL=OFF -DENABLE_LIBXML2=OFF -DENABLE_EXPAT=OFF " +
    "-DENABLE_LZMA=OFF -DENABLE_BZip2=OFF -DENABLE_LZO=OFF -DENABLE_LZ4=OFF -DENABLE_ZSTD=OFF " +
    "-DENABLE_ICONV=OFF -DENABLE_ZLIB=ON -DENABLE_CPIO=OFF -DENABLE_CAT=OFF -DENABLE_UNZIP=OFF -DENABLE_TAR=ON"
    $lbat = Join-Path $Work 'lbuild.bat'
    $lc = @"
@echo off
$vcCall >nul 2>&1
$cfg || exit /b 1
cmake --build "$(FS $lbld)" --target bsdtar || exit /b 1
"@
    Set-Content -LiteralPath $lbat -Value $lc -Encoding ascii
    Invoke-Cmd $lbat "libarchive/bsdtar build failed"
    $btExe = Join-Path $lbld 'bin\bsdtar.exe'
    if (-not (Test-Path $btExe)) { throw "bsdtar.exe not produced at $btExe" }
    Copy-Item -LiteralPath $btExe -Destination (Join-Path $OutDir 'bsdtar.exe') -Force
    Write-Host "   ok   bsdtar.exe ($([math]::Round((Get-Item $btExe).Length/1MB,1)) MB)"
}

# Smoke + cage + integrity checks over the six produced binaries.
function Test-Toolbox([string]$OutDir) {
    Say "toolbox: verify (run + System32-only imports + hash)"
    $vcvars = Find-VcVars
    $sums = Join-Path $CORE_ROOT 'native\toolbox\SHA256SUMS'
    # (exe, argv to prove it runs)
    $checks = @(
        @{ Exe = 'coreutils.exe'; Args = @('ls', '--version') },
        @{ Exe = 'find.exe'; Args = @('--version') },
        @{ Exe = 'xargs.exe'; Args = @('--version') },
        @{ Exe = 'grep.exe'; Args = @('--version') },
        @{ Exe = 'sed.exe'; Args = @('--version') },
        @{ Exe = 'bsdtar.exe'; Args = @('--version') }
    )
    $cageBreaks = @()
    foreach ($ck in $checks) {
        $exe = Join-Path $OutDir $ck.Exe
        if (-not (Test-Path $exe)) { throw "verify: $($ck.Exe) missing from $OutDir" }
        if ($IsCross) {
            # foreign-ISA binary: can't run it here, so assert it is a genuine PE for $Arch instead.
            Assert-PeMachine $exe $Arch
        }
        else {
            # functional smoke (warn-only: uutils sed is alpha and may exit nonzero on a flag)
            $null = & $exe @($ck.Args) 2>&1
            if ($LASTEXITCODE -ne 0) { Write-Warning "$($ck.Exe) $($ck.Args -join ' ') exited $LASTEXITCODE" }
        }
        # cage gate (hard): imports must be System32 / apisets only (works cross - dumpbin reads the PE)
        $bad = Get-NonSystem32Deps $exe $vcvars
        if ($bad.Count -gt 0) {
            $cageBreaks += "$($ck.Exe) -> $($bad -join ', ')"
        }
        # integrity (report only: not byte-reproducible across toolchains)
        $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash.ToLower()
        $expected = Get-ExpectedSha $sums "win-$Arch/$($ck.Exe)"
        $tag = if ($expected) { if ($got -eq $expected) { 'matches committed' } else { 'differs (expected: new toolchain)' } } else { 'no committed hash' }
        Write-Host "   $($ck.Exe): sha256 $got  [$tag]"
    }
    if ($cageBreaks.Count -gt 0) {
        throw ("CAGE BREAK - these binaries import non-System32 DLLs (not shippable):`n   " +
            ($cageBreaks -join "`n   ") + "`n   Rebuild with a static CRT / static zlib (see native/toolbox/BUILD.md).")
    }
    Write-Host "   ok   all six binaries import System32 DLLs only (cage-safe)"
}

function Reconstruct-Toolbox {
    Say "toolbox (win-$Arch): build 6 binaries (5 uutils + bsdtar) from pinned sources"
    Assert-ToolboxToolchain
    # A cross build (host arch != $Arch) needs the target's Rust std + the host->target MSVC cross env;
    # a native build lets cargo find the MSVC linker itself. Resolve the cross env once, up front.
    $vc = if ($IsCross) { Find-VcVars } else { $null }
    if ($IsCross) { Assert-RustTarget $RUST_TARGET }
    $outDir = Join-Path $NATIVE "toolbox\win-$Arch"
    New-Item -ItemType Directory -Force $outDir | Out-Null
    $work = Join-Path ([System.IO.Path]::GetTempPath()) ("twkb-native-tb-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force $work | Out-Null
    try {
        foreach ($u in $UUTILS) { Build-UutilsRepo $u $outDir $work $vc }
        Build-Bsdtar $outDir $work
        Test-Toolbox $outDir
        Write-Host "   ->   6 binaries in $outDir"
    }
    finally {
        Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
    }
}

#==================================================================================================
# sandbox-helper - compile native/sandbox-helper/sandbox-helper-win.c with MSVC into
# native/sandbox-helper/prebuilt/win-<arch>/sandbox-helper.exe, and native/cage-pipe-shim/cage-pipe-shim.cpp
# into cage-pipe-shim.dll BESIDE it (the DLL the helper's --shim injects - sandbox.ts winShimPath). Both
# link the vendored Microsoft Detours (native/detours/, upstream main at 1dbd4ea; compiled here from source -
# no detours.lib).
# Exact commands (native/sandbox-helper/BUILD.md "Build - MSVC, static CRT"), static CRT + /Brepro
# (byte-reproducible WITHIN a given MSVC toolset):
#   cl /c /nologo /W3 /O1 /MT /Gy /Brepro /DWIN32_LEAN_AND_MEAN /D_WIN32_WINNT=0x501 /I..\detours\src ^
#      /Fo<obj>\ ..\detours\src\{detours,modules,disasm,image,creatwth,disolx86,disolx64,disolia64,disolarm,disolarm64}.cpp
#   cl /nologo /W3 /O1 /MT /Brepro /DUNICODE /D_UNICODE /I..\detours\src ^
#      /Fe:prebuilt\win-x64\sandbox-helper.exe sandbox-helper-win.c detours-launch.cpp <obj>\*.obj ^
#      /link userenv.lib advapi32.lib ws2_32.lib user32.lib ole32.lib /Brepro
#   cl /nologo /W3 /O1 /MT /LD /EHsc /Brepro /DUNICODE /D_UNICODE /I..\detours\src ^
#      /Fe:<obj>\cage-pipe-shim.dll ..\cage-pipe-shim\cage-pipe-shim.cpp <obj>\*.obj ^
#      /link advapi32.lib user32.lib /Brepro            (then the .dll alone is copied beside the helper)
# Because /Brepro reproduces byte-for-byte only on the SAME cl version, we assert equality with the committed
# SHA256SUMS when the local toolset matches, and otherwise report the difference (still a valid rebuild -
# the trust anchor is the pinned source + the shipped hash).
#==================================================================================================
function Reconstruct-SandboxHelper {
    Say "sandbox-helper + cage-pipe-shim (win-$Arch): compile with MSVC (/MT /Brepro) + the vendored Detours"
    $srcDir = Join-Path $CORE_ROOT 'native\sandbox-helper'
    $src = Join-Path $srcDir 'sandbox-helper-win.c'
    $launch = Join-Path $srcDir 'detours-launch.cpp'
    $shimSrc = Join-Path $CORE_ROOT 'native\cage-pipe-shim\cage-pipe-shim.cpp'
    $pickSrc = Join-Path $CORE_ROOT 'native\cage-pipe-shim\shim-pick.h'
    $detours = Join-Path $CORE_ROOT 'native\detours\src'
    foreach ($f in @($src, $launch, $shimSrc, $pickSrc, (Join-Path $detours 'detours.h'))) {
        if (-not (Test-Path $f)) { throw "source not found: $f" }
    }
    $vcvars = Find-VcVars
    $vcCall = VcVarsCall $vcvars

    $outDir = Join-Path $NATIVE "sandbox-helper\prebuilt\win-$Arch"
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
    $outExe = Join-Path $outDir 'sandbox-helper.exe'
    $outDll = Join-Path $outDir 'cage-pipe-shim.dll'
    # win-arm64 also ships the x64 shim: Windows on ARM runs x64 programs emulated, and each process of
    # the cage needs the shim built for the CPU it runs as (native/cage-pipe-shim/shim-pick.h).
    $outDllX64 = if ($Arch -eq 'arm64') { Join-Path $outDir 'cage-pipe-shim-x64.dll' } else { $null }
    $outs = @($outExe, $outDll)
    if ($outDllX64) { $outs += $outDllX64 }
    foreach ($o in $outs) { if (Test-Path $o) { Remove-Item $o -Force } }

    # Build in a temp dir so no .obj / .lib / .exp ever lands in the tree; the .exe goes straight to outDir,
    # the .dll is built in the temp dir (cl /LD writes an import .lib + .exp beside it) and copied alone.
    $work = Join-Path ([System.IO.Path]::GetTempPath()) ("twkb-native-sbx-" + [guid]::NewGuid().ToString('N'))
    $obj = Join-Path $work 'detours'
    New-Item -ItemType Directory -Force -Path $obj | Out-Null
    try {
        $bat = Join-Path $work 'compile.bat'
        # Each cl invocation MUST stay on one physical line in the .bat (a split hands cl no source). Build
        # them as single strings, then drop them into a here-string. vcvars' stderr (a harmless "vswhere not
        # recognized" probe when the VS Installer dir is off PATH) is suppressed; a real vcvars failure still
        # surfaces because cl is then not found and the compile fails. The Detours objects get upstream's own
        # defines (its src/Makefile: WIN32_LEAN_AND_MEAN, _WIN32_WINNT=0x501).
        $dtSrcs = @('detours', 'modules', 'disasm', 'image', 'creatwth', 'disolx86', 'disolx64', 'disolia64',
            'disolarm', 'disolarm64') | ForEach-Object { "`"$(Join-Path $detours "$_.cpp")`"" }
        $dtObjs = "`"$obj\*.obj`""
        $clDetours = "cl /c /nologo /W3 /O1 /MT /Gy /Brepro /DWIN32_LEAN_AND_MEAN /D_WIN32_WINNT=0x501 " +
        "/I`"$detours`" /Fo`"$obj\\`" $($dtSrcs -join ' ')"
        $clHelper = "cl /nologo /W3 /O1 /MT /Brepro /DUNICODE /D_UNICODE /I`"$detours`" " +
        "/Fe:`"$outExe`" `"$src`" `"$launch`" $dtObjs " +
        "/link userenv.lib advapi32.lib ws2_32.lib user32.lib ole32.lib /Brepro"
        $clShim = "cl /nologo /W3 /O1 /MT /LD /EHsc /Brepro /DUNICODE /D_UNICODE /I`"$detours`" " +
        "/Fe:`"$work\cage-pipe-shim.dll`" `"$shimSrc`" $dtObjs /link advapi32.lib user32.lib /Brepro"
        $batContent = @"
@echo off
$vcCall >nul 2>&1
cd /d "$work"
$clDetours
if errorlevel 1 exit /b 1
$clHelper
if errorlevel 1 exit /b 1
$clShim
"@
        Set-Content -LiteralPath $bat -Value $batContent -Encoding ascii
        Invoke-Cmd $bat "MSVC compile failed"
        if (-not (Test-Path $outExe)) { throw "compile reported success but $outExe is missing" }
        $builtDll = Join-Path $work 'cage-pipe-shim.dll'
        if (-not (Test-Path $builtDll)) { throw "compile reported success but $builtDll is missing" }
        Copy-Item -LiteralPath $builtDll -Destination $outDll -Force

        if ($outDllX64) {
            # The same Detours objects + shim, compiled again by the x64 toolset (its own vcvars, its
            # own temp folders), the .dll alone copied out.
            $vcCallX64 = VcVarsCall (Find-VcVars 'x64')
            $work64 = Join-Path $work 'x64'
            $obj64 = Join-Path $work64 'detours'
            New-Item -ItemType Directory -Force -Path $obj64 | Out-Null
            $clDetours64 = "cl /c /nologo /W3 /O1 /MT /Gy /Brepro /DWIN32_LEAN_AND_MEAN /D_WIN32_WINNT=0x501 " +
            "/I`"$detours`" /Fo`"$obj64\\`" $($dtSrcs -join ' ')"
            $clShim64 = "cl /nologo /W3 /O1 /MT /LD /EHsc /Brepro /DUNICODE /D_UNICODE /I`"$detours`" " +
            "/Fe:`"$work64\cage-pipe-shim.dll`" `"$shimSrc`" `"$obj64\*.obj`" /link advapi32.lib user32.lib /Brepro"
            $bat64 = Join-Path $work 'compile-x64.bat'
            $bat64Content = @"
@echo off
$vcCallX64 >nul 2>&1
cd /d "$work64"
$clDetours64
if errorlevel 1 exit /b 1
$clShim64
"@
            Set-Content -LiteralPath $bat64 -Value $bat64Content -Encoding ascii
            Invoke-Cmd $bat64 "MSVC compile of the x64 shim failed"
            $builtDll64 = Join-Path $work64 'cage-pipe-shim.dll'
            if (-not (Test-Path $builtDll64)) { throw "compile reported success but $builtDll64 is missing" }
            Copy-Item -LiteralPath $builtDll64 -Destination $outDllX64 -Force
            Assert-PeMachine $outDllX64 'x64'
        }

        # Provenance: record the exact cl version used. Drain cmd's output into a variable FIRST, then
        # match in-memory: piping cmd.exe straight into `Select-Object -First 1` stops the pipeline early,
        # which KILLS cmd.exe and leaves $LASTEXITCODE = -1. On a CROSS build the trailing --check that
        # would otherwise reset it is skipped, so that -1 would leak out as the whole script's exit code.
        $clOut = (& cmd.exe /c "$vcCall >nul 2>&1 && cl 2>&1" )
        $clVer = ($clOut | Select-String 'Version' | Select-Object -First 1)
        Write-Host "   cl   $(($clVer -as [string]).Trim())"

        # The shim has no self-test of its own (it only works injected into a caged program - the
        # Windows-only real-cage test in test/sandbox-win-shim.test.ts covers it); the PE check covers
        # both a native and a cross build.
        Assert-PeMachine $outDll $Arch
        if ($IsCross) {
            # foreign-ISA helper: can't run --check here; assert it is a genuine PE for $Arch instead.
            Assert-PeMachine $outExe $Arch
            Write-Host "   note --check skipped (cross build); run it on real win-$Arch hardware."
        }
        else {
            # Functional check: the helper must be able to create an AppContainer here.
            $check = (& $outExe --check 2>&1 | Out-String).Trim()
            if ($LASTEXITCODE -ne 0 -or $check -notmatch 'appcontainer ok') {
                Write-Warning ("sandbox-helper --check did not report 'appcontainer ok' (got: '$check', exit $LASTEXITCODE). " +
                    "The binary was built; AppContainer may be unavailable in this environment.")
            }
            else {
                Write-Host "   ok   --check -> $check"
            }
        }

        # Integrity: compare against the committed hashes (byte-reproducible under a matching MSVC toolset).
        $sums = Join-Path $srcDir 'prebuilt\SHA256SUMS'
        foreach ($built in $outs) {
            $name = Split-Path -Leaf $built
            $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $built).Hash.ToLower()
            $expected = Get-ExpectedSha $sums "win-$Arch/$name"
            if ($expected) {
                if ($got -eq $expected) {
                    Write-Host "   ok   sha256 $got MATCHES committed SHA256SUMS (byte-reproducible)"
                }
                else {
                    Write-Warning ("sha256 of $name differs from committed SHA256SUMS:`n     built     $got`n     committed $expected`n" +
                        "   This is expected if the local MSVC toolset differs from the one that produced the committed binary; " +
                        "the rebuild is still valid (trust anchor = pinned source + /Brepro).")
                }
            }
            else {
                Write-Host "   note no committed hash to compare (win-$Arch/$name not in SHA256SUMS)"
            }
            Write-Host "   ->   $built  ($([math]::Round((Get-Item $built).Length/1KB,0)) KB, sha256 $got)"
        }
    }
    finally {
        Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
    }
}

#==================================================================================================
# open-with-launcher - compile native/open-with-launcher/open-with-launcher.c with MSVC into
# native/open-with-launcher/prebuilt/win-<arch>/open-with-launcher.exe. Exact command
# (native/open-with-launcher/BUILD.md), a GUI program with a static CRT + /Brepro:
#   cl /nologo /W4 /WX /O1 /MT /Brepro /DUNICODE /D_UNICODE ^
#      /Fe:prebuilt\win-x64\open-with-launcher.exe open-with-launcher.c ^
#      /link /SUBSYSTEM:WINDOWS user32.lib shell32.lib /Brepro
# Same hash rule as the sandbox helper: equal to SHA256SUMS under the same cl version, else reported.
#==================================================================================================
function Reconstruct-OpenWithLauncher {
    Say "open-with-launcher (win-$Arch): compile open-with-launcher.c with MSVC (/MT /Brepro)"
    $srcDir = Join-Path $CORE_ROOT 'native\open-with-launcher'
    $src = Join-Path $srcDir 'open-with-launcher.c'
    if (-not (Test-Path $src)) { throw "source not found: $src" }
    $vcCall = VcVarsCall (Find-VcVars)

    $outDir = Join-Path $NATIVE "open-with-launcher\prebuilt\win-$Arch"
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
    $outExe = Join-Path $outDir 'open-with-launcher.exe'
    if (Test-Path $outExe) { Remove-Item $outExe -Force }

    $work = Join-Path ([System.IO.Path]::GetTempPath()) ("twkb-native-owl-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    try {
        $bat = Join-Path $work 'compile.bat'
        # One physical line for cl (see Reconstruct-SandboxHelper).
        $clCmd = "cl /nologo /W4 /WX /O1 /MT /Brepro /DUNICODE /D_UNICODE " +
        "/Fe:`"$outExe`" `"$src`" /link /SUBSYSTEM:WINDOWS user32.lib shell32.lib /Brepro"
        $batContent = @"
@echo off
$vcCall >nul 2>&1
cd /d "$work"
$clCmd
"@
        Set-Content -LiteralPath $bat -Value $batContent -Encoding ascii
        Invoke-Cmd $bat "MSVC compile failed"
        if (-not (Test-Path $outExe)) { throw "compile reported success but $outExe is missing" }
        # The launcher has no self-test mode (it would start a program); the PE check covers both builds.
        Assert-PeMachine $outExe $Arch

        $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $outExe).Hash.ToLower()
        $expected = Get-ExpectedSha (Join-Path $srcDir 'prebuilt\SHA256SUMS') "win-$Arch/open-with-launcher.exe"
        if ($expected -and $got -eq $expected) {
            Write-Host "   ok   sha256 $got MATCHES committed SHA256SUMS (byte-reproducible)"
        }
        elseif ($expected) {
            Write-Warning ("sha256 differs from committed SHA256SUMS:`n     built     $got`n     committed $expected`n" +
                "   Expected if the local MSVC toolset differs; the rebuild is still valid (pinned source + /Brepro).")
        }
        else {
            Write-Host "   note no committed hash to compare (win-$Arch/open-with-launcher.exe not in SHA256SUMS)"
        }
        Write-Host "   ->   $outExe  ($([math]::Round((Get-Item $outExe).Length/1KB,0)) KB, sha256 $got)"
    }
    finally {
        Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
    }
}

if ($IsCross) {
    Say ("CROSS build: host $HOST_ARCH -> target win-$Arch. Binaries are BUILT + statically inspected " +
        "here (PE machine type + System32-only imports + pinned hashes); the run-smoke gates (node -v, " +
        "toolbox --version, sandbox-helper --check) are SKIPPED and must be run on real win-$Arch hardware.")
}

switch ($Part) {
    'node' { Reconstruct-Node }
    'toolbox' { Reconstruct-Toolbox }
    'sandbox-helper' { Reconstruct-SandboxHelper }
    'open-with-launcher' { Reconstruct-OpenWithLauncher }
    'all' {
        Reconstruct-Node
        Reconstruct-Toolbox
        Reconstruct-SandboxHelper
        Reconstruct-OpenWithLauncher
    }
}
Say "done ($Part, win-$Arch)"
