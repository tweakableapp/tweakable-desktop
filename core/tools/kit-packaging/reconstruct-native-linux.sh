#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-Tweakable
# Copyright (c) Tweakable - https://tweakable.app/license

# reconstruct-native-linux.sh - rebuild core/native/ for THIS machine's arch from pinned, hash-verified
# upstreams, so a SOURCE-ONLY tree (native/ binaries stripped) can be built + validated + signed without
# trusting any committed binary. See native/*/BUILD.md.
#
#   node runtime   - FETCH the official node-musl build + Alpine musl/libgcc/libstdc++ (ALL SHA-256 pinned)
#                    and assemble into native/node/node-linux-<da>.tar.gz. These are third-party OFFICIAL
#                    prebuilts we hash-verify (the allowed exception): node is NOT compiled, only downloaded
#                    + repackaged, exactly like Electron/Chromium.
#   toybox         - FETCH the pinned source tarball + COMPILE static-musl -> native/toolbox/linux-<da>/toybox.
#   sandbox-helper - COMPILE the committed native/sandbox-helper/sandbox-helper.c static-musl ->
#                    native/sandbox-helper/prebuilt/linux-<da>/sandbox-helper.
#   build toolchain- PLACE the verbatim zig tarball + FETCH the verbatim CPython tarball + node headers
#                    (all hash-pinned OFFICIAL prebuilts) + COMPILE GNU make static-musl (zig), then
#                    regenerate native/{toolchain,node}/SHA256SUMS. build-core.mjs verifies + extracts
#                    these (toolchain/<arch>/{zig,python}, node/headers, toolchain/make/linux-<da>/make);
#                    without them assertToolchainComplete refuses to package a Core with no on-device
#                    native-addon toolchain (native/toolchain/BUILD.md).
#
# The two COMPILES use zig (as native/*/BUILD.md pins: zig 0.16.0, static musl) - zig bundles the kernel
# headers + a self-consistent musl, so toybox builds cleanly. The sandbox helper rebuilds BYTE-IDENTICAL to the
# committed binary (verifiable vs native/sandbox-helper/prebuilt/SHA256SUMS); toybox builds from the same pinned
# inputs, but a byte-identical toybox is not guaranteed (native/toolbox/BUILD.md). It builds for the CURRENT arch (uname -m); under
# `docker buildx --platform=linux/arm64` the whole container is emulated arm64, so this produces arm64
# binaries. It OVERWRITES the arch outputs it produces (safe: rebuilt from the pinned inputs).
# Needs: curl, tar (with xz), make, a C compiler (HOSTCC=cc), binutils (strip). zig is downloaded + pinned.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE_ROOT="$(cd "$HERE/../.." && pwd)" # core
NATIVE="$CORE_ROOT/native"

NODE_VER=22.23.2
TOYBOX_VER=0.8.14
TOYBOX_SRC_SHA=827e4cdfd69f5da973e00e2a59b30b3c9857fb7fae74c362fd0b4f96be7929b0
ZIG_VER=0.16.0
# The build TOOLCHAIN (native/toolchain/BUILD.md): CPython (python-build-standalone),
# GNU make (built static with zig), and the node headers - all hash-pinned, so a source-only
# tree (native/toolchain + node/*headers tarballs stripped) can be rebuilt here for
# build-core.mjs to verify + extract (else build-linux-kit.mjs assertToolchainComplete fails).
PYTHON_REL=20260901
PYTHON_VER=3.12.14
MAKE_VER=4.4.1
MAKE_SRC_SHA=dd16fb1d67bfab79a72f5e8390735c49e3e8e70b4945a15ab1f81ddb78658fb3
NODE_HEADERS_SHA=daaf13ec5d45a38bbcfcff06d0723f72a6813b89ab27bb5af2ac8e1f6259dde0
ALPINE_REL=v3.21
MUSL_VER=1.2.5-r11
LIBGCC_VER=14.2.0-r4
LIBSTDCXX_VER=14.2.0-r4
LIBSTDCXX_SO=libstdc++.so.6.0.33 # matches libstdc++ 14.2.0

