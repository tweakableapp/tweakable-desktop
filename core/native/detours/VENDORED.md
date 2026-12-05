# Microsoft Detours (vendored)

The function-interception library behind the Windows cage's `cage-pipe-shim.dll`
([`../cage-pipe-shim/cage-pipe-shim.cpp`](../cage-pipe-shim/cage-pipe-shim.cpp)) and the helper's
shim injection ([`../sandbox-helper/detours-launch.cpp`](../sandbox-helper/detours-launch.cpp)).
Both are compiled WITH these sources (no prebuilt `detours.lib`): see
[`../sandbox-helper/BUILD.md`](../sandbox-helper/BUILD.md) "Build - MSVC, static CRT".

- **Upstream:** https://github.com/microsoft/Detours, `main` at commit
  `1dbd4ea281d73d478aa8d09a8b83fbd265f715f7`. Its headers still say "Version 4.0.1": no
  release was tagged after `v4.0.1` (2018), and the `v4.0.1` tag does NOT compile for ARM64 with a
  current MSVC (`detour_find_jmp_bounds` missing) - `main` does.
- **License:** MIT ([`LICENSE.md`](LICENSE.md), Copyright (c) Microsoft Corporation)
- **Tarball:** `https://github.com/microsoft/Detours/archive/1dbd4ea281d73d478aa8d09a8b83fbd265f715f7.tar.gz`,
  sha256 `38d435d2750b4e3af57f56c77af52bc058123c5e7dd734945b7680ec52e5c91c`
- **What is here:** the tarball's `src/*.cpp` + `src/*.h` (the library itself), `LICENSE.md`,
  `README.md`, `CREDITS.md`. Left out: the samples, the tests, the nmake / VS project files.
- **Modified:** line endings normalized to LF (upstream's `src/image.cpp` mixes CRLF and LF), and ONE
  code change, marked `TWEAKABLE PATCH` in `src/creatwth.cpp`: `DetourUpdateProcessWithDllEx` converts a
  neutral ("Any CPU") managed exe to the machine the process RUNS as (`TweakableTargetMachine`,
  `ProcessMachineTypeInfo`, Windows 11+), not always the injector's own. On Windows on ARM such a
  program starts as emulated x64; upstream stamps its image ARM64 and it dies at load (`0xC000007B`),
  even with the x64 shim (`../sandbox-helper/BUILD.md` "The cage-pipe-shim"). Where Windows cannot
  tell, upstream's choice stands. Re-apply it on an update unless upstream fixed it.

Check a copy against the tarball (from the core folder):

```sh
mkdir /tmp/d && tar xzf 1dbd4ea281d73d478aa8d09a8b83fbd265f715f7.tar.gz -C /tmp/d
for f in /tmp/d/Detours-*/src/*.cpp /tmp/d/Detours-*/src/*.h; do
  cmp <(sed 's/\r$//' "$f") "native/detours/src/$(basename "$f")" || echo "DIFF $f"
done
```

Only `creatwth.cpp` differs: the `TWEAKABLE PATCH` above (a `diff` shows just that block).

On an update: re-vendor the same files (LF), update the commit, tarball URL and sha256 above, rebuild
both Windows arches, and re-run `test/sandbox-win-shim.test.ts` + the real-cage test in
`test/app-repro.test.ts`.
