import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const tokens = readFileSync(resolve(here, '../../design/tokens.css'), 'utf8');
const css = readFileSync(resolve(here, 'nodeviews/DocmostBlocks.css'), 'utf8');
const contextCss = readFileSync(resolve(here, 'EditorContextMenu.css'), 'utf8');

const CALLOUT_KINDS = ['info', 'note', 'success', 'warning', 'danger', 'default'] as const;
const CALLOUT_PARTS = ['bg', 'border', 'icon'] as const;

function themeBlock(theme: 'light' | 'dark'): string {
  const match = new RegExp(`html\\[data-theme='${theme}'\\]\\s*\\{([^}]*)\\}`).exec(tokens);
  if (!match) throw new Error(`missing ${theme} theme block`);
  return match[1];
}

function tokenValue(block: string, name: string): string {
  const match = new RegExp(`--${name}:\\s*([^;]+);`).exec(block);
  if (!match) throw new Error(`missing --${name}`);
  return match[1].trim().toLowerCase();
}

function ruleBody(selector: string): string {
  const escaped = selector
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing CSS rule: ${selector}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

describe('Docmost callout styles', () => {
  it('defines a full callout colour triad for every type in both themes', () => {
    const light = themeBlock('light');
    const dark = themeBlock('dark');
    for (const kind of CALLOUT_KINDS) {
      for (const part of CALLOUT_PARTS) {
        const name = `callout-${kind}-${part}`;
        expect(tokenValue(light, name), `light ${name}`).toMatch(/^#[0-9a-f]{6}$/);
        expect(tokenValue(dark, name), `dark ${name}`).toMatch(/^#[0-9a-f]{6}$/);
        expect(tokenValue(dark, name), `dark ${name} differs`).not.toBe(
          tokenValue(light, name),
        );
      }
    }
    const distinct = new Set(
      CALLOUT_KINDS.filter((kind) => kind !== 'default').map((kind) =>
        tokenValue(light, `callout-${kind}-bg`),
      ),
    );
    expect(distinct.size).toBe(5);
  });

  it('maps each callout kind onto its tokens and lays out an icon + editable body', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    const card = ruleBody('.znote-surface .znote-callout');
    expect(card).toContain('display: flex');
    expect(card).toContain('gap: var(--space-3)');
    expect(card).toContain('width: 100%');
    expect(card).toContain('max-inline-size: var(--reading-width)');
    expect(card).toContain('border: var(--border-width) solid var(--callout-border)');
    expect(card).toContain('border-radius: var(--radius-card)');
    expect(card).toContain('background: var(--callout-bg)');
    for (const kind of CALLOUT_KINDS.filter((value) => value !== 'default')) {
      const rule = ruleBody(`.znote-surface .znote-callout[data-callout-kind='${kind}']`);
      expect(rule).toContain(`var(--callout-${kind}-bg)`);
      expect(rule).toContain(`var(--callout-${kind}-border)`);
      expect(rule).toContain(`var(--callout-${kind}-icon)`);
    }
    const icon = ruleBody('.znote-surface .znote-callout-icon');
    expect(icon).toContain('flex: none');
    expect(icon).toContain('color: var(--callout-icon)');
    expect(icon).toContain('cursor: pointer');
    expect(icon).toContain('padding: 0');
    expect(icon).toContain('border: var(--border-width) solid transparent');
    expect(ruleBody('.znote-surface .znote-callout-icon:hover')).toContain(
      'background: var(--color-surface)',
    );
    expect(ruleBody('.znote-surface .znote-callout-icon:focus-visible')).toContain(
      'outline: var(--focus-ring-width) solid var(--color-focus-ring)',
    );
    const content = ruleBody('.znote-surface .znote-callout-content');
    expect(content).toContain('flex: 1 1 auto');
    expect(content).toContain('min-width: 0');
  });

  it('styles the floating type picker with the shared card language and type colours', () => {
    const picker = ruleBody('.znote-callout-picker');
    expect(picker).toContain('position: fixed');
    expect(picker).toContain('z-index: var(--z-overlay)');
    expect(picker).toContain('display: inline-flex');
    expect(picker).toContain('border: var(--border-width) solid var(--color-border)');
    expect(picker).toContain('border-radius: 13px');
    expect(picker).toContain('background: var(--color-surface)');
    expect(picker).toContain('box-shadow: var(--shadow-popover)');
    expect(picker).toContain('padding: 6px');
    expect(picker).toContain('animation: callout-picker-in');
    expect(css).toContain('@keyframes callout-picker-in');

    const option = ruleBody('.znote-callout-picker-option');
    expect(option).toContain('width: 32px');
    expect(option).toContain('height: 32px');
    expect(option).toContain('border-radius: 8px');
    const active = ruleBody(
      ".znote-callout-picker-option.active,\n.znote-callout-picker-option[aria-checked='true']",
    );
    expect(active).toContain('background: var(--color-accent-soft)');
    expect(ruleBody('.znote-callout-picker-option:focus-visible')).toContain(
      'outline: var(--focus-ring-width) solid var(--color-focus-ring)',
    );
    for (const kind of CALLOUT_KINDS) {
      expect(
        ruleBody(`.znote-callout-picker-option[data-callout-type='${kind}']`),
      ).toContain(`var(--callout-${kind}-icon)`);
    }
    expect(css).toMatch(/prefers-reduced-motion[\s\S]*\.znote-callout-picker\s*\{\s*animation:\s*none/);

    for (const kind of CALLOUT_KINDS) {
      const pattern = new RegExp(
        `\\.znote-context-menu-item\\.callout-option\\[data-callout-type='${kind}'\\]\\s+\\.znote-context-menu-icon\\s*\\{[^}]*var\\(--callout-${kind}-icon\\)`,
      );
      expect(contextCss).toMatch(pattern);
    }
  });
});

describe('Docmost toggle/details styles', () => {
  it('styles a card with an arrow button, hides collapsed body and animates open', () => {
    const card = ruleBody('.znote-surface .znote-details');
    expect(card).toContain('position: relative');
    expect(card).toContain('border: var(--border-width) solid var(--color-border)');
    expect(card).toContain('border-radius: var(--radius-card)');
    expect(card).toContain('background: var(--color-surface)');

    const toggle = ruleBody('.znote-surface .znote-details-toggle');
    expect(toggle).toContain('position: absolute');
    expect(toggle).toContain('width: 24px');
    expect(toggle).toContain('height: 24px');
    expect(toggle).toContain('border-radius: var(--radius-sm)');
    expect(toggle).toContain('cursor: pointer');
    expect(ruleBody('.znote-surface .znote-details-toggle:hover')).toContain(
      'background: var(--color-accent-soft)',
    );
    expect(ruleBody('.znote-surface .znote-details-toggle:focus-visible')).toContain(
      'outline: var(--focus-ring-width) solid var(--color-focus-ring)',
    );

    const rotated = ruleBody(
      ".znote-surface .znote-details[data-open='true'] .znote-details-toggle svg",
    );
    expect(rotated).toContain('transform: rotate(90deg)');

    const summary = ruleBody('.znote-surface .znote-details-summary');
    expect(summary).toContain('padding: 9px 12px 8px 44px');
    const hidden = ruleBody(
      ".znote-surface .znote-details:not([data-open='true']) .znote-details-content",
    );
    expect(hidden).toContain('display: none');
    const open = ruleBody(
      ".znote-surface .znote-details[data-open='true'] .znote-details-content",
    );
    expect(open).toContain('animation: znote-details-in 180ms');
    expect(css).toContain('@keyframes znote-details-in');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toMatch(/prefers-reduced-motion[\s\S]*animation: none/);
  });
});
