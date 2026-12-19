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
import { ROOT_OPTION_LABEL } from '../../components/promptDialog';
import ExplorerTree, { BROWSE_MODE_STORAGE_KEY } from './ExplorerTree';
import type { ExportScope } from '../export/transferFlow';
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
    deleteNode: ReturnType<typeof vi.fn>;
    moveNode: ReturnType<typeof vi.fn>;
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

function mount(options: {
  selectedNodeId?: number | null;
  tree?: TreeEntryDto[];
  onimport?: (parentId: number | null) => void | Promise<void>;
  onexport?: (scope: ExportScope) => void | Promise<void>;
} = {}): Harness {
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
  const deleteNode = vi.fn(async (_db: string, id: number) => {
    tree = tree.filter((row) => row.node.id !== id);
    return true;
  });
  const moveNode = vi.fn(async (_db: string, id: number, newParentId: number | null) =>
    node(id, newParentId, 'folder', 'x'),
  );
  const api: ExplorerApi = {
    listTree,
    createNode,
    renameNode,
    moveNode,
    reorderNode: async (_db, id, newSort) => node(id, null, 'folder', `sort-${newSort}`),
    deleteNode,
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
        onimport: options.onimport,
        onexport: options.onexport,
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
    spies: { listTree, createNode, renameNode, deleteNode, moveNode, onfolder, oncreate, onselectnote, onmutate },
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
  const toggleMode = (target: HTMLElement) =>
    click(target.querySelector('.browse-mode-toggle')!);
  const rowTitles = (target: HTMLElement) =>
    Array.from(target.querySelectorAll('.row .title')).map((el) => el.textContent?.trim() ?? '');
  const crumbTitles = (target: HTMLElement) =>
    Array.from(target.querySelectorAll('.explorer-breadcrumb .crumb:not(.ghost)')).map(
      (el) => el.textContent?.trim() ?? '',
    );
  const navButton = (target: HTMLElement, cls: string) =>
    target.querySelector<HTMLButtonElement>(`.dir-nav .${cls}`)!;

  it('switches between the full tree and a file-manager table with icon controls and breadcrumb', () => {
    const h = mount({
      tree: [
        entry(1, null, 'folder', '工作'),
        entry(4, 1, 'folder', '子目录', 1),
        entry(5, 4, 'note', '深层笔记', 2),
        entry(6, null, 'note', '根目录笔记'),
      ],
    });
    // Full tree mode shows folders and notes at every depth, without table columns.
    expect(rowTitles(h.target)).toEqual(['工作', '子目录', '深层笔记', '根目录笔记']);
    expect(h.target.querySelector('.file-columns')).toBeNull();
    const toggle = h.target.querySelector<HTMLButtonElement>('.browse-mode-toggle')!;
    expect(toggle.getAttribute('data-mode')).toBe('tree');
    expect(toggle.getAttribute('aria-label')).toBe('切换到文件夹形式');
    expect(toggle.querySelector('svg')).not.toBeNull();

    toggleMode(h.target);
    expect(toggle.getAttribute('data-mode')).toBe('directory');
    expect(toggle.getAttribute('aria-label')).toBe('切换到树状结构');

    // Root of the file-manager view: only direct children, folders and root notes.
    expect(rowTitles(h.target)).toEqual(['工作', '根目录笔记']);
    const headers = Array.from(h.target.querySelectorAll('.file-columns span')).map(
      (el) => el.textContent?.trim() ?? '',
    );
    expect(headers).toEqual(['名称', '创建时间', '修改时间', '']);
    const folderRow = h.target.querySelector('[data-node="1"]')!;
    expect(folderRow.classList.contains('directory-row')).toBe(true);
    expect(folderRow.querySelector('.cell-created')?.textContent).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/,
    );
    expect(folderRow.querySelector('.cell-updated')?.textContent).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/,
    );

    // Icon navigation controls: all disabled at the root.
    const back = navButton(h.target, 'dir-back');
    const forward = navButton(h.target, 'dir-forward');
    const up = navButton(h.target, 'dir-up');
    expect(back.getAttribute('aria-label')).toBe('后退');
    expect(forward.getAttribute('aria-label')).toBe('前进');
    expect(up.getAttribute('aria-label')).toBe('上一级文件夹');
    expect(back.querySelector('svg')).not.toBeNull();
    expect(forward.querySelector('svg')).not.toBeNull();
    expect(up.querySelector('svg')).not.toBeNull();
    expect(back.disabled).toBe(true);
    expect(forward.disabled).toBe(true);
    expect(up.disabled).toBe(true);
    expect(crumbTitles(h.target)).toEqual(['主目录']);
    expect(h.target.querySelector('.explorer-breadcrumb .crumb.current.static')?.textContent).toBe('主目录');

    // Entering folders updates the breadcrumb and history controls.
    click(h.target.querySelector('[data-node="1"] .label')!);
    expect(rowTitles(h.target)).toEqual(['子目录']);
    expect(crumbTitles(h.target)).toEqual(['主目录', '工作']);
    expect(back.disabled).toBe(false);
    expect(forward.disabled).toBe(true);
    expect(up.disabled).toBe(false);
    expect(h.target.querySelector('.explorer-breadcrumb .crumb.current')?.textContent).toBe('工作');

    click(h.target.querySelector('[data-node="4"] .label')!);
    expect(rowTitles(h.target)).toEqual(['深层笔记']);
    expect(crumbTitles(h.target)).toEqual(['主目录', '工作', '子目录']);

    // Back / forward navigate the history stack.
    click(h.target.querySelector('.dir-back')!);
    expect(rowTitles(h.target)).toEqual(['子目录']);
    expect(crumbTitles(h.target)).toEqual(['主目录', '工作']);
    expect(forward.disabled).toBe(false);
    click(h.target.querySelector('.dir-forward')!);
    expect(rowTitles(h.target)).toEqual(['深层笔记']);
    expect(crumbTitles(h.target)).toEqual(['主目录', '工作', '子目录']);
    expect(forward.disabled).toBe(true);

    // Up goes to the parent folder and clears the forward stack.
    click(h.target.querySelector('.dir-up')!);
    expect(rowTitles(h.target)).toEqual(['子目录']);
    expect(crumbTitles(h.target)).toEqual(['主目录', '工作']);
    expect(forward.disabled).toBe(true);

    // Clicking an ancestor breadcrumb returns to the root.
    click(h.target.querySelector('.explorer-breadcrumb .crumb')!);
    expect(rowTitles(h.target)).toEqual(['工作', '根目录笔记']);
    expect(crumbTitles(h.target)).toEqual(['主目录']);
    expect(up.disabled).toBe(true);
  });

  it('edits the current folder name in place from the breadcrumb', async () => {
    const h = mount({
      tree: [entry(1, null, 'folder', '工作'), entry(4, 1, 'note', '子笔记', 1)],
    });
    toggleMode(h.target);
    click(h.target.querySelector('[data-node="1"] .label')!);
    expect(crumbTitles(h.target)).toEqual(['主目录', '工作']);

    click(h.target.querySelector('.explorer-breadcrumb button.crumb.current')!);
    const input = h.target.querySelector<HTMLInputElement>(
      '.explorer-breadcrumb input.inline-rename-input',
    );
    expect(input).not.toBeNull();
    expect(input!.value).toBe('工作');
    expect(document.activeElement).toBe(input);

    type(input!, '项目');
    keydown(input!, 'Enter');
    await vi.waitFor(() => {
      expect(h.spies.renameNode).toHaveBeenCalledWith('db', 1, '项目');
    });
    await vi.waitFor(() => {
      expect(crumbTitles(h.target)).toEqual(['主目录', '项目']);
    });
    expect(h.target.querySelector('.explorer-breadcrumb input')).toBeNull();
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
      toggleMode(h.target);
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
    const activeMode = (target: HTMLElement) =>
      target.querySelector('.browse-mode-toggle')?.getAttribute('data-mode');
    expect(activeMode(h.target)).toBe('tree');

    toggleMode(h.target);
    expect(activeMode(h.target)).toBe('directory');
    expect(window.localStorage.getItem(BROWSE_MODE_STORAGE_KEY)).toBe('directory');
    expect(crumbTitles(h.target)).toEqual(['主目录']);
    h.destroy();

    // A fresh mount (app relaunch) opens directly in file-manager mode at root.
    const relaunched = mount({ tree });
    expect(activeMode(relaunched.target)).toBe('directory');
    expect(relaunched.target.querySelector('.dir-back')).not.toBeNull();
    expect(crumbTitles(relaunched.target)).toEqual(['主目录']);
    expect(rowTitles(relaunched.target)).toEqual(['工作', '根目录笔记']);

    // Switching back to the full tree is remembered as well.
    toggleMode(relaunched.target);
    expect(window.localStorage.getItem(BROWSE_MODE_STORAGE_KEY)).toBe('tree');
    relaunched.destroy();
    const again = mount({ tree });
    expect(activeMode(again.target)).toBe('tree');
    expect(again.target.querySelector('.dir-back')).toBeNull();
    expect(rowTitles(again.target)).toEqual(['工作', '子笔记', '根目录笔记']);
  });

  it('shows no chevron or expand triangle beside folders in file-manager mode', () => {
    const h = mount({
      tree: [entry(1, null, 'folder', '工作'), entry(4, 1, 'note', '子笔记', 1), entry(2, null, 'note', '根目录笔记')],
    });
    // Tree mode keeps the real expand toggle on folders with children.
    const treeFolder = h.target.querySelector('[data-node="1"]')!;
    expect(treeFolder.querySelector('button.toggle')).not.toBeNull();
    toggleMode(h.target);

    const folderRow = h.target.querySelector('[data-node="1"]')!;
    const noteRow = h.target.querySelector('[data-node="2"]')!;
    for (const row of [folderRow, noteRow]) {
      expect(row.classList.contains('directory-row')).toBe(true);
      expect(row.querySelector('.toggle')).toBeNull();
      expect(row.querySelector('.toggle-spacer')).toBeNull();
    }
  });

  it('opens notes from either browse mode through onselectnote', () => {
    const h = mount({ tree: [entry(2, null, 'note', '根目录笔记')] });
    click(h.target.querySelector('[data-node="2"] .label')!);
    expect(h.spies.onselectnote).toHaveBeenCalledWith(2);

    toggleMode(h.target);
    click(h.target.querySelector('[data-node="2"] .label')!);
    expect(h.spies.onselectnote).toHaveBeenCalledTimes(2);
  });

  it('double-click only opens real notes; a non-folder row of another type never triggers onselectnote', () => {
    const h = mount({
      tree: [
        entry(1, null, 'folder', '默认'),
        entry(2, null, 'note', '正常笔记'),
        entry(3, null, 'page', '旧类型行'),
      ],
    });
    toggleMode(h.target);
    // A legacy/unknown node type is rendered as a row, but get_note would
    // reject it with `note <id> not found`; the row must not ask to open it.
    dblclick(h.target.querySelector('[data-node="3"]')!);
    expect(h.spies.onselectnote).not.toHaveBeenCalled();
    // Real notes still open on double-click in file-manager mode.
    dblclick(h.target.querySelector('[data-node="2"]')!);
    expect(h.spies.onselectnote).toHaveBeenCalledTimes(1);
    expect(h.spies.onselectnote).toHaveBeenCalledWith(2);
    // Folders still enter on double-click.
    dblclick(h.target.querySelector('[data-node="1"]')!);
    expect(h.target.querySelector('[data-node="1"]')).toBeNull();
    expect(h.target.querySelectorAll('.explorer-breadcrumb .crumb:not(.ghost)')[1]?.textContent).toBe('默认');
    expect(h.spies.onselectnote).toHaveBeenCalledTimes(1);
  });
});

