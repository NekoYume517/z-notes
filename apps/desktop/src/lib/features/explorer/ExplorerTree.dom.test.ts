import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  NodeDto,
  NoteDto,
  NotePageDto,
  NoteSummaryDto,
  TreeEntryDto,
} from '../../ipc/bindings';
import { NotesStore } from '../../stores/notes';
import ExplorerTree, { BROWSE_MODE_STORAGE_KEY } from './ExplorerTree';
import type { ExplorerApi } from './treeApi';

function node(
  id: number,
  parentId: number | null,
  nodeType: string,
  title: string,
): NodeDto {
  return {
    id,
    uid: `uid-${id}`,
    parent_id: parentId,
    node_type: nodeType,
    title,
    icon: null,
    sort: 0,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
    deleted: false,
  };
}

function entry(
  id: number,
  parentId: number | null,
  nodeType: string,
  title: string,
  depth = 0,
): TreeEntryDto {
  return { node: node(id, parentId, nodeType, title), depth };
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

function noteDto(id: number, title: string): NoteDto {
  return { node: node(id, null, 'note', title), blocks: [] };
}

function initialTree(): TreeEntryDto[] {
  return [
    entry(1, null, 'folder', '工作'),
    entry(2, null, 'note', '子笔记'),
    entry(3, null, 'folder', '归档'),
  ];
}

interface Harness {
  target: HTMLElement;
  store: NotesStore;
  spies: {
    listTree: ReturnType<typeof vi.fn>;
    createNode: ReturnType<typeof vi.fn>;
    renameNode: ReturnType<typeof vi.fn>;
    onfolder: ReturnType<typeof vi.fn>;
    oncreate: ReturnType<typeof vi.fn>;
    onselectnote: ReturnType<typeof vi.fn>;
    onmutate: ReturnType<typeof vi.fn>;
  };
  destroy: () => void;
}

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
  document.body.innerHTML = '';
  window.localStorage.removeItem(BROWSE_MODE_STORAGE_KEY);
});

function mount(options: { selectedNodeId?: number | null; tree?: TreeEntryDto[] } = {}): Harness {
  let tree = options.tree ?? initialTree();
  const listTree = vi.fn(async () => tree.map((row) => ({ ...row, node: { ...row.node } })));
  const renameNode = vi.fn(async (_db: string, id: number, title: string) => {
    tree = tree.map((row) =>
      row.node.id === id ? { ...row, node: { ...row.node, title } } : row,
    );
    return tree.find((row) => row.node.id === id)!.node;
  });
  let nextId = 100;
  const createNode = vi.fn(async (_db: string, parentId: number | null, nodeType: string, title: string) => {
    const created = node(nextId, parentId, nodeType, title);
    nextId += 1;
    const parentIndex = parentId == null ? -1 : tree.findIndex((row) => row.node.id === parentId);
    const parentDepth = parentIndex >= 0 ? tree[parentIndex].depth : -1;
    let insertAt = tree.length;
    if (parentIndex >= 0) {
      let cursor = parentIndex + 1;
      while (cursor < tree.length && tree[cursor].depth > tree[parentIndex].depth) cursor += 1;
      insertAt = cursor;
    }
    tree = [
      ...tree.slice(0, insertAt),
      entry(created.id, parentId, nodeType, title, parentDepth + 1),
      ...tree.slice(insertAt),
    ];
    return created;
  });
  const api: ExplorerApi = {
    listTree,
    createNode,
    renameNode,
    moveNode: async (_db, id, newParentId) => node(id, newParentId, 'folder', 'x'),
    reorderNode: async (_db, id, newSort) => node(id, null, 'folder', `sort-${newSort}`),
    deleteNode: async () => true,
    createNote: async (_db, _parentId, title) => noteDto(20, title),
    getNote: async (_db, id) => noteDto(id, 'Loaded'),
    updateNoteTitle: async (_db, id, title) => noteDto(id, title),
    listNotes: async (): Promise<NotePageDto> => ({
      notes: [summary(2, '子笔记')],
      next_cursor: null,
      has_more: false,
    }),
  };
  const store = new NotesStore(api);
  store.dbPath = 'db';
  store.tree = tree.map((row) => ({ ...row, node: { ...row.node } }));
  store.selectedNodeId = options.selectedNodeId ?? null;
  const onfolder = vi.fn();
  const oncreate = vi.fn();
  const onselectnote = vi.fn();
  const onmutate = vi.fn();
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(ExplorerTree, {
        store,
        onfolder,
        oncreate,
        onselectnote,
        onmutate,
      }),
    ),
  );
  const destroy = () => {
    root.unmount();
    target.remove();
  };
  cleanup = destroy;
  return {
    target,
    store,
    spies: { listTree, createNode, renameNode, onfolder, oncreate, onselectnote, onmutate },
    destroy,
  };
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

