//==============================================================================
// shortcutKeys.ts - the global shortcuts' keys (Settings > Shortcuts): turning
// a key press into an Electron accelerator ('Control+Alt+num0', what
// electron/global-shortcuts.cjs registers), showing one on screen
// ('Ctrl+Alt+Num 0'), and which keys are allowed alone.
//==============================================================================

/**
 * KeyboardEvent.code -> Electron accelerator key, for the keys that are not a
 * plain letter, digit or F-key.
 */
const CODE_KEYS: Record<string, string> = {
  Space: 'Space',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Tab: 'Tab',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Insert: 'Insert',
  Delete: 'Delete',
  NumpadAdd: 'numadd',
  NumpadSubtract: 'numsub',
  NumpadMultiply: 'nummult',
  NumpadDivide: 'numdiv',
  NumpadDecimal: 'numdec',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
  MediaPlayPause: 'MediaPlayPause',
  MediaStop: 'MediaStop',
  MediaTrackNext: 'MediaNextTrack',
  MediaTrackPrevious: 'MediaPreviousTrack',
};

/**
 * What a key press is made of (a KeyboardEvent fits).
 */
export type KeyPress = Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>;

/**
 * The accelerator for a key press, or null while only modifiers are held (or
 * for a key a shortcut cannot use).
 */
export function accelFor(e: KeyPress): string | null {
  const c = e.code;
  let key: string | null = CODE_KEYS[c] ?? null;
  if (/^Key[A-Z]$/.test(c)) key = c.slice(3);
  else if (/^Digit[0-9]$/.test(c)) key = c.slice(5);
  else if (/^Numpad[0-9]$/.test(c)) key = 'num' + c.slice(6);
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(c)) key = c;
  if (!key) return null;
  const mods = [];
  if (e.ctrlKey) mods.push('Control');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Super');
  return [...mods, key].join('+');
}

/**
 * How an accelerator reads on screen: 'Control+Alt+num0' -> 'Ctrl+Alt+Num 0'
 * ('' stays '').
 */
export function formatAccel(accel: string): string {
  if (!accel) return '';
  return accel
    .split('+')
    .map((k) =>
      k === 'Control'
        ? 'Ctrl'
        : k === 'Super'
          ? 'Meta'
          : /^num/.test(k)
            ? 'Num ' +
              ({ add: '+', sub: '-', mult: '*', div: '/', dec: '.' }[k.slice(3)] ?? k.slice(3))
            : k.replace(/^Media/, 'Media '),
    )
    .join('+');
}

/**
 * A key alone would be taken from every app: it needs a modifier, except the
 * F-keys and the media keys.
 */
export function needsModifier(accel: string): boolean {
  return !accel.includes('+') && !/^(F\d+|Media)/.test(accel);
}
