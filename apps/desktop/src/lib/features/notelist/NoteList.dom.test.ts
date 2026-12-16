import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NodeDto, NotePageDto, NoteSummaryDto, TreeEntryDto } from '../../ipc/bindings';
import { NotesStore } from '../../stores/notes';
import type { ExplorerApi } from '../explorer/treeApi';
import NoteList from './NoteList';

function node(id: number, title: string): NodeDto {
  return {
    id,
    uid: `uid-${id}`,
    parent_id: null,
    node_type: 'note',
    title,
    icon: null,
    sort: 0,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
    deleted: false,
  };
}

function summary(id: number, title: string): NoteSummaryDto {
  return {
    id,
    uid: `uid-${id}`,
    parent_id: null,
    title,
    sort: 0,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-02T00:00:00.000Z',
  };
}

interface Harness {
  target: HTMLElement;
  store: NotesStore;
  spies: {
    renameNode: ReturnType<typeof vi.fn>;
    deleteNode: ReturnType<typeof vi.fn>;
    onselect: ReturnType<typeof vi.fn>;
  };
}

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
  document.body.innerHTML = '';
});

function mount(options: { selectedNoteId?: number | null; notes?: NoteSummaryDto[] } = {}): Harness {
  const tree: TreeEntryDto[] = [];
  const renameNode = vi.fn(async (_db: string, id: number, title: string) => node(id, title));
  const deleteNode = vi.fn(async () => true);
  const api: ExplorerApi = {
    listTree: async () => tree,
    createNode: async () => node(0, 'x'),
    renameNode,
    moveNode: async () => node(0, 'x'),
    reorderNode: async () => node(0, 'x'),
    deleteNode,
    createNote: async () => ({ node: node(0, 'x'), blocks: [] }),
    getNote: async () => ({ node: node(0, 'x'), blocks: [] }),
    updateNoteTitle: async (_db, id, title) => ({ node: node(id, title), blocks: [] }),
    listNotes: async (): Promise<NotePageDto> => ({
      notes: [],
      next_cursor: null,
      has_more: false,
    }),
  };
  const store = new NotesStore(api);
  store.dbPath = 'db';
  store.tree = tree;
  store.notes = options.notes ?? [summary(1, '笔记一'), summary(2, '笔记二')];
  store.selectedNoteId = options.selectedNoteId ?? null;
  const onselect = vi.fn();
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() => root.render(createElement(NoteList, { store, onselect })));
  cleanup = () => {
    root.unmount();
    target.remove();
  };
  return { target, store, spies: { renameNode, deleteNode, onselect } };
}

const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

function type(input: HTMLInputElement, value: string): void {
  flushSync(() => {
    setNativeValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function dblclick(element: Element): void {
  flushSync(() =>
    element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })),
  );
}

function contextmenu(element: Element, x = 40, y = 60): void {
  flushSync(() =>
    element.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }),
    ),
  );
}

function keydown(element: Element, key: string, init: KeyboardEventInit = {}): void {
  flushSync(() =>
    element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })),
  );
}

function click(element: Element): void {
  flushSync(() => (element as HTMLElement).click());
}

