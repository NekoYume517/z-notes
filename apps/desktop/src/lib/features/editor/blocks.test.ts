/**
 * Block tree -> Markdown tests (node N63).
 *
 * The input mirrors what `blocks_for_node` returns: a flat list whose order is
 * `(parent_block_id, sort, id)`, i.e. children arrive after every top-level
 * block. These tests pin the tree rebuild, the container spelling (lists,
 * quotes), props recovery and the total degradation for missing parents and
 * cycles.
 */
import { describe, expect, it } from 'vitest';

import {
  blocksToMarkdown,
  blocksToMarkdownWithIssues,
  type StoredBlock,
} from './blocks';

function block(
  overrides: Partial<StoredBlock> & Pick<StoredBlock, 'id' | 'content'>,
): StoredBlock {
  return {
    block_type: 'paragraph',
    sort: 0,
    props: '{}',
    parent_block_id: null,
    ...overrides,
  };
}

describe('blocksToMarkdown', () => {
  it('spells a flat note with heading/code/task props', () => {
    const blocks = [
      block({ id: 1, sort: 0, block_type: 'heading', props: '{"level":2}', content: 'Title' }),
      block({ id: 2, sort: 1, content: 'Body text' }),
      block({
        id: 3,
        sort: 2,
        block_type: 'code',
        props: '{"language":"ts"}',
        content: 'const x = 1;',
      }),
      block({ id: 4, sort: 3, block_type: 'task', props: '{"checked":true}', content: 'done' }),
    ];

    expect(blocksToMarkdown(blocks)).toBe(
      ['## Title', 'Body text', '```ts\nconst x = 1;\n```', '- [x] done'].join('\n\n'),
    );
  });

  it('indents a list item’s child blocks by two columns, two levels deep', () => {
    const blocks = [
      block({ id: 1, sort: 0, block_type: 'bullet', content: 'parent' }),
      block({ id: 2, sort: 0, block_type: 'bullet', parent_block_id: 1, content: 'child' }),
      block({ id: 3, sort: 1, parent_block_id: 2, content: 'deep paragraph' }),
    ];

    expect(blocksToMarkdown(blocks)).toBe(
      '- parent\n\n  - child\n\n    deep paragraph',
    );
  });

  it('indents ordered-list children by the marker width', () => {
    const blocks = [
      block({ id: 1, sort: 0, block_type: 'ordered', content: 'one' }),
      block({ id: 2, sort: 0, parent_block_id: 1, content: 'detail' }),
    ];

    expect(blocksToMarkdown(blocks)).toBe('1. one\n\n   detail');
  });

  it('keeps quote children inside the same `>` block', () => {
    const blocks = [
      block({
        id: 1,
        sort: 0,
        block_type: 'quote',
        content: 'first line\nsecond line',
      }),
      block({ id: 2, sort: 0, parent_block_id: 1, content: 'nested' }),
    ];

    expect(blocksToMarkdown(blocks)).toBe(
      '> first line\n> second line\n>\n> nested',
    );
  });

  it('attaches a child that is supplied before its parent', () => {
    const child = block({
      id: 7,
      sort: 0,
      block_type: 'bullet',
      parent_block_id: 9,
      content: 'child',
    });
    const parent = block({ id: 9, sort: 0, block_type: 'bullet', content: 'parent' });

    expect(blocksToMarkdown([child, parent])).toBe('- parent\n\n  - child');
  });

  it('orders siblings by sort, then by id when sort ties', () => {
    const blocks = [
      block({ id: 30, sort: 0, content: 'third' }),
      block({ id: 10, sort: 0, content: 'first' }),
      block({ id: 20, sort: 0, content: 'second' }),
      block({ id: 5, sort: -1, content: 'zeroth' }),
    ];

    expect(blocksToMarkdown(blocks)).toBe('zeroth\n\nfirst\n\nsecond\n\nthird');
  });

  it('promotes a block whose parent is missing and records an issue', () => {
    const result = blocksToMarkdownWithIssues([
      block({ id: 1, sort: 0, content: 'top' }),
      block({ id: 2, sort: 1, parent_block_id: 404, content: 'orphan' }),
    ]);

    expect(result.markdown).toBe('top\n\norphan');
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({
      kind: 'missing_parent',
      blockId: 2,
      parentId: 404,
    });
  });

  it('breaks a parent cycle without losing either block', () => {
    const result = blocksToMarkdownWithIssues([
      block({ id: 1, sort: 0, parent_block_id: 2, content: 'A' }),
      block({ id: 2, sort: 1, parent_block_id: 1, content: 'B' }),
      block({ id: 3, sort: 2, parent_block_id: 2, content: 'C' }),
    ]);

    // A is promoted; B and C keep their hierarchy below it. Each body appears
    // exactly once.
    expect(result.markdown).toBe('A\n\nB\n\nC');
    expect(result.markdown.match(/A/g)).toHaveLength(1);
    expect(result.markdown.match(/B/g)).toHaveLength(1);
    expect(result.markdown.match(/C/g)).toHaveLength(1);
    expect(result.issues).toEqual([
      expect.objectContaining({ kind: 'parent_cycle', blockId: 1, parentId: 2 }),
    ]);
  });

  it('handles a self-referencing parent as a cycle', () => {
    const result = blocksToMarkdownWithIssues([
      block({ id: 1, sort: 0, parent_block_id: 1, content: 'self' }),
    ]);

    expect(result.markdown).toBe('self');
    expect(result.issues).toEqual([
      expect.objectContaining({ kind: 'parent_cycle', blockId: 1, parentId: 1 }),
    ]);
  });

  it('renders a task_list container through its task_item children', () => {
    const blocks = [
      block({ id: 1, sort: 0, block_type: 'task_list', content: '' }),
      block({
        id: 2,
        sort: 0,
        block_type: 'task_item',
        parent_block_id: 1,
        props: '{"checked":true}',
        content: 'done',
      }),
      block({
        id: 3,
        sort: 1,
        block_type: 'task_item',
        parent_block_id: 1,
        props: '{}',
        content: 'todo',
      }),
    ];

    expect(blocksToMarkdown(blocks)).toBe('- [x] done\n\n- [ ] todo');
  });

  it('emits a table block’s stored GFM source unchanged', () => {
    const table = '| a | b |\n| - | - |\n| 1 | 2 |';
    expect(
      blocksToMarkdown([block({ id: 1, sort: 0, block_type: 'table', content: table })]),
    ).toBe(table);
  });

  it('is byte-for-byte compatible with the write_note single-paragraph path', () => {
    const source = '# Title\n\n- one\n- two\n\n```py\nprint(1)\n```\n';
    expect(
      blocksToMarkdown([block({ id: 1, sort: 0, content: source, props: '{}' })]),
    ).toBe(source);
  });

  it('skips empty blocks but keeps surrounding content', () => {
    const blocks = [
      block({ id: 1, sort: 0, content: 'before' }),
      block({ id: 2, sort: 1, content: '   ' }),
      block({ id: 3, sort: 2, content: 'after' }),
    ];

    expect(blocksToMarkdown(blocks)).toBe('before\n\nafter');
  });
});
