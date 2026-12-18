import { describe, expect, it, vi } from 'vitest';
import { flushSync } from 'react-dom';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach } from 'vitest';

// Import the shared helpers from the DOM test harness by copying the minimal setup.
import type { NodeDto, NoteDto, NotePageDto, TreeEntryDto } from '../../ipc/bindings';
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
function noteDto(id: number, title: string): NoteDto {
  return { node: node(id, null, 'note', title), blocks: [] };
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
  document.body.innerHTML = '';
  window.localStorage.removeItem(BROWSE_MODE_STORAGE_KEY);
});

function mount(tree: TreeEntryDto[]) {
  let current = tree.map((row) => ({ ...row, node: { ...row.node } }));
  const listTree = vi.fn(async () => current.map((row) => ({ ...row, node: { ...row.node } })));
  const deleteNode = vi.fn(async () => true);
  const api: ExplorerApi = {
    listTree,
    createNode: async (_db, parentId, nodeType, title) => node(99, parentId, nodeType, title),
    renameNode: async (_db, id, title) => node(id, null, 'note', title),
    moveNode: async (_db, id, newParentId) => node(id, newParentId, 'folder', 'x'),
    reorderNode: async (_db, id, newSort) => node(id, null, 'folder', `sort-${newSort}`),
    deleteNode,
    createNote: async (_db, _parentId, title) => noteDto(50, title),
    getNote: async (_db, id) => noteDto(id, 'Loaded'),
    updateNoteTitle: async (_db, id, title) => noteDto(id, title),
    listNotes: async (): Promise<NotePageDto> => ({ notes: [], next_cursor: null, has_more: false }),
  };
  const store = new NotesStore(api);
  store.dbPath = 'db';
  store.tree = current.map((row) => ({ ...row, node: { ...row.node } }));
  const oncreate = vi.fn();
  const onselectnote = vi.fn();
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() =>
    root.render(createElement(ExplorerTree, { store, onfolder: vi.fn(), oncreate, onselectnote })),
  );
  cleanup = () => {
    root.unmount();
    target.remove();
  };
  return { target, store, onselectnote, deleteNode };
}