# Three arch tokens (see native/node/BUILD.md): NA = node upstream (x64/arm64); MA = musl loader + Alpine
# apks + the zig target triple (x86_64/aarch64); DA = our dir + tarball name (x86_64/arm64). x64 collapses
# NA!=MA==DA; arm64 differs on all three.
case "$(uname -m)" in
x86_64)
	NA=x64 MA=x86_64 DA=x86_64
	NODE_SHA=396e11ee609eb2e5cb990f045c4d037aa47b2c247f3cecb01c5c162e33ffa9af
	MUSL_SHA=61e84757a8bfbc0d7fa8f4ce6de9cd4d791714369d78f6a08e5b03510fb2a623
	LIBGCC_SHA=8675867db77b5af11b88fd19186450333202d94cccd84a76a066dccd5b6e8cf1
	LIBSTDCXX_SHA=5899f66390aba2ac908f0912fc62a49775830f523fa38fab406c1761821dfb07
	ZIG_SHA=70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00
	PYTHON_SHA=1f37044c8cdbd74d5ee112a753c65ef209fedd169c98f3e4e748a93e27eb27a4
	;;
aarch64)
	NA=arm64 MA=aarch64 DA=arm64
	NODE_SHA=b7a1a2b1c7c76e47550f17764676939840e0a64b4d04bdd375a4ac14bccaa8d8
	MUSL_SHA=721010e6bff908878d9c527428598661be59dde0d9f013f8431d01fd4dd16652
	LIBGCC_SHA=7cfdc00f102d3b98fe563b31e7a59a7b7ab61850c1751915f34e419e83ef2653
	LIBSTDCXX_SHA=93dded5af4e42ca59a2e981ffc5acc59c5d7110cec4adaeb15b84dc224526b63
	ZIG_SHA=ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17
	PYTHON_SHA=a0ad6f01b9204eba573a08927097b78143c564f98bea68a41ea1e172f041da3a
	;;
*)
	echo "reconstruct-native-linux: unsupported arch $(uname -m) (this recipe builds linux x86_64 / aarch64)" >&2
	exit 1
	;;
esac

# Toolchain tarball names build-core.mjs verifies + extracts (native/toolchain/BUILD.md).
ZIG_TARBALL="zig-$MA-linux-$ZIG_VER.tar.xz"
PYTHON_TARBALL="cpython-$PYTHON_VER+$PYTHON_REL-$MA-unknown-linux-musl-install_only_stripped.tar.gz"
NODE_HEADERS_TARBALL="node-v$NODE_VER-headers.tar.gz"

WORKROOT="$(mktemp -d)"
trap 'rm -rf "$WORKROOT"' EXIT
ZIG=""
ZIG_TAR="" # path to the downloaded zig tarball (kept, so we can also PLACE it under native/toolchain)

say() { printf '\n[native] %s\n' "$*"; }
need() { command -v "$1" >/dev/null 2>&1 || {
	echo "reconstruct-native-linux: missing tool '$1' (install $2)" >&2
	exit 1
}; }
fetch() { # url out sha256
	curl -fsSL --retry 3 -o "$2" "$1"
	echo "$3  $2" | sha256sum -c - >/dev/null || {
		echo "SHA-256 mismatch for $1" >&2
		exit 1
	}
}
ensure_zig() { # download + verify zig once (the pinned static-musl cross toolchain)
	[ -n "$ZIG" ] && return
	say "zig $ZIG_VER ($MA): fetch pinned toolchain"
	ZIG_TAR="$WORKROOT/$ZIG_TARBALL"
	fetch "https://ziglang.org/download/$ZIG_VER/$ZIG_TARBALL" "$ZIG_TAR" "$ZIG_SHA"
	tar xJf "$ZIG_TAR" -C "$WORKROOT"
	ZIG="$WORKROOT/zig-$MA-linux-$ZIG_VER/zig"
	"$ZIG" version >/dev/null
}

need curl curl
need tar tar
need make make
need cc gcc
need strip binutils

