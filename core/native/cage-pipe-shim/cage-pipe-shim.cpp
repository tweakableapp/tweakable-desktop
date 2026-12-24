// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

// cage-pipe-shim.cpp - AppContainer named-pipe namespace compatibility shim.
//
// WHY THIS EXISTS
// ---------------
// The Windows cage (native/sandbox-helper/sandbox-helper-win.c) runs a program inside an
// AppContainer. A process in an AppContainer may create or open named pipes ONLY under its own
// private object namespace, reachable as the path prefix  \\.\pipe\LOCAL\  (which the kernel maps
// to \Sessions\<n>\AppContainerNamedObjects\<container SID>\). A pipe named in the GLOBAL namespace
// (plain  \\.\pipe\<name> ) is refused.
//
// A single-process program is fine. But a MULTI-PROCESS GUI program - Electron: a Chromium browser
// process plus its GPU / renderer / utility children, and the app's Node backend plus the workers
// Vite / esbuild spawn - talks between its own processes over named pipes:
//   - Chromium's Mojo IPC uses global pipe names ( \\.\pipe\mojo.* ),
//   - libuv's child_process stdio pipes use global pipe names ( \\.\pipe\uv\* ).
// Inside the AppContainer those creates/opens are refused: Chromium cannot connect its processes
// ("platform_channel.cc ... Access is denied"), and a node spawn with piped stdio hangs forever (libuv
// retries the refused create). The throwaway app copy the assistant drives needs the shim, and so does
// any caged node that spawns a child with piped stdio (npm scripts, build tools).
//
// WHAT THIS DOES
// --------------
// Loaded into every process of the cage, this DLL intercepts the pipe entry points (CreateNamedPipe +
// CreateFile, both W and A) and, when a name is in the GLOBAL pipe namespace, rewrites it into the
// LOCAL\ namespace - so the server that creates  \\.\pipe\mojo.X  and the client that opens it BOTH
// end up at  \\.\pipe\LOCAL\mojo.X , inside the container's own namespace, and find each other. An
// open that finds no such pipe there falls back to the global name: the core's bridges are made
// outside the cage, for it (open_pipe). It also intercepts process creation so every child the
// program spawns is launched with this same DLL loaded, keeping the whole process tree consistent.
// Two smaller compatibility fixes ride along: a denied read-only look at a folder ABOVE the cage's
// granted roots is answered from an empty stand-in folder (the "surroundings" section below), and
// the package-identity APIs report "no package" (so Electron does not take a Store-app path).
// A third one is opt-in (CAGE_SHIM_COMMAND_JOBS, set by the core for an agent CLI that needs it):
// the cage's first program - or the program the core names - gets a job object per command it
// starts, so its  taskkill /PID n /T /F  - refused in an AppContainer - still ends that command's
// whole tree ("A job per command" below). A fourth is opt-in too (CAGE_SHIM_HIDE_NAMES): files with
// the names the core lists look absent, so an agent CLI that picks its shell by looking for one
// (Mistral Vibe and Git's bash.exe, which no AppContainer can start) takes its other shell ("Hidden
// names" below). A fifth is opt-in as well (CAGE_SHIM_PRIVATE_ACL): a "private" permission list a
// caged program builds for what it creates - SYSTEM, Administrators and the owner only - also names
// the program's own container, without which the program cannot open what it has just made (Python's
// private folders and lock files: "Private ACLs" below).
// It is purely a COMPATIBILITY shim: it changes WHERE a pipe lives (the container's own private
// namespace, which the container is allowed to use), how a denial looks, which files an agent sees
// as there, how the cage's own program ends what it started and whether the cage may use what it
// made itself private, never what the cage permits. The pipe redirection is the same
// brokering Chromium's own sandbox performs for its sandboxed children; here the cage is imposed from
// the outside, so the shim supplies it.
//
// It is injected with Microsoft Detours (native/detours, vendored) at the cage launch (sandbox-helper
// --shim, detours-launch.cpp) and propagates itself to children through its CreateProcess hooks
// (finish_child).

#include <windows.h>
#include <sddl.h>
#include <wchar.h>
#include <detours.h>
#include "shim-pick.h"

// The ANSI path to THIS DLL, captured at load, so the CreateProcess hooks can inject it into children
// (Detours hands the child an ANSI name). A path the ANSI code page cannot spell goes as its 8.3 short
// name, as the helper does for --shim; with neither it stays empty and children get no shim.
static char g_shim_dll[MAX_PATH * 2] = {0};
static void capture_own_path(HINSTANCE self) {
    wchar_t full[MAX_PATH * 2];
    wchar_t shortp[MAX_PATH * 2];
    DWORD n = GetModuleFileNameW(self, full, MAX_PATH * 2);
    if (n == 0 || n >= MAX_PATH * 2) return;
    const wchar_t *tries[2] = {full, NULL};
    DWORD s = GetShortPathNameW(full, shortp, MAX_PATH * 2);
    if (s > 0 && s < MAX_PATH * 2) tries[1] = shortp;
    for (int k = 0; k < 2 && tries[k]; k++) {
        BOOL lossy = FALSE;
        int m = WideCharToMultiByte(CP_ACP, WC_NO_BEST_FIT_CHARS, tries[k], -1, g_shim_dll,
                                    (int)sizeof(g_shim_dll), NULL, &lossy);
        if (m > 0 && !lossy) return;
    }
    g_shim_dll[0] = 0;
}

// Opt-in diagnostics: when the env var CAGE_SHIM_LOG names a (writable) file, every process in the cage
// appends what it loaded and every pipe name it redirected. Off (zero cost) unless the var is set - it
// is the only way to see inside the cage, where there is no console. (The log file is opened before the
// hooks attach.)
static HANDLE g_log = INVALID_HANDLE_VALUE;
static void log_raw(const char *s) {
    if (g_log == INVALID_HANDLE_VALUE) return;
    DWORD w = 0;
    WriteFile(g_log, s, (DWORD)lstrlenA(s), &w, NULL);
}
static void log_wide(const wchar_t *w) {
    if (g_log == INVALID_HANDLE_VALUE || !w) return;
    char b[1200];
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, b, (int)sizeof(b) - 1, NULL, NULL);
    if (n > 0) {
        b[n - 1] = '\0';
        log_raw(b);
    }
}

// Real (un-hooked) entry points, bound before the hooks are attached.
static HANDLE(WINAPI *Real_CreateFileW)(LPCWSTR, DWORD, DWORD, LPSECURITY_ATTRIBUTES, DWORD, DWORD,
                                        HANDLE) = CreateFileW;
static HANDLE(WINAPI *Real_CreateNamedPipeW)(LPCWSTR, DWORD, DWORD, DWORD, DWORD, DWORD, DWORD,
                                             LPSECURITY_ATTRIBUTES) = CreateNamedPipeW;
static HANDLE(WINAPI *Real_CreateFileA)(LPCSTR, DWORD, DWORD, LPSECURITY_ATTRIBUTES, DWORD, DWORD,
                                        HANDLE) = CreateFileA;
