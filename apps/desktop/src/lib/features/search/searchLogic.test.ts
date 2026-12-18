import { describe, expect, it } from 'vitest';

import {
  EMPTY_RESULT_HINT,
  SYNTAX_HELP,
  directoryPath,
  displaySnippetHtml,
  escapeHtml,
  firstHighlight,
  highlightSnippetHtml,
  hitTargets,
  locateSnippetMatch,
  matchKindLabel,
  parseSnippet,
  snippetHighlights,
  snippetNeedle,
  snippetNeedleAt,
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

describe('hitTargets', () => {
  it('returns every matched target in document order with anchors normalized', () => {
    const targets = [
      { snippet: 'first [x]', anchor: 0 },
      { snippet: 'second [x]', anchor: 1 },
      { snippet: 'third [x]', anchor: 2 },
    ];
    expect(hitTargets({ targets, snippet: 'first [x]' })).toEqual(targets);
    // A copy, so callers cannot mutate the backend payload through the result.
    const copy = hitTargets({ targets, snippet: 'first [x]' });
    expect(copy).not.toBe(targets);
    expect(copy[0]).not.toBe(targets[0]);
  });

  it('defaults a missing or invalid anchor to zero for loose payloads', () => {
    expect(
      hitTargets({
        targets: [{ snippet: 'a [x]' }, { snippet: 'b [x]', anchor: 2 }, { snippet: 'c [x]', anchor: -1 }],
      }),
    ).toEqual([
      { snippet: 'a [x]', anchor: 0 },
      { snippet: 'b [x]', anchor: 2 },
      { snippet: 'c [x]', anchor: 0 },
    ]);
  });

  it('falls back to the single snippet for legacy hits without targets', () => {
    expect(hitTargets({ snippet: 'legacy [hit] here' })).toEqual([
      { snippet: 'legacy [hit] here', anchor: 0 },
    ]);
    expect(hitTargets({ targets: [], snippet: 'only [hit]' })).toEqual([
      { snippet: 'only [hit]', anchor: 0 },
    ]);
  });

  it('returns no targets for a hit without any snippet', () => {
    expect(hitTargets({})).toEqual([]);
    expect(hitTargets({ targets: [], snippet: '' })).toEqual([]);
  });
});

describe('locateSnippetMatch', () => {
  it('finds the single occurrence of the highlighted needle', () => {
    const text = '开头无关\n第二段有 [搜索引擎] 这个词\n结尾';
    const start = locateSnippetMatch(text, '第二段有 [搜索引擎] 这个词');
    expect(start).toBe(text.indexOf('搜索引擎'));
  });

  it('picks the occurrence whose surrounding sentence matches the snippet context', () => {
    const first = '第一段提到 hello world，但这里只是打个招呼。';
    const second = '第三段写着 你好 hello 你好 你好 你好，重复了很多遍。';
    const text = `${first}\n中间段落\n${second}`;
    // Snippet for the later repeated block: "你好 [hello] 你好 你好 你好".
    const later = locateSnippetMatch(text, '你好 [hello] 你好 你好 你好', 0);
    expect(text.slice(later!, later! + 5)).toBe('hello');
    expect(later).toBeGreaterThan(first.length);
    // Snippet for the earlier greeting block picks the earlier occurrence.
    const earlier = locateSnippetMatch(text, '[hello] world，但这里只是打个招呼', 0);
    expect(earlier).toBe(text.indexOf('hello'));
  });

  it('resolves sibling targets with identical context to distinct occurrences by index', () => {
    const text = '重复 hello 重复\n分隔\n重复 hello 重复\n分隔\n重复 hello 重复';
    const snippet = '重复 [hello] 重复';
    const indexes = [0, 1, 2].map((n) => locateSnippetMatch(text, snippet, n));
    expect(indexes).toEqual([
      text.indexOf('hello'),
      text.indexOf('hello', text.indexOf('hello') + 1),
      text.lastIndexOf('hello'),
    ]);
    // An out-of-range preferred index clamps to the last matching occurrence.
    expect(locateSnippetMatch(text, snippet, 99)).toBe(text.lastIndexOf('hello'));
  });

  it('uses the anchored highlight span instead of the last one', () => {
    // One window holds two highlights: the first is this target's anchor, the
    // second is a later match the window happens to include. The text has both
    // words in different paragraphs; anchor 0 must land on the first word and
    // anchor 1 on the second, not both on the last word.
    // The editor's full text has no `[ ]` markers: they only wrap highlights
    // inside snippets.
    const firstPara = '开头第一段：这里是 苹果 的说明，还有更多文字。';
    const secondPara = '后面第三段：那里提到 香蕉 的说明，结尾。';
    const text = `${firstPara}\n中间段落\n${secondPara}`;
    const snippet = '这里是 [苹果] 的说明，还有更多文字。……那里提到 [香蕉]';
    expect(locateSnippetMatch(text, snippet, 0, 0)).toBe(text.indexOf('苹果'));
    expect(locateSnippetMatch(text, snippet, 0, 1)).toBe(text.indexOf('香蕉'));
    // An out-of-range anchor clamps to the last highlighted span.
    expect(locateSnippetMatch(text, snippet, 0, 9)).toBe(text.indexOf('香蕉'));
  });

  it('uses the anchor span context to pick between repeated words in the same note', () => {
    // The same word appears twice; each window snippet has two highlights (its
    // own and the next), and the anchor decides which occurrence is meant.
    const text =
      '甲段：前言甲 关键 尾巴甲，后面还有别的字。\n乙段：前言乙 关键 尾巴乙，不同的上下文。';
    const firstWindow = '前言甲 [关键] 尾巴甲，后面还有别的字。……乙段：前言乙 [关键]';
    const secondWindow = '前言甲 [关键] 尾巴甲，后面还有别的字。……乙段：前言乙 [关键] 尾巴乙';
    expect(locateSnippetMatch(text, firstWindow, 0, 0)).toBe(text.indexOf('关键'));
    expect(locateSnippetMatch(text, secondWindow, 0, 1)).toBe(text.lastIndexOf('关键'));
  });

  it('prefers the occurrence whose context matches the anchored span', () => {
    const text = '前面无关 A 里 目标 上下文一。\n中间分隔\n后面无关 B 里 目标 上下文二。';
    const snippet = '后续窗口 [目标] 上下文二 还有内容 [别词]';
    expect(locateSnippetMatch(text, snippet, 0, 0)).toBe(text.lastIndexOf('目标'));
    expect(locateSnippetMatch(text, snippet, 0, 1)).toBeNull(); // no 别词 in text
  });

  it('tolerates whitespace and punctuation differences around the match', () => {
    const text = '前文介绍\n这是  被压缩\n  的 [marker] 段落，后面还有说明';
    const start = locateSnippetMatch(text, '这是 被压缩 的 [marker] 段落，后面还有说明');
    expect(start).toBe(text.indexOf('marker'));
  });

  it('returns null when the snippet has no highlight or the needle is absent', () => {
    expect(locateSnippetMatch('anything', 'no highlights here')).toBeNull();
    expect(locateSnippetMatch('nothing relevant', 'a [missing] word')).toBeNull();
    expect(locateSnippetMatch('', '[missing]')).toBeNull();
  });
});


describe('displaySnippetHtml', () => {
  it('drops the trailing ellipsis the engine appends to a right-clipped snippet', () => {
    expect(displaySnippetHtml('第 [39] 段…')).toBe('第 <mark class="search-match">39</mark> 段');
    // A highlighted span right before the cut keeps its mark.
    expect(displaySnippetHtml('[alpha][beta]…')).toBe(
      '<mark class="search-match">alpha</mark><mark class="search-match">beta</mark>',
    );
    // A run of ellipses is trimmed down to nothing after the text.
    expect(displaySnippetHtml('正文[hit]……')).toBe(
      '正文<mark class="search-match">hit</mark>',
    );
  });

  it('keeps a leading ellipsis (text clipped on the left) and inner ellipses', () => {
    expect(displaySnippetHtml('…前缀[hit]中间…后缀…')).toBe(
      '…前缀<mark class="search-match">hit</mark>中间…后缀',
    );
    expect(displaySnippetHtml('…[搜索]引擎')).toBe('…<mark class="search-match">搜索</mark>引擎');
  });

  it('escapes text runs and keeps highlight markup identical for snippets without an ellipsis', () => {
    const marked = 'x [<img src=x onerror=alert(1)>] y & z <b>';
    expect(displaySnippetHtml(marked)).toBe(highlightSnippetHtml(marked));
    expect(displaySnippetHtml(marked)).toContain(
      '<mark class="search-match">&lt;img src=x onerror=alert(1)&gt;</mark>',
    );
    expect(displaySnippetHtml(marked)).not.toMatch(/<(?!\/?mark\b)/);
    expect(displaySnippetHtml('array\\[0\\] value')).toBe('array[0] value');
  });

  it('leaves the raw snippet and the location helpers untouched', () => {
    const marked = '…前文 [needle] 后文…';
    expect(displaySnippetHtml(marked).endsWith('…')).toBe(false);
    // Parsing / locating helpers still see the original markers and ellipsis.
    expect(highlightSnippetHtml(marked).endsWith('…')).toBe(true);
    expect(snippetNeedle(marked)).toBe('needle');
    expect(firstHighlight(marked)).toBe('needle');
    expect(locateSnippetMatch('前文 needle 后文。', marked)).toBe(3);
  });
});

describe('snippetHighlights / snippetNeedleAt', () => {
  it('lists every non-empty highlighted span in order', () => {
    expect(snippetHighlights('[alpha] gap [beta] [gamma]')).toEqual(['alpha', 'beta', 'gamma']);
    expect(snippetHighlights('plain text')).toEqual([]);
    expect(snippetHighlights('[] [x]')).toEqual(['x']);
  });

  it('picks the anchor-th highlighted span, clamping out-of-range anchors', () => {
    const marked = '前言 [first] 中间 [second] 结尾 [third]…';
    expect(snippetNeedleAt(marked, 0)).toBe('first');
    expect(snippetNeedleAt(marked, 1)).toBe('second');
    expect(snippetNeedleAt(marked, 2)).toBe('third');
    expect(snippetNeedleAt(marked)).toBe('first');
    expect(snippetNeedleAt(marked, 9)).toBe('third');
    expect(snippetNeedleAt(marked, -3)).toBe('first');
  });

  it('honours escaped literal brackets and returns null when nothing is highlighted', () => {
    expect(snippetNeedleAt('array\\[0\\] then [real] and [next]', 0)).toBe('real');
    expect(snippetNeedleAt('array\\[0\\] then [real] and [next]', 1)).toBe('next');
    expect(snippetNeedleAt('no highlights here', 0)).toBeNull();
    expect(snippetHighlights('a \\[b\\] c')).toEqual([]);
  });
});
