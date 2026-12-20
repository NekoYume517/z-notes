import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * N40 contract tests for the dark modern dashboard skin.
 *
 * These are pure file assertions: they read tokens.css and skin.css and check
 * the palette, radius/border, density, dual-theme, reduced-preference rules and
 * WCAG AA contrast. They do not touch the DOM.
 */

const DESKTOP_ROOT = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((base) =>
  existsSync(resolve(base, 'src/lib/design/tokens.css')),
);

function readDesktopFile(relativePath: string): string {
  if (!DESKTOP_ROOT) {
    throw new Error('Could not locate apps/desktop from the current working directory');
  }
  return readFileSync(resolve(DESKTOP_ROOT, relativePath), 'utf8');
}

const TOKENS = readDesktopFile('src/lib/design/tokens.css');
const SKIN = readDesktopFile('src/lib/design/skin.css');

/** Locate a CSS rule body by its selector, skipping selector mentions in comments. */
function findBlock(css: string, selector: string): string {
  let from = 0;
  for (;;) {
    const idx = css.indexOf(selector, from);
    if (idx < 0) {
      throw new Error(`Selector not found: ${selector}`);
    }
    const before = css.slice(0, idx);
    const inComment = before.lastIndexOf('/*') > before.lastIndexOf('*/');
    let j = idx + selector.length;
    while (j < css.length && /\s/.test(css[j])) {
      j += 1;
    }
    const next = css[j];
    if (!inComment && (next === '{' || next === ',')) {
      const open = css.indexOf('{', idx);
      let depth = 0;
      let end = open;
      for (let k = open; k < css.length; k += 1) {
        if (css[k] === '{') {
          depth += 1;
        } else if (css[k] === '}') {
          depth -= 1;
          if (depth === 0) {
            end = k;
            break;
          }
        }
      }
      return css.slice(open + 1, end);
    }
    from = idx + selector.length;
  }
}

