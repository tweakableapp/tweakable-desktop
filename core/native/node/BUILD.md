# Bundled `node` runtime - assemble & verify

The core ships a **bundled Node runtime** (`node` / `npm` / `npx`). The app's own backend and its
build run on it, and so does the assistant's confined `run` tool, so the assistant can install
dependencies and run scripts for the app it edits, with all network forced through the egress
broker. It ships **once in the shared core** and is reused by every app.

> **The user never needs a toolchain.** The runtime ships with the core, which extracts and runs it.
> This document is for assembling the bundles, and for verifying or rebuilding them.

## Platforms - and why "musl" is a Linux-only word

One runtime is bundled per **platform + arch**. The launch model differs by OS, and **musl applies
only to Linux** - Windows and macOS ship the *official* node build:

| Platform | Bundle | Node binary | Launch |
|---|---|---|---|
| **Linux** (x86_64, aarch64) | static-**musl** node + its loader + gcc libs | `node` | **through** the musl loader with `--library-path` |
| **Windows** (x64, arm64) | official `node.exe` (nodejs.org) | `node.exe` | **directly** |
| **macOS** (x64, arm64) | official darwin node (nodejs.org) | `node` | **directly** |

**Linux - why the loader.** Node is dynamically linked against musl libc + `libstdc++` / `libgcc`.
To run inside the **Landlock cage** - which grants read only to the core + the app folder - it must
depend on **no** system library. (Electron's own node is the opposite: it `DT_NEEDED`-links ~48 system
libraries - glibc, GTK, X11, NSS... - so it cannot run under the cage without opening it to the whole
`/usr/lib` tree.) So node ships with its musl loader + the two gcc libraries and is launched **through
the bundled loader** with an explicit `--library-path`: it resolves only the bundled libraries and
touches nothing under `/usr` or `/lib`, the way Electron ships its own libraries.

**Windows - why no loader.** The official `node.exe` is a self-contained PE that loads only System32
DLLs (ucrtbase, kernel32, ...), which the **AppContainer** cage can already read (those DLLs carry the
`ALL_APPLICATION_PACKAGES` ACE). So there is nothing to bundle and no loader: `node.exe` is executed
**directly**.

**macOS - same shape as Windows.** The official darwin `node` is a Mach-O that links only the
OS-provided `libSystem`, so it too is executed directly.

## Storage: release asset + extract-at-build

The runtime is large (~90-130 MB extracted), so it is **not** in git. Each per-platform tarball
(`node-<platform>-<arch>.tar.gz`, gitignored) is a GitHub Release asset of
`tweakableapp/tweakable-desktop-native` (the tag: `../assets.json`), pinned by its line in
`SHA256SUMS`. `build-core.mjs` (`npm run build`) downloads the host OS's tarballs that are missing
(`../../tools/native-assets.mjs`; a file that does not match its pin is refused), then extracts each
into `native/node/<platform>-<arch>/` (gitignored). A Windows host extracts only the `win-*` tarballs.
Offline on a fresh clone the build prints a warning, and node / npm are unavailable to the app and the
`run` tool (everything else still works) until `npm run native:fetch` succeeds. A new bundle: its
`SHA256SUMS` line, then a NEW release holding every asset (`node tools/native-assets.mjs stage <dir>`)
and its tag in `../assets.json` (an old tag is never changed).

Every platform's tarball has the **same layout** - `bin/<node binary>` (plus the Linux loader / libs)
and `lib/node_modules/npm` - so [`../../src/node-runtime.ts`](../../src/node-runtime.ts) shares the
paths and only the launch differs. It resolves `native/node/<platform>-<arch>/` from
`process.platform` + `process.arch` (`linux/x64` -> `linux-x86_64`, `linux/arm64` -> `linux-arm64`,
`win32/x64` -> `win-x64`, `win32/arm64` -> `win-arm64`, `darwin/x64` -> `darwin-x64`, `darwin/arm64` ->
`darwin-arm64`) and launches:

```
Linux:   <dir>/bin/ld-musl-<arch>.so.1 --library-path <dir>/bin  <dir>/bin/node  [npm-cli.js]  <args>
Windows: <dir>/bin/node.exe  [npm-cli.js]  <args>
  env (both): OPENSSL_CONF=<dir>/bin/openssl.cnf
```