describe('ExplorerTree blank and note-row context menus', () => {
  it('shows only new note / new folder when right-clicking blank space in the file list', () => {
    const h = mount();
    contextmenu(h.target.querySelector('ul.tree')!, 50, 80);

    const labels = menuItems(h.target).map((item) => item.textContent?.trim() ?? '');
    expect(labels).toEqual(['新建笔记', '新建文件夹', '导入…', '导出笔记库…']);
    expect(h.target.querySelector('[role="menu"]')).not.toBeNull();
  });

  it('creates a new folder in the current directory from the blank-space menu', async () => {
    const h = mount();
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('[data-node="1"] .label')!);
    // The folder is now open; its row is gone and the breadcrumb shows it.
    expect(h.target.querySelector('[data-node="1"]')).toBeNull();
    expect(h.target.querySelectorAll('.explorer-breadcrumb .crumb:not(.ghost)')[1]?.textContent).toBe('工作');

    contextmenu(h.target.querySelector('ul.tree')!, 50, 80);
    const newFolder = menuItems(h.target).find((item) => item.textContent?.includes('新建文件夹'))!;
    click(newFolder);

    await vi.waitFor(() => {
      expect(h.spies.createNode).toHaveBeenCalledWith('db', 1, 'folder', '新建文件夹');
    });
    await vi.waitFor(() => {
      expect(inputFor(h.target, 100)).not.toBeNull();
    });
  });

  it('creates a new note in the current directory from the blank-space menu', () => {
    const h = mount();
    click(h.target.querySelector('.browse-mode-toggle')!);
    contextmenu(h.target.querySelector('.file-columns')!, 50, 20);
    const newNote = menuItems(h.target).find((item) => item.textContent?.includes('新建笔记'))!;
    click(newNote);
    expect(h.spies.oncreate).toHaveBeenCalledWith(null);

    click(h.target.querySelector('[data-node="1"] .label')!);
    contextmenu(h.target.querySelector('ul.tree')!, 50, 80);
    click(menuItems(h.target).find((item) => item.textContent?.includes('新建笔记'))!);
    expect(h.spies.oncreate).toHaveBeenLastCalledWith(1);
  });

  it('offers new note / new folder at the top when right-clicking a note row in the directory view', () => {
    const h = mount({
      tree: [entry(1, null, 'folder', '工作'), entry(4, 1, 'note', '子笔记', 1)],
    });
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('[data-node="1"] .label')!);

    const noteRow = h.target.querySelector('[data-node="4"]')!;
    contextmenu(noteRow);

    const labels = menuItems(h.target).map((item) => item.textContent?.trim() ?? '');
    expect(labels[0]).toContain('新建笔记');
    expect(labels[1]).toContain('新建文件夹');
    // new note / new folder / open / rename / move / import / export / copy-link / delete
    expect(labels).toHaveLength(9);
    expect(labels.some((label) => label.includes('导入到此处…'))).toBe(true);
    expect(labels.some((label) => label.includes('导出此笔记…'))).toBe(true);
    // The row menu wins over the blank-space handler on its ancestor.
    expect(h.target.querySelectorAll('[role="menu"]')).toHaveLength(1);

    click(menuItems(h.target).find((item) => item.textContent?.includes('新建笔记'))!);
    // A note creates its siblings in the note's own folder (工作), not the root.
    expect(h.spies.oncreate).toHaveBeenCalledWith(1);
  });

  it('creates a folder next to a note from its row menu', async () => {
    const h = mount({
      tree: [entry(1, null, 'folder', '工作'), entry(4, 1, 'note', '子笔记', 1)],
    });
    click(h.target.querySelector('.browse-mode-toggle')!);
    click(h.target.querySelector('[data-node="1"] .label')!);
    contextmenu(h.target.querySelector('[data-node="4"]')!);
    click(menuItems(h.target).find((item) => item.textContent?.includes('新建文件夹'))!);

    await vi.waitFor(() => {
      expect(h.spies.createNode).toHaveBeenCalledWith('db', 1, 'folder', '新建文件夹');
    });
  });
});

