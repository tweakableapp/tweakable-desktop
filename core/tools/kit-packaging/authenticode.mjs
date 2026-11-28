// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// authenticode.mjs - Windows Authenticode signing for the Windows Kit build,
// shared by the two places that sign:
//
//   - win-sign-hook.mjs, electron-builder's sign hook: every program and
//     library INSIDE the installer (the core's .exe, Electron's DLLs, the
//     bundled native/ programs, node-pty, the NSIS uninstaller);
//   - finalize-windows-kit.mjs step 2: the installer itself, after the
//     envelope trailer.
//
// Nothing here runs unless a signing setup is configured in the environment
// (authenticodeConfig): with none, both callers leave every file untouched.
//
// Three setups, picked by which variables are set:
//
//   azure     Azure Artifact Signing (the certificate never leaves
//             Microsoft; signtool talks to it through Microsoft's dlib).
//               TWEAKABLE_WIN_AZURE_ENDPOINT  the account's region endpoint
//                 (e.g. https://eus.codesigning.azure.net)
//               TWEAKABLE_WIN_AZURE_ACCOUNT   the Artifact Signing account
//               TWEAKABLE_WIN_AZURE_PROFILE   its certificate profile
//               TWEAKABLE_WIN_AZURE_DLIB      the dlib's path
//                 (the x64 Azure.CodeSigning.Dlib.dll: signtool is x64)
//             Sign-in: `az login` first (Azure CLI); the dlib uses ONLY that
//             credential (azureMetadata), so no secret is stored anywhere.
//   certFile  a CA-issued certificate file:
//               TWEAKABLE_WIN_CERT_FILE, TWEAKABLE_WIN_CERT_PASSWORD (opt.)
//   subject   a certificate in the Windows store, by subject name:
//               TWEAKABLE_WIN_CERT_SUBJECT
//
// Common: TWEAKABLE_WIN_TIMESTAMP_URL (an RFC 3161 server, so a signature
// outlives its certificate; azure defaults to Microsoft's, the other two
// require it) and TWEAKABLE_WIN_SIGNTOOL (signtool.exe; default = the newest
// x64 one under the Windows SDK, else `signtool` on PATH).
//
// NB: the certFile password goes on signtool's command line; prefer azure or
// a store subject name.
//==============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Microsoft's RFC 3161 timestamp server for Artifact Signing certificates
 * (which are valid for 3 days only, so the timestamp is what keeps a signature
 * valid afterwards).
 */
export const AZURE_TIMESTAMP_URL = 'http://timestamp.acs.microsoft.com';

/**
 * Every credential the Artifact Signing dlib would try (Azure.Identity
 * DefaultAzureCredential) except AzureCliCredential: signing uses the
 * `az login` session only - no credential prompt opens per file, and no slow
 * probe of a managed identity the build machine does not have.
 */
export const AZURE_EXCLUDED_CREDENTIALS = [
  'EnvironmentCredential',
  'WorkloadIdentityCredential',
  'ManagedIdentityCredential',
  'SharedTokenCacheCredential',
  'VisualStudioCredential',
  'VisualStudioCodeCredential',
  'AzurePowerShellCredential',
  'AzureDeveloperCliCredential',
  'InteractiveBrowserCredential',
];

const AZURE_VARS = [
  'TWEAKABLE_WIN_AZURE_ENDPOINT',
  'TWEAKABLE_WIN_AZURE_ACCOUNT',
  'TWEAKABLE_WIN_AZURE_PROFILE',
  'TWEAKABLE_WIN_AZURE_DLIB',
];

/**
 * The signing setup the environment describes, or null when none is
 * configured (an unsigned build). Throws when it is half-configured or names
 * two setups at once, so a release never falls back to "unsigned" by mistake.
 * `findSigntool` is a seam for the unit test.
 */
export function authenticodeConfig(env = process.env, { findSigntool = defaultSigntool } = {}) {
  const azureSet = AZURE_VARS.filter((v) => env[v]);
  const certFile = env.TWEAKABLE_WIN_CERT_FILE;
  const subject = env.TWEAKABLE_WIN_CERT_SUBJECT;
  const setups = [azureSet.length > 0 && 'azure', certFile && 'certFile', subject && 'subject'];
  const named = setups.filter(Boolean);
  if (named.length === 0) return null;
  if (named.length > 1) {
    throw new Error(
      `Authenticode: more than one signing setup is configured (${named.join(' + ')}) - keep one`,
    );
  }

  const signtool = env.TWEAKABLE_WIN_SIGNTOOL || findSigntool(env);
  if (named[0] === 'azure') {
    const missing = AZURE_VARS.filter((v) => !env[v]);
    if (missing.length) {
      throw new Error(`Authenticode (Azure Artifact Signing): ${missing.join(', ')} not set`);
    }
    return {
      mode: 'azure',
      endpoint: env.TWEAKABLE_WIN_AZURE_ENDPOINT,
      account: env.TWEAKABLE_WIN_AZURE_ACCOUNT,
      profile: env.TWEAKABLE_WIN_AZURE_PROFILE,
      dlib: env.TWEAKABLE_WIN_AZURE_DLIB,
      timestampUrl: env.TWEAKABLE_WIN_TIMESTAMP_URL || AZURE_TIMESTAMP_URL,
      signtool,
    };
  }

  const timestampUrl = env.TWEAKABLE_WIN_TIMESTAMP_URL;
  if (!timestampUrl) {
    throw new Error(
      'Authenticode: TWEAKABLE_WIN_TIMESTAMP_URL is required with a certificate file or subject\n' +
        '(an RFC 3161 timestamp, so the signature outlives the certificate)',
    );
  }
  if (named[0] === 'certFile') {
    return {
      mode: 'certFile',
      certFile,
      password: env.TWEAKABLE_WIN_CERT_PASSWORD || null,
      timestampUrl,
      signtool,
    };
  }
  return { mode: 'subject', subject, timestampUrl, signtool };
}

