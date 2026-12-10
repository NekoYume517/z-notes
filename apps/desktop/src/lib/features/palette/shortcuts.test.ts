import { describe, expect, it } from 'vitest';

import { paletteShortcut, paletteShortcutLabel } from './shortcuts';

describe('paletteShortcut', () => {
  it('opens the command list on Ctrl+Shift+P', () => {
    expect(
      paletteShortcut({ ctrlKey: true, shiftKey: true, code: 'KeyP', key: 'P' }),
    ).toBe('commands');
  });

  it('opens the quick switcher on Ctrl+P', () => {
    expect(paletteShortcut({ ctrlKey: true, code: 'KeyP', key: 'p' })).toBe('notes');
  });

  it('accepts Cmd on macOS and falls back to the key value', () => {
    expect(paletteShortcut({ metaKey: true, shiftKey: true, key: 'P' })).toBe('commands');
    expect(paletteShortcut({ metaKey: true, key: 'p' })).toBe('notes');
  });

  it('ignores other modifiers, other keys and auto-repeat', () => {
    expect(paletteShortcut({ ctrlKey: true, altKey: true, code: 'KeyP' })).toBeNull();
    expect(paletteShortcut({ ctrlKey: true, code: 'KeyL', key: 'l' })).toBeNull();
    expect(paletteShortcut({ code: 'KeyP', key: 'p' })).toBeNull();
    expect(
      paletteShortcut({ ctrlKey: true, code: 'KeyP', key: 'p', repeat: true }),
    ).toBeNull();
  });

  it('labels each mode for the palette header', () => {
    expect(paletteShortcutLabel('commands')).toBe('Ctrl+Shift+P');
    expect(paletteShortcutLabel('notes')).toBe('Ctrl+P');
  });
});