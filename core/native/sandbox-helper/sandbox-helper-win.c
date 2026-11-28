// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

/*
 * sandbox-helper-win - the Windows cage of the AI assistant's tools (AppContainer).
 *
 * WHAT IT IS
 *   The Windows counterpart of sandbox-helper.c (the Linux Landlock cage). Windows has
 *   no built-in "run this command sandboxed" CLI (no `sandbox-exec` equivalent), so this
 *   is a tiny, dependency-free program that builds an AppContainer scoped to the paths it
 *   is handed, then launches the target command INSIDE it. An AppContainer token is
 *   inherited by every child process and is strictly one-way (a process can never remove
 *   itself from its AppContainer), so the target - and every dev tool it spawns (node,
 *   npm, git, prettier...) - is confined to the granted paths and can never widen back out.
 *
 *   Each app gets its own AppContainer SID (--profile), and a path is reachable only once
 *   it carries an ACE for that SID (--ro / --rw). The user's data - the profile folder,
 *   ~/.ssh equivalents, browser profiles, every other app's data - carries none, so it
 *   stays OS-refused, not policy-refused, like under Landlock / Seatbelt.
 *
 *   By default the container is a Less-Privileged AppContainer (LPAC): deny-by-default
 *   even for system resources (only objects marked ALL_RESTRICTED_APPLICATION_PACKAGES or
 *   granted to its own SID). The core passes --no-lpac for every command, because an LPAC
 *   has no Winsock and the bundled node.exe calls WSAStartup while it boots (it aborts with
 *   "WSAStartup: (10107)"). A regular AppContainer confines user data exactly the same way
 *   (the ACL grants) and still gets no network capability. The pipe / bridge self-tests
 *   below still run as LPAC by default.
 *
 *   It is a SEPARATE binary on purpose (like the Linux helper): no coupling to Electron's
 *   Node ABI, and "restrict-then-launch" is exactly the shape the confined executor needs.
 *
 * WHERE IT IS USED
 *   The core starts it from src/sandbox.ts (spawnConfined / winConfinedArgv, the arguments
 *   from winHelperArgv), and also runs its grant, revoke and bridge modes. The FILE cage is
 *   the AppContainer + the per-path ACL grants + a kill-on-close job object.
 *
 *   NETWORK: an AppContainer cannot reach the host's loopback TCP, so the egress broker is
 *   reached over a NAMED PIPE instead: this helper's --pipe-bridge mode (running OUTSIDE
 *   the cage) hosts an ACL'd \\.\pipe\<name> and relays bytes to the broker's loopback
 *   port. Two facts shape it (see make_pipe_security):
 *     - An AppContainer object access check is a TWO-GATE intersection: the DACL must
 *       grant one of the token's normal user SIDs AND one of its package SIDs. The pipe
 *       DACL therefore grants exactly {launching user, per-app container SID} - tighter
 *       than any family SID, and it works for an LPAC as well as a regular AppContainer.
 *     - Under --deny-tcp the container gets NO network capability (zero sockets); the
 *       pipe is its only channel out, and the broker keeps all policy.
 *   --allow-tcp-connect is accepted but ignored, for CLI parity with the Linux helper.
 *
 * USAGE
 *   sandbox-helper.exe --check
 *     print "appcontainer ok" and exit 0 if an AppContainer can be created on this
 *     system, else exit 3. The core uses this as the authoritative availability probe.
 *
 *   sandbox-helper.exe --grant-install DIR
 *     ONE-TIME, install-time grant of read+execute on the shared, read-only CORE install
 *     dir to the well-known package groups (S-1-15-2-1 ALL APPLICATION PACKAGES and
 *     S-1-15-2-2 ALL RESTRICTED APPLICATION PACKAGES), so EVERY app's AppContainer child can
 *     read core WITHOUT the per-run cage re-ACLing it. Idempotent (never stacks a duplicate
 *     ACE). Needs WRITE_DAC on DIR - which the installer has at its (elevated / user-owned)
 *     moment; the running, unprivileged app never has it once core is installed machine-wide.
 *     This is why core is passed as --ro-preauth (below) at run time, not --ro.
 *
 *   sandbox-helper.exe --profile NAME [--ro-preauth DIR]... [--ro DIR]... [--rw DIR]...
 *                      [--deny-tcp] [--allow-tcp-connect PORT]... -- PROGRAM [ARG...]
 *     --profile NAME  the AppContainer profile name (<=64 chars). The core passes a
 *                     stable PER-APP name, so each app derives a distinct AppContainer
 *                     SID and its ACL grants never leak across apps (like Landlock caging
 *                     each app to its own folder).
 *     --ro-preauth DIR  a read-only dir ALREADY granted at install time (--grant-install):
 *                     kept in read scope but NOT re-ACLed here (the shared core). (repeatable)
 *     --ro DIR        grant the container SID read (+ execute) under DIR      (repeatable)
 *     --rw DIR        grant the container SID read + write + execute under DIR (repeatable)
 *     --deny-tcp      grant NO network capability, so the container has zero sockets
 *                     (the broker's named pipe is then its only channel out).
 *     --no-lpac       run as a REGULAR AppContainer instead of LPAC. The core passes it
 *                     for every command (an LPAC has no Winsock: node.exe cannot boot).
 *     --allow-tcp-connect PORT
 *                     accepted for CLI parity with the Linux helper, but a NO-OP here:
 *                     AppContainers cannot reach loopback TCP, so the broker is reached
 *                     via --pipe-bridge below, never a TCP port.
 *     --             end of options; the rest is the command to run confined
 *     A --ro / --rw path that already carries the grant is left untouched: writing a DACL makes
 *     Windows rewrite the inherited ACEs of every file under the folder, so only the first
 *     grant pays that tree-wide cost.
 *
 *   sandbox-helper.exe --profile NAME [--ro DIR]... [--rw DIR]... --grant-only
 *     apply the --ro / --rw grants (same no-op rule) and exit without launching anything.
 *     Prints "grant ok: DIR" or "grant ok (already granted): DIR" per path. The core uses it
 *     ahead of a run (the Extended shared folders, a throwaway app copy's still-empty folders),
 *     so a `run` does not pay it mid-turn.
 *
 *   sandbox-helper.exe --profile NAME --revoke DIR [--revoke DIR]...
 *     remove every explicit ACE for this profile's SID from each DIR; Windows then drops the
 *     inherited copies from the whole tree. Prints "revoke ok: DIR" or "revoke ok (nothing to
 *     remove): DIR" per path; exit 4 if any failed. The ACL grant is the Windows cage's only
 *     gate on a path, so the core revokes a folder once it leaves the scope (unshared, level
 *     narrowed, copy deleted) - otherwise the cage could still read it.
 *
 *   sandbox-helper.exe --profile NAME --pipe-bridge PIPENAME --forward PORT
 *     the production egress channel (runs OUTSIDE any cage, as a child of the core): create
 *     \\.\pipe\PIPENAME with a DACL of exactly {launching user, this profile's container
 *     SID} and relay every client connection to 127.0.0.1:PORT (the egress broker). All
 *     policy (auth token, allow-list, IP blocks) stays in the broker - this is a pump.
 *     Prints "pipe-bridge ready ..." once listening.
 *
 *   Run-mode additions for a terminal agent CLI (Claude Code):
 *     --cap-name NAME   also give the cage the capability SID Windows derives from NAME
 *                       (DeriveCapabilitySidsFromName) - the SID --grant-ancestors grants on.
 *     --loopback-proxy PORT:PIPE
 *                       start the in-cage loopback forwarder first (same container + job,
 *                       detached from the console): 127.0.0.1:PORT -> \\.\pipe\PIPE (a
 *                       --pipe-bridge in front of the egress broker), so a NATIVE program can
 *                       use HTTPS_PROXY=http://...@127.0.0.1:PORT. The loopback port space is
 *                       shared with the host: exit 8 if PORT is taken (pick another, retry).
 *     --loopback-inbound NAME
 *                       the forwarder also hosts \\.\pipe\LOCAL\NAME in the container; each
 *                       connection names "<port>\n" and is relayed to 127.0.0.1:<port> inside
 *                       (the browser's sign-in callback). The outside path: --inbound-path.
 *
 *   Run-mode additions for a caged GUI program (the throwaway app copy the assistant drives):
 *     --shim DLL        inject DLL (native/cage-pipe-shim, beside this exe) into the program and,
 *                       through its own CreateProcess hooks, every child: Chromium's Mojo pipes and
 *                       libuv's child_process pipes then live in the container's own pipe namespace,
 *                       and a read-only look at a denied PARENT folder of the granted roots answers
 *                       from an empty stand-in (CAGE_SHIM_ROOTS / CAGE_SHIM_EMPTY, set here).
 *     --desktop NAME    start the program on a fresh private desktop of WinSta0 (1-64 of A-Z a-z
 *                       0-9 -): its windows never reach the user's screen, input or window messages.
 *     --pass-fds        hand the program our caller's C runtime handle table (node's stdio fd 3+).
 *     --watch-pid PID   also end the program (exit 9) when process PID ends (the core: a crashed core
 *                       leaves nothing running).
 *   sandbox-helper.exe --uncaged --desktop NAME [--pass-fds] [--watch-pid PID] -- PROGRAM [ARG...]
 *     the same WITHOUT the AppContainer (the user's acknowledged Unconfined level): only the private
 *     desktop + the kill-on-close job.
 *
 *   sandbox-helper.exe --profile NAME --inbound-path PIPENAME
 *     print \\.\pipe\Sessions\<n>\AppContainerNamedObjects\<container SID>\PIPENAME - where the
 *     core opens the --loopback-inbound pipe from outside.
 *
 *   sandbox-helper.exe --grant-ancestors DIR --cap-name NAME
 *   sandbox-helper.exe --revoke-ancestors DIR --cap-name NAME
 *     add / remove ONE non-inheritable FILE_READ_ATTRIBUTES ACE for NAME's capability SID on
 *     every ancestor of DIR (drive root excluded), written through the folder handle (no
 *     subtree walk). Windows PowerShell cannot Set-Location into DIR from the cage without it.
 *     Prints one line per folder; exit 7 = some folders need admin (listed as "needs admin:") -
 *     re-run the same command elevated.
 *
 *   open-url.exe URL   (this exe copied under that name)
 *     the caged agent's $BROWSER: one OpenUrl request on the hook pipe (env
 *     TWEAKABLE_HOOK_SOCKET + TWEAKABLE_HOOK_TOKEN); exit 0 only when the core answered "ok".
 *
 *   sandbox-helper.exe --profile NAME [--no-lpac] --try-pipe PIPENAME
 *     self-test: can a caged child OPEN an ACL'd pipe at all? ALLOWED (0) / DENIED (5).
 *
 *   sandbox-helper.exe --profile NAME [--no-lpac] --try-bridge PIPENAME
 *     self-test of the WHOLE chain: throwaway loopback TCP echo server + one bridge
 *     instance + a caged child that sends a ping through the pipe and checks the echo.
 *     BRIDGED (0) / FAILED (5).
 *
 *   sandbox-helper.exe --profile NAME [--ro DIR]... [--rw DIR]... --try-write PATH
 *     apply the cage, then (in a caged child) try to create/append PATH and report - a
 *     built-in proof that the cage holds. Prints "ALLOWED PATH" (exit 0) or
 *     "DENIED PATH: reason" (exit 5). Self-contained: it re-launches THIS exe as the caged
 *     child (the exe lives in the read-only install dir, which is in scope), so it needs
 *     no other binary to be reachable.
 *
 * EXIT CODES
 *   0   --check: AppContainer usable / --try-write: write ALLOWED / run: the child's code
 *   2   usage error
 *   3   AppContainer unavailable on this system (the caller fails closed: it refuses the
 *       confined run, never runs it uncaged)
 *   4   failed to build or apply the cage
 *   5   --try-write: write DENIED (the expected result for an out-of-scope path)
 *   6   failed to launch PROGRAM in the container (CreateProcess itself failed; a child
 *       that launched and then DIED is not this - its exit code, NTSTATUS crash codes
 *       like 0xC0000005 included, is propagated raw as the run exit code)
 *   7   --grant-ancestors / --revoke-ancestors: some folders need admin (re-run elevated)
 *   8   --loopback-proxy / --loopback-inbound: the forwarder could not start (port taken, ...)
 *   9   --watch-pid: the watched process was gone, or ended before the program (which was killed)
 *
 * The confined SCOPE is passed in by the core from the containment level
 * (src/containment.ts computeScope): Confined -> --ro-preauth <install dir>, plus --ro and
 * --rw on the app folder and the agent's scratch folder; Extended adds an --ro per shared
 * folder. The install dir is the shared core, pre-granted at install time; the user-owned
 * folders are granted on their first run, then only checked. The helper never decides policy;
 * it only enforces the scope it is handed.
 */

/* Pin the target to Windows 10 1703 (NTDDI_WIN10_RS2) BEFORE any SDK header, so the LPAC
 * declarations (PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY /
 * PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT) are visible. Only sets a floor. */
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif
#ifndef NTDDI_VERSION
#define NTDDI_VERSION 0x0A000003 /* NTDDI_WIN10_RS2 (1703) - required for LPAC */
#endif

#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <sddl.h>
#include <userenv.h>
#include <aclapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#pragma comment(lib, "userenv.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "kernel32.lib")
#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "ole32.lib")

#define MAX_PATHS 64
#define MAX_CAPS 5

/* Print a Win32 error as "context: <message> (code)". */
static void warn_err(const wchar_t *ctx, DWORD err) {
    wchar_t *msg = NULL;
    FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM |
                       FORMAT_MESSAGE_IGNORE_INSERTS,
                   NULL, err, 0, (LPWSTR)&msg, 0, NULL);
    fwprintf(stderr, L"sandbox-helper: %ls: %ls(0x%08lx)\n", ctx, msg ? msg : L"", err);
    if (msg) LocalFree(msg);
}

/* Grant `access` for `sid` under one filesystem path by adding an inheritable ACE to its
 * DACL (merged with the existing entries, never replacing them). This is what makes a
 * scoped path reachable to the otherwise-denied container. */
