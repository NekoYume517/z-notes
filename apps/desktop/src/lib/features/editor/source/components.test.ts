/**
 * Source-mode component contract tests (node N15).
 *
 * The project's component tests assert structural contracts from the
 * component source rather than mounting Svelte (see `nodeviews/wiring.test.ts`).
 * Behavioural coverage for the actual conversion lives in `convert.test.ts`
 * and `session.test.ts`; this file pins the component wiring: the toggle enters
 * through `docToSourceMarkdown`, returns through `sourceMarkdownToEditorDoc`,
 * reports the document through `onDocChange`, and exposes the textarea with an
 * accessible name.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));

function read(name: string): string {
  return readFileSync(resolve(here, name), 'utf8');
}

describe('SourceMode component', () => {
  const source = read('SourceMode.svelte');

  it('serializes on enter and parses on exit', () => {
    expect(source).toContain('docToSourceMarkdown(doc)');
    expect(source).toContain('sourceMarkdownToEditorDoc(markdown)');
    expect(source).toContain('onDocChange?.(result.doc)');
  });

  it('renders the source editor only in source mode', () => {
    expect(source).toMatch(/\{#if sourceMode\}[\s\S]*<SourceEditor/);
    expect(source).toMatch(/\{:else if rich\}/);
  });

  it('exposes the toggle state to assistive technology', () => {
    expect(source).toContain('aria-pressed={sourceMode}');
    expect(source).toContain('role="toolbar"');
  });

  it('works around a missing rich snippet instead of crashing', () => {
    expect(source).toContain('没有可显示的编辑器');
  });
});

describe('SourceEditor component', () => {
  const source = read('SourceEditor.svelte');

  it('is a dependency-free textarea with an accessible name', () => {
    expect(source).toContain('<textarea');
    expect(source).toContain('aria-label={ariaLabel}');
    expect(source).toContain('spellcheck="false"');
  });

  it('reports every keystroke to the owner', () => {
    expect(source).toContain('oninput?.(event.currentTarget.value)');
  });

  it('warns about constructs the source view degrades', () => {
    expect(source).toContain('role="status"');
    expect(source).toContain('issues');
  });
});
