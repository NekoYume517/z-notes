import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ICONS, ICON_NAMES, type IconDefinition, type IconName } from './icon/icons';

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
const GLYPH = readDesktopFile('src/lib/design/Glyph.tsx');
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

  it('gives every icon at least one non-empty path or font-text run', () => {
    for (const name of ICON_NAMES) {
      const definition: IconDefinition = ICONS[name];
      const texts = definition.texts ?? [];
      expect(definition.paths.length + texts.length, name).toBeGreaterThan(0);
      for (const d of definition.paths) {
        expect(typeof d, name).toBe('string');
        expect(d.trim().length, name).toBeGreaterThan(0);
      }
      for (const run of texts) {
        expect(typeof run.text, name).toBe('string');
        expect(run.text.trim().length, name).toBeGreaterThan(0);
        expect(Number.isFinite(run.x), name).toBe(true);
        expect(Number.isFinite(run.y), name).toBe(true);
        expect(run.fontSize, name).toBeGreaterThan(0);
      }
    }
  });

  it('keeps the icon data local and drawn purely from path data or local text runs', () => {
    // No network, no icon library import.
    expect(ICON_SOURCE).not.toMatch(/https?:\/\//i);
    expect(ICON_SOURCE).not.toMatch(/from\s+['"](lucide|@iconify|feather-icons|heroicons|@heroicons)/);
    // Path entries are pure SVG path data, so no embedded <image>/<img> is used.
    const PATH_DATA = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\-\s]+$/;
    for (const name of ICON_NAMES) {
      for (const d of ICONS[name].paths) {
        expect(d, name).toMatch(PATH_DATA);
      }
    }
  });

  it('uses the official Lucide path data for paragraph and callout', () => {
    // These glyphs were previously hand-drawn and rendered malformed in the
    // block menu; keep the official open-source Lucide geometry instead.
    expect(ICONS.paragraph.paths).toEqual([
      'M13 4v16',
      'M17 4v16',
      'M19 4H9.5a4.5 4.5 0 0 0 0 9H13',
    ]);
    expect(ICONS.callout.paths).toEqual([
      'M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z',
      'M12 15h.01',
      'M12 7v4',
    ]);
  });

  it('renders heading 1–6 as font-text glyphs instead of hand-drawn paths', () => {
    for (const level of [1, 2, 3, 4, 5, 6] as const) {
      const definition: IconDefinition = ICONS[`h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'];
      expect(definition.paths).toEqual([]);
      expect(definition.texts).toEqual([
        {
          text: 'H',
          x: 2,
          y: 19,
          fontSize: 20,
          fontFamily: 'Arial, sans-serif',
          fontWeight: 400,
        },
        {
          text: String(level),
          x: 17,
          y: 19,
          fontSize: 11,
          fontFamily: 'Arial, sans-serif',
          fontWeight: 400,
        },
      ]);
    }
  });

  it('keeps font-text runs at regular weight so heading icons match the 1.75px stroke weight', () => {
    for (const name of ICON_NAMES) {
      const definition: IconDefinition = ICONS[name];
      for (const run of definition.texts ?? []) {
        expect(run.fontWeight, name).toBeLessThanOrEqual(400);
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

  it('renders font-text runs inside Glyph and IconLabel without overriding the svg stroke style', () => {
    for (const [label, source] of [
      ['Glyph', GLYPH],
      ['IconLabel', COMPONENT],
    ] as const) {
      expect(source, label).toContain('texts.map(');
      expect(source, label).toMatch(/<text\b/);
      expect(source, label).toContain('x={run.x}');
      expect(source, label).toContain('y={run.y}');
      expect(source, label).toContain('fontSize={run.fontSize}');
      expect(source, label).toContain("fontFamily={run.fontFamily ?? 'Arial, sans-serif'}");
      expect(source, label).toContain('fontWeight={run.fontWeight ?? 400}');
      expect(source, label).toContain('{run.text}');
      // Outline style comes from the parent svg: fill none + currentColor
      // stroke with the shared 1.75 stroke width and round caps/joins.
      expect(source, label).toContain('fill="none"');
      expect(source, label).toContain('stroke="currentColor"');
      expect(source, label).not.toContain('fill="currentColor"');
      expect(source, label).not.toContain('stroke="none"');
    }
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
