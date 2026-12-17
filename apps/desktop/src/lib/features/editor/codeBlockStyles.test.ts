import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const tokens = readFileSync(resolve(here, '../../design/tokens.css'), 'utf8');
const css = readFileSync(resolve(here, 'nodeviews/CodeBlock.css'), 'utf8');

const SYNTAX_TOKENS = [
  'keyword',
  'string',
  'number',
  'comment',
  'function',
  'type',
  'attr',
  'tag',
  'builtin',
  'meta',
  'operator',
  'punctuation',
  'variable',
  'regexp',
  'deleted',
  'added',
] as const;

function themeBlock(theme: 'light' | 'dark'): string {
  const match = new RegExp(`html\\[data-theme='${theme}'\\]\\s*\\{([^}]*)\\}`).exec(tokens);
  if (!match) throw new Error(`missing ${theme} theme block`);
  return match[1];
}

function tokenValue(block: string, name: string): string {
  const match = new RegExp(`--code-syntax-${name}:\\s*([^;]+);`).exec(block);
  if (!match) throw new Error(`missing --code-syntax-${name}`);
  return match[1].trim().toLowerCase();
}

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing CSS rule: ${selector}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

describe('code block syntax colours', () => {
  it('defines every syntax colour token for both light and dark themes', () => {
    const light = themeBlock('light');
    const dark = themeBlock('dark');
    for (const name of SYNTAX_TOKENS) {
      expect(tokenValue(light, name), `light ${name}`).toMatch(/^#[0-9a-f]{6}$/);
      expect(tokenValue(dark, name), `dark ${name}`).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it('uses different colours for different token roles and switches them per theme', () => {
    const light = themeBlock('light');
    const dark = themeBlock('dark');
    const lightRoles = ['keyword', 'string', 'number', 'comment', 'function', 'type', 'attr', 'tag'];
    const distinctLight = new Set(lightRoles.map((name) => tokenValue(light, name)));
    expect(distinctLight.size).toBe(lightRoles.length);
    for (const name of ['keyword', 'string', 'number', 'comment', 'function', 'type', 'attr', 'tag']) {
      expect(tokenValue(dark, name), `${name} differs between themes`).not.toBe(
        tokenValue(light, name),
      );
    }
  });

  it('maps highlight.js token classes to the syntax colour tokens', () => {
    expect(ruleBody('.znote-code-content .hljs-keyword,\n.znote-code-content .hljs-doctag,\n.znote-code-content .hljs-literal,\n.znote-code-content .hljs-template-tag')).toContain(
      'var(--code-syntax-keyword)',
    );
    expect(ruleBody('.znote-code-content .hljs-string,\n.znote-code-content .hljs-template-string,\n.znote-code-content .hljs-char')).toContain(
      'var(--code-syntax-string)',
    );
    expect(ruleBody('.znote-code-content .hljs-number,\n.znote-code-content .hljs-symbol,\n.znote-code-content .hljs-bullet')).toContain(
      'var(--code-syntax-number)',
    );
    expect(ruleBody('.znote-code-content .hljs-comment,\n.znote-code-content .hljs-quote')).toContain(
      'var(--code-syntax-comment)',
    );
    expect(ruleBody('.znote-code-content .hljs-title,\n.znote-code-content .hljs-function')).toContain(
      'var(--code-syntax-function)',
    );
    expect(ruleBody('.znote-code-content .hljs-title.class_,\n.znote-code-content .hljs-title.class,\n.znote-code-content .hljs-type,\n.znote-code-content .hljs-class')).toContain(
      'var(--code-syntax-type)',
    );
    expect(ruleBody('.znote-code-content .hljs-attr,\n.znote-code-content .hljs-attribute,\n.znote-code-content .hljs-property,\n.znote-code-content .hljs-params')).toContain(
      'var(--code-syntax-attr)',
    );
    expect(ruleBody('.znote-code-content .hljs-name,\n.znote-code-content .hljs-selector-tag,\n.znote-code-content .hljs-selector-class,\n.znote-code-content .hljs-selector-id')).toContain(
      'var(--code-syntax-tag)',
    );
    expect(ruleBody('.znote-code-content .hljs-built_in,\n.znote-code-content .hljs-builtin-name')).toContain(
      'var(--code-syntax-builtin)',
    );
    expect(ruleBody('.znote-code-content .hljs-meta,\n.znote-code-content .hljs-meta .hljs-keyword')).toContain(
      'var(--code-syntax-meta)',
    );
    expect(ruleBody('.znote-code-content .hljs-regexp')).toContain('var(--code-syntax-regexp)');
    expect(ruleBody('.znote-code-content .hljs-deletion')).toContain(
      'var(--code-syntax-deleted)',
    );
    expect(ruleBody('.znote-code-content .hljs-addition')).toContain(
      'var(--code-syntax-added)',
    );
  });
});

describe('code block card layout contract', () => {
  it('keeps card chrome, header and scrollable code area on design tokens', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    const card = ruleBody('.znote-surface .znote-code-block');
    expect(card).toContain('border: var(--border-width) solid var(--color-border)');
    expect(card).toContain('border-radius: var(--radius-card)');
    expect(card).toContain('margin: 0 0 var(--space-3)');
    expect(card).toContain('min-width: 0');

    const header = ruleBody('.znote-code-header');
    expect(header).toContain('background: var(--color-surface-muted)');
    expect(header).toContain('border-bottom: var(--border-width) solid var(--color-border)');
    expect(header).toContain('justify-content: space-between');
    expect(header).toContain('min-width: 0');

    const pre = ruleBody('.znote-surface .znote-code-block pre.znote-code-pre');
    expect(pre).toContain('overflow-x: auto');
    expect(pre).toContain('white-space: pre');
    expect(pre).toContain('padding: var(--space-3) var(--space-4)');
    expect(pre).toContain('margin: 0');
    expect(pre).toContain('border: 0');

    const content = ruleBody('.znote-surface .znote-code-block .znote-code-content');
    expect(content).toContain('white-space: pre');
    expect(content).toContain('overflow-wrap: normal');
    expect(content).toContain('font-family: inherit');

    const lang = ruleBody('.znote-code-lang');
    expect(lang).toContain('flex: 0 1 auto');
    expect(lang).toContain('min-width: 0');
    const label = ruleBody('.znote-code-lang-label');
    expect(label).toContain('text-overflow: ellipsis');
    expect(label).toContain('white-space: nowrap');
  });

  it('renders the language menu as a fixed, bounded, animated popover', () => {
    const menu = ruleBody('.znote-code-lang-menu');
    expect(menu).toContain('position: fixed');
    expect(menu).toContain('z-index: var(--z-overlay)');
    expect(menu).toContain('width: min(260px, calc(100vw - 16px))');
    expect(menu).toContain('max-height: min(340px, calc(100vh - 16px))');
    expect(menu).toContain('background: var(--color-surface)');
    expect(menu).toContain('box-shadow: var(--shadow-popover)');
    expect(ruleBody('.znote-code-lang-options')).toContain('overflow-y: auto');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toMatch(/\.znote-code-lang-menu\s*\{\s*animation:\s*none;/);
  });
});
