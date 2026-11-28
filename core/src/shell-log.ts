// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// shell-log.ts - the core's diagnostic log: a small in-memory ring (cleared on
// restart, never in the app payload) of the app's builds, restarts, console
// output and load failures, echoed to the core console. Its app lines also
// reach the assistant: mirrored to a file in the agent's scratch
// (app-log-file.ts) for the terminal agents, read from memory by the built-in
// agent's read_app_log tool.
//==============================================================================

import path from 'node:path';
import { createAppLogMirror, APP_LOG_FILENAME, isAppLogSource, formatAppLog } from './app-log-file';
import { session } from './session-state';

interface LogEntry {
  ts: number;
  level: 'info' | 'warn' | 'error';
  source: string;
  message: string;
}
const LOG_MAX = 1000;
export const logRing: LogEntry[] = [];
/**
 * The assistant's copy of the app lines (app-log-file.ts), in the agent's
 * scratch. Set at launch, once runScratchDir exists; until then nothing is
 * mirrored (the first flush writes the ring so far).
 */
let appLogMirror: ReturnType<typeof createAppLogMirror> | null = null;
export const appLogFile = (): string =>
  session.runScratchDir ? path.join(session.runScratchDir, APP_LOG_FILENAME) : '';

export function logShell(level: LogEntry['level'], source: string, message: string): void {
  const entry: LogEntry = { ts: Date.now(), level, source, message: String(message) };
  logRing.push(entry);
  if (logRing.length > LOG_MAX) logRing.splice(0, logRing.length - LOG_MAX);
  if (isAppLogSource(source)) appLogMirror?.schedule();
  // Mirror to the core console, so the ring is observable during development.
  // The app's own stdout lines already carry their `[app]` tag (markers the
  // core parses) - no second one.
  const tag = `[${source}]`;
  const line = entry.message.startsWith(tag) ? entry.message : `${tag} ${entry.message}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

/**
 * Start mirroring the app lines to the assistant's file (once runScratchDir
 * exists), writing the ring so far.
 */
export function startAppLogMirror(): void {
  appLogMirror = createAppLogMirror({
    file: appLogFile(),
    text: () => formatAppLog(logRing),
    // console only: a logShell('app') here would schedule the mirror again.
    onError: (err) =>
      console.warn(`[core] could not write the assistant's app log: ${String(err)}`),
  });
  appLogMirror.flush();
}
