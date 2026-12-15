// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: on KDE, the display KWin calls active, matched to the core's
// displays (kde-active-display.ts).
//==============================================================================

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  dbusStringReply,
  matchDisplay,
  onKde,
  parseKwinScreens,
} from '../src/kde-active-display.ts';

/**
 * KWin's support information, its screens part as KWin 6 writes it (the
 * names, places and scales of a real two-monitor desktop).
 */
const SUPPORT_INFORMATION = `KWin Support Information:
Platform
==========
Name: DRM

Screens
=======
Active screen follows mouse:  yes
Number of Screens: 2

Screen 0:
---------
Name: HDMI-A-1
Enabled: 1
Geometry: 1423,0,1707x960
Scale: 1.5
Refresh Rate: 60000
Adaptive Sync: incapable

Screen 1:
---------
Name: HDMI-A-2
Enabled: 1
Geometry: 0,160,1422x800
Scale: 1.35
Refresh Rate: 60000
Adaptive Sync: incapable

Compositing
===========
Name: should not be read
`;

describe('parseKwinScreens', () => {
  it('reads each output: its name and geometry', () => {
    assert.deepEqual(parseKwinScreens(SUPPORT_INFORMATION), [
      { name: 'HDMI-A-1', x: 1423, y: 0, width: 1707, height: 960 },
      { name: 'HDMI-A-2', x: 0, y: 160, width: 1422, height: 800 },
    ]);
  });

  it('leaves a disabled output out, and reads nothing from nothing', () => {
    const text = SUPPORT_INFORMATION.replace(
      'Name: HDMI-A-2\nEnabled: 1',
      'Name: HDMI-A-2\nEnabled: 0',
    );
    assert.deepEqual(
      parseKwinScreens(text).map((o) => o.name),
      ['HDMI-A-1'],
    );
    assert.deepEqual(parseKwinScreens(''), []);
  });
});

describe('matchDisplay', () => {
  const outputs = parseKwinScreens(SUPPORT_INFORMATION);

  it("finds KWin's active output among Electron's displays by its place", () => {
    // As this app sees them under XWayland: the same layout, scaled.
    const displays = [
      { id: 7, bounds: { x: 0, y: 240, width: 2133, height: 1200 } },
      { id: 9, bounds: { x: 2134, y: 0, width: 2560, height: 1440 } },
    ];
    assert.equal(matchDisplay(outputs, 'HDMI-A-1', displays)?.id, 9);
    assert.equal(matchDisplay(outputs, 'HDMI-A-2', displays)?.id, 7);
  });

  it('matches the same layout unscaled too', () => {
    const displays = [
      { id: 1, bounds: { x: 1423, y: 0, width: 1707, height: 960 } },
      { id: 2, bounds: { x: 0, y: 160, width: 1422, height: 800 } },
    ];
    assert.equal(matchDisplay(outputs, 'HDMI-A-1', displays)?.id, 1);
  });

  it('gives null when it cannot tell (another count, an unknown name)', () => {
    const one = [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }];
    assert.equal(matchDisplay(outputs, 'HDMI-A-1', one), null);
    assert.equal(matchDisplay(outputs, 'DP-3', one), null);
    assert.equal(matchDisplay(outputs, 'HDMI-A-1', []), null);
  });

  it('with a single display, gives it', () => {
    const single = [{ name: 'eDP-1', x: 0, y: 0, width: 1280, height: 800 }];
    const display = { id: 4, bounds: { x: 0, y: 0, width: 2560, height: 1600 } };
    assert.equal(matchDisplay(single, 'eDP-1', [display]), display);
  });
});

describe('dbusStringReply', () => {
  it("reads dbus-send's string answer, over several lines too", () => {
    assert.equal(
      dbusStringReply('method return time=1 sender=:1.2\n   string "HDMI-A-1"\n'),
      'HDMI-A-1',
    );
    assert.equal(dbusStringReply('   string "line one\nline two"\n'), 'line one\nline two');
    assert.equal(dbusStringReply('Error org.freedesktop.DBus.Error.ServiceUnknown'), null);
  });
});

describe('onKde', () => {
  it('only on Linux with a KDE session', () => {
    assert.equal(onKde('linux', { XDG_CURRENT_DESKTOP: 'KDE' }), true);
    assert.equal(onKde('linux', { KDE_FULL_SESSION: 'true' }), false);
    assert.equal(onKde('linux', { XDG_CURRENT_DESKTOP: 'GNOME' }), false);
    assert.equal(onKde('win32', { XDG_CURRENT_DESKTOP: 'KDE' }), false);
  });
});
