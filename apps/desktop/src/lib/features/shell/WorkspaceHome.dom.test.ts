import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NodeDto, TreeEntryDto } from '../../ipc/bindings';
import { NotesStore } from '../../stores/notes';
import WorkspaceHome from './WorkspaceHome';

function node(
  id: number,
  parentId: number | null,
  nodeType: string,
  title: string,
  updatedAt = '2026-12-16T00:00:00.000Z',
): NodeDto {
  return {
    id,
    uid: `uid-${id}`,
    parent_id: parentId,
    node_type: nodeType,
    title,
    icon: null,
    sort: id,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: updatedAt,
    deleted: false,
  };
}

function entry(n: NodeDto, depth = 0): TreeEntryDto {
  return { node: n, depth };
}

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
  document.body.innerHTML = '';
});

function mount(tree: TreeEntryDto[], activeNoteId: number | null = null) {
  const store = new NotesStore({} as never, {} as never);
  store.tree = tree;
  const open = vi.fn();
  const create = vi.fn();
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(WorkspaceHome, {
        store,
        activeNoteId,
        open,
        create,
      }),
    ),
  );
  cleanup = () => {
    root.unmount();
    target.remove();
  };
  return { target, open, create };
}

describe('WorkspaceHome recent edits pane', () => {
  it('lists every note by latest edit, including root-level notes, with its folder path', () => {
    const tree = [
      entry(node(1, null, 'folder', '项目'), 0),
      entry(node(2, 1, 'folder', '子目录'), 1),
      entry(node(3, 2, 'note', '深层笔记', '2026-12-16T03:00:00.000Z'), 2),
      entry(node(4, 1, 'note', '项目笔记', '2026-12-16T02:00:00.000Z'), 1),
      entry(node(5, null, 'note', '根目录笔记', '2026-12-16T01:00:00.000Z'), 0),
    ];
    const h = mount(tree, 5);
    expect(h.target.querySelector('h1')?.textContent).toBe('最近编辑');
    expect(h.target.querySelector('.home-count')?.textContent).toBe('3 篇');
    const rows = Array.from(h.target.querySelectorAll<HTMLButtonElement>('.home-note'));
    expect(rows.map((row) => row.querySelector('strong')?.textContent)).toEqual([
      '深层笔记',
      '项目笔记',
      '根目录笔记',
    ]);
    expect(rows.map((row) => row.querySelector('small')?.textContent)).toEqual([
      '项目 / 子目录',
      '项目',
      '根目录',
    ]);
    expect(rows[2].classList.contains('selected')).toBe(true);
    expect(rows[2].getAttribute('aria-current')).toBe('page');

    flushSync(() => rows[0].click());
    expect(h.open).toHaveBeenCalledWith(3);
  });

  it('creates the first note from the empty state', () => {
    const h = mount([]);
    expect(h.target.querySelector('.home-empty')?.textContent).toContain('还没有笔记');
    flushSync(() => h.target.querySelector<HTMLButtonElement>('.home-new')!.click());
    expect(h.create).toHaveBeenCalledOnce();
  });
});