static int grant_path(const wchar_t *path, PSID sid, DWORD access) {
    PACL old_dacl = NULL, new_dacl = NULL;
    PSECURITY_DESCRIPTOR sd = NULL;
    EXPLICIT_ACCESSW ea = {0};
    DWORD rc;

    rc = GetNamedSecurityInfoW((LPWSTR)path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, NULL,
                               NULL, &old_dacl, NULL, &sd);
    if (rc != ERROR_SUCCESS) {
        warn_err(L"read DACL failed", rc);
        fwprintf(stderr, L"sandbox-helper: path was %ls\n", path);
        return -1;
    }
    /* Fill EXPLICIT_ACCESS by hand (what BuildExplicitAccessWithSidW does - that helper is
     * not reliably declared/exported across SDKs). Inheritable so files/dirs created later
     * under the tree inherit the grant. For a SID trustee, ptstrName IS the PSID. */
    ea.grfAccessPermissions = access;
    ea.grfAccessMode = GRANT_ACCESS;
    ea.grfInheritance = CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE;
    ea.Trustee.pMultipleTrustee = NULL;
    ea.Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
    ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
    ea.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
    ea.Trustee.ptstrName = (LPWSTR)sid;
    rc = SetEntriesInAclW(1, &ea, old_dacl, &new_dacl);
    if (rc != ERROR_SUCCESS) {
        warn_err(L"build ACL failed", rc);
        if (sd) LocalFree(sd);
        return -1;
    }
    rc = SetNamedSecurityInfoW((LPWSTR)path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, NULL,
                               NULL, new_dacl, NULL);
    if (rc != ERROR_SUCCESS) {
        warn_err(L"apply DACL failed", rc);
        fwprintf(stderr, L"sandbox-helper: path was %ls\n", path);
    }
    if (sd) LocalFree(sd);
    if (new_dacl) LocalFree(new_dacl);
    return rc == ERROR_SUCCESS ? 0 : -1;
}

/* True if `dacl` already holds EXPLICIT (not inherited) allow ACEs for `sid` that give at least
 * `access` both on the object itself AND, inherited, on every file + subfolder below it. Windows
 * stores one inheritable generic grant as TWO ACEs (the mapped rights on the object + an
 * inherit-only generic ACE), so both forms are folded together through the file generic mapping. */
static int dacl_covers(PACL dacl, PSID sid, DWORD access) {
    GENERIC_MAPPING map = {FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_GENERIC_EXECUTE,
                           FILE_ALL_ACCESS};
    const BYTE both = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
    DWORD want = access, self = 0, inherited = 0;
    if (!dacl) return 0;
    MapGenericMask(&want, &map);
    for (DWORD k = 0; k < dacl->AceCount; k++) {
        LPVOID ace = NULL;
        if (!GetAce(dacl, k, &ace)) continue;
        PACE_HEADER h = (PACE_HEADER)ace;
        if (h->AceType != ACCESS_ALLOWED_ACE_TYPE || (h->AceFlags & INHERITED_ACE)) continue;
        if (!EqualSid((PSID)&((ACCESS_ALLOWED_ACE *)ace)->SidStart, sid)) continue;
        DWORD m = ((ACCESS_ALLOWED_ACE *)ace)->Mask;
        MapGenericMask(&m, &map);
        if (!(h->AceFlags & INHERIT_ONLY_ACE)) self |= m;
        if ((h->AceFlags & both) == both && !(h->AceFlags & NO_PROPAGATE_INHERIT_ACE)) inherited |= m;
    }
    return (self & want) == want && (inherited & want) == want;
}

/* grant_path, but a no-op when the grant is already in place. Setting a DACL makes Windows
 * rewrite the inherited ACEs of EVERY file under the folder, even when nothing changed - ~1.5 s
 * per run on a 19k-file folder - so only the FIRST grant pays that.
 * Files created later inherit the ACE on their own; a file MOVED in from elsewhere on the same
 * volume keeps its old DACL and stays unreadable to the cage (fail-safe). *changed = 1 when the
 * DACL was actually written. */
static int ensure_grant(const wchar_t *path, PSID sid, DWORD access, int *changed) {
    PACL dacl = NULL;
    PSECURITY_DESCRIPTOR sd = NULL;
    int covered = 0;
    *changed = 0;
    if (GetNamedSecurityInfoW((LPWSTR)path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, NULL,
                              NULL, &dacl, NULL, &sd) == ERROR_SUCCESS)
        covered = dacl_covers(dacl, sid, access);
    if (sd) LocalFree(sd);
    if (covered) return 0;
    if (grant_path(path, sid, access)) return -1;
    *changed = 1;
    return 0;
}

/* Remove every EXPLICIT ACE for `sid` from `path`'s DACL. Windows then drops the inherited
 * copies from every file + subfolder below it (one pass over the tree, like the first grant).
 * The ACL grant is the Windows cage's ONLY gate on a path, so a folder that stops being in
 * scope (unshared, the level narrowed, the copy deleted) stays readable to the cage until this
 * runs. *changed = 0 when there was nothing to remove (the DACL is left untouched). */
static int revoke_path(const wchar_t *path, PSID sid, int *changed) {
    PACL old_dacl = NULL, new_dacl = NULL;
    PSECURITY_DESCRIPTOR sd = NULL;
    EXPLICIT_ACCESSW ea = {0};
    int present = 0;
    DWORD rc;
    *changed = 0;
    rc = GetNamedSecurityInfoW((LPWSTR)path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, NULL,
                               NULL, &old_dacl, NULL, &sd);
    if (rc != ERROR_SUCCESS) {
        warn_err(L"read DACL failed", rc);
        fwprintf(stderr, L"sandbox-helper: path was %ls\n", path);
        return -1;
    }
    for (DWORD k = 0; old_dacl && k < old_dacl->AceCount && !present; k++) {
        LPVOID ace = NULL;
        if (!GetAce(old_dacl, k, &ace)) continue;
        PACE_HEADER h = (PACE_HEADER)ace;
        if (h->AceFlags & INHERITED_ACE) continue;
        if (h->AceType != ACCESS_ALLOWED_ACE_TYPE && h->AceType != ACCESS_DENIED_ACE_TYPE) continue;
        /* ACCESS_ALLOWED_ACE and ACCESS_DENIED_ACE share the same layout. */
        if (EqualSid((PSID)&((ACCESS_ALLOWED_ACE *)ace)->SidStart, sid)) present = 1;
    }
    if (!present) {
        LocalFree(sd);
        return 0;
    }
    ea.grfAccessMode = REVOKE_ACCESS;
    ea.Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
    ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
    ea.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
    ea.Trustee.ptstrName = (LPWSTR)sid;
    rc = SetEntriesInAclW(1, &ea, old_dacl, &new_dacl);
    if (rc != ERROR_SUCCESS) {
        warn_err(L"build ACL failed", rc);
        LocalFree(sd);
        return -1;
    }
    rc = SetNamedSecurityInfoW((LPWSTR)path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, NULL,
                               NULL, new_dacl, NULL);
    if (rc != ERROR_SUCCESS) {
        warn_err(L"apply DACL failed", rc);
        fwprintf(stderr, L"sandbox-helper: path was %ls\n", path);
    } else {
        *changed = 1;
    }
    LocalFree(sd);
    if (new_dacl) LocalFree(new_dacl);
    return rc == ERROR_SUCCESS ? 0 : -1;
}

/* True if `path`'s DACL already carries an allow ACE whose trustee is exactly `sid`. Keeps
 * grant_install idempotent: a re-run (re-install, or a startup self-heal) never stacks a
 * duplicate ACE. Fail-safe: on any read error it reports "not present", so the caller tries
 * the grant (which then reports the real error) rather than silently assuming success. */
static int dacl_has_allow_ace_for_sid(const wchar_t *path, PSID sid) {
    PACL dacl = NULL;
    PSECURITY_DESCRIPTOR sd = NULL;
    int found = 0;
    DWORD rc = GetNamedSecurityInfoW((LPWSTR)path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                                     NULL, NULL, &dacl, NULL, &sd);
    if (rc != ERROR_SUCCESS) {
        if (sd) LocalFree(sd);
        return 0;
    }
    if (dacl) {
        for (DWORD k = 0; k < dacl->AceCount; k++) {
            LPVOID ace = NULL;
            if (!GetAce(dacl, k, &ace)) continue;
            if (((PACE_HEADER)ace)->AceType != ACCESS_ALLOWED_ACE_TYPE) continue;
            if (EqualSid((PSID)&((ACCESS_ALLOWED_ACE *)ace)->SidStart, sid)) {
                found = 1;
                break;
            }
        }
    }
    if (sd) LocalFree(sd);
    return found;
}

/* --grant-install DIR: the ONE-TIME, install-time grant. Makes the shared, read-only CORE
 * dir reachable by every app's AppContainer child by granting read+execute to BOTH package
 * groups - S-1-15-2-1 ALL APPLICATION PACKAGES (a regular AppContainer, i.e. the real node
 * payload run with --no-lpac) and S-1-15-2-2 ALL RESTRICTED APPLICATION PACKAGES (an LPAC,
 * i.e. the pipe/bridge probes). With this in place the per-run cage never has to re-ACL core
 * (it only re-ACLs the user-owned app + scratch dirs), so an unprivileged app on a machine
 * where core lives read-only still runs confined. Idempotent + fail-soft. */
static int grant_install(const wchar_t *dir) {
    static const wchar_t *const groups[] = {L"S-1-15-2-1", L"S-1-15-2-2"};
    int failed = 0, changed = 0;
    for (int k = 0; k < 2; k++) {
        PSID sid = NULL;
        if (!ConvertStringSidToSidW(groups[k], &sid)) {
            warn_err(L"grant-install: build package SID failed", GetLastError());
            failed = 1;
            continue;
        }
        if (dacl_has_allow_ace_for_sid(dir, sid)) {
            /* already granted - leave the ACL untouched so re-runs never accumulate ACEs */
        } else if (grant_path(dir, sid, GENERIC_READ | GENERIC_EXECUTE) == 0) {
            changed = 1;
        } else {
            failed = 1; /* grant_path already printed the path + Win32 reason */
        }
        LocalFree(sid);
    }
    if (failed) {
        fwprintf(stderr,
                 L"sandbox-helper: grant-install FAILED for %ls - this needs WRITE_DAC on the "
                 L"core dir and must run at install time (installer / core owner), never from "
                 L"the unprivileged app.\n",
                 dir);
        return 4;
    }
    wprintf(L"grant-install ok%ls: %ls\n", changed ? L"" : L" (already granted)", dir);
    return 0;
}

/* The capability SID Windows derives from `name` (DeriveCapabilitySidsFromName), copied into
 * `out` (SECURITY_MAX_SID_SIZE bytes). Looked up at run time: the export lives in KernelBase
 * and older SDKs do not declare it. Returns 0 on success. */
static int capability_sid(const wchar_t *name, BYTE *out) {
    typedef BOOL(WINAPI * derive_fn)(LPCWSTR, PSID **, DWORD *, PSID **, DWORD *);
    HMODULE kb = GetModuleHandleW(L"kernelbase.dll");
    derive_fn derive = kb ? (derive_fn)GetProcAddress(kb, "DeriveCapabilitySidsFromName") : NULL;
    PSID *groups = NULL, *caps = NULL;
    DWORD n_groups = 0, n_caps = 0;
    int rc = -1;
    if (!derive || !derive(name, &groups, &n_groups, &caps, &n_caps)) {
        warn_err(L"derive capability SID failed", GetLastError());
        return -1;
    }
    if (n_caps >= 1 && CopySid(SECURITY_MAX_SID_SIZE, (PSID)out, caps[0])) rc = 0;
    for (DWORD k = 0; k < n_groups; k++) LocalFree(groups[k]);
    for (DWORD k = 0; k < n_caps; k++) LocalFree(caps[k]);
    LocalFree(groups);
    LocalFree(caps);
    return rc;
}

/* ---- Parent-folder grants (--grant-ancestors / --revoke-ancestors) --------------------
 * Windows PowerShell 5.1 cannot Set-Location into a folder unless the cage may read the
 * ATTRIBUTES of every folder above it (without it the location falls back to another drive
 * and relative paths miss the app). An AppContainer can read none of C:\Users, the profile
 * folder, AppData... so each ancestor of the app folder (the drive root
 * excluded - it is not needed) gets ONE explicit, NON-inheritable ACE: FILE_READ_ATTRIBUTES |
 * SYNCHRONIZE for the capability SID named by --cap-name, which only cages started with that
 * capability carry. Read-attributes alone: listing stays denied, so no file name leaks.
 * Written through the folder handle (SetKernelObjectSecurity), NOT SetNamedSecurityInfo: the
 * latter re-walks the whole subtree to re-propagate inheritance, which on C:\Users or a
 * profile folder means every file of every user. Folders the user does not own (C:\Users)
 * need admin: they are reported, and the caller re-runs the same command elevated. */
#define ANCESTOR_ACCESS (FILE_READ_ATTRIBUTES | SYNCHRONIZE)

/* 1 if `acl` holds an explicit allow ACE for `sid` covering `access`. */
static int acl_has_explicit(PACL acl, PSID sid, DWORD access) {
    ACL_SIZE_INFORMATION si = {0};
    if (!acl || !GetAclInformation(acl, &si, sizeof(si), AclSizeInformation)) return 0;
    for (DWORD k = 0; k < si.AceCount; k++) {
        ACE_HEADER *a = NULL;
        if (!GetAce(acl, k, (LPVOID *)&a)) continue;
        if (a->AceType != ACCESS_ALLOWED_ACE_TYPE || (a->AceFlags & INHERITED_ACE)) continue;
        ACCESS_ALLOWED_ACE *e = (ACCESS_ALLOWED_ACE *)a;
        if (EqualSid((PSID)&e->SidStart, sid) && (e->Mask & access) == access) return 1;
    }
    return 0;
}

