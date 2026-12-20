import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const tokens = readFileSync(resolve(here, '../../design/tokens.css'), 'utf8');
const panelCss = readFileSync(resolve(here, 'SharePanel.css'), 'utf8');
const pageCss = readFileSync(resolve(here, 'ShareEditorPage.css'), 'utf8');

const flat = (css: string) => css.replace(/\s+/g, ' ').trim();

function ruleBody(css: string, selector: string): string {
  const flatCss = flat(css);
  const flatSelector = flat(selector);
  const escaped = flatSelector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(flatCss);
  if (!match) throw new Error(`missing CSS rule: ${selector}`);
  return match[1].trim();
}

/** Custom properties defined anywhere (tokens.css + local declarations). */
function definedVars(...sheets: string[]): Set<string> {
  const names = new Set<string>();
  for (const sheet of sheets) {
    for (const match of sheet.matchAll(/(--[a-z0-9-]+)\s*:/gi)) names.add(match[1]);
  }
  return names;
}

function referencedVars(css: string): string[] {
  return [...css.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)].map((match) => match[1]);
}

describe('SharePanel.css visual contract', () => {
  it('stays on design tokens with no hard-coded colours', () => {
    expect(panelCss).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(panelCss).not.toMatch(/\brgba?\(/i);
    expect(panelCss).not.toMatch(/\bhsla?\(/i);
    const defined = definedVars(tokens, panelCss);
    for (const name of referencedVars(panelCss)) {
      expect(defined.has(name), `undefined token ${name}`).toBe(true);
    }
  });

  it('matches the folder-picker popover surface for the modal and list rows', () => {
    const popover = ruleBody(panelCss, '.share-popover');
    expect(popover).toContain('border: var(--border-width) solid var(--color-border)');
    expect(popover).toContain('border-radius: 13px');
    expect(popover).toContain('background: var(--color-surface)');
    expect(popover).toContain('box-shadow: var(--shadow-popover)');
    expect(popover).toContain('width: min(480px, calc(100vw - 24px))');

    const panel = ruleBody(panelCss, '.share-panel');
    expect(panel).toContain('display: flex');
    expect(panel).toContain('flex-direction: column');
    expect(panel).toContain('overflow-y: auto');
    expect(panel).toContain('font-family: var(--font-sans)');

    const blocked = ruleBody(panelCss, '.share-blocked');
    expect(blocked).toContain('border-radius: 13px');
    expect(blocked).toContain('box-shadow: var(--shadow-popover)');
    expect(blocked).toContain('background: var(--color-surface)');
  });

  it('styles the header, close button, permission options and fields', () => {
    const head = ruleBody(panelCss, '.share-panel-head');
    expect(head).toContain('justify-content: space-between');
    expect(head).toContain('align-items: flex-start');

    const close = ruleBody(panelCss, '.share-panel button.share-close');
    expect(close).toContain('width: 30px');
    expect(close).toContain('height: 30px');
    expect(close).toContain('border-radius: var(--radius-sm)');
    expect(ruleBody(panelCss, '.share-panel button.share-close:hover:not(:disabled)')).toContain(
      'background: var(--color-accent-soft)',
    );

    const permissions = ruleBody(panelCss, '.share-permissions');
    expect(permissions).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))');
    const option = ruleBody(panelCss, '.share-permission-option');
    expect(option).toContain('border-radius: var(--radius-sm)');
    expect(option).toContain('cursor: pointer');
    expect(ruleBody(panelCss, '.share-permission-option:hover')).toContain(
      'background: var(--color-accent-soft)',
    );
    expect(ruleBody(panelCss, '.share-permission-option:has(input:checked)')).toContain(
      'background: var(--color-accent-soft)',
    );
    expect(ruleBody(panelCss, '.share-permission-option:has(input:checked)::after')).toContain(
      "content: '✓'",
    );

    const field = ruleBody(panelCss, '.share-field');
    expect(field).toContain('flex-direction: column');
    expect(field).toContain('gap: 6px');

    const input = ruleBody(panelCss, '.share-panel .share-input, .share-panel .share-select');
    expect(input).toContain('height: var(--control-height-md)');
    expect(input).toContain('border-radius: var(--radius-sm)');
    expect(input).toContain('background: var(--color-surface)');
    expect(ruleBody(panelCss, '.share-panel .share-input')).toContain('font-family: var(--font-mono)');

    const link = ruleBody(panelCss, '.share-panel .share-link');
    expect(link).toContain('font-family: var(--font-mono)');
    expect(link).toContain('width: 100%');
  });

  it('gives primary, danger and neutral buttons distinct token states', () => {
    const primary = ruleBody(panelCss, '.share-panel button.issue-link, .share-panel button.primary');
    expect(primary).toContain('background: var(--color-accent)');
    expect(primary).toContain('color: var(--color-accent-contrast)');
    expect(
      ruleBody(
        panelCss,
        '.share-panel button.issue-link:hover:not(:disabled), .share-panel button.primary:hover:not(:disabled)',
      ),
    ).toContain('background: var(--color-accent-hover)');
    const danger = ruleBody(panelCss, '.share-panel button.danger');
    expect(danger).toContain('color: var(--color-danger)');
    expect(
      ruleBody(
        panelCss,
        '.share-panel button.danger:hover:not(:disabled), .share-panel button.danger:active:not(:disabled)',
      ),
    ).toContain('background: var(--color-danger-soft)');
    expect(panelCss).toContain('outline: var(--focus-ring-width) solid var(--color-focus-ring)');
  });

  it('styles result cards, notices and list rows, and respects narrow screens + reduced motion', () => {
    const card = ruleBody(panelCss, '.share-result-card');
    expect(card).toContain('border: var(--border-width) solid var(--color-border)');
    expect(card).toContain('border-radius: var(--radius-sm)');
    expect(card).toContain('background: var(--color-bg)');
    expect(ruleBody(panelCss, '.share-alert-error')).toContain('background: var(--color-danger-soft)');
    expect(ruleBody(panelCss, '.share-alert-warning')).toContain('background: var(--warning-soft)');
    expect(ruleBody(panelCss, '.share-publish-blocked')).toContain('background: var(--color-danger-soft)');

    const row = ruleBody(panelCss, '.share-row');
    expect(row).toContain('border-radius: var(--radius-sm)');
    expect(ruleBody(panelCss, '.share-panel .share-select-compact')).toContain('width: auto');

    expect(panelCss).toContain('@media (max-width: 420px)');
    expect(panelCss).toContain('@media (max-width: 340px)');
    expect(flat(panelCss)).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{ \.share-trigger, \.share-panel button, [^}]*transition: none; \}/,
    );
  });
});

