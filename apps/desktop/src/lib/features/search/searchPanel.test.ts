import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Structural contract for SearchPanel.svelte (N23).
 *
 * This Vitest setup compiles Svelte for the client while `svelte` resolves to
 * the server runtime, so mounting the component is not reliable here. Like the
 * shell markup tests, we assert the source contract directly.
 */
function readPanelSource(file = 'SearchPanel.svelte'): string {
  const relativePath = `src/lib/features/search/${file}`;
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error('Could not locate SearchPanel.svelte for markup assertions');
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const SOURCE = readPanelSource();

describe('SearchPanel structure', () => {
  it('is a modal dialog with a combobox input and a listbox', () => {
    expect(SOURCE).toContain('role="dialog"');
    expect(SOURCE).toContain('aria-modal="true"');
    expect(SOURCE).toContain('role="combobox"');
    expect(SOURCE).toContain('role="listbox"');
    expect(SOURCE).toContain('role="option"');
    expect(SOURCE).toContain('aria-activedescendant');
  });

  it('debounces through SearchRunner', () => {
    expect(SOURCE).toContain('new SearchRunner(');
    expect(SOURCE).toContain('SEARCH_DEBOUNCE_MS');
    expect(SOURCE).toContain('runner.schedule(');
    expect(SOURCE).toContain('runner.dispose()');
  });

  it('renders title, highlighted snippet, directory and match tier', () => {
    expect(SOURCE).toContain('highlightSnippetHtml(hit.snippet)');
    expect(SOURCE).toContain('matchKindLabel(hit.matched)');
    expect(SOURCE).toContain('directoryPath(tree, hit.node_id)');
  });

  it('highlights snippets through the escaping helper, never raw innerHTML', () => {
    // The snippet markup comes from `highlightSnippetHtml`, which escapes each
    // text run before it inserts the trusted <mark> tags. The old per-segment
    // loop that interpolated the raw text is gone.
    expect(SOURCE).toContain('{@html highlightSnippetHtml(hit.snippet)}');
    expect(SOURCE).not.toContain('<mark class="search-match">{segment.text}');
  });

  it('shows a hover preview for a result via delegated events (N72)', () => {
    expect(SOURCE).toContain('data-preview-index');
    expect(SOURCE).toContain('onmouseover={handlePreviewOver}');
    expect(SOURCE).toContain('<NoteHoverPreview');
    expect(SOURCE).toContain('title={hit.title}');
  });

  it('offers an actionable empty hint and one-line grammar help', () => {
    expect(SOURCE).toContain('EMPTY_RESULT_HINT');
    expect(SOURCE).toContain('SYNTAX_HELP');
    expect(SOURCE).toContain('<p class="search-syntax">{SYNTAX_HELP}</p>');
  });

  it('binds aria-expanded to the real listbox state, not a constant true', () => {
    expect(SOURCE).not.toContain('aria-expanded="true"');
    expect(SOURCE).toContain('aria-expanded={');
  });

  it('shows the empty hint from one merged branch, not duplicated conditions', () => {
    const hintUses = SOURCE.match(/\{EMPTY_RESULT_HINT\}/g) ?? [];
    expect(hintUses).toHaveLength(1);
  });

  it('handles ↑/↓, Enter and Escape', () => {
    expect(SOURCE).toContain("event.key === 'Escape'");
    expect(SOURCE).toContain("event.key === 'ArrowDown'");
    expect(SOURCE).toContain("event.key === 'ArrowUp'");
    expect(SOURCE).toContain("event.key === 'Enter'");
    expect(SOURCE).toContain('onclose()');
    expect(SOURCE).toContain('choose(activeIndex)');
  });

  it('stays a self-contained lazy chunk (no static editor import)', () => {
    expect(SOURCE).not.toMatch(/from '\.\.\/editor\//);
    expect(SOURCE).not.toMatch(/from '\.\.\/graph\//);
  });
});
