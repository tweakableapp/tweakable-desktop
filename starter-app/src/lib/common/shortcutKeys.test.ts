//==============================================================================
// Unit tests for the global shortcuts' keys (shortcutKeys.ts).
//==============================================================================

import { describe, expect, it } from 'vitest';
import { accelFor, formatAccel, needsModifier, type KeyPress } from './shortcutKeys';

const press = (code: string, mods: Partial<KeyPress> = {}): KeyPress => ({
  code,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...mods,
});

describe('accelFor', () => {
  it('names letters, digits, the number pad and F-keys', () => {
    expect(accelFor(press('KeyK', { ctrlKey: true }))).toBe('Control+K');
    expect(accelFor(press('Digit5', { altKey: true }))).toBe('Alt+5');
    expect(accelFor(press('Numpad0', { ctrlKey: true, altKey: true }))).toBe('Control+Alt+num0');
    expect(accelFor(press('F7', { ctrlKey: true, shiftKey: true }))).toBe('Control+Shift+F7');
    expect(accelFor(press('F24'))).toBe('F24');
  });

  it('names the other keys the Electron way, modifiers in a fixed order', () => {
    expect(accelFor(press('Space', { shiftKey: true, ctrlKey: true, altKey: true }))).toBe(
      'Control+Alt+Shift+Space',
    );
    expect(accelFor(press('ArrowLeft', { metaKey: true }))).toBe('Super+Left');
    expect(accelFor(press('NumpadAdd', { ctrlKey: true }))).toBe('Control+numadd');
    expect(accelFor(press('MediaTrackNext'))).toBe('MediaNextTrack');
  });

  it('is null while only modifiers are held, or for a key a shortcut cannot use', () => {
    expect(accelFor(press('ControlLeft', { ctrlKey: true }))).toBeNull();
    expect(accelFor(press('ShiftRight', { shiftKey: true }))).toBeNull();
    expect(accelFor(press('F25'))).toBeNull();
    expect(accelFor(press('IntlBackslash'))).toBeNull();
  });
});

describe('formatAccel', () => {
  it('shows an accelerator the way the keys are labelled', () => {
    expect(formatAccel('Control+Alt+num0')).toBe('Ctrl+Alt+Num 0');
    expect(formatAccel('Control+numadd')).toBe('Ctrl+Num +');
    expect(formatAccel('Super+Left')).toBe('Meta+Left');
    expect(formatAccel('MediaPlayPause')).toBe('Media PlayPause');
    expect(formatAccel('')).toBe('');
  });
});

describe('needsModifier', () => {
  it('refuses a plain key alone, but not an F-key or a media key', () => {
    expect(needsModifier('K')).toBe(true);
    expect(needsModifier('Space')).toBe(true);
    expect(needsModifier('Control+K')).toBe(false);
    expect(needsModifier('F7')).toBe(false);
    expect(needsModifier('MediaStop')).toBe(false);
  });
});
