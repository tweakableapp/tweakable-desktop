// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// std-pipes.ts - the Core's own stdout / stderr losing their reader. A dev
// launch may write stdout to its terminal and pipe stderr into a log filter;
// closing that terminal removes both, and the next log line fails (EIO on the
// terminal, EPIPE on the pipe). Node reports that as an 'error' event on the
// stream, and with no listener it becomes an uncaught exception: Electron's
// blocking "A JavaScript error occurred in the main process" dialog. A log line
// nobody can read is not worth a crash, so a closed pipe or terminal is
// ignored; any other stream error is rethrown. An installed Kit started from
// the desktop has neither.
// Electron-free so it unit-tests under node --test.
//==============================================================================

/**
 * EPIPE = the reader closed its end (POSIX, and Windows for an anonymous pipe);
 * EOF = a Windows named pipe closed; EIO = the terminal closed (its window /
 * tab); ERR_STREAM_DESTROYED = a later write to the stream one of those already
 * destroyed.
 */
const CLOSED_PIPE_CODES = new Set(['EPIPE', 'EOF', 'EIO', 'ERR_STREAM_DESTROYED']);

export function isClosedPipeError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && CLOSED_PIPE_CODES.has(code);
}

/**
 * Call once, before anything logs.
 */
export function ignoreClosedStdPipes(
  streams: NodeJS.WritableStream[] = [process.stdout, process.stderr],
): void {
  for (const stream of streams) {
    stream.on('error', (err: unknown) => {
      if (!isClosedPipeError(err)) throw err;
    });
  }
}