static HANDLE(WINAPI *Real_CreateNamedPipeA)(LPCSTR, DWORD, DWORD, DWORD, DWORD, DWORD, DWORD,
                                             LPSECURITY_ATTRIBUTES) = CreateNamedPipeA;
static DWORD(WINAPI *Real_GetFileAttributesW)(LPCWSTR) = GetFileAttributesW;
static BOOL(WINAPI *Real_GetFileAttributesExW)(LPCWSTR, GET_FILEEX_INFO_LEVELS,
                                               LPVOID) = GetFileAttributesExW;
static HANDLE(WINAPI *Real_FindFirstFileExW)(LPCWSTR, FINDEX_INFO_LEVELS, LPVOID, FINDEX_SEARCH_OPS,
                                             LPVOID, DWORD) = FindFirstFileExW;
static BOOL(WINAPI *Real_CreateProcessW)(LPCWSTR, LPWSTR, LPSECURITY_ATTRIBUTES,
                                         LPSECURITY_ATTRIBUTES, BOOL, DWORD, LPVOID, LPCWSTR,
                                         LPSTARTUPINFOW, LPPROCESS_INFORMATION) = CreateProcessW;
static BOOL(WINAPI *Real_CreateProcessAsUserW)(HANDLE, LPCWSTR, LPWSTR, LPSECURITY_ATTRIBUTES,
                                               LPSECURITY_ATTRIBUTES, BOOL, DWORD, LPVOID, LPCWSTR,
                                               LPSTARTUPINFOW,
                                               LPPROCESS_INFORMATION) = CreateProcessAsUserW;
// Diagnostic-only (active only with CAGE_SHIM_LOG): trace DLL loads and the process exit, to see where
// a caged process dies when it fails before running any code of its own.
static HMODULE(WINAPI *Real_LoadLibraryExW)(LPCWSTR, HANDLE, DWORD) = LoadLibraryExW;
static void(WINAPI *Real_ExitProcess)(UINT) = ExitProcess;

// Package-identity APIs. In an AppContainer these would otherwise report a package, making Electron /
// Chromium believe it is a packaged (Windows Store / UWP) app and take a store-install path that bails
// out of a plain desktop launch. We force "no package" so it runs as the ordinary desktop app it is.
// Resolved at load (they live in kernelbase / the appmodel apiset), hooked only when present.
#define APPMODEL_ERROR_NO_PACKAGE_ 15700L
typedef LONG(WINAPI *GetCurrentPackageId_t)(UINT32 *, BYTE *);
typedef LONG(WINAPI *GetCurrentPackageFullName_t)(UINT32 *, PWSTR);
typedef LONG(WINAPI *GetCurrentPackageFamilyName_t)(UINT32 *, PWSTR);
static GetCurrentPackageId_t Real_GetCurrentPackageId = NULL;
static GetCurrentPackageFullName_t Real_GetCurrentPackageFullName = NULL;
static GetCurrentPackageFamilyName_t Real_GetCurrentPackageFamilyName = NULL;
static LONG WINAPI Hook_GetCurrentPackageId(UINT32 *len, BYTE *buf) {
    (void)len;
    (void)buf;
    return APPMODEL_ERROR_NO_PACKAGE_;
}
static LONG WINAPI Hook_GetCurrentPackageFullName(UINT32 *len, PWSTR name) {
    (void)len;
    (void)name;
    return APPMODEL_ERROR_NO_PACKAGE_;
}
static LONG WINAPI Hook_GetCurrentPackageFamilyName(UINT32 *len, PWSTR name) {
    (void)len;
    (void)name;
    return APPMODEL_ERROR_NO_PACKAGE_;
}

// Lower-case an ASCII-range wchar (pipe names are ASCII; the namespace keywords are compared
// case-insensitively, as Win32 does).
static wchar_t lc(wchar_t c) { return (c >= L'A' && c <= L'Z') ? (wchar_t)(c + 32) : c; }

// If `in` is a GLOBAL named-pipe path ( \\.\pipe\<rest>  or  \\?\pipe\<rest> ) whose <rest> is not
// already under LOCAL\, write the LOCAL-namespaced equivalent into `out` and return true. Otherwise
// return false and leave `out` untouched. The \\.\ vs \\?\ form is preserved; only "LOCAL\" is
// inserted after the 9-char "\\.\pipe\" prefix.
static bool rewrite_pipe_name(const wchar_t *in, wchar_t *out, size_t outcap) {
    if (!in) return false;
    if (in[0] != L'\\' || in[1] != L'\\') return false;
    if (in[2] != L'.' && in[2] != L'?') return false;
    if (in[3] != L'\\') return false;
    static const wchar_t kw[] = L"pipe\\";
    for (int i = 0; i < 5; i++) {
        if (lc(in[4 + i]) != kw[i]) return false;
    }
    const wchar_t *rest = in + 9; // past "\\.\pipe\"
    if (rest[0] == L'\0') return false; // the bare device, nothing to redirect
    static const wchar_t local[] = L"local\\";
    bool already = true;
    for (int i = 0; i < 6; i++) {
        if (lc(rest[i]) != local[i]) {
            already = false;
            break;
        }
    }
    if (already) return false;
    size_t rest_len = 0;
    while (rest[rest_len]) rest_len++;
    size_t need = 9 + 6 + rest_len + 1; // prefix + "LOCAL\" + rest + NUL
    if (need > outcap) return false;
    wmemcpy(out, in, 9);              // "\\.\pipe\" (original . or ? kept)
    wmemcpy(out + 9, L"LOCAL\\", 6);  // "LOCAL\"
    wmemcpy(out + 15, rest, rest_len + 1);
    return true;
}

// ---- The cage's surroundings read as EMPTY folders, not denied -----------------------------------
// The folders ABOVE the cage's granted roots (C:\, C:\Users, the user's profile...) are denied to it.
// Tools that walk up from their working folder - esbuild looks for package.json / tsconfig.json in
// every parent, up to the root - treat an unreadable parent as EMPTY on Linux / macOS (EACCES / EPERM)
// but ABORT on Windows' ERROR_ACCESS_DENIED, which Go does not map to EACCES ("Cannot read directory
// "C:/": Access is denied"); "not found" does not do either (esbuild then
// drops every folder below it too). So a READ-ONLY look at a strict ancestor of a granted root that
// ALREADY FAILED with access denied is answered from an empty stand-in folder instead - the one the
// helper makes in the container's own profile folder (CAGE_SHIM_EMPTY): the ancestor looks like an
// empty folder, as it does to those tools elsewhere. Nothing of the real ancestor is opened or shown,
// nothing is widened, and a write / delete keeps its access denied. The roots come from the helper too
// (CAGE_SHIM_ROOTS, '|'-separated full paths), kept normalized here.
static wchar_t g_roots[32768]; // normalized roots, each NUL-terminated, an empty one at the end
static bool g_have_roots = false;
static wchar_t g_empty[MAX_PATH * 4]; // the empty stand-in folder, "" = none (the mapping is off)

