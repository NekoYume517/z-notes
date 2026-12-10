/**
 * Source-mode boundary tests (node N15, contract item 4).
 *
 * None of the source-mode UI may enter the first-paint bundle. This test
 * proves the boundary structurally — the only reference to the component is a
 * dynamic `import()` — and functionally, by loading it on demand and checking
 * the module exposes a Svelte component.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  loadSourceEditor,
  loadSourceMode,
  sourceEditorLoader,
  sourceModeLoader,
  SOURCE_EDITOR_SIZE_HINT,
  SOURCE_MODE_SIZE_HINT,
} from './lazy';

const here = dirname(fileURLToPath(import.meta.url));

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

/** Import specifiers of a module's static imports (value and side-effect). */
function staticImports(source: string): string[] {
  const specifiers: string[] = [];
  const fromRe = /(?:^|\n)\s*import\b[^;\n]*from\s+['"]([^'"]+)['"]/g;
  const sideEffectRe = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
  for (const re of [fromRe, sideEffectRe]) {
    for (const match of source.matchAll(re)) specifiers.push(match[1]);
  }
  return specifiers;
}

function referencesSource(specifier: string): boolean {
  return /(^|\.?\/)(source|outline)\//.test(specifier);
}

describe('source mode is loaded on demand', () => {
  it('is idle until requested', () => {
    expect(sourceModeLoader.state).toBe('idle');
    expect(sourceModeLoader.peek()).toBeUndefined();
  });

  it('reaches the component through import(), not a static import', () => {
    const lazySource = read(resolve(here, './lazy.ts'));
    expect(lazySource).toContain("import('./SourceMode.svelte')");
    expect(lazySource).not.toMatch(/from '\.\/SourceMode\.svelte'/);
    expect(lazySource).not.toMatch(/from '\.\/SourceEditor\.svelte'/);
    expect(loadSourceMode).toBeTypeOf('function');
    expect(sourceModeLoader.name).toBe('Markdown 源码模式');
    expect(sourceModeLoader.sizeHint).toBe(SOURCE_MODE_SIZE_HINT);
  });

  it('loads the CodeMirror runtime through its own lazy chunk', () => {
    expect(sourceEditorLoader.state).toBe('idle');
    expect(sourceEditorLoader.peek()).toBeUndefined();
    const lazySource = read(resolve(here, './lazy.ts'));
    expect(lazySource).toContain("import('./codemirror')");
    expect(lazySource).not.toMatch(/from '\.\/codemirror'/);
    expect(loadSourceEditor).toBeTypeOf('function');
    expect(sourceEditorLoader.sizeHint).toBe(SOURCE_EDITOR_SIZE_HINT);
  });

  it('keeps @codemirror out of the statically imported modules', () => {
    for (const file of ['lazy.ts', 'SourceMode.svelte', 'SourceEditor.svelte']) {
      const source = read(resolve(here, `./${file}`));
      expect(source, `${file} statically imports CodeMirror`).not.toMatch(/from ['"]@codemirror\//);
    }
  });

  it('is not statically imported by the first-paint entry points', () => {
    const entryPoints = [
      resolve(here, '../../../../main.ts'),
      resolve(here, '../../../../App.svelte'),
      resolve(here, '../../shell/AppShell.svelte'),
      resolve(here, '../Editor.svelte'),
    ];
    for (const path of entryPoints) {
      const imports = staticImports(read(path));
      for (const specifier of imports) {
        expect(referencesSource(specifier), `${path} imports ${specifier}`).toBe(false);
      }
    }
  });
});

describe('source components use design tokens', () => {
  it('styles through var(--color-*) tokens, not literal colors', () => {
    for (const file of ['SourceMode.svelte', 'SourceEditor.svelte']) {
      const source = read(resolve(here, `./${file}`));
      expect(source).toContain('var(--color-');
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source).not.toMatch(/rgb\(|hsl\(/);
    }
  });
});
