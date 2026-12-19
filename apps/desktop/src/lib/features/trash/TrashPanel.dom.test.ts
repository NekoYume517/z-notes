import { showToast } from '../../components/toast';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NodeDto } from '../../ipc/bindings';
import TrashPanel from './TrashPanel';
import type { TrashApi, TrashEntryDto } from './trashApi';

function entry(overrides: Partial<TrashEntryDto> = {}): TrashEntryDto {
  return {
    uid: 'uid-1',
    node_id: 1,
    title: '路线图',
    node_type: 'note',
    original_parent_id: null,
    original_sort: 0,
    original_path: '项目 / 路线图',
    deleted_at: new Date().toISOString(),
    node_count: 1,
    block_count: 1,
    ...overrides,
  };
}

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

interface Harness {
  target: HTMLElement;
  list: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  purge: ReturnType<typeof vi.fn>;
  purgeEntry: ReturnType<typeof vi.fn>;
  onrestore: ReturnType<typeof vi.fn>;
  destroy: () => void;
}

let cleanup: (() => void) | null = null;

vi.mock('../../components/toast', () => ({ showToast: vi.fn() }));

afterEach(() => {
  vi.mocked(showToast).mockClear();
  cleanup?.();
  cleanup = null;
  document.body.innerHTML = '';
});

function mount(rows: TrashEntryDto[]): Harness {
  const list = vi.fn(async (_db: string) => rows.map(row => ({ ...row })));
  const restore = vi.fn(async (_db: string, uid: string) => {
    const row = rows.find(item => item.uid === uid)!;
    return node(row.node_id, row.title);
  });
  const purge = vi.fn(async () => ({ scanned: rows.length, purged: 0 }));
  const purgeEntry = vi.fn(async (_db: string, uid: string) => {
    const index = rows.findIndex(item => item.uid === uid);
    if (index >= 0) rows.splice(index, 1);
    return { scanned: 1, purged: 1 };
  });
  const api: TrashApi = {
    list,
    restore,
    purge,
    purgeEntry,
    trash: async (_db, id) => entry({ uid: `uid-${id}`, node_id: id }),
  };
  const onrestore = vi.fn();
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() =>
    root.render(createElement(TrashPanel, { dbPath: 'db', api, onrestore })),
  );
  const destroy = () => {
    root.unmount();
    target.remove();
  };
  cleanup = destroy;
  return { target, list, restore, purge, purgeEntry, onrestore, destroy };
}

const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

