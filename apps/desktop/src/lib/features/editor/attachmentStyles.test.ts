import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, 'Editor.css'), 'utf8');

function ruleBody(selector: string): string {
  const escaped = selector
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing CSS rule: ${selector}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

describe('attachment card layout', () => {
  it('makes attachment cards fill the reading column', () => {
    const card = ruleBody('.znote-surface .znote-attachment');
    expect(card).toContain('display: flex');
    expect(card).toContain('box-sizing: border-box');
    expect(card).toContain('width: 100%');
    expect(card).toContain('max-width: 100%');
    expect(card).toContain('min-width: 0');
    expect(card).toContain('gap: var(--space-2) var(--space-3)');
    expect(card).toContain('min-height: 44px');
    expect(card).toContain('padding: var(--space-2) var(--space-3)');
    expect(card).toContain('border: var(--border-width) solid var(--color-border)');
    expect(card).toContain('border-radius: var(--radius-card)');
    expect(card).toContain('background: var(--color-surface-muted)');
    expect(card).not.toContain('inline-flex');
  });

  it('keeps video cards shrinkable to their chosen width', () => {
    const video = ruleBody('.znote-surface .znote-attachment[data-kind=video]');
    expect(video).toContain('width: fit-content');
    expect(video).toContain('max-width: 100%');
    expect(ruleBody('.znote-surface .znote-attachment[data-kind=file]')).toContain(
      'flex-wrap: nowrap',
    );
    // Only the narrow, resizable video card caps its filename width.
    expect(ruleBody('.znote-surface .znote-attachment-name')).not.toContain('36ch');
    expect(
      ruleBody('.znote-surface .znote-attachment[data-kind=video] .znote-attachment-name'),
    ).toContain('max-width: 36ch');
  });

  it('lays out icon, name/meta body and a right-aligned icon action group on tokens', () => {
    const icon = ruleBody('.znote-surface .znote-attachment-icon');
    expect(icon).toContain('width: 32px');
    expect(icon).toContain('height: 32px');
    expect(icon).toContain('border-radius: var(--radius-sm)');
    expect(icon).toContain('background: var(--color-surface)');

    const body = ruleBody('.znote-surface .znote-attachment-body');
    expect(body).toContain('display: flex');
    expect(body).toContain('flex: 1 1 auto');
    expect(body).toContain('min-width: 0');

    const name = ruleBody('.znote-surface .znote-attachment-name');
    expect(name).toContain('overflow: hidden');
    expect(name).toContain('text-overflow: ellipsis');
    expect(name).toContain('white-space: nowrap');

    const actions = ruleBody('.znote-surface .znote-attachment-actions');
    expect(actions).toContain('display: inline-flex');
    expect(actions).toContain('flex: 0 0 auto');
    expect(actions).toContain('align-items: center');
    expect(actions).toContain('gap: 2px');
    expect(actions).toContain('margin-inline-start: auto');

    const action = ruleBody('.znote-surface .znote-attachment-action');
    expect(action).toContain('width: 28px');
    expect(action).toContain('height: 28px');
    expect(action).toContain('padding: 0');
    expect(action).toContain('border-radius: var(--radius-sm)');
    expect(action).toContain('color: var(--color-text-muted)');
    expect(action).toContain('text-decoration: none');
    expect(action).not.toMatch(/#[0-9a-f]{3,8}\b/i);

    const hover = ruleBody('.znote-surface .znote-attachment-action:hover');
    expect(hover).toContain('background: var(--color-surface)');
    expect(hover).toContain('color: var(--color-text)');
    const focus = ruleBody('.znote-surface .znote-attachment-action:focus-visible');
    expect(focus).toContain('outline: var(--focus-ring-width) solid var(--color-focus-ring)');
  });

  it('prevents selecting any text inside the attachment card', () => {
    const rule = ruleBody(
      '.znote-surface .znote-attachment,\n.znote-surface .znote-attachment *',
    );
    expect(rule).toContain('-webkit-user-select: none');
    expect(rule).toContain('user-select: none');
    // The rule must cover the card itself and every descendant (name, meta,
    // caption, open action).
    expect(css).toMatch(
      /\.znote-surface \.znote-attachment,\s*\.znote-surface \.znote-attachment \*\s*\{[^}]*user-select:\s*none/,
    );
  });
});
