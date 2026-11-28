#!/bin/sh
# SPDX-License-Identifier: LicenseRef-Tweakable
# Copyright (c) Tweakable - https://tweakable.app/license

# build-darwin-toolbox.sh [arm64|x64] - build the macOS toolbox ON a Mac (default: this Mac's arch).
#
# The macOS toolbox is the SAME permissive set as Windows (see BUILD.md): the uutils family
# (coreutils multicall + find/xargs/grep/sed, MIT) plus bsdtar (libarchive, BSD-2). This builds all
# six as Mach-O binaries for the requested arch, pinned to the SAME upstream commits as the committed
# Windows binaries so behavior matches across platforms, drops them in ./darwin-<arch>/, and records
# their hashes in ./SHA256SUMS.
#
# Why build ON a Mac (not cross-build from Linux): Apple Silicon requires every executable to carry
# at least an ad-hoc code signature or the kernel kills it ("killed: 9"). The native linker
# ad-hoc-signs arm64 binaries automatically, so a native build "just works" and is verifiable on the
# spot; a Linux cross-build would be unsigned and unverifiable here.
#
# Cross-ARCH on a Mac is fine though: Apple's clang/ld64 build `-arch x86_64` out of the box, so an
# Apple Silicon Mac can produce the x64 (Intel) toolbox with `./build-darwin-toolbox.sh x64` (Rust
# side needs `rustup target add x86_64-apple-darwin` - the preflight handles it). With Rosetta 2
# installed the x64 binaries can even be run-verified on the arm64 Mac; without it they still build
# and sign fine, only the final run check is skipped.
#
# Runs from anywhere - it cd's into its own directory (native/toolbox/).
set -eu

# Always operate from this script's own directory (native/toolbox/), so it can be launched by any
# path from any CWD without scattering darwin-<arch>/ + SHA256SUMS somewhere else.
cd "$(dirname "$0")"

# --- Arch ----------------------------------------------------------------------------------------
# `arm64` or `x64` (our folder names, matching src/toolbox.ts DARWIN_ARCH_DIR). Default = this
# Mac's own arch. cargo always gets --target (binaries in target/<triple>/release/); building the
# NON-native arch also gives bsdtar's configure --host (cross mode), and `cc -arch` picks the arch.
A="${1:-}"
if [ -z "$A" ]; then
  case "$(uname -m)" in
    arm64) A=arm64 ;;
    x86_64) A=x64 ;;
    *) echo "error: unsupported Mac arch $(uname -m)" >&2; exit 1 ;;
  esac
fi
case "$A" in
  arm64) TRIPLE=aarch64-apple-darwin; CCARCH=arm64 ;;
  x64) TRIPLE=x86_64-apple-darwin; CCARCH=x86_64 ;;
  *) echo "usage: $0 [arm64|x64]" >&2; exit 1 ;;
esac
# Native build = the requested arch is this Mac's arch. It only changes bsdtar's configure (no
# --host) and the label below; cargo builds with --target $TRIPLE either way.
NATIVE=0
case "$(uname -m)/$A" in arm64/arm64|x86_64/x64) NATIVE=1 ;; esac
echo ">> Building the darwin-$A toolbox ($TRIPLE, $([ "$NATIVE" = 1 ] && echo native || echo cross-arch))..."
# Keep the builder's home folder out of the binaries: rustc embeds the cargo registry's source paths
# (panic locations), so map $HOME/.cargo to a neutral /cargo.
export RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }--remap-path-prefix=$HOME/.cargo=/cargo"

# --- Preflight ------------------------------------------------------------------------------------
# HARD requirements build the 5 uutils tools (the bulk of the toolbox) + sign/verify. bsdtar (tar) is
# built from libarchive via autotools (./configure && make), needing only make + cc, which the Xcode
# Command Line Tools already provide - no Homebrew/cmake. If the bsdtar build is somehow unavailable
# or fails, we still ship 5/6 and the agent falls back to node for tar.
missing=''
for t in git curl cargo codesign otool; do
  command -v "$t" >/dev/null 2>&1 || missing="$missing $t"