describe('ExplorerTree breadcrumb item animations', () => {
  type AnimateCall = {
    target: Element;
    keyframes: Keyframe[] | PropertyIndexedKeyframes;
    options: KeyframeAnimationOptions;
  };

  function recordAnimations() {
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
    return {
      calls,
      restore: () => {
        HTMLElement.prototype.animate = originalAnimate;
      },
    };
  }

  it('animates only the entering crumbs and separator, never the address bar itself', () => {
    const recorder = recordAnimations();
    try {
      const h = mount({
        tree: [entry(1, null, 'folder', '工作'), entry(4, 1, 'folder', '子目录', 1)],
      });
      click(h.target.querySelector('.browse-mode-toggle')!);
      const bar = h.target.querySelector<HTMLElement>('.explorer-breadcrumb')!;
      recorder.calls.length = 0;

      click(h.target.querySelector('[data-node="1"] .label')!);
      // The bar itself is not animated as a whole.
      expect(recorder.calls.some((call) => call.target === bar)).toBe(false);
      const barMisc = recorder.calls.filter((call) => call.target.closest('.explorer-breadcrumb'));
      expect(barMisc.length).toBeGreaterThanOrEqual(2);
      const crumbs = h.target.querySelectorAll('.explorer-breadcrumb .crumb');
      const crumbTargets = barMisc.filter((call) => call.target.matches('.crumb'));
      const sepTargets = barMisc.filter((call) => call.target.matches('.crumb-sep'));
      expect(crumbTargets.some((call) => call.target === crumbs[1])).toBe(true);
      expect(sepTargets.some((call) => call.target === crumbs[1]?.previousElementSibling)).toBe(true);
      for (const call of barMisc) {
        expect((call.keyframes as Keyframe[])[0]).toMatchObject({ opacity: 0, translate: '8px 0' });
        expect((call.keyframes as Keyframe[])[1]).toMatchObject({ opacity: 1, translate: '0 0' });
        expect(call.options.duration).toBe(200);
      }
      // The listing still slides in from the right.
      const tree = h.target.querySelector<HTMLElement>('.tree')!;
      const enterCall = recorder.calls.find((call) => call.target === tree);
      expect(enterCall).toBeDefined();
      expect((enterCall!.keyframes as Keyframe[])[0]).toMatchObject({ opacity: 0, translate: '16px 0' });
      expect(enterCall!.options.duration).toBe(220);
    } finally {
      recorder.restore();
    }
  });

  it('fades out the removed crumb and its separator, then drops them from the DOM', async () => {
    const recorder = recordAnimations();
    try {
      const h = mount({
        tree: [entry(1, null, 'folder', '工作'), entry(4, 1, 'folder', '子目录', 1)],
      });
      click(h.target.querySelector('.browse-mode-toggle')!);
      click(h.target.querySelector('[data-node="1"] .label')!);
      click(h.target.querySelector('[data-node="4"] .label')!);
      const bar = h.target.querySelector<HTMLElement>('.explorer-breadcrumb')!;
      await vi.waitFor(() => {
        expect(bar.querySelectorAll('[data-crumb-motion="exit"]')).toHaveLength(0);
      });
      recorder.calls.length = 0;

      // Click the root crumb: 「> 工作 > 子目录」 leave, the root stays put.
      click(bar.querySelector('.explorer-breadcrumb .crumb, .explorer-breadcrumb .crumb') ?? bar.querySelector('.crumb')!);
      const barCall = recorder.calls.find((call) => call.target === bar);
      expect(barCall).toBeUndefined();

      const leaving = Array.from(bar.querySelectorAll('[data-crumb-motion="exit"]'));
      expect(
        leaving.map((el) =>
          el.classList.contains('crumb-sep') ? (el.tagName === 'BUTTON' ? 'button' : 'chevron') : el.textContent?.trim(),
        ),
      ).toEqual(['chevron', '工作', 'chevron', '子目录']);
      const ghostSeps = leaving.filter((el) => el.classList.contains('crumb-sep'));
      expect(ghostSeps.every((el) => el.tagName === 'SPAN' && el.getAttribute('aria-hidden') === 'true')).toBe(true);
      for (const el of leaving) {
        expect(el.getAttribute('aria-hidden')).toBe('true');
        const call = recorder.calls.find((item) => item.target === el);
        expect(call).toBeDefined();
        expect((call!.keyframes as Keyframe[])[0]).toMatchObject({ opacity: 1, translate: '0 0' });
        expect((call!.keyframes as Keyframe[])[1]).toMatchObject({ opacity: 0, translate: '6px 0' });
        expect(call!.options.duration).toBe(160);
      }
      // Only the root crumb stays; the ghosts cover the rest until they fade.
      const visibleCrumbs = Array.from(bar.querySelectorAll('.crumb:not(.ghost)')).map(
        (el) => el.textContent?.trim(),
      );
      expect(visibleCrumbs).toEqual(['主目录']);
      expect(bar.querySelector('.crumb.static')?.textContent).toBe('主目录');
      // The tree still slides in from the left on the way back.
      const tree = h.target.querySelector<HTMLElement>('.tree')!;
      const backCall = recorder.calls.find((call) => call.target === tree);
      expect((backCall!.keyframes as Keyframe[])[0]).toMatchObject({ opacity: 0, translate: '-16px 0' });

      await vi.waitFor(() => {
        expect(bar.querySelectorAll('[data-crumb-motion="exit"]')).toHaveLength(0);
      });
      expect(
        Array.from(bar.querySelectorAll('.crumb')).map((el) => el.textContent?.trim()),
      ).toEqual(['主目录']);
      expect(bar.querySelectorAll('.crumb-sep')).toHaveLength(0);
    } finally {
      recorder.restore();
    }
  });

  it('keeps the address bar static and restores plain crumbs when reduced motion is requested', () => {
    const originalMatch = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false;
      },
    })) as typeof window.matchMedia;
    const recorder = recordAnimations();
    try {
      const h = mount({
        tree: [entry(1, null, 'folder', '工作'), entry(4, 1, 'folder', '子目录', 1)],
      });
      click(h.target.querySelector('.browse-mode-toggle')!);
      click(h.target.querySelector('[data-node="1"] .label')!);
      click(h.target.querySelector('[data-node="4"] .label')!);
      recorder.calls.length = 0;
      const bar = h.target.querySelector<HTMLElement>('.explorer-breadcrumb')!;
      expect(bar.querySelector('.crumb.current')?.textContent).toBe('子目录');

      click(bar.querySelector('.crumb')!);
      expect(bar.querySelectorAll('[data-crumb-motion="exit"]')).toHaveLength(0);
      expect(bar.querySelector('.crumb.static')?.textContent).toBe('主目录');
      expect(
        Array.from(bar.querySelectorAll('.crumb')).map((el) => el.textContent?.trim()),
      ).toEqual(['主目录']);
      expect(recorder.calls.some((call) => call.target.closest('.explorer-breadcrumb'))).toBe(false);
    } finally {
      recorder.restore();
      window.matchMedia = originalMatch;
    }
  });
});

