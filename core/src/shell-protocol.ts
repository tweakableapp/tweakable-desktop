// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// shell-protocol.ts - the shell:// protocol: serves the core's own pages (the
// assistant, the license gate, the splash, the choice dialog) from shell/,
// each under a tight content-security-policy. The scheme itself is declared
// privileged in main.ts before the app is ready; registerShellProtocol is
// idempotent, so the normal launch and the install receiver (which opens its
// own dialogs) can both call it.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { protocol } from 'electron';
import { SHELL_DIR } from './kit-identity';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/**
 * A tight content-security-policy for every page the shell protocol serves.
 * Each runs its own bundle and nothing else; no inline script, no eval, no
 * network. Shell IPC is not network, so it is unaffected.
 */
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/**
 * Serve a file from baseDir over a custom protocol. Path-escape is refused so a
 * protocol can never read outside its own directory.
 */
function fileResponse(baseDir: string, reqUrl: string): Response {
  const url = new URL(reqUrl);
  let rel = decodeURIComponent(url.pathname || '/');
  if (rel === '/' || rel === '') rel = '/index.html';
  const fp = path.normalize(path.join(baseDir, rel));
  if (fp !== baseDir && !fp.startsWith(baseDir + path.sep)) {
    return new Response('Forbidden', { status: 403 });
  }
  let data: Buffer;
  try {
    data = fs.readFileSync(fp);
  } catch {
    return new Response('Not found', { status: 404 });
  }
  return new Response(new Uint8Array(data), {
    headers: {
      'content-type': MIME[path.extname(fp)] || 'application/octet-stream',
      'content-security-policy': CSP,
      // Never let the renderer serve a stale app bundle from cache after a
      // rebuild.
      'cache-control': 'no-store',
    },
  });
}

/**
 * Serve shell/ over shell:// (once per process).
 */
export function registerShellProtocol(): void {
  if (protocol.isProtocolHandled('shell')) return;
  protocol.handle('shell', (req) => fileResponse(SHELL_DIR, req.url));
}