/**
 * A one-line description of a setup for the build log (never the password).
 */
export function describeConfig(config) {
  if (config.mode === 'azure') {
    return `Azure Artifact Signing (account ${config.account}, profile ${config.profile})`;
  }
  if (config.mode === 'certFile') return `certificate file ${path.basename(config.certFile)}`;
  return `certificate store subject "${config.subject}"`;
}

/**
 * The newest x64 signtool.exe of the Windows SDK, else plain `signtool` (on
 * PATH). x64 even on an ARM64 machine: Microsoft's Artifact Signing dlib
 * ships for x64 and x86 only, and x64 runs there under emulation.
 */
function defaultSigntool(env) {
  const root = path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Windows Kits');
  const bin = path.join(root, '10', 'bin');
  let versions;
  try {
    versions = fs.readdirSync(bin).filter((d) => /^\d+(\.\d+)+$/.test(d));
  } catch {
    return 'signtool';
  }
  versions.sort(compareVersions).reverse();
  for (const v of versions) {
    const exe = path.join(bin, v, 'x64', 'signtool.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return 'signtool';
}

/**
 * Numeric dotted-version order ("10.0.9" < "10.0.22621.0").
 */
export function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/**
 * The metadata.json the Artifact Signing dlib reads (/dmdf): which account
 * and certificate profile to sign with, and the credentials it must NOT try.
 * Nothing secret.
 */
export function azureMetadata(config) {
  return {
    Endpoint: config.endpoint,
    CodeSigningAccountName: config.account,
    CertificateProfileName: config.profile,
    ExcludeCredentials: AZURE_EXCLUDED_CREDENTIALS,
  };
}

/**
 * signtool's arguments to sign `file` (SHA-256 file digest, RFC 3161 SHA-256
 * timestamp). `metadataFile` = the written azureMetadata, azure only.
 */
export function signtoolSignArgs(config, file, metadataFile = null) {
  const args = ['sign', '/fd', 'sha256', '/tr', config.timestampUrl, '/td', 'sha256'];
  if (config.mode === 'azure') {
    if (!metadataFile) throw new Error('signtoolSignArgs: azure needs the metadata file');
    args.push('/dlib', config.dlib, '/dmdf', metadataFile);
  } else if (config.mode === 'certFile') {
    args.push('/f', config.certFile);
    if (config.password) args.push('/p', config.password);
  } else {
    args.push('/n', config.subject);
  }
  args.push(file);
  return args;
}

/**
 * True when a PE file (.exe / .dll / .node) carries an Authenticode
 * certificate table (data directory 4, the "security" entry, non-empty). A
 * table says the file WAS signed; signtool verify tells whether it still
 * holds. False for anything that is not a PE file.
 */
export function hasCertificateTable(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    if (n < 0x40 || head.toString('latin1', 0, 2) !== 'MZ') return false;
    const pe = head.readUInt32LE(0x3c);
    const hdr = Buffer.alloc(24 + 240);
    const m = fs.readSync(fd, hdr, 0, hdr.length, pe);
    if (m < 24 + 2 || hdr.toString('latin1', 0, 4) !== 'PE\0\0') return false;
    const magic = hdr.readUInt16LE(24);
    const dirs = 24 + (magic === 0x20b ? 112 : magic === 0x10b ? 96 : -1);
    if (dirs < 24 || m < dirs + 5 * 8) return false;
    const securitySize = hdr.readUInt32LE(dirs + 4 * 8 + 4);
    return securitySize > 0;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Runs a program, stdio shown in the build log; throws when it fails. The
 * default `run` of the signing helpers below (a seam for the unit test).
 */
function runInherit(cmd, args) {
  execFileSync(cmd, args, { stdio: 'inherit', windowsHide: true });
}

/**
 * Runs a program quietly; true when it exits 0.
 */
function runQuiet(cmd, args) {
  try {
    execFileSync(cmd, args, { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * True when `file` already carries a signature Windows accepts (a certificate
 * table that `signtool verify /pa` validates): e.g. the official node.exe,
 * signed by the Node.js project - kept as it is rather than re-signed under
 * our name. A table that fails that check (the bytes were edited after
 * signing) does not count.
 */
export function hasValidSignature(config, file, { verify = runQuiet } = {}) {
  if (!hasCertificateTable(file)) return false;
  return verify(config.signtool, ['verify', '/pa', '/q', file]);
}

/**
 * Signs `file` with `config`, then verifies it (fail-closed: throws when
 * either step fails). The azure metadata.json is written to a temp folder
 * once per process.
 */
export function signFile(config, file, { run = runInherit } = {}) {
  const metadataFile = config.mode === 'azure' ? azureMetadataFile(config) : null;
  run(config.signtool, signtoolSignArgs(config, file, metadataFile));
  run(config.signtool, ['verify', '/pa', '/q', file]);
}

/**
 * The written metadata.json per account + profile (one per process).
 */
const metadataFiles = new Map();

function azureMetadataFile(config) {
  const key = `${config.endpoint}|${config.account}|${config.profile}`;
  let file = metadataFiles.get(key);
  if (!file) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-azure-signing-'));
    file = path.join(dir, 'metadata.json');
    fs.writeFileSync(file, JSON.stringify(azureMetadata(config), null, 2));
    metadataFiles.set(key, file);
  }
  return file;
}