describe('ShareEditorPage.css visual contract', () => {
  it('stays on design tokens with no hard-coded colours', () => {
    expect(pageCss).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(pageCss).not.toMatch(/\brgba?\(/i);
    expect(pageCss).not.toMatch(/\bhsla?\(/i);
    const defined = definedVars(tokens, pageCss);
    for (const name of referencedVars(pageCss)) {
      expect(defined.has(name), `undefined token ${name}`).toBe(true);
    }
  });

  it('styles the top bar, status pill, copy button and loading/failure states', () => {
    const topbar = ruleBody(pageCss, '.share-editor-topbar');
    expect(topbar).toContain('min-height: 56px');
    expect(topbar).toContain('border-bottom: var(--border-width) solid var(--color-border)');

    const status = ruleBody(pageCss, '.share-editor-status');
    expect(status).toContain('border-radius: var(--radius-pill)');
    expect(status).toContain('background: var(--color-surface-muted)');
    expect(
      ruleBody(
        pageCss,
        ".share-editor-status[data-connection='connecting'] .share-editor-dot, .share-editor-status[data-connection='reconnecting'] .share-editor-dot",
      ),
    ).toContain('background: var(--color-warning)');
    expect(ruleBody(pageCss, '.share-editor-online')).toContain('text-overflow: ellipsis');

    const copy = ruleBody(pageCss, '.share-editor-copy');
    expect(copy).toContain('border-radius: var(--radius-sm)');
    expect(copy).toContain('background: var(--color-surface)');
    expect(ruleBody(pageCss, '.share-editor-copy:hover')).toContain(
      'background: var(--color-accent-soft)',
    );

    const loading = ruleBody(pageCss, '.share-editor-loading');
    expect(loading).toContain('justify-content: center');
    expect(ruleBody(pageCss, '.share-editor-spinner')).toContain('animation: share-editor-spin');

    const failure = ruleBody(pageCss, '.share-editor-failure');
    expect(failure).toContain('border-radius: 13px');
    expect(failure).toContain('box-shadow: var(--shadow-popover)');
    expect(failure).toContain('background: var(--color-surface)');
    expect(ruleBody(pageCss, '.share-editor-failure-badge')).toContain(
      'background: var(--color-accent-soft)',
    );
  });

  it('handles narrow viewports and reduced motion', () => {
    expect(pageCss).toContain('@media (max-width: 640px)');
    expect(pageCss).toContain('@media (max-width: 360px)');
    expect(flat(pageCss)).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{ .*\.share-editor-spinner, \.share-editor-status \.share-editor-dot \{ animation: none; \}/,
    );
  });
});
