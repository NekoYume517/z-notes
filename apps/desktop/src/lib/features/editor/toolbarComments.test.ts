import { describe, expect, it, vi } from 'vitest';
import {
  createToolbarGroups,
  planEditorToolbar,
  TOOLBAR_TOOL_WEIGHTS,
} from './toolbarConfig';

function groupsWithComments(options: { canAdd?: boolean; panelOpen?: boolean; count?: number } = {}) {
  const add = vi.fn();
  const toggle = vi.fn();
  const groups = createToolbarGroups({
    exec: () => {},
    getActive: () => ({}),
    runLink: () => {},
    pickAttachment: () => {},
    comments: {
      canAdd: options.canAdd ?? true,
      panelOpen: options.panelOpen ?? false,
      count: options.count ?? 2,
      add,
      toggle,
    },
  });
  return { groups, add, toggle };
}

describe('toolbar comment tools', () => {
  it('appends a comment group last so its tools sit left of the overflow button', () => {
    const { groups } = groupsWithComments();
    expect(groups.map((group) => group.label)).toEqual(['文本样式', '列表', '对齐', '插入', '评论']);
    const comments = groups.at(-1)!;
    expect(comments.items.map((item) => item.key)).toEqual(['comment-add', 'comment']);
    expect(comments.items[0].label).toBe('添加评论');
    expect(comments.items[1].label).toBe('评论');
    expect(comments.items[1].extraClass).toBe('collab-toggle');
    expect(comments.items[1].badge).toBe(2);
  });

  it('offers only the toggle to a read-only session', () => {
    const { groups } = groupsWithComments({ canAdd: false });
    const comments = groups.at(-1)!;
    expect(comments.items.map((item) => item.key)).toEqual(['comment']);
  });

  it('wires add, toggle, pressed state and badge from the live collaboration state', () => {
    const { groups, add, toggle } = groupsWithComments({ panelOpen: true, count: 3 });
    const comments = groups.at(-1)!;
    comments.items[0].run();
    comments.items[1].run();
    expect(add).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(comments.items[1].active?.()).toBe(true);
    expect(comments.items[1].badge).toBe(3);
  });

  it('gives comments weights so narrow bars collapse them into the overflow menu', () => {
    expect(TOOLBAR_TOOL_WEIGHTS.comment).toBeGreaterThan(TOOLBAR_TOOL_WEIGHTS.hr ?? 0);
    expect(TOOLBAR_TOOL_WEIGHTS['comment-add']).toBeGreaterThan(TOOLBAR_TOOL_WEIGHTS.hr ?? 0);
    expect(TOOLBAR_TOOL_WEIGHTS.comment).toBeLessThan(TOOLBAR_TOOL_WEIGHTS.bold ?? 0);

    const { groups } = groupsWithComments();
    const narrow = planEditorToolbar({
      groups,
      orientation: 'horizontal',
      available: 120,
      overflowOpen: false,
    });
    expect(narrow.hiddenToolKeys.has('comment')).toBe(true);
    expect(narrow.hiddenToolKeys.has('comment-add')).toBe(true);
    const hiddenComments = narrow.overflowMenuGroups.find((group) => group.label === '评论');
    expect(hiddenComments?.items.map((item) => item.key)).toEqual(['comment-add', 'comment']);
    expect(hiddenComments?.items.find((item) => item.key === 'comment')?.badge).toBe(2);

    const wide = planEditorToolbar({
      groups,
      orientation: 'horizontal',
      available: 2000,
      overflowOpen: false,
    });
    expect(wide.hiddenToolKeys.size).toBe(0);
  });
});
