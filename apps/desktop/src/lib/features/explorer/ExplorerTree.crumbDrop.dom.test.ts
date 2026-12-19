import { showToast } from '../../components/toast';
import { describe, expect, it, vi } from 'vitest';
import { flushSync } from 'react-dom';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach } from 'vitest';

import type { NodeDto, NotePageDto, TreeEntryDto } from '../../ipc/bindings';
import { NotesStore } from '../../stores/notes';
import ExplorerTree, { BROWSE_MODE_STORAGE_KEY } from './ExplorerTree';
import type { ExplorerApi } from './treeApi';

function node(id: number, parentId: number | null, nodeType: string, title: string): NodeDto {
  return {
    id, uid: `uid-${id}`, parent_id: parentId, node_type: nodeType, title, icon: null, sort: 0,
    created_at: '2024-01-01T00:00:00.000Z', updated_at: '2024-01-01T00:00:00.000Z', deleted: false,
  };
}
function entry(id: number, parentId: number | null, nodeType: string, title: string, depth = 0): TreeEntryDto {
  return { node: node(id, parentId, nodeType, title), depth };
}

let cleanup: (() => void) | null = null;
vi.mock('../../components/toast', () => ({ showToast: vi.fn() }));

afterEach(() => {
  vi.mocked(showToast).mockClear();
  cleanup?.();
  cleanup = null;
  document.body.innerHTML = '';
  window.localStorage.removeItem(BROWSE_MODE_STORAGE_KEY);
});

function mount(tree: TreeEntryDto[]) {
  let current = tree.map((row) => ({ ...row, node: { ...row.node } }));
  const listTree = vi.fn(async () => current.map((row) => ({ ...row, node: { ...row.node } })));
  const moveNode = vi.fn(async (_db: string, id: number, newParentId: number | null) => {
    // Mirror the backend rule: notes cannot live at the root.
    const row = current.find((r) => r.node.id === id);
    if (!row) throw new Error('missing');
    if (newParentId === null && row.node.node_type === 'note') {
      throw new Error('根目录不能放置笔记，请选择文件夹');
    }
    current = current.map((r) =>
      r.node.id === id ? { ...r, node: { ...r.node, parent_id: newParentId } } : r,
    );
    return current.find((r) => r.node.id === id)!.node;
  });
  const api: ExplorerApi = {
    listTree,
    createNode: async (_db, parentId, nodeType, title) => node(99, parentId, nodeType, title),
    renameNode: async (_db, id, title) => node(id, null, 'note', title),
    moveNode,
    reorderNode: async (_db, id, newSort) => node(id, null, 'folder', `sort-${newSort}`),
    deleteNode: async () => true,
    createNote: async (_db, _parentId, title) => ({ node: node(50, 1, 'note', title), blocks: [] }),
    getNote: async (_db, id) => ({ node: node(id, 1, 'note', 'Loaded'), blocks: [] }),
    updateNoteTitle: async (_db, id, title) => ({ node: node(id, 1, 'note', title), blocks: [] }),
    listNotes: async (): Promise<NotePageDto> => ({ notes: [], next_cursor: null, has_more: false }),
  };
  const store = new NotesStore(api);
  store.dbPath = 'db';
  store.tree = current.map((row) => ({ ...row, node: { ...row.node } }));
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() =>
    root.render(createElement(ExplorerTree, { store, onfolder: vi.fn(), oncreate: vi.fn(), onselectnote: vi.fn() })),
  );
  cleanup = () => {
    root.unmount();
    target.remove();
  };
  return { target, store, moveNode };
}