describe('ExplorerTree blank-space targets and create reveal', () => {
  const titles = (target: HTMLElement) =>
    Array.from(target.querySelectorAll('.row .title')).map((el) => el.textContent?.trim() ?? '');
  const selectedTitle = (target: HTMLElement) =>
    target.querySelector('.row.selected .title')?.textContent?.trim() ?? null;
  const activeCrumbs = (target: HTMLElement) =>
    Array.from(target.querySelectorAll('.explorer-breadcrumb .crumb:not(.ghost)')).map(
      (el) => el.textContent?.trim() ?? '',
    );

  it('tree-mode blank right click targets the 默认 folder for a note and the root for a folder', () => {
    const h = mount({
      tree: [
        entry(1, null, 'folder', '工作'),
        entry(9, null, 'folder', '默认'),
        entry(4, 1, 'folder', '子目录', 1),
      ],
      selectedNodeId: 1,
    });
    // Blank space in tree mode ignores the selected row.
    contextmenu(h.target.querySelector('ul.tree')!, 50, 300);
    expect(menuItems(h.target).map((el) => el.textContent?.trim())).toEqual([
      '新建笔记',
      '新建文件夹',
      '导入…',
      '导出笔记库…',
    ]);
    click(menuItems(h.target).find((el) => el.textContent?.includes('新建笔记'))!);
    expect(h.spies.oncreate).toHaveBeenCalledWith(9);

    contextmenu(h.target.querySelector('ul.tree')!, 50, 300);
    click(menuItems(h.target).find((el) => el.textContent?.includes('新建文件夹'))!);
    return vi.waitFor(() => {
      expect(h.spies.createNode).toHaveBeenCalledWith('db', null, 'folder', '新建文件夹');
    });
  });

  it('file-manager blank right click: note at the root goes to 默认, in a subfolder stays there; folder stays in the current directory', async () => {
    const h = mount({
      tree: [entry(1, null, 'folder', '工作'), entry(9, null, 'folder', '默认'), entry(4, 1, 'folder', '子目录', 1)],
      selectedNodeId: 1,
    });
    click(h.target.querySelector('.browse-mode-toggle')!);
    // Root: note -> 默认, folder -> current dir (root = null).
    contextmenu(h.target.querySelector('ul.tree')!, 50, 200);
    click(menuItems(h.target).find((el) => el.textContent?.includes('新建笔记'))!);
    expect(h.spies.oncreate).toHaveBeenLastCalledWith(9);

    contextmenu(h.target.querySelector('ul.tree')!, 50, 200);
    click(menuItems(h.target).find((el) => el.textContent?.includes('新建文件夹'))!);
    await vi.waitFor(() => {
      expect(h.spies.createNode).toHaveBeenCalledWith('db', null, 'folder', '新建文件夹');
    });

    // Inside 工作: note -> 工作 (1), folder -> 工作 (1).
    click(h.target.querySelector('[data-node="1"] .label')!);
    contextmenu(h.target.querySelector('ul.tree')!, 50, 200);
    click(menuItems(h.target).find((el) => el.textContent?.includes('新建笔记'))!);
    expect(h.spies.oncreate).toHaveBeenLastCalledWith(1);

    contextmenu(h.target.querySelector('ul.tree')!, 50, 200);
    click(menuItems(h.target).find((el) => el.textContent?.includes('新建文件夹'))!);
    await vi.waitFor(() => {
      expect(h.spies.createNode).toHaveBeenCalledWith('db', 1, 'folder', '新建文件夹');
    });
  });

  it('do not depend on a selected row for blank-space targets', () => {
    const h = mount({
      tree: [entry(1, null, 'folder', '工作'), entry(9, null, 'folder', '默认'), entry(4, 1, 'note', '子笔记', 1)],
      selectedNodeId: 4,
    });
    // Tree mode: blank space still targets 默认 for notes even with a note row selected.
    contextmenu(h.target.querySelector('ul.tree')!, 50, 300);
    click(menuItems(h.target).find((el) => el.textContent?.includes('新建笔记'))!);
    expect(h.spies.oncreate).toHaveBeenLastCalledWith(9);
  });

  it('tree mode: creating a note expands collapsed ancestors, highlights it and scrolls it into view smoothly', async () => {
    type ScrollCall = { target: Element; arg: unknown };
    const calls: ScrollCall[] = [];
    const originalScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, arg?: unknown) {
      calls.push({ target: this, arg });
    } as typeof HTMLElement.prototype.scrollIntoView;
    try {
      const h = mount({
        tree: [
          entry(1, null, 'folder', '工作'),
          entry(4, 1, 'folder', '子目录', 1),
          entry(9, null, 'folder', '默认'),
        ],
      });
      // Collapse 工作 so its children (and any new note inside) are hidden.
      click(h.target.querySelector('[data-node="1"] .toggle')!);
      expect(h.target.querySelector('[data-node="4"]')).toBeNull();

      // Simulate the backend having created note 20 inside the collapsed 子目录.
      h.store.tree = [
        ...h.store.tree,
        entry(20, 4, 'note', '未命名笔记', 2),
      ];
      flushSync(() => {
        h.store.selectedNodeId = 20;
        h.store.revealNodeId = 20;
        h.store.revealToken += 1;
        h.store.revision += 1;
      });
      // Ancestors expanded, the new note is visible and carries the normal selected pill.
      expect(h.target.querySelector('[data-node="4"]')).not.toBeNull();
      expect(titles(h.target)).toContain('未命名笔记');
      expect(selectedTitle(h.target)).toBe('未命名笔记');
      await vi.waitFor(() => {
        expect(calls.length).toBe(1);
      });
      expect(calls[0].target).toBe(h.target.querySelector('[data-node="20"]'));
      expect(calls[0].arg).toMatchObject({ block: 'nearest', behavior: 'smooth' });

      // Reduced motion: scroll without animation.
      const originalMatch = window.matchMedia;
      window.matchMedia = ((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
          return false;
        },
      })) as typeof window.matchMedia;
      try {
        calls.length = 0;
        flushSync(() => {
          h.store.selectedNodeId = 20;
          h.store.revealNodeId = 20;
          h.store.revealToken += 1;
          h.store.revision += 1;
        });
        expect(calls[0]?.arg).toMatchObject({ behavior: 'auto' });
      } finally {
        window.matchMedia = originalMatch;
      }
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScroll;
    }
  });

  it('file-manager: creating a note in another folder switches into that folder, highlights and scrolls to it', async () => {
    const calls: Element[] = [];
    const originalScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      calls.push(this);
    } as typeof HTMLElement.prototype.scrollIntoView;
    try {
      const h = mount({
        tree: [entry(1, null, 'folder', '工作'), entry(9, null, 'folder', '默认')],
      });
      click(h.target.querySelector('.browse-mode-toggle')!);
      // At the root, 主目录.
      expect(activeCrumbs(h.target)).toEqual(['主目录']);

      // New note 20 landed in 默认 (the backend routed the root-level create there).
      h.store.tree = [...h.store.tree, entry(20, 9, 'note', '未命名笔记', 1)];
      flushSync(() => {
        h.store.selectedNodeId = 20;
        h.store.revealNodeId = 20;
        h.store.revealToken += 1;
        h.store.revision += 1;
      });

      expect(activeCrumbs(h.target)).toEqual(['主目录', '默认']);
      expect(titles(h.target)).toEqual(['未命名笔记']);
      expect(selectedTitle(h.target)).toBe('未命名笔记');
      await vi.waitFor(() => {
        expect(calls.length).toBe(1);
      });
      expect(calls[0]).toBe(h.target.querySelector('[data-node="20"]'));
      // Back returns to the directory we came from.
      click(h.target.querySelector('.dir-back')!);
      expect(activeCrumbs(h.target)).toEqual(['主目录']);
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScroll;
    }
  });

  it('file-manager: creating a note in the current folder does not switch directory and scrolls to it', async () => {
    const calls: Element[] = [];
    const originalScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      calls.push(this);
    } as typeof HTMLElement.prototype.scrollIntoView;
    try {
      const h = mount({
        tree: [entry(1, null, 'folder', '工作'), entry(9, null, 'folder', '默认')],
      });
      click(h.target.querySelector('.browse-mode-toggle')!);
      click(h.target.querySelector('[data-node="1"] .label')!);
      expect(activeCrumbs(h.target)).toEqual(['主目录', '工作']);

      h.store.tree = [...h.store.tree, entry(21, 1, 'note', '未命名笔记', 1)];
      flushSync(() => {
        h.store.selectedNodeId = 21;
        h.store.revealNodeId = 21;
        h.store.revealToken += 1;
        h.store.revision += 1;
      });

      expect(activeCrumbs(h.target)).toEqual(['主目录', '工作']);
      expect(titles(h.target)).toEqual(['未命名笔记']);
      expect(selectedTitle(h.target)).toBe('未命名笔记');
      await vi.waitFor(() => {
        expect(calls.length).toBe(1);
      });
      expect(calls[0]).toBe(h.target.querySelector('[data-node="21"]'));
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScroll;
    }
  });
});