// Normalize a path for the ancestor test: full path, no \\?\ prefix, backslashes, ASCII lower case,
// no trailing backslash ("C:\" -> "c:"). False when it cannot be made full.
static bool norm_path(const wchar_t *in, wchar_t *out, DWORD cap) {
    wchar_t full[MAX_PATH * 4];
    DWORD n = GetFullPathNameW(in, MAX_PATH * 4, full, NULL);
    if (n == 0 || n >= MAX_PATH * 4) return false;
    const wchar_t *p = full;
    if (p[0] == L'\\' && p[1] == L'\\' && p[2] == L'?' && p[3] == L'\\') p += 4;
    DWORD len = 0;
    for (; *p && len + 1 < cap; p++) out[len++] = (*p == L'/') ? L'\\' : lc(*p);
    while (len > 0 && out[len - 1] == L'\\') len--;
    out[len] = L'\0';
    return len > 0;
}

static void load_roots() {
    wchar_t raw[32768];
    DWORD n = GetEnvironmentVariableW(L"CAGE_SHIM_ROOTS", raw, 32768);
    if (n == 0 || n >= 32768) return;
    size_t at = 0;
    wchar_t *next = NULL;
    for (wchar_t *tok = wcstok_s(raw, L"|", &next); tok; tok = wcstok_s(NULL, L"|", &next)) {
        wchar_t norm[MAX_PATH * 4];
        if (!norm_path(tok, norm, MAX_PATH * 4)) continue;
        size_t len = wcslen(norm);
        if (at + len + 2 >= 32768) break;
        wmemcpy(g_roots + at, norm, len + 1);
        at += len + 1;
    }
    g_roots[at] = L'\0';
    DWORD e = GetEnvironmentVariableW(L"CAGE_SHIM_EMPTY", g_empty, MAX_PATH * 4);
    if (e == 0 || e >= MAX_PATH * 4) g_empty[0] = L'\0';
    g_have_roots = at > 0 && g_empty[0];
}

// True when `path` is a strict ancestor of one of the cage's granted roots.
static bool is_cage_ancestor(const wchar_t *path) {
    wchar_t p[MAX_PATH * 4];
    if (!path || !norm_path(path, p, MAX_PATH * 4)) return false;
    size_t n = wcslen(p);
    for (const wchar_t *r = g_roots; *r; r += wcslen(r) + 1) {
        if (wcslen(r) > n && wcsncmp(r, p, n) == 0 && r[n] == L'\\') return true;
    }
    return false;
}

// After a failed call on `path`: was it access denied on an ancestor of the cage? The caller's last
// error is kept either way.
static bool surrounding_denied(const wchar_t *path) {
    DWORD err = GetLastError();
    bool hit = err == ERROR_ACCESS_DENIED && g_have_roots && is_cage_ancestor(path);
    if (hit) {
        log_raw("[shim] empty stand-in for ");
        log_wide(path);
        log_raw("\n");
    }
    SetLastError(err);
    return hit;
}

// No write, delete or security change asked: a look, which the stand-in may answer.
static bool read_only_access(DWORD access) {
    const DWORD writes = GENERIC_WRITE | GENERIC_ALL | FILE_WRITE_DATA | FILE_APPEND_DATA |
                         FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES | FILE_DELETE_CHILD | DELETE |
                         WRITE_DAC | WRITE_OWNER;
    return (access & writes) == 0;
}

// A denied read-only open of an ancestor -> the empty stand-in folder; else INVALID_HANDLE_VALUE with
// the caller's error kept.
static HANDLE standin_open(const wchar_t *name, DWORD access, DWORD share, LPSECURITY_ATTRIBUTES sa,
                           DWORD disp, DWORD flags) {
    if (disp != OPEN_EXISTING || !read_only_access(access) || !surrounding_denied(name)) {
        return INVALID_HANDLE_VALUE;
    }
    HANDLE h = Real_CreateFileW(g_empty, access, share, sa, OPEN_EXISTING,
                                flags | FILE_FLAG_BACKUP_SEMANTICS, NULL);
    if (h == INVALID_HANDLE_VALUE) SetLastError(ERROR_ACCESS_DENIED);
    return h;
}

// Open a pipe a program of the cage asked for by its GLOBAL name (`name`; `local` = its LOCAL\ form).
// A pipe the cage's own programs made lives under LOCAL\ (the create hooks put it there), so that is
// tried first. A pipe made OUTSIDE the cage for it - the core's bridges (sandbox-helper --pipe-bridge:
// the egress broker, the terminal agent's hook channel), whose DACL admits this container - lives in
// the global namespace, so when LOCAL\ has no such pipe the name is opened as given: what the cage
// could open without the shim, the pipe's own DACL still deciding (without this fallback every caged
// client of a bridge gets "not found"). A miss in both answers LOCAL\'s error.
static HANDLE open_pipe(const wchar_t *name, const wchar_t *local, DWORD access, DWORD share,
                        LPSECURITY_ATTRIBUTES sa, DWORD disp, DWORD flags, HANDLE tmpl) {
    log_raw("[shim] open ");
    log_wide(name);
    log_raw(" -> ");
    log_wide(local);
    HANDLE h = Real_CreateFileW(local, access, share, sa, disp, flags, tmpl);
    DWORD err = GetLastError();
    if (h != INVALID_HANDLE_VALUE || (err != ERROR_FILE_NOT_FOUND && err != ERROR_PATH_NOT_FOUND)) {
        log_raw("\n");
        SetLastError(err);
        return h;
    }
    h = Real_CreateFileW(name, access, share, sa, disp, flags, tmpl);
    DWORD gerr = GetLastError();
    if (h != INVALID_HANDLE_VALUE) {
        log_raw(" (absent; the global pipe opened)\n");
        return h;
    }
    log_raw("\n");
    SetLastError(gerr == ERROR_FILE_NOT_FOUND || gerr == ERROR_PATH_NOT_FOUND ? err : gerr);
    return h;
}

// ---- Hidden names (opt-in: CAGE_SHIM_HIDE_NAMES in the cage's environment) ----------------------
// '|'-separated file names (any case): a path whose last part is one of them answers "not found" to
// the look-up and open calls a program makes before it starts one (CreateFile, GetFileAttributes(Ex),
// FindFirstFileEx, GetFileInformationByName - Python's os.stat). Set by the core for Mistral Vibe,
// which runs its commands and hooks in Git Bash whenever it finds a bash.exe (the PATH, beside git.exe,
// %ProgramFiles%\Git - and Windows resets %ProgramFiles% in every process, so no env can hide it),
// else in PowerShell; no MSYS2 program can start in an AppContainer. It hides, it grants nothing: a
// hidden program could not have run in the cage anyway.
static wchar_t g_hide[2048]; // lower-case names, each NUL-terminated, an empty one at the end
static bool g_have_hide = false;

// The last part of a path (after its last '\\' or '/').
static const wchar_t *base_name(const wchar_t *path) {
    const wchar_t *base = path;
    for (const wchar_t *p = path; *p; p++) {
        if (*p == L'\\' || *p == L'/') base = p + 1;
    }
    return base;
}

