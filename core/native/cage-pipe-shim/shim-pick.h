// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

// shim-pick.h - which cage-pipe-shim DLL goes into a given process.
//
// The DLL must match the CPU the process RUNS as, not the one its injector was built for. On Windows
// on ARM an x64 program runs emulated (so does a .NET "Any CPU" one, which Windows starts as x64), and
// an ARM64 DLL in its import table kills it before its first instruction (0xC000007B, the loader's
// "invalid image format"). So prebuilt/win-arm64/ ships cage-pipe-shim-x64.dll beside the ARM64
// cage-pipe-shim.dll, and both injectors - the helper's --shim (sandbox-helper/detours-launch.cpp)
// and the shim's own CreateProcess hooks (cage-pipe-shim.cpp finish_child) - pick here, per process,
// the DLL of that folder built for the process's machine. With none (a 32-bit program), the program
// runs without the shim (its pipes then stay refused, as before this file existed).
//
// Header-only (static functions), so the helper and the shim share one copy.

#ifndef CAGE_SHIM_PICK_H
#define CAGE_SHIM_PICK_H

#include <windows.h>

// The machine this code is built for (the shim DLL's own).
#if defined(_M_ARM64)
#define SHIM_BUILD_MACHINE IMAGE_FILE_MACHINE_ARM64
#elif defined(_M_X64)
#define SHIM_BUILD_MACHINE IMAGE_FILE_MACHINE_AMD64
#else
#define SHIM_BUILD_MACHINE IMAGE_FILE_MACHINE_I386
#endif

// The DLL names a prebuilt/win-<arch>/ folder may hold: the folder's own arch, then the x64 one
// shipped beside it on win-arm64.
static const char *const shim_dll_names[] = {"cage-pipe-shim.dll", "cage-pipe-shim-x64.dll"};

// The machine a process runs as (IMAGE_FILE_MACHINE_*), or 0 when this Windows cannot tell
// (ProcessMachineTypeInfo is Windows 11 / Server 2022 and later; Windows 10 runs no x64 emulation).
// Resolved at run time, so the header needs no recent _WIN32_WINNT.
static USHORT shim_process_machine(HANDLE process) {
    typedef BOOL(WINAPI * gpi_t)(HANDLE, int, LPVOID, DWORD);
    struct {
        USHORT ProcessMachine;
        USHORT Res0;
        DWORD MachineAttributes;
    } info;
    HMODULE k = GetModuleHandleW(L"kernel32.dll");
    gpi_t gpi = k ? (gpi_t)GetProcAddress(k, "GetProcessInformation") : NULL;
    if (!gpi || !gpi(process, 9 /* ProcessMachineTypeInfo */, &info, sizeof(info))) return 0;
    return info.ProcessMachine;
}

// The COFF machine of a PE file, or 0 when it is missing or not a PE.
static USHORT shim_file_machine(LPCSTR path) {
    HANDLE f = CreateFileA(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, NULL,
                           OPEN_EXISTING, 0, NULL);
    if (f == INVALID_HANDLE_VALUE) return 0;
    BYTE head[1024];
    DWORD got = 0;
    USHORT machine = 0;
    if (ReadFile(f, head, sizeof(head), &got, NULL) && got >= 0x40 && head[0] == 'M' &&
        head[1] == 'Z') {
        DWORD pe = 0;
        CopyMemory(&pe, head + 0x3c, sizeof(pe));
        DWORD sig = 0;
        if (pe <= got - 6) CopyMemory(&sig, head + pe, sizeof(sig));
        if (sig == 0x00004550) CopyMemory(&machine, head + pe + 4, sizeof(machine));
    }
    CloseHandle(f);
    return machine;
}

// Puts in out (cap bytes) the shim DLL for the process: dll itself when the process runs on dll's
// machine (dll_machine; 0 = read it from the file) or when this Windows cannot tell, else the DLL of
// dll's folder built for the process's machine. FALSE = none fits: run the process without the shim.
static BOOL shim_pick_dll(LPCSTR dll, USHORT dll_machine, HANDLE process, char *out, size_t cap) {
    USHORT want = shim_process_machine(process);
    if (want != 0 && dll_machine == 0) dll_machine = shim_file_machine(dll);
    if (want == 0 || want == dll_machine) {
        if (lstrlenA(dll) + 1 > (int)cap) return FALSE;
        lstrcpyA(out, dll);
        return TRUE;
    }
    int dir = lstrlenA(dll);
    while (dir > 0 && dll[dir - 1] != '\\' && dll[dir - 1] != '/') dir--;
    for (int i = 0; i < (int)(sizeof(shim_dll_names) / sizeof(shim_dll_names[0])); i++) {
        int len = dir + lstrlenA(shim_dll_names[i]);
        if (len + 1 > (int)cap) continue;
        CopyMemory(out, dll, dir);
        lstrcpyA(out + dir, shim_dll_names[i]);
        if (shim_file_machine(out) == want) return TRUE;
    }
    out[0] = 0;
    return FALSE;
}

#endif