/* A handle on the folder itself (BACKUP_SEMANTICS opens a directory), with `access`. */
static HANDLE open_folder(const wchar_t *dir, DWORD access) {
    return CreateFileW(dir, access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                       OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
}

/* Add (revoke = 0) or remove (revoke = 1) the ancestor ACE on ONE folder, through its handle.
 * Returns 0 = done, 1 = nothing to do, 2 = access denied (needs admin), -1 = other error. */
static int edit_ancestor_ace(const wchar_t *dir, PSID sid, int revoke) {
    /* Read with READ_CONTROL only, so an already-done folder the user does not own (C:\Users
     * after the elevated run) reports "nothing to do" instead of "needs admin". */
    HANDLE h = open_folder(dir, READ_CONTROL);
    int rc = -1;
    PSECURITY_DESCRIPTOR sd = NULL;
    PACL nacl = NULL;
    if (h == INVALID_HANDLE_VALUE) {
        DWORD e = GetLastError();
        if (e == ERROR_ACCESS_DENIED) return 2;
        warn_err(L"open folder failed", e);
        return -1;
    }
    DWORD need = 0;
    GetKernelObjectSecurity(h, DACL_SECURITY_INFORMATION, NULL, 0, &need);
    sd = need ? (PSECURITY_DESCRIPTOR)malloc(need) : NULL;
    if (!sd || !GetKernelObjectSecurity(h, DACL_SECURITY_INFORMATION, sd, need, &need)) {
        warn_err(L"read DACL failed", GetLastError());
        goto out;
    }
    BOOL present = FALSE, defaulted = FALSE;
    PACL acl = NULL;
    SECURITY_DESCRIPTOR_CONTROL ctl = 0;
    DWORD sd_rev = 0;
    GetSecurityDescriptorDacl(sd, &present, &acl, &defaulted);
    GetSecurityDescriptorControl(sd, &ctl, &sd_rev);
    int has = acl_has_explicit(acl, sid, revoke ? 0 : ANCESTOR_ACCESS);
    if (!acl || (!revoke && has) || (revoke && !has)) { rc = 1; goto out; }
    ACL_SIZE_INFORMATION si = {0};
    GetAclInformation(acl, &si, sizeof(si), AclSizeInformation);
    DWORD size = si.AclBytesInUse + sizeof(ACCESS_ALLOWED_ACE) + GetLengthSid(sid);
    nacl = (PACL)malloc(size);
    if (!nacl || !InitializeAcl(nacl, size, ACL_REVISION_DS)) goto out;
    int inserted = revoke; /* canonical order: explicit denies, then ours, then the rest */
    for (DWORD k = 0; k < si.AceCount; k++) {
        ACE_HEADER *a = NULL;
        if (!GetAce(acl, k, (LPVOID *)&a)) goto out;
        int ours = a->AceType == ACCESS_ALLOWED_ACE_TYPE && !(a->AceFlags & INHERITED_ACE) &&
                   EqualSid((PSID) & ((ACCESS_ALLOWED_ACE *)a)->SidStart, sid);
        if (revoke && ours) continue;
        if (!inserted && ((a->AceFlags & INHERITED_ACE) || a->AceType != ACCESS_DENIED_ACE_TYPE)) {
            if (!AddAccessAllowedAceEx(nacl, ACL_REVISION_DS, 0, ANCESTOR_ACCESS, sid)) goto out;
            inserted = 1;
        }
        if (!AddAce(nacl, ACL_REVISION_DS, MAXDWORD, a, a->AceSize)) goto out;
    }
    if (!inserted && !AddAccessAllowedAceEx(nacl, ACL_REVISION_DS, 0, ANCESTOR_ACCESS, sid)) goto out;
    SECURITY_DESCRIPTOR nsd;
    InitializeSecurityDescriptor(&nsd, SECURITY_DESCRIPTOR_REVISION);
    SetSecurityDescriptorDacl(&nsd, TRUE, nacl, FALSE);
    /* Keep the folder's own inheritance flags (auto-inherited / protected) exactly as they were. */
    SetSecurityDescriptorControl(&nsd, SE_DACL_AUTO_INHERITED | SE_DACL_PROTECTED,
                                 ctl & (SE_DACL_AUTO_INHERITED | SE_DACL_PROTECTED));
    HANDLE hw = open_folder(dir, READ_CONTROL | WRITE_DAC);
    if (hw == INVALID_HANDLE_VALUE) {
        DWORD e = GetLastError();
        if (e == ERROR_ACCESS_DENIED) rc = 2;
        else warn_err(L"open folder for write failed", e);
        goto out;
    }
    if (SetKernelObjectSecurity(hw, DACL_SECURITY_INFORMATION, &nsd)) rc = 0;
    else warn_err(L"write DACL failed", GetLastError());
    CloseHandle(hw);
out:
    CloseHandle(h);
    free(sd);
    free(nacl);
    return rc;
}

/* Every ancestor of `dir`, the drive root excluded (`dir` itself too: the cage's own --rw / --ro
 * grant covers it). Returns 0 when all are done, 7 when some need admin (listed), 4 on errors. */
static int edit_ancestors(const wchar_t *dir, PSID sid, int revoke) {
    wchar_t full[MAX_PATH * 4];
    DWORD n = GetFullPathNameW(dir, MAX_PATH * 4, full, NULL);
    if (n == 0 || n >= MAX_PATH * 4 || full[1] != L':' || full[2] != L'\\') {
        fwprintf(stderr, L"sandbox-helper: --grant-ancestors needs an absolute drive path: %ls\n", dir);
        return 2;
    }
    while (n > 3 && full[n - 1] == L'\\') full[--n] = L'\0';
    int needs_admin = 0, failed = 0;
    /* Each prefix ending just before a backslash (after the root "X:\") is one ancestor. */
    for (DWORD i = 3; i < n; i++) {
        if (full[i] != L'\\') continue;
        full[i] = L'\0';
        int rc = edit_ancestor_ace(full, sid, revoke);
        if (rc == 0) wprintf(L"%ls ok: %ls\n", revoke ? L"revoke" : L"grant", full);
        else if (rc == 1) wprintf(L"%ls ok (nothing to do): %ls\n", revoke ? L"revoke" : L"grant", full);
        else if (rc == 2) { wprintf(L"needs admin: %ls\n", full); needs_admin = 1; }
        else failed = 1;
        full[i] = L'\\';
    }
    fflush(stdout);
    return failed ? 4 : needs_admin ? 7 : 0;
}

/* Create (or derive, if it already exists) the AppContainer profile for `name` and return
 * its SID. Caller frees with FreeSid(). Profile creation needs no admin. */
static PSID make_appcontainer(const wchar_t *name) {
    PSID sid = NULL;
    HRESULT hr = CreateAppContainerProfile(name, name, L"Tweakable agent cage", NULL, 0, &sid);
    if (hr == HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)) {
        hr = DeriveAppContainerSidFromAppContainerName(name, &sid);
    }
    if (FAILED(hr)) {
        warn_err(L"create AppContainer profile failed", (DWORD)hr);
        return NULL;
    }
    return sid;
}

/* Quote one argument per the Windows command-line convention (CommandLineToArgvW's rules)
 * and append it to `out` (which must have room). Mirrors Microsoft's canonical algorithm. */
static void append_quoted(wchar_t *out, size_t cap, const wchar_t *arg) {
    size_t len = wcslen(out);
    int needs_quotes = (arg[0] == L'\0') || wcspbrk(arg, L" \t\n\v\"") != NULL;
    /* Separator space BETWEEN args only - a leading space makes CommandLineToArgvW
     * produce an empty argv[0] and shift every real token by one. */
    if (len > 0 && len < cap - 1) out[len++] = L' ';
    if (!needs_quotes) {
        for (const wchar_t *p = arg; *p && len < cap - 1; p++) out[len++] = *p;
        out[len] = L'\0';
        return;
    }
    if (len < cap - 1) out[len++] = L'"';
    for (const wchar_t *p = arg;; p++) {
        unsigned backslashes = 0;
        while (*p == L'\\') { backslashes++; p++; }
        if (*p == L'\0') {
            for (unsigned i = 0; i < backslashes * 2 && len < cap - 1; i++) out[len++] = L'\\';
            break;
        } else if (*p == L'"') {
            for (unsigned i = 0; i < backslashes * 2 + 1 && len < cap - 1; i++) out[len++] = L'\\';
            if (len < cap - 1) out[len++] = L'"';
        } else {
            for (unsigned i = 0; i < backslashes && len < cap - 1; i++) out[len++] = L'\\';
            if (len < cap - 1) out[len++] = *p;
        }
    }
    if (len < cap - 1) out[len++] = L'"';
    out[len] = L'\0';
}

/* A kill-on-close job: no child can outlive or break away from the cage. NULL on failure. */
static HANDLE make_kill_job(void) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION jl = {0};
    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (job) {
        jl.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jl, sizeof(jl));
    }
    return job;
}

/* Run-mode extras for the PROGRAM only (never the forwarder or a probe), set by wmain:
 *   g_desktop   - "WinSta0\<name>" of the private desktop it starts on (--desktop), or NULL;
 *   g_pass_fds  - hand it our caller's C runtime handle table (--pass-fds): node's extra stdio
 *                 (fd 3 and up) rides STARTUPINFO lpReserved2, which CreateProcess does not copy
 *                 by itself - the handles are inherited, but the program's runtime would not know them. */
static wchar_t *g_desktop = NULL;
static int g_pass_fds = 0;

/* --shim PATH: a DLL injected into the caged PROGRAM (and, by its own CreateProcess hook, every child)
 * with Microsoft Detours, so a multi-process GUI program's internal named pipes work inside the
 * AppContainer (native/cage-pipe-shim). Stored ANSI because the Detours injector hands the child an
 * ANSI name to LoadLibraryA. Only the caged program path uses it (pointless without an AppContainer). */
static char g_shim[MAX_PATH * 2] = {0};
/* Defined in detours-launch.cpp - keeps the Detours (C++) headers out of this C translation unit.
 * Same effect as the CreateProcessW below, but loads `shim_dll` into the (suspended) child first. */
BOOL cage_create_process_with_shim(LPCWSTR app, LPWSTR cmdline, BOOL inherit, DWORD flags, LPVOID env,
                                   LPCWSTR cwd, LPSTARTUPINFOW si, LPPROCESS_INFORMATION pi,
                                   LPCSTR shim_dll);

/* Start `app` inside the AppContainer `sid` (see launch_confined) and place it in `job`, WITHOUT
 * waiting. `out` (NULL = our stdout) is the child's stdout; `extra_flags` is OR'd into the
 * creation flags (DETACHED_PROCESS for the forwarder). `sid` NULL = no AppContainer (--uncaged:
 * the job + the private desktop only). `program` = 1 for the run-mode program (gets g_desktop +
 * g_pass_fds). Returns 0 with *pi filled (caller closes its handles), or -1 when the launch failed. */
static int spawn_program(PSID sid, const wchar_t *app, wchar_t *cmdline,
                         SID_AND_ATTRIBUTES *caps, DWORD cap_count, int lpac, HANDLE job,
                         HANDLE out, DWORD extra_flags, int program, PROCESS_INFORMATION *pi);
static int spawn_confined(PSID sid, const wchar_t *app, wchar_t *cmdline,
                          SID_AND_ATTRIBUTES *caps, DWORD cap_count, int lpac, HANDLE job,
                          HANDLE out, DWORD extra_flags, PROCESS_INFORMATION *pi) {
    return spawn_program(sid, app, cmdline, caps, cap_count, lpac, job, out, extra_flags, 0, pi);
}
static int spawn_program(PSID sid, const wchar_t *app, wchar_t *cmdline,
                         SID_AND_ATTRIBUTES *caps, DWORD cap_count, int lpac, HANDLE job,
                         HANDLE out, DWORD extra_flags, int program, PROCESS_INFORMATION *pi) {
    SECURITY_CAPABILITIES sc = {0};
    STARTUPINFOEXW si = {0};
    SIZE_T attr_size = 0;
    LPPROC_THREAD_ATTRIBUTE_LIST attrs = NULL;
    DWORD lpac_policy = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
    int rc = -1;

    sc.AppContainerSid = sid;
    sc.Capabilities = cap_count ? caps : NULL;
    sc.CapabilityCount = cap_count;

    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    si.StartupInfo.hStdOutput = out ? out : GetStdHandle(STD_OUTPUT_HANDLE);
    si.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    if (program && g_desktop) si.StartupInfo.lpDesktop = g_desktop;
    if (program && g_pass_fds) {
        STARTUPINFOW own = {0};
        own.cb = sizeof(own);
        GetStartupInfoW(&own);
        si.StartupInfo.cbReserved2 = own.cbReserved2;
        si.StartupInfo.lpReserved2 = own.lpReserved2;
    }

    if (!sid) {
        /* --uncaged: no AppContainer, the rest unchanged (the job, the desktop, the handles). */
        if (!CreateProcessW(app, cmdline, NULL, NULL, TRUE,
                            CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED | extra_flags, NULL,
                            NULL, &si.StartupInfo, pi)) {
            warn_err(L"CreateProcess failed", GetLastError());
            return -1;
        }
        if (job) AssignProcessToJobObject(job, pi->hProcess);
        ResumeThread(pi->hThread);
        return 0;
    }

    /* Attributes: the security capabilities always; the LPAC opt-out only when lpac (so a
     * regular AppContainer needs just one). */
    DWORD n_attrs = lpac ? 2 : 1;
    InitializeProcThreadAttributeList(NULL, n_attrs, 0, &attr_size);
    attrs = (LPPROC_THREAD_ATTRIBUTE_LIST)malloc(attr_size);
    if (!attrs || !InitializeProcThreadAttributeList(attrs, n_attrs, 0, &attr_size)) {
        warn_err(L"init attribute list failed", GetLastError());
        free(attrs);
        return -1;
    }
    if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &sc,
                                   sizeof(sc), NULL, NULL)) {
        warn_err(L"set security capabilities failed", GetLastError());
        DeleteProcThreadAttributeList(attrs);
        free(attrs);
        return -1;
    }
    /* LPAC (opt out of ALL_APPLICATION_PACKAGES) = deny-by-default even for system resources.
     * Skipped for a regular AppContainer (--no-lpac), which still confines user data via the
     * ACL grants but can initialize Winsock, which an LPAC cannot - the bundled node.exe calls
     * WSAStartup while it boots, so the core runs every command as a regular AppContainer. */
    if (lpac &&
        !UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
                                   &lpac_policy, sizeof(lpac_policy), NULL, NULL)) {
        warn_err(L"set LPAC policy failed", GetLastError());
        DeleteProcThreadAttributeList(attrs);
        free(attrs);
        return -1;
    }

    si.lpAttributeList = attrs;

    /* The program may get the cage-pipe-shim (--shim) injected at creation; everything else about the
     * launch - the AppContainer attribute list, the desktop, the handles, the flags - is identical. */
    DWORD cflags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED |
                   extra_flags;
    BOOL ok = (program && g_shim[0])
                  ? cage_create_process_with_shim(app, cmdline, TRUE, cflags, NULL, NULL,
                                                  &si.StartupInfo, pi, g_shim)
                  : CreateProcessW(app, cmdline, NULL, NULL, TRUE, cflags, NULL, NULL,
                                   &si.StartupInfo, pi);
    if (!ok) {
        warn_err(L"CreateProcess in AppContainer failed", GetLastError());
        goto cleanup;
    }
    if (job) AssignProcessToJobObject(job, pi->hProcess);
    ResumeThread(pi->hThread);
    rc = 0;