# --- 1. node runtime bundle: fetch official prebuilts + verify + assemble (NOT compiled) ---
build_node() {
	say "node $NODE_VER (linux-$DA): fetch official musl build + Alpine libs (hash-pinned), assemble"
	local work nd B
	work="$WORKROOT/node"
	mkdir -p "$work"
	(
		cd "$work"
		fetch "https://unofficial-builds.nodejs.org/download/release/v$NODE_VER/node-v$NODE_VER-linux-$NA-musl.tar.gz" node.tgz "$NODE_SHA"
		tar xzf node.tgz
		B="https://dl-cdn.alpinelinux.org/alpine/$ALPINE_REL/main/$MA"
		fetch "$B/musl-$MUSL_VER.apk" musl.apk "$MUSL_SHA"
		fetch "$B/libgcc-$LIBGCC_VER.apk" libgcc.apk "$LIBGCC_SHA"
		fetch "$B/libstdc++-$LIBSTDCXX_VER.apk" libstdcxx.apk "$LIBSTDCXX_SHA"
		# .apk = concatenated gzip members (signature + control + data); GNU tar -z reads them all.
		for a in musl libgcc libstdcxx; do tar xzf "$a.apk" >/dev/null 2>&1 || true; done
		nd="node-v$NODE_VER-linux-$NA-musl"
		mkdir -p slim/bin slim/lib/node_modules
		strip -o slim/bin/node "$nd/bin/node" # native strip (the host arch, emulated for an arm64 build)
		cp "lib/ld-musl-$MA.so.1" "usr/lib/libgcc_s.so.1" "usr/lib/$LIBSTDCXX_SO" slim/bin/
		(cd slim/bin && ln -sf "$LIBSTDCXX_SO" libstdc++.so.6 && ln -sf "ld-musl-$MA.so.1" "libc.musl-$MA.so.1")
		: >slim/bin/openssl.cnf
		cp -a "$nd/lib/node_modules/npm" slim/lib/node_modules/npm
		cp -a "$nd/bin/npm" "$nd/bin/npx" slim/bin/
		mkdir -p "$NATIVE/node"
		tar czf "$NATIVE/node/node-linux-$DA.tar.gz" -C slim .
	)
	say "-> native/node/node-linux-$DA.tar.gz"
}

# --- 2. toybox: fetch pinned source + compile static-musl (zig) ---
build_toybox() {
	ensure_zig
	say "toybox $TOYBOX_VER (linux-$DA): fetch source + compile static-musl (zig)"
	local work
	work="$WORKROOT/toybox"
	mkdir -p "$work"
	# toybox's make.sh probes $CC as a single executable, so wrap `zig cc -target ...` in a one-liner.
	printf '#!/bin/sh\nexec "%s" cc -target %s-linux-musl "$@"\n' "$ZIG" "$MA" >"$work/zcc"
	chmod +x "$work/zcc"
	(
		cd "$work"
		fetch "https://landley.net/toybox/downloads/toybox-$TOYBOX_VER.tar.gz" tb.tgz "$TOYBOX_SRC_SHA"
		tar xzf tb.tgz
		cd "toybox-$TOYBOX_VER"
		make distclean >/dev/null 2>&1 || true
		make defconfig >/dev/null
		make CC="$work/zcc" HOSTCC=cc CFLAGS="-Os -ffunction-sections -fdata-sections" \
			LDFLAGS="--static -s -Wl,--gc-sections" toybox
		mkdir -p "$NATIVE/toolbox/linux-$DA"
		cp toybox "$NATIVE/toolbox/linux-$DA/toybox"
	)
	say "-> native/toolbox/linux-$DA/toybox"
}

# --- 3. sandbox-helper: compile our committed C source static-musl (zig) ---
build_sandbox_helper() {
	ensure_zig
	say "sandbox-helper (linux-$DA): compile static-musl from source (zig)"
	local src="$NATIVE/sandbox-helper/sandbox-helper.c"
	[ -f "$src" ] || {
		echo "missing $src - a source-only tree must ship the sandbox-helper source" >&2
		exit 1
	}
	mkdir -p "$NATIVE/sandbox-helper/prebuilt/linux-$DA"
	"$ZIG" cc -target "$MA-linux-musl" -Os -static -s -ffunction-sections -fdata-sections \
		-Wl,--gc-sections -o "$NATIVE/sandbox-helper/prebuilt/linux-$DA/sandbox-helper" "$src"
	say "-> native/sandbox-helper/prebuilt/linux-$DA/sandbox-helper"
}

# --- 4. build TOOLCHAIN: zig + CPython tarballs, static make, node headers ---
#    build-core.mjs (npm run build, before kit:linux) VERIFIES these against native/*/SHA256SUMS and
#    extracts them into toolchain/<arch>/{zig,python} + node/headers; the static make is placed
#    directly. Without them the shipped Core has no on-device native-addon toolchain and
#    assertToolchainComplete refuses to package (native/toolchain/BUILD.md).
build_toolchain_zig() { # PLACE the verbatim upstream zig tarball (already fetched by ensure_zig)
	ensure_zig
	say "toolchain zig ($MA): place verbatim upstream tarball"
	mkdir -p "$NATIVE/toolchain"
	cp "$ZIG_TAR" "$NATIVE/toolchain/$ZIG_TARBALL"
	say "-> native/toolchain/$ZIG_TARBALL"
}

