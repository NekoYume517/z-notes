import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((base) =>
  existsSync(resolve(base, 'src/lib/design/tokens.css')),
);
if (!ROOT) throw new Error('Could not locate apps/desktop');

const TOKENS = readFileSync(resolve(ROOT, 'src/lib/design/tokens.css'), 'utf8');
const CSS = readFileSync(resolve(ROOT, 'src/lib/features/settings/StorageSettingsSection.css'), 'utf8');

function themeBlock(selector: string): string {
  const start = TOKENS.indexOf(selector);
  if (start < 0) throw new Error('missing theme block ' + selector);
  const open = TOKENS.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < TOKENS.length; index += 1) {
    if (TOKENS[index] === '{') depth += 1;
    else if (TOKENS[index] === '}') {
      depth -= 1;
      if (depth === 0) return TOKENS.slice(open + 1, index);
    }
  }
  throw new Error('unterminated theme block ' + selector);
}

function variable(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}\\s*:\\s*(#[0-9a-f]{6})\\s*;`, 'i'));
  if (!match) throw new Error('missing token ' + name);
  return match[1].toLowerCase();
}

function rgb(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const first = luminance(a);
  const second = luminance(b);
  const hi = Math.max(first, second);
  const lo = Math.min(first, second);
  return (hi + 0.05) / (lo + 0.05);
}

const KINDS = ['text', 'image', 'video', 'file'] as const;
const light = themeBlock("html[data-theme='light']");
const dark = themeBlock("html[data-theme='dark']");

describe('storage chart color tokens', () => {
  it('defines four distinct light and dark chart hues with accessible contrast', () => {
    const lightSurface = variable(light, '--bg-card');
    const darkSurface = variable(dark, '--bg-card');
    const lightColors = KINDS.map((kind) => variable(light, `--storage-chart-${kind}`));
    const darkColors = KINDS.map((kind) => variable(dark, `--storage-chart-${kind}`));
    expect(new Set(lightColors).size).toBe(4);
    expect(new Set(darkColors).size).toBe(4);
    expect(lightColors).not.toEqual(darkColors);
    for (const color of lightColors) expect(contrast(color, lightSurface)).toBeGreaterThanOrEqual(4.5);
    for (const color of darkColors) expect(contrast(color, darkSurface)).toBeGreaterThanOrEqual(4.5);
  });
});

describe('storage settings styles', () => {
  it('maps every type tone onto the chart tokens and avoids hardcoded colors', () => {
    for (const kind of KINDS) {
      expect(CSS).toContain(`.storage-tone-${kind} { --storage-tone: var(--storage-chart-${kind}); }`);
    }
    expect(CSS).toMatch(/\.storage-donut-segment\s*\{[^}]*stroke:\s*var\(--storage-tone/);
    expect(CSS).toMatch(/\.storage-donut-track\s*\{[^}]*stroke:\s*var\(--color-surface-muted\)/);
    expect(CSS).toMatch(/\.storage-meter-fill\s*\{[^}]*background:\s*var\(--storage-tone/);
    expect(CSS).toMatch(/\.storage-folder-seg\s*\{[^}]*background:\s*var\(--storage-tone/);
    expect(CSS).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(CSS).not.toMatch(/\brgba?\(/i);
  });

  it('supports narrow containers and respects reduced motion', () => {
    expect(CSS).toContain('container-type: inline-size');
    expect(CSS).toContain('@container (min-width: 620px)');
    expect(CSS).toContain('@container (max-width: 560px)');
    expect(CSS).toContain('@container (max-width: 480px)');
    expect(CSS).toContain('@container (max-width: 340px)');
    expect(CSS).toContain('@media (prefers-reduced-motion: reduce)');
    expect(CSS).toMatch(/prefers-reduced-motion: reduce\)\s*\{[\s\S]*?transition:\s*none/);
  });

  it('keeps the path ellipsis and monospace path styling', () => {
    expect(CSS).toMatch(/\.storage-path\s*\{[^}]*font-family:\s*var\(--font-mono\)/);
    expect(CSS).toMatch(/\.storage-path\s*\{[^}]*text-overflow:\s*ellipsis/);
    expect(CSS).toMatch(/\.storage-path\s*\{[^}]*white-space:\s*nowrap/);
  });
});