function type(input: HTMLInputElement, value: string): void {
  flushSync(() => {
    setNativeValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function click(element: Element): void {
  flushSync(() => (element as HTMLElement).click());
}

function text(root: ParentNode, selector: string): string {
  return root.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

describe('TrashPanel permanent delete', () => {
  const popover = () => document.querySelector<HTMLElement>('.confirm-popover[role="alertdialog"]');
  const buttons = () =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('.confirm-popover-actions button'));

  it('offers both 恢复 and 永久删除 on every row, with permanent delete styled as danger', async () => {
    const rows = [
      entry({ uid: 'a', title: '路线图' }),
      entry({ uid: 'b', title: '资料', node_type: 'folder', original_path: '项目 / 资料', block_count: 0 }),
    ];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(2);
    });
    const first = h.target.querySelectorAll('.trash-row')[0];
    const restore = first.querySelector('.trash-restore')!;
    const purge = first.querySelector('.trash-purge')!;
    expect(restore.textContent).toContain('恢复');
    expect(purge.textContent).toContain('永久删除');
    expect(purge.getAttribute('aria-label')).toBe('永久删除 路线图');
    expect(purge.classList.contains('danger') || purge.classList.contains('trash-purge')).toBe(true);
    // DOM order: 恢复 then 永久删除 inside the row side group.
    expect(restore.compareDocumentPosition(purge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(resolve(here, 'TrashPanel.css'), 'utf8');
    expect(css).toMatch(/\.trash-purge\s*\{[^}]*color:\s*var\(--color-danger\)/);
    expect(css).toMatch(/\.trash-purge\s*\{[^}]*background:\s*var\(--color-danger-soft\)/);
  });

  it('opens a cursor-anchored confirm popover and cancels without purging', async () => {
    const rows = [entry({ uid: 'a', title: '路线图' }), entry({ uid: 'b', title: '会议记录' })];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(2);
    });
    const purgeButton = h.target.querySelectorAll('.trash-purge')[0] as HTMLButtonElement;
    flushSync(() =>
      purgeButton.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 320, clientY: 260 })),
    );
    await vi.waitFor(() => {
      expect(popover()).not.toBeNull();
    });
    const panel = popover()!;
    // Same anchored popover as explorer deletes: no centred modal layer.
    expect(document.querySelector('.dialog-layer')).toBeNull();
    expect(panel.style.left).toBe('320px');
    expect(panel.style.top).toBe('260px');
    expect(panel.querySelector('.confirm-popover-heading')?.textContent).toBe('永久删除笔记“路线图”？');
    expect(panel.querySelector('.confirm-popover-detail')?.textContent).toBe('此操作不可撤销，将被永久删除。');
    expect(buttons().map(b => b.textContent)).toEqual(['取消', '永久删除']);
    expect(buttons()[1].classList.contains('danger')).toBe(true);
    expect(document.activeElement).toBe(buttons()[0]);

    // Cancel keeps everything.
    click(buttons()[0]);
    expect(popover()).toBeNull();
    expect(h.purgeEntry).not.toHaveBeenCalled();
    expect(h.target.querySelectorAll('.trash-row')).toHaveLength(2);
  });

  it('cancels on Escape and outside presses', async () => {
    const rows = [entry({ uid: 'a', title: '路线图' })];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(1);
    });
    click(h.target.querySelector('.trash-purge')!);
    await vi.waitFor(() => {
      expect(popover()).not.toBeNull();
    });
    flushSync(() =>
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      ),
    );
    expect(popover()).toBeNull();
    expect(h.purgeEntry).not.toHaveBeenCalled();

    click(h.target.querySelector('.trash-purge')!);
    await vi.waitFor(() => {
      expect(popover()).not.toBeNull();
    });
    flushSync(() =>
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })),
    );
    expect(popover()).toBeNull();
    expect(h.purgeEntry).not.toHaveBeenCalled();
  });

  it('purges the entry on confirm, removes the row and updates the summary', async () => {
    const rows = [
      entry({ uid: 'a', node_id: 7, title: '路线图', block_count: 2 }),
      entry({ uid: 'b', node_id: 8, title: '会议记录', original_path: '工作 / 会议记录', node_count: 2, block_count: 3 }),
    ];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(2);
    });
    flushSync(() =>
      h.target.querySelectorAll('.trash-purge')[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 200 }),
      ),
    );
    await vi.waitFor(() => {
      expect(popover()).not.toBeNull();
    });
    click(buttons()[1]);

    await vi.waitFor(() => {
      expect(h.purgeEntry).toHaveBeenCalledWith('db', 'a');
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(1);
    });
    expect(popover()).toBeNull();
    expect(text(h.target, '.trash-summary')).toBe('1 项 · 2 个节点 · 3 个块');
    expect(text(h.target, '.trash-row strong')).toBe('会议记录');
  });

  it('uses the folder wording for a trashed folder and shows an error when purging fails', async () => {
    const rows = [entry({ uid: 'f', node_id: 9, title: '资料', node_type: 'folder', block_count: 0 })];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(1);
    });
    h.purgeEntry.mockRejectedValueOnce(new Error('磁盘错误'));
    click(h.target.querySelector('.trash-purge')!);
    await vi.waitFor(() => {
      expect(popover()).not.toBeNull();
    });
    expect(popover()!.querySelector('.confirm-popover-heading')?.textContent).toBe(
      '永久删除文件夹“资料”？',
    );
    click(buttons()[1]);
    await vi.waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('磁盘错误'), 'error');
    });
    expect(h.target.querySelectorAll('.trash-row')).toHaveLength(1);
    h.destroy();
  });
});