// Splits a '|'-separated list of names (`raw`, cut up in place) into `out`: each name lower-cased and
// NUL-terminated, an empty one at the end. False when it holds no name.
static bool load_names(wchar_t *raw, wchar_t *out, size_t cap) {
    size_t at = 0;
    wchar_t *next = NULL;
    for (wchar_t *tok = wcstok_s(raw, L"|", &next); tok; tok = wcstok_s(NULL, L"|", &next)) {
        size_t len = wcslen(tok);
        if (!len || at + len + 2 >= cap) continue;
        for (size_t i = 0; i < len; i++) out[at + i] = lc(tok[i]);
        out[at + len] = L'\0';
        at += len + 1;
    }
    out[at] = L'\0';
    return at > 0;
}

// True when `name` is in a list load_names made (any case).
static bool name_in_list(const wchar_t *name, const wchar_t *list) {
    for (const wchar_t *r = list; *r; r += wcslen(r) + 1) {
        const wchar_t *a = name;
        const wchar_t *b = r;
        while (*a && *b && lc(*a) == *b) a++, b++;
        if (!*a && !*b) return true;
    }
    return false;
}

static void load_hide() {
    wchar_t raw[2048];
    DWORD n = GetEnvironmentVariableW(L"CAGE_SHIM_HIDE_NAMES", raw, 2048);
    if (n == 0 || n >= 2048) return;
    g_have_hide = load_names(raw, g_hide, 2048);
}

// True when the last part of `path` is a hidden name.
static bool hidden_name(const wchar_t *path) {
    if (!g_have_hide || !path || !name_in_list(base_name(path), g_hide)) return false;
    log_raw("[shim] hidden ");
    log_wide(path);
    log_raw("\n");
    return true;
}

// GetFileInformationByName (Windows 11 24H2+, kernelbase only): looked up at load, hooked when present.
typedef BOOL(WINAPI *GetFileInformationByName_t)(PCWSTR, int, PVOID, ULONG);
static GetFileInformationByName_t Real_GetFileInformationByName = NULL;
static BOOL WINAPI Hook_GetFileInformationByName(PCWSTR name, int cls, PVOID buf, ULONG size) {
    if (hidden_name(name)) {
        SetLastError(ERROR_FILE_NOT_FOUND);
        return FALSE;
    }
    return Real_GetFileInformationByName(name, cls, buf, size);
}

static HANDLE WINAPI Hook_CreateFileW(LPCWSTR name, DWORD access, DWORD share,
                                      LPSECURITY_ATTRIBUTES sa, DWORD disp, DWORD flags,
                                      HANDLE tmpl) {
    wchar_t buf[600];
    if (rewrite_pipe_name(name, buf, 600)) {
        return open_pipe(name, buf, access, share, sa, disp, flags, tmpl);
    }
    if (hidden_name(name)) {
        SetLastError(ERROR_FILE_NOT_FOUND);
        return INVALID_HANDLE_VALUE;
    }
    HANDLE h = Real_CreateFileW(name, access, share, sa, disp, flags, tmpl);
    if (h == INVALID_HANDLE_VALUE) return standin_open(name, access, share, sa, disp, flags);
    return h;
}

static DWORD WINAPI Hook_GetFileAttributesW(LPCWSTR name) {
    if (hidden_name(name)) {
        SetLastError(ERROR_FILE_NOT_FOUND);
        return INVALID_FILE_ATTRIBUTES;
    }
    DWORD a = Real_GetFileAttributesW(name);
    if (a == INVALID_FILE_ATTRIBUTES && surrounding_denied(name)) return Real_GetFileAttributesW(g_empty);
    return a;
}

static BOOL WINAPI Hook_GetFileAttributesExW(LPCWSTR name, GET_FILEEX_INFO_LEVELS level, LPVOID info) {
    if (hidden_name(name)) {
        SetLastError(ERROR_FILE_NOT_FOUND);
        return FALSE;
    }
    BOOL ok = Real_GetFileAttributesExW(name, level, info);
    if (!ok && surrounding_denied(name)) return Real_GetFileAttributesExW(g_empty, level, info);
    return ok;
}

static HANDLE WINAPI Hook_FindFirstFileExW(LPCWSTR name, FINDEX_INFO_LEVELS level, LPVOID data,
                                           FINDEX_SEARCH_OPS op, LPVOID filter, DWORD flags) {
    if (hidden_name(name)) {
        SetLastError(ERROR_FILE_NOT_FOUND);
        return INVALID_HANDLE_VALUE;
    }
    HANDLE h = Real_FindFirstFileExW(name, level, data, op, filter, flags);
    if (h != INVALID_HANDLE_VALUE || !name) return h;
    // The pattern names the folder's contents ("C:\*"): the folder is what was denied, and the same
    // pattern is then run in the stand-in.
    wchar_t dir[MAX_PATH * 4];
    size_t len = wcslen(name);
    if (len >= MAX_PATH * 4) return h;
    wmemcpy(dir, name, len + 1);
    wchar_t *slash = wcsrchr(dir, L'\\');
    wchar_t *fwd = wcsrchr(dir, L'/');
    if (fwd > slash) slash = fwd;
    if (!slash) return h;
    const wchar_t *pattern = name + (slash - dir) + 1;
    *(slash + 1) = L'\0';
    if (!surrounding_denied(dir)) return h;
    wchar_t alt[MAX_PATH * 4];
    if (swprintf_s(alt, MAX_PATH * 4, L"%ls\\%ls", g_empty, pattern) < 0) return h;
    return Real_FindFirstFileExW(alt, level, data, op, filter, flags);
}

static HANDLE WINAPI Hook_CreateNamedPipeW(LPCWSTR name, DWORD open_mode, DWORD pipe_mode,
                                           DWORD max_inst, DWORD out_buf, DWORD in_buf,
                                           DWORD timeout, LPSECURITY_ATTRIBUTES sa) {
    wchar_t buf[600];
    if (rewrite_pipe_name(name, buf, 600)) {
        log_raw("[shim] create ");
        log_wide(name);
        log_raw(" -> ");
        log_wide(buf);
        log_raw("\n");
        name = buf;
    }
    return Real_CreateNamedPipeW(name, open_mode, pipe_mode, max_inst, out_buf, in_buf, timeout, sa);
}

// The ANSI pair matters as much: libuv (node's child_process stdio pipes) creates its pipes with
// CreateNamedPipeA("\\?\pipe\uv\...") and opens the child end with CreateFileA - and the A entry points
// do not pass through the exported W ones, so the W hooks never see them. Worse, libuv takes the
// AppContainer's ERROR_ACCESS_DENIED for a name collision and retries forever (uv__pipe_server), so an
// unhooked A create HANGS the spawning thread (a caged Electron main process freezes at its first
// piped spawn). A pipe name is widened, rewritten and sent to the real W call; anything else goes to
// the real A call untouched.
static bool widen_pipe_name(LPCSTR name, wchar_t *wide, int cap) {
    if (!name || name[0] != '\\' || name[1] != '\\') return false; // cheap: not a \\.\ or \\?\ path
    return MultiByteToWideChar(CP_ACP, 0, name, -1, wide, cap) > 0;
}

