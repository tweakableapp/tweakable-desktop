# Bundled toolbox

The bundled shell tools (`ls grep sed find cat tar sha256sum` ...) the assistant's confined `run` tool
executes. One folder per `<os>-<arch>`; the layout is what
[`../../src/toolbox.ts`](../../src/toolbox.ts) resolves at runtime from `process.platform` +
`process.arch`. The programs are not in git: they are GitHub Release assets of
`tweakableapp/tweakable-desktop-native`, pinned by `SHA256SUMS` here, which `npm run build` downloads
for its OS ([`../../tools/native-assets.mjs`](../../tools/native-assets.mjs)); a rebuilt program =
its new `SHA256SUMS` line + a new release (see [`../node/BUILD.md`](../node/BUILD.md) "Storage"):

```
toolbox/
  linux-x86_64/toybox      # linux, process.arch === 'x64'
  linux-arm64/toybox       # linux, process.arch === 'arm64'
  win-x64/                 # win32, process.arch === 'x64'
    coreutils.exe          #   multicall: the coreutils bulk (ls, cat, cp, mv, wc ...)
    find.exe               #   find      (uutils/findutils ships find + xargs separately)
    xargs.exe              #   xargs
    grep.exe               #   grep
    sed.exe                #   sed
    bsdtar.exe             #   tar
  win-arm64/               # win32, process.arch === 'arm64' (same six binaries)
  darwin-arm64/            # darwin, process.arch === 'arm64' (same six, Mach-O, no .exe)
  darwin-x64/              # darwin, process.arch === 'x64'
  build-darwin-toolbox.sh  # builds the darwin-<arch>/ set on a Mac
  SHA256SUMS
  BUILD.md                 # pinned versions + reproduce-it-yourself steps
```

Two platform shapes, kept **all-permissive** (no GPLv2 - see [`BUILD.md`](BUILD.md)):

- **Linux** - ONE static-musl **`toybox`** (0BSD) multicall binary (~740-760 KB). Every applet is
  `toybox <cmd>`; it runs on any distro (glibc or musl) of its arch.
- **Windows and macOS** - the **uutils family** (all MIT): a multicall `coreutils` for the bulk, the
  separate `find` / `xargs` / `grep` / `sed`, and **`bsdtar`** (libarchive, BSD-2) for `tar`. On
  Windows each is a self-contained PE that must load only System32 DLLs an AppContainer can already
  read; on macOS each links only `/usr/lib` + `/System` libraries from the dyld shared cache. Either
  way it runs in the OS cage with no loader to bundle.

Shipped **once in the core** and reused by every app. Bundling tools does **not** weaken the cage:
the OS cage still gates what any tool may touch (`grep -r /home` -> `Permission denied`). Build +
verify per [`BUILD.md`](BUILD.md); the shipped hashes are in [`SHA256SUMS`](SHA256SUMS).