describe('ExplorerTree delete confirmation popover', () => {
  const popover = (target: HTMLElement) =>
    target.querySelector<HTMLElement>('.confirm-popover[role="alertdialog"]');
  const popoverButtons = (target: HTMLElement) =>
    Array.from(target.querySelectorAll<HTMLButtonElement>('.confirm-popover-actions button'));

  function deleteFromRow(row: Element, x = 40, y = 60): void {
    contextmenu(row, x, y);
    const del = menuItems(document.body as unknown as HTMLElement).find((item) =>
      item.textContent?.includes('删除'),
    );
    expect(del).not.toBeUndefined();
    click(del!);
  }

  it('closes the context menu and opens a cursor-anchored popover for a folder, with no modal layer', () => {
    const h = mount();
    contextmenu(h.target.querySelector('[data-node="1"]')!, 120, 140);
    expect(h.target.querySelector('[role="menu"]')).not.toBeNull();
    click(menuItems(h.target).find((item) => item.textContent?.includes('删除'))!);

    // The menu already closed; the confirmation is a small anchored popover.
    expect(h.target.querySelector('[role="menu"]')).toBeNull();
    expect(document.querySelector('.dialog-layer')).toBeNull();
    expect(document.querySelector('.dialog-scrim')).toBeNull();
    expect(document.querySelector('select')).toBeNull();
    const panel = popover(h.target)!;
    expect(panel).not.toBeNull();
    expect(panel.style.left).toBe('120px');
    expect(panel.style.top).toBe('140px');
    expect(panel.querySelector('.confirm-popover-heading')?.textContent).toBe(
      '文件夹“工作”将会被放入回收站',
    );
    expect(panel.querySelector('.confirm-popover-detail')?.textContent).toBe(
      '30天内可恢复或在回收站中永久删除',
    );
    // Left cancel, right danger confirm; focus starts on cancel.
    const buttons = popoverButtons(h.target);
    expect(buttons.map((b) => b.textContent)).toEqual(['取消', '确认']);
    expect(buttons[1].classList.contains('danger')).toBe(true);
    expect(document.activeElement).toBe(buttons[0]);
    // Nothing is deleted until confirmed.
    expect(h.spies.deleteNode).not.toHaveBeenCalled();
  });

  it('cancels without deleting on 取消, Escape and outside pointer presses', () => {
    const h = mount();
    deleteFromRow(h.target.querySelector('[data-node="1"]')!);
    click(popoverButtons(h.target)[0]);
    expect(popover(h.target)).toBeNull();
    expect(h.spies.deleteNode).not.toHaveBeenCalled();
    expect(h.spies.onmutate).not.toHaveBeenCalled();

    // Escape cancels and does not leak the key to global listeners.
    deleteFromRow(h.target.querySelector('[data-node="1"]')!);
    let leaked = 0;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') leaked += 1;
    };
    window.addEventListener('keydown', onKey);
    try {
      keydown(popover(h.target)!, 'Escape');
    } finally {
      window.removeEventListener('keydown', onKey);
    }
    expect(popover(h.target)).toBeNull();
    expect(h.spies.deleteNode).not.toHaveBeenCalled();
    expect(leaked).toBe(0);

    // Outside pointer press cancels; an inside one does not.
    deleteFromRow(h.target.querySelector('[data-node="1"]')!);
    flushSync(() =>
      popover(h.target)!.querySelector('.confirm-popover-actions')!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true }),
      ),
    );
    expect(popover(h.target)).not.toBeNull();
    flushSync(() =>
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })),
    );
    expect(popover(h.target)).toBeNull();
    expect(h.spies.deleteNode).not.toHaveBeenCalled();
  });

  it('deletes the folder and clears selection / closes the popover on 确认', async () => {
    const h = mount({ selectedNodeId: 1 });
    deleteFromRow(h.target.querySelector('[data-node="1"]')!, 80, 90);
    click(popoverButtons(h.target)[1]);

    expect(popover(h.target)).toBeNull();
    await vi.waitFor(() => {
      expect(h.spies.deleteNode).toHaveBeenCalledWith('db', 1);
    });
    await vi.waitFor(() => {
      expect(h.target.querySelector('[data-node="1"]')).toBeNull();
    });
    expect(h.store.selectedNodeId).toBeNull();
    expect(h.spies.onmutate).toHaveBeenCalled();
  });

  it('uses the note wording when deleting a note row', async () => {
    const h = mount();
    deleteFromRow(h.target.querySelector('[data-node="2"]')!, 30, 50);
    const panel = popover(h.target)!;
    expect(panel.querySelector('.confirm-popover-heading')?.textContent).toBe(
      '笔记“子笔记”将会被放入回收站',
    );
    expect(panel.querySelector('.confirm-popover-detail')?.textContent).toBe(
      '30天内可恢复或在回收站中永久删除',
    );
    click(popoverButtons(h.target)[1]);
    await vi.waitFor(() => {
      expect(h.spies.deleteNode).toHaveBeenCalledWith('db', 2);
    });
    expect(h.target.querySelector('[data-node="2"]')).toBeNull();
  });

  it('uses the batch wording for a multi-row delete from the menu and the batch bar', async () => {
    const h = mount({
      tree: [
        entry(1, null, 'folder', '工作'),
        entry(2, null, 'note', '子笔记'),
        entry(3, null, 'folder', '归档'),
      ],
    });
    // Ctrl-click another row to build a two-row selection, then open the menu
    // on one of the selected rows: the menu deletes the batch.
    flushSync(() =>
      h.target.querySelector('[data-node="1"] .label')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, ctrlKey: true }),
      ),
    );
    flushSync(() =>
      h.target.querySelector('[data-node="3"] .label')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, ctrlKey: true }),
      ),
    );
    expect(h.target.querySelector('.batch-bar')?.textContent).toContain('已选 2 项');
    contextmenu(h.target.querySelector('[data-node="3"]')!, 200, 210);
    click(menuItems(h.target).find((item) => item.textContent?.includes('删除'))!);

    expect(popover(h.target)?.querySelector('.confirm-popover-heading')?.textContent).toBe(
      '选中的 2 项将会被放入回收站',
    );
    expect(popover(h.target)?.style.left).toBe('200px');
    click(popoverButtons(h.target)[0]);
    expect(h.spies.deleteNode).not.toHaveBeenCalled();

    // The batch bar button opens the same popover anchored at the click point.
    click(h.target.querySelector('.batch-bar button.danger')!);
    expect(popover(h.target)?.querySelector('.confirm-popover-heading')?.textContent).toBe(
      '选中的 2 项将会被放入回收站',
    );
    click(popoverButtons(h.target)[1]);
    await vi.waitFor(() => {
      expect(h.spies.deleteNode).toHaveBeenCalledWith('db', 1);
      expect(h.spies.deleteNode).toHaveBeenCalledWith('db', 3);
    });
  });

  it('anchors the popover at the menu position even when the menu is near the viewport edge', () => {
    const h = mount();
    const x = window.innerWidth - 10;
    const y = window.innerHeight - 10;
    deleteFromRow(h.target.querySelector('[data-node="1"]')!, x, y);
    const panel = popover(h.target)!;
    const left = parseFloat(panel.style.left);
    const top = parseFloat(panel.style.top);
    expect(left).toBeLessThanOrEqual(window.innerWidth - 4);
    expect(top).toBeLessThanOrEqual(window.innerHeight - 4);
    expect(left).toBeGreaterThanOrEqual(4);
    expect(top).toBeGreaterThanOrEqual(4);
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

describe('ExplorerTree move-to dialog folder tree', () => {
  function openMoveDialog(target: HTMLElement): void {
    contextmenu(target.querySelector('[data-node="1"]')!);
    const move = menuItems(target).find((item) => item.textContent?.includes('移动到…'))!;
    click(move);
  }

  it('opens a folder-tree picker instead of a flat select and moves to the picked folder', async () => {
    const h = mount({
      tree: [
        entry(1, null, 'folder', '工作'),
        entry(2, 1, 'folder', '子目录', 1),
        entry(5, null, 'folder', '归档'),
      ],
    });
    openMoveDialog(h.target);

    const dialog = h.target.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    // Tree rows replace the old native <select>.
    expect(dialog.querySelector('select')).toBeNull();
    const tree = dialog.querySelector<HTMLElement>('.dialog-tree[role="listbox"]')!;
    expect(tree).not.toBeNull();
    const labels = Array.from(tree.querySelectorAll('.dialog-tree-label')).map(
      (el) => el.textContent,
    );
    // Moving the folder 工作: a folder-only move offers the root row first,
    // and 工作 plus its subtree are excluded.
    expect(labels).toEqual([ROOT_OPTION_LABEL, '归档']);
    expect(tree.querySelectorAll('.dialog-tree-toggle')).toHaveLength(0);

    // Pick 归档 and confirm.
    const archive = Array.from(tree.querySelectorAll<HTMLButtonElement>('.dialog-tree-option')).find(
      (button) => button.textContent?.includes('归档'),
    )!;
    click(archive);
    const confirm = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    click(confirm);

    await vi.waitFor(() => {
      expect(h.spies.moveNode).toHaveBeenCalledWith('db', 1, 5);
    });
    await vi.waitFor(() => {
      expect(h.target.querySelector('[role="dialog"]')).toBeNull();
    });
  });

  it('moves to the root top level when the root row is picked for a folder', async () => {
    const h = mount({
      tree: [
        entry(1, null, 'folder', '工作'),
        entry(2, 1, 'folder', '子目录', 1),
        entry(5, null, 'folder', '归档'),
      ],
    });
    openMoveDialog(h.target);

    const dialog = h.target.querySelector<HTMLElement>('[role="dialog"]')!;
    const rootOption = dialog.querySelector<HTMLButtonElement>('.dialog-tree-option')!;
    expect(rootOption.textContent).toContain(ROOT_OPTION_LABEL);
    click(rootOption);
    click(dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!);

    await vi.waitFor(() => {
      expect(h.spies.moveNode).toHaveBeenCalledWith('db', 1, null);
    });
  });

  it('omits the root row and keeps ancestor hierarchy when moving a note', () => {
    const h = mount({
      tree: [
        entry(1, null, 'folder', '工作'),
        entry(2, 1, 'folder', '子目录', 1),
        entry(4, 1, 'note', '子笔记', 1),
      ],
    });
    contextmenu(h.target.querySelector('[data-node="4"]')!);
    const move = menuItems(h.target).find((item) => item.textContent?.includes('移动到…'))!;
    click(move);

    const dialog = h.target.querySelector<HTMLElement>('[role="dialog"]')!;
    const labels = Array.from(dialog.querySelectorAll('.dialog-tree-label')).map(
      (el) => el.textContent,
    );
    expect(labels).toEqual(['工作', '子目录']);
    expect(labels).not.toContain(ROOT_OPTION_LABEL);
    // 工作 is expanded with its chevron; 子目录 hangs underneath, indented.
    const rows = Array.from(dialog.querySelectorAll<HTMLElement>('.dialog-tree-row'));
    expect(rows.map((row) => row.style.paddingLeft)).toEqual(['6px', '22px']);
    expect(dialog.querySelectorAll('.dialog-tree-toggle')).toHaveLength(1);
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

describe('ExplorerTree breadcrumb sibling-folder menu', () => {
  function siblingTree(): TreeEntryDto[] {
    return [
      entry(1, null, 'folder', '工作'),
      entry(3, null, 'folder', '归档'),
      entry(4, 1, 'folder', '论文', 1),
      entry(5, 1, 'folder', '项目', 1),
      entry(6, 1, 'folder', '子目录', 1),
      entry(7, 1, 'note', '子笔记', 1),
      entry(8, 3, 'folder', '旧档', 1),
    ];
  }

  function enterDirectory(h: Harness, ids: number[]): void {
    click(h.target.querySelector('.browse-mode-toggle')!);
    for (const id of ids) {
      click(h.target.querySelector(`[data-node="${id}"] .label`)!);
    }
  }

  function crumbTitles(h: Harness): string[] {
    return Array.from(h.target.querySelectorAll('.explorer-breadcrumb .crumb:not(.ghost)')).map(
      (el) => el.textContent?.trim() ?? '',
    );
  }

  function menuOptionTitles(): string[] {
    return Array.from(document.querySelectorAll('.crumb-sibling-menu .crumb-sibling-option')).map(
      (el) => el.querySelector('.crumb-sibling-label')?.textContent?.trim() ?? '',
    );
  }

  it('opens a sibling-folder menu from an arrow, marks the current folder and navigates on pick', () => {
    const h = mount({ tree: siblingTree() });
    enterDirectory(h, [1, 4]);
    expect(crumbTitles(h)).toEqual(['主目录', '工作', '论文']);
    const arrows = Array.from(
      h.target.querySelectorAll<HTMLButtonElement>('.explorer-breadcrumb .crumb-sep-toggle'),
    );
    expect(arrows).toHaveLength(2);
    expect(arrows.every((arrow) => arrow.getAttribute('aria-expanded') === 'false')).toBe(true);

    // The arrow before 论文 lists 工作's child folders (notes excluded), with
    // the current folder checked; the arrow rotates to point down while open.
    click(arrows[1]);
    expect(arrows[1].getAttribute('aria-expanded')).toBe('true');
    expect(arrows[1].classList.contains('open')).toBe(true);
    const menu = document.querySelector<HTMLElement>('.crumb-sibling-menu');
    expect(menu).not.toBeNull();
    expect(menu!.getAttribute('role')).toBe('menu');
    expect(menuOptionTitles()).toEqual(['论文', '项目', '子目录']);
    const options = Array.from(
      menu!.querySelectorAll<HTMLButtonElement>('.crumb-sibling-option'),
    );
    expect(options.every((option) => option.getAttribute('role') === 'menuitemradio')).toBe(true);
    expect(options.map((option) => option.getAttribute('aria-checked'))).toEqual([
      'true',
      'false',
      'false',
    ]);
    expect(options[0].classList.contains('selected')).toBe(true);
    expect(options[0].querySelector('.crumb-sibling-check')).not.toBeNull();
    expect(options[1].querySelector('.crumb-sibling-check')).toBeNull();

    // Picking a sibling closes the menu and navigates like any directory change.
    click(options[1]);
    expect(document.querySelector('.crumb-sibling-menu')).toBeNull();
    expect(crumbTitles(h)).toEqual(['主目录', '工作', '项目']);
    const nextArrows = Array.from(
      h.target.querySelectorAll<HTMLButtonElement>('.explorer-breadcrumb .crumb-sep-toggle'),
    );
    expect(nextArrows.every((arrow) => arrow.getAttribute('aria-expanded') === 'false')).toBe(true);
    expect(nextArrows.some((arrow) => arrow.classList.contains('open'))).toBe(false);
  });

  it('lists root-level sibling folders from the first arrow and keeps the clicked arrow menu exclusive', () => {
    const h = mount({ tree: siblingTree() });
    enterDirectory(h, [1]);
    const arrows = Array.from(
      h.target.querySelectorAll<HTMLButtonElement>('.explorer-breadcrumb .crumb-sep-toggle'),
    );
    expect(arrows).toHaveLength(1);

    click(arrows[0]);
    expect(menuOptionTitles()).toEqual(['工作', '归档']);
    const first = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.crumb-sibling-menu .crumb-sibling-option'),
    );
    expect(first.map((option) => option.getAttribute('aria-checked'))).toEqual(['true', 'false']);

    click(first[1]);
    expect(document.querySelector('.crumb-sibling-menu')).toBeNull();
    expect(crumbTitles(h)).toEqual(['主目录', '归档']);
  });

  it('dismisses on Escape (returning focus to the arrow) and on outside pointer down', () => {
    const h = mount({ tree: siblingTree() });
    enterDirectory(h, [1, 4]);
    const arrow = h.target.querySelectorAll<HTMLButtonElement>(
      '.explorer-breadcrumb .crumb-sep-toggle',
    )[1];

    click(arrow);
    expect(document.querySelector('.crumb-sibling-menu')).not.toBeNull();
    flushSync(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    );
    expect(document.querySelector('.crumb-sibling-menu')).toBeNull();
    expect(arrow.getAttribute('aria-expanded')).toBe('false');
    expect(arrow.classList.contains('open')).toBe(false);
    expect(document.activeElement).toBe(arrow);

    click(arrow);
    expect(document.querySelector('.crumb-sibling-menu')).not.toBeNull();
    flushSync(() => {
      h.target
        .querySelector('.explorer-breadcrumb .crumb')!
        .dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(document.querySelector('.crumb-sibling-menu')).toBeNull();
    expect(arrow.getAttribute('aria-expanded')).toBe('false');
  });

  it('closes when the path changes and supports arrow-key navigation inside the menu', () => {
    const h = mount({ tree: siblingTree() });
    enterDirectory(h, [1, 4]);
    const arrow = h.target.querySelectorAll<HTMLButtonElement>(
      '.explorer-breadcrumb .crumb-sep-toggle',
    )[1];
    click(arrow);
    const menu = document.querySelector<HTMLElement>('.crumb-sibling-menu')!;
    const options = Array.from(
      menu.querySelectorAll<HTMLButtonElement>('.crumb-sibling-option'),
    );
    options[0].focus();
    keydown(menu, 'ArrowDown');
    expect(document.activeElement).toBe(options[1]);
    keydown(menu, 'ArrowDown');
    expect(document.activeElement).toBe(options[2]);
    keydown(menu, 'ArrowDown');
    expect(document.activeElement).toBe(options[0]);
    keydown(menu, 'ArrowUp');
    expect(document.activeElement).toBe(options[2]);
    keydown(menu, 'Home');
    expect(document.activeElement).toBe(options[0]);
    keydown(menu, 'End');
    expect(document.activeElement).toBe(options[2]);
    keydown(menu, 'Enter');
    expect(document.querySelector('.crumb-sibling-menu')).toBeNull();
    expect(crumbTitles(h)).toEqual(['主目录', '工作', '子目录']);
    const afterEnter = Array.from(
      h.target.querySelectorAll<HTMLButtonElement>('.explorer-breadcrumb .crumb-sep-toggle'),
    );
    expect(afterEnter.every((item) => item.getAttribute('aria-expanded') === 'false')).toBe(true);

    // Clicking an ancestor crumb navigates away and dismisses an open menu.
    click(afterEnter[1]);
    expect(document.querySelector('.crumb-sibling-menu')).not.toBeNull();
    click(h.target.querySelector<HTMLButtonElement>('.explorer-breadcrumb button.crumb')!);
    expect(document.querySelector('.crumb-sibling-menu')).toBeNull();
    const currentArrows = Array.from(
      h.target.querySelectorAll<HTMLButtonElement>('.explorer-breadcrumb .crumb-sep-toggle'),
    );
    expect(currentArrows.every((item) => item.getAttribute('aria-expanded') === 'false')).toBe(true);
    expect(currentArrows.some((item) => item.classList.contains('open'))).toBe(false);
    expect(crumbTitles(h)).toEqual(['主目录']);
  });
});


describe('ExplorerTree import / export menu actions', () => {
  it('blank-space "导入…" in tree mode asks the host to import into the 默认 folder', async () => {
    const onimport = vi.fn();
    const h = mount({
      tree: [entry(1, null, 'folder', '工作'), entry(9, null, 'folder', '默认')],
      onimport,
    });
    contextmenu(h.target.querySelector('ul.tree')!, 50, 300);
    const item = menuItems(h.target).find((el) => el.textContent?.trim() === '导入…')!;
    expect(item).not.toBeUndefined();
    click(item);
    await vi.waitFor(() => {
      expect(onimport).toHaveBeenCalledWith(9);
    });
  });

  it('blank-space "导出笔记库…" asks the host to export the whole library', async () => {
    const onexport = vi.fn();
    const h = mount({ onexport });
    contextmenu(h.target.querySelector('ul.tree')!, 50, 300);
    click(menuItems(h.target).find((el) => el.textContent?.trim() === '导出笔记库…')!);
    await vi.waitFor(() => {
      expect(onexport).toHaveBeenCalledWith({ kind: 'library' });
    });
  });

  it('file-manager blank space in a folder offers "导出当前文件夹…" and imports into that folder', async () => {
    const onimport = vi.fn();
    const onexport = vi.fn();
    const h = mount({
      tree: [entry(1, null, 'folder', '工作'), entry(4, 1, 'folder', '子目录', 1), entry(9, null, 'folder', '默认')],
      onimport,
      onexport,
    });
    click(h.target.querySelector('.browse-mode-toggle')!);
    // At the root: no current folder to export, so the item is absent.
    contextmenu(h.target.querySelector('ul.tree')!, 50, 200);
    const rootLabels = menuItems(h.target).map((el) => el.textContent?.trim());
    expect(rootLabels).not.toContain('导出当前文件夹…');
    click(menuItems(h.target).find((el) => el.textContent?.trim() === '导入…')!);
    await vi.waitFor(() => {
      expect(onimport).toHaveBeenLastCalledWith(9);
    });

    // Inside 工作: the blank menu exports / imports that folder.
    click(h.target.querySelector('[data-node="1"] .label')!);
    contextmenu(h.target.querySelector('ul.tree')!, 50, 200);
    const labels = menuItems(h.target).map((el) => el.textContent?.trim());
    expect(labels).toContain('导出当前文件夹…');
    click(menuItems(h.target).find((el) => el.textContent?.trim() === '导出当前文件夹…')!);
    await vi.waitFor(() => {
      expect(onexport).toHaveBeenLastCalledWith({ kind: 'folder', nodeId: 1 });
    });
    contextmenu(h.target.querySelector('ul.tree')!, 50, 200);
    click(menuItems(h.target).find((el) => el.textContent?.trim() === '导入…')!);
    await vi.waitFor(() => {
      expect(onimport).toHaveBeenLastCalledWith(1);
    });
  });

  it('folder row menu imports into itself and exports its subtree', async () => {
    const onimport = vi.fn();
    const onexport = vi.fn();
    const h = mount({ onimport, onexport });
    contextmenu(h.target.querySelector('[data-node="1"]')!);
    click(menuItems(h.target).find((el) => el.textContent?.includes('导入到此处…'))!);
    await vi.waitFor(() => {
      expect(onimport).toHaveBeenCalledWith(1);
    });

    contextmenu(h.target.querySelector('[data-node="1"]')!);
    click(menuItems(h.target).find((el) => el.textContent?.includes('导出此文件夹…'))!);
    await vi.waitFor(() => {
      expect(onexport).toHaveBeenCalledWith({ kind: 'folder', nodeId: 1 });
    });
  });

  it('note row menu imports next to the note and exports the note through the save file scope', async () => {
    const onimport = vi.fn();
    const onexport = vi.fn();
    const h = mount({
      tree: [entry(1, null, 'folder', '工作'), entry(4, 1, 'note', '子笔记', 1)],
      onimport,
      onexport,
    });
    contextmenu(h.target.querySelector('[data-node="4"]')!);
    click(menuItems(h.target).find((el) => el.textContent?.includes('导入到此处…'))!);
    await vi.waitFor(() => {
      expect(onimport).toHaveBeenCalledWith(1);
    });

    contextmenu(h.target.querySelector('[data-node="4"]')!);
    click(menuItems(h.target).find((el) => el.textContent?.includes('导出此笔记…'))!);
    await vi.waitFor(() => {
      expect(onexport).toHaveBeenCalledWith({ kind: 'note-file', nodeId: 4, title: '子笔记' });
    });
  });

  it('multi-selection "导出选中的 N 项…" exports the top-most selected rows as nodes', async () => {
    const onexport = vi.fn();
    const h = mount({
      tree: [
        entry(1, null, 'folder', '工作'),
        entry(2, 1, 'folder', '子目录', 1),
        entry(5, null, 'folder', '归档'),
      ],
      selectedNodeId: 1,
      onexport,
    });
    // Ctrl-click to add a second row in tree mode.
    click(h.target.querySelector('[data-node="1"] .label')!);
    flushSync(() =>
      h.target.querySelector('[data-node="5"] .label')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }),
      ),
    );
    contextmenu(h.target.querySelector('[data-node="1"]')!);
    const labels = menuItems(h.target).map((el) => el.textContent?.trim());
    expect(labels).toEqual(['移动 2 项', '给 2 项加标签…', '导出选中的 2 项…', '删除 2 项']);
    const item = menuItems(h.target).find((el) => el.textContent?.includes('导出选中的'))!;
    expect(item).not.toBeUndefined();
    click(item);
    await vi.waitFor(() => {
      expect(onexport).toHaveBeenCalledWith({ kind: 'nodes', nodeIds: [1, 5] });
    });
  });
});
