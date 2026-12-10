import { describe, expect, it } from 'vitest';

import {
  EMPTY_RESULT_HINT,
  SYNTAX_HELP,
  directoryPath,
  escapeHtml,
  firstHighlight,
  highlightSnippetHtml,
  matchKindLabel,
  parseSnippet,
  snippetNeedle,
  type TreeEntryLike,
} from './searchLogic';

describe('parseSnippet', () => {
  it('turns the engine markers into highlight segments', () => {
    expect(parseSnippet('leading [search] engine')).toEqual([
      { text: 'leading ', hit: false },
      { text: 'search', hit: true },
      { text: ' engine', hit: false },
    ]);
  });

  it('supports several highlighted spans', () => {
    expect(parseSnippet('[alpha] and [beta]')).toEqual([
      { text: 'alpha', hit: true },
      { text: ' and ', hit: false },
      { text: 'beta', hit: true },
    ]);
  });

  it('keeps a stray closing bracket literal and an open bracket tolerant', () => {
    expect(parseSnippet('a ]b')).toEqual([{ text: 'a ]b', hit: false }]);
    expect(parseSnippet('start [tail')).toEqual([
      { text: 'start ', hit: false },
      { text: 'tail', hit: true },
    ]);
  });

  it('handles an empty snippet', () => {
    expect(parseSnippet('')).toEqual([]);
  });

  it('treats escaped brackets as literal text, not markers', () => {
    expect(parseSnippet('array\\[0\\] ok')).toEqual([{ text: 'array[0] ok', hit: false }]);
  });

  it('does not mistake an escaped link for a highlight', () => {
    expect(parseSnippet('see \\[link\\](url) then [target]')).toEqual([
      { text: 'see [link](url) then ', hit: false },
      { text: 'target', hit: true },
    ]);
  });

  it('round-trips a literal backslash before a bracket', () => {
    expect(parseSnippet('a\\\\\\[b')).toEqual([{ text: 'a\\[b', hit: false }]);
  });

  it('round-trips a literal backslash escape', () => {
    expect(parseSnippet('a\\\\b')).toEqual([{ text: 'a\\b', hit: false }]);
  });

  it('leaves a control character literal', () => {
    expect(parseSnippet('x\u0001y')).toEqual([{ text: 'x\u0001y', hit: false }]);
  });
});

describe('snippetNeedle', () => {
  it('returns the real highlighted term, ignoring an escaped literal link', () => {
    expect(snippetNeedle('see \\[link\\](url) then [target]')).toBe('target');
  });

  it('ignores an escaped literal bracket pair around a zero', () => {
    expect(snippetNeedle('array\\[0\\] then [target]')).toBe('target');
  });

  it('picks the last highlighted span when several are marked', () => {
    expect(snippetNeedle('a [x] b [y]')).toBe('y');
  });

  it('returns null when nothing is highlighted', () => {
    expect(snippetNeedle('plain \\[escaped\\] text')).toBeNull();
  });
});

describe('firstHighlight', () => {
  it('returns the first marked span', () => {
    expect(firstHighlight('x [one] y [two]')).toBe('one');
  });

  it('returns null when nothing is marked', () => {
    expect(firstHighlight('plain text')).toBeNull();
  });
});

describe('matchKindLabel', () => {
  it('maps the wire kinds to Chinese labels', () => {
    expect(matchKindLabel('title')).toBe('标题');
    expect(matchKindLabel('tag')).toBe('标签');
    expect(matchKindLabel('body')).toBe('正文');
    expect(matchKindLabel('anything-else')).toBe('正文');
  });

  it('labels OCR attachment hits (N47) instead of falling back to 正文', () => {
    expect(matchKindLabel('attachment')).toBe('附件');
  });
});

