// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// kit-envelope.mjs - the appended `.tweakable/kit.json` envelope trailer for a
// Windows Kit `.exe`.
//
// A Windows Kit download is a native NSIS `.exe` (starts with `MZ`), which can
// never be gunzipped the way a Linux `.tar.gz` bundle is. So the website's
// release check (kitReleaseInspector, `npm run releases:sync`) cannot read a
// `.tweakable/kit.json` out of it the tar way. To keep the SAME "is this our
// Kit, for this os/arch?" check, the Windows build APPENDS the same kit.json as
// an uncompressed trailer, framed by a fixed magic so the inspector can find it
// by scanning the tail (NOT a fixed EOF offset - a real Authenticode `signtool`
// later appends a PE cert table AFTER this trailer).
//
//   [MAGIC 16B] [uint32LE jsonLen] [kit.json UTF-8]
//   [uint32LE jsonLen] [MAGIC 16B]
//==============================================================================

import fs from 'node:fs';

/**
 * The fixed 16-byte format magic: raw bytes of the UUID
 * 3a771dab-7adc-4fcc-a827-22532f188c4e.
 *
 * MUST stay byte-identical to the website inspector's KIT_ENVELOPE_MAGIC
 * (kitReleaseInspector). A 16-byte UUID is astronomically unlikely to
 * collide with the megabytes of Chromium / NSIS bytes already in the `.exe`.
 */
export const KIT_ENVELOPE_MAGIC = Buffer.from('3a771dab7adc4fcca82722532f188c4e', 'hex');

/**
 * Build the framed trailer bytes for a kit.json object.
 */
export function buildEnvelopeTrailer(kitJson) {
  const json = Buffer.from(JSON.stringify(kitJson), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(json.length, 0);
  return Buffer.concat([KIT_ENVELOPE_MAGIC, len, json, len, KIT_ENVELOPE_MAGIC]);
}

/**
 * True if a file already carries an envelope trailer (so a finalize
 * step can be idempotent and never double-append).
 */
export function hasEnvelopeTrailer(filePath) {
  const bytes = fs.readFileSync(filePath);
  return bytes.lastIndexOf(KIT_ENVELOPE_MAGIC) >= 0;
}

/**
 * Append the framed kit.json trailer to a file, returning the number
 * of bytes appended.
 *
 * Retried on a TRANSIENT lock: on Windows a scanner can hold the fresh
 * `.exe` for a moment (seen once: EBUSY right after electron-builder;
 * re-running the step worked). Each retry first trims back anything a
 * failed attempt appended, so the trailer never lands twice. Any other
 * error, or a lock that outlasts the attempts, is thrown. `append` /
 * `sleep` are seams for the unit test.
 */
const LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

export function appendEnvelopeTrailer(
  filePath,
  kitJson,
  {
    attempts = 8,
    delayMs = 500,
    append = fs.appendFileSync,
    sleep = sleepSync,
    log = console.warn,
  } = {},
) {
  const trailer = buildEnvelopeTrailer(kitJson);
  const sizeBefore = fs.statSync(filePath).size;
  for (let attempt = 1; ; attempt++) {
    try {
      append(filePath, trailer);
      return trailer.length;
    } catch (err) {
      if (!LOCK_CODES.has(err?.code) || attempt >= attempts) throw err;
      log(
        `[kit-envelope] ${err.code} appending the trailer (attempt ${attempt}/${attempts}), retrying`,
      );
      sleep(delayMs * attempt);
      try {
        if (fs.statSync(filePath).size !== sizeBefore) fs.truncateSync(filePath, sizeBefore);
      } catch {
        /* still locked: the next attempt reports it */
      }
    }
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