(macOS launches `<dir>/bin/node` directly, like Windows, with the same `OPENSSL_CONF`.)

`OPENSSL_CONF` points at an **empty** `openssl.cnf` in the bundle: OpenSSL otherwise reads a system
config (`/etc/ssl/openssl.cnf`) on first crypto use, which is outside the cage. TLS certificate
verification uses node's **compiled-in** CA store, so no CA file is bundled.

## Pinned upstreams - Linux (musl)

**node 22.23.2 (musl)** from unofficial-builds.nodejs.org (includes npm). The pin tracks the **latest
v22 LTS** that publishes *both* `x64-musl` and `arm64-musl` (arm64-musl is not published for every
release).

| Arch | node tarball | SHA-256 |
|---|---|---|
| x86_64 | `.../v22.23.2/node-v22.23.2-linux-x64-musl.tar.gz` | `396e11ee609eb2e5cb990f045c4d037aa47b2c247f3cecb01c5c162e33ffa9af` |
| aarch64 | `.../v22.23.2/node-v22.23.2-linux-arm64-musl.tar.gz` | `b7a1a2b1c7c76e47550f17764676939840e0a64b4d04bdd375a4ac14bccaa8d8` |

musl + gcc runtime libraries from **Alpine v3.21** (`musl-1.2.5-r11`, `libgcc-14.2.0-r4`,
`libstdc++-14.2.0-r4`):

| Arch | Package | SHA-256 |
|---|---|---|
| x86_64 | musl.apk | `61e84757a8bfbc0d7fa8f4ce6de9cd4d791714369d78f6a08e5b03510fb2a623` |
| x86_64 | libgcc.apk | `8675867db77b5af11b88fd19186450333202d94cccd84a76a066dccd5b6e8cf1` |
| x86_64 | libstdc++.apk | `5899f66390aba2ac908f0912fc62a49775830f523fa38fab406c1761821dfb07` |
| aarch64 | musl.apk | `721010e6bff908878d9c527428598661be59dde0d9f013f8431d01fd4dd16652` |
| aarch64 | libgcc.apk | `7cfdc00f102d3b98fe563b31e7a59a7b7ab61850c1751915f34e419e83ef2653` |
| aarch64 | libstdc++.apk | `93dded5af4e42ca59a2e981ffc5acc59c5d7110cec4adaeb15b84dc224526b63` |

Node is MIT; musl is MIT; libgcc / libstdc++ are GPLv3 **with the GCC Runtime Library Exception**
(which permits shipping them in a proprietary program).

## Pinned upstreams - Windows

**node 22.23.2 (official Windows build)** from `nodejs.org/dist` (includes npm). Same version as
Linux; the official dist publishes Windows builds for every release. No extra libraries to pin -
`node.exe` is self-contained and loads only System32 DLLs.

| Arch | node zip | SHA-256 |
|---|---|---|
| x64 | `.../v22.23.2/node-v22.23.2-win-x64.zip` | `1177b4137ba5adaa56354ae40f1080c7450e8ae09cecb47da459d1c52ac99f97` |
| arm64 | `.../v22.23.2/node-v22.23.2-win-arm64.zip` | `fec025a6da31757e3b6af84c5a1628e9d38442ca99a2161091d78f2fcfa35ef3` |

Node is MIT. (The hashes are the official `SHASUMS256.txt` values for that release.)

## Pinned upstreams - macOS

**node 22.23.2 (official darwin build)** from `nodejs.org/dist` (includes npm). Same version as
Linux / Windows; the official dist publishes darwin builds for every release. Both arches are
bundled: arm64 (Apple Silicon) and x64 (Intel).

| Arch | node tarball | SHA-256 |
|---|---|---|
| x64 | `.../v22.23.2/node-v22.23.2-darwin-x64.tar.gz` | `58e99022c2ff89395576cc7fd4d98cea24bb68081475d5f88b801ee8729fb026` |
| arm64 | `.../v22.23.2/node-v22.23.2-darwin-arm64.tar.gz` | `61130f394c1630d211dd50aecc4353d379480f36d3ac913cd85dbba1aed585c6` |

Node is MIT. (The hashes are the official `SHASUMS256.txt` values for that release.)

## Assemble - Linux

