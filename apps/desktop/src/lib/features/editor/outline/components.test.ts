/**
 * Outline / word-count component contract tests (node N15).
 *
 * Structural assertions only (the project mounts no Svelte in unit tests):
 * extraction/nesting is covered in `headings.test.ts`, the active rule in
 * `active.test.ts`, and the numbers in `word-count.test.ts`. Here we pin the
 * component wiring — tree rendering, click reporting, active highlight and the
 * code-block note.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));

function read(name: string): string {
  return readFileSync(resolve(here, name), 'utf8');
}

describe('OutlinePanel component', () => {
  const source = read('OutlinePanel.svelte');

  it('renders the flattened heading tree', () => {
    expect(source).toContain('flattenOutline(items)');
    expect(source).toMatch(/\{#each rows as row \(row\.item\.id\)\}/);
    expect(source).toContain('--depth:');
  });

  it('reports clicks with the heading (whose pos the host scrolls to)', () => {
    expect(source).toContain('onselect?.(row.item)');
    expect(source).toContain('type="button"');
  });

  it('marks the active heading for assistive technology', () => {
    expect(source).toContain("aria-current={row.item.id === activeId ? 'location' : undefined}");
    expect(source).toContain('.entry.active');
  });

  it('shows an empty state', () => {
    expect(source).toContain('还没有标题');
  });

  it('uses a navigation landmark with a label', () => {
    expect(source).toContain('<nav class="outline" aria-label={ariaLabel}>');
  });
});

describe('WordCount component', () => {
  const source = read('WordCount.svelte');

  it('shows both totals', () => {
    expect(source).toContain('count.characters');
    expect(source).toContain('count.words');
    expect(source).toContain('字符');
    expect(source).toContain('词');
  });

  it('names the CJK / Latin split in the tooltip', () => {
    expect(source).toContain('count.cjkCharacters');
    expect(source).toContain('count.latinWords');
    expect(source).toContain('title={detail}');
  });

  it('notes excluded code blocks only when there are any', () => {
    expect(source).toContain('{#if count.codeCharacters > 0}');
    expect(source).toContain('不含代码块');
  });
});