cleanup:
    DeleteProcThreadAttributeList(attrs);
    free(attrs);
    return rc;
}

/* Launch `app` with command line `cmdline` inside the AppContainer `sid` (an LPAC unless
 * `lpac` is 0), with the given network capabilities (none => zero sockets). The child inherits
 * our std handles (so its stdout/stderr flow straight to whatever spawned us) and is placed in a
 * kill-on-close job object so the whole tree dies with us. Returns 0 once the child was
 * launched AND reaped - its exit code lands in *child_code - or -1 when the launch itself
 * failed and no child ever ran. The child's code rides an out-param, NOT the return
 * value: a crashed child exits with an NTSTATUS (0xC0000005 access violation, 0xC0000135
 * DLL not found, ...) whose top bit makes the int cast negative, so folding it into a
 * signed return would collide with the -1 sentinel and misreport a crash as a launch
 * failure. Used by the self-tests; the run mode waits itself (wait_program). */
static int launch_confined(PSID sid, const wchar_t *app, wchar_t *cmdline,
                           SID_AND_ATTRIBUTES *caps, DWORD cap_count, int lpac,
                           DWORD *child_code) {
    PROCESS_INFORMATION pi = {0};
    HANDLE job = make_kill_job();
    *child_code = 0;
    if (spawn_confined(sid, app, cmdline, caps, cap_count, lpac, job, NULL, 0, &pi)) {
        if (job) CloseHandle(job);
        return -1;
    }
    WaitForSingleObject(pi.hProcess, INFINITE);
    GetExitCodeProcess(pi.hProcess, child_code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    if (job) CloseHandle(job); /* kill-on-close reaps any survivors */
    return 0;
}

/* Return the current process token's USER SID in a malloc'd buffer (caller frees), or NULL. */
static PSID current_user_sid(void) {
    HANDLE tok = NULL;
    DWORD need = 0;
    TOKEN_USER *tu = NULL;
    PSID copy = NULL;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tok)) return NULL;
    GetTokenInformation(tok, TokenUser, NULL, 0, &need);
    tu = (TOKEN_USER *)malloc(need);
    if (tu && GetTokenInformation(tok, TokenUser, tu, need, &need)) {
        DWORD len = GetLengthSid(tu->User.Sid);
        copy = (PSID)malloc(len);
        if (copy && !CopySid(len, copy, tu->User.Sid)) { free(copy); copy = NULL; }
    }
    free(tu);
    CloseHandle(tok);
    return copy;
}

/* Build a SECURITY_ATTRIBUTES whose DACL grants read+write on a pipe to exactly the launching
 * user and the container SID (the two gates, below). The pipe SERVER (this process) keeps full
 * access to the handle it created regardless of this DACL - the DACL only governs who may OPEN
 * the pipe, i.e. the caged child. On success fills *sa and returns the descriptor + acl in
 * *sd_out/*acl_out for the caller to LocalFree once the pipe handle is made. */
static int make_pipe_security(PSID sid, SECURITY_ATTRIBUTES *sa, PSECURITY_DESCRIPTOR *sd_out,
                              PACL *acl_out) {
    const DWORD access = FILE_GENERIC_READ | FILE_GENERIC_WRITE | SYNCHRONIZE;
    EXPLICIT_ACCESSW ea[2] = {0};
    PSID user = NULL;
    PSID sids[2];
    ULONG n = 0;
    PACL acl = NULL;
    PSECURITY_DESCRIPTOR sd = NULL;
    /* An AppContainer access check is a TWO-GATE intersection (verified by testing):
     * the DACL must grant (1) one of the token's normal USER SIDs AND (2) one of its
     * package SIDs. So grant exactly: the launching user's own SID (gate 1 - the caged
     * child still runs as this user) + the per-app container SID (gate 2). Tighter than any
     * family SID: only this user's processes, and among them only THIS app's container, can
     * open the pipe. No Everyone / ALL APPLICATION PACKAGES anywhere. */
    user = current_user_sid();
    if (!user) return -1;
    sids[n++] = user;
    sids[n++] = sid;
    for (ULONG k = 0; k < n; k++) {
        ea[k].grfAccessPermissions = access;
        ea[k].grfAccessMode = GRANT_ACCESS;
        ea[k].grfInheritance = NO_INHERITANCE;
        ea[k].Trustee.pMultipleTrustee = NULL;
        ea[k].Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
        ea[k].Trustee.TrusteeForm = TRUSTEE_IS_SID;
        ea[k].Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
        ea[k].Trustee.ptstrName = (LPWSTR)sids[k];
    }
    DWORD aclrc = SetEntriesInAclW(n, ea, NULL, &acl);
    free(user);
    if (aclrc != ERROR_SUCCESS) return -1;
    sd = (PSECURITY_DESCRIPTOR)LocalAlloc(LPTR, SECURITY_DESCRIPTOR_MIN_LENGTH);
    if (!sd || !InitializeSecurityDescriptor(sd, SECURITY_DESCRIPTOR_REVISION) ||
        !SetSecurityDescriptorDacl(sd, TRUE, acl, FALSE)) {
        if (acl) LocalFree(acl);
        if (sd) LocalFree(sd);
        return -1;
    }
    sa->nLength = sizeof(*sa);
    sa->lpSecurityDescriptor = sd;
    sa->bInheritHandle = FALSE;
    *sd_out = sd;
    *acl_out = acl;
    return 0;
}

/* --desktop NAME: a fresh desktop in our window station for the program (a throwaway app copy:
 * its windows must never show on the user's screen or taskbar, and its UI must not reach the
 * user's desktop - window messages, hooks and input stay per desktop). The DACL admits only the
 * launching user and, when caged, this container SID (the same two-gate check as the pipes), with
 * what a GUI program needs on its own desktop - never DESKTOP_SWITCHDESKTOP (it cannot bring
 * itself in front of the user), the journal hooks, WRITE_DAC / WRITE_OWNER or DELETE. A desktop of
 * that name that already exists is refused (never joined). It goes away once its last handle
 * closes: ours (when the program ends) and those of the program's processes. NULL on failure. */
static HDESK make_private_desktop(const wchar_t *name, PSID sid) {
    const DWORD access = DESKTOP_READOBJECTS | DESKTOP_CREATEWINDOW | DESKTOP_CREATEMENU |
                         DESKTOP_HOOKCONTROL | DESKTOP_WRITEOBJECTS | DESKTOP_ENUMERATE |
                         READ_CONTROL;
    EXPLICIT_ACCESSW ea[2] = {0};
    PSID sids[2];
    ULONG n = 0;
    PACL acl = NULL;
    SECURITY_DESCRIPTOR sd;
    SECURITY_ATTRIBUTES sa = {sizeof(sa), &sd, FALSE};
    HDESK existing = OpenDesktopW(name, 0, FALSE, READ_CONTROL);
    if (existing) {
        CloseDesktop(existing);
        fwprintf(stderr, L"sandbox-helper: the desktop %ls already exists\n", name);
        return NULL;
    }
    PSID user = current_user_sid();
    if (!user) return NULL;
    sids[n++] = user;
    if (sid) sids[n++] = sid;
    for (ULONG k = 0; k < n; k++) {
        ea[k].grfAccessPermissions = access;
        ea[k].grfAccessMode = GRANT_ACCESS;
        ea[k].grfInheritance = NO_INHERITANCE;
        ea[k].Trustee.TrusteeForm = TRUSTEE_IS_SID;
        ea[k].Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
        ea[k].Trustee.ptstrName = (LPWSTR)sids[k];
    }
    DWORD aclrc = SetEntriesInAclW(n, ea, NULL, &acl);
    free(user);
    if (aclrc != ERROR_SUCCESS || !InitializeSecurityDescriptor(&sd, SECURITY_DESCRIPTOR_REVISION) ||
        !SetSecurityDescriptorDacl(&sd, TRUE, acl, FALSE)) {
        if (acl) LocalFree(acl);
        warn_err(L"desktop security failed", aclrc != ERROR_SUCCESS ? aclrc : GetLastError());
        return NULL;
    }
    HDESK desk = CreateDesktopW(name, NULL, NULL, 0, access, &sa);
    if (!desk) warn_err(L"CreateDesktop failed", GetLastError());
    LocalFree(acl);
    /* The window station needs NO grant: an AppContainer reaches WinSta0 by default (a caged Electron
     * runs without one, even on a never-used profile). A WINSTA_ALL_ACCESS grant would add nothing and would stay until
     * logoff; the clipboard stays out of reach either way (an AppContainer process that is not in the
     * foreground reads it empty, its writes do not land). */
    return desk;
}

/* --try-pipe: create a named pipe whose DACL grants the container SID, then launch a caged
 * child that tries to OPEN it (probe_pipe_client). Proves the AppContainer (an LPAC unless
 * --no-lpac) can reach a broker-style named pipe granted to its SID - the egress channel, since
 * an AppContainer cannot reach loopback TCP. Returns the child's exit (0 ALLOWED / 5 DENIED). */
static int probe_pipe_server(PSID sid, const wchar_t *shortname, int lpac) {
    wchar_t pipe[256];
    swprintf_s(pipe, 256, L"\\\\.\\pipe\\%ls", shortname);
    SECURITY_ATTRIBUTES sa;
    PSECURITY_DESCRIPTOR sd = NULL;
    PACL acl = NULL;
    if (make_pipe_security(sid, &sa, &sd, &acl)) {
        fwprintf(stderr, L"sandbox-helper: could not build pipe security\n");
        return 4;
    }
    HANDLE hpipe = CreateNamedPipeW(pipe, PIPE_ACCESS_DUPLEX,
                                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT, 1, 4096, 4096,
                                    0, &sa);
    if (sd) LocalFree(sd);
    if (acl) LocalFree(acl);
    if (hpipe == INVALID_HANDLE_VALUE) {
        warn_err(L"CreateNamedPipe failed", GetLastError());
        return 4;
    }
    wchar_t self[MAX_PATH];
    GetModuleFileNameW(NULL, self, MAX_PATH);
    wchar_t cmdline[8192] = {0};
    append_quoted(cmdline, 8192, self);
    append_quoted(cmdline, 8192, L"--__probe-pipe");
    append_quoted(cmdline, 8192, shortname);
    DWORD code = 0;
    int rc = launch_confined(sid, self, cmdline, NULL, 0, lpac, &code); /* no network caps for the test */
    CloseHandle(hpipe);
    return rc < 0 ? 4 : (int)code;
}

/* ---- The pipe bridge (the egress channel) --------------------------------------------
 * AppContainers cannot reach loopback TCP, but they CAN open a named pipe whose DACL
 * passes the two-gate check above. Node's broker cannot create such a pipe (libuv exposes
 * no SECURITY_ATTRIBUTES), so THIS helper - running OUTSIDE the cage as a child of the
 * core - hosts the pipe and relays raw bytes to the broker's loopback TCP port. It decides no
 * policy: auth/allow-list/IP checks all stay in the broker; this is a dumb pump. */

typedef struct bridge_conn {
    HANDLE pipe;
    SOCKET sock;
    u_short port; /* the broker's loopback port to dial */
} bridge_conn;

/* Pump pipe -> socket. Overlapped reads: a SYNCHRONOUS pipe handle serializes concurrent
 * ReadFile/WriteFile from two threads (the relay would deadlock), so the server side opens
 * the pipe FILE_FLAG_OVERLAPPED and every op goes through an OVERLAPPED + event. */
static DWORD WINAPI pump_pipe_to_sock(LPVOID arg) {
    bridge_conn *c = (bridge_conn *)arg;
    char buf[16384];
    OVERLAPPED ov = {0};
    ov.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!ov.hEvent) return 1;
    for (;;) {
        DWORD n = 0;
        if (!ReadFile(c->pipe, buf, sizeof(buf), NULL, &ov) &&
            GetLastError() != ERROR_IO_PENDING)
            break;
        if (!GetOverlappedResult(c->pipe, &ov, &n, TRUE)) break;
        DWORD off = 0;
        while (off < n) {
            int s = send(c->sock, buf + off, (int)(n - off), 0);
            if (s <= 0) goto done;
            off += (DWORD)s;
        }
    }
done:
    shutdown(c->sock, SD_SEND); /* EOF to the broker; the sock->pipe pump drains the rest */
    CloseHandle(ov.hEvent);
    return 0;
}

/* Pump socket -> pipe (overlapped writes, same reasoning). */
static DWORD WINAPI pump_sock_to_pipe(LPVOID arg) {
    bridge_conn *c = (bridge_conn *)arg;
    char buf[16384];
    OVERLAPPED ov = {0};
    ov.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!ov.hEvent) return 1;
    for (;;) {
        int r = recv(c->sock, buf, sizeof(buf), 0);
        if (r <= 0) break;
        DWORD off = 0;
        while (off < (DWORD)r) {
            DWORD w = 0;
            if (!WriteFile(c->pipe, buf + off, (DWORD)r - off, NULL, &ov) &&
                GetLastError() != ERROR_IO_PENDING)
                goto done;
            if (!GetOverlappedResult(c->pipe, &ov, &w, TRUE)) goto done;
            off += w;
        }
    }
done:
    FlushFileBuffers(c->pipe); /* let the caged client read the tail before disconnect */
    CloseHandle(ov.hEvent);
    return 0;
}

/* Service one accepted pipe connection: dial the broker's loopback port, pump both ways,
 * tear down. Runs on its own thread (the accept loop keeps making instances meanwhile). */
static DWORD WINAPI bridge_service(LPVOID arg) {
    bridge_conn *c = (bridge_conn *)arg;
    struct sockaddr_in sa = {0};
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    sa.sin_port = htons(c->port);
    c->sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (c->sock == INVALID_SOCKET) goto fail;
    if (connect(c->sock, (struct sockaddr *)&sa, sizeof(sa)) != 0) goto fail;
    {
        HANDLE t[2];
        t[0] = CreateThread(NULL, 0, pump_pipe_to_sock, c, 0, NULL);
        t[1] = CreateThread(NULL, 0, pump_sock_to_pipe, c, 0, NULL);
        if (t[0] && t[1]) WaitForMultipleObjects(2, t, TRUE, INFINITE);
        if (t[0]) CloseHandle(t[0]);
        if (t[1]) CloseHandle(t[1]);
    }
fail:
    if (c->sock != INVALID_SOCKET) closesocket(c->sock);
    DisconnectNamedPipe(c->pipe);
    CloseHandle(c->pipe);
    free(c);
    return 0;
}

/* Create one ACL'd, overlapped pipe instance. */
static HANDLE bridge_instance(const wchar_t *pipe_path, SECURITY_ATTRIBUTES *sa, int first) {
    return CreateNamedPipeW(pipe_path,
                            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED |
                                (first ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0),
                            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                            PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, sa);
}

/* Overlapped accept on one instance. Returns 0 on a connected client, -1 on failure. */
static int bridge_accept(HANDLE hpipe) {
    OVERLAPPED ov = {0};
    ov.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!ov.hEvent) return -1;
    int rc = -1;
    if (ConnectNamedPipe(hpipe, &ov)) rc = 0;
    else {
        DWORD e = GetLastError();
        if (e == ERROR_PIPE_CONNECTED) rc = 0;
        else if (e == ERROR_IO_PENDING) {
            DWORD n;
            if (GetOverlappedResult(hpipe, &ov, &n, TRUE)) rc = 0;
        }
    }
    CloseHandle(ov.hEvent);
    return rc;
}

/* --pipe-bridge NAME --forward PORT: the long-lived production bridge. Accept loop -
 * each caged client connection gets an instance + a service thread relaying to
 * 127.0.0.1:PORT (the broker). Prints one ready-line so the core can wait on it. */
static int run_pipe_bridge(PSID sid, const wchar_t *shortname, unsigned forward_port) {
    wchar_t pipe_path[256];
    swprintf_s(pipe_path, 256, L"\\\\.\\pipe\\%ls", shortname);
    SECURITY_ATTRIBUTES sa;
    PSECURITY_DESCRIPTOR sd = NULL;
    PACL acl = NULL;
    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        fwprintf(stderr, L"sandbox-helper: WSAStartup failed\n");
        return 4;
    }
    if (make_pipe_security(sid, &sa, &sd, &acl)) {
        fwprintf(stderr, L"sandbox-helper: could not build pipe security\n");
        return 4;
    }
    int first = 1;
    wprintf(L"pipe-bridge ready %ls -> 127.0.0.1:%u\n", pipe_path, forward_port);
    fflush(stdout);
    for (;;) {
        HANDLE hpipe = bridge_instance(pipe_path, &sa, first);
        first = 0;
        if (hpipe == INVALID_HANDLE_VALUE) {
            warn_err(L"CreateNamedPipe failed", GetLastError());
            break;
        }
        if (bridge_accept(hpipe) != 0) {
            CloseHandle(hpipe);
            continue;
        }
        bridge_conn *c = (bridge_conn *)malloc(sizeof(*c));
        if (!c) { CloseHandle(hpipe); continue; }
        c->pipe = hpipe;
        c->sock = INVALID_SOCKET;
        c->port = (u_short)forward_port;
        HANDLE t = CreateThread(NULL, 0, bridge_service, c, 0, NULL);
        if (t) CloseHandle(t);
        else { CloseHandle(hpipe); free(c); }
    }
    if (sd) LocalFree(sd);
    if (acl) LocalFree(acl);
    return 4; /* the accept loop only exits on error: caged runs then have no web path */
}

/* ---- The in-cage loopback forwarder (--loopback-proxy / --loopback-inbound) ----------
 * The Windows peer of the Linux helper's --netns forwarder. A NATIVE program in the cage (Claude
 * Code's claude.exe, not node) cannot use the node preload's pipe redial, so it needs HTTPS_PROXY
 * on loopback TCP - and an AppContainer cannot reach the host's loopback. It CAN reach loopback
 * WITHIN its own container (even with zero capabilities), so this helper starts ITSELF caged in
 * the same container + job (--__forwarder), which:
 *   - listens on 127.0.0.1:PORT and relays each connection to \\.\pipe\PIPE - the core's
 *     ACL'd --pipe-bridge in front of the egress broker (all policy stays in the broker);
 *   - hosts \\.\pipe\LOCAL\NAME (the container's own namespace; the core opens it from outside
 *     as \\.\pipe\Sessions\<n>\AppContainerNamedObjects\<container SID>\NAME - see
 *     --inbound-path): each connection names a port with "<port>\n" and is relayed to
 *     127.0.0.1:<port> inside (the browser's OAuth callback reaching Claude Code's sign-in
 *     listener), the same header as the Linux --netns-inbound socket.
 * The loopback port namespace is SHARED with the host (a caged bind makes the host's bind of the
 * same port fail), so the caller picks a free PORT and retries on exit 8. */

/* In-cage relay: like pump_sock_to_pipe, but when the TCP side ends it also cancels the pipe
 * read so the whole connection closes (a pipe has no half-close; the TCP clients here - an HTTPS
 * CONNECT tunnel, a sign-in callback - never half-close and keep reading). */
static DWORD WINAPI fwd_sock_to_pipe(LPVOID arg) {
    bridge_conn *c = (bridge_conn *)arg;
    pump_sock_to_pipe(arg);
    CancelIoEx(c->pipe, NULL);
    return 0;
}

/* Pump both ways until both directions are done, then close everything. A server-side instance
 * is only CLOSED, never DisconnectNamedPipe'd (it is not reused): a disconnect makes the client's
 * next read fail with ERROR_PIPE_NOT_CONNECTED (node: EPIPE) instead of a clean end of stream. */
static void fwd_relay(bridge_conn *c) {
    HANDLE t[2];
    t[0] = CreateThread(NULL, 0, pump_pipe_to_sock, c, 0, NULL);
    t[1] = CreateThread(NULL, 0, fwd_sock_to_pipe, c, 0, NULL);
    if (t[0] && t[1]) WaitForMultipleObjects(2, t, TRUE, INFINITE);
    if (t[0]) CloseHandle(t[0]);
    if (t[1]) CloseHandle(t[1]);
    closesocket(c->sock);
    CloseHandle(c->pipe);
    free(c);
}

static wchar_t fwd_out_pipe[256];

/* Open the outside bridge as a client (overlapped, for the pumps). The bridge makes its next
 * instance only after accepting one, so a client racing it gets BUSY / NOT_FOUND - retry ~2 s. */
static HANDLE open_pipe_client(const wchar_t *path, DWORD flags) {
    for (int tries = 0; tries < 100; tries++) {
        HANDLE h = CreateFileW(path, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, flags, NULL);
        if (h != INVALID_HANDLE_VALUE) return h;
        DWORD e = GetLastError();
        if (e == ERROR_PIPE_BUSY) WaitNamedPipeW(path, 200);
        else if (e == ERROR_FILE_NOT_FOUND) Sleep(20);
        else return INVALID_HANDLE_VALUE;
    }
    return INVALID_HANDLE_VALUE;
}

/* One proxied connection: the accepted socket in c->sock, dial the bridge, relay. */
static DWORD WINAPI fwd_proxy_service(LPVOID arg) {
    bridge_conn *c = (bridge_conn *)arg;
    c->pipe = open_pipe_client(fwd_out_pipe, FILE_FLAG_OVERLAPPED);
    if (c->pipe == INVALID_HANDLE_VALUE) {
        closesocket(c->sock);
        free(c);
        return 1;
    }
    fwd_relay(c);
    return 0;
}

/* Read one byte from an overlapped pipe. Returns 1 on a byte, 0 on EOF / error. */
static int pipe_read_byte(HANDLE pipe, char *ch) {
    OVERLAPPED ov = {0};
    DWORD n = 0;
    int ok = 0;
    ov.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!ov.hEvent) return 0;
    if (ReadFile(pipe, ch, 1, NULL, &ov) || GetLastError() == ERROR_IO_PENDING)
        ok = GetOverlappedResult(pipe, &ov, &n, TRUE) && n == 1;
    CloseHandle(ov.hEvent);
    return ok;
}

/* Connect to 127.0.0.1:port inside the container (like the Linux forwarder; Claude Code's
 * sign-in listener binds 127.0.0.1). */
static SOCKET dial_loopback(u_short port) {
    struct sockaddr_in a4 = {0};
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    a4.sin_family = AF_INET;
    a4.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    a4.sin_port = htons(port);
    if (s != INVALID_SOCKET && connect(s, (struct sockaddr *)&a4, sizeof(a4)) == 0) return s;
    if (s != INVALID_SOCKET) closesocket(s);
    return INVALID_SOCKET;
}

/* One inbound connection on the LOCAL pipe: read "<port>\n" (digits only, at most 5), dial
 * 127.0.0.1:<port> inside, relay. Anything else closes the connection. */
static DWORD WINAPI fwd_inbound_service(LPVOID arg) {
    bridge_conn *c = (bridge_conn *)arg;
    char ch = 0;
    unsigned port = 0;
    int digits = 0;
    for (;;) {
        if (!pipe_read_byte(c->pipe, &ch)) goto drop;
        if (ch == '\n') break;
        if (ch < '0' || ch > '9' || ++digits > 5) goto drop;
        port = port * 10 + (unsigned)(ch - '0');
    }
    if (port < 1 || port > 65535) goto drop;
    c->sock = dial_loopback((u_short)port);
    if (c->sock == INVALID_SOCKET) goto drop;
    fwd_relay(c);
    return 0;
drop:
    CloseHandle(c->pipe);
    free(c);
    return 1;
}

static wchar_t fwd_in_pipe[256];

/* Accept loop on the LOCAL pipe; `first` is the instance made before the ready line. */
static DWORD WINAPI fwd_inbound_loop(LPVOID arg) {
    HANDLE inst = (HANDLE)arg;
    for (;;) {
        if (inst == INVALID_HANDLE_VALUE) {
            inst = bridge_instance(fwd_in_pipe, NULL, 0);
            if (inst == INVALID_HANDLE_VALUE) return 1;
        }
        if (bridge_accept(inst) != 0) {
            CloseHandle(inst);
            inst = INVALID_HANDLE_VALUE;
            continue;
        }
        bridge_conn *c = (bridge_conn *)malloc(sizeof(*c));
        if (c) {
            c->pipe = inst;
            c->sock = INVALID_SOCKET;
            c->port = 0;
            HANDLE t = CreateThread(NULL, 0, fwd_inbound_service, c, 0, NULL);
            if (t) CloseHandle(t);
            else { CloseHandle(inst); free(c); }
        } else {
            CloseHandle(inst);
        }
        inst = INVALID_HANDLE_VALUE;
    }
}

/* --__forwarder PROXY INBOUND (internal, already caged; "-" = that side is off). Prints exactly
 * one line on stdout - "ready" or "error <reason>" - which the launching helper waits for, then
 * serves until the job is closed. Exit 8 = could not listen (e.g. the port is taken). */
static int forwarder_main(const wchar_t *proxy, const wchar_t *inbound) {
    WSADATA wsa;
    SOCKET ls = INVALID_SOCKET;
    HANDLE first_in = INVALID_HANDLE_VALUE;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        printf("error WSAStartup failed (an LPAC cage has no Winsock - use --no-lpac)\n");
        return 8;
    }
    if (wcscmp(proxy, L"-")) {
        const wchar_t *colon = wcschr(proxy, L':');
        long port = wcstol(proxy, NULL, 10);
        if (!colon || port < 1 || port > 65535 || !colon[1]) {
            printf("error bad proxy spec\n");
            return 2;
        }
        swprintf_s(fwd_out_pipe, 256, L"\\\\.\\pipe\\%ls", colon + 1);
        struct sockaddr_in sa = {0};
        BOOL excl = TRUE;
        sa.sin_family = AF_INET;
        sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        sa.sin_port = htons((u_short)port);
        ls = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (ls == INVALID_SOCKET ||
            setsockopt(ls, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char *)&excl, sizeof(excl)) != 0 ||
            bind(ls, (struct sockaddr *)&sa, sizeof(sa)) != 0 || listen(ls, SOMAXCONN) != 0) {
            printf("error listen 127.0.0.1:%ld failed (%d)\n", port, WSAGetLastError());
            return 8;
        }
    }
    if (wcscmp(inbound, L"-")) {
        swprintf_s(fwd_in_pipe, 256, L"\\\\.\\pipe\\LOCAL\\%ls", inbound);
        first_in = bridge_instance(fwd_in_pipe, NULL, 1);
        if (first_in == INVALID_HANDLE_VALUE) {
            printf("error inbound pipe failed (%lu)\n", GetLastError());
            return 8;
        }
    }
    printf("ready\n");
    fflush(stdout);
    CloseHandle(GetStdHandle(STD_OUTPUT_HANDLE)); /* EOF for the waiting helper */
    if (first_in != INVALID_HANDLE_VALUE) {
        HANDLE t = CreateThread(NULL, 0, fwd_inbound_loop, first_in, 0, NULL);
        if (t) CloseHandle(t);
    }
    if (ls == INVALID_SOCKET) {
        Sleep(INFINITE); /* inbound only: the thread serves until the job is closed */
        return 0;
    }
    for (;;) {
        SOCKET s = accept(ls, NULL, NULL);
        if (s == INVALID_SOCKET) continue;
        bridge_conn *c = (bridge_conn *)malloc(sizeof(*c));
        if (!c) { closesocket(s); continue; }
        c->sock = s;
        c->pipe = INVALID_HANDLE_VALUE;
        c->port = 0;
        HANDLE t = CreateThread(NULL, 0, fwd_proxy_service, c, 0, NULL);
        if (t) CloseHandle(t);
        else { closesocket(s); free(c); }
    }
}

