import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const editorCss = readFileSync(resolve(here, '../editor/Editor.css'), 'utf8');
const markdownCss = readFileSync(resolve(here, 'HoverMarkdown.css'), 'utf8');
const linksCss = readFileSync(resolve(here, 'links.css'), 'utf8');

function ruleBody(css: string, selector: string): string {
  const escaped = selector
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing CSS rule: ${selector}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

describe('hover card CSS bounds', () => {
  it('keeps the editor hover layer inside the viewport and scrolls vertically', () => {
    const layer = ruleBody(editorCss, '.znote-link-hover');
    expect(layer).toContain('position: fixed');
    expect(layer).toContain('max-width: min(340px, calc(100vw - 16px))');
    expect(layer).toContain('max-height: min(360px, calc(100vh - 16px))');
    expect(layer).toContain('overflow-x: hidden');
    expect(layer).toContain('overflow-y: auto');
    expect(layer).toContain('overflow-wrap: anywhere');
    expect(layer).toContain('word-break: break-word');
  });

  it('constrains the card and all descendants so text cannot overflow', () => {
    const card = ruleBody(editorCss, '.znote-link-hover .hover-card');
    expect(card).toMatch(/width:\s*min\(340px,\s*calc\(100vw - 16px\)\)/);
    expect(card).toMatch(/box-sizing:\s*border-box/);
    expect(card).toMatch(/max-width:\s*100%/);
    expect(card).toMatch(/min-width:\s*0/);
    expect(card).toMatch(/overflow-x:\s*hidden/);
    expect(card).toMatch(/overflow-wrap:\s*anywhere/);
    expect(card).toMatch(/word-break:\s*break-word/);
    expect(card).toMatch(/white-space:\s*normal/);

    const descendants = ruleBody(editorCss, '.znote-link-hover .hover-card *');
    expect(descendants).toMatch(/box-sizing:\s*border-box/);
    expect(descendants).toMatch(/min-width:\s*0/);
    expect(descendants).toMatch(/max-width:\s*100%/);
    expect(descendants).toMatch(/overflow-wrap:\s*anywhere/);
    expect(descendants).toMatch(/word-break:\s*break-word/);

    const pre = ruleBody(editorCss, '.znote-link-hover .hover-card pre code');
    expect(pre).toMatch(/white-space:\s*pre-wrap/);
    expect(pre).toMatch(/overflow-wrap:\s*anywhere/);
  });

  it('wraps code and tables in the rendered Markdown and uses no hard-coded colors', () => {
    expect(markdownCss).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(markdownCss).not.toMatch(/rgba?\(/i);
    const pre = ruleBody(markdownCss, '.hover-markdown .hover-md-pre');
    expect(pre).toContain('white-space: pre-wrap');
    expect(pre).toContain('overflow-wrap: anywhere');
    expect(pre).toContain('word-break: break-word');
    expect(pre).toContain('max-width: 100%');
    const wrap = ruleBody(markdownCss, '.hover-markdown .hover-md-table-wrap');
    expect(wrap).toContain('max-width: 100%');
    expect(wrap).toContain('overflow-x: auto');
    const base = ruleBody(markdownCss, '.hover-markdown');
    expect(base).toContain('overflow-wrap: anywhere');
    expect(base).toContain('word-break: break-word');
    expect(base).toContain('min-width: 0');
    expect(markdownCss).toContain('var(--color-text)');
    expect(markdownCss).toContain('var(--color-surface-muted)');
    // Headings are compact (13-15px equivalent tokens, never display sizes).
    expect(markdownCss).toContain('.hover-markdown .hover-md-h1');
    expect(markdownCss).not.toContain('--text-2xl');
  });

  it('bounds the backlinks hover preview inside its panel', () => {
    const bodies = [...linksCss.matchAll(/\.backlinks \.hover-card\s*\{([^}]*)\}/g)].map((m) =>
      m[1].replace(/\s+/g, ' ').trim(),
    );
    const combined = bodies.join(' ');
    expect(combined).toContain('max-width: 100%');
    expect(combined).toContain('min-width: 0');
    expect(combined).toContain('overflow-x: hidden');
    expect(combined).toContain('word-break: break-word');
  });
});