function click(element: Element, init: MouseEventInit = {}): void {
  flushSync(() => element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init })));
}
function keydown(target: EventTarget, key: string): void {
  flushSync(() => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
}
function crumbs(target: HTMLElement): string[] {
  return Array.from(target.querySelectorAll('.explorer-breadcrumb .crumb:not(.ghost)')).map(
    (el) => el.textContent?.trim() ?? '',
  );
}

describe('dragging rows onto a breadcrumb crumb moves them into that folder', () => {
  // 默认 (1) → 123 (2) → 笔记 (3), sibling folder 工作 (4).
  const tree = [
    entry(1, null, 'folder', '默认'),
    entry(2, 1, 'folder', '123', 1),
    entry(3, 2, 'note', '未命名笔记', 2),
    entry(4, null, 'folder', '工作'),
  ];

  function enter123(h: ReturnType<typeof mount>): void {
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('[data-node="1"] .label')!);
    click(h.target.querySelector('[data-node="2"] .label')!);
    expect(crumbs(h.target)).toEqual(['主目录', '默认', '123']);
  }

  it('highlights an ancestor crumb on dragover and moves the dragged note on drop', async () => {
    const h = mount(tree);
    enter123(h);
    expect(h.target.querySelectorAll('.row .title').length).toBe(1);

    // Start dragging the row: HTML5 dragstart with a working dataTransfer stub.
    const row = h.target.querySelector('[data-node="3"]')!;
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn(), setDragImage: vi.fn() };
    flushSync(() =>
      row.dispatchEvent(Object.assign(new Event('dragstart', { bubbles: true, cancelable: true }), { dataTransfer, clientX: 120, clientY: 150 })),
    );

    const ancestor = Array.from(h.target.querySelectorAll<HTMLButtonElement>('.explorer-breadcrumb button.crumb')).find(
      (el) => el.textContent?.trim() === '默认',
    )!;
    expect(ancestor).toBeTruthy();
    const over = new Event('dragover', { bubbles: true, cancelable: true });
    flushSync(() => ancestor.dispatchEvent(over));
    expect(over.defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(ancestor.classList.contains('drop-target')).toBe(true);
    });
    expect(ancestor.classList.contains('drop-target')).toBe(true);

    const drop = new Event('drop', { bubbles: true, cancelable: true });
    flushSync(() => ancestor.dispatchEvent(drop));
    expect(drop.defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(h.moveNode).toHaveBeenCalledWith('db', 3, 1);
    });
    // The current folder (123) is now empty and the note lives under 默认.
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.row').length).toBe(0);
      expect(h.target.querySelector('.browse-empty')).not.toBeNull();
    });
    click(h.target.querySelector('.explorer-breadcrumb button.crumb')!); // 主目录
    click(h.target.querySelector('[data-node="1"] .label')!); // 默认
    expect(Array.from(h.target.querySelectorAll('.row .title')).map((e) => e.textContent)).toContain('未命名笔记');
  });

  it('clears the highlight when the pointer leaves a crumb and ignores the current crumb', async () => {
    const h = mount(tree);
    enter123(h);
    const row = h.target.querySelector('[data-node="3"]')!;
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn(), setDragImage: vi.fn() };
    flushSync(() =>
      row.dispatchEvent(Object.assign(new Event('dragstart', { bubbles: true, cancelable: true }), { dataTransfer, clientX: 120, clientY: 150 })),
    );
    const buttons = Array.from(h.target.querySelectorAll<HTMLButtonElement>('.explorer-breadcrumb button.crumb'));
    const ancestor = buttons.find((el) => el.textContent?.trim() === '默认')!;
    const current = buttons.find((el) => el.textContent?.trim() === '123')!;
    flushSync(() => ancestor.dispatchEvent(new Event('dragover', { bubbles: true, cancelable: true })));
    await vi.waitFor(() => {
      expect(ancestor.classList.contains('drop-target')).toBe(true);
    });
    flushSync(() => ancestor.dispatchEvent(new Event('dragleave', { bubbles: true, cancelable: true })));
    await vi.waitFor(() => {
      expect(ancestor.classList.contains('drop-target')).toBe(false);
    });

    // The current folder crumb is not a drop target: no highlight, no move.
    const overCurrent = new Event('dragover', { bubbles: true, cancelable: true });
    flushSync(() => current.dispatchEvent(overCurrent));
    expect(current.classList.contains('drop-target')).toBe(false);
    expect(overCurrent.defaultPrevented).toBe(false);
    flushSync(() => current.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true })));
    expect(h.moveNode).not.toHaveBeenCalled();
  });

  it('drops a multi-selected batch on an ancestor crumb and moves every selected item', async () => {
    const h = mount([
      ...tree,
      entry(5, 2, 'folder', '子目录', 2),
    ]);
    enter123(h);
    // Ctrl-click both rows from single-select: enters multi-select with both selected.
    click(h.target.querySelector('[data-node="3"] .label')!, { ctrlKey: true });
    click(h.target.querySelector('[data-node="5"] .label')!, { ctrlKey: true });
    expect(h.target.querySelector('.tree.multi-select')).not.toBeNull();
    expect(h.target.querySelectorAll('.row.selected').length).toBe(2);

    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn(), setDragImage: vi.fn() };
    flushSync(() =>
      h.target.querySelector('[data-node="3"]')!.dispatchEvent(
        Object.assign(new Event('dragstart', { bubbles: true, cancelable: true }), { dataTransfer, clientX: 120, clientY: 150 }),
      ),
    );
    const ancestor = Array.from(h.target.querySelectorAll<HTMLButtonElement>('.explorer-breadcrumb button.crumb')).find(
      (el) => el.textContent?.trim() === '默认',
    )!;
    flushSync(() => ancestor.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true })));
    await vi.waitFor(() => {
      expect(h.moveNode).toHaveBeenCalledWith('db', 3, 1);
      expect(h.moveNode).toHaveBeenCalledWith('db', 5, 1);
    });
    // Multi-select ends after the batch move and the current folder is empty.
    await vi.waitFor(() => {
      expect(h.target.querySelector('.tree.multi-select')).toBeNull();
      expect(h.target.querySelectorAll('.row').length).toBe(0);
    });
  });

  it('moves a folder onto 主目录 (root) but rejects a note there', async () => {
    const h = mount([
      ...tree,
      entry(6, 2, 'folder', '归档夹', 2),
    ]);
    enter123(h);
    const startDrag = (id: number) => {
      const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn(), setDragImage: vi.fn() };
      flushSync(() =>
        h.target.querySelector(`[data-node="${id}"]`)!.dispatchEvent(
          Object.assign(new Event('dragstart', { bubbles: true, cancelable: true }), { dataTransfer, clientX: 120, clientY: 150 }),
        ),
      );
    };
    const rootCrumb = () =>
      Array.from(h.target.querySelectorAll<HTMLButtonElement>('.explorer-breadcrumb button.crumb')).find(
        (el) => el.textContent?.trim() === '主目录',
      )!;

    // A note cannot move to the root: store rejects it and explains why.
    startDrag(3);
    flushSync(() => rootCrumb().dispatchEvent(new Event('drop', { bubbles: true, cancelable: true })));
    await vi.waitFor(() => {
      expect(h.store.error).toContain('根目录不能放置笔记');
    });
    expect(h.moveNode).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(h.store.error, 'error');
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(h.target.querySelector('[role=alert]')).toBeNull();

    // A folder can move to the root.
    h.store.error = null;
    startDrag(6);
    flushSync(() => rootCrumb().dispatchEvent(new Event('drop', { bubbles: true, cancelable: true })));
    await vi.waitFor(() => {
      expect(h.moveNode).toHaveBeenCalledWith('db', 6, null);
    });
  });

  it('a plain click on an ancestor crumb still navigates after the drop wiring', () => {
    const h = mount(tree);
    enter123(h);
    const ancestor = Array.from(h.target.querySelectorAll<HTMLButtonElement>('.explorer-breadcrumb button.crumb')).find(
      (el) => el.textContent?.trim() === '默认',
    )!;
    keydown(h.target.querySelector('ul.tree')!, 'Escape');
    click(ancestor);
    expect(crumbs(h.target)).toEqual(['主目录', '默认']);
  });
});
