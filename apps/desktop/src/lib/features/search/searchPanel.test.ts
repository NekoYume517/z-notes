import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function readPanelSource(file = 'SearchPanel.tsx'): string {
  const relativePath = `src/lib/features/search/${file}`;
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error('Could not locate SearchPanel.tsx for markup assertions');
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const SOURCE = readPanelSource();
const CSS = readPanelSource('SearchPanel.css');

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
    expect(SOURCE).toContain('displaySnippetHtml(target');
    expect(SOURCE).toContain('matchKindLabel(hit.matched)');
    expect(SOURCE).toContain('directoryPath(tree, hit.node_id)');
  });

  it('highlights snippets through the escaping helper, never raw innerHTML', () => {
    // The snippet markup comes from `displaySnippetHtml` (the escaping
    // `highlightSnippetHtml` renderer minus the backend's trailing ellipsis),
    // which escapes each text run before it inserts the trusted <mark> tags.
    // The old per-segment loop that interpolated the raw text is gone.
    expect(SOURCE).toContain('__html: displaySnippetHtml(');
    expect(SOURCE).not.toContain('__html: highlightSnippetHtml(');
    expect(SOURCE).not.toContain('<mark class="search-match">{segment.text}');
  });

  it('no longer renders a hover preview card under the results', () => {
    expect(SOURCE).not.toContain('NoteHoverPreview');
    expect(SOURCE).not.toContain('hover-card');
    expect(SOURCE).not.toContain('data-preview-index');
    expect(SOURCE).not.toContain('handlePreviewOver');
    expect(SOURCE).not.toContain('hits[preview]');
    expect(CSS).not.toContain('.hover-card');
  });

  it('styles matched text as a text-selection highlight instead of bold accent text', () => {
    expect(CSS).toMatch(
      /\.palette\.search-panel mark,\s*\.palette\.search-panel \.search-match \{/,
    );
    const highlightRule =
      CSS.match(/\.palette\.search-panel mark,\s*\.palette\.search-panel \.search-match \{([^}]*)\}/)?.[1] ??
      '';
    expect(highlightRule).toContain('background: var(--color-selection)');
    expect(highlightRule).toContain('color: inherit');
    expect(highlightRule).toContain('font-weight: inherit');
    expect(highlightRule).not.toContain('font-weight: 700');
    expect(highlightRule).not.toContain('--color-accent');
  });

  it('nests multi-target hits in a collapsible target tree', () => {
    expect(SOURCE).toContain('hitTargets');
    expect(SOURCE).toContain("role=\"group\"");
    expect(SOURCE).toContain('className="search-targets"');
    expect(SOURCE).toContain('aria-expanded={!isCollapsed}');
    expect(SOURCE).toContain('aria-label={isCollapsed ? \'展开匹配\' : \'折叠匹配\'}');
    expect(SOURCE).toContain('search-target-toggle');
    expect(SOURCE).toContain('search-target-row');
    expect(SOURCE).toContain('search-target-count');
    expect(SOURCE).toContain('targetIndex: number | null');
    expect(SOURCE).toContain('onopen(hit, targets[targetIndex], targetIndex)');
    // A single-target hit keeps its inline snippet (no tree).
    expect(SOURCE).toContain('{!multi && targets[0] && (');
    expect(SOURCE).toContain('className="search-target-fold" inert={isCollapsed}');
    expect(CSS).toContain('grid-template-rows: 0fr');
    expect(CSS).toContain('grid-template-rows: 1fr');
  });

  it('clips each target context to three lines without an ellipsis and fades only the first line start and last line end', () => {
    const snippetRule = CSS.match(/\.palette\.search-panel \.search-snippet \{([^}]*)\}/)?.[1] ?? '';
    // Three-line height clip: the mask fade signals the cut, so no line-clamp
    // and no text-overflow ellipsis is drawn at the end of the third line.
    expect(snippetRule).toContain('--search-snippet-lines: 3');
    expect(snippetRule).toContain('--search-snippet-line-height: 1.55');
    expect(snippetRule).toContain(
      'max-height: calc(var(--search-snippet-lines) * var(--search-snippet-line-height) * 1em)',
    );
    expect(snippetRule).toContain('line-height: var(--search-snippet-line-height)');
    expect(snippetRule).toContain('overflow: hidden');
    expect(snippetRule).not.toContain('-webkit-line-clamp');
    expect(snippetRule).not.toContain('line-clamp');
    expect(snippetRule).not.toContain('ellipsis');
    expect(snippetRule).toContain('text-overflow: clip');
    expect(snippetRule).not.toContain('display: -webkit-box');
    // Font size stays 13px so 3 × 1.55 × 13px = three full lines.
    expect(snippetRule).toContain('font-size: 13px');

    // Corner-only fade: one line-height tall bands anchored to the top-left
    // (first line start) and the bottom-right (last line end), cut out of an
    // opaque base with `subtract` (prefixed `source-out`) so the middle lines
    // keep fully opaque, crisp edges.
    expect(snippetRule).toContain('--search-snippet-line: calc(var(--search-snippet-line-height) * 1em)');
    expect(snippetRule).toContain('--search-snippet-fade: 14px');
    const maskBlock = snippetRule.slice(snippetRule.indexOf('mask-image:'));
    expect(maskBlock).toContain('linear-gradient(black, black)');
    expect(maskBlock).toContain(
      'linear-gradient(to right, black 0, transparent var(--search-snippet-fade))',
    );
    expect(maskBlock).toContain(
      'linear-gradient(to left, black 0, transparent var(--search-snippet-fade))',
    );
    expect(snippetRule).toMatch(
      /mask-size:\s*100% 100%,\s*100% var\(--search-snippet-line\),\s*100% var\(--search-snippet-line\);/,
    );
    expect(snippetRule).toMatch(/mask-position:\s*0 0,\s*0 0,\s*0 100%;/);
    expect(snippetRule).toMatch(/mask-repeat:\s*no-repeat,\s*no-repeat,\s*no-repeat;/);
    expect(snippetRule).toMatch(/mask-composite:\s*subtract,\s*add,\s*add;/);
    expect(snippetRule).toMatch(
      /-webkit-mask-composite:\s*source-out,\s*source-over,\s*source-over;/,
    );
    expect(snippetRule).toContain('-webkit-mask-image:');
    // The old full-height left/right fade across every line is gone: no
    // `calc(100% - 14px)` pair and no single `to right` ramp spanning both edges.
    expect(snippetRule).not.toContain('calc(100% - 14px)');
    expect(snippetRule).not.toMatch(/to right, transparent 0, black 14px/);
    expect(snippetRule).not.toContain('destination-out');
    // The tree connects targets with a vertical guide line.
    const treeRule = CSS.match(/\.palette\.search-panel ul\.search-targets \{([^}]*)\}/)?.[1] ?? '';
    expect(treeRule).toContain('border-left: 1px solid var(--color-border)');
    expect(treeRule).toContain('margin: 0 0 6px 26px');
  });

  it('offers an actionable empty hint and keeps the hand-written grammar help as a quiet hint', () => {
    expect(SOURCE).toContain('EMPTY_RESULT_HINT');
    expect(SOURCE).toContain('SYNTAX_HELP');
    // The hint moved out of its own full-width row into the option bar as a
    // small muted line under the controls, so the hand-written syntax stays
    // discoverable while the controls do the visual work.
    expect(SOURCE).toMatch(/<p className="search-syntax"[^>]*>\s*\{SYNTAX_HELP\}\s*<\/p>/);
    expect(SOURCE).toContain('className="search-controls"');
    expect(CSS).toMatch(/\.palette\.search-panel \.search-controls \.search-syntax \{/);
    expect(CSS).toMatch(/\.palette\.search-panel \.search-controls \.search-syntax \{\s*flex: 1 1 100%;/);
    expect(CSS).toMatch(/\.palette\.search-panel \.search-controls \.search-syntax \{[^}]*font-size: 11px/);
  });

  it('replaces the old syntax row with a sort select and multi-select match-mode chips', () => {
    // Sort: a labelled select with the three ordering options, default relevance.
    expect(SOURCE).toContain('aria-label="排序方式"');
    expect(SOURCE).toContain('SEARCH_SORT_OPTIONS.map');
    expect(SOURCE).toContain('SEARCH_FIELD_OPTIONS.map');
    expect(SOURCE).toContain('role="group" aria-label="搜索选项"');
    expect(SOURCE).toContain('role="group" aria-label="匹配模式"');
    // Chips: toggle buttons with aria-pressed; the last lit chip cannot be
    // switched off (toggleField keeps a non-empty selection).
    expect(SOURCE).toContain('aria-pressed={on}');
    expect(SOURCE).toContain('search-field-chip');
    expect(SOURCE).toContain('toggleField');
    expect(SOURCE).toContain('if (previous.length <= 1) return previous;');
    // Defaults: relevance ordering and all four fields lit.
    expect(SOURCE).toContain('useState<SearchSortOptionValue>(DEFAULT_SEARCH_SORT)');
    expect(SOURCE).toContain('useState<SearchFieldOptionValue[]>(() => [...ALL_SEARCH_FIELDS])');
    // Option changes re-run the search through the runner with the current
    // sort and selected fields.
    expect(SOURCE).toContain(
      'searchApi.search(dbPath, value, 50, null, { sort, fields: [...fields] })',
    );
    expect(SOURCE).toContain('sort, fieldsKey]');
    // The query string itself is never rewritten by the controls.
    expect(SOURCE).toContain('runner.schedule(query)');
    // CSS: chips/select use design tokens only and the bar wraps on narrow panes.
    const controlsRule = CSS.match(/\.search-panel \.search-controls \{([^}]*)\}/)?.[1] ?? '';
    expect(controlsRule).toContain('flex-wrap: wrap');
    expect(controlsRule).toContain('min-width: 0');
    expect(CSS).toMatch(/\.palette\.search-panel \.search-field-chip\.active[^{]*\{[^}]*background: var\(--color-accent-soft\)/);
    expect(CSS).toMatch(/\.palette\.search-panel \.search-sort-select \{[^}]*background: var\(--color-surface\)/);
  });

  it('passes the clicked target with its anchor through onopen', () => {
    expect(SOURCE).toContain('onopen(hit, targets[targetIndex], targetIndex)');
    expect(SOURCE).toContain('hitTargets(hit)');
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
    expect(SOURCE).toContain('choose(effectiveIndex)');
  });

  it('stays a self-contained lazy chunk (no static editor import)', () => {
    expect(SOURCE).not.toMatch(/from '\.\.\/editor\//);
    expect(SOURCE).not.toMatch(/from '\.\.\/graph\//);
  });
});
