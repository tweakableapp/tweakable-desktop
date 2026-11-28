#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-Tweakable
# Copyright (c) Tweakable - https://tweakable.app/license

# reconstruct-native-mac.sh - rebuild core/native/ for THIS Mac's arch from pinned, hash-verified upstreams,
# so a SOURCE-ONLY tree (native/ binaries stripped) can be built + validated + signed without trusting any
# committed binary. The macOS sibling of reconstruct-native-linux.sh. See native/*/BUILD.md.
#
#   node runtime   - FETCH the official darwin node build from nodejs.org (SHA-256 pinned) and reshape it into
#                    native/node/node-darwin-<arch>.tar.gz. This is a third-party OFFICIAL prebuilt we
#                    hash-verify (the allowed exception): node is NOT compiled, only downloaded + repackaged,
#                    exactly like Electron/Chromium. (node/BUILD.md "Assemble - macOS".)
#   toolbox        - BUILD the macOS toolbox (uutils + bsdtar) from source via native/toolbox/build-darwin-
#                    toolbox.sh <arch>, which compiles + ad-hoc-signs the Mach-O binaries into
#                    native/toolbox/darwin-<arch>/. (Needs Rust/cargo + Xcode CLT; the script preflights.)
#   sandbox-helper - NONE. Unlike Linux (Landlock helper), the macOS agent cage uses the OS
#                    /usr/bin/sandbox-exec with a Seatbelt profile generated at spawn (sandbox.ts), so there
#                    is NO prebuilt helper to compile - native/sandbox-helper/prebuilt/darwin-* is expected
#                    to be absent and blocks neither the build nor the cage.
#
# Runs ON a Mac (Darwin): the toolbox build needs Apple clang/ld64 + the arm64 ad-hoc signature the native
# linker adds (a Linux cross-build would be unsigned + SIGKILLed on Apple Silicon). It builds for the CURRENT
# arch by default (uname -m); pass x64/arm64 to force one (cross-arch is fine on an Apple Silicon Mac). It
# OVERWRITES the outputs it produces (safe: reproducible from the pinned inputs). Needs: curl, tar, shasum,
# and (for the toolbox) cargo + Xcode command line tools.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE_ROOT="$(cd "$HERE/../.." && pwd)" # core
NATIVE="$CORE_ROOT/native"

NODE_VER=22.23.2

# Guard: this recipe only runs on macOS (the toolbox build + ad-hoc signature need Apple's toolchain).
[ "$(uname -s)" = "Darwin" ] || {
	echo "reconstruct-native-mac: run this on macOS (Darwin) - the toolbox build needs Apple clang + the" >&2
	echo "                        arm64 ad-hoc signature. On Linux/Windows use their own reconstruct recipe." >&2
	exit 1
}

# Arch: our folder/tarball token (arm64 | x64). Default = this Mac's arch; override with an arg or
# KIT_MAC_ARCH (cross-arch x64 on an Apple Silicon Mac is supported - Apple clang builds -arch x86_64).
ARCH="${1:-${KIT_MAC_ARCH:-}}"
if [ -z "$ARCH" ]; then
	case "$(uname -m)" in
	arm64) ARCH=arm64 ;;
	x86_64) ARCH=x64 ;;
	*)
		echo "reconstruct-native-mac: unsupported Mac arch $(uname -m)" >&2
		exit 1
		;;
	esac
fi
# The official nodejs.org darwin SHA-256 per arch (node/BUILD.md "Assemble - macOS").
case "$ARCH" in
arm64) NODE_SHA=61130f394c1630d211dd50aecc4353d379480f36d3ac913cd85dbba1aed585c6 ;;
x64) NODE_SHA=58e99022c2ff89395576cc7fd4d98cea24bb68081475d5f88b801ee8729fb026 ;;
*)
	echo "reconstruct-native-mac: unknown arch '$ARCH' (use arm64 or x64)" >&2
	exit 1
	;;
esac

WORKROOT="$(mktemp -d)"
trap 'rm -rf "$WORKROOT"' EXIT

say() { printf '\n[native] %s\n' "$*"; }
need() { command -v "$1" >/dev/null 2>&1 || {
	echo "reconstruct-native-mac: missing tool '$1' ($2)" >&2
	exit 1
}; }
# macOS `shasum -a 256 -c` is the BSD equivalent of Linux `sha256sum -c`.
fetch() { # url out sha256
	curl -fsSL --retry 3 -o "$2" "$1"
	echo "$3  $2" | shasum -a 256 -c - >/dev/null || {
		echo "SHA-256 mismatch for $1" >&2
		exit 1
	}
}

need curl curl
need tar tar
need shasum "install the Xcode command line tools: xcode-select --install"

# --- 1. node runtime bundle: fetch the official darwin build + verify + reshape (NOT compiled) ---
# Same shape as Windows: no loader, no extra libs - just reshape the official darwin tarball into the shared
# bin/ + lib/node_modules/npm layout (node/BUILD.md). We do NOT copy npm/npx/corepack symlinks (the core
# invokes `node` on npm-cli.js directly), so a tar warning about those symlinks is harmless.
build_node() {
	say "node $NODE_VER (darwin-$ARCH): fetch the official nodejs.org build (hash-pinned) + reshape"
	local work nd
	work="$WORKROOT/node"
	mkdir -p "$work"
	(
		cd "$work"
		fetch "https://nodejs.org/dist/v$NODE_VER/node-v$NODE_VER-darwin-$ARCH.tar.gz" node.tgz "$NODE_SHA"
		tar xzf node.tgz
		nd="node-v$NODE_VER-darwin-$ARCH"
		mkdir -p slim/bin slim/lib/node_modules
		cp "$nd/bin/node" slim/bin/
		: >slim/bin/openssl.cnf # empty, same reason as Linux/Windows
		cp -a "$nd/lib/node_modules/npm" slim/lib/node_modules/npm
		mkdir -p "$NATIVE/node"
		tar czf "$NATIVE/node/node-darwin-$ARCH.tar.gz" -C slim .
	)
	say "-> native/node/node-darwin-$ARCH.tar.gz"
}

# --- 2. toolbox: build uutils + bsdtar from source on this Mac (ad-hoc signed by the native linker) ---
build_toolbox() {
	say "toolbox (darwin-$ARCH): build uutils + bsdtar from source (build-darwin-toolbox.sh)"
	local builder="$NATIVE/toolbox/build-darwin-toolbox.sh"
	[ -x "$builder" ] || [ -f "$builder" ] || {
		echo "missing $builder - a source-only tree must ship the toolbox build script" >&2
		exit 1
	}
	need cargo "install Rust: https://rustup.rs (the macOS toolbox is uutils + bsdtar, built from source)"
	# The script cd's into native/toolbox/ itself and writes darwin-<arch>/ + SHA256SUMS.
	bash "$builder" "$ARCH"
	say "-> native/toolbox/darwin-$ARCH/"
}

build_node
build_toolbox
say "native/ reconstructed for darwin-$ARCH (node + toolbox; no sandbox-helper on macOS - the cage uses"
say "sandbox-exec) from pinned, hash-verified sources."
