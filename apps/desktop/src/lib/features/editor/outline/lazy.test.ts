/**
 * Outline / word-count boundary tests (node N15, contract item 4).
 *
 * Neither panel may enter the first-paint bundle: the only references to the
 * components are dynamic imports inside `./lazy`, and no entry point imports
 * this feature statically.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  loadOutlinePanel,
  loadWordCount,
  OUTLINE_SIZE_HINT,
  outlinePanelLoader,
  WORD_COUNT_SIZE_HINT,
  wordCountLoader,
} from './lazy';

const here = dirname(fileURLToPath(import.meta.url));

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

function staticImports(source: string): string[] {
  const specifiers: string[] = [];
  const fromRe = /(?:^|\n)\s*import\b[^;\n]*from\s+['"]([^'"]+)['"]/g;
  const sideEffectRe = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
  for (const re of [fromRe, sideEffectRe]) {
    for (const match of source.matchAll(re)) specifiers.push(match[1]);
  }
  return specifiers;
}

describe('outline panels are loaded on demand', () => {
  it('are idle until requested', () => {
    expect(outlinePanelLoader.state).toBe('idle');
    expect(outlinePanelLoader.peek()).toBeUndefined();
    expect(wordCountLoader.peek()).toBeUndefined();
  });

  it('reach both components through import()', () => {
    const lazySource = read(resolve(here, './lazy.ts'));
    expect(lazySource).toContain("import('./OutlinePanel.svelte')");
    expect(lazySource).toContain("import('./WordCount.svelte')");
    expect(lazySource).not.toMatch(/from '\.\/OutlinePanel\.svelte'/);
    expect(lazySource).not.toMatch(/from '\.\/WordCount\.svelte'/);
    expect(loadOutlinePanel).toBeTypeOf('function');
    expect(loadWordCount).toBeTypeOf('function');
    expect(outlinePanelLoader.sizeHint).toBe(OUTLINE_SIZE_HINT);
    expect(wordCountLoader.sizeHint).toBe(WORD_COUNT_SIZE_HINT);
  });

  it('are not statically imported by the first-paint entry points', () => {
    const entryPoints = [
      resolve(here, '../../../../main.ts'),
      resolve(here, '../../../../App.svelte'),
      resolve(here, '../../shell/AppShell.svelte'),
      resolve(here, '../Editor.svelte'),
    ];
    for (const path of entryPoints) {
      for (const specifier of staticImports(read(path))) {
        expect(/(^|\.?\/)(source|outline)\//.test(specifier), `${path} imports ${specifier}`).toBe(
          false,
        );
      }
    }
  });
});

describe('outline components use design tokens', () => {
  it('styles through var(--color-*) tokens, not literal colors', () => {
    for (const file of ['OutlinePanel.svelte', 'WordCount.svelte']) {
      const source = read(resolve(here, `./${file}`));
      expect(source).toContain('var(--color-');
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source).not.toMatch(/rgb\(|hsl\(/);
    }
  });
});
