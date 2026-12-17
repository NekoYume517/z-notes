import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, 'nodeviews/Math.css'), 'utf8');
const mathSource = readFileSync(resolve(here, 'nodeviews/math.ts'), 'utf8');
const optionalSource = readFileSync(resolve(here, 'optional/katex.ts'), 'utf8');

function ruleBody(selector: string): string {
  const escaped = selector
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing CSS rule: ${selector}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

describe('math block and editor styles', () => {
  it('lays out inline/block formula nodes on design tokens with a shared 12px rhythm', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    const block = ruleBody('.znote-surface .znote-math-block');
    expect(block).toContain('margin: 0 0 var(--space-3)');
    expect(block).toContain('border: var(--border-width) solid var(--color-border)');
    expect(block).toContain('border-radius: var(--radius-card)');
    expect(block).toContain('overflow-x: auto');
    expect(block).toContain('cursor: pointer');
    const inline = ruleBody('.znote-surface .znote-math-inline');
    expect(inline).toContain('display: inline-flex');
    expect(inline).toContain('vertical-align: middle');
    expect(inline).toContain('cursor: pointer');
    expect(ruleBody('.znote-surface .znote-math-render.znote-math-error')).toContain(
      'color: var(--color-danger)',
    );
    expect(ruleBody('.znote-surface .znote-math-placeholder')).toContain(
      'color: var(--color-text-subtle)',
    );
  });

  it('styles the fixed math editor and completion popup with shared card tokens', () => {
    const editor = ruleBody('.znote-math-editor');
    expect(editor).toContain('position: fixed');
    expect(editor).toContain('z-index: var(--z-modal)');
    expect(editor).toContain('width: min(420px, calc(100vw - 16px))');
    expect(editor).toContain('border-radius: 13px');
    expect(editor).toContain('background: var(--color-surface)');
    expect(editor).toContain('box-shadow: var(--shadow-lg)');
    const input = ruleBody('.znote-math-editor-input');
    expect(input).toContain('font-family: var(--font-mono)');
    expect(input).toContain('background: var(--color-surface-muted)');
    const preview = ruleBody('.znote-math-editor-preview');
    expect(preview).toContain('border: var(--border-width) solid var(--color-border)');
    expect(preview).toContain('background: var(--color-surface-muted)');
    const popup = ruleBody('.znote-math-completions');
    expect(popup).toContain('position: fixed');
    expect(popup).toContain('z-index: var(--z-modal)');
    expect(popup).toContain('border-radius: 13px');
    expect(popup).toContain('box-shadow: var(--shadow-popover)');
    expect(ruleBody('.znote-math-completion.active')).toContain(
      'background: var(--color-surface-muted)',
    );
    expect(ruleBody('.znote-math-completion-label')).toContain('font-family: var(--font-mono)');
  });

  it('respects reduced motion and keeps KaTeX lazily loaded', () => {
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toMatch(/prefers-reduced-motion[\s\S]*\.znote-math-editor,[\s\S]*animation: none/);
    // Neither the node view nor the optional loader statically imports katex.
    const staticImport = /(^|\n)\s*import\s+[^\n]*from\s+['"]katex(\/[^'"]*)?['"]/;
    expect(mathSource).not.toMatch(staticImport);
    expect(optionalSource).not.toMatch(staticImport);
    expect(mathSource).toContain('katexLoader');
  });
});
