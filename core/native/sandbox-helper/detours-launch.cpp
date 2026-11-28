// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

// detours-launch.cpp - the one place sandbox-helper touches Microsoft Detours (native/detours, vendored).
//
// The helper (sandbox-helper-win.c) is C; Detours' headers are C++. This translation unit exposes a
// single C-callable entry point so the helper can launch the caged program with the cage-pipe-shim DLL
// (native/cage-pipe-shim) injected, without pulling the C++ headers into the C file. See that file's
// --shim handling and native/cage-pipe-shim/cage-pipe-shim.cpp for why the shim is needed (AppContainer
// named-pipe namespace compatibility for a multi-process program).
//
// Same shape as CreateProcessW (the flags and the STARTUPINFO go straight through, so
// EXTENDED_STARTUPINFO_PRESENT + the AppContainer attribute list still apply). The process is created
// suspended, the DLL is added to its import table (DetourUpdateProcessWithDll), and it is resumed unless
// CREATE_SUSPENDED was requested (the helper resumes it itself, after assigning the job). A program the
// DLL cannot go into (32-bit, another architecture) runs WITHOUT it - with a note on stderr - instead of
// not at all (DetourCreateProcessWithDllEx would kill it and fail; the shim's own CreateProcess hooks
// make the same choice for the children).

#include <windows.h>
#include <stdio.h>
#include <detours.h>

extern "C" BOOL cage_create_process_with_shim(LPCWSTR app, LPWSTR cmdline, BOOL inherit, DWORD flags,
                                              LPVOID env, LPCWSTR cwd, LPSTARTUPINFOW si,
                                              LPPROCESS_INFORMATION pi, LPCSTR shim_dll) {
    if (!CreateProcessW(app, cmdline, NULL, NULL, inherit, flags | CREATE_SUSPENDED, env, cwd, si,
                        pi)) {
        return FALSE;
    }
    LPCSTR dll = shim_dll;
    if (!DetourUpdateProcessWithDll(pi->hProcess, &dll, 1)) {
        fwprintf(stderr, L"sandbox-helper: note - the program runs without the cage-pipe-shim "
                         L"(another architecture)\n");
    }
    if (!(flags & CREATE_SUSPENDED)) ResumeThread(pi->hThread);
    return TRUE;
}
