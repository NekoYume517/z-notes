/**
 * Structural contract for `NoteTypeMenu.svelte` (node N36).
 *
 * Pins what a source scan can decide: the menu is a real `menu` of
 * `menuitemradio`s, the whiteboard entry is disabled when blocked, and a lossy
 * switch is confirmed through the shared in-app `Dialog` (never `window.confirm`).
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, 'NoteTypeMenu.svelte'), 'utf8');

describe('NoteTypeMenu', () => {
  it('is an accessible menu of radio options', () => {
    expect(source).toContain('role="menu"');
    expect(source).toContain('role="menuitemradio"');
    expect(source).toContain('aria-checked={option === type}');
    expect(source).toContain('aria-haspopup="menu"');
    expect(source).toContain('aria-expanded={open}');
  });

  it('disables a type the rules block (whiteboard without headings)', () => {
    expect(source).toContain('disabled={!decisionFor(option).allowed}');
    expect(source).toContain('decisionFor');
    expect(source).toContain('planSwitch');
  });

  it('confirms a lossy switch through the shared in-app Dialog', () => {
    expect(source).toContain("import Dialog from '../../components/Dialog.svelte'");
    expect(source).toContain('buildConfirmConfig');
    expect(source).toContain('resolvePromptConfig');
    expect(source).toContain('requiresConfirmation');
    expect(source).toContain('<Dialog');
    expect(source).toContain('onconfirm={() => confirm()}');
    expect(source).toContain('oncancel={() => (pending = null)}');
  });

  it('never falls back to the native confirm/prompt', () => {
    expect(source).not.toContain('window.confirm');
    expect(source).not.toContain('window.prompt');
  });

  it('uses design tokens instead of invented colours', () => {
    const style = source.slice(source.indexOf('<style>'));
    expect(style).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(style).not.toMatch(/\brgba?\(/i);
    expect(style).toContain('var(--color-surface)');
    expect(style).toContain('var(--color-focus-ring)');
    expect(style).toContain('var(--z-popover');
  });
});