Run once per arch, from this `native/node/` directory. Three arch tokens are involved: `NA` is node's
name for the arch, `MA` the musl / Alpine name, `DA` the bundle name the core resolves:

```sh
ver=22.23.2; NA=x64; MA=x86_64; DA=x86_64   # or: NA=arm64 MA=aarch64 DA=arm64
curl -sO https://unofficial-builds.nodejs.org/download/release/v$ver/node-v$ver-linux-$NA-musl.tar.gz
# verify each download against the pinned SHA-256s above before extracting
tar xzf node-v$ver-linux-$NA-musl.tar.gz

B=https://dl-cdn.alpinelinux.org/alpine/v3.21/main/$MA
for p in musl-1.2.5-r11 libgcc-14.2.0-r4 libstdc++-14.2.0-r4; do curl -sO $B/$p.apk; tar xzf $p.apk; done

# lay out the bundle: node (stripped) + the 3 libs + the musl loader + empty openssl.cnf + npm
mkdir -p slim/bin slim/lib/node_modules
# strip: host `strip` for x86_64; a cross strip for aarch64 (zig objcopy can't strip):
#   x86_64  -> strip -o slim/bin/node node-v$ver-linux-$NA-musl/bin/node
#   aarch64 -> aarch64-linux-gnu-strip -o slim/bin/node node-v$ver-linux-$NA-musl/bin/node
cp lib/ld-musl-$MA.so.1 usr/lib/libgcc_s.so.1 usr/lib/libstdc++.so.6.0.33 slim/bin/
( cd slim/bin && ln -sf libstdc++.so.6.0.33 libstdc++.so.6 && ln -sf ld-musl-$MA.so.1 libc.musl-$MA.so.1 )
: > slim/bin/openssl.cnf
cp -a node-v$ver-linux-$NA-musl/lib/node_modules/npm slim/lib/node_modules/npm
cp -a node-v$ver-linux-$NA-musl/bin/npm node-v$ver-linux-$NA-musl/bin/npx slim/bin/

tar czf node-linux-$DA.tar.gz -C slim .
```

Then record the hashes: `sha256sum node-linux-*.tar.gz > SHA256SUMS` (see `SHA256SUMS` for what
ships). A repackaged bundle is not byte-reproducible, so the trust anchor is the **pinned upstream
SHA-256s above + the shipped-tarball hashes** in `SHA256SUMS`.

[`../../tools/kit-packaging/reconstruct-native-linux.sh`](../../tools/kit-packaging/reconstruct-native-linux.sh)
runs this recipe (with every download hash-checked) for the build machine's own arch.

## Assemble - Windows

Simpler than Linux: no loader, no extra libraries, just reshape the official zip into the shared
`bin/` + `lib/node_modules/npm` layout. **This can run on Linux** (`unzip` + `tar`), so no Windows
machine is needed to assemble the Windows bundle. From this `native/node/` directory (set `A` to `x64`
or `arm64`):

```sh
ver=22.23.2; A=x64   # or: A=arm64
curl -sO https://nodejs.org/dist/v$ver/node-v$ver-win-$A.zip
# verify against the pinned SHA-256 above before extracting, then:
unzip -q node-v$ver-win-$A.zip

mkdir -p slim/bin slim/lib/node_modules
cp node-v$ver-win-$A/node.exe slim/bin/
: > slim/bin/openssl.cnf                       # empty, same reason as Linux
cp -a node-v$ver-win-$A/node_modules/npm slim/lib/node_modules/npm

tar czf node-win-$A.tar.gz -C slim .
```

The zip's `npm.cmd` / `npx.cmd` / `npm` / `npx` shims are **not** copied: the core runs `node.exe` on
`npm-cli.js` directly (no shell), as on Linux. Then append the tarball hash: `sha256sum
node-win-*.tar.gz >> SHA256SUMS`.

On Windows,
[`../../tools/kit-packaging/reconstruct-native-windows.ps1`](../../tools/kit-packaging/reconstruct-native-windows.ps1)
`-Part node -Arch x64|arm64` does the same (it fetches the pinned official zip and reshapes it; no
compiler involved).

## Assemble - macOS

