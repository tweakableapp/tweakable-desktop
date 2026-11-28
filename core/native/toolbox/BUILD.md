# The bundled toolbox (build & verify)

The **toolbox** is the set of shell tools the assistant's confined `run` tool executes (`ls grep sed
find cat tar sha256sum` ...). It ships **once in the core install dir**, is read + execute inside the
confined scope, and runs inside the OS cage with only its own folder in scope.
[`../../src/toolbox.ts`](../../src/toolbox.ts) maps a bare command to the bundled binary for the
machine's `process.platform` + `process.arch`. There are two shapes:

| OS | Toolbox | Invocation |
|---|---|---|
| **Linux** (x86_64, arm64) | one static-musl **`toybox`** (0BSD), all applets | `toybox <cmd>` (multicall) |
| **Windows** (x64, arm64) | **uutils** `coreutils.exe` + `find.exe` / `xargs.exe` (findutils) + `grep.exe` + `sed.exe` (all MIT), **`bsdtar.exe`** (libarchive, BSD-2) | `coreutils.exe <cmd>` (multicall); `find.exe` / `xargs.exe` / `grep.exe` / `sed.exe` / `bsdtar.exe` are the command itself |
| **macOS** (x64, arm64) | the same uutils family + bsdtar as Windows, as native Mach-O binaries (`coreutils` + `find` / `xargs` + `grep` + `sed` + `bsdtar`, no `.exe`) | `coreutils <cmd>` (multicall); `find` / `xargs` / `grep` / `sed` / `bsdtar` are the command itself |

## Keep the whole toolbox permissive (no GPLv2)

Users reshape and reshare apps, and Kits may be sold, so every bundled tool must carry **no
per-distribution copyleft duty**. That is why the Linux box is **toybox (0BSD)** and not busybox
(GPLv2), and why Windows and macOS use the **uutils family (MIT)** + **bsdtar (BSD-2, libarchive)**
rather than busybox-w32 (GPLv2). These licenses are permissive (public-domain-equivalent or
notice-only), so a Kit, paid or free, ships them with no source obligation on its author or on a user
who reshares it.

The `run` tool refuses a command that contains a path, so on Windows and macOS a command with no
permissive provider (`which`, `strings`, `patch`, `wget`) simply does not route: the agent uses the
bundled **node** for those instead.

> **The user never needs a compiler.** The prebuilt binaries ship with the core, which runs the one
> matching the machine's OS + arch. This document is for rebuilding those prebuilts, for verifying
> them (supply-chain trust), and for porting to an OS or architecture that has no prebuilt.

## Bundling tools does NOT weaken the cage

Tool *availability* and the *access boundary* are independent. A bundled `sed` still cannot write
outside the app folder; `toybox grep -r /home` just gets `Permission denied`; `toybox wget
http://<anything>` gets no network unless it goes through the egress broker (toybox `wget` is not
proxy-aware, so under the cage it has no network at all - fail-closed). The OS cage gates what any
tool may *touch*, not whether it exists.

---

# Linux - `toybox`

## Pinned upstream

| | |
|---|---|
| Version | **toybox 0.8.14** |
| Source | `https://landley.net/toybox/downloads/toybox-0.8.14.tar.gz` |
| Source SHA-256 | `827e4cdfd69f5da973e00e2a59b30b3c9857fb7fae74c362fd0b4f96be7929b0` |
| Config | stock `make defconfig` (no applets added or removed) |
| Toolchain | **zig 0.16.0** (`zig cc`, static musl) - the same pin as [`../sandbox-helper/BUILD.md`](../sandbox-helper/BUILD.md) |

## Prebuilt architectures

- **Shipped:** `x86_64` and `aarch64`, in `linux-x86_64/toybox` and `linux-arm64/toybox` (the paths
  `src/toolbox.ts` resolves by `process.arch`).
- **Any other architecture:** build it yourself - the same source + config builds wherever a
  Landlock-capable kernel (>= 5.13) runs.

## Build - static, portable (`zig cc`)

Static linking against **musl** makes one binary per arch that runs on any distro (glibc or musl).
Zig bundles a full cross toolchain, so both arches build on one machine. From this `toolbox/`
directory:

```sh
ver=0.8.14
curl -sO https://landley.net/toybox/downloads/toybox-$ver.tar.gz
echo "827e4cdfd69f5da973e00e2a59b30b3c9857fb7fae74c362fd0b4f96be7929b0  toybox-$ver.tar.gz" | sha256sum -c
tar xzf toybox-$ver.tar.gz && cd toybox-$ver

# zig cc takes a -target, but toybox's make.sh probes $CC as a single executable,
# so wrap it in a one-line script per arch.
printf '#!/bin/sh\nexec zig cc -target x86_64-linux-musl "$@"\n' > /tmp/zcc-x86 && chmod +x /tmp/zcc-x86
printf '#!/bin/sh\nexec zig cc -target aarch64-linux-musl "$@"\n' > /tmp/zcc-arm && chmod +x /tmp/zcc-arm

make distclean; make defconfig
make CC=/tmp/zcc-x86 HOSTCC=cc CFLAGS="-Os -ffunction-sections -fdata-sections" \
     LDFLAGS="--static -s -Wl,--gc-sections" toybox
cp toybox ../linux-x86_64/toybox

make distclean; make defconfig
make CC=/tmp/zcc-arm HOSTCC=cc CFLAGS="-Os -ffunction-sections -fdata-sections" \
     LDFLAGS="--static -s -Wl,--gc-sections" toybox
cp toybox ../linux-arm64/toybox
```

The `aarch64` build prints `strip: Unable to recognise the format ...` and falls back to "using
unstripped". This is harmless: the `-s` linker flag already stripped the binary at link time (`file
linux-arm64/toybox` reports `stripped`).

[`../../tools/kit-packaging/reconstruct-native-linux.sh`](../../tools/kit-packaging/reconstruct-native-linux.sh)
runs the same recipe for the build machine's own arch (together with the other Linux native payloads).

## Verify

```sh
# these are the checksums we shipped
sha256sum -c SHA256SUMS

