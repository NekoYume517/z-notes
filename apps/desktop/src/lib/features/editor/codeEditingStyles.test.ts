import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, 'CodeEditing.css'), 'utf8');
const editor = readFileSync(resolve(here, 'Editor.tsx'), 'utf8');

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing CSS rule: ${selector}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

describe('code completion popup contract', () => {
  it('is fixed, viewport-bounded and built on design tokens', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    const popup = ruleBody('.znote-code-complete');
    expect(popup).toContain('position: fixed');
    expect(popup).toContain('z-index: var(--z-overlay)');
    expect(popup).toContain('width: min(260px, calc(100vw - 16px))');
    expect(popup).toContain('max-height: min(280px, calc(100vh - 16px))');
    expect(popup).toContain('background: var(--color-surface)');
    expect(popup).toContain('box-shadow: var(--shadow-popover)');
    expect(ruleBody('.znote-code-complete-list')).toContain('overflow-y: auto');
    expect(ruleBody('.znote-code-complete-option.active')).toContain(
      'background: var(--color-surface-muted)',
    );
    expect(ruleBody('.znote-code-complete-label')).toContain('font-family: var(--font-mono)');
    expect(ruleBody('.znote-code-complete-hint')).toContain('border-top');
  });

  it('disables motion when the user prefers reduced motion', () => {
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toMatch(/\.znote-code-complete\s*\{\s*animation:\s*none;/);
  });

  it('registers the code editing plugin before the keyboard maps', () => {
    const highlight = editor.indexOf('codeHighlightPlugin,');
    const editing = editor.indexOf('codeEditingPlugin,');
    const keymap = editor.indexOf('keymap(');
    expect(highlight).toBeGreaterThan(-1);
    expect(editing).toBeGreaterThan(highlight);
    expect(keymap).toBeGreaterThan(editing);
  });
});