Same shape as Windows: reshape the official darwin tarball into the shared `bin/` +
`lib/node_modules/npm` layout. Assembling only extracts and re-tars, so it **can run on any OS**; a Mac
is needed only to run / verify the result. From this `native/node/` directory (set `A` to `x64` or
`arm64`; the pinned SHA-256 per arch is in the table above):

```sh
ver=22.23.2; A=arm64   # or: A=x64
curl -sO https://nodejs.org/dist/v$ver/node-v$ver-darwin-$A.tar.gz
# verify against the pinned SHA-256 above before extracting, e.g. for arm64:
echo "61130f394c1630d211dd50aecc4353d379480f36d3ac913cd85dbba1aed585c6  node-v$ver-darwin-$A.tar.gz" | sha256sum -c -
tar xzf node-v$ver-darwin-$A.tar.gz

mkdir -p slim/bin slim/lib/node_modules
cp node-v$ver-darwin-$A/bin/node slim/bin/
: > slim/bin/openssl.cnf                        # empty, same reason as Linux/Windows
cp -a node-v$ver-darwin-$A/lib/node_modules/npm slim/lib/node_modules/npm

tar czf node-darwin-$A.tar.gz -C slim .
```

The tarball's `bin/npm` / `bin/npx` / `bin/corepack` symlinks are **not** copied (the core runs `node`
on `npm-cli.js` directly), so a `tar xzf` that warns "Cannot open" on those three symlinks on some
hosts is harmless: only the copied `bin/node` + `lib/node_modules/npm` ship. Then append the hash:
`sha256sum node-darwin-$A.tar.gz >> SHA256SUMS`.

The official darwin node is codesigned by the Node.js project, and a binary delivered through git /
tar carries no `com.apple.quarantine` attribute, so Gatekeeper does not block it.

## Verify it runs confined (native arch only)

```sh
D=linux-x86_64; H=../sandbox-helper/prebuilt/linux-x86_64/sandbox-helper
"$H" --ro "$PWD/$D" --rw /tmp -- "$D/bin/ld-musl-x86_64.so.1" --library-path "$D/bin" \
  "$D/bin/node" -e "console.log(process.version, typeof fetch)"   # -> v22.23.2 function
```

`npm install` runs confined end to end, routed through the egress broker: the core wires `--deny-tcp`
plus a single hole to the broker's port, and the broker's proxy env, around this invocation (see
[`../../src/agent-run.ts`](../../src/agent-run.ts)). On Windows,
[`../../tools/verify-win-cage/`](../../tools/verify-win-cage/) runs the bundled `node.exe` + npm inside
the AppContainer cage, with the registry reachable only through the egress broker.

## Node headers (on-device native addon builds)

`node-v22.23.2-headers.tar.gz` is the OFFICIAL `nodejs.org/dist/v22.23.2/node-v22.23.2-headers.tar.gz`
(sha256 `daaf13ec5d45a38bbcfcff06d0723f72a6813b89ab27bb5af2ac8e1f6259dde0`, the value in nodejs.org's
`SHASUMS256.txt`), stored verbatim (a release asset, like the bundles). On a Linux host `build-core.mjs` verifies its hash, then
extracts it into `headers/`, so `headers/include/node/common.gypi` exists. That is what node-gyp's
`--nodedir` (`npm_config_nodedir`) needs, so a native addon build at Apply time never contacts
nodejs.org. The tarball is the same for every arch. **Bump it together with the node bundles**:
node-gyp compiles against these headers, and the addon must match the running node's ABI. Consumer:
[`../../src/build-toolchain.ts`](../../src/build-toolchain.ts), see
[`../toolchain/BUILD.md`](../toolchain/BUILD.md).

## Who uses the bundle

- [`../../src/node-runtime.ts`](../../src/node-runtime.ts) resolves the bundle for this machine and
  builds the launch command.
- [`../../src/agent-run.ts`](../../src/agent-run.ts) runs `node` / `npm` / `npx` for the assistant
  through the cage.
- [`../../src/app-process.ts`](../../src/app-process.ts) starts the app and hands it the bundled
  node its backend runs on; [`../../src/app-build.ts`](../../src/app-build.ts) runs the app's
  dependency install + build on the same bundle. On
  Windows `app-build.ts` writes a `node.cmd` shim for a bare `node`; on Linux it sets
  `npm_config_libc=musl` so npm picks the musl variants of optional native packages.
