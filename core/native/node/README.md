# Bundled `node` runtime

The Node runtime (`node` / `npm` / `npx`) the app's backend and build run on, and that the
assistant's confined `run` tool uses to install dependencies and run scripts for the app - with all
network forced through the egress broker. Shipped **once in the shared core**, reused by every app.

```
node/
  node-linux-x86_64.tar.gz   # release asset: assembled bundle (musl node + loader/gcc libs + npm)
  node-linux-arm64.tar.gz    # release asset: same, for aarch64
  node-win-x64.tar.gz        # release asset: official node.exe + npm (no loader) - see BUILD.md
  node-win-arm64.tar.gz      # release asset: same, for Windows arm64
  node-darwin-x64.tar.gz     # release asset: official darwin node + npm (no loader)
  node-darwin-arm64.tar.gz   # release asset: same, for Apple Silicon
  node-v22.23.2-headers.tar.gz  # release asset: the OFFICIAL headers tarball (verbatim) for on-device native addon builds
  SHA256SUMS                 # checksums of the shipped tarballs (the headers' hash = nodejs.org's)
  BUILD.md                   # pinned upstreams + assemble/verify steps (per platform)
  linux-x86_64/              # extracted at build time (gitignored) - what runs
    bin/{node, ld-musl-x86_64.so.1, libstdc++.so.6, libgcc_s.so.1, openssl.cnf, npm, npx}
    lib/node_modules/npm/
  linux-arm64/               # extracted at build time (gitignored)
  win-x64/                   # extracted at build time (gitignored)
    bin/{node.exe, openssl.cnf}
    lib/node_modules/npm/
  win-arm64/                 # extracted at build time (gitignored)
  darwin-x64/                # extracted at build time (gitignored)
    bin/{node, openssl.cnf}
    lib/node_modules/npm/
  darwin-arm64/              # extracted at build time (gitignored)
  headers/                   # extracted at build time on Linux (gitignored): include/node/{common.gypi,node.h,...}
                             # = node-gyp's --nodedir (../toolchain/BUILD.md) - MUST match the node version
```

**Release asset + extract-at-build.** The runtime is large, so each tarball is a GitHub Release asset
of `tweakableapp/tweakable-desktop-native` (not in git), pinned by `SHA256SUMS`; `build-core.mjs`
(`npm run build`) downloads this OS's tarballs ([`../../tools/native-assets.mjs`](../../tools/native-assets.mjs),
verified against the pin) and extracts each into `<platform>-<arch>/`. Offline on a fresh clone, the
build warns and node / npm are unavailable (to the app and to the `run` tool; everything else still
works) until `npm run native:fetch` succeeds:
[`src/node-runtime.ts`](../../src/node-runtime.ts) finds no runtime and the core reports it.

**Why bundled, not the system or Electron node:** on **Linux** node must depend on no system library
to run inside the Landlock cage, so it ships with its musl loader + gcc libraries and is launched
through the loader with `--library-path`. On **Windows** the official `node.exe` loads only System32
DLLs the AppContainer can already read, and on **macOS** the official node links only the OS
`libSystem`, so both are launched directly - no loader, no bundled libraries. **"musl" is a Linux-only
term; Windows and macOS use the official build.** See [`BUILD.md`](BUILD.md).

Pinned to **node 22.23.2** on every platform: Linux (musl) + Alpine 3.21 musl / gcc libraries for
**x86_64 and aarch64**, and the official builds for Windows and macOS, **x64 and arm64** each.