describe('TrashPanel page', () => {
  const popover = () => document.querySelector<HTMLElement>('.confirm-popover[role="alertdialog"]');
  const buttons = () =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('.confirm-popover-actions button'));

  it('renders the summary, location paths and per-row expiry details', async () => {
    const rows = [
      entry({ uid: 'folder', node_id: 10, title: '新建文件夹', node_type: 'folder', original_path: 'inbox / 新建文件夹', block_count: 0 }),
      entry({ uid: 'note', node_id: 11, title: '路线图', original_path: '项目 / 路线图', node_count: 3, block_count: 5 }),
    ];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(2);
    });

    expect(text(h.target, 'h1')).toBe('回收站');
    expect(text(h.target, '.trash-summary')).toBe('2 项 · 4 个节点 · 5 个块');
    expect(text(h.target, '.trash-retention')).toContain('保留 30 天');
    const items = Array.from(h.target.querySelectorAll('.trash-row'));
    expect(text(items[0], '.trash-location')).toBe('inbox');
    expect(text(items[1], '.trash-location')).toBe('项目');
    expect(text(items[1], '.trash-badge')).toBe('3 个节点');
    expect(text(items[0], '.trash-expiry')).toBe('30 天后清理');
    expect(items[0].querySelector('.trash-restore')?.getAttribute('aria-label')).toBe('恢复 新建文件夹');
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();
  });

  it('filters rows locally and offers a clear-filter empty state', async () => {
    const rows = [
      entry({ uid: 'a', title: '路线图', original_path: '项目 / 路线图' }),
      entry({ uid: 'b', title: '会议记录', original_path: '工作 / 会议记录' }),
    ];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(2);
    });
    const input = h.target.querySelector<HTMLInputElement>('.trash-search input')!;
    type(input, '会议');
    expect(h.target.querySelectorAll('.trash-row')).toHaveLength(1);
    expect(text(h.target, '.trash-row strong')).toBe('会议记录');

    type(input, '不存在');
    expect(h.target.querySelectorAll('.trash-row')).toHaveLength(0);
    expect(text(h.target, '.trash-state')).toContain('没有匹配的回收站项');
    expect(text(h.target, '.trash-state')).toContain('不存在');

    click(h.target.querySelector('.trash-state-action')!);
    expect(input.value).toBe('');
    expect(h.target.querySelectorAll('.trash-row')).toHaveLength(2);
  });

  it('restores an entry, removes its row and reports the restored node', async () => {
    const rows = [
      entry({ uid: 'a', node_id: 7, title: '路线图' }),
      entry({ uid: 'b', node_id: 8, title: '会议记录', original_path: '工作 / 会议记录' }),
    ];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(2);
    });
    click(h.target.querySelector('.trash-restore')!);

    await vi.waitFor(() => {
      expect(h.restore).toHaveBeenCalledWith('db', 'a');
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(1);
    });
    expect(text(h.target, '.trash-summary')).toBe('1 项 · 1 个节点 · 1 个块');
    expect(h.onrestore).toHaveBeenCalledWith(expect.objectContaining({ id: 7, title: '路线图' }));
  });

  it('shows 全部恢复 and 全部永久删除 in the toolbar and keeps the silent expiry sweep on open', async () => {
    const rows = [entry({ uid: 'a', title: '路线图' }), entry({ uid: 'b', title: '会议记录' })];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(2);
    });
    const buttons = Array.from(h.target.querySelectorAll<HTMLButtonElement>('.trash-toolbar button'));
    expect(buttons.map(b => b.textContent?.trim())).toEqual(['全部恢复', '全部永久删除']);
    expect(buttons[0].classList.contains('trash-restore-all')).toBe(true);
    expect(buttons[1].classList.contains('danger')).toBe(true);
    // The old manual "清理过期内容" action is gone; expiry stays an automatic sweep.
    expect(h.target.textContent).not.toContain('清理过期内容');
    expect(h.purge).toHaveBeenCalledWith('db', 30);
    expect(h.purge).toHaveBeenCalledTimes(1);
    expect(h.list).toHaveBeenCalledTimes(1);
  });

  it('全部恢复 confirms, restores every entry including filtered-out rows, removes them and reports each node', async () => {
    const rows = [
      entry({ uid: 'a', node_id: 7, title: '路线图', original_path: '项目 / 路线图' }),
      entry({ uid: 'b', node_id: 8, title: '会议记录', original_path: '工作 / 会议记录' }),
    ];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(2);
    });
    // Filter the list down to one row: 全部恢复 still restores the whole trash.
    type(h.target.querySelector<HTMLInputElement>('.trash-search input')!, '会议');
    expect(h.target.querySelectorAll('.trash-row')).toHaveLength(1);

    flushSync(() =>
      h.target.querySelector('.trash-restore-all')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 240, clientY: 180 }),
      ),
    );
    await vi.waitFor(() => {
      expect(popover()).not.toBeNull();
    });
    const panel = popover()!;
    expect(document.querySelector('.dialog-layer')).toBeNull();
    expect(panel.style.left).toBe('240px');
    expect(panel.style.top).toBe('180px');
    expect(panel.querySelector('.confirm-popover-heading')?.textContent).toBe('恢复回收站中的全部 2 项？');
    expect(panel.querySelector('.confirm-popover-detail')?.textContent).toBe('恢复后条目会回到原来的位置。');
    expect(buttons().map(b => b.textContent)).toEqual(['取消', '全部恢复']);
    expect(buttons()[1].classList.contains('danger')).toBe(false);

    // Cancelling restores nothing.
    click(buttons()[0]);
    expect(popover()).toBeNull();
    expect(h.restore).not.toHaveBeenCalled();

    // Confirming restores both entries one after another.
    click(h.target.querySelector('.trash-restore-all')!);
    await vi.waitFor(() => {
      expect(popover()).not.toBeNull();
    });
    click(buttons()[1]);
    await vi.waitFor(() => {
      expect(h.restore).toHaveBeenCalledTimes(2);
      expect(h.restore).toHaveBeenCalledWith('db', 'a');
      expect(h.restore).toHaveBeenCalledWith('db', 'b');
    });
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(0);
      expect(text(h.target, '.trash-state')).toContain('回收站为空');
    });
    expect(h.onrestore).toHaveBeenCalledTimes(2);
    expect(h.onrestore).toHaveBeenCalledWith(expect.objectContaining({ id: 7, title: '路线图' }));
    expect(h.onrestore).toHaveBeenCalledWith(expect.objectContaining({ id: 8, title: '会议记录' }));
    expect(h.target.querySelector<HTMLButtonElement>('.trash-restore-all')?.disabled).toBe(true);
    expect(h.target.querySelector<HTMLButtonElement>('.trash-toolbar button.danger')?.disabled).toBe(true);
  });

  it('全部恢复 keeps going after a failure, reports the failed entries and hides the restored rows', async () => {
    const rows = [
      entry({ uid: 'a', node_id: 7, title: '路线图' }),
      entry({ uid: 'b', node_id: 8, title: '会议记录' }),
    ];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(2);
    });
    h.restore.mockRejectedValueOnce(new Error('节点缺失'));
    click(h.target.querySelector('.trash-restore-all')!);
    await vi.waitFor(() => {
      expect(popover()).not.toBeNull();
    });
    click(buttons()[1]);
    await vi.waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('有 1 项未能恢复'), 'error');
    });
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('路线图'), 'error');
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('节点缺失'), 'error');
    // 会议记录 succeeded and disappeared; 路线图 stays in the list.
    expect(Array.from(h.target.querySelectorAll('.trash-row strong')).map(e => e.textContent)).toEqual(['路线图']);
    expect(h.onrestore).toHaveBeenCalledTimes(1);
    expect(h.onrestore).toHaveBeenCalledWith(expect.objectContaining({ id: 8 }));
    expect(h.target.querySelector<HTMLButtonElement>('.trash-restore-all')?.disabled).toBe(false);
  });

  it('全部永久删除 asks with a danger confirm and purges every entry, including filtered-out rows', async () => {
    const rows = [
      entry({ uid: 'a', node_id: 7, title: '路线图' }),
      entry({ uid: 'b', node_id: 8, title: '会议记录', original_path: '工作 / 会议记录' }),
    ];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(2);
    });
    // Local filter only narrows the visible rows; the action applies to all.
    type(h.target.querySelector<HTMLInputElement>('.trash-search input')!, '路线');
    expect(h.target.querySelectorAll('.trash-row')).toHaveLength(1);

    flushSync(() =>
      h.target.querySelector('.trash-toolbar button.danger')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 260, clientY: 200 }),
      ),
    );
    await vi.waitFor(() => {
      expect(popover()).not.toBeNull();
    });
    const panel = popover()!;
    expect(panel.style.left).toBe('260px');
    expect(panel.style.top).toBe('200px');
    expect(panel.querySelector('.confirm-popover-heading')?.textContent).toBe('永久删除回收站中的全部 2 项？');
    expect(panel.querySelector('.confirm-popover-detail')?.textContent).toBe('此操作不可撤销，将被永久删除。');
    expect(buttons().map(b => b.textContent)).toEqual(['取消', '全部永久删除']);
    expect(buttons()[1].classList.contains('danger')).toBe(true);

    // Cancel keeps every entry.
    click(buttons()[0]);
    expect(popover()).toBeNull();
    expect(h.purgeEntry).not.toHaveBeenCalled();

    click(h.target.querySelector('.trash-toolbar button.danger')!);
    await vi.waitFor(() => {
      expect(popover()).not.toBeNull();
    });
    click(buttons()[1]);
    await vi.waitFor(() => {
      expect(h.purgeEntry).toHaveBeenCalledTimes(2);
      expect(h.purgeEntry).toHaveBeenCalledWith('db', 'a');
      expect(h.purgeEntry).toHaveBeenCalledWith('db', 'b');
    });
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(0);
      expect(text(h.target, '.trash-state')).toContain('回收站为空');
    });
    expect(h.purge).toHaveBeenCalledTimes(1);
    expect(h.target.querySelector<HTMLButtonElement>('.trash-toolbar button.danger')?.disabled).toBe(true);
    expect(h.target.querySelector<HTMLButtonElement>('.trash-restore-all')?.disabled).toBe(true);
  });

  it('全部永久删除 reports partial failures and still removes the entries that were deleted', async () => {
    const rows = [
      entry({ uid: 'a', node_id: 7, title: '路线图' }),
      entry({ uid: 'b', node_id: 8, title: '会议记录' }),
    ];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(2);
    });
    h.purgeEntry.mockRejectedValueOnce(new Error('文件被占用'));
    click(h.target.querySelector('.trash-toolbar button.danger')!);
    await vi.waitFor(() => {
      expect(popover()).not.toBeNull();
    });
    click(buttons()[1]);
    await vi.waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('有 1 项未能永久删除'), 'error');
    });
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('路线图'), 'error');
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('文件被占用'), 'error');
    expect(Array.from(h.target.querySelectorAll('.trash-row strong')).map(e => e.textContent)).toEqual(['路线图']);
  });

  it('shows the empty state when the trash has no entries and disables both toolbar actions', async () => {
    const h = mount([]);
    await vi.waitFor(() => {
      expect(text(h.target, '.trash-state')).toContain('回收站为空');
    });
    expect(h.target.querySelector<HTMLButtonElement>('.trash-restore-all')?.disabled).toBe(true);
    expect(h.target.querySelector<HTMLButtonElement>('.trash-toolbar button.danger')?.disabled).toBe(true);
  });
});
