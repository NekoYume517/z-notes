import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ICONS, ICON_NAMES, type IconName } from './icon/icons';

/**
 * N39 contract tests: the inline SVG icon set and the adaptive IconLabel.
 *
 * The icon-set assertions exercise the exported data directly; the component
 * assertions read IconLabel.svelte the way the N40 skin tests read their CSS
 * (this Vitest setup compiles Svelte for the browser, so we verify the component
 * contract at the source level rather than mounting it). Together they pin the
 * label/aria-label behavior, the compact tooltip, the active state, the
 * `currentColor` stroke, token usage and the adaptive/reduced-motion rules.
 */

const DESKTOP_ROOT = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((base) =>
  existsSync(resolve(base, 'src/lib/design/IconLabel.tsx')),
);

function readDesktopFile(relativePath: string): string {
  if (!DESKTOP_ROOT) {
    throw new Error('Could not locate apps/desktop from the current working directory');
  }
  return readFileSync(resolve(DESKTOP_ROOT, relativePath), 'utf8');
}

const ICON_SOURCE = readDesktopFile('src/lib/design/icon/icons.ts');
const COMPONENT = readDesktopFile('src/lib/design/IconLabel.tsx') + readDesktopFile('src/lib/design/IconLabel.css');

/* --------------------------------------------------------------------------
 * Icon set — checked against the real data
 * ---------------------------------------------------------------------- */

describe('inline icon set', () => {
  it('ships at least 20 icons', () => {
    expect(ICON_NAMES.length).toBeGreaterThanOrEqual(20);
  });

  it('covers the requested common glyphs', () => {
    const required: IconName[] = [
      'menu',
      'search',
      'plus',
      'settings',
      'file',
      'folder',
      'tag',
      'star',
      'trash',
      'calendar',
      'table',
      'board',
      'chart',
      'graph',
      'share',
      'link',
      'more',
      'chevron-left',
      'chevron-right',
      'check',
      'close',
    ];
    for (const name of required) {
      expect(ICON_NAMES).toContain(name);
    }
  });

  it('gives every icon at least one non-empty path', () => {
    for (const name of ICON_NAMES) {
      const { paths } = ICONS[name];
      expect(paths.length, name).toBeGreaterThan(0);
      for (const d of paths) {
        expect(typeof d, name).toBe('string');
        expect(d.trim().length, name).toBeGreaterThan(0);
      }
    }
  });

  it('keeps the icon data local and drawn purely from path data', () => {
    // No network, no icon library import.
    expect(ICON_SOURCE).not.toMatch(/https?:\/\//i);
    expect(ICON_SOURCE).not.toMatch(/from\s+['"](lucide|@iconify|feather-icons|heroicons|@heroicons)/);
    // Every glyph is pure SVG path data, so no embedded <image>/<img> is used.
    const PATH_DATA = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\-\s]+$/;
    for (const name of ICON_NAMES) {
      for (const d of ICONS[name].paths) {
        expect(d, name).toMatch(PATH_DATA);
      }
    }
  });
});

/* --------------------------------------------------------------------------
 * IconLabel — component contract at the source level
 * ---------------------------------------------------------------------- */

describe('IconLabel', () => {
  it('always carries the accessible name via aria-label', () => {
    expect(COMPONENT).toMatch(/aria-label=\{label\}/);
  });

  it('renders the visible label text', () => {
    expect(COMPONENT).toMatch(/\{label\}\s*<\/span/);
  });

  it('folds the label into an aria-hidden tooltip in compact mode', () => {
    // The collapsed label is removed from the a11y tree and re-exposed as a
    // tooltip role, while aria-label (above) still names the button.
    expect(COMPONENT).toMatch(/role=\{compact \? 'tooltip' : undefined\}/);
    expect(COMPONENT).toMatch(/aria-hidden=\{compact \? 'true' : undefined\}/);
    // Compact text is hidden by default and revealed on hover / keyboard focus.
    expect(COMPONENT).toMatch(/\.icon-label--compact\s*\{[^}]*\}/s);
    expect(COMPONENT).toMatch(/opacity:\s*0/);
    expect(COMPONENT).toMatch(/\.icon-label--compact:hover \.icon-label__text/);
    expect(COMPONENT).toMatch(/\.icon-label--compact:focus-visible \.icon-label__text/);
    // Tooltip must not intercept pointer events.
    expect(COMPONENT).toMatch(/pointer-events:\s*none/);
  });

  it('wires the active state to a class, aria-current and a data flag', () => {
    expect(COMPONENT).toContain("active && 'icon-label--active'");
    expect(COMPONENT).toMatch(/aria-current=\{active \? 'page' : undefined\}/);
    expect(COMPONENT).toMatch(/data-active=\{active \? 'true' : 'false'\}/);
  });

  it('renders an aria-hidden 24px stroke svg that paints with currentColor', () => {
    expect(COMPONENT).toMatch(/viewBox="0 0 24 24"/);
    expect(COMPONENT).toMatch(/stroke="currentColor"/);
    expect(COMPONENT).toMatch(/fill="none"/);
    expect(COMPONENT).toMatch(/aria-hidden="true"/);
    expect(COMPONENT).toContain('paths.map(d => <path');
  });

  it('drives color, spacing and motion from the design tokens', () => {
    for (const token of [
      'var(--text)',
      'var(--text-muted)',
      'var(--accent)',
      'var(--space-1',
      'var(--space-2',
      'var(--space-3',
      'var(--duration-fast',
      'var(--duration-base',
    ]) {
      expect(COMPONENT).toContain(token);
    }
  });

  it('adapts via a container query and respects reduced motion', () => {
    expect(COMPONENT).toContain('@container iconlabel');
    expect(COMPONENT).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    const reduced = COMPONENT.slice(COMPONENT.indexOf('prefers-reduced-motion: reduce'));
    expect(reduced).toMatch(/transition:\s*none/);
  });
});
