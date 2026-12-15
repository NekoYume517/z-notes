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

function mount(tree: TreeEntryDto[]) {
  const store = new NotesStore({} as never, {} as never);
  store.tree = tree;
  const open = vi.fn();
  const create = vi.fn();
  const switchNote = vi.fn();
  const commands = vi.fn();
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(WorkspaceHome, {
        store,
        create,
        open,
        switchNote,
        commands,
      }),
    ),
  );
  cleanup = () => {
    root.unmount();
    target.remove();
  };
  return { target, open, create, switchNote, commands };
}

describe('WorkspaceHome welcome page', () => {
  it('shows the welcome banner and opens a recent note when clicked', () => {
    const tree = [
      entry(node(1, null, 'folder', '项目'), 0),
      entry(node(3, 1, 'note', '项目笔记', '2026-12-16T03:00:00.000Z'), 1),
      entry(node(4, null, 'note', '根目录笔记', '2026-12-16T02:00:00.000Z'), 0),
      entry(node(5, null, 'note', '更早的笔记', '2026-12-15T02:00:00.000Z'), 0),
    ];
    const h = mount(tree);
    expect(h.target.querySelector('.home-banner h1')?.textContent).toBe('我的笔记');
    const rows = Array.from(h.target.querySelectorAll<HTMLButtonElement>('.home-recent'));
    expect(rows.map((row) => row.querySelector('span:nth-child(2)')?.textContent)).toEqual([
      '项目笔记',
      '根目录笔记',
      '更早的笔记',
    ]);
    expect(rows[0].querySelector('small')?.textContent).toBe('项目');

    flushSync(() => rows[1].click());
    expect(h.open).toHaveBeenCalledWith(4);

    flushSync(() => h.target.querySelector<HTMLButtonElement>('.home-actions button')!.click());
    expect(h.switchNote).toHaveBeenCalledOnce();
    flushSync(() => h.target.querySelectorAll<HTMLButtonElement>('.home-actions button')[1].click());
    expect(h.commands).toHaveBeenCalledOnce();
  });

  it('shows the welcome title and creates the first note from the empty state', () => {
    const h = mount([]);
    expect(h.target.querySelector('.home-banner h1')?.textContent).toBe('欢迎使用 Z-Notes');
    expect(h.target.textContent).toContain('新建第一篇笔记');
    flushSync(() => h.target.querySelector<HTMLButtonElement>('.home-create')!.click());
    expect(h.create).toHaveBeenCalledOnce();
  });
});
