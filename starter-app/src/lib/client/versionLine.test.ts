//==============================================================================
// Unit test: the titlebar's version line (versionLine.ts) for each setting of
// the two switches of Settings > Appearance, and with versions missing.
//==============================================================================

import { describe, expect, it } from 'vitest';
import { toVersions, versionLine } from './versionLine';

const all = toVersions({ app: '1.0.4', core: '1.0.441', official: '2.4.12' });

describe('versionLine', () => {
  it('shows every version when both switches are on: the app, Tweakable, the base app', () => {
    expect(versionLine(all, true, true, 'Base app')).toBe(
      'v1.0.4 · Tweakable v1.0.441 · Base app v2.4.12',
    );
  });

  it("names the base app in the app's language", () => {
    expect(versionLine(all, true, true, 'App de base')).toBe(
      'v1.0.4 · Tweakable v1.0.441 · App de base v2.4.12',
    );
  });

  it('shows only the app version when the Tweakable versions are off', () => {
    expect(versionLine(all, true, false, 'Base app')).toBe('v1.0.4');
  });

  it('shows only the Tweakable versions when the app version is off', () => {
    expect(versionLine(all, false, true, 'Base app')).toBe('Tweakable v1.0.441 · Base app v2.4.12');
  });

  it('shows nothing when both switches are off', () => {
    expect(versionLine(all, false, false, 'Base app')).toBe('');
  });

  it('leaves out a version not known yet', () => {
    // An app not installed from Tweakable (or the official version not pushed
    // yet) has no base app version.
    expect(versionLine({ ...all, official: '' }, true, true, 'Base app')).toBe(
      'v1.0.4 · Tweakable v1.0.441',
    );
    expect(versionLine({ ...all, app: '' }, true, true, 'Base app')).toBe(
      'Tweakable v1.0.441 · Base app v2.4.12',
    );
  });
});

describe('toVersions', () => {
  it('fills a missing field (or a missing value) with an empty string', () => {
    expect(toVersions(null)).toEqual({ app: '', core: '', official: '' });
    expect(toVersions({ app: '1.0.0', core: undefined })).toEqual({
      app: '1.0.0',
      core: '',
      official: '',
    });
  });
});