static HANDLE WINAPI Hook_CreateFileA(LPCSTR name, DWORD access, DWORD share,
                                      LPSECURITY_ATTRIBUTES sa, DWORD disp, DWORD flags,
                                      HANDLE tmpl) {
    wchar_t wide[600];
    wchar_t buf[600];
    if (widen_pipe_name(name, wide, 600) && rewrite_pipe_name(wide, buf, 600)) {
        return open_pipe(wide, buf, access, share, sa, disp, flags, tmpl);
    }
    if (g_have_hide && name && MultiByteToWideChar(CP_ACP, 0, name, -1, wide, 600) > 0 &&
        hidden_name(wide)) {
        SetLastError(ERROR_FILE_NOT_FOUND);
        return INVALID_HANDLE_VALUE;
    }
    HANDLE h = Real_CreateFileA(name, access, share, sa, disp, flags, tmpl);
    if (h == INVALID_HANDLE_VALUE && name && g_have_roots) {
        DWORD err = GetLastError();
        int ok = MultiByteToWideChar(CP_ACP, 0, name, -1, wide, 600);
        SetLastError(err);
        if (ok > 0) return standin_open(wide, access, share, sa, disp, flags);
    }
    return h;
}

static HANDLE WINAPI Hook_CreateNamedPipeA(LPCSTR name, DWORD open_mode, DWORD pipe_mode,
                                           DWORD max_inst, DWORD out_buf, DWORD in_buf,
                                           DWORD timeout, LPSECURITY_ATTRIBUTES sa) {
    wchar_t wide[600];
    wchar_t buf[600];
    if (widen_pipe_name(name, wide, 600) && rewrite_pipe_name(wide, buf, 600)) {
        log_raw("[shim] create ");
        log_wide(wide);
        log_raw(" -> ");
        log_wide(buf);
        log_raw("\n");
        return Real_CreateNamedPipeW(buf, open_mode, pipe_mode, max_inst, out_buf, in_buf, timeout,
                                     sa);
    }
    return Real_CreateNamedPipeA(name, open_mode, pipe_mode, max_inst, out_buf, in_buf, timeout, sa);
}

// ---- A job per command (opt-in: CAGE_SHIM_COMMAND_JOBS in the cage's environment) ----------------
// A caged agent CLI must be able to stop a command it started, with everything that command started.
// On Windows the usual way is  taskkill /PID <pid> /T /F  (Claude Code's only way), which cannot work
// in the AppContainer: taskkill is refused there, and no caged process can list the others to walk a
// tree. So, when the core asks for it, the cage's FIRST program (the agent CLI: the one the helper
// started, not a program a shimmed process started) puts every child it starts in a job object of its
// own, while the child is still suspended - so everything the child starts later is in that job too,
// orphans included. When that same program then starts  taskkill /PID <pid> /T /F  for one of those
// children, the hook ends the child's job (the whole tree) and starts a command that does nothing and
// exits 0 in taskkill's place. Any other taskkill call runs as it is.
// CAGE_SHIM_COMMAND_JOBS=1 picks the cage's first program; any other value is a '|'-separated list of
// program file names (any case), and a process with one of those names does it wherever it sits in the
// tree - Mistral Vibe's commands, and its  taskkill /F /T /PID , come from vibe-app-server.exe, a child
// of the program the helper starts.
// Only that one program does it: a job per child at EVERY level would keep a node / libuv program's
// own kill-on-close job (one job shared by all its children) from taking more than its first child - a
// process that already has a job of its own cannot join a job another one is already in.
// The jobs carry no limit (no kill-on-close): a child that outlives its parent still does. They nest
// under the cage's own kill-on-close job, which still ends everything with the cage.

// The mark a shimmed process leaves in every child it starts (a Detours payload), so the child's shim
// knows it is NOT the cage's first program.
static const GUID kStartedByShim = {
    0x6f3b0a52, 0x8c1d, 0x4e7a, {0x9b, 0x35, 0x2a, 0x61, 0xd4, 0x0e, 0x7c, 0x19}};
static bool g_jobs_opt_in = false;  // the core asked for command jobs in this cage: mark every child
static bool g_command_jobs = false; // ... and this process is the one that holds them: a job per child

struct CommandJob {
    DWORD pid;      // the child's process id (kept ours by the open process handle: never reused)
    HANDLE process; // the child (SYNCHRONIZE), to tell when it has ended
    HANDLE job;     // its job
};
#define COMMAND_JOBS_MAX 512
static CommandJob g_jobs[COMMAND_JOBS_MAX];
static CRITICAL_SECTION g_jobs_lock;

// Put the still-suspended child in a new job and remember it. A failure leaves the child as it was:
// it runs, only without a job to end it by.
static void command_job_add(LPPROCESS_INFORMATION pi) {
    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (!job) {
        log_raw("[shim] command job: CreateJobObject failed\n");
        return;
    }
    HANDLE proc = NULL;
    if (!AssignProcessToJobObject(job, pi->hProcess) ||
        !DuplicateHandle(GetCurrentProcess(), pi->hProcess, GetCurrentProcess(), &proc, SYNCHRONIZE,
                         FALSE, 0)) {
        log_raw("[shim] command job: the child could not be put in its job\n");
        CloseHandle(job);
        return;
    }
    int slot = -1;
    EnterCriticalSection(&g_jobs_lock);
    for (int i = 0; i < COMMAND_JOBS_MAX; i++) {
        // A child that has ended frees its slot (what it left running stays in the cage's own job).
        if (g_jobs[i].job && WaitForSingleObject(g_jobs[i].process, 0) == WAIT_OBJECT_0) {
            CloseHandle(g_jobs[i].process);
            CloseHandle(g_jobs[i].job);
            g_jobs[i].job = NULL;
        }
        if (!g_jobs[i].job && slot < 0) slot = i;
    }
    if (slot >= 0) {
        g_jobs[slot].pid = pi->dwProcessId;
        g_jobs[slot].process = proc;
        g_jobs[slot].job = job;
    }
    LeaveCriticalSection(&g_jobs_lock);
    if (slot < 0) {
        log_raw("[shim] command job: the table is full\n");
        CloseHandle(proc);
        CloseHandle(job);
    } else if (g_log != INVALID_HANDLE_VALUE) {
        char b[64];
        wsprintfA(b, "[shim] command job for pid=%lu\n", pi->dwProcessId);
        log_raw(b);
    }
}

// End the jobs of these children - all of them or none: false when one is not a child we hold a job
// for (the call then runs as it is).
static bool command_jobs_end(const DWORD *pids, int count) {
    bool ok = true;
    EnterCriticalSection(&g_jobs_lock);
    HANDLE jobs[16];
    for (int k = 0; k < count && ok; k++) {
        jobs[k] = NULL;
        for (int i = 0; i < COMMAND_JOBS_MAX; i++) {
            if (g_jobs[i].job && g_jobs[i].pid == pids[k]) jobs[k] = g_jobs[i].job;
        }
        if (!jobs[k]) ok = false;
    }
    for (int k = 0; k < count && ok; k++) {
        if (!TerminateJobObject(jobs[k], 1)) ok = false;
    }
    LeaveCriticalSection(&g_jobs_lock);
    return ok;
}

