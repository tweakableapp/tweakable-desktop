// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

/*
 * open-with-launcher.c - the per-app launcher Windows "Open with" runs.
 *
 * Why it exists: Windows' "Open with" list (and "Always use this app") names an app by a ProgID whose
 * `shell\open\command` runs an executable - and it MERGES every ProgID whose command runs the same
 * executable path into ONE entry (three apps pointing at the shared core exe show as one; the same exe
 * reached through another path shows as its own entry). Every app of a Kit runs on the one shared core
 * exe, so each app gets its OWN copy of this tiny launcher, at its own path (src/open-with-win.ts copies
 * and registers it), and its ProgID's command is:
 *
 *     "<this launcher copy>" "<core exe>" --app=<appSlug> "%1"
 *
 * The launcher starts the rest of its command line, unchanged: the first argument is the program to run,
 * everything after it is passed exactly as Explorer quoted it. It knows nothing about apps or files - the
 * core does all of that (open-files.ts). It never waits for the core: it exits as soon as the core started.
 *
 * Built as a GUI program (no console window flashes) with a static CRT; see BUILD.md.
 */

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <strsafe.h>

/* Exit codes (only seen in a log - the user sees the message box). */
#define EXIT_OK 0
#define EXIT_USAGE 2
#define EXIT_NO_PROGRAM 3
#define EXIT_LAUNCH_FAILED 4

static int is_french(void) {
  return PRIMARYLANGID(GetUserDefaultUILanguage()) == LANG_FRENCH;
}

/* A launch failure the user caused by clicking a file: say so (a silent no-op looks like a hang). */
static void report(const wchar_t *program, int missing) {
  wchar_t text[1600];
  const wchar_t *what;
  if (is_french()) {
    what = missing
               ? L"Impossible de démarrer cette application : le programme qui l'exécute est "
                 L"introuvable. Réinstallez le Kit Tweakable avec lequel elle a été installée, "
                 L"puis réessayez."
               : L"Impossible de démarrer cette application.";
  } else {
    what = missing ? L"This app could not be started: the program that runs it was not found. Reinstall "
                     L"the Tweakable Kit it was installed with, then try again."
                   : L"This app could not be started.";
  }
  /* Truncated (never overflowed) if the path is absurdly long. */
  StringCchPrintfW(text, ARRAYSIZE(text), L"%s\n\n%s", what, program ? program : L"");
  MessageBoxW(NULL, text, L"Tweakable", MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, PWSTR args, int show) {
  UNREFERENCED_PARAMETER(instance);
  UNREFERENCED_PARAMETER(previous);
  UNREFERENCED_PARAMETER(show);

  /* `args` is this launcher's command line WITHOUT its own program name (the CRT strips it by the same
   * rules Windows uses to split argv[0]); leading blanks are already skipped. */
  while (*args == L' ' || *args == L'\t') args++;
  if (!*args) return EXIT_USAGE; /* run by hand with nothing to start */

  /* The program to run = the first argument, split like an argv[0] (quotes delimit, no escapes) - exactly
   * how CreateProcess itself would read it, but passed explicitly so no search path is ever involved. */
  int argc = 0;
  wchar_t **argv = CommandLineToArgvW(args, &argc);
  if (!argv || argc < 1 || !argv[0][0]) return EXIT_USAGE;
  const wchar_t *program = argv[0];
  DWORD attrs = GetFileAttributesW(program);
  if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & FILE_ATTRIBUTE_DIRECTORY)) {
    report(program, 1);
    return EXIT_NO_PROGRAM;
  }

  /* CreateProcessW may write into its command-line buffer: hand it a private copy. The child sees the same
   * command line it would have had if Explorer had started it directly (its own path first, then the args). */
  size_t len = lstrlenW(args);
  wchar_t *command = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (len + 1) * sizeof(wchar_t));
  if (!command) return EXIT_LAUNCH_FAILED;
  lstrcpyW(command, args);

  STARTUPINFOW si;
  PROCESS_INFORMATION pi;
  ZeroMemory(&si, sizeof si);
  si.cb = sizeof si;
  ZeroMemory(&pi, sizeof pi);
  if (!CreateProcessW(program, command, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi)) {
    report(program, 0);
    return EXIT_LAUNCH_FAILED;
  }
  /* Explorer started THIS process from a click, so it may take the foreground - a right the core it starts
   * would not get (Windows' foreground lock). Pass it on, so the app's window (or, for a copy already
   * running, the core that hands the files over) can come to the front. */
  AllowSetForegroundWindow(pi.dwProcessId);
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  return EXIT_OK;
}