function inputFor(target: HTMLElement, id: number): HTMLInputElement | null {
  return target.querySelector<HTMLInputElement>(`[data-node="${id}"] input.inline-rename-input`);
}

describe('ExplorerTree inline rename', () => {
  it('turns a double-clicked folder into an input and renames on Enter', async () => {
    const h = mount();
    const label = h.target.querySelector('[data-node="1"] .label')!;
    dblclick(label);

    const input = inputFor(h.target, 1);
    expect(input).not.toBeNull();
    expect(input!.value).toBe('工作');
    expect(document.activeElement).toBe(input);
    expect(input!.selectionStart).toBe(0);
    expect(input!.selectionEnd).toBe(2);
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();

    type(input!, '项目');
    keydown(input!, 'Enter');

    expect(inputFor(h.target, 1)).toBeNull();
    await vi.waitFor(() => {
      expect(h.spies.renameNode).toHaveBeenCalledWith('db', 1, '项目');
    });
    await vi.waitFor(() => {
      expect(h.target.querySelector('[data-node="1"] .title')?.textContent).toBe('项目');
      expect(h.spies.onmutate).toHaveBeenCalled();
    });
  });

  it('also renames a note row in place (the full tree always includes notes)', () => {
    const h = mount();
    dblclick(h.target.querySelector('[data-node="2"] .label')!);
    const input = inputFor(h.target, 2);
    expect(input).not.toBeNull();
    expect(input!.value).toBe('子笔记');
  });

  it('cancels on Escape and restores the original title', () => {
    const h = mount();
    dblclick(h.target.querySelector('[data-node="1"]')!);
    const input = inputFor(h.target, 1)!;
    type(input, '不要了');
    keydown(input, 'Escape');

    expect(inputFor(h.target, 1)).toBeNull();
    expect(h.spies.renameNode).not.toHaveBeenCalled();
    expect(h.target.querySelector('[data-node="1"] .title')?.textContent).toBe('工作');
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();
  });

  it('commits on blur (focus leaving the input)', async () => {
    const h = mount();
    dblclick(h.target.querySelector('[data-node="1"] .label')!);
    const input = inputFor(h.target, 1)!;
    type(input, '改名');
    flushSync(() => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));

    await vi.waitFor(() => {
      expect(h.spies.renameNode).toHaveBeenCalledWith('db', 1, '改名');
    });
  });

  it('does not submit an empty name on blur', () => {
    const h = mount();
    dblclick(h.target.querySelector('[data-node="1"] .label')!);
    const input = inputFor(h.target, 1)!;
    type(input, '   ');
    flushSync(() => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));

    expect(inputFor(h.target, 1)).toBeNull();
    expect(h.spies.renameNode).not.toHaveBeenCalled();
    expect(h.target.querySelector('[data-node="1"] .title')?.textContent).toBe('工作');
  });

  it('starts the same in-place edit from F2 without opening a prompt', () => {
    const h = mount({ selectedNodeId: 1 });
    const tree = h.target.querySelector('ul.tree')!;
    keydown(tree, 'F2');

    const input = inputFor(h.target, 1);
    expect(input).not.toBeNull();
    expect(input!.value).toBe('工作');
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();
  });

  it('starts the same in-place edit from the context menu rename item', () => {
    const h = mount();
    contextmenu(h.target.querySelector('[data-node="1"]')!);
    const rename = menuItems(h.target).find((item) => item.textContent?.includes('重命名'))!;
    click(rename);

    const input = inputFor(h.target, 1);
    expect(input).not.toBeNull();
    expect(input!.value).toBe('工作');
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe('ExplorerTree browse modes', () => {
  it('switches between the full tree and a file-manager view of the current directory', () => {
    const h = mount({
      tree: [
        entry(1, null, 'folder', '工作'),
        entry(4, 1, 'folder', '子目录', 1),
        entry(5, 4, 'note', '深层笔记', 2),
        entry(6, null, 'note', '根目录笔记'),
      ],
    });
    // Full tree mode shows folders and notes at every depth, including root notes.
    const treeTexts = () =>
      Array.from(h.target.querySelectorAll('.row')).map((row) => row.textContent?.trim() ?? '');
    expect(treeTexts().some((text) => text.includes('根目录笔记'))).toBe(true);
    expect(treeTexts().some((text) => text.includes('深层笔记'))).toBe(true);

    const modeButton = (label: string) =>
      Array.from(h.target.querySelectorAll<HTMLButtonElement>('.browse-mode-switch button')).find(
        (button) => button.textContent?.trim() === label,
      )!;
    click(modeButton('文件管理'));

    // Root of the file-manager view: only direct children, folders and root notes.
    expect(treeTexts().map((text) => text.replace(/\s+/g, ' '))).toEqual(['工作', '根目录笔记']);
    const back = h.target.querySelector<HTMLButtonElement>('.dir-back')!;
    expect(back.textContent).toContain('返回上一个目录');
    expect(back.disabled).toBe(true);
    expect(h.target.querySelector('.dir-path')?.textContent).toBe('根目录');

    // Entering a folder shows only its direct children and enables back.
    click(h.target.querySelector('[data-node="1"] .label')!);
    expect(treeTexts().map((text) => text.replace(/\s+/g, ' '))).toEqual(['子目录']);
    expect(back.disabled).toBe(false);
    expect(h.target.querySelector('.dir-path')?.textContent).toBe('根目录 / 工作');

    click(h.target.querySelector('[data-node="4"] .label')!);
    expect(treeTexts().map((text) => text.replace(/\s+/g, ' '))).toEqual(['深层笔记']);
    expect(h.target.querySelector('.dir-path')?.textContent).toBe('根目录 / 工作 / 子目录');

    // Back returns to the previous directory, then disables at root.
    click(h.target.querySelector('.dir-back')!);
    expect(treeTexts().map((text) => text.replace(/\s+/g, ' '))).toEqual(['子目录']);
    click(h.target.querySelector('.dir-back')!);
    expect(treeTexts().map((text) => text.replace(/\s+/g, ' '))).toEqual(['工作', '根目录笔记']);
    expect(h.target.querySelector<HTMLButtonElement>('.dir-back')?.disabled).toBe(true);
  });

  it('animates the listing in from the right when entering a folder and from the left when going back', () => {
    type AnimateCall = { target: Element; keyframes: Keyframe[] | PropertyIndexedKeyframes; options: KeyframeAnimationOptions };
    const calls: AnimateCall[] = [];
    const originalAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = function (
      this: HTMLElement,
      keyframes: Keyframe[] | PropertyIndexedKeyframes,
      options?: number | KeyframeAnimationOptions,
    ) {
      calls.push({
        target: this,
        keyframes,
        options: typeof options === 'number' ? { duration: options } : options ?? {},
      });
      return { cancel() {}, finish() {}, pause() {}, play() {} } as unknown as Animation;
    } as typeof HTMLElement.prototype.animate;

    try {
      const h = mount({
        tree: [entry(1, null, 'folder', '工作'), entry(4, 1, 'folder', '子目录', 1), entry(5, 4, 'note', '深层笔记', 2)],
      });
      const modeButton = (label: string) =>
        Array.from(h.target.querySelectorAll<HTMLButtonElement>('.browse-mode-switch button')).find(
          (button) => button.textContent?.trim() === label,
        )!;
      click(modeButton('文件管理'));
      const tree = h.target.querySelector<HTMLElement>('.tree')!;
      calls.length = 0;

      click(h.target.querySelector('[data-node="1"] .label')!);
      const enterCall = calls.find((call) => call.target === tree);
      expect(enterCall).toBeDefined();
      expect((enterCall!.keyframes as Keyframe[])[0]).toMatchObject({ opacity: 0, translate: '16px 0' });
      expect(enterCall!.options.duration).toBe(220);

      calls.length = 0;
      click(h.target.querySelector('.dir-back')!);
      const backCall = calls.find((call) => call.target === tree);
      expect(backCall).toBeDefined();
      expect((backCall!.keyframes as Keyframe[])[0]).toMatchObject({ opacity: 0, translate: '-16px 0' });
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
    }
  });

  it('remembers the chosen browse mode across relaunches', () => {
    const tree = [
      entry(1, null, 'folder', '工作'),
      entry(4, 1, 'note', '子笔记', 1),
      entry(6, null, 'note', '根目录笔记'),
    ];
    const h = mount({ tree });
    const modeButton = (label: string) =>
      Array.from(h.target.querySelectorAll<HTMLButtonElement>('.browse-mode-switch button')).find(
        (button) => button.textContent?.trim() === label,
      )!;
    const activeMode = () =>
      h.target.querySelector('.browse-mode-switch button.active')?.textContent?.trim();
    expect(activeMode()).toBe('目录树');

    click(modeButton('文件管理'));
    expect(activeMode()).toBe('文件管理');
    expect(window.localStorage.getItem(BROWSE_MODE_STORAGE_KEY)).toBe('directory');
    expect(h.target.querySelector('.dir-path')?.textContent).toBe('根目录');
    h.destroy();

    // A fresh mount (app relaunch) opens directly in file-manager mode at root.
    const relaunched = mount({ tree });
    expect(relaunched.target.querySelector('.browse-mode-switch button.active')?.textContent?.trim()).toBe('文件管理');
    expect(relaunched.target.querySelector('.dir-back')).not.toBeNull();
    expect(relaunched.target.querySelector('.dir-path')?.textContent).toBe('根目录');
    expect(
      Array.from(relaunched.target.querySelectorAll('.row')).map((row) => row.textContent?.trim()),
    ).toEqual(['工作', '根目录笔记']);

    // Switching back to the full tree is remembered as well.
    click(
      Array.from(relaunched.target.querySelectorAll<HTMLButtonElement>('.browse-mode-switch button')).find(
        (button) => button.textContent?.trim() === '目录树',
      )!,
    );
    expect(window.localStorage.getItem(BROWSE_MODE_STORAGE_KEY)).toBe('tree');
    relaunched.destroy();
    const again = mount({ tree });
    expect(again.target.querySelector('.browse-mode-switch button.active')?.textContent?.trim()).toBe('目录树');
    expect(again.target.querySelector('.dir-back')).toBeNull();
    expect(
      Array.from(again.target.querySelectorAll('.row')).map((row) => row.textContent?.trim()),
    ).toEqual(['工作', '子笔记', '根目录笔记']);
  });

  it('shows no chevron or expand triangle beside folders in file-manager mode', () => {
    const h = mount({
      tree: [entry(1, null, 'folder', '工作'), entry(4, 1, 'note', '子笔记', 1), entry(2, null, 'note', '根目录笔记')],
    });
    // Tree mode keeps the real expand toggle on folders with children.
    const treeFolder = h.target.querySelector('[data-node="1"]')!;
    expect(treeFolder.querySelector('button.toggle')).not.toBeNull();
    const modeButton = Array.from(
      h.target.querySelectorAll<HTMLButtonElement>('.browse-mode-switch button'),
    ).find((button) => button.textContent?.trim() === '文件管理')!;
    click(modeButton);

    const folderRow = h.target.querySelector('[data-node="1"]')!;
    const noteRow = h.target.querySelector('[data-node="2"]')!;
    for (const row of [folderRow, noteRow]) {
      expect(row.querySelector('.toggle')).toBeNull();
      expect(row.querySelector('.toggle-spacer svg')).toBeNull();
      expect(row.querySelector('.toggle-spacer')?.childElementCount).toBe(0);
    }
    // The blank spacer stays so folder and note labels share the same left edge.
    expect(folderRow.querySelector('.toggle-spacer')).not.toBeNull();
    expect(noteRow.querySelector('.toggle-spacer')).not.toBeNull();
    expect(folderRow.querySelector('.toggle-spacer')?.className).toBe('toggle-spacer');
  });

  it('opens notes from either browse mode through onselectnote', () => {
    const h = mount({ tree: [entry(2, null, 'note', '根目录笔记')] });
    click(h.target.querySelector('[data-node="2"] .label')!);
    expect(h.spies.onselectnote).toHaveBeenCalledWith(2);

    const dirMode = Array.from(
      h.target.querySelectorAll<HTMLButtonElement>('.browse-mode-switch button'),
    ).find((button) => button.textContent?.trim() === '文件管理')!;
    click(dirMode);
    click(h.target.querySelector('[data-node="2"] .label')!);
    expect(h.spies.onselectnote).toHaveBeenCalledTimes(2);
  });
});

describe('ExplorerTree visual alignment', () => {
  it('marks the whole row as selected so the pill covers chevron, label and actions', () => {
    const h = mount({ selectedNodeId: 1 });
    const row = h.target.querySelector('[data-node="1"]')!;
    expect(row.classList.contains('selected')).toBe(true);
    expect(row.querySelector('.label')?.classList.contains('selected')).toBe(true);
    expect(h.target.querySelector('[data-node="3"]')?.classList.contains('selected')).toBe(false);
  });

  it('keeps nested rows indented by 18px from the shared gutter', () => {
    const h = mount({
      tree: [entry(1, null, 'folder', '工作'), entry(4, 1, 'folder', '子目录', 1)],
    });
    const root = h.target.querySelector<HTMLElement>('[data-node="1"]')!;
    const child = h.target.querySelector<HTMLElement>('[data-node="4"]')!;
    expect(root.style.paddingLeft).toBe('0px');
    expect(child.style.paddingLeft).toBe('18px');
  });
});

describe('ExplorerTree row context menu', () => {
  it('opens from anywhere on the row and selects an unselected row', () => {
    const h = mount();
    const row = h.target.querySelector('[data-node="1"]')!;
    contextmenu(row);

    const menu = h.target.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(h.store.selectedNodeId).toBe(1);

    const labels = menuItems(h.target).map((item) => item.textContent ?? '');
    expect(labels.some((label) => label.includes('新建笔记'))).toBe(true);
    expect(labels.some((label) => label.includes('新建文件夹'))).toBe(true);
    expect(labels.some((label) => label.includes('重命名'))).toBe(true);
    expect(labels.some((label) => label.includes('移动到…'))).toBe(true);
    expect(labels.some((label) => label.includes('复制链接'))).toBe(true);
    expect(labels.some((label) => label.includes('删除'))).toBe(true);

    const copy = menuItems(h.target).find((item) => item.textContent?.includes('复制链接'))!;
    expect(copy.disabled).toBe(true);
    const del = menuItems(h.target).find((item) => item.textContent?.includes('删除'))!;
    expect(del.classList.contains('danger')).toBe(true);
  });

  it('creates a note inside the folder from the menu', () => {
    const h = mount();
    contextmenu(h.target.querySelector('[data-node="1"]')!);
    const newNote = menuItems(h.target).find((item) => item.textContent?.includes('新建笔记'))!;
    click(newNote);

    expect(h.spies.oncreate).toHaveBeenCalledWith(1);
  });

  it('creates a folder inside the right-clicked folder and starts renaming in place', async () => {
    const h = mount();
    contextmenu(h.target.querySelector('[data-node="1"]')!);
    const newFolder = menuItems(h.target).find((item) => item.textContent?.includes('新建文件夹'))!;
    click(newFolder);

    await vi.waitFor(() => {
      expect(h.spies.createNode).toHaveBeenCalledWith('db', 1, 'folder', '新建文件夹');
    });
    const input = await vi.waitFor(() => {
      const found = inputFor(h.target, 100);
      expect(found).not.toBeNull();
      return found!;
    });
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();
    expect(input.value).toBe('新建文件夹');
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('新建文件夹'.length);
    expect(h.target.querySelector('[data-node="100"] .label')?.classList.contains('selected')).toBe(true);
  });
});

describe('ExplorerTree new folder', () => {
  it('creates at the root from the toolbar and lets the user type over the default name', async () => {
    const h = mount();
    click(h.target.querySelector('.toolbar button[aria-label="新建文件夹"]')!);

    await vi.waitFor(() => {
      expect(h.spies.createNode).toHaveBeenCalledWith('db', null, 'folder', '新建文件夹');
    });
    const input = await vi.waitFor(() => {
      const found = inputFor(h.target, 100);
      expect(found).not.toBeNull();
      return found!;
    });
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();
    expect(h.target.querySelector('[data-node="100"]')?.classList.contains('editing')).toBe(true);
    expect(document.activeElement).toBe(input);

    type(input, '项目资料');
    keydown(input, 'Enter');

    expect(inputFor(h.target, 100)).toBeNull();
    await vi.waitFor(() => {
      expect(h.spies.renameNode).toHaveBeenCalledWith('db', 100, '项目资料');
    });
    await vi.waitFor(() => {
      expect(h.target.querySelector('[data-node="100"] .title')?.textContent).toBe('项目资料');
    });
    expect(h.spies.onmutate).toHaveBeenCalled();
  });

  it('creates under the selected folder from the toolbar', async () => {
    const h = mount({ selectedNodeId: 1 });
    click(h.target.querySelector('.toolbar button[aria-label="新建文件夹"]')!);

    await vi.waitFor(() => {
      expect(h.spies.createNode).toHaveBeenCalledWith('db', 1, 'folder', '新建文件夹');
    });
    await vi.waitFor(() => {
      expect(inputFor(h.target, 100)).not.toBeNull();
    });
  });

  it('creates inside a folder from its quick action and expands a collapsed parent', async () => {
    const h = mount({
      tree: [entry(1, null, 'folder', '工作'), entry(4, 1, 'folder', '子目录', 1)],
    });
    click(h.target.querySelector('[data-node="1"] .toggle')!);
    expect(h.target.querySelector('[data-node="4"]')).toBeNull();

    click(h.target.querySelector('[data-node="1"] .actions button[aria-label*="新建文件夹"]')!);

    await vi.waitFor(() => {
      expect(h.spies.createNode).toHaveBeenCalledWith('db', 1, 'folder', '新建文件夹');
    });
    await vi.waitFor(() => {
      expect(inputFor(h.target, 100)).not.toBeNull();
    });
    expect(h.target.querySelector('[data-node="4"]')).not.toBeNull();
  });

  it('keeps the default name on Escape', async () => {
    const h = mount();
    click(h.target.querySelector('.toolbar button[aria-label="新建文件夹"]')!);
    const first = await vi.waitFor(() => {
      const found = inputFor(h.target, 100);
      expect(found).not.toBeNull();
      return found!;
    });
    keydown(first, 'Escape');

    expect(inputFor(h.target, 100)).toBeNull();
    expect(h.target.querySelector('[data-node="100"] .title')?.textContent).toBe('新建文件夹');
    expect(h.spies.renameNode).not.toHaveBeenCalled();
  });

  it('numbers repeated sibling folders like a file manager', async () => {
    const h = mount({ tree: [entry(1, null, 'folder', '新建文件夹')] });
    click(h.target.querySelector('.toolbar button[aria-label="新建文件夹"]')!);

    await vi.waitFor(() => {
      expect(h.spies.createNode).toHaveBeenCalledWith('db', null, 'folder', '新建文件夹 (2)');
    });
    const input = await vi.waitFor(() => {
      const found = inputFor(h.target, 100);
      expect(found).not.toBeNull();
      return found!;
    });
    expect(input.value).toBe('新建文件夹 (2)');
  });

  it('keeps the default name when the input is blurred unchanged', async () => {
    const h = mount();
    click(h.target.querySelector('.toolbar button[aria-label="新建文件夹"]')!);
    const input = await vi.waitFor(() => {
      const found = inputFor(h.target, 100);
      expect(found).not.toBeNull();
      return found!;
    });
    type(input, '');
    flushSync(() => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));

    expect(inputFor(h.target, 100)).toBeNull();
    expect(h.target.querySelector('[data-node="100"] .title')?.textContent).toBe('新建文件夹');
    expect(h.spies.renameNode).not.toHaveBeenCalled();
  });
});