function menuItems(target: HTMLElement): HTMLButtonElement[] {
  return Array.from(target.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
}

describe('NoteList inline rename', () => {
  it('turns a double-clicked title into an input and renames on Enter', async () => {
    const h = mount();
    const title = h.target.querySelector('#note-option-1 strong')!;
    dblclick(title);

    const input = h.target.querySelector<HTMLInputElement>('.item.editing input.inline-rename-input');
    expect(input).not.toBeNull();
    expect(input!.value).toBe('笔记一');
    expect(document.activeElement).toBe(input);
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();

    type(input!, '新标题');
    keydown(input!, 'Enter');

    expect(h.target.querySelector('.item.editing')).toBeNull();
    await vi.waitFor(() => {
      expect(h.spies.renameNode).toHaveBeenCalledWith('db', 1, '新标题');
    });
    await vi.waitFor(() => {
      expect(h.target.querySelector('#note-option-1 strong')?.textContent).toBe('新标题');
    });
  });

  it('cancels on Escape and restores the original title', () => {
    const h = mount();
    dblclick(h.target.querySelector('#note-option-1 strong')!);
    const input = h.target.querySelector<HTMLInputElement>('.item.editing input')!;
    type(input, '不要了');
    keydown(input, 'Escape');

    expect(h.target.querySelector('.item.editing')).toBeNull();
    expect(h.spies.renameNode).not.toHaveBeenCalled();
    expect(h.target.querySelector('#note-option-1 strong')?.textContent).toBe('笔记一');
  });

  it('commits on blur (focus leaving the input)', async () => {
    const h = mount();
    dblclick(h.target.querySelector('#note-option-1 strong')!);
    const input = h.target.querySelector<HTMLInputElement>('.item.editing input')!;
    type(input, '失焦保存');
    flushSync(() => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));

    await vi.waitFor(() => {
      expect(h.spies.renameNode).toHaveBeenCalledWith('db', 1, '失焦保存');
    });
  });

  it('starts the same in-place edit from F2 without opening a prompt', () => {
    const h = mount({ selectedNoteId: 1 });
    const listbox = h.target.querySelector('[role="listbox"]')!;
    keydown(listbox, 'F2');

    const input = h.target.querySelector<HTMLInputElement>('.item.editing input.inline-rename-input');
    expect(input).not.toBeNull();
    expect(input!.value).toBe('笔记一');
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();
  });

  it('starts the same in-place edit from the context menu rename item', () => {
    const h = mount();
    contextmenu(h.target.querySelectorAll('.row')[0]);
    const rename = menuItems(h.target).find((item) => item.textContent?.includes('重命名'))!;
    click(rename);

    const input = h.target.querySelector<HTMLInputElement>('.item.editing input.inline-rename-input');
    expect(input).not.toBeNull();
    expect(input!.value).toBe('笔记一');
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe('NoteList delete confirmation popover', () => {
  const popover = () => document.querySelector<HTMLElement>('.confirm-popover[role="alertdialog"]');
  const popoverButtons = () =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('.confirm-popover-actions button'));

  function openDelete(row: Element, x = 40, y = 60): void {
    contextmenu(row, x, y);
    const del = menuItems(document.body as unknown as HTMLElement).find((item) =>
      item.textContent?.includes('删除'),
    );
    expect(del).not.toBeUndefined();
    click(del!);
  }

  it('closes the menu and opens a cursor-anchored popover with note wording', () => {
    const h = mount();
    openDelete(h.target.querySelectorAll('.row')[0], 150, 170);

    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.querySelector('.dialog-layer')).toBeNull();
    const panel = popover()!;
    expect(panel).not.toBeNull();
    expect(panel.style.left).toBe('150px');
    expect(panel.style.top).toBe('170px');
    expect(panel.querySelector('.confirm-popover-heading')?.textContent).toBe(
      '笔记“笔记一”将会被放入回收站',
    );
    expect(panel.querySelector('.confirm-popover-detail')?.textContent).toBe(
      '30天内可恢复或在回收站中永久删除',
    );
    const buttons = popoverButtons();
    expect(buttons.map((b) => b.textContent)).toEqual(['取消', '确认']);
    expect(buttons[1].classList.contains('danger')).toBe(true);
    expect(document.activeElement).toBe(buttons[0]);
    expect(h.spies.deleteNode).not.toHaveBeenCalled();
  });

  it('cancels without deleting and deletes the note on 确认', async () => {
    const h = mount();
    openDelete(h.target.querySelectorAll('.row')[0]);
    click(popoverButtons()[0]);
    expect(popover()).toBeNull();
    expect(h.spies.deleteNode).not.toHaveBeenCalled();

    openDelete(h.target.querySelectorAll('.row')[0]);
    click(popoverButtons()[1]);
    expect(popover()).toBeNull();
    await vi.waitFor(() => {
      expect(h.spies.deleteNode).toHaveBeenCalledWith('db', 1);
    });
  });

  it('uses the batch wording for several selected notes and the batch bar', async () => {
    const h = mount();
    const rows = h.target.querySelectorAll('.row');
    flushSync(() =>
      rows[0].querySelector<HTMLButtonElement>('.item')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, ctrlKey: true }),
      ),
    );
    flushSync(() =>
      rows[1].querySelector<HTMLButtonElement>('.item')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, ctrlKey: true }),
      ),
    );
    expect(h.target.querySelector('[role="toolbar"]')?.textContent).toContain('已选 2 条');

    // Right-click a selected row: the row menu deletes the batch.
    openDelete(rows[1], 210, 220);
    expect(popover()?.querySelector('.confirm-popover-heading')?.textContent).toBe(
      '选中的 2 条笔记将会被放入回收站',
    );
    expect(popover()?.style.left).toBe('210px');
    click(popoverButtons()[0]);
    expect(h.spies.deleteNode).not.toHaveBeenCalled();

    // Batch bar delete uses the same wording and confirms both deletes.
    click(h.target.querySelector('[role="toolbar"] button.danger')!);
    expect(popover()?.querySelector('.confirm-popover-heading')?.textContent).toBe(
      '选中的 2 条笔记将会被放入回收站',
    );
    click(popoverButtons()[1]);
    await vi.waitFor(() => {
      expect(h.spies.deleteNode).toHaveBeenCalledWith('db', 1);
      expect(h.spies.deleteNode).toHaveBeenCalledWith('db', 2);
    });
  });
});

describe('NoteList row context menu', () => {
  it('opens from the whole row and marks delete as dangerous', () => {
    const h = mount();
    const row = h.target.querySelectorAll('.row')[0];
    contextmenu(row);

    expect(h.target.querySelector('[role="menu"]')).not.toBeNull();
    expect(h.store.selectedNoteId).toBe(1);
    const labels = menuItems(h.target).map((item) => item.textContent ?? '');
    expect(labels.some((label) => label.includes('打开'))).toBe(true);
    expect(labels.some((label) => label.includes('重命名'))).toBe(true);
    expect(labels.some((label) => label.includes('移动到…'))).toBe(true);
    expect(labels.some((label) => label.includes('复制链接'))).toBe(true);
    const del = menuItems(h.target).find((item) => item.textContent?.includes('删除'))!;
    expect(del).not.toBeUndefined();
    expect(del.classList.contains('danger')).toBe(true);
  });
});