/* Run mode: start the forwarder caged in `job` (detached from the console, so a Ctrl+C typed in
 * the terminal never reaches it) and wait up to 10 s for its line. 0 = ready, 8 = it failed. */
static int start_forwarder(PSID sid, SID_AND_ATTRIBUTES *caps, DWORD cap_count, int lpac,
                           HANDLE job, const wchar_t *proxy, const wchar_t *inbound) {
    SECURITY_ATTRIBUTES inherit = {sizeof(inherit), NULL, TRUE};
    HANDLE rd = NULL, wr = NULL;
    PROCESS_INFORMATION pi = {0};
    char line[256] = {0};
    DWORD got = 0;
    if (!CreatePipe(&rd, &wr, &inherit, 0)) return 8;
    SetHandleInformation(rd, HANDLE_FLAG_INHERIT, 0);
    wchar_t self[MAX_PATH];
    GetModuleFileNameW(NULL, self, MAX_PATH);
    wchar_t cmdline[2048] = {0};
    append_quoted(cmdline, 2048, self);
    append_quoted(cmdline, 2048, L"--__forwarder");
    append_quoted(cmdline, 2048, proxy);
    append_quoted(cmdline, 2048, inbound);
    int rc = spawn_confined(sid, self, cmdline, caps, cap_count, lpac, job, wr, DETACHED_PROCESS, &pi);
    CloseHandle(wr); /* closed BEFORE the program starts, so it never inherits the ready pipe */
    if (rc) { CloseHandle(rd); return 8; }
    for (DWORD waited = 0; waited < 10000 && got < sizeof(line) - 1 && !strchr(line, '\n');) {
        DWORD avail = 0;
        if (!PeekNamedPipe(rd, NULL, 0, NULL, &avail, NULL)) break; /* EOF: it exited or closed */
        if (avail) {
            DWORD n = 0;
            if (!ReadFile(rd, line + got, min(avail, (DWORD)(sizeof(line) - 1 - got)), &n, NULL)) break;
            got += n;
            continue;
        }
        Sleep(10);
        waited += 10;
    }
    CloseHandle(rd);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    if (strncmp(line, "ready", 5) == 0) return 0;
    char *nl = strchr(line, '\n');
    if (nl) *nl = '\0';
    fprintf(stderr, "sandbox-helper: loopback forwarder: %s\n", line[0] ? line : "no answer");
    return 8;
}

/* ---- --try-bridge: prove the WHOLE relay chain, no broker needed ---------------------
 * Outside the cage: a throwaway loopback TCP echo server + ONE bridge instance pointing at it.
 * Caged side: open the pipe, send a ping, expect it echoed back. Passing proves:
 * caged child -> NPFS pipe (two-gate DACL) -> bridge pumps -> loopback TCP -> and back. */

static SOCKET tb_listen = INVALID_SOCKET;

static DWORD WINAPI tb_echo_thread(LPVOID arg) {
    (void)arg;
    SOCKET s = accept(tb_listen, NULL, NULL);
    if (s == INVALID_SOCKET) return 1;
    char buf[4096];
    for (;;) {
        int r = recv(s, buf, sizeof(buf), 0);
        if (r <= 0) break;
        int off = 0;
        while (off < r) {
            int w = send(s, buf + off, r - off, 0);
            if (w <= 0) goto out;
            off += w;
        }
    }
out:
    closesocket(s);
    return 0;
}

typedef struct tb_bridge_arg {
    HANDLE pipe;
    u_short port;
} tb_bridge_arg;

static DWORD WINAPI tb_bridge_thread(LPVOID arg) {
    tb_bridge_arg *a = (tb_bridge_arg *)arg;
    if (bridge_accept(a->pipe) != 0) { CloseHandle(a->pipe); return 1; }
    bridge_conn *c = (bridge_conn *)malloc(sizeof(*c));
    if (!c) { CloseHandle(a->pipe); return 1; }
    c->pipe = a->pipe;
    c->sock = INVALID_SOCKET;
    c->port = a->port;
    bridge_service(c); /* frees c, closes the pipe */
    return 0;
}

static int try_bridge(PSID sid, const wchar_t *shortname, int lpac) {
    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        fwprintf(stderr, L"sandbox-helper: WSAStartup failed\n");
        return 4;
    }
    /* Throwaway echo server on a loopback ephemeral port (the fake "broker"). */
    struct sockaddr_in sa = {0};
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    sa.sin_port = 0;
    tb_listen = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    int salen = sizeof(sa);
    if (tb_listen == INVALID_SOCKET ||
        bind(tb_listen, (struct sockaddr *)&sa, sizeof(sa)) != 0 ||
        listen(tb_listen, 1) != 0 ||
        getsockname(tb_listen, (struct sockaddr *)&sa, &salen) != 0) {
        fwprintf(stderr, L"sandbox-helper: echo server setup failed\n");
        return 4;
    }
    u_short echo_port = ntohs(sa.sin_port);
    HANDLE t_echo = CreateThread(NULL, 0, tb_echo_thread, NULL, 0, NULL);

    /* One ACL'd overlapped pipe instance bridged to the echo port. */
    wchar_t pipe_path[256];
    swprintf_s(pipe_path, 256, L"\\\\.\\pipe\\%ls", shortname);
    SECURITY_ATTRIBUTES psa;
    PSECURITY_DESCRIPTOR sd = NULL;
    PACL acl = NULL;
    if (make_pipe_security(sid, &psa, &sd, &acl)) {
        fwprintf(stderr, L"sandbox-helper: could not build pipe security\n");
        return 4;
    }
    HANDLE hpipe = bridge_instance(pipe_path, &psa, 1);
    if (sd) LocalFree(sd);
    if (acl) LocalFree(acl);
    if (hpipe == INVALID_HANDLE_VALUE) {
        warn_err(L"CreateNamedPipe failed", GetLastError());
        return 4;
    }
    tb_bridge_arg barg = { hpipe, echo_port };
    HANDLE t_bridge = CreateThread(NULL, 0, tb_bridge_thread, &barg, 0, NULL);

    /* The caged client does the ping-pong; its exit code is the verdict. */
    wchar_t self[MAX_PATH];
    GetModuleFileNameW(NULL, self, MAX_PATH);
    wchar_t cmdline[8192] = {0};
    append_quoted(cmdline, 8192, self);
    append_quoted(cmdline, 8192, L"--__probe-bridge");
    append_quoted(cmdline, 8192, shortname);
    DWORD code = 0;
    int rc = launch_confined(sid, self, cmdline, NULL, 0, lpac, &code);
    if (t_bridge) { CloseHandle(t_bridge); }
    if (t_echo) { CloseHandle(t_echo); }
    closesocket(tb_listen);
    return rc < 0 ? 4 : (int)code;
}

/* The internal caged bridge-probe: open the pipe, send a ping, expect the exact echo. */
static int probe_bridge_client(const wchar_t *shortname) {
    wchar_t pipe[256];
    swprintf_s(pipe, 256, L"\\\\.\\pipe\\%ls", shortname);
    HANDLE h = CreateFileW(pipe, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, 0, NULL);
    if (h == INVALID_HANDLE_VALUE && GetLastError() == ERROR_PIPE_BUSY && WaitNamedPipeW(pipe, 5000)) {
        h = CreateFileW(pipe, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, 0, NULL);
    }
    if (h == INVALID_HANDLE_VALUE) {
        wprintf(L"FAILED %ls: open error 0x%08lx\n", pipe, GetLastError());
        return 5;
    }
    static const char ping[] = "tweakable-bridge-ping\n";
    DWORD n = 0;
    if (!WriteFile(h, ping, sizeof(ping) - 1, &n, NULL) || n != sizeof(ping) - 1) {
        wprintf(L"FAILED %ls: write error 0x%08lx\n", pipe, GetLastError());
        CloseHandle(h);
        return 5;
    }
    char back[sizeof(ping)] = {0};
    DWORD got = 0;
    while (got < sizeof(ping) - 1) {
        DWORD r = 0;
        if (!ReadFile(h, back + got, (DWORD)(sizeof(ping) - 1 - got), &r, NULL) || r == 0) break;
        got += r;
    }
    CloseHandle(h);
    if (got != sizeof(ping) - 1 || memcmp(back, ping, sizeof(ping) - 1) != 0) {
        wprintf(L"FAILED %ls: echo mismatch (%lu bytes)\n", pipe, got);
        return 5;
    }
    wprintf(L"BRIDGED %ls\n", pipe);
    return 0;
}

/* The internal write-probe: run (already caged) by --try-write. Try to create/append PATH
 * with exactly the Linux helper's operation (O_WRONLY|O_CREAT|O_APPEND) and report. */
static int probe_write(const wchar_t *path) {
    HANDLE h = CreateFileW(path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL,
                           OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) {
        wprintf(L"DENIED %ls: error 0x%08lx\n", path, GetLastError());
        return 5;
    }
    static const char msg[] = "tweakable sandbox self-test\n";
    DWORD written = 0;
    BOOL ok = WriteFile(h, msg, sizeof(msg) - 1, &written, NULL);
    CloseHandle(h);
    if (!ok) {
        wprintf(L"DENIED %ls: write error 0x%08lx\n", path, GetLastError());
        return 5;
    }
    wprintf(L"ALLOWED %ls\n", path);
    return 0;
}

/* The internal caged pipe-probe (re-launched by --try-pipe inside the container). Open the
 * named pipe the helper created outside the cage; success proves the cage can reach a pipe
 * granted to its SID (ACCESS_DENIED / 0x5 would mean it cannot). */
static int probe_pipe_client(const wchar_t *shortname) {
    wchar_t pipe[256];
    swprintf_s(pipe, 256, L"\\\\.\\pipe\\%ls", shortname);
    HANDLE h = CreateFileW(pipe, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, 0, NULL);
    if (h == INVALID_HANDLE_VALUE && GetLastError() == ERROR_PIPE_BUSY && WaitNamedPipeW(pipe, 5000)) {
        h = CreateFileW(pipe, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, 0, NULL);
    }
    if (h == INVALID_HANDLE_VALUE) {
        wprintf(L"DENIED %ls: error 0x%08lx\n", pipe, GetLastError());
        return 5;
    }
    CloseHandle(h);
    wprintf(L"ALLOWED %ls\n", pipe);
    return 0;
}

/* --profile NAME --inbound-path PIPE: print the path the core opens from OUTSIDE to reach the
 * \\.\pipe\LOCAL\PIPE a caged process of this profile hosts (--loopback-inbound). */
static int print_inbound_path(const wchar_t *profile, const wchar_t *name) {
    PSID sid = NULL;
    LPWSTR sid_str = NULL;
    DWORD session = 0;
    if (FAILED(DeriveAppContainerSidFromAppContainerName(profile, &sid)) ||
        !ConvertSidToStringSidW(sid, &sid_str) || !ProcessIdToSessionId(GetCurrentProcessId(), &session)) {
        warn_err(L"inbound path failed", GetLastError());
        if (sid) FreeSid(sid);
        return 4;
    }
    wprintf(L"\\\\.\\pipe\\Sessions\\%lu\\AppContainerNamedObjects\\%ls\\%ls\n", session, sid_str, name);
    LocalFree(sid_str);
    FreeSid(sid);
    return 0;
}

/* ---- open-url.exe: the caged agent's $BROWSER ----------------------------------------
 * The core copies this exe into the agent's hook folder as open-url.exe. Claude Code runs
 * $BROWSER with the sign-in URL as its ONLY argument (a .cmd launcher cannot be started from
 * the cage, and the URL's '&' would be cmd syntax anyway), so the mode is chosen by the file
 * name. It does what `claude-hook.js --open-url` does on Linux / macOS: one OpenUrl request on
 * the hook channel (TWEAKABLE_HOOK_SOCKET = the core's ACL'd hook pipe, TWEAKABLE_HOOK_TOKEN),
 * exit 0 only when the core answered "ok" (it opens Anthropic's sign-in pages only), else 1 -
 * the agent then prints the URL for the user. 3 s at most. */
static DWORD WINAPI open_url_watchdog(LPVOID arg) {
    (void)arg;
    Sleep(3000);
    ExitProcess(1);
    return 0;
}

/* Append `s` (UTF-16) to `out` as a JSON string body in UTF-8. Returns 0 if it fit. */
static int json_append(char *out, size_t cap, const wchar_t *s) {
    size_t len = strlen(out);
    for (; *s; s++) {
        char tmp[8];
        int n;
        if (*s == L'"' || *s == L'\\') { tmp[0] = '\\'; tmp[1] = (char)*s; n = 2; }
        else if (*s < 0x20) n = sprintf_s(tmp, sizeof(tmp), "\\u%04x", (unsigned)*s);
        else n = WideCharToMultiByte(CP_UTF8, 0, s, IS_HIGH_SURROGATE(*s) && s[1] ? 2 : 1, tmp,
                                     sizeof(tmp), NULL, NULL);
        if (n <= 0 || len + n >= cap) return -1;
        memcpy(out + len, tmp, n);
        len += n;
        if (IS_HIGH_SURROGATE(*s) && s[1]) s++;
    }
    out[len] = '\0';
    return 0;
}

