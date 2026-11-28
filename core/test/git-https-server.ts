// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// A real HTTPS git server for the tests of the linked folder's "Commit and
// push" sign-in: a self-signed certificate (openssl) + `git http-backend` run
// as CGI, behind HTTP Basic auth that only accepts `user:token` - the way
// GitHub / GitLab / Bitbucket take a personal access token over HTTPS. Used by
// the unit tests (linked-git.test.ts) and the end-to-end tests
// (e2e/linked-git-https.spec.ts).
// The git client trusts it through `http.sslCAInfo = <caFile>`.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { Buffer } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

/**
 * openssl on PATH, else (Windows) the one Git for Windows ships in its usr\bin;
 * null = none.
 */
function findOpenssl(): string | null {
  const candidates = ['openssl'];
  if (process.platform === 'win32') {
    for (const base of [
      process.env.ProgramFiles,
      process.env.ProgramW6432,
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'),
    ]) {
      if (base) candidates.push(path.join(base, 'Git', 'usr', 'bin', 'openssl.exe'));
    }
  }
  return candidates.find((c) => spawnSync(c, ['version']).status === 0) ?? null;
}

const OPENSSL_BIN = findOpenssl();
export const OPENSSL = OPENSSL_BIN !== null;

export interface GitHttpsServer {
  /**
   * https://127.0.0.1:<port> - the repositories are <url>/<name under root>
   */
  url: string;
  /**
   * its certificate, for http.sslCAInfo
   */
  caFile: string;
  /**
   * the token it accepts from now on (an expired / revoked one)
   */
  setToken(token: string): void;
  close(): void;
}

export async function httpsGitServer(o: {
  git: string;
  /**
   * GIT_PROJECT_ROOT: the folder holding the bare repositories
   */
  root: string;
  env: NodeJS.ProcessEnv;
  user: string;
  token: string;
}): Promise<GitHttpsServer> {
  const key = path.join(o.root, 'https-key.pem');
  const cert = path.join(o.root, 'https-cert.pem');
  if (!OPENSSL_BIN) throw new Error('no openssl on this machine');
  const gen = spawnSync(
    OPENSSL_BIN,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
    ].concat(['-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1']),
    { encoding: 'utf8' },
  );
  if (gen.status !== 0) throw new Error(`openssl failed: ${gen.stderr}`);
  let want = '';
  const setToken = (token: string) => {
    want = 'Basic ' + Buffer.from(`${o.user}:${token}`).toString('base64');
  };
  setToken(o.token);
  const server = https.createServer(
    { key: fs.readFileSync(key), cert: fs.readFileSync(cert) },
    (req, res) => {
      if (req.headers.authorization !== want) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' });
        res.end();
        return;
      }
      const u = new URL(req.url ?? '/', 'https://127.0.0.1');
      const cgi = spawn(o.git, ['http-backend'], {
        env: {
          ...o.env,
          GIT_PROJECT_ROOT: o.root,
          GIT_HTTP_EXPORT_ALL: '1',
          REMOTE_USER: o.user,
          REMOTE_ADDR: '127.0.0.1',
          REQUEST_METHOD: req.method ?? 'GET',
          PATH_INFO: u.pathname,
          QUERY_STRING: u.search.slice(1),
          CONTENT_TYPE: req.headers['content-type'] ?? '',
          HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] ?? ''),
          GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
        },
      });
      req.pipe(cgi.stdin);
      const chunks: Buffer[] = [];
      cgi.stdout.on('data', (d: Buffer) => chunks.push(d));
      cgi.on('close', () => {
        // CGI output: headers (incl. an optional "Status:"), a blank line, the
        // body.
        const out = Buffer.concat(chunks);
        const sep = out.indexOf('\r\n\r\n');
        let status = 200;
        const headers: Record<string, string> = {};
        for (const line of out.subarray(0, sep).toString('latin1').split('\r\n')) {
          const i = line.indexOf(':');
          const k = line.slice(0, i).trim();
          const v = line.slice(i + 1).trim();
          if (k.toLowerCase() === 'status') status = Number.parseInt(v, 10);
          else if (k) headers[k] = v;
        }
        res.writeHead(status, headers);
        res.end(out.subarray(sep + 4));
      });
    },
  );
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `https://127.0.0.1:${port}`,
    caFile: cert,
    setToken,
    close: () => server.close(),
  };
}
