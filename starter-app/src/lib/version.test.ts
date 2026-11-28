//==============================================================================
// Unit test: the app's version is the same in package.json and in its manifest
// tweakable.json (the one the titlebar shows) - a bump must change both.
//==============================================================================

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * The `version` field of a JSON file at the app's root.
 */
function versionOf(file: string): string {
  return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version;
}

describe('app version', () => {
  it('is the same in package.json and tweakable.json', () => {
    expect(versionOf('tweakable.json')).toBe(versionOf('package.json'));
  });
});