// The next argument of a command line (a quoted run may hold spaces; the quotes are dropped). Returns
// where to go on, NULL when there is none left.
static const wchar_t *next_arg(const wchar_t *p, wchar_t *out, size_t cap) {
    while (*p == L' ' || *p == L'\t') p++;
    if (!*p) return NULL;
    size_t n = 0;
    bool quoted = false;
    for (; *p && (quoted || (*p != L' ' && *p != L'\t')); p++) {
        if (*p == L'"') {
            quoted = !quoted;
        } else if (n + 1 < cap) {
            out[n++] = lc(*p);
        }
    }
    out[n] = L'\0';
    return p;
}

// Is this  taskkill /PID <pid> [/PID <pid>]... /T /F  (any order, / or -, any case) and nothing else?
// The process ids go to pids (at most 16).
static bool parse_tree_kill(LPCWSTR app, LPCWSTR cmd, DWORD *pids, int *count) {
    wchar_t arg[MAX_PATH * 2];
    if (!cmd) return false;
    const wchar_t *p = next_arg(cmd, arg, MAX_PATH * 2);
    if (!p) return false;
    if (app) {
        size_t n = 0;
        for (; app[n] && n + 1 < MAX_PATH * 2; n++) arg[n] = lc(app[n]);
        arg[n] = L'\0';
    }
    const wchar_t *base = arg;
    for (const wchar_t *q = arg; *q; q++) {
        if (*q == L'\\' || *q == L'/') base = q + 1;
    }
    if (wcscmp(base, L"taskkill.exe") != 0 && wcscmp(base, L"taskkill") != 0) return false;
    bool force = false, tree = false;
    *count = 0;
    while ((p = next_arg(p, arg, MAX_PATH * 2)) != NULL) {
        if (arg[0] != L'/' && arg[0] != L'-') return false;
        if (wcscmp(arg + 1, L"f") == 0) {
            force = true;
        } else if (wcscmp(arg + 1, L"t") == 0) {
            tree = true;
        } else if (wcscmp(arg + 1, L"pid") == 0) {
            p = next_arg(p, arg, MAX_PATH * 2);
            if (!p || !arg[0] || *count >= 16) return false;
            DWORD pid = 0;
            for (const wchar_t *d = arg; *d; d++) {
                if (*d < L'0' || *d > L'9' || pid > 400000000) return false;
                pid = pid * 10 + (DWORD)(*d - L'0');
            }
            pids[(*count)++] = pid;
        } else {
            return false;
        }
    }
    return force && tree && *count > 0;
}

// A child inherits the cage (the AppContainer token is inherited), so it hits the SAME pipe
// restriction - it needs the shim too. It is started suspended, this DLL is added to its import table
// (DetourUpdateProcessWithDll: the DLL loads before any of the child's own code runs), then it is
// resumed - unless the caller asked for a suspended child. The DLL is the one built for the CPU the
// child runs as (shim_pick_dll: on Windows on ARM, this DLL's x64 or ARM64 sibling when the child is
// the other one). A child no shipped DLL fits (a 32-bit program) runs WITHOUT it rather than not at
// all: Detours' own DetourCreateProcessWithDllEx would kill it and fail the call (its fallback, a
// rundll32 helper with a DLL of that architecture, is not shipped).
static void finish_child(LPPROCESS_INFORMATION pi, BOOL want_suspended) {
    char picked[MAX_PATH * 2];
    LPCSTR dll = picked;
    if (!shim_pick_dll(g_shim_dll, SHIM_BUILD_MACHINE, pi->hProcess, picked, sizeof(picked)) ||
        !DetourUpdateProcessWithDll(pi->hProcess, &dll, 1)) {
        log_raw("[shim] child left without the shim (no DLL for its architecture)\n");
    } else if (g_log != INVALID_HANDLE_VALUE) {
        log_raw("[shim] child gets ");
        log_raw(picked);
        log_raw("\n");
    }
    if (g_jobs_opt_in) {
        BYTE mark = 1;
        if (!DetourCopyPayloadToProcess(pi->hProcess, kStartedByShim, &mark, sizeof(mark))) {
            log_raw("[shim] the child could not be marked as started by the shim\n");
        }
    }
    if (g_command_jobs) command_job_add(pi);
    if (!want_suspended) ResumeThread(pi->hThread);
}

static BOOL WINAPI Hook_CreateProcessW(LPCWSTR app, LPWSTR cmd, LPSECURITY_ATTRIBUTES pa,
                                       LPSECURITY_ATTRIBUTES ta, BOOL inherit, DWORD flags,
                                       LPVOID env, LPCWSTR cwd, LPSTARTUPINFOW si,
                                       LPPROCESS_INFORMATION pi) {
    if (g_log != INVALID_HANDLE_VALUE) {
        log_raw("[shim] spawn ");
        log_wide(app ? app : cmd);
        log_raw("\n");
    }
    if (!g_shim_dll[0]) return Real_CreateProcessW(app, cmd, pa, ta, inherit, flags, env, cwd, si, pi);
    // The tree kill of a child this program holds a job for: the job is ended here, and a command
    // that does nothing and exits 0 starts in taskkill's place ("A job per command" above).
    wchar_t noop_app[MAX_PATH + 16];
    wchar_t noop_cmd[MAX_PATH + 48];
    DWORD pids[16];
    int count = 0;
    if (g_command_jobs && parse_tree_kill(app, cmd, pids, &count)) {
        wchar_t sys[MAX_PATH];
        UINT n = GetSystemDirectoryW(sys, MAX_PATH);
        if (n > 0 && n < MAX_PATH && command_jobs_end(pids, count)) {
            log_raw("[shim] tree kill: the command's job ended\n");
            swprintf_s(noop_app, MAX_PATH + 16, L"%ls\\cmd.exe", sys);
            swprintf_s(noop_cmd, MAX_PATH + 48, L"\"%ls\" /d /c exit 0", noop_app);
            app = noop_app;
            cmd = noop_cmd;
        }
    }
    if (!Real_CreateProcessW(app, cmd, pa, ta, inherit, flags | CREATE_SUSPENDED, env, cwd, si, pi)) {
        return FALSE;
    }
    finish_child(pi, (flags & CREATE_SUSPENDED) != 0);
    return TRUE;
}

static BOOL WINAPI Hook_CreateProcessAsUserW(HANDLE token, LPCWSTR app, LPWSTR cmd,
                                             LPSECURITY_ATTRIBUTES pa, LPSECURITY_ATTRIBUTES ta,
                                             BOOL inherit, DWORD flags, LPVOID env, LPCWSTR cwd,
                                             LPSTARTUPINFOW si, LPPROCESS_INFORMATION pi) {
    if (!g_shim_dll[0]) {
        return Real_CreateProcessAsUserW(token, app, cmd, pa, ta, inherit, flags, env, cwd, si, pi);
    }
    if (!Real_CreateProcessAsUserW(token, app, cmd, pa, ta, inherit, flags | CREATE_SUSPENDED, env,
                                   cwd, si, pi)) {
        return FALSE;
    }
    finish_child(pi, (flags & CREATE_SUSPENDED) != 0);
    return TRUE;
}