done
if [ -n "$missing" ]; then
  echo "error: missing required tool(s):$missing" >&2
  echo "" >&2
  echo "Install what is missing, then re-run this script:" >&2
  case "$missing" in *cargo*)
    echo "  - Rust (cargo):   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y" >&2
    echo "                    then, in THIS shell:  . \"\$HOME/.cargo/env\"" >&2 ;;
  esac
  case "$missing" in *codesign*|*otool*|*git*)
    echo "  - Xcode CLT:      xcode-select --install   (provides git, codesign, otool)" >&2 ;;
  esac
  exit 1
fi
# A cross-arch build needs the other arch's Rust std. `rustup target add` is idempotent + quick;
# a rustup-less cargo (e.g. Homebrew rust) can't add targets, so fail with the fix spelled out.
if [ "$NATIVE" != 1 ]; then
  if command -v rustup >/dev/null 2>&1; then
    rustup target add "$TRIPLE" >/dev/null
  else
    echo "error: cross-arch build needs the $TRIPLE Rust std, but rustup is not installed" >&2
    echo "  install Rust via rustup (https://rustup.rs), or run this script on a $A Mac" >&2
    exit 1
  fi
fi

DIR=darwin-$A
mkdir -p "$DIR"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Pinned upstreams - keep in sync with BUILD.md (same commits as the committed Windows binaries).
CO=c33da236f3171137a81caac9efffd8e798603f81   # uutils/coreutils
FU=1f19cdd22ec0009b6451510c130437d1204b5106   # uutils/findutils
GR=7936d44fd1630e08dca714a1f4490cd42cff9237   # uutils/grep
SE=3b464d115afddedf2271ff7b3d9564aa2103d752   # uutils/sed
LA=3.8.9                                       # libarchive (bsdtar)

echo ">> Building the uutils binaries (cargo build --release for $TRIPLE; ad-hoc signed below)..."
build_uutils() { # <repo> <commit> <binary...>
  repo="$1"; commit="$2"; shift 2
  # Skip if every target binary is already built (so a re-run to add bsdtar doesn't rebuild the
  # uutils). Set REBUILD=1 to force a clean rebuild from the pinned source.
  if [ "${REBUILD:-0}" != 1 ]; then
    have_all=1
    for b in "$@"; do [ -x "$DIR/$b" ] || have_all=0; done
    [ "$have_all" = 1 ] && { echo "   ($repo: already built - skipping; REBUILD=1 to force)"; return; }
  fi
  git clone --quiet "https://github.com/uutils/$repo" "$work/$repo"
  # An explicit --target keeps host build scripts native while the shipped binaries get $TRIPLE
  # (cargo's standard cross layout: binaries under target/$TRIPLE/release/).
  ( cd "$work/$repo" && git checkout --quiet "$commit" \
    && cargo build --release --quiet --target "$TRIPLE" )
  for b in "$@"; do cp "$work/$repo/target/$TRIPLE/release/$b" "$DIR/$b"; done
}
build_uutils coreutils "$CO" coreutils
build_uutils findutils "$FU" find xargs
build_uutils grep "$GR" grep
build_uutils sed "$SE" sed
BUILT='coreutils find xargs grep sed'