# prove it runs and caged it stays confined (needs the sandbox-helper prebuilt):
H=../sandbox-helper/prebuilt/linux-x86_64/sandbox-helper
T=linux-x86_64/toybox
"$H" --ro "$(dirname $T)" --rw /tmp -- "$T" echo hello        # -> hello
"$H" --ro "$(dirname $T)" --rw /tmp -- "$T" cat /etc/hostname # -> Permission denied
```

A full toybox build can carry minor toolchain-dependent variation, so byte-identical rebuilds are not
guaranteed. The trust anchor is the **pinned source SHA-256 + stock defconfig + pinned zig**, plus the
shipped-binary hashes in `SHA256SUMS`.

---

# Windows - the uutils family + bsdtar

**Six** binaries go into `win-x64/` and `win-arm64/`. `src/toolbox.ts` maps each bare command to one of
them. Only `coreutils.exe` is a multicall box (`coreutils.exe <cmd>`); every other binary IS its command
(no applet-name argument). uutils/findutils builds **separate `find.exe` + `xargs.exe`** - there is no
multicall `findutils.exe`.

| Binary | Source | License | Serves |
|---|---|---|---|
| `coreutils.exe` (multicall) | [uutils/coreutils](https://github.com/uutils/coreutils) | MIT | the coreutils bulk (`ls cat cp mv rm mkdir chmod cut head tail sort uniq wc od paste seq stat env date printf sha256sum` ...) |
| `find.exe` | [uutils/findutils](https://github.com/uutils/findutils) | MIT | `find` |
| `xargs.exe` | uutils/findutils | MIT | `xargs` |
| `grep.exe` | [uutils/grep](https://github.com/uutils/grep) | MIT | `grep` |
| `sed.exe` | [uutils/sed](https://github.com/uutils/sed) | MIT | `sed` |
| `bsdtar.exe` | [libarchive](https://github.com/libarchive/libarchive) | BSD-2 | `tar` (incl. `.tar.gz`) |

> **Maturity:** uutils coreutils is production-ready (Microsoft ships it as "Coreutils for Windows");
> findutils and grep are beta; sed is the least mature and the most likely to hit an unimplemented
> flag - the agent can fall back to `node -e` for a stream edit sed cannot do.

**The cage requirement:** each binary must load **only System32 DLLs** (which an AppContainer can
already read), so it runs in the win32 cage with no loader or extra DLL to bundle. For the Rust tools
this means a **static CRT** (`+crt-static`): without it the `.exe` imports `VCRUNTIME140.dll`, which is
not part of Windows. A build machine with Visual Studio HAS it in System32 (the redistributable), so a
binary that imports it still runs there and in its cage - check the imports (`dumpbin /dependents`), not a
run; the reconstruct script's gate refuses the Visual C++ runtime DLLs by name.

## Pins

Both arches are built from the same source checkouts:

| Component | Pin |
|---|---|
| uutils/coreutils | commit `c33da236f3171137a81caac9efffd8e798603f81` |
| uutils/findutils | commit `1f19cdd22ec0009b6451510c130437d1204b5106` |
| uutils/grep | commit `7936d44fd1630e08dca714a1f4490cd42cff9237` |
| uutils/sed | commit `3b464d115afddedf2271ff7b3d9564aa2103d752` (release 0.3.0: `-i` takes its suffix only when attached, like GNU) |
| libarchive | **v3.8.9** (`libarchive-3.8.9.zip`, source SHA-256 `7b20200203d08866b62373dd51417798427ec67852928d71f142bfe578e9ea75`) |
| zlib (for bsdtar) | **1.3.1**, static |

**One source patch (Windows bsdtar):** reading files from disk, libarchive asks `GetDiskFreeSpaceW` for the
volume's sector size (only to align its reads) and fails the whole read when that call fails - and an
AppContainer may not query the drive root, so `tar -c` failed in the cage (`GetDiskFreeSpace failed: 5`).
The reconstruct script (`Set-LibarchiveSectorFallback`) replaces that failure with a 4096-byte fallback in
`libarchive/archive_read_disk_windows.c` before building; it refuses to build if the block does not match
exactly (a libarchive bump must look at it again). The Linux cross-build below needs the same edit by hand.

The shipped `win-x64/` + `win-arm64/` binaries come from the native build (below): Rust 1.98.0 `cargo
--target <arch>-pc-windows-msvc` with `+crt-static`, bsdtar with MSVC 14.44 (cmake/NMake, `/MT`, static zlib);
arm64 cross-built on an x64 host. `sed.exe` + `bsdtar.exe` (both arches) were rebuilt later on an ARM64 host
(Rust 1.99.1, MSVC 14.44; arm64 native, x64 cross) for the sed 0.3.0 pin and the libarchive patch; the
other four are unchanged. The five uutils `.exe` of each arch were rebuilt again natively with
`--remap-path-prefix` (no builder home path inside): `win-x64/` on an x64 host (Rust 1.98.0, MSVC 14.44),
`win-arm64/` on an ARM64 host (Rust 1.99.1, MSVC 14.44); both `bsdtar.exe` were kept (C, already clean).
Each imports Windows' own DLLs only (no `VCRUNTIME140.dll`, no CRT).
The Linux cross-build below (Rust + `cargo-xwin` 0.23.0; bsdtar with mingw-w64 / llvm-mingw) is the other way.

The trust anchor is these pins + the shipped-binary hashes in `SHA256SUMS` (Rust and C release builds
carry minor toolchain variation, so byte-identical rebuilds are not guaranteed).

There are two ways to build: cross-compile from Linux (below), or build natively on Windows with
[`../../tools/kit-packaging/reconstruct-native-windows.ps1`](../../tools/kit-packaging/reconstruct-native-windows.ps1)
`-Part toolbox -Arch x64|arm64` (the five uutils tools via `cargo --target <arch>-pc-windows-msvc` +
`crt-static` + `--remap-path-prefix=<cargo home>=/cargo` (no builder home path inside the binaries), bsdtar
via cmake; needs the MSVC build tools, and for arm64 also `rustup target add aarch64-pc-windows-msvc` + the
MSVC ARM64 build tools). On an x64 host the arm64 binaries are
cross-built, so the script checks their PE machine type and imports but skips the `--version` run.

## Build the uutils binaries (cross-compile from Linux with `cargo-xwin`)

One-time toolchain (Debian / Ubuntu):

```sh
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
. "$HOME/.cargo/env"
rustup target add x86_64-pc-windows-msvc
apt-get install -y clang lld                      # the MSVC cross-linker cargo-xwin drives
ln -sf /usr/bin/clang       /usr/local/bin/clang-cl    # Debian ships the driver, not the alias
ln -sf /usr/bin/llvm-lib-14 /usr/local/bin/llvm-lib
ln -sf /usr/bin/llvm-rc-14  /usr/local/bin/llvm-rc
cargo install cargo-xwin                          # downloads the Windows CRT/SDK on first build
```

Then build each repo at its pinned commit, with a static CRT (`cargo xwin` fetches the SDK on first
use and caches it):

```sh
for p in coreutils:c33da236f3171137a81caac9efffd8e798603f81 findutils:1f19cdd22ec0009b6451510c130437d1204b5106 \
         grep:7936d44fd1630e08dca714a1f4490cd42cff9237 sed:3b464d115afddedf2271ff7b3d9564aa2103d752; do
  r=${p%%:*}; c=${p#*:}
  git clone https://github.com/uutils/$r && cd $r && git checkout $c
  RUSTFLAGS="-C target-feature=+crt-static --remap-path-prefix=$HOME/.cargo=/cargo" cargo xwin build --release --target x86_64-pc-windows-msvc
  cd ..
done
# outputs (target/x86_64-pc-windows-msvc/release/):
#   coreutils/  -> coreutils.exe          (multicall)
#   findutils/  -> find.exe, xargs.exe    (separate binaries; ignore locate/updatedb)
#   grep/       -> grep.exe
#   sed/        -> sed.exe
```

For `win-arm64`, do the same with `rustup target add aarch64-pc-windows-msvc` and `--target
aarch64-pc-windows-msvc`. The `lld-link: Cannot use debug info ... .pdb` lines are cosmetic (LNK4099):
the SDK import libraries reference PDBs that are not shipped.

## Build `bsdtar.exe` for x64 (libarchive, static, via mingw-w64)

libarchive is C and ships no prebuilt Windows binary, so cross-build it **static**: then the only DLLs
it loads are System32 ones (`msvcrt` / `kernel32` / `bcrypt`), with no `zlib1.dll` and no mingw runtime
DLL:

```sh
apt-get install -y gcc-mingw-w64-x86-64 cmake libz-mingw-w64-dev make
curl -sL -o libarchive-3.8.9.zip \
  https://github.com/libarchive/libarchive/releases/download/v3.8.9/libarchive-3.8.9.zip
unzip -q libarchive-3.8.9.zip && cd libarchive-3.8.9 && mkdir build-win && cd build-win
cmake .. -G "Unix Makefiles" \
  -DCMAKE_SYSTEM_NAME=Windows \
  -DCMAKE_C_COMPILER=x86_64-w64-mingw32-gcc \
  -DCMAKE_RC_COMPILER=x86_64-w64-mingw32-windres \
  -DCMAKE_FIND_ROOT_PATH=/usr/x86_64-w64-mingw32 \
  -DCMAKE_FIND_ROOT_PATH_MODE_PROGRAM=NEVER \
  -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=ONLY \
  -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=ONLY \
  -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
  -DZLIB_LIBRARY=/usr/x86_64-w64-mingw32/lib/libz.a \
  -DCMAKE_EXE_LINKER_FLAGS="-static -s" \
  -DCMAKE_C_STANDARD_LIBRARIES="-lbcrypt" \
  -DENABLE_TEST=OFF -DENABLE_OPENSSL=OFF -DENABLE_LIBXML2=OFF -DENABLE_EXPAT=OFF \
  -DENABLE_LZMA=OFF -DENABLE_BZip2=OFF -DENABLE_LZO=OFF -DENABLE_LZ4=OFF -DENABLE_ZSTD=OFF \
  -DENABLE_ICONV=OFF -DENABLE_CNG=OFF -DENABLE_ZLIB=ON \
  -DENABLE_CPIO=OFF -DENABLE_CAT=OFF -DENABLE_UNZIP=OFF -DENABLE_TAR=ON
make bsdtar          # -> bin/bsdtar.exe (imports only bcrypt.dll/kernel32.dll/msvcrt.dll)
```

`-lbcrypt` must go in `CMAKE_C_STANDARD_LIBRARIES` (appended last), not in the linker flags, or
`BCryptGenRandom` stays unresolved. This build does plain tar + gzip; the other compressors are off to
keep it self-contained (add `-DENABLE_ZSTD=ON` etc. with their static mingw libraries if one is
needed). The result imports only `bcrypt.dll` / `kernel32.dll` / `msvcrt.dll` (all System32).

## Build `bsdtar.exe` for arm64 (llvm-mingw)

Debian ships no `gcc-mingw-w64-aarch64`, so use [llvm-mingw](https://github.com/mstorsjo/llvm-mingw)
(a self-contained LLVM cross toolchain, UCRT) and cross-build a static zlib for it first:

```sh
# 1. toolchain
curl -sLO https://github.com/mstorsjo/llvm-mingw/releases/download/20260616/llvm-mingw-20260616-ucrt-ubuntu-22.04-x86_64.tar.xz
tar xf llvm-mingw-*.tar.xz && export PATH="$PWD/llvm-mingw-20260616-ucrt-ubuntu-22.04-x86_64/bin:$PATH"

# 2. static zlib for aarch64 (official tarball; sha256 9a93b2b7...df23)
curl -sLO https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz
tar xzf zlib-1.3.1.tar.gz && ( cd zlib-1.3.1 && make -f win32/Makefile.gcc PREFIX=aarch64-w64-mingw32- libz.a )

# 3. libarchive bsdtar - same cmake as x64 but the aarch64 clang + that libz.a
cd libarchive-3.8.9 && mkdir build-arm64 && cd build-arm64
cmake .. -G "Unix Makefiles" \
  -DCMAKE_SYSTEM_NAME=Windows -DCMAKE_SYSTEM_PROCESSOR=ARM64 \
  -DCMAKE_C_COMPILER=aarch64-w64-mingw32-clang \
  -DCMAKE_RC_COMPILER=aarch64-w64-mingw32-windres \
  -DCMAKE_FIND_ROOT_PATH_MODE_PROGRAM=NEVER \
  -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
  -DZLIB_LIBRARY=/path/to/zlib-1.3.1/libz.a -DZLIB_INCLUDE_DIR=/path/to/zlib-1.3.1 \
  -DCMAKE_EXE_LINKER_FLAGS="-static -s" -DCMAKE_C_STANDARD_LIBRARIES="-lbcrypt" \
  -DENABLE_TEST=OFF -DENABLE_OPENSSL=OFF -DENABLE_LIBXML2=OFF -DENABLE_EXPAT=OFF \
  -DENABLE_LZMA=OFF -DENABLE_BZip2=OFF -DENABLE_LZO=OFF -DENABLE_LZ4=OFF -DENABLE_ZSTD=OFF \
  -DENABLE_ICONV=OFF -DENABLE_CNG=OFF -DENABLE_ZLIB=ON \
  -DENABLE_CPIO=OFF -DENABLE_CAT=OFF -DENABLE_UNZIP=OFF -DENABLE_TAR=ON
make bsdtar    # -> bin/bsdtar.exe (Aarch64; imports UCRT api-ms-win-crt-*.dll + kernel32 + bcrypt)
```

The arm64 binary is UCRT-based (llvm-mingw), so it imports the `api-ms-win-crt-*.dll` UCRT API sets
instead of `msvcrt.dll`. Both are System32 on every Windows 10+ / ARM64 machine, so the cage
requirement (only System32 DLLs) holds either way.

## Place + record

Copy the six into `native/toolbox/win-x64/` (or `win-arm64/`) with the exact names above, then append
their hashes:

```sh
sha256sum win-x64/*.exe >> SHA256SUMS && sha256sum -c SHA256SUMS
```

## Verify

Confirm each binary imports only System32 DLLs (no third-party DLL the cage would block, no
`VCRUNTIME140.dll`), then run it on Windows (or under wine) - the binaries do not run on Linux:

```sh
x86_64-w64-mingw32-objdump -p win-x64/bsdtar.exe | grep 'DLL Name'   # only *.dll from System32
# on Windows: coreutils.exe ls --version ; find.exe --version ; grep.exe --version ;
#             sed.exe --version ; xargs.exe --version ; bsdtar.exe --version
```

Run the import check on all six. The cage proof is the same as on Linux, through the win32
AppContainer backend: a caged `grep.exe` reaching outside the app scope gets access-denied, exactly as
toybox does under Landlock. [`../../tools/verify-win-cage/`](../../tools/verify-win-cage/) is the
harness that runs the bundled node + npm inside the AppContainer cage on a Windows machine.

---

# macOS - the uutils family + bsdtar (arm64 + x64)

The macOS toolbox is the **same six-binary set as Windows**, built as **Mach-O** binaries in
`darwin-arm64/` (Apple Silicon) and `darwin-x64/` (Intel). `src/toolbox.ts` maps each bare command to
one of them; only `coreutils` is a multicall box (`coreutils <cmd>`), the rest ARE their command. Both
arches match the bundled darwin node. If an arch's binaries are missing, the command resolves to "not
built" and the agent falls back to `node`.

| Binary | Source | License | Serves |
|---|---|---|---|
| `coreutils` (multicall) | [uutils/coreutils](https://github.com/uutils/coreutils) | MIT | the coreutils bulk (`ls cat cp mv rm mkdir chmod cut head tail sort uniq wc od paste seq stat env date printf sha256sum` ...) |
| `find` | [uutils/findutils](https://github.com/uutils/findutils) | MIT | `find` |
| `xargs` | uutils/findutils | MIT | `xargs` |
| `grep` | [uutils/grep](https://github.com/uutils/grep) | MIT | `grep` |
| `sed` | [uutils/sed](https://github.com/uutils/sed) | MIT | `sed` |
| `bsdtar` | [libarchive](https://github.com/libarchive/libarchive) | BSD-2 | `tar` (incl. `.tar.gz`) |

## Build ON a Mac (not a Linux cross-build)

**Apple Silicon requires every executable to carry at least an ad-hoc code signature**, or the kernel
kills it on launch (`killed: 9`). A native link on the Mac ad-hoc-signs arm64 binaries automatically,
so a Mac build works and can be verified on the spot. A Linux cross-build (cargo-zigbuild +
`rcodesign`) is possible but produces binaries that cannot be run or checked there, so the toolbox is
built on a Mac.

Cross-**arch** on a Mac is fine: Apple's clang / ld64 emit `-arch x86_64` out of the box and
`codesign` / `otool` work on any arch, so an Apple Silicon Mac produces the **x64 (Intel)** set with
`./build-darwin-toolbox.sh x64`. With Rosetta 2 installed the x64 binaries can also be run-checked on
an arm64 Mac; without it they still build and sign, only the run check is skipped.

**Pins:** the same upstream commits as the Windows binaries, so behaviour matches across platforms:
coreutils `c33da236`, findutils `1f19cdd2`, grep `7936d44f`, sed `3b464d11` = release 0.3.0 (full hashes in the
Windows table above and in the script), libarchive **v3.8.9**.

**Toolchain - no Homebrew needed:** the **Xcode Command Line Tools** (`xcode-select --install` - git,
cc, make, codesign, otool) and **Rust** (https://rustup.rs). The five uutils tools build with `cargo`;
`bsdtar` builds from libarchive with autotools (`./configure && make`, which needs only cc + make from
the Command Line Tools). If the bsdtar build fails, the script still ships the other five and the agent
falls back to `node` for tar.

## Build

[`build-darwin-toolbox.sh`](build-darwin-toolbox.sh) does the whole build. It runs from any directory
(it works in its own `native/toolbox/` folder). It adds `--remap-path-prefix=$HOME/.cargo=/cargo` to
`RUSTFLAGS` itself: without it, every uutils binary embeds the builder's own `$HOME/.cargo` path (the
source paths of the crates in the cargo registry, kept for panic messages):

```sh
./build-darwin-toolbox.sh        # this Mac's own arch
./build-darwin-toolbox.sh x64    # cross-arch: the Intel set
```

The script:

1. preflights the tools it needs (and, for a cross-arch build, runs `rustup target add <triple>`);
2. clones the four uutils repos at the pinned commits and builds them with `cargo build --release
   --target <triple>`;
3. builds `bsdtar` from libarchive 3.8.9 (libarchive linked statically, tar + gzip only, gzip through
   the system `libz`);
4. copies all six into `darwin-<arch>/`, ad-hoc signs them, and replaces that arch's lines in
   `SHA256SUMS`;
5. prints each binary's `otool -L` and runs a quick `--version` check.

A uutils binary that already exists in `darwin-<arch>/` is NOT rebuilt (so a re-run that only retries
bsdtar is quick). To rebuild from the pinned sources, for example after a pin change, add `REBUILD=1`:

```sh
REBUILD=1 ./build-darwin-toolbox.sh
```

[`../../tools/kit-packaging/reconstruct-native-mac.sh`](../../tools/kit-packaging/reconstruct-native-mac.sh)
calls this script to rebuild the macOS native payloads.

## Verify

```sh
sha256sum -c SHA256SUMS                       # or: shasum -a 256 -c SHA256SUMS
# each must link ONLY /usr/lib + /System frameworks (so the cage, which grants no /usr read, still
# lets dyld resolve them from the shared cache - exactly as the bundled darwin node does):
for b in coreutils find xargs grep sed bsdtar; do otool -L "darwin-arm64/$b"; done
darwin-arm64/coreutils ls --version ; darwin-arm64/grep --version ; darwin-arm64/bsdtar --version
# darwin-x64: same checks; running them on an arm64 Mac needs Rosetta 2 (otool -L works regardless).
# no builder path embedded (expect 0 for each binary):
for b in darwin-*/*; do printf '%s: ' "$b"; strings -a "$b" | grep -c "$HOME" ; done
```

The cage proof mirrors Linux and Windows, through the macOS Seatbelt backend (`sandbox-exec`): a caged
tool reaching outside the app scope gets a permission error, exactly as toybox does under Landlock.