static int open_url_mode(int argc, wchar_t **argv) {
    wchar_t pipe[512], token[256];
    static char msg[16384];
    if (argc < 2 || !argv[1][0] ||
        !GetEnvironmentVariableW(L"TWEAKABLE_HOOK_SOCKET", pipe, 512) ||
        !GetEnvironmentVariableW(L"TWEAKABLE_HOOK_TOKEN", token, 256))
        return 1;
    HANDLE t = CreateThread(NULL, 0, open_url_watchdog, NULL, 0, NULL);
    if (t) CloseHandle(t);
    strcpy_s(msg, sizeof(msg), "{\"token\":\"");
    if (json_append(msg, sizeof(msg), token)) return 1;
    strcat_s(msg, sizeof(msg), "\",\"event\":\"OpenUrl\",\"url\":\"");
    if (json_append(msg, sizeof(msg), argv[1])) return 1;
    strcat_s(msg, sizeof(msg), "\"}\n");
    HANDLE h = open_pipe_client(pipe, 0);
    if (h == INVALID_HANDLE_VALUE) return 1;
    DWORD n = 0;
    char answer[8] = {0};
    DWORD got = 0;
    if (!WriteFile(h, msg, (DWORD)strlen(msg), &n, NULL)) { CloseHandle(h); return 1; }
    while (got < 2 && ReadFile(h, answer + got, 2 - got, &n, NULL) && n > 0) got += n;
    CloseHandle(h);
    return strncmp(answer, "ok", 2) == 0 ? 0 : 1;
}

/* Run mode: a Ctrl+C / Ctrl+Break typed in the terminal goes to every process on the console -
 * the helper must not die of it before its child (the job would kill the cage). Only a HANDLER is
 * set (not the inheritable "ignore" flag), so the child still gets Ctrl+C normally. */
static BOOL WINAPI ignore_ctrl_c(DWORD type) {
    return type == CTRL_C_EVENT || type == CTRL_BREAK_EVENT;
}

/* --shim PATH -> g_shim, the ANSI name Detours hands the child's LoadLibraryA. A path the ANSI code
 * page cannot spell (an install folder with characters outside it) goes as its 8.3 short name; one
 * that has none either is refused (-1): a mangled name would load nothing - or another DLL. */
static int set_shim_path(const wchar_t *path) {
    const wchar_t *tries[2] = {path, NULL};
    wchar_t shortp[MAX_PATH * 2];
    DWORD s = GetShortPathNameW(path, shortp, MAX_PATH * 2);
    if (s > 0 && s < MAX_PATH * 2) tries[1] = shortp;
    for (int k = 0; k < 2 && tries[k]; k++) {
        BOOL lossy = FALSE;
        int n = WideCharToMultiByte(CP_ACP, WC_NO_BEST_FIT_CHARS, tries[k], -1, g_shim,
                                    (int)sizeof(g_shim), NULL, &lossy);
        if (n > 0 && !lossy) return 0;
    }
    g_shim[0] = '\0';
    fwprintf(stderr, L"sandbox-helper: the --shim path has no ANSI spelling: %ls\n", path);
    return -1;
}

/* --watch-pid PID: a process whose end also ends the program - the core that started us, so a core
 * that crashed never leaves a caged program (a throwaway app copy: an Electron + its dev server)
 * running on. Opened while parsing the arguments, when it is surely still alive. */
static HANDLE g_watch = NULL;

/* Wait for the program - or the watched process. 1 = the program ended (its code in *code); 0 = the
 * watched process ended first: the caller closes the kill-on-close job, which ends the whole tree. */
static int wait_program(HANDLE proc, DWORD *code) {
    HANDLE hs[2] = {proc, g_watch};
    DWORD w = WaitForMultipleObjects(g_watch ? 2 : 1, hs, FALSE, INFINITE);
    if (w == WAIT_OBJECT_0 + 1) return 0;
    GetExitCodeProcess(proc, code);
    return 1;
}

/* 1 if this exe is running under the file name `name` (case-insensitive). */
static int exe_named(const wchar_t *name) {
    wchar_t self[MAX_PATH];
    DWORD n = GetModuleFileNameW(NULL, self, MAX_PATH);
    if (!n || n >= MAX_PATH) return 0;
    const wchar_t *base = wcsrchr(self, L'\\');
    return _wcsicmp(base ? base + 1 : self, name) == 0;
}

