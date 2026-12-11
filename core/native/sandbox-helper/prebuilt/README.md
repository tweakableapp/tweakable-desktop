# Prebuilt `sandbox-helper` binaries

The shipped cage binaries, one folder per OS + architecture. The paths are what
[`../../../src/sandbox.ts`](../../../src/sandbox.ts) looks up at runtime from
`process.platform` + `process.arch`:

```
prebuilt/
  linux-x86_64/sandbox-helper       # linux, process.arch === 'x64'
  linux-arm64/sandbox-helper        # linux, process.arch === 'arm64'
  win-x64/sandbox-helper.exe        # win32, process.arch === 'x64'
  win-x64/cage-pipe-shim.dll        #   + the DLL its --shim injects (sandbox.ts winShimPath)
  win-arm64/sandbox-helper.exe      # win32, process.arch === 'arm64'
  win-arm64/cage-pipe-shim.dll
  win-arm64/cage-pipe-shim-x64.dll  #   + the x64 shim for the x64 programs Windows on ARM emulates
  SHA256SUMS
```

macOS ships **no** prebuilt here - its backend uses the OS `/usr/bin/sandbox-exec` with a
generated profile, so there is no binary of ours to ship.

**Linux:** both binaries are built from [`../sandbox-helper.c`](../sandbox-helper.c) with
**zig 0.16.0** - stripped static-musl (~39 KB / ~46 KB), so each runs on any Linux distro (glibc
or musl) of its arch with a Landlock-capable kernel (>= 5.13). The build is reproducible
(byte-identical on rebuild).

**Windows:** both `sandbox-helper.exe` binaries are built from
[`../sandbox-helper-win.c`](../sandbox-helper-win.c) (MSVC 17.14, `cl` 19.44.35229, static CRT,
`/Brepro` deterministic) with the x64-hosted toolset. The `cage-pipe-shim.dll` beside each is built from
[`../../cage-pipe-shim/cage-pipe-shim.cpp`](../../cage-pipe-shim/cage-pipe-shim.cpp) (the three shims:
`cl` 19.44.35228 since core 1.2.26 - a rebuild is byte-identical only under the same `cl`, so the
helpers and the shims each reproduce under their own), and both link the vendored Detours
([`../../detours/`](../../detours/VENDORED.md)). `win-arm64/cage-pipe-shim-x64.dll` is the x64 shim
again (byte-identical to `win-x64/cage-pipe-shim.dll`): Windows on ARM runs x64 programs emulated, and
each caged process gets the shim of the CPU it runs as ([`../BUILD.md`](../BUILD.md) "The
cage-pipe-shim"). The five Windows binaries stay unsigned here
(reproducible, pinned by `SHA256SUMS`); a release Kit installer Authenticode-signs the copies it packs
(`tools/kit-packaging/win-sign-hook.mjs`).

`SHA256SUMS` holds the sha256 of all seven files, with paths relative to this folder. Rebuild per
[`../BUILD.md`](../BUILD.md), then verify:

```sh
cd prebuilt && sha256sum -c SHA256SUMS     # from native/sandbox-helper/
```

Other architectures (armv7, riscv64, ...) are not prebuilt - the same source compiles
there; see [`../BUILD.md`](../BUILD.md).
