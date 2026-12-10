import { describe, expect, it } from 'vitest';

import {
  EMPTY_RESULT_HINT,
  SYNTAX_HELP,
  directoryPath,
  firstHighlight,
  matchKindLabel,
  parseSnippet,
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
