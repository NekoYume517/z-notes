/**
 * N27 optional modules — loader + fallback contracts.
 *
 * The heavy packages (KaTeX / Mermaid) are never imported here. Instead the
 * generic loader is driven with mocks to prove caching, de-duplication, failure
 * fallback and reset, and the source tree is asserted to hold no static import
 * of either package and no hard-coded color literals.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { createLazyLoader } from '../lazy';
import { classifyBlock, renderOptionalBlock } from './index';
import { katexLoader, KATEX_SIZE_HINT } from './katex';
import { mermaidLoader, MERMAID_SIZE_HINT } from './mermaid';
import { buildFallback, ensureOptionalStyles } from './dom';

/** Minimal deferred helper for the de-duplication test. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createLazyLoader — cache', () => {
  it('imports once and returns the cached module thereafter', async () => {
    const module = { value: 42 };
    const load = vi.fn(async () => module);
    const loader = createLazyLoader({ name: 'demo', load });

    await expect(loader.load()).resolves.toBe(module);
    await expect(loader.load()).resolves.toBe(module);

    expect(load).toHaveBeenCalledTimes(1);
    expect(loader.state).toBe('ready');
    expect(loader.loaded).toBe(true);
    expect(loader.peek()).toBe(module);
  });

  it('de-duplicates concurrent first loads into one import', async () => {
    const d = deferred<{ value: number }>();
    const load = vi.fn(() => d.promise);
    const loader = createLazyLoader({ name: 'demo', load });

    const first = loader.load();
    const second = loader.load();

    expect(first).toBe(second);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));

    d.resolve({ value: 1 });
    await expect(first).resolves.toEqual({ value: 1 });
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe('createLazyLoader — failure fallback', () => {
  it('rejects on failure and loadOr resolves to the fallback', async () => {
    const load = vi.fn(async () => {
      throw new Error('boom');
    });
    const loader = createLazyLoader<{ value: number }>({ name: 'demo', load });

    await expect(loader.load()).rejects.toThrow('boom');
    expect(loader.state).toBe('failed');

    await expect(loader.loadOr({ value: -1 })).resolves.toEqual({ value: -1 });
    // Failure is remembered: loadOr does not re-hit the network on every render.
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('reset() clears the failure so a later load can retry', async () => {
    let attempt = 0;
    const load = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('transient');
      return { value: 2 };
    });
    const loader = createLazyLoader({ name: 'demo', load });

    await expect(loader.load()).rejects.toThrow('transient');
    expect(loader.state).toBe('failed');

    loader.reset();
    expect(loader.state).toBe('idle');
    expect(loader.loaded).toBe(false);

    await expect(loader.load()).resolves.toEqual({ value: 2 });
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('createLazyLoader — first-load hint', () => {
  it('fires onFirstLoad once with the size hint, before importing', async () => {
    const onFirstLoad = vi.fn();
    const load = vi.fn(async () => ({ value: 1 }));
    const loader = createLazyLoader({ name: 'KaTeX', sizeHint: '约 1 MB', onFirstLoad, load });

    await loader.load();
    await loader.load();

    expect(onFirstLoad).toHaveBeenCalledTimes(1);
    expect(onFirstLoad).toHaveBeenCalledWith({ name: 'KaTeX', sizeHint: '约 1 MB' });
  });
});

describe('optional module metadata', () => {
  it('exposes loaders with names and size hints', () => {
    expect(katexLoader.name).toBe('KaTeX');
    expect(katexLoader.sizeHint).toBe(KATEX_SIZE_HINT);
    expect(mermaidLoader.name).toBe('Mermaid');
    expect(mermaidLoader.sizeHint).toBe(MERMAID_SIZE_HINT);
  });

  it('has not loaded either package merely by importing the module', () => {
    expect(katexLoader.loaded).toBe(false);
    expect(mermaidLoader.loaded).toBe(false);
  });
});

describe('classifyBlock', () => {
  it('maps math and diagram languages', () => {
    expect(classifyBlock('math')).toBe('math');
    expect(classifyBlock('latex')).toBe('math');
    expect(classifyBlock('KaTeX')).toBe('math');
    expect(classifyBlock('mermaid')).toBe('mermaid');
    expect(classifyBlock('MMD nowrap')).toBe('mermaid');
  });

  it('returns null for unrelated or empty languages', () => {
    expect(classifyBlock('js')).toBeNull();
    expect(classifyBlock('')).toBeNull();
    expect(classifyBlock(undefined)).toBeNull();
  });
});

describe('renderOptionalBlock', () => {
  it('returns null (no load) for a plain code block', async () => {
    const container = document.createElement('div');
    await expect(
      renderOptionalBlock(container, { language: 'typescript', source: 'const x = 1;' }),
    ).resolves.toBeNull();
    expect(container.childNodes).toHaveLength(0);
  });
});

describe('fallback DOM', () => {
  it('shows the original source and is token-styled', () => {
    const el = buildFallback('a + b = c', 'KaTeX 公式');
    expect(el.getAttribute('data-znote-fallback')).toBe('true');
    expect(el.textContent).toContain('a + b = c');
    expect(el.textContent).toContain('KaTeX 公式');
  });

  it('injects a stylesheet that only uses CSS variables', () => {
    document.getElementById('znote-optional-styles')?.remove();
    ensureOptionalStyles();
    const style = document.getElementById('znote-optional-styles');
    expect(style).not.toBeNull();
    expect(style!.textContent).toContain('var(--color-');
    expect(style!.textContent).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});

describe('source invariants', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const sources = [
    ...readdirSync(here)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .map((name) => join(here, name)),
    resolve(here, '../lazy.ts'),
  ];

  it('never statically imports katex or mermaid', () => {
    const staticLib = /(^|\n)\s*import\s+[^\n]*from\s+['"](katex|mermaid)(\/[^'"]*)?['"]/;
    for (const file of sources) {
      const source = readFileSync(file, 'utf8');
      expect(source, `${file} statically imports a heavy optional package`).not.toMatch(staticLib);
    }
  });

  it('uses no hard-coded color literals', () => {
    const colorLiteral = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;
    for (const file of sources) {
      const source = readFileSync(file, 'utf8');
      expect(source, `${file} hard-codes a color instead of using N40 tokens`).not.toMatch(
        colorLiteral,
      );
    }
  });
});
