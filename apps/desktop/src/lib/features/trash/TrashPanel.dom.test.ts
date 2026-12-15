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
  onrestore: ReturnType<typeof vi.fn>;
  destroy: () => void;
}

let cleanup: (() => void) | null = null;

afterEach(() => {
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
  const api: TrashApi = {
    list,
    restore,
    purge,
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
  return { target, list, restore, purge, onrestore, destroy };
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

describe('TrashPanel page', () => {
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

  it('confirms before purging expired entries and reloads the list', async () => {
    const rows = [entry({ uid: 'a' })];
    const h = mount(rows);
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.trash-row')).toHaveLength(1);
    });
    click(h.target.querySelector('.trash-toolbar button.danger')!);

    await vi.waitFor(() => {
      expect(h.target.querySelector('[role="dialog"]')).not.toBeNull();
    });
    expect(text(h.target, '[role="dialog"]')).toContain('永久清理');
    click(h.target.querySelector('.dialog-actions button[type="submit"]')!);

    await vi.waitFor(() => {
      expect(h.purge).toHaveBeenCalledWith('db', 30);
      expect(h.list).toHaveBeenCalledTimes(2);
    });
  });

  it('shows the empty state when the trash has no entries and disables purging', async () => {
    const h = mount([]);
    await vi.waitFor(() => {
      expect(text(h.target, '.trash-state')).toContain('回收站为空');
    });
    expect(h.target.querySelector<HTMLButtonElement>('.trash-toolbar button.danger')?.disabled).toBe(true);
  });
});