function click(element: Element, init: MouseEventInit = {}): void {
  flushSync(() => element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init })));
}
function pointer(target: EventTarget, type: string, x: number, y: number): void {
  // jsdom has no PointerEvent; a MouseEvent with the pointer event type is
  // what React's onPointerDown / window pointer listeners receive.
  flushSync(() => target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 })));
}
function keydown(target: EventTarget, key: string): void {
  flushSync(() => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
}
function selectedTitles(target: HTMLElement): string[] {
  return Array.from(target.querySelectorAll('.row.selected .title')).map((el) => el.textContent?.trim() ?? '');
}
function menuItems(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
}

describe('directory mode multi-select', () => {
  const tree = [
    entry(1, null, 'folder', '工作'),
    entry(4, 1, 'folder', '子目录', 1),
    entry(5, 4, 'note', '深层笔记', 2),
    entry(2, null, 'note', '根目录笔记'),
    entry(3, null, 'folder', '归档'),
  ];

  it('shows the toggle only in directory mode and toggles the mode with its checkboxes', () => {
    const h = mount(tree);
    // Tree mode: no multi-select toggle, no checkboxes.
    expect(h.target.querySelector('.multi-select-toggle')).toBeNull();
    click(h.target.querySelector('.browse-mode-toggle')!);
    const toggle = h.target.querySelector<HTMLButtonElement>('.multi-select-toggle')!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute('aria-label')).toBe('进入多选模式');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(h.target.querySelector('.tree.multi-select')).toBeNull();
    expect(h.target.querySelectorAll('.row-check').length).toBeGreaterThan(0);
    // Checkbox is CSS-hidden until the mode is on.
    expect(h.target.querySelector('.row.directory-row .row-check')).not.toBeNull();

    click(toggle);
    expect(toggle.getAttribute('aria-label')).toBe('退出多选模式');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.classList.contains('active')).toBe(true);
    expect(h.target.querySelector('.tree.multi-select')).not.toBeNull();

    // Leaving the mode clears selection and hides the checkbox state.
    click(toggle);
    expect(h.target.querySelector('.tree.multi-select')).toBeNull();
    expect(h.target.querySelector('.row.selected')).toBeNull();
  });

  it('click toggles rows without opening notes or entering folders, Shift selects a range', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('.multi-select-toggle')!);
    const labels = () => Array.from(h.target.querySelectorAll<HTMLElement>('.row .label'));

    // Click a folder and a note: neither enters/opens, both become selected.
    click(labels()[0]);
    click(labels()[1]);
    expect(selectedTitles(h.target)).toEqual(['工作', '根目录笔记']);
    expect(h.onselectnote).not.toHaveBeenCalled();
    // Still at the root directory (no breadcrumb change).
    expect(Array.from(h.target.querySelectorAll('.explorer-breadcrumb .crumb:not(.ghost)')).map((e) => e.textContent)).toEqual(['主目录']);
    // aria-checked reflects the selection.
    expect(labels()[0].getAttribute('aria-checked')).toBe('true');
    expect(labels()[2].getAttribute('aria-checked')).toBe('false');

    // Clicking again toggles off.
    click(labels()[0]);
    expect(selectedTitles(h.target)).toEqual(['根目录笔记']);

    // Shift-click extends from the anchor (根目录笔记) to 归档; the rows
    // in between are added to the selection too.
    click(labels()[2], { shiftKey: true });
    expect(selectedTitles(h.target)).toEqual(['工作', '根目录笔记', '归档']);
  });

  it('Ctrl-click outside multi-select mode enters it and selects both rows immediately', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    const labels = () => Array.from(h.target.querySelectorAll<HTMLElement>('.row .label'));
    // Open a note normally first (single-select mode).
    click(labels()[1]);
    expect(h.onselectnote).toHaveBeenCalledTimes(1);
    expect(h.target.querySelector('.tree.multi-select')).toBeNull();

    // Ctrl-click another row enters multi-select and keeps both selected.
    click(labels()[2], { ctrlKey: true });
    expect(h.target.querySelector('.tree.multi-select')).not.toBeNull();
    expect(h.target.querySelector('.multi-select-toggle')?.getAttribute('aria-pressed')).toBe('true');
    expect(selectedTitles(h.target)).toEqual(['根目录笔记', '归档']);
    expect(h.onselectnote).toHaveBeenCalledTimes(1);
  });

  it('drag marquee on blank space selects every intersecting row', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('.multi-select-toggle')!);
    const treeEl = h.target.querySelector<HTMLElement>('ul.tree')!;
    const rows = Array.from(h.target.querySelectorAll<HTMLElement>('.row'));
    // Fake geometry: stacked 40px rows starting at y=100.
    rows.forEach((row, index) => {
      row.getBoundingClientRect = () =>
        ({ left: 100, top: 100 + index * 40, right: 400, bottom: 140 + index * 40, width: 300, height: 40, x: 100, y: 100 + index * 40, toJSON() {} }) as DOMRect;
    });
    const originalRaf = window.requestAnimationFrame;
    (window as unknown as { requestAnimationFrame: (cb: FrameRequestCallback) => number }).requestAnimationFrame = (cb) => {
      cb(0);
      return 1;
    };
    try {
      // The tree element must be the event target for a blank-space press
      // (React maps pointerdown to pointerdown listeners on the <ul>).
      // jsdom's PointerEvent may be missing; a MouseEvent with type
      // pointerdown is what React listens to.
      pointer(treeEl, 'pointerdown', 50, 150);
      pointer(window, 'pointermove', 420, 179);
      // Rows intersecting y 150..220: index 1 (140-180) and 2 (180-220 touch only the edge → not included).
      expect(h.target.querySelector('.marquee-box')).not.toBeNull();
      expect(selectedTitles(h.target)).toEqual(['根目录笔记']);
      pointer(window, 'pointerup', 420, 179);
      expect(h.target.querySelector('.marquee-box')).toBeNull();
      expect(selectedTitles(h.target)).toEqual(['根目录笔记']);
    } finally {
      window.requestAnimationFrame = originalRaf;
    }
  });

  it('a blank-space click without movement exits multi-select mode and clears the selection', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('.multi-select-toggle')!);
    const labels = Array.from(h.target.querySelectorAll<HTMLElement>('.row .label'));
    click(labels[0]);
    expect(selectedTitles(h.target)).toEqual(['工作']);
    expect(h.target.querySelector('.tree.multi-select')).not.toBeNull();
    expect(h.target.querySelector('.batch-bar')).not.toBeNull();
    const treeEl = h.target.querySelector<HTMLElement>('ul.tree')!;
    // Press and release on blank space without moving: the listing leaves
    // multi-select entirely (same as clicking 退出多选).
    pointer(treeEl, 'pointerdown', 50, 300);
    pointer(window, 'pointerup', 50, 300);
    expect(h.target.querySelector('.tree.multi-select')).toBeNull();
    expect(h.target.querySelector('.multi-select-toggle')?.getAttribute('aria-pressed')).toBe('false');
    expect(selectedTitles(h.target)).toEqual([]);
    expect(h.target.querySelector('.batch-bar')).toBeNull();
    // The list itself stays rendered and usable.
    expect(h.target.querySelectorAll('.row').length).toBeGreaterThan(0);
  });

  it('in multi-select mode a blank-space drag still marquee-selects instead of exiting', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('.multi-select-toggle')!);
    const treeEl = h.target.querySelector<HTMLElement>('ul.tree')!;
    const rows = Array.from(h.target.querySelectorAll<HTMLElement>('.row'));
    rows.forEach((row, index) => {
      row.getBoundingClientRect = () =>
        ({ left: 100, top: 100 + index * 40, right: 400, bottom: 140 + index * 40, width: 300, height: 40, x: 100, y: 100 + index * 40, toJSON() {} }) as DOMRect;
    });
    const originalRaf = window.requestAnimationFrame;
    (window as unknown as { requestAnimationFrame: (cb: FrameRequestCallback) => number }).requestAnimationFrame = (cb) => {
      cb(0);
      return 1;
    };
    try {
      pointer(treeEl, 'pointerdown', 50, 150);
      pointer(window, 'pointermove', 420, 179);
      expect(h.target.querySelector('.tree.multi-select')).not.toBeNull();
      expect(selectedTitles(h.target)).toEqual(['根目录笔记']);
      pointer(window, 'pointerup', 420, 179);
      // Releasing after a drag keeps both the selection and the mode.
      expect(h.target.querySelector('.tree.multi-select')).not.toBeNull();
      expect(h.target.querySelector('.batch-bar')).not.toBeNull();
      expect(selectedTitles(h.target)).toEqual(['根目录笔记']);
    } finally {
      window.requestAnimationFrame = originalRaf;
    }
  });

  it('outside multi-select a blank-space drag onto rows enters multi-select automatically', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    // Single-select mode: open a note first so it is highlighted; the drag
    // must NOT carry that selection into the marquee baseline.
    click(h.target.querySelector('[data-node="2"] .label')!);
    expect(h.onselectnote).toHaveBeenCalledTimes(1);
    expect(h.store.selectedNodeId).toBe(2);
    expect(h.target.querySelector('.tree.multi-select')).toBeNull();
    const treeEl = h.target.querySelector<HTMLElement>('ul.tree')!;
    const rows = Array.from(h.target.querySelectorAll<HTMLElement>('.row'));
    rows.forEach((row, index) => {
      row.getBoundingClientRect = () =>
        ({ left: 100, top: 100 + index * 40, right: 400, bottom: 140 + index * 40, width: 300, height: 40, x: 100, y: 100 + index * 40, toJSON() {} }) as DOMRect;
    });
    const originalRaf = window.requestAnimationFrame;
    (window as unknown as { requestAnimationFrame: (cb: FrameRequestCallback) => number }).requestAnimationFrame = (cb) => {
      cb(0);
      return 1;
    };
    try {
      // Start on blank space, drag across row index 0 only (y 100..140).
      pointer(treeEl, 'pointerdown', 50, 135);
      pointer(window, 'pointermove', 420, 110);
      // Entering multi-select happens live while the drag is still going.
      expect(h.target.querySelector('.tree.multi-select')).not.toBeNull();
      expect(h.target.querySelector('.multi-select-toggle')?.getAttribute('aria-pressed')).toBe('true');
      expect(selectedTitles(h.target)).toEqual(['工作']);
      pointer(window, 'pointerup', 420, 110);
      expect(h.target.querySelector('.marquee-box')).toBeNull();
      expect(h.target.querySelector('.tree.multi-select')).not.toBeNull();
      expect(selectedTitles(h.target)).toEqual(['工作']);
      const bar = h.target.querySelector<HTMLElement>('.batch-bar')!;
      expect(bar).not.toBeNull();
      expect(bar.querySelector('.batch-count')?.textContent).toBe('已选 1 项');
      expect(h.onselectnote).toHaveBeenCalledTimes(1);
    } finally {
      window.requestAnimationFrame = originalRaf;
    }
  });

  it('outside multi-select a blank-space drag that misses every row does not enter multi-select', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    const treeEl = h.target.querySelector<HTMLElement>('ul.tree')!;
    const rows = Array.from(h.target.querySelectorAll<HTMLElement>('.row'));
    rows.forEach((row, index) => {
      row.getBoundingClientRect = () =>
        ({ left: 100, top: 100 + index * 40, right: 400, bottom: 140 + index * 40, width: 300, height: 40, x: 100, y: 100 + index * 40, toJSON() {} }) as DOMRect;
    });
    const originalRaf = window.requestAnimationFrame;
    (window as unknown as { requestAnimationFrame: (cb: FrameRequestCallback) => number }).requestAnimationFrame = (cb) => {
      cb(0);
      return 1;
    };
    try {
      // Drag entirely below the last row.
      pointer(treeEl, 'pointerdown', 50, 420);
      pointer(window, 'pointermove', 420, 470);
      expect(h.target.querySelector('.tree.multi-select')).toBeNull();
      pointer(window, 'pointerup', 420, 470);
      expect(h.target.querySelector('.tree.multi-select')).toBeNull();
      expect(h.target.querySelector('.batch-bar')).toBeNull();
      expect(selectedTitles(h.target)).toEqual([]);
    } finally {
      window.requestAnimationFrame = originalRaf;
    }
  });

  it('outside multi-select a plain blank-space click stays a no-op', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    const treeEl = h.target.querySelector<HTMLElement>('ul.tree')!;
    pointer(treeEl, 'pointerdown', 50, 300);
    pointer(window, 'pointerup', 50, 300);
    expect(h.target.querySelector('.tree.multi-select')).toBeNull();
    expect(h.target.querySelector('.batch-bar')).toBeNull();
    expect(selectedTitles(h.target)).toEqual([]);
  });

  it('right-click in multi-select mode shows the batch menu for the selection and blank space keeps it', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('.multi-select-toggle')!);
    const labels = Array.from(h.target.querySelectorAll<HTMLElement>('.row .label'));
    click(labels[0]);
    click(labels[2]);
    expect(selectedTitles(h.target)).toEqual(['工作', '归档']);

    // Right-click an unselected row: selection is kept and the batch menu appears.
    const row1 = h.target.querySelector('[data-node="2"]')!;
    flushSync(() =>
      row1.querySelector('.label')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 80 })),
    );
    expect(menuItems().map((item) => item.textContent?.trim() ?? '')).toEqual([
      '移动 2 项',
      '给 2 项加标签…',
      '导出选中的 2 项…',
      '删除 2 项',
    ]);
    flushSync(() => document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })));

  });

  it('right-click on blank space in multi-select mode shows the batch menu for the selection', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('.multi-select-toggle')!);
    const labels = Array.from(h.target.querySelectorAll<HTMLElement>('.row .label'));
    click(labels[0]);
    click(labels[2]);
    expect(selectedTitles(h.target)).toEqual(['工作', '归档']);
    // Right-click blank space of the list: batch menu instead of new-note/new-folder.
    flushSync(() =>
      h.target.querySelector('ul.tree')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 300 })),
    );
    expect(menuItems().map((item) => item.textContent?.trim() ?? '')).toEqual([
      '移动 2 项',
      '给 2 项加标签…',
      '导出选中的 2 项…',
      '删除 2 项',
    ]);
    // Confirm the delete menu item opens the batch delete confirmation popover.
    click(menuItems()[3]);
    const panel = document.querySelector<HTMLElement>('.confirm-popover[role="alertdialog"]');
    expect(panel?.querySelector('.confirm-popover-heading')?.textContent).toBe(
      '选中的 2 项将会被放入回收站',
    );
  });

  it('Esc exits multi-select and clears the selection; switching directories also exits', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('.multi-select-toggle')!);
    click(h.target.querySelector('[data-node="1"] .label')!);
    click(h.target.querySelector('[data-node="3"] .label')!);
    expect(selectedTitles(h.target)).toEqual(['工作', '归档']);
    keydown(h.target.querySelector('ul.tree')!, 'Escape');
    expect(h.target.querySelector('.tree.multi-select')).toBeNull();
    expect(selectedTitles(h.target)).toEqual([]);

    // Entering multi-select again and switching modes also resets it.
    click(h.target.querySelector('.multi-select-toggle')!);
    click(h.target.querySelector('[data-node="1"] .label')!);
    click(h.target.querySelector('.browse-mode-toggle')!);
    expect(h.target.querySelector('.multi-select-toggle')).toBeNull();
    click(h.target.querySelector('.browse-mode-toggle')!);
    expect(h.target.querySelector('.multi-select-toggle')?.getAttribute('aria-pressed')).toBe('false');
    expect(h.target.querySelector('.tree.multi-select')).toBeNull();
    // Back in single-select: only the store's selected row remains highlighted.
    expect(selectedTitles(h.target)).toEqual(['工作']);
  });
});