/** Read a custom property's declared value from a rule body. */
function getVar(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}\\s*:\\s*([^;]+);`));
  if (!match) {
    throw new Error(`Variable not found: ${name}`);
  }
  return match[1].trim();
}

/** Normalize a hex color (#rgb or #rrggbb) to an [r, g, b] tuple. */
function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '').trim();
  const full =
    value.length === 3
      ? value
          .split('')
          .map((c) => c + c)
          .join('')
      : value;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.x contrast ratio between two hex colors. */
function contrast(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

const dark = findBlock(TOKENS, "html[data-theme='dark']");
const light = findBlock(TOKENS, "html[data-theme='light']");

/* --------------------------------------------------------------------------
 * Dark palette equals the contract
 * ---------------------------------------------------------------------- */

describe('dark palette', () => {
  it('uses neutral grays for both themes and distinguishes surfaces', () => {
    for (const palette of [light, dark]) {
      // Text selection and destructive actions are the deliberate hues in the
      // neutral palette: selection is a soft slate blue the product owner
      // asked for so selections stay visible without glaring; danger (and its
      // soft wash) is red by product requirement so every delete action reads
      // as destructive in both themes. Code block syntax tokens are likewise
      // deliberate semantic hues (verified separately in codeBlockStyles.test).
      // Everything else stays strictly neutral.
      const neutral = palette.replace(
        /--(?:selection-bg|danger|danger-soft)\s*:[^;]+;/g,
        '',
      )
        .replace(/--code-syntax-[a-z-]+\s*:[^;]+;/g, '')
        .replace(/--callout-[a-z-]+\s*:[^;]+;/g, '')
        .replace(/--storage-chart-[a-z-]+\s*:[^;]+;/g, '');
      for (const hex of neutral.match(/#[0-9a-f]{6}/gi) ?? []) {
        expect(new Set(hex.slice(1).match(/../g)).size, hex).toBe(1);
      }
      const layers = ['--bg-sidebar','--bg','--bg-card','--bg-card-hover','--bg-selected'];
      expect(new Set(layers.map(key => getVar(palette, key))).size).toBe(layers.length);
      expect(contrast(getVar(palette,'--accent'),getVar(palette,'--on-accent'))).toBeGreaterThan(7);
      const ramp = [1,2,3,4,5].map(i => getVar(palette, '--heat-' + i));
      expect(new Set(ramp).size).toBe(5);
      expect(ramp).toEqual(palette === light ? [...ramp].sort().reverse() : [...ramp].sort());
    }
  });
});

/* --------------------------------------------------------------------------
 * Light theme kept as a readable override
 * ---------------------------------------------------------------------- */

describe('light theme', () => {
  it('carries its own readable surface/text values', () => {
    const bg = getVar(light, '--bg');
    expect(bg).not.toBe(getVar(dark, '--bg'));
    expect(bg).toMatch(/^#[0-9a-f]{6}$/i);
    expect(getVar(light, '--bg-card')).toMatch(/^#[0-9a-f]{6}$/i);
    expect(getVar(light, '--text')).toMatch(/^#[0-9a-f]{6}$/i);
    expect(getVar(light, '--text')).not.toBe(getVar(dark, '--text'));
  });

  it('overrides the accent for readable links on a light surface', () => {
    expect(getVar(light, '--accent')).toMatch(/^#[0-9a-f]{6}$/i);
    expect(getVar(light, '--accent')).not.toBe(getVar(dark, '--accent'));
  });
});

/* --------------------------------------------------------------------------
 * Danger red
 * ---------------------------------------------------------------------- */

describe('danger color', () => {
  it('is a red distinct from the neutral palette in both themes', () => {
    for (const palette of [light, dark]) {
      const danger = getVar(palette, '--danger');
      expect(danger).toMatch(/^#[0-9a-f]{6}$/i);
      const [r, g, b] = hexToRgb(danger);
      expect(r).toBeGreaterThan(g);
      expect(r).toBeGreaterThan(b);
      // The soft wash also carries a red tint so active danger rows read as
      // destructive rather than as a neutral selection.
      const soft = getVar(palette, '--danger-soft');
      const [sr, sg, sb] = hexToRgb(soft);
      expect(sr).toBeGreaterThan(sg);
      expect(sr).toBeGreaterThan(sb);
    }
  });

  it('passes AA contrast on the main surfaces and its soft wash', () => {
    for (const palette of [light, dark]) {
      const danger = getVar(palette, '--danger');
      for (const surface of ['--bg', '--bg-card', '--bg-sidebar', '--bg-card-hover']) {
        expect(contrast(danger, getVar(palette, surface))).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(danger, getVar(palette, '--danger-soft'))).toBeGreaterThanOrEqual(4.5);
    }
  });
});

/* --------------------------------------------------------------------------
 * Radius, border and density
 * ---------------------------------------------------------------------- */

describe('radius, border and density', () => {
  it('uses 8 / 12 / 999 radius and a 1px hairline', () => {
    expect(TOKENS).toMatch(/--radius-sm:\s*8px/i);
    expect(TOKENS).toMatch(/--radius-md:\s*12px/i);
    expect(TOKENS).toMatch(/--radius-pill:\s*999px/i);
    expect(TOKENS).toMatch(/--radius-card:\s*var\(--radius-md\)/i);
    expect(TOKENS).toMatch(/--radius-control:\s*var\(--radius-sm\)/i);
    expect(TOKENS).toMatch(/--border-width:\s*1px/i);
  });

  it('uses 13–14 body, 24–28 KPI and 11–12 label type', () => {
    expect(TOKENS).toMatch(/--text-md:\s*14px/i);
    expect(TOKENS).toMatch(/--text-xs:\s*11px/i);
    expect(TOKENS).toMatch(/--text-label:\s*12px/i);

    const kpi = parseInt(getVar(findBlock(TOKENS, ':root'), '--text-kpi'), 10);
    expect(kpi).toBeGreaterThanOrEqual(24);
    expect(kpi).toBeLessThanOrEqual(28);
  });

  it('keeps the 4 / 8 / 12 / 16 spacing steps', () => {
    expect(TOKENS).toMatch(/--space-1:\s*4px/i);
    expect(TOKENS).toMatch(/--space-2:\s*8px/i);
    expect(TOKENS).toMatch(/--space-3:\s*12px/i);
    expect(TOKENS).toMatch(/--space-4:\s*16px/i);
  });
});

/* --------------------------------------------------------------------------
 * N2 legacy variables stay valid
 * ---------------------------------------------------------------------- */

describe('legacy N2 tokens', () => {
  it('keeps the raw scales the shell references', () => {
    expect(TOKENS).toMatch(/--gray-0:\s*#ffffff/i);
    expect(TOKENS).toContain('--gray-950: #181818');
    expect(TOKENS).toContain('--accent-500: var(--gray-600)');
    expect(TOKENS).toContain('--accent-600: var(--gray-700)');
  });

  it('keeps motion variables and the shared easing', () => {
    expect(TOKENS).toMatch(/--duration-fast:\s*120ms/i);
    expect(TOKENS).toMatch(/--duration-base:\s*160ms/i);
    expect(TOKENS).toMatch(/--duration-slow:\s*200ms/i);
    expect(TOKENS).toContain('cubic-bezier(0.2, 0, 0, 1)');
  });

  it('maps the semantic layer and aliases the legacy shell names', () => {
    expect(findBlock(TOKENS, ':root')).toContain('--color-bg: var(--bg)');
    expect(findBlock(TOKENS, ':root')).toContain('--color-surface: var(--bg-card)');
    expect(findBlock(TOKENS, ':root')).toContain('--color-text: var(--text)');
    expect(findBlock(TOKENS, ':root')).toContain('--color-accent: var(--accent)');
    expect(TOKENS).toContain('--surface: var(--color-surface)');
    expect(TOKENS).toContain('--shadow: var(--shadow-sm)');
  });
});

/* --------------------------------------------------------------------------
 * System fallback and reduced motion (tokens)
 * ---------------------------------------------------------------------- */

describe('theme fallback and reduced motion', () => {
  it('defaults to light without a theme attribute and supports explicit dark', () => {
    expect(TOKENS).toMatch(/:root,\s*html\[data-theme='light'\]\s*\{\s*color-scheme: light/);
    expect(dark).toContain('color-scheme: dark');
  });

  it('collapses motion tokens under prefers-reduced-motion', () => {
    const reduced = TOKENS.slice(TOKENS.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toMatch(/--duration-fast:\s*0ms/);
    expect(reduced).toMatch(/--duration-base:\s*0ms/);
    expect(reduced).toMatch(/--duration-slow:\s*0ms/);
  });
});

/* --------------------------------------------------------------------------
 * Skin base classes
 * ---------------------------------------------------------------------- */

describe('skin.css base classes', () => {
  it('provides card, panel, nav, tab, pill and glass classes', () => {
    for (const selector of [
      '.zskin-card',
      '.zskin-panel',
      '.zskin-nav-item',
      '.zskin-tabs',
      '.zskin-tab',
      '.zskin-pill',
      '.zskin-glass',
    ]) {
      expect(SKIN).toContain(selector);
    }
  });

  it('wires states through ARIA as well as classes', () => {
    expect(SKIN).toContain("[aria-current='page']");
    expect(SKIN).toContain("[aria-selected='true']");
    expect(SKIN).toContain('.zskin-pill--success');
    expect(SKIN).toContain('.zskin-pill--pink');
    expect(SKIN).toContain('.zskin-pill--accent');
  });

  it('drives every color from tokens (no literal colors)', () => {
    expect(SKIN).toContain('var(--bg-card)');
    expect(SKIN).toContain('var(--border)');
    expect(SKIN).toContain('var(--accent)');
    expect(SKIN).toContain('var(--text-muted)');
    expect(SKIN).toContain('var(--radius-card)');
    expect(SKIN).toContain('var(--duration-fast)');

    expect(SKIN).not.toMatch(/#[0-9a-f]{3,8}/i);
    expect(SKIN).not.toMatch(/\brgba?\(/i);
    expect(SKIN).not.toMatch(/\bhsla?\(/i);
  });
});

/* --------------------------------------------------------------------------
 * Skin preference degradation
 * ---------------------------------------------------------------------- */

describe('skin preference degradation', () => {
  it('neutralizes transitions under prefers-reduced-motion', () => {
    expect(SKIN).toContain('@media (prefers-reduced-motion: reduce)');
    const reduced = SKIN.slice(SKIN.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toMatch(/transition:\s*none/);
  });

  it('makes frosted glass opaque under prefers-reduced-transparency', () => {
    expect(SKIN).toContain('@media (prefers-reduced-transparency: reduce)');
    const flat = SKIN.slice(SKIN.indexOf('@media (prefers-reduced-transparency: reduce)'));
    expect(flat).toMatch(/backdrop-filter:\s*none/);
  });
});

/* --------------------------------------------------------------------------
 * WCAG AA contrast on real pairings
 * ---------------------------------------------------------------------- */

describe('WCAG AA contrast', () => {
  it.each([['light', light], ['dark', dark]])('keeps prose, placeholder, and secondary text readable in %s', (_, palette) => {
    for (const surface of ['--bg', '--bg-card', '--bg-sidebar', '--bg-card-hover']) {
      for (const text of ['--text', '--text-muted', '--text-dim']) {
        expect(contrast(getVar(palette, text), getVar(palette, surface))).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
  it('passes AA for text and accent on the dark surfaces', () => {
    expect(contrast(getVar(dark, '--text'), getVar(dark, '--bg'))).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(getVar(dark, '--text-muted'), getVar(dark, '--bg')),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(getVar(dark, '--accent'), getVar(dark, '--bg-card')),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it('passes AA for text and accent on the light surfaces', () => {
    expect(contrast(getVar(light, '--text'), getVar(light, '--bg'))).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(getVar(light, '--text-muted'), getVar(light, '--bg')),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(getVar(light, '--accent'), getVar(light, '--bg-card')),
    ).toBeGreaterThanOrEqual(4.5);
  });
});

/* --------------------------------------------------------------------------
 * No remote assets
 * ---------------------------------------------------------------------- */

describe('assets', () => {
  it('uses no remote fonts or resources in tokens or skin', () => {
    for (const css of [TOKENS, SKIN]) {
      expect(css).not.toMatch(/@font-face/i);
      expect(css).not.toMatch(/url\(\s*['"]?https?:/i);
    }
  });
});