int wmain(int argc, wchar_t *argv[]) {
    if (exe_named(L"open-url.exe")) return open_url_mode(argc, argv);

    /* Internal: the caged loopback forwarder (started by run mode, see start_forwarder). */
    if (argc == 4 && !wcscmp(argv[1], L"--__forwarder")) {
        return forwarder_main(argv[2], argv[3]);
    }

    /* --check: authoritative "can this system cage us?" probe. Create a throwaway profile
     * and delete it; success means AppContainer is usable here. */
    if (argc >= 2 && !wcscmp(argv[1], L"--check")) {
        const wchar_t *probe_name = L"TweakableCageProbe";
        PSID sid = make_appcontainer(probe_name);
        if (!sid) return 3;
        FreeSid(sid);
        DeleteAppContainerProfile(probe_name);
        wprintf(L"appcontainer ok\n");
        return 0;
    }

    /* --grant-install DIR: one-time, install-time grant of the shared core dir to the
     * AppContainer package groups so the per-run cage never re-ACLs core. See grant_install. */
    if (argc == 3 && !wcscmp(argv[1], L"--grant-install")) {
        return grant_install(argv[2]);
    }

    /* Internal caged write-probe (re-launched by --try-write inside the container). */
    if (argc == 3 && !wcscmp(argv[1], L"--__probe-write")) {
        return probe_write(argv[2]);
    }

    /* Internal caged pipe-probe (re-launched by --try-pipe inside the container). */
    if (argc == 3 && !wcscmp(argv[1], L"--__probe-pipe")) {
        return probe_pipe_client(argv[2]);
    }

    /* Internal caged bridge-probe (re-launched by --try-bridge inside the container). */
    if (argc == 3 && !wcscmp(argv[1], L"--__probe-bridge")) {
        return probe_bridge_client(argv[2]);
    }

    const wchar_t *profile = NULL;
    const wchar_t *ro[MAX_PATHS];
    const wchar_t *rw[MAX_PATHS];
    const wchar_t *pre[MAX_PATHS]; /* --ro-preauth: read scope, granted at install, not re-ACLed */
    const wchar_t *rv[MAX_PATHS];  /* --revoke: take this profile's grant back off these dirs */
    const wchar_t *try_write = NULL;
    const wchar_t *try_pipe = NULL;
    const wchar_t *try_bridge_name = NULL;
    const wchar_t *pipe_bridge = NULL;
    unsigned forward_port = 0;
    int n_ro = 0, n_rw = 0, n_pre = 0, n_rv = 0, deny_tcp = 0, saw_allow_port = 0, lpac = 1;
    int grant_only = 0;
    const wchar_t *cap_name = NULL;      /* --cap-name: a custom capability SID for the cage */
    const wchar_t *ancestors_dir = NULL; /* --grant-ancestors / --revoke-ancestors DIR */
    int revoke_ancestors = 0;
    const wchar_t *loop_proxy = NULL;    /* --loopback-proxy PORT:PIPE */
    const wchar_t *loop_inbound = NULL;  /* --loopback-inbound NAME */
    const wchar_t *inbound_path = NULL;  /* --inbound-path NAME */
    const wchar_t *desktop = NULL;       /* --desktop NAME */
    int uncaged = 0;                     /* --uncaged (with --desktop only) */
    int i = 1;
    for (; i < argc; i++) {
        if (!wcscmp(argv[i], L"--")) { i++; break; }
        else if (!wcscmp(argv[i], L"--cap-name") && i + 1 < argc) cap_name = argv[++i];
        else if (!wcscmp(argv[i], L"--grant-ancestors") && i + 1 < argc) ancestors_dir = argv[++i];
        else if (!wcscmp(argv[i], L"--revoke-ancestors") && i + 1 < argc) { ancestors_dir = argv[++i]; revoke_ancestors = 1; }
        else if (!wcscmp(argv[i], L"--loopback-proxy") && i + 1 < argc) loop_proxy = argv[++i];
        else if (!wcscmp(argv[i], L"--loopback-inbound") && i + 1 < argc) loop_inbound = argv[++i];
        else if (!wcscmp(argv[i], L"--inbound-path") && i + 1 < argc) inbound_path = argv[++i];
        else if (!wcscmp(argv[i], L"--desktop") && i + 1 < argc) desktop = argv[++i];
        else if (!wcscmp(argv[i], L"--pass-fds")) g_pass_fds = 1;
        else if (!wcscmp(argv[i], L"--uncaged")) uncaged = 1;
        else if (!wcscmp(argv[i], L"--shim") && i + 1 < argc) {
            if (set_shim_path(argv[++i])) return 2;
        }
        else if (!wcscmp(argv[i], L"--watch-pid") && i + 1 < argc) {
            long pid = wcstol(argv[++i], NULL, 10);
            if (pid <= 0) { fwprintf(stderr, L"sandbox-helper: bad --watch-pid: %ls\n", argv[i]); return 2; }
            if (g_watch) CloseHandle(g_watch);
            g_watch = OpenProcess(SYNCHRONIZE, FALSE, (DWORD)pid);
            if (!g_watch) { fwprintf(stderr, L"sandbox-helper: the watched process %ld is gone\n", pid); return 9; }
        }
        else if (!wcscmp(argv[i], L"--profile") && i + 1 < argc) profile = argv[++i];
        else if (!wcscmp(argv[i], L"--ro-preauth") && i + 1 < argc && n_pre < MAX_PATHS) pre[n_pre++] = argv[++i];
        else if (!wcscmp(argv[i], L"--ro") && i + 1 < argc && n_ro < MAX_PATHS) ro[n_ro++] = argv[++i];
        else if (!wcscmp(argv[i], L"--rw") && i + 1 < argc && n_rw < MAX_PATHS) rw[n_rw++] = argv[++i];
        else if (!wcscmp(argv[i], L"--revoke") && i + 1 < argc && n_rv < MAX_PATHS) rv[n_rv++] = argv[++i];
        else if (!wcscmp(argv[i], L"--grant-only")) grant_only = 1;
        else if (!wcscmp(argv[i], L"--try-write") && i + 1 < argc) try_write = argv[++i];
        else if (!wcscmp(argv[i], L"--try-pipe") && i + 1 < argc) try_pipe = argv[++i];
        else if (!wcscmp(argv[i], L"--try-bridge") && i + 1 < argc) try_bridge_name = argv[++i];
        else if (!wcscmp(argv[i], L"--pipe-bridge") && i + 1 < argc) pipe_bridge = argv[++i];
        else if (!wcscmp(argv[i], L"--forward") && i + 1 < argc) {
            long p = wcstol(argv[++i], NULL, 10);
            if (p < 1 || p > 65535) {
                fwprintf(stderr, L"sandbox-helper: bad --forward port: %ls\n", argv[i]);
                return 2;
            }
            forward_port = (unsigned)p;
        }
        else if (!wcscmp(argv[i], L"--deny-tcp")) deny_tcp = 1;
        else if (!wcscmp(argv[i], L"--no-lpac")) lpac = 0;
        else if (!wcscmp(argv[i], L"--allow-tcp-connect") && i + 1 < argc) { saw_allow_port = 1; ++i; }
        else { fwprintf(stderr, L"sandbox-helper: bad argument: %ls\n", argv[i]); return 2; }
    }
    BYTE cap_custom[SECURITY_MAX_SID_SIZE];
    if (cap_name && capability_sid(cap_name, cap_custom)) return 4;

    /* --grant-ancestors / --revoke-ancestors DIR --cap-name NAME: needs no profile (the ACE is
     * for the capability SID). Exit 7 = some folders need admin (re-run elevated). */
    if (ancestors_dir) {
        if (!cap_name) { fwprintf(stderr, L"sandbox-helper: %ls needs --cap-name\n", revoke_ancestors ? L"--revoke-ancestors" : L"--grant-ancestors"); return 2; }
        return edit_ancestors(ancestors_dir, (PSID)cap_custom, revoke_ancestors);
    }
    if (desktop) {
        size_t len = wcslen(desktop);
        int okname = len >= 1 && len <= 64;
        for (size_t k = 0; okname && k < len; k++) {
            wchar_t ch = desktop[k];
            okname = (ch >= L'a' && ch <= L'z') || (ch >= L'A' && ch <= L'Z') ||
                     (ch >= L'0' && ch <= L'9') || ch == L'-';
        }
        if (!okname) {
            fwprintf(stderr, L"sandbox-helper: bad --desktop name (1-64 of A-Z a-z 0-9 -): %ls\n", desktop);
            return 2;
        }
    }
    /* --uncaged: the program WITHOUT the AppContainer (the user's Unconfined level), still on its
     * private desktop + in the kill-on-close job. Nothing else applies to it. */
    if (uncaged) {
        if (!desktop || profile || n_ro || n_rw || n_pre || n_rv || grant_only || try_write ||
            try_pipe || try_bridge_name || pipe_bridge || loop_proxy || loop_inbound || cap_name ||
            g_shim[0]) {
            fwprintf(stderr, L"sandbox-helper: --uncaged takes only --desktop NAME [--pass-fds] [--watch-pid PID] -- PROGRAM\n");
            return 2;
        }
        if (i >= argc) { fwprintf(stderr, L"sandbox-helper: no command after --\n"); return 2; }
        static wchar_t ucmd[32768];
        static wchar_t udname[96];
        for (int k = i; k < argc; k++) append_quoted(ucmd, 32768, argv[k]);
        HDESK udesk = make_private_desktop(desktop, NULL);
        if (!udesk) return 4;
        swprintf_s(udname, 96, L"WinSta0\\%ls", desktop);
        g_desktop = udname;
        SetConsoleCtrlHandler(ignore_ctrl_c, TRUE);
        HANDLE ujob = make_kill_job();
        if (!ujob && g_watch) { warn_err(L"CreateJobObject failed", GetLastError()); CloseDesktop(udesk); return 4; }
        PROCESS_INFORMATION upi = {0};
        DWORD ucode = 0;
        if (spawn_program(NULL, argv[i], ucmd, NULL, 0, 0, ujob, NULL, 0, 1, &upi) < 0) {
            if (ujob) CloseHandle(ujob);
            CloseDesktop(udesk);
            fwprintf(stderr, L"sandbox-helper: could not launch %ls\n", argv[i]);
            return 6;
        }
        int uended = wait_program(upi.hProcess, &ucode);
        CloseHandle(upi.hThread);
        CloseHandle(upi.hProcess);
        if (ujob) CloseHandle(ujob);
        CloseDesktop(udesk);
        return uended ? (int)ucode : 9;
    }
    if (!profile) { fwprintf(stderr, L"sandbox-helper: --profile NAME is required\n"); return 2; }
    if (inbound_path) return print_inbound_path(profile, inbound_path);
    if (loop_proxy && (!wcschr(loop_proxy, L':') || wcstol(loop_proxy, NULL, 10) < 1 ||
                       wcstol(loop_proxy, NULL, 10) > 65535)) {
        fwprintf(stderr, L"sandbox-helper: bad --loopback-proxy (PORT:PIPE): %ls\n", loop_proxy);
        return 2;
    }
    if (saw_allow_port) {
        /* Linux CLI parity only. On Windows the broker is reached via --pipe-bridge, never
         * a TCP port (AppContainers cannot reach loopback). Ignoring the port is fail-safe:
         * it only ever leaves the network MORE restricted. */
        fwprintf(stderr, L"sandbox-helper: note - --allow-tcp-connect is ignored on Windows "
                         L"(the egress broker is reached via the --pipe-bridge named pipe).\n");
    }

    if (pipe_bridge && !forward_port) {
        fwprintf(stderr, L"sandbox-helper: --pipe-bridge needs --forward PORT\n");
        return 2;
    }

    /* --revoke DIR...: take this profile's grant back off each DIR (see revoke_path) and exit.
     * The SID is DERIVED from the name - no profile is created just to revoke. */
    if (n_rv > 0) {
        if (n_ro || n_rw || grant_only || try_write || try_pipe || try_bridge_name || pipe_bridge) {
            fwprintf(stderr, L"sandbox-helper: --revoke cannot be combined with other modes\n");
            return 2;
        }
        PSID rsid = NULL;
        HRESULT hr = DeriveAppContainerSidFromAppContainerName(profile, &rsid);
        if (FAILED(hr)) {
            warn_err(L"derive AppContainer SID failed", (DWORD)hr);
            return 4;
        }
        int rfailed = 0;
        for (int k = 0; k < n_rv; k++) {
            int changed = 0;
            if (revoke_path(rv[k], rsid, &changed)) rfailed = 1;
            else wprintf(L"revoke ok%ls: %ls\n", changed ? L"" : L" (nothing to remove)", rv[k]);
        }
        FreeSid(rsid);
        return rfailed ? 4 : 0;
    }

    wchar_t *cmd_app = NULL;
    wchar_t **cmd_argv = NULL;
    int cmd_argc = 0;
    if (!grant_only && !try_write && !try_pipe && !try_bridge_name && !pipe_bridge) {
        if (i >= argc) { fwprintf(stderr, L"sandbox-helper: no command after --\n"); return 2; }
        cmd_app = argv[i];
        cmd_argv = &argv[i];
        cmd_argc = argc - i;
    }

    /* Availability: fail closed if we cannot even make the container. */
    PSID sid = make_appcontainer(profile);
    if (!sid) return 3;

    /* --ro-preauth paths (the shared core) are already reachable via the install-time grant
     * (--grant-install), so the per-run cage deliberately does NOT re-ACL them - that would
     * need WRITE_DAC on core, which the unprivileged app lacks once core is installed
     * read-only. They stay in the child's read scope purely by virtue of that standing grant. */
    (void)pre;
    (void)n_pre;

    /* Grant the scoped paths to the container SID. Read-only paths get read+execute;
     * writable paths add write. Everything else the user owns stays denied: it carries no
     * ACE for this container. A path that already carries the grant is left untouched
     * (ensure_grant), so only the first run pays the tree-wide ACL rewrite. */
    int failed = 0;
    for (int k = 0; k < n_ro && !failed; k++) {
        int changed = 0;
        if (ensure_grant(ro[k], sid, GENERIC_READ | GENERIC_EXECUTE, &changed)) failed = 1;
        else if (grant_only)
            wprintf(L"grant ok%ls: %ls\n", changed ? L"" : L" (already granted)", ro[k]);
    }
    for (int k = 0; k < n_rw && !failed; k++) {
        int changed = 0;
        /* DELETE + FILE_DELETE_CHILD are NOT in GENERIC_WRITE, and without them the caged
         * child can create files it can never unlink or rename-over - npm's cacache
         * (write tmp -> rename/unlink) dies on the first EPERM.
         * DELETE inherits to files/dirs created under the tree; FILE_DELETE_CHILD on the
         * dirs covers children regardless of their own DACL. Deliberately NOT WRITE_DAC /
         * WRITE_OWNER: the child still cannot widen any ACL. */
        if (ensure_grant(rw[k], sid,
                         GENERIC_READ | GENERIC_WRITE | GENERIC_EXECUTE | DELETE |
                             FILE_DELETE_CHILD,
                         &changed))
            failed = 1;
        else if (grant_only)
            wprintf(L"grant ok%ls: %ls\n", changed ? L"" : L" (already granted)", rw[k]);
    }
    if (failed) { FreeSid(sid); return 4; }
    /* --grant-only: apply the grants above (the core's up-front grant, so a `run` does not
     * pay it mid-turn) and exit without launching. */
    if (grant_only) { FreeSid(sid); return 0; }

    /* --shim: tell it the cage's granted roots (CAGE_SHIM_ROOTS, '|'-separated full paths) and an
     * empty folder in the container's OWN profile folder (CAGE_SHIM_EMPTY - readable by it, no grant
     * needed). A read-only look at an access-denied ANCESTOR of the roots is answered from that empty
     * folder: the empty surroundings Linux / macOS tools already get (esbuild treats an unreadable
     * parent as empty on EACCES but aborts on Windows' ERROR_ACCESS_DENIED). Inherited by the
     * program's environment; it widens nothing. */
    if (g_shim[0]) {
        LPWSTR sid_str = NULL;
        PWSTR ac_dir = NULL;
        if (ConvertSidToStringSidW(sid, &sid_str) &&
            SUCCEEDED(GetAppContainerFolderPath(sid_str, &ac_dir))) {
            wchar_t empty[MAX_PATH * 4];
            swprintf_s(empty, MAX_PATH * 4, L"%ls\\CageEmpty", ac_dir);
            CreateDirectoryW(empty, NULL);
            DWORD attrs = GetFileAttributesW(empty);
            if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY))
                SetEnvironmentVariableW(L"CAGE_SHIM_EMPTY", empty);
        }
        if (ac_dir) CoTaskMemFree(ac_dir);
        if (sid_str) LocalFree(sid_str);
        static wchar_t roots[32768];
        size_t len = 0;
        const wchar_t **lists[3] = {pre, ro, rw};
        int counts[3] = {n_pre, n_ro, n_rw};
        for (int l = 0; l < 3; l++) {
            for (int k = 0; k < counts[l]; k++) {
                wchar_t full[MAX_PATH * 4];
                DWORD n = GetFullPathNameW(lists[l][k], MAX_PATH * 4, full, NULL);
                if (n == 0 || n >= MAX_PATH * 4 || len + n + 2 >= 32768) continue;
                if (len) roots[len++] = L'|';
                wmemcpy(roots + len, full, n);
                len += n;
            }
        }
        roots[len] = L'\0';
        SetEnvironmentVariableW(L"CAGE_SHIM_ROOTS", roots);
    }

    /* Network capabilities. --deny-tcp => none, so the container has zero sockets: the core
     * passes it for every caged launch (the broker's pipe is the way out). Without it, the
     * client capabilities give the tools direct outbound network - only for a manual run of
     * the helper. */
    SID_AND_ATTRIBUTES caps[MAX_CAPS];
    DWORD cap_count = 0;
    BYTE cap_sids[MAX_CAPS][SECURITY_MAX_SID_SIZE];
    if (!deny_tcp) {
        const WELL_KNOWN_SID_TYPE want[] = {WinCapabilityInternetClientSid,
                                            WinCapabilityInternetClientServerSid,
                                            WinCapabilityPrivateNetworkClientServerSid};
        for (int c = 0; c < (int)(sizeof(want) / sizeof(want[0])); c++) {
            DWORD sz = SECURITY_MAX_SID_SIZE;
            if (CreateWellKnownSid(want[c], NULL, (PSID)cap_sids[cap_count], &sz)) {
                caps[cap_count].Sid = (PSID)cap_sids[cap_count];
                caps[cap_count].Attributes = SE_GROUP_ENABLED;
                cap_count++;
            }
        }
    }
    /* --cap-name: the custom capability whose SID the parent folders carry (--grant-ancestors),
     * so this cage - and only cages started with it - may read their attributes. */
    if (cap_name && cap_count < MAX_CAPS && CopySid(SECURITY_MAX_SID_SIZE, (PSID)cap_sids[cap_count], (PSID)cap_custom)) {
        caps[cap_count].Sid = (PSID)cap_sids[cap_count];
        caps[cap_count].Attributes = SE_GROUP_ENABLED;
        cap_count++;
    }

    /* --try-write: launch THIS exe as the caged child in write-probe mode. */
    if (try_write) {
        wchar_t self[MAX_PATH];
        GetModuleFileNameW(NULL, self, MAX_PATH);
        wchar_t cmdline[8192] = {0};
        append_quoted(cmdline, 8192, self);
        append_quoted(cmdline, 8192, L"--__probe-write");
        append_quoted(cmdline, 8192, try_write);
        DWORD code = 0;
        int rc = launch_confined(sid, self, cmdline, caps, cap_count, lpac, &code);
        FreeSid(sid);
        /* The probe returns 0 (ALLOWED) or 5 (DENIED); a crashed probe propagates its
         * nonzero NTSTATUS, which the caller reads as not-allowed - fail-closed. */
        return rc < 0 ? 4 : (int)code;
    }

    /* --try-pipe: prove the AppContainer can open a named pipe granted to its SID (the
     * egress channel). Uses no network capability - it is a pure pipe-reachability test. */
    if (try_pipe) {
        int rc = probe_pipe_server(sid, try_pipe, lpac);
        FreeSid(sid);
        return rc;
    }

    /* --try-bridge: prove the whole relay chain (caged pipe client -> bridge -> loopback
     * TCP echo) with no broker involved. Exit 0 = BRIDGED, 5 = FAILED. */
    if (try_bridge_name) {
        int rc = try_bridge(sid, try_bridge_name, lpac);
        FreeSid(sid);
        return rc;
    }

    /* --pipe-bridge: the long-lived production bridge (runs OUTSIDE any cage; the core
     * spawns it next to the egress broker and points --forward at the broker's port). */
    if (pipe_bridge) {
        int rc = run_pipe_bridge(sid, pipe_bridge, forward_port);
        FreeSid(sid);
        return rc;
    }

    /* Run mode: build the child command line and launch it in the container. */
    static wchar_t cmdline[32768];
    for (int k = 0; k < cmd_argc; k++) append_quoted(cmdline, 32768, cmd_argv[k]);
    DWORD child_code = 0;
    SetConsoleCtrlHandler(ignore_ctrl_c, TRUE);
    /* One kill-on-close job for the program AND its loopback forwarder: closing it (we exit, or
     * the terminal kills us) ends both. */
    HANDLE job = make_kill_job();
    /* --watch-pid ends the program by closing the job: without one it could not. */
    if (!job && g_watch) { warn_err(L"CreateJobObject failed", GetLastError()); FreeSid(sid); return 4; }
    if (loop_proxy || loop_inbound) {
        int frc = start_forwarder(sid, caps, cap_count, lpac, job, loop_proxy ? loop_proxy : L"-",
                                  loop_inbound ? loop_inbound : L"-");
        if (frc) {
            if (job) CloseHandle(job);
            FreeSid(sid);
            return frc;
        }
    }
    /* --desktop: the program's own desktop (make_private_desktop), held until it ends. */
    HDESK desk = NULL;
    static wchar_t desk_name[96];
    if (desktop) {
        desk = make_private_desktop(desktop, sid);
        if (!desk) {
            if (job) CloseHandle(job);
            FreeSid(sid);
            return 4;
        }
        swprintf_s(desk_name, 96, L"WinSta0\\%ls", desktop);
        g_desktop = desk_name;
    }
    PROCESS_INFORMATION pi = {0};
    int rc = spawn_program(sid, cmd_app, cmdline, caps, cap_count, lpac, job, NULL, 0, 1, &pi);
    FreeSid(sid);
    if (rc < 0) {
        if (job) CloseHandle(job);
        if (desk) CloseDesktop(desk);
        fwprintf(stderr, L"sandbox-helper: could not launch %ls\n", cmd_app);
        return 6;
    }
    int ended = wait_program(pi.hProcess, &child_code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    if (job) CloseHandle(job); /* kill-on-close: the forwarder and any survivors */
    if (desk) CloseDesktop(desk);
    if (!ended) return 9; /* the watched process ended: the job took the program down */
    /* Propagate the child's exit code RAW, NTSTATUS crash codes included: returning the
     * (possibly negative) int from wmain reaches ExitProcess as the original DWORD bits,
     * so the core sees the child's true code (e.g. 3221225477 = 0xC0000005) instead of
     * a bogus "could not launch". */
    return (int)child_code;
}
