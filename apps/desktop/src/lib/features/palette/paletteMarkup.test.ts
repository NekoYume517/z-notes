import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Markup/a11y contract for the dynamically imported overlay.
 *
 * This Vitest setup resolves `svelte` to the server runtime, so the component
 * cannot be mounted here (the shell test uses the same source-reading
 * approach). The logic itself is covered by paletteLogic / installPalette
 * tests; these assertions pin the structure reviewers rely on.
 */

function readPaletteSource(file: string): string {
  const relativePath = `src/lib/features/palette/${file}`;
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error(`Could not locate ${relativePath}`);
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const SOURCE = readPaletteSource('CommandPalette.svelte');

describe('CommandPalette markup contract', () => {
  it('renders a modal dialog with both palette modes labelled', () => {
    expect(SOURCE).toContain('role="dialog"');
    expect(SOURCE).toContain('aria-modal="true"');
    expect(SOURCE).toContain("mode === 'commands' ? '命令面板' : '快速切换'");
  });

  it('uses the combobox + listbox active-descendant pattern', () => {
    expect(SOURCE).toContain('role="combobox"');
    expect(SOURCE).toContain('aria-expanded="true"');
    expect(SOURCE).toContain('aria-controls={listId}');
    expect(SOURCE).toContain('aria-autocomplete="list"');
    expect(SOURCE).toContain('aria-activedescendant');
    expect(SOURCE).toContain('role="listbox"');
    expect(SOURCE).toContain('role="option"');
    expect(SOURCE).toContain('aria-selected');
  });

  it('handles arrows, Home/End, Enter, Escape and IME composition', () => {
    expect(SOURCE).toContain("event.key === 'ArrowDown'");
    expect(SOURCE).toContain("event.key === 'ArrowUp'");
    expect(SOURCE).toContain("event.key === 'Home'");
    expect(SOURCE).toContain("event.key === 'End'");
    expect(SOURCE).toContain("event.key === 'Enter'");
    expect(SOURCE).toContain("event.key === 'Escape'");
    expect(SOURCE).toContain('if (event.isComposing)');
  });

  it('binds the query to the input and focuses it on mount', () => {
    expect(SOURCE).toContain('bind:value={query}');
    expect(SOURCE).toContain('input?.focus()');
    expect(SOURCE).toContain('onMount');
  });

  it('uses design tokens, a visible focus treatment and reduced motion', () => {
    expect(SOURCE).toContain('var(--color-accent');
    expect(SOURCE).toContain('var(--color-surface');
    expect(SOURCE).toContain('var(--color-border');
    expect(SOURCE).toContain('var(--radius-card');
    expect(SOURCE).toContain(':focus-within');
    expect(SOURCE).toContain('prefers-reduced-motion');
  });

  it('dismisses on backdrop click and shows keyboard hints', () => {
    expect(SOURCE).toContain('event.target === event.currentTarget');
    expect(SOURCE).toContain('Esc 关闭');
  });
});