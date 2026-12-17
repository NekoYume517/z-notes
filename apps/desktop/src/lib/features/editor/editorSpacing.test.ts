import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, 'Editor.css'), 'utf8');
const tokens = readFileSync(resolve(here, '../../design/tokens.css'), 'utf8');

function ruleBody(selector: string): string {
  const match = new RegExp(`${selector}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing CSS rule: ${selector}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

function tokenPx(name: string): number {
  const match = new RegExp(`${name}:\\s*(\\d+)px`).exec(tokens);
  if (!match) throw new Error(`missing token: ${name}`);
  return Number(match[1]);
}

describe('editor block rhythm', () => {
  it('gives top-level lists the same bottom spacing as other top-level blocks', () => {
    const blockGap = ruleBody(String.raw`\.znote-surface\s*>\s*\*`);
    expect(blockGap).toContain('margin-block: 0 var(--space-3)');
    const listGap = ruleBody(
      String.raw`\.znote-surface\s*>\s*ul,\s*\.znote-surface\s*>\s*ol`,
    );
    expect(listGap).toContain('margin-block: 0 var(--space-3)');
  });

  it('aligns task checkbox and text with bullet/ordered list content', () => {
    const listRule = ruleBody(String.raw`\.znote-surface\s+ul,\s*\.znote-surface\s+ol`);
    expect(listRule).toContain('padding-left: var(--space-5)');

    const taskList = ruleBody(String.raw`\.znote-surface\s+\.znote-task-list`);
    expect(taskList).toContain('padding-left: 0');

    const taskItem = ruleBody(String.raw`\.znote-surface\s+\.znote-task-item`);
    expect(taskItem).toContain('gap: var(--space-2)');

    const checkbox = ruleBody(String.raw`\.znote-surface\s+\.znote-task-checkbox`);
    expect(checkbox).toContain('width: var(--space-4)');
    expect(checkbox).toContain('height: var(--space-4)');
    // No browser-default side/bottom margins so the 16px + 8px inset is exact.
    expect(checkbox).toMatch(/margin:\s*calc\([^;]+\)\s+0\s+0/);

    expect(tokenPx('--space-4') + tokenPx('--space-2')).toBe(tokenPx('--space-5'));
  });

  it('keeps blockquote spacing on the same 12px rhythm', () => {
    expect(ruleBody(String.raw`\.znote-surface\s+blockquote`)).toContain(
      'margin: 0 0 var(--space-3)',
    );
    expect(ruleBody(String.raw`\.znote-surface\s+blockquote\s+p`)).toContain(
      'margin-block: 0 var(--space-3)',
    );
    expect(
      ruleBody(String.raw`\.znote-surface\s+blockquote\s*>\s*:last-child`),
    ).toContain('margin-bottom: 0');
  });

  it('uses one 12px block rhythm inside quotes, lists, callouts and toggles too', () => {
    const nested = ruleBody(
      String.raw`\.znote-surface\s+blockquote\s*>\s*\*,\s*\.znote-surface\s+li\s*>\s*\*,\s*\.znote-surface\s+\.znote-task-content\s*>\s*\*,\s*\.znote-surface\s+\.znote-callout-content\s*>\s*\*,\s*\.znote-surface\s+\.znote-details-content\s*>\s*\*`,
    );
    expect(nested).toContain('margin-block: 0 var(--space-3)');
    const tail = ruleBody(
      String.raw`\.znote-surface\s+\.znote-callout-content\s*>\s*:last-child,\s*\.znote-surface\s+\.znote-details-content\s*>\s*:last-child`,
    );
    expect(tail).toContain('margin-bottom: 0');
    // Table cells keep their content tight; cell padding owns the spacing.
    expect(ruleBody(String.raw`\.znote-surface\s+th\s+p,\s*\.znote-surface\s+td\s+p`)).toContain(
      'margin: 0',
    );
    // Code blocks use the same relaxed line-height as the rest of the prose.
    const codeCss = readFileSync(resolve(here, 'nodeviews/CodeBlock.css'), 'utf8');
    expect(codeCss).not.toContain('line-height: 1.65');
    expect(codeCss).toContain('line-height: var(--line-relaxed)');
  });

  it('hides the in-editor presence rail so the meta-row chip owns online status', () => {
    expect(ruleBody(String.raw`\.znote-collab\s+\.remote-cursors\s+\.presence-rail`)).toContain(
      'display:none',
    );
  });
});