static HMODULE WINAPI Hook_LoadLibraryExW(LPCWSTR file, HANDLE h, DWORD flags) {
    if (g_log != INVALID_HANDLE_VALUE && file) {
        log_raw("[shim] load ");
        log_wide(file);
        log_raw("\n");
    }
    return Real_LoadLibraryExW(file, h, flags);
}
static void WINAPI Hook_ExitProcess(UINT code) {
    if (g_log != INVALID_HANDLE_VALUE) {
        char b[96];
        wsprintfA(b, "[shim] ExitProcess code=%u pid=%lu\n", code, GetCurrentProcessId());
        log_raw(b);
    }
    Real_ExitProcess(code);
}

// ---- Private ACLs (opt-in: CAGE_SHIM_PRIVATE_ACL=1 in the cage's environment) -------------------
// A program that makes a file or folder "private" gives it a PROTECTED permission list (DACL: no
// entry inherited from the folder) for SYSTEM, Administrators and the owner. Python does: os.mkdir
// with mode 0o700 (so tempfile.mkdtemp too) and the filelock package's mode 0o600 lock files, both
// from an SDDL string through ConvertStringSecurityDescriptorToSecurityDescriptorW. An AppContainer
// process is let in only when the list ALSO names its container, so in the cage such a program
// cannot open what it has just made. Mistral Vibe: the lock of its login file (a renewed login is
// never saved, the next renewal is refused: "sign in again") and its pending-callbacks folder.
// With the switch on, a protected list converted from SDDL in the cage gets one more entry: THIS
// container's SID with Modify - what the core grants the cage on its own folders, no right to
// change permissions. It widens nothing: the list stays protected and closed to everyone else
// (other users, other apps' cages), only the container that builds it is added, and a caged program
// can already create items with inherited permissions wherever it may write. A list built another
// way (not from SDDL), an unprotected one and an empty one are left as they are; so is the ANSI call.
static BOOL(WINAPI *Real_ConvertSddlW)(LPCWSTR, DWORD, PSECURITY_DESCRIPTOR *, PULONG) =
    ConvertStringSecurityDescriptorToSecurityDescriptorW;
static wchar_t g_cage_sid[200]; // this process's container SID, as SDDL spells it ("S-1-15-2-...")
static bool g_private_acl = false;

// On when the switch is set AND this process runs in an AppContainer (its token names one).
static void load_private_acl() {
    wchar_t opt[8];
    DWORD on = GetEnvironmentVariableW(L"CAGE_SHIM_PRIVATE_ACL", opt, 8);
    if (on != 1 || opt[0] != L'1') return;
    HANDLE token = NULL;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return;
    BYTE info[sizeof(TOKEN_APPCONTAINER_INFORMATION) + SECURITY_MAX_SID_SIZE];
    DWORD got = 0;
    LPWSTR text = NULL;
    if (GetTokenInformation(token, TokenAppContainerSid, info, sizeof(info), &got)) {
        PSID sid = ((TOKEN_APPCONTAINER_INFORMATION *)info)->TokenAppContainer;
        if (sid && ConvertSidToStringSidW(sid, &text) && text) {
            size_t len = wcslen(text);
            if (len > 0 && len < 200) {
                wmemcpy(g_cage_sid, text, len + 1);
                g_private_acl = true;
            }
            LocalFree(text);
        }
    }
    CloseHandle(token);
}

// `sddl` with this container's entry added at the end of its protected DACL, into `out` (`cap`
// wide chars); false = nothing to add (no DACL, not protected, no entry in it, the container
// already named, or no room) and `out` is not to be used. The new entry takes the inheritance flags
// of the list's last entry, so it follows a folder's list into what is made in that folder (CPython:
// OICI) and stays plain on a file's (filelock: none).
static bool with_cage_entry(const wchar_t *sddl, wchar_t *out, size_t cap) {
    if (!sddl) return false;

    // The DACL part: a "D:" outside any parenthesis (each part starts with its letter and a colon).
    size_t len = wcslen(sddl);
    size_t dacl = len;
    int depth = 0;
    for (size_t i = 0; i + 1 < len; i++) {
        if (sddl[i] == L'(') depth++;
        else if (sddl[i] == L')') depth--;
        else if (depth == 0 && sddl[i] == L'D' && sddl[i + 1] == L':') {
            dacl = i + 2;
            break;
        }
    }
    if (dacl >= len) return false;

    // Its flags, up to the first entry: protected = a 'P' among them (P, PAI, PAR...).
    size_t at = dacl;
    bool is_protected = false;
    for (; at < len && sddl[at] != L'('; at++) {
        if (sddl[at] == L':') return false; // the next part already: a DACL without entries
        if (sddl[at] == L'P') is_protected = true;
    }
    if (!is_protected || at >= len) return false;

    // Its entries, one "(...)" after the other; the last one's flags = its second field.
    size_t flags_at = 0;
    size_t flags_len = 0;
    while (at < len && sddl[at] == L'(') {
        // Its closing parenthesis (a conditional entry holds parentheses of its own).
        size_t close = at + 1;
        for (int inner = 0; close < len; close++) {
            if (sddl[close] == L'(') inner++;
            else if (sddl[close] == L')' && inner-- == 0) break;
        }
        if (close >= len) return false;
        size_t f = at + 1;
        while (f < close && sddl[f] != L';') f++;
        flags_at = f < close ? f + 1 : close;
        flags_len = 0;
        while (flags_at + flags_len < close && sddl[flags_at + flags_len] != L';') flags_len++;
        at = close + 1;
    }
    if (flags_len > 16) return false;
    for (size_t i = dacl; i + 1 < at; i++) {
        if (wcsncmp(sddl + i, g_cage_sid, wcslen(g_cage_sid)) == 0) return false;
    }

    // <up to the end of the entries> (A;<flags>;0x1301ff;;;<this container>) <the rest>
    static const wchar_t kRights[] = L";0x1301ff;;;"; // Modify + delete child, as the core's grants
    const size_t rights_len = sizeof(kRights) / sizeof(wchar_t) - 1;
    const size_t sid_len = wcslen(g_cage_sid);
    if (len + 3 + flags_len + rights_len + sid_len + 2 > cap) return false;
    wchar_t *o = out;
    wmemcpy(o, sddl, at);
    o += at;
    wmemcpy(o, L"(A;", 3);
    o += 3;
    wmemcpy(o, sddl + flags_at, flags_len);
    o += flags_len;
    wmemcpy(o, kRights, rights_len);
    o += rights_len;
    wmemcpy(o, g_cage_sid, sid_len);
    o += sid_len;
    *o++ = L')';
    wmemcpy(o, sddl + at, len - at + 1); // the rest, its NUL included
    return true;
}

static BOOL WINAPI Hook_ConvertSddlW(LPCWSTR sddl, DWORD rev, PSECURITY_DESCRIPTOR *sd,
                                     PULONG size) {
    wchar_t with[1024];
    if (g_private_acl && with_cage_entry(sddl, with, 1024)) {
        log_raw("[shim] private acl: the container added to ");
        log_wide(sddl);
        log_raw("\n");
        return Real_ConvertSddlW(with, rev, sd, size);
    }
    return Real_ConvertSddlW(sddl, rev, sd, size);
}

// Detours needs the payload DLL to export at least one symbol to bind the injected import.
extern "C" __declspec(dllexport) void __cdecl CagePipeShim(void) {}