build_toolchain_python() { # FETCH the verbatim python-build-standalone tarball (hash-pinned)
	say "toolchain CPython $PYTHON_VER+$PYTHON_REL ($MA): fetch verbatim upstream"
	mkdir -p "$NATIVE/toolchain"
	fetch \
		"https://github.com/astral-sh/python-build-standalone/releases/download/$PYTHON_REL/$PYTHON_TARBALL" \
		"$NATIVE/toolchain/$PYTHON_TARBALL" "$PYTHON_SHA"
	say "-> native/toolchain/$PYTHON_TARBALL"
}

build_toolchain_make() { # COMPILE GNU make static-musl (zig), like toybox (native/toolchain/BUILD.md)
	ensure_zig
	say "toolchain GNU make $MAKE_VER (linux-$DA): fetch source + compile static-musl (zig)"
	local work
	work="$WORKROOT/make"
	mkdir -p "$work"
	printf '#!/bin/sh\nexec "%s" cc -target %s-linux-musl "$@"\n' "$ZIG" "$MA" >"$work/zcc"
	chmod +x "$work/zcc"
	(
		cd "$work"
		fetch "https://ftp.gnu.org/gnu/make/make-$MAKE_VER.tar.gz" make.tgz "$MAKE_SRC_SHA"
		tar xzf make.tgz
		cd "make-$MAKE_VER"
		# Native per-arch (this recipe runs on the target arch; under buildx it is emulated), so
		# --host is enough for configure to treat it as a same-arch build (no --build needed).
		./configure --disable-nls --disable-dependency-tracking --host="$MA-linux-musl" \
			CC="$work/zcc" CFLAGS="-Os" LDFLAGS="-static -s" >/dev/null
		make -j"$(nproc)" >/dev/null
		mkdir -p "$NATIVE/toolchain/make/linux-$DA"
		cp make "$NATIVE/toolchain/make/linux-$DA/make"
	)
	say "-> native/toolchain/make/linux-$DA/make"
}

build_node_headers() { # FETCH the verbatim node headers tarball (arch-independent, hash-pinned)
	say "node headers v$NODE_VER: fetch verbatim upstream"
	mkdir -p "$NATIVE/node"
	fetch "https://nodejs.org/dist/v$NODE_VER/$NODE_HEADERS_TARBALL" \
		"$NATIVE/node/$NODE_HEADERS_TARBALL" "$NODE_HEADERS_SHA"
	say "-> native/node/$NODE_HEADERS_TARBALL"
}

# Refresh a SHA256SUMS entry for one file WITHOUT clobbering unrelated (other-arch) entries:
# drop any stale line for that name, then append its freshly-computed sum. build-core.mjs's
# verifyPinned reads these before extracting.
refresh_sum() { # dir file
	local dir="$1" file="$2" sums tmp
	sums="$dir/SHA256SUMS"
	tmp="$(mktemp)"
	if [ -f "$sums" ]; then
		grep -vE " [*]?$(printf '%s' "$file" | sed 's/[.[\*^$/]/\\&/g')\$" "$sums" >"$tmp" || true
	fi
	(cd "$dir" && sha256sum "$file") >>"$tmp"
	mv "$tmp" "$sums"
}

build_node
build_toybox
build_sandbox_helper
build_toolchain_zig
build_toolchain_python
build_toolchain_make
build_node_headers

# Regenerate the pinned checksums build-core.mjs verifies (only the entries we just wrote;
# other-arch entries, if any, are preserved).
say "record SHA256SUMS for the reconstructed toolchain + headers"
refresh_sum "$NATIVE/toolchain" "$ZIG_TARBALL"
refresh_sum "$NATIVE/toolchain" "$PYTHON_TARBALL"
refresh_sum "$NATIVE/node" "$NODE_HEADERS_TARBALL"
refresh_sum "$NATIVE/toolchain/make" "linux-$DA/make"

say "native/ reconstructed for linux-$DA (node + toybox + sandbox-helper + build toolchain: zig/python/make + node headers) from pinned, hash-verified sources"