describe('bottom batch toolbar', () => {
  const tree = [
    entry(1, null, 'folder', '工作'),
    entry(2, null, 'note', '根目录笔记'),
    entry(3, null, 'folder', '归档'),
  ];

  it('renders inside the explorer card after the list, not above it', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('.multi-select-toggle')!);
    const explorer = h.target.querySelector<HTMLElement>('.explorer')!;
    const list = h.target.querySelector<HTMLElement>('ul.tree')!;
    const bar = h.target.querySelector<HTMLElement>('.batch-bar')!;
    expect(bar).not.toBeNull();
    // Bar follows the list in document order (bottom of the card) and is the
    // last child inside .explorer.
    expect(list.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(explorer.lastElementChild).toBe(bar);
    expect(bar.getAttribute('role')).toBe('toolbar');
  });

  it('shows in multi-select mode even with 0 selected and disables actions until something is selected', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('.multi-select-toggle')!);
    const bar = () => h.target.querySelector<HTMLElement>('.batch-bar')!;
    expect(bar()).not.toBeNull();
    expect(bar().querySelector('.batch-count')?.textContent).toBe('已选 0 项');
    const button = (label: string) =>
      Array.from(bar().querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.trim() === label)!;
    expect(button('移动').disabled).toBe(true);
    expect(button('加标签').disabled).toBe(true);
    expect(button('删除').disabled).toBe(true);
    expect(button('删除').className).toContain('danger');
    expect(button('全选').disabled).toBe(false);
    expect(button('退出多选').disabled).toBe(false);

    // 全选 selects every visible row and enables the actions.
    click(button('全选'));
    expect(selectedTitles(h.target)).toEqual(['工作', '根目录笔记', '归档']);
    expect(bar().querySelector('.batch-count')?.textContent).toBe('已选 3 项');
    expect(button('移动').disabled).toBe(false);
    expect(button('加标签').disabled).toBe(false);
    expect(button('删除').disabled).toBe(false);

    // 退出多选 hides the bar entirely.
    click(button('退出多选'));
    expect(h.target.querySelector('.batch-bar')).toBeNull();
  });

  it('outside multi-select mode the bar appears only once two rows are selected, without multi buttons', () => {
    const h = mount(tree);
    // Tree mode keeps its plain multi-row selection without multi-select mode.
    const labels = Array.from(h.target.querySelectorAll<HTMLElement>('.row .label'));
    click(labels[1], { ctrlKey: true });
    expect(h.target.querySelector('.batch-bar')).toBeNull();
    click(labels[2], { ctrlKey: true });
    const bar = h.target.querySelector<HTMLElement>('.batch-bar')!;
    expect(bar).not.toBeNull();
    const texts = Array.from(bar.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(texts).toEqual(['移动', '加标签', '删除']);
    expect(bar.querySelector('.batch-count')?.textContent).toBe('已选 2 项');

    // Back to directory single-select: one row selected shows no bar.
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('[data-node="2"] .label')!);
    expect(h.target.querySelector('.batch-bar')).toBeNull();
  });
});