describe('directoryPath', () => {
  const tree: TreeEntryLike[] = [
    { node: { id: 1, parent_id: null, title: '项目', node_type: 'folder' } },
    { node: { id: 2, parent_id: 1, title: '子目录', node_type: 'folder' } },
    { node: { id: 3, parent_id: 2, title: '路线图', node_type: 'note' } },
    { node: { id: 4, parent_id: null, title: '根笔记', node_type: 'note' } },
  ];

  it('joins ancestor folder titles root-first', () => {
    expect(directoryPath(tree, 3)).toBe('项目 / 子目录');
  });

  it('reports the root for a top-level note', () => {
    expect(directoryPath(tree, 4)).toBe('根目录');
  });

  it('returns an empty string for an unknown note', () => {
    expect(directoryPath(tree, 999)).toBe('');
  });

  it('survives a cyclic parent chain', () => {
    const cyclic: TreeEntryLike[] = [
      { node: { id: 10, parent_id: 11, title: 'A', node_type: 'folder' } },
      { node: { id: 11, parent_id: 10, title: 'B', node_type: 'folder' } },
      { node: { id: 12, parent_id: 10, title: 'note', node_type: 'note' } },
    ];
    expect(() => directoryPath(cyclic, 12)).not.toThrow();
  });
});

describe('help copy', () => {
  it('keeps the empty hint actionable and the syntax help to one line', () => {
    expect(EMPTY_RESULT_HINT).toContain('tag:');
    expect(SYNTAX_HELP).toContain('tag:');
    expect(SYNTAX_HELP).toContain('path:');
    expect(SYNTAX_HELP).toContain('ext:');
    expect(SYNTAX_HELP).not.toContain('\n');
  });
});

describe('escapeHtml', () => {
  it('escapes every HTML metacharacter', () => {
    expect(escapeHtml(`<script>alert("x & y")</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x &amp; y&quot;)&lt;/script&gt;',
    );
    expect(escapeHtml(`it's <b>`)).toBe('it&#39;s &lt;b&gt;');
  });

  it('leaves ordinary text (including brackets) untouched', () => {
    expect(escapeHtml('普通 [文字] 100%')).toBe('普通 [文字] 100%');
  });
});

describe('highlightSnippetHtml', () => {
  /** Only `<mark class="search-match">` / `</mark>` tags may survive. */
  const OTHER_TAG = /<(?!\/?mark\b)/;

  it('escapes injected markup before inserting highlight tags', () => {
    const html = highlightSnippetHtml('x [<img src=x onerror=alert(1)>] y');
    expect(html).toContain('<mark class="search-match">&lt;img src=x onerror=alert(1)&gt;</mark>');
    expect(html).not.toMatch(OTHER_TAG);
  });

  it('escapes & < > in plain runs', () => {
    expect(highlightSnippetHtml('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d');
  });

  it('renders several merged spans and keeps inter-span text', () => {
    expect(highlightSnippetHtml('[alpha][beta] gap [gamma]')).toBe(
      '<mark class="search-match">alpha</mark>' +
        '<mark class="search-match">beta</mark>' +
        ' gap ' +
        '<mark class="search-match">gamma</mark>',
    );
  });

  it('highlights CJK text without splitting characters', () => {
    expect(highlightSnippetHtml('前缀[搜索引擎]后缀')).toBe(
      '前缀<mark class="search-match">搜索引擎</mark>后缀',
    );
  });

  it('is tolerant of literal square brackets in the body and never injects tags', () => {
    // Unbalanced brackets stay literal; a balanced pair is treated as a marker
    // by the tolerant parser but is still fully escaped, so no tag leaks.
    const html = highlightSnippetHtml('array[0] ok ] tail');
    expect(html).toContain('ok');
    expect(html).toContain(']');
    expect(html).not.toMatch(OTHER_TAG);
  });

  it('renders an escaped literal bracket pair as text, never as a highlight', () => {
    expect(highlightSnippetHtml('array\\[0\\] value')).toBe('array[0] value');
  });

  it('keeps escaped brackets literal even next to injected markup', () => {
    const html = highlightSnippetHtml('x \\[<img src=x>\\] y [hit]');
    expect(html).toContain('x [&lt;img src=x&gt;] y ');
    expect(html).toContain('<mark class="search-match">hit</mark>');
    expect(html).not.toMatch(OTHER_TAG);
  });
});