BOOL WINAPI DllMain(HINSTANCE self, DWORD reason, LPVOID) {
    if (DetourIsHelperProcess()) return TRUE; // the transient rundll helper Detours may spawn
    if (reason == DLL_PROCESS_ATTACH) {
        DetourRestoreAfterWith(); // undo the temporary import-table edit the injector made
        capture_own_path(self);
        char logpath[MAX_PATH * 2];
        DWORD lp = GetEnvironmentVariableA("CAGE_SHIM_LOG", logpath, sizeof(logpath));
        if (lp > 0 && lp < sizeof(logpath)) {
            g_log = CreateFileA(logpath, FILE_APPEND_DATA,
                                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                                OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
            char head[MAX_PATH * 2 + 64];
            wsprintfA(head, "[shim] attach pid=%lu dll=%s\n", GetCurrentProcessId(), g_shim_dll);
            log_raw(head);
        }
        DisableThreadLibraryCalls(self);
        wchar_t opt[512];
        DWORD on = GetEnvironmentVariableW(L"CAGE_SHIM_COMMAND_JOBS", opt, 512);
        g_jobs_opt_in = on > 0 && on < 512;
        if (g_jobs_opt_in && on == 1 && opt[0] == L'1') {
            DWORD marked = 0;
            g_command_jobs = !DetourFindPayloadEx(kStartedByShim, &marked);
        } else if (g_jobs_opt_in) {
            // A program named in the list, by this process's own file name.
            wchar_t names[512];
            wchar_t self_path[MAX_PATH * 2];
            DWORD sn = GetModuleFileNameW(NULL, self_path, MAX_PATH * 2);
            g_command_jobs = sn > 0 && sn < MAX_PATH * 2 && load_names(opt, names, 512) &&
                             name_in_list(base_name(self_path), names);
        }
        InitializeCriticalSection(&g_jobs_lock);
        if (g_command_jobs) log_raw("[shim] command jobs: on\n");
        DetourTransactionBegin();
        DetourUpdateThread(GetCurrentThread());
        DetourAttach((PVOID *)&Real_CreateFileW, (PVOID)Hook_CreateFileW);
        DetourAttach((PVOID *)&Real_CreateNamedPipeW, (PVOID)Hook_CreateNamedPipeW);
        DetourAttach((PVOID *)&Real_CreateFileA, (PVOID)Hook_CreateFileA);
        DetourAttach((PVOID *)&Real_CreateNamedPipeA, (PVOID)Hook_CreateNamedPipeA);
        load_roots();
        load_hide();
        if (g_have_hide) {
            HMODULE kb = GetModuleHandleW(L"kernelbase.dll");
            if (kb) {
                Real_GetFileInformationByName =
                    (GetFileInformationByName_t)GetProcAddress(kb, "GetFileInformationByName");
            }
            if (Real_GetFileInformationByName) {
                DetourAttach((PVOID *)&Real_GetFileInformationByName,
                             (PVOID)Hook_GetFileInformationByName);
            }
            log_raw("[shim] hidden names: on\n");
        }
        if (g_have_roots || g_have_hide) {
            DetourAttach((PVOID *)&Real_GetFileAttributesW, (PVOID)Hook_GetFileAttributesW);
            DetourAttach((PVOID *)&Real_GetFileAttributesExW, (PVOID)Hook_GetFileAttributesExW);
            DetourAttach((PVOID *)&Real_FindFirstFileExW, (PVOID)Hook_FindFirstFileExW);
        }
        load_private_acl();
        if (g_private_acl) {
            DetourAttach((PVOID *)&Real_ConvertSddlW, (PVOID)Hook_ConvertSddlW);
            log_raw("[shim] private acl: on\n");
        }
        DetourAttach((PVOID *)&Real_CreateProcessW, (PVOID)Hook_CreateProcessW);
        DetourAttach((PVOID *)&Real_CreateProcessAsUserW, (PVOID)Hook_CreateProcessAsUserW);
        HMODULE kbase = GetModuleHandleW(L"kernelbase.dll");
        if (kbase) {
            Real_GetCurrentPackageId =
                (GetCurrentPackageId_t)GetProcAddress(kbase, "GetCurrentPackageId");
            Real_GetCurrentPackageFullName =
                (GetCurrentPackageFullName_t)GetProcAddress(kbase, "GetCurrentPackageFullName");
            Real_GetCurrentPackageFamilyName =
                (GetCurrentPackageFamilyName_t)GetProcAddress(kbase, "GetCurrentPackageFamilyName");
        }
        if (Real_GetCurrentPackageId)
            DetourAttach((PVOID *)&Real_GetCurrentPackageId, (PVOID)Hook_GetCurrentPackageId);
        if (Real_GetCurrentPackageFullName)
            DetourAttach((PVOID *)&Real_GetCurrentPackageFullName,
                         (PVOID)Hook_GetCurrentPackageFullName);
        if (Real_GetCurrentPackageFamilyName)
            DetourAttach((PVOID *)&Real_GetCurrentPackageFamilyName,
                         (PVOID)Hook_GetCurrentPackageFamilyName);
        if (g_log != INVALID_HANDLE_VALUE) {
            DetourAttach((PVOID *)&Real_LoadLibraryExW, (PVOID)Hook_LoadLibraryExW);
            DetourAttach((PVOID *)&Real_ExitProcess, (PVOID)Hook_ExitProcess);
        }
        DetourTransactionCommit();
    } else if (reason == DLL_PROCESS_DETACH) {
        DetourTransactionBegin();
        DetourUpdateThread(GetCurrentThread());
        DetourDetach((PVOID *)&Real_CreateFileW, (PVOID)Hook_CreateFileW);
        DetourDetach((PVOID *)&Real_CreateNamedPipeW, (PVOID)Hook_CreateNamedPipeW);
        DetourDetach((PVOID *)&Real_CreateFileA, (PVOID)Hook_CreateFileA);
        DetourDetach((PVOID *)&Real_CreateNamedPipeA, (PVOID)Hook_CreateNamedPipeA);
        if (Real_GetFileInformationByName) {
            DetourDetach((PVOID *)&Real_GetFileInformationByName,
                         (PVOID)Hook_GetFileInformationByName);
        }
        if (g_have_roots || g_have_hide) {
            DetourDetach((PVOID *)&Real_GetFileAttributesW, (PVOID)Hook_GetFileAttributesW);
            DetourDetach((PVOID *)&Real_GetFileAttributesExW, (PVOID)Hook_GetFileAttributesExW);
            DetourDetach((PVOID *)&Real_FindFirstFileExW, (PVOID)Hook_FindFirstFileExW);
        }
        if (g_private_acl) DetourDetach((PVOID *)&Real_ConvertSddlW, (PVOID)Hook_ConvertSddlW);
        DetourDetach((PVOID *)&Real_CreateProcessW, (PVOID)Hook_CreateProcessW);
        DetourDetach((PVOID *)&Real_CreateProcessAsUserW, (PVOID)Hook_CreateProcessAsUserW);
        DetourTransactionCommit();
    }
    return TRUE;
}