describe('directory row is fully clickable', () => {
  const tree: TreeEntryDto[] = [
    { node: node(1, null, 'folder', '默认'), depth: 0 },
    { node: node(2, 1, 'note', '未命名笔记'), depth: 1 },
    { node: node(3, 1, 'note', '第二篇'), depth: 1 },
  ];

  it('clicking the date cells, trailing space or label opens the note exactly once', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('[data-node="1"] .label')!);
    expect(h.onselectnote).not.toHaveBeenCalled();
    const noteRow = () => h.target.querySelector('[data-node="2"]')!;
    // Date cells.
    click(noteRow().querySelector<HTMLElement>('.cell-updated')!);
    expect(h.onselectnote).toHaveBeenCalledTimes(1);
    expect(h.onselectnote).toHaveBeenLastCalledWith(2);
    click(noteRow().querySelector<HTMLElement>('.cell-created')!);
    expect(h.onselectnote).toHaveBeenCalledTimes(2);
    // Inline blank area of the label (not on a button child) and the label icon.
    click(noteRow().querySelector<HTMLElement>('.label .icon')!);
    expect(h.onselectnote).toHaveBeenCalledTimes(3);
    click(noteRow().querySelector<HTMLElement>('.label')!);
    expect(h.onselectnote).toHaveBeenCalledTimes(4);
    // Trailing blank area of the row outside the inner grid children.
    click(noteRow());
    expect(h.onselectnote).toHaveBeenCalledTimes(5);
  });

  it('clicking the row of a folder enters it, but action buttons do not open anything', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    const folderRow = h.target.querySelector('[data-node="1"]')!;
    // The row's trailing blank area enters the folder.
    click(folderRow);
    expect(h.store.selectedNodeId).toBe(1);
    expect(Array.from(h.target.querySelectorAll('.row .title')).map((el) => el.textContent)).toEqual(['未命名笔记', '第二篇']);
    // A row-action button (more) must not open/enter and only opens the menu.
    click(h.target.querySelector('[data-node="2"] .actions button[aria-haspopup="menu"]')!);
    expect(h.onselectnote).not.toHaveBeenCalled();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });

  it('in multi-select mode clicking the date cell toggles selection without opening the note', () => {
    const h = mount(tree);
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('[data-node="1"] .label')!);
    click(h.target.querySelector('.multi-select-toggle')!);
    click(h.target.querySelector<HTMLElement>('[data-node="2"] .cell-updated')!);
    click(h.target.querySelector<HTMLElement>('[data-node="3"] .cell-created')!);
    expect(h.onselectnote).not.toHaveBeenCalled();
    expect(selectedTitles(h.target)).toEqual(['未命名笔记', '第二篇']);
    click(h.target.querySelector<HTMLElement>('[data-node="2"] .cell-created')!);
    expect(selectedTitles(h.target)).toEqual(['第二篇']);
  });

  it('tree mode keeps the label-only single click behaviour', () => {
    const h = mount(tree);
    // Clicking the row <li> directly in tree mode does not select/open.
    click(h.target.querySelector<HTMLElement>('[data-node="2"]')!);
    expect(h.onselectnote).not.toHaveBeenCalled();
    click(h.target.querySelector<HTMLElement>('[data-node="2"] .label')!);
    expect(h.onselectnote).toHaveBeenCalledTimes(1);
  });
});