echo ">> Building bsdtar from libarchive $LA (static, autotools; needs only Xcode CLT)..."
la_log="/tmp/tweakable-bsdtar-build.$$.log" # outside $work so it survives the cleanup trap
build_bsdtar() { # returns 0 + leaves a Mach-O at "$DIR/bsdtar" on success
  command -v make >/dev/null 2>&1 || { echo "make not found (Xcode CLT)"; return 1; }
  curl -sSL -o "$work/la.tar.gz" \
    "https://github.com/libarchive/libarchive/releases/download/v$LA/libarchive-$LA.tar.gz" || return 1
  tar xzf "$work/la.tar.gz" -C "$work" || return 1
  src="$work/libarchive-$LA"
  # Static libarchive, tar only, gzip via the system libz. All other formats/compressors off so the
  # binary stays lean and links only system dylibs (libSystem + libz, both in the dyld shared cache).
  # Cross-arch: --host flips configure into cross mode (test binaries are compiled, never run) and
  # `cc -arch` makes Apple's clang emit the other arch; the macOS SDK's libs are fat, so linking
  # x86_64 on an arm64 Mac needs nothing extra. Native: no --host (plain native configure).
  host_flag=''
  [ "$NATIVE" != 1 ] && host_flag="--host=$TRIPLE"
  # shellcheck disable=SC2086
  ( cd "$src" && ./configure $host_flag CC="cc -arch $CCARCH" --disable-shared --enable-static \
      --disable-bsdcpio --disable-bsdcat --disable-bsdunzip \
      --without-bz2lib --without-libb2 --without-iconv --without-lz4 --without-zstd \
      --without-lzo2 --without-lzma --without-cng --without-openssl --without-xml2 \
      --without-expat --without-nettle \
    && make -j"$(sysctl -n hw.ncpu 2>/dev/null || echo 2)" ) >"$la_log" 2>&1 || return 1
  # libtool may leave the real Mach-O in .libs/; pick whichever actually is one.
  for cand in "$src/bsdtar" "$src/.libs/bsdtar"; do
    [ -f "$cand" ] && file "$cand" | grep -q 'Mach-O' && { cp "$cand" "$DIR/bsdtar"; return 0; }
  done
  return 1
}
if build_bsdtar; then
  BUILT="$BUILT bsdtar"
else
  echo ">> WARN: bsdtar build unavailable/failed - shipping 5/6; the agent falls back to node for" >&2
  echo ">>       tar. See the log if you want to diagnose: $la_log" >&2
fi

echo ">> Ad-hoc signing + marking executable (belt-and-suspenders; the linker usually already signs)..."
for b in $BUILT; do
  chmod +x "$DIR/$b"
  codesign --sign - --force "$DIR/$b" >/dev/null 2>&1 || true
done

echo ">> Recording hashes in SHA256SUMS..."
# Idempotent: drop any prior darwin-$A/ lines so re-runs don't accumulate duplicates.
if [ -f SHA256SUMS ]; then
  grep -Fv "$DIR/" SHA256SUMS > "$work/sums" || true
  mv "$work/sums" SHA256SUMS
fi
paths=''
for b in $BUILT; do paths="$paths $DIR/$b"; done
if command -v sha256sum >/dev/null 2>&1; then
  # shellcheck disable=SC2086
  sha256sum $paths >> SHA256SUMS
else
  # shellcheck disable=SC2086
  shasum -a 256 $paths >> SHA256SUMS
fi

echo ">> Done. Built into $DIR/:"
ls -la "$DIR"
echo ">> Sanity: each is a $CCARCH Mach-O and links ONLY /usr/lib + /System frameworks (cage-safe):"
for b in $BUILT; do
  echo "--- $b ($(lipo -archs "$DIR/$b" 2>/dev/null || echo '?')) ---"
  otool -L "$DIR/$b" | tail -n +2
done
# Cross-arch (x64 on an arm64 Mac) runs only under Rosetta 2 - if it is not installed the exec
# fails ("Bad CPU type"); the binaries are still fine, so a failed run check is a warning here.
echo ">> Quick run check:"
if run_out="$("$DIR/coreutils" ls --version 2>/dev/null)"; then
  echo "$run_out" | head -1
  [ -x "$DIR/bsdtar" ] && "$DIR/bsdtar" --version || true
else
  echo ">> WARN: could not run the $A binaries on this $(uname -m) Mac. For a cross-arch build" >&2
  echo ">>       that usually just means Rosetta 2 is absent (softwareupdate --install-rosetta" >&2
  echo ">>       to run-verify here); the build + signatures above are still valid." >&2
fi
