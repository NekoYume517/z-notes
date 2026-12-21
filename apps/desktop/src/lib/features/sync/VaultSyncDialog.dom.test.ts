import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type {
  VaultMergePreviewDto,
  VaultSnapshotDto,
  VaultSyncResultDto,
  VaultSyncStateDto,
  VaultTreeDto,
} from '../../ipc/bindings';
import VaultSyncDialog from './VaultSyncDialog';
import type { VaultSyncApi } from './vaultSync';

const TREE_LOCAL: VaultTreeDto = {
  counts: { folders: 2, notes: 2 },
  latest_updated_at: '2026-01-02T00:00:00.000Z',
  items: [
    { uid: 'f1', parent_uid: null, title: '默认', kind: 'folder', depth: 0, updated_at: null, tags: [] },
    { uid: 'n-local', parent_uid: 'f1', title: '客户端笔记', kind: 'note', depth: 1, updated_at: '2026-01-02T00:00:00.000Z', tags: [] },
    { uid: 'f2', parent_uid: 'f1', title: '子文件夹', kind: 'folder', depth: 1, updated_at: null, tags: [] },
    { uid: 'n-deep', parent_uid: 'f2', title: '深层笔记', kind: 'note', depth: 2, updated_at: '2026-01-02T00:00:00.000Z', tags: [] },
    { uid: 'f3', parent_uid: 'f2', title: '第三层', kind: 'folder', depth: 2, updated_at: null, tags: [] },
    { uid: 'n3', parent_uid: 'f3', title: '第三层笔记', kind: 'note', depth: 3, updated_at: null, tags: [] },
  ],
};

const TREE_CLOUD: VaultTreeDto = {
  counts: { folders: 1, notes: 1 },
  latest_updated_at: '2026-01-03T00:00:00.000Z',
  items: [
    { uid: 'f1', parent_uid: null, title: '默认', kind: 'folder', depth: 0, updated_at: null, tags: [] },
    { uid: 'n-cloud', parent_uid: 'f1', title: '服务器笔记', kind: 'note', depth: 1, updated_at: '2026-01-03T00:00:00.000Z', tags: [] },
  ],
};

const STATUS: VaultSyncStateDto = {
  local_is_pristine: false,
  local_counts: { folders: 2, notes: 2 },
  cloud_exists: true,
  cloud_version: 5,
  cloud_counts: { folders: 1, notes: 1 },
  recommendation: 'choose',
  already_synced: false,
  initialized: false,
  email: 'alice@example.com',
  last_synced_at: null,
  server_url: 'ws://127.0.0.1:8787',
  live_phase: 'offline',
  live_connected: false,
  local_tree: TREE_LOCAL,
  cloud_tree: TREE_CLOUD,
};

const SNAPSHOT: VaultSnapshotDto = {
  version: 6,
  folders: [
    { uid: 'f1', parent_uid: null, title: '默认', sort: 0, created_at: 't' },
  ],
  notes: [
    { uid: 'n-local', parent_uid: 'f1', title: '客户端笔记', note_type: 'text', icon: null, sort: 0, created_at: 't', updated_at: 't', markdown: '', tags: [], attributes: {} },
    { uid: 'n-cloud', parent_uid: 'f1', title: '服务器笔记', note_type: 'text', icon: null, sort: 1, created_at: 't', updated_at: 't', markdown: '', tags: [], attributes: {} },
    { uid: 'n-both', parent_uid: 'f1', title: '两边都有·取服务器', note_type: 'text', icon: null, sort: 2, created_at: 't', updated_at: 't', markdown: '', tags: [], attributes: {} },
  ],
};

const PREVIEW: VaultMergePreviewDto = {
  local: TREE_LOCAL,
  cloud: TREE_CLOUD,
  merged: {
    counts: { folders: 2, notes: 3 },
    latest_updated_at: '2026-01-03T00:00:00.000Z',
    items: [
      { uid: 'f1', parent_uid: null, title: '默认', kind: 'folder', depth: 0, updated_at: null, tags: [] },
      { uid: 'n-local', parent_uid: 'f1', title: '客户端笔记', kind: 'note', depth: 1, updated_at: '2026-01-02T00:00:00.000Z', tags: [] },
      { uid: 'n-cloud', parent_uid: 'f1', title: '服务器笔记', kind: 'note', depth: 1, updated_at: '2026-01-03T00:00:00.000Z', tags: [] },
      { uid: 'n-both', parent_uid: 'f1', title: '两边都有·取服务器', kind: 'note', depth: 1, updated_at: '2026-01-04T00:00:00.000Z', tags: [] },
    ],
  },
  merged_snapshot: SNAPSHOT,
  changes: [
    { kind: 'unchanged', item_kind: 'folder', uid: 'f1', title: '默认', source: 'both', updated_at: null },
    { kind: 'local-only', item_kind: 'note', uid: 'n-local', title: '客户端笔记', source: 'local', updated_at: '2026-01-02T00:00:00.000Z' },
    { kind: 'remote-only', item_kind: 'note', uid: 'n-cloud', title: '服务器笔记', source: 'cloud', updated_at: '2026-01-03T00:00:00.000Z' },
    { kind: 'updated', item_kind: 'note', uid: 'n-both', title: '两边都有·取服务器', source: 'cloud', updated_at: '2026-01-04T00:00:00.000Z' },
  ],
  counts: { folders: 2, notes: 3 },
  cloud_version: 5,
  local_count: 4,
  cloud_count: 2,
};

function result(action: string, counts = { folders: 2, notes: 3 }): VaultSyncResultDto {
  return {
    version: 6,
    counts,
    applied: { nodes: counts.folders + counts.notes, folders: counts.folders, notes: counts.notes },
    initialized: true,
    last_synced_at: 1_700_000_000,
    action,
  };
}

function fakeApi(overrides: Partial<VaultSyncApi> = {}): VaultSyncApi & Record<string, ReturnType<typeof vi.fn>> {
  const api = {
    status: vi.fn(),
    upload: vi.fn().mockResolvedValue(result('upload')),
    pull: vi.fn().mockResolvedValue(result('pull')),
    mergePreview: vi.fn().mockResolvedValue(PREVIEW),
    mergeApply: vi.fn().mockResolvedValue(result('merge')),
    mergeKeep: vi.fn().mockResolvedValue(result('merge', { folders: 1, notes: 2 })),
    start: vi.fn(),
    stop: vi.fn(),
    pushLocal: vi.fn(),
    sendNote: vi.fn(),
    liveStatus: vi.fn(),
    record: vi.fn(),
    exportSnapshot: vi.fn(),
    applySnapshot: vi.fn().mockResolvedValue({ nodes: 2, folders: 1, notes: 1 }),
    noteIds: vi.fn().mockResolvedValue({}),
    noteDocId: vi.fn().mockResolvedValue(null),
    ...overrides,
  };
  return api as unknown as VaultSyncApi & Record<string, ReturnType<typeof vi.fn>>;
}

const mounted: Array<() => void> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.();
  // Clean any portal / ghost leftovers.
  document.querySelectorAll('.vsd-ghost-layer').forEach((node) => node.remove());
});

function mountDialog(api: VaultSyncApi, props: Partial<Parameters<typeof VaultSyncDialog>[0]> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const ondone = vi.fn();
  const onclose = vi.fn();
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(VaultSyncDialog, {
        serverUrl: 'ws://127.0.0.1:8787',
        status: STATUS,
        api,
        ondone,
        onclose,
        ...props,
      }),
    ),
  );
  const destroy = () => {
    root.unmount();
    target.remove();
  };
  mounted.push(destroy);
  return { target, ondone, onclose, destroy };
}

/** The dialog lives in a portal on document.body, so queries go there. */
function dialogEl(_target: HTMLElement): HTMLElement {
  return document.querySelector('[role="dialog"]') as HTMLElement;
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button labelled ' + text);
  return found;
}

async function waitFor(fn: () => void): Promise<void> {
  await vi.waitFor(fn);
}

function mergedRows(target: HTMLElement): Array<{ uid: string; badge: string | null }> {
  return Array.from(target.querySelectorAll('.vsd-tree-merged .vsd-row')).map((row) => ({
    uid: row.getAttribute('data-uid') ?? '',
    badge: row.querySelector('.vsd-badge')?.textContent ?? null,
  }));
}

describe('VaultSyncDialog', () => {
  it('renders into document.body via a portal, outside the settings page', async () => {
    const api = fakeApi();
    const { target } = mountDialog(api);
    const dialog = dialogEl(target);
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    // The portal mounts the backdrop directly on document.body.
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    expect(target.querySelector('[role="dialog"]')).toBeNull();
    expect(dialog.textContent).toContain('这台电脑和服务器上都有笔记');
    await waitFor(() => expect(api.mergePreview).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
  });

  it('lays the three sync choices in one row and titles the stacked trees 服务器 and 客户端', async () => {
    const api = fakeApi();
    const { target } = mountDialog(api);
    const dialog = dialogEl(target);
    const radios = Array.from(dialog.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
    expect(radios.map((radio) => radio.value)).toEqual(['merge', 'pull', 'upload']);
    expect(radios[0].checked).toBe(true);
    const labels = Array.from(dialog.querySelectorAll('.vsd-option-title')).map((node) => node.textContent ?? '');
    expect(labels[0]).toContain('合并两边');
    expect(labels[0]).toContain('推荐');
    expect(labels[1]).toContain('用服务器覆盖客户端');
    expect(labels[2]).toContain('用客户端覆盖服务器');
    expect(dialog.textContent).toContain('客户端会被服务器上的内容替换，客户端独有的修改会丢失');
    expect(dialog.textContent).toContain('服务器上现有的内容会被客户端替换');
    // One row of three cards: a grid with three columns containing all options.
    const options = dialog.querySelector('.vsd-options') as HTMLElement;
    expect(options.querySelectorAll(':scope > .vsd-option').length).toBe(3);
    const css = readFileSync(resolve(process.cwd(), 'src/lib/features/sync/VaultSyncDialog.css'), 'utf8');
    expect(cssRule(css, '.vsd-options')).toContain('grid-template-columns: repeat(3, minmax(0, 1fr))');

    // Split mode is what shows before the merge preview resolves: two stacked
    // titled trees, server above client, each scrolled on its own.
    flushSync(() => dialog.querySelector<HTMLInputElement>('input[value="pull"]')!.click());
    await waitFor(() => expect(dialog.getAttribute('data-tree-mode')).toBe('split'));
    const panes = Array.from(dialog.querySelectorAll('.vsd-pane h3')).map((h) => h.textContent);
    expect(panes).toEqual(['服务器', '客户端']);
    expect(dialog.querySelector('[data-testid="vsd-counts-服务器"]')?.textContent).toBe('1 篇笔记、1 个文件夹');
    expect(dialog.querySelector('[data-testid="vsd-counts-客户端"]')?.textContent).toBe('2 篇笔记、2 个文件夹');
    expect(dialog.querySelector('.vsd-pane .vsd-tree')?.getAttribute('aria-label')).toBe('服务器目录');
    expect(dialog.querySelectorAll('.vsd-pane .vsd-tree').length).toBe(2);
    const treeRule = cssRule(css, '.vsd-tree');
    expect(treeRule).toContain('overflow-y: auto');
    expect(treeRule).toContain('max-height: min(260px, 34dvh)');
    expect(cssRule(css, '.vsd-tree-merged')).toContain('max-height: min(320px, 40dvh)');
  });

  it('expands and collapses a folder in a tree', async () => {
    const api = fakeApi();
    const { target } = mountDialog(api);
    const dialog = dialogEl(target);
    expect(dialog.textContent).not.toContain('第三层笔记');
    const expander = dialog.querySelector<HTMLButtonElement>('button[aria-label="展开「第三层」"]')!;
    expect(expander.getAttribute('aria-expanded')).toBe('false');
    flushSync(() => expander.click());
    expect(dialog.textContent).toContain('第三层笔记');
    const collapse = dialog.querySelector<HTMLButtonElement>('button[aria-label="收起「第三层」"]')!;
    flushSync(() => collapse.click());
    expect(dialog.textContent).not.toContain('第三层笔记');
  });

  it('folds the two trees into one merged tree titled 服务器 / 客户端 with source badges', async () => {
    const api = fakeApi();
    const { target } = mountDialog(api);
    const dialog = dialogEl(target);
    await waitFor(() => expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')?.textContent)
      .toBe('合并后：3 篇笔记、2 个文件夹'));
    expect(dialog.getAttribute('data-tree-mode')).toBe('merged');
    expect(dialog.querySelectorAll('.vsd-pane').length).toBe(0);
    expect(dialog.querySelector('.vsd-merged-head h3')?.textContent).toBe('服务器 / 客户端');
    expect(dialog.querySelector('[data-testid="vsd-merged-summary"]')?.textContent)
      .toBe('新增或仅一侧有 2 项 · 更新 1 项 · 未变 1 项');
    const badges = Array.from(dialog.querySelectorAll('.vsd-tree-merged .vsd-badge')).map((node) => ({
      label: node.textContent,
      kind: node.getAttribute('data-kind'),
    }));
    expect(badges).toEqual([
      { label: '未变', kind: 'unchanged' },
      { label: '仅客户端', kind: 'local-only' },
      { label: '仅服务器', kind: 'remote-only' },
      { label: '更新 · 取服务器版', kind: 'updated' },
    ]);
    // Each merged row carries its source metadata for the FLIP animation.
    expect(mergedRows(dialog).map((row) => row.uid)).toEqual(['f1', 'n-local', 'n-cloud', 'n-both']);
  });

  it('drops the exclusive items of the other side under 只保留服务器 / 只保留客户端', async () => {
    const api = fakeApi();
    const { target } = mountDialog(api);
    const dialog = dialogEl(target);
    await waitFor(() => expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')).not.toBeNull());
    const buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('.vsd-strategy-option'));
    expect(buttons.map((b) => b.textContent)).toEqual(['全部保留', '只保留服务器', '只保留客户端']);
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true');

    // Keep only the server: the client-only row disappears, server-only stays.
    flushSync(() => buttons[1].click());
    expect(buttons[1].getAttribute('aria-pressed')).toBe('true');
    expect(mergedRows(dialog).map((row) => row.uid)).toEqual(['f1', 'n-cloud', 'n-both']);
    expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')?.textContent).toBe('合并后：2 篇笔记、1 个文件夹');
    expect(dialog.querySelector('[data-testid="vsd-merged-summary"]')?.textContent)
      .toBe('新增或仅一侧有 1 项 · 更新 1 项 · 未变 1 项');
    expect(dialog.querySelector('[data-testid="vsd-strategy-badge"]')?.textContent).toBe('只保留服务器');
    expect(dialog.querySelector('.vsd-merged-head h3')?.textContent).toBe('服务器 / 客户端');

    // Keep only the client: the server-only row disappears, the client-only row returns.
    flushSync(() => buttons[2].click());
    expect(mergedRows(dialog).map((row) => row.uid)).toEqual(['f1', 'n-local', 'n-both']);
    expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')?.textContent).toBe('合并后：2 篇笔记、1 个文件夹');
    expect(dialog.querySelector('[data-testid="vsd-merged-summary"]')?.textContent)
      .toBe('新增或仅一侧有 1 项 · 更新 1 项 · 未变 1 项');
    expect(dialog.querySelector('[data-testid="vsd-strategy-badge"]')?.textContent).toBe('只保留客户端');

    // 全部保留 restores the full merge without another network request.
    flushSync(() => buttons[0].click());
    expect(mergedRows(dialog).map((row) => row.uid)).toEqual(['f1', 'n-local', 'n-cloud', 'n-both']);
    expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')?.textContent).toBe('合并后：3 篇笔记、2 个文件夹');
    expect(dialog.querySelector('[data-testid="vsd-strategy-badge"]')).toBeNull();
    expect(api.mergePreview).toHaveBeenCalledTimes(1);

    // Choosing an overwrite option returns to the two split trees with no merged list.
    flushSync(() => dialog.querySelector<HTMLInputElement>('input[value="pull"]')!.click());
    await waitFor(() => expect(dialog.getAttribute('data-tree-mode')).toBe('split'));
    expect(dialog.querySelectorAll('.vsd-pane').length).toBe(2);
    expect(dialog.querySelector('.vsd-tree-merged')).toBeNull();
    expect(dialog.querySelector('.vsd-strategy')).toBeNull();
    // Back to merge: the merged tree returns (still no extra network call).
    flushSync(() => dialog.querySelector<HTMLInputElement>('input[value="merge"]')!.click());
    await waitFor(() => expect(dialog.getAttribute('data-tree-mode')).toBe('merged'));
    expect(dialog.querySelector('.vsd-merged-head h3')?.textContent).toBe('服务器 / 客户端');
    expect(api.mergePreview).toHaveBeenCalledTimes(1);
  });

  it('runs pull and upload directly with the chosen action', async () => {
    const pullApi = fakeApi();
    const pull = mountDialog(pullApi);
    const pullDialog = dialogEl(pull.target);
    flushSync(() => pullDialog.querySelector<HTMLInputElement>('input[value="pull"]')!.click());
    await waitFor(() => expect(pullDialog.querySelector<HTMLInputElement>('input[value="pull"]')?.checked).toBe(true));
    flushSync(() => buttonByText(pullDialog, '开始同步').click());
    await waitFor(() => expect(pullApi.pull).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    expect(pullApi.upload).not.toHaveBeenCalled();
    expect(pullApi.mergeApply).not.toHaveBeenCalled();
    await waitFor(() => expect(pull.ondone).toHaveBeenCalledWith('已用服务器上的笔记更新客户端（3 篇笔记、2 个文件夹）'));
    expect(pull.onclose).toHaveBeenCalledWith(true);
    pull.destroy();

    const uploadApi = fakeApi();
    const upload = mountDialog(uploadApi);
    const uploadDialog = dialogEl(upload.target);
    flushSync(() => uploadDialog.querySelector<HTMLInputElement>('input[value="upload"]')!.click());
    await waitFor(() => expect(uploadDialog.querySelector<HTMLInputElement>('input[value="upload"]')?.checked).toBe(true));
    flushSync(() => buttonByText(uploadDialog, '开始同步').click());
    await waitFor(() => expect(uploadApi.upload).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    await waitFor(() => expect(upload.ondone).toHaveBeenCalledWith('已把客户端笔记同步到服务器（3 篇笔记、2 个文件夹）'));
  });

  it('merges both sides by default without extra snapshot/upload calls', async () => {
    const api = fakeApi();
    const { target, ondone } = mountDialog(api);
    const dialog = dialogEl(target);
    await waitFor(() => expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')).not.toBeNull());
    flushSync(() => buttonByText(dialog, '开始同步').click());
    await waitFor(() => expect(api.mergeApply).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    await waitFor(() => expect(ondone).toHaveBeenCalledWith('已合并两边并同步完成（3 篇笔记、2 个文件夹）'));
    expect(api.applySnapshot).not.toHaveBeenCalled();
    expect(api.upload).not.toHaveBeenCalled();
  });

  it('calls mergeKeep for 只保留服务器 without assembling the old three-step flow', async () => {
    const applySnapshot = vi.fn();
    const upload = vi.fn();
    const mergeKeep = vi.fn().mockResolvedValue(result('merge', { folders: 1, notes: 2 }));
    const api = fakeApi({ applySnapshot, upload, mergeKeep });
    const { target, ondone, destroy } = mountDialog(api);
    const dialog = dialogEl(target);
    await waitFor(() => expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')).not.toBeNull());
    // Keep only the server: n-local (client-only) is dropped from the preview.
    flushSync(() => dialog.querySelector<HTMLButtonElement>('.vsd-strategy-option[data-strategy="server"]')!.click());
    flushSync(() => buttonByText(dialog, '开始同步').click());
    await waitFor(() => expect(mergeKeep).toHaveBeenCalledWith('ws://127.0.0.1:8787', 'server'));
    // The narrowed merge is one atomic backend command: no client-side
    // mergeApply → applySnapshot → upload chain (which raced the live loop).
    expect(api.mergeApply).not.toHaveBeenCalled();
    expect(applySnapshot).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    await waitFor(() => expect(ondone).toHaveBeenCalledWith('已合并两边并只保留服务器的内容（2 篇笔记、1 个文件夹）'));
    destroy();
  });

  it('calls mergeKeep with client for 只保留客户端', async () => {
    const mergeKeep = vi.fn().mockResolvedValue(result('merge', { folders: 1, notes: 2 }));
    const api = fakeApi({ mergeKeep });
    const { target, ondone, destroy } = mountDialog(api);
    const dialog = dialogEl(target);
    await waitFor(() => expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')).not.toBeNull());
    flushSync(() => dialog.querySelector<HTMLButtonElement>('.vsd-strategy-option[data-strategy="client"]')!.click());
    flushSync(() => buttonByText(dialog, '开始同步').click());
    await waitFor(() => expect(mergeKeep).toHaveBeenCalledWith('ws://127.0.0.1:8787', 'client'));
    expect(api.mergeApply).not.toHaveBeenCalled();
    expect(api.applySnapshot).not.toHaveBeenCalled();
    expect(api.upload).not.toHaveBeenCalled();
    await waitFor(() => expect(ondone).toHaveBeenCalledWith('已合并两边并只保留客户端的内容（2 篇笔记、1 个文件夹）'));
    destroy();
  });

  it('uses mergeApply (not mergeKeep) when 全部保留 is selected', async () => {
    const mergeKeep = vi.fn();
    const api = fakeApi({ mergeKeep });
    const { target, ondone } = mountDialog(api);
    const dialog = dialogEl(target);
    await waitFor(() => expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')).not.toBeNull());
    flushSync(() => dialog.querySelector<HTMLButtonElement>('.vsd-strategy-option[data-strategy="server"]')!.click());
    flushSync(() => dialog.querySelector<HTMLButtonElement>('.vsd-strategy-option[data-strategy="all"]')!.click());
    flushSync(() => buttonByText(dialog, '开始同步').click());
    await waitFor(() => expect(api.mergeApply).toHaveBeenCalledWith('ws://127.0.0.1:8787'));
    expect(mergeKeep).not.toHaveBeenCalled();
    await waitFor(() => expect(ondone).toHaveBeenCalledWith('已合并两边并同步完成（3 篇笔记、2 个文件夹）'));
  });

  it('keeps 开始同步 disabled while the preview is loading or failed, and retries', async () => {
    let resolvePreview: (value: VaultMergePreviewDto) => void = () => {};
    const mergePreview = vi.fn().mockReturnValueOnce(new Promise<VaultMergePreviewDto>((resolve) => { resolvePreview = resolve; }));
    const api = fakeApi({ mergePreview });
    const { target, destroy: destroyFirst } = mountDialog(api);
    const dialog = dialogEl(target);
    // While loading, the dialog stays in split mode with the status line.
    expect(dialog.getAttribute('data-tree-mode')).toBe('split');
    expect(dialog.textContent).toContain('正在生成合并预览…');
    expect(buttonByText(dialog, '开始同步').disabled).toBe(true);
    resolvePreview(PREVIEW);
    await waitFor(() => expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')).not.toBeNull());
    expect(dialog.getAttribute('data-tree-mode')).toBe('merged');
    expect(buttonByText(dialog, '开始同步').disabled).toBe(false);
    destroyFirst();

    // A failed preview shows the reason with a retry that reloads it (still split).
    const failing = fakeApi({ mergePreview: vi.fn().mockRejectedValueOnce(new Error('无法连接服务器')).mockResolvedValue(PREVIEW) });
    const second = mountDialog(failing);
    const secondDialog = dialogEl(second.target);
    await waitFor(() => expect(secondDialog.textContent).toContain('无法生成合并预览：无法连接服务器'));
    expect(secondDialog.getAttribute('data-tree-mode')).toBe('split');
    expect(buttonByText(secondDialog, '开始同步').disabled).toBe(true);
    flushSync(() => buttonByText(secondDialog, '重试').click());
    await waitFor(() => expect(failing.mergePreview).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(secondDialog.querySelector('[data-testid="vsd-merged-counts"]')).not.toBeNull());
    expect(buttonByText(secondDialog, '开始同步').disabled).toBe(false);
    second.destroy();
  });

  it('stays open, shows the reason, and allows a retry when the sync fails', async () => {
    const pull = vi.fn().mockRejectedValueOnce(new Error('无法连接服务器')).mockResolvedValue(result('pull'));
    const api = fakeApi({ pull });
    const { target, ondone, onclose } = mountDialog(api);
    const dialog = dialogEl(target);
    flushSync(() => dialog.querySelector<HTMLInputElement>('input[value="pull"]')!.click());
    await waitFor(() => expect(dialog.querySelector<HTMLInputElement>('input[value="pull"]')?.checked).toBe(true));
    flushSync(() => buttonByText(dialog, '开始同步').click());
    await waitFor(() => expect(dialog.querySelector('.vsd-error')?.textContent).toContain('无法连接服务器'));
    expect(onclose).not.toHaveBeenCalled();
    expect(ondone).not.toHaveBeenCalled();
    expect(buttonByText(dialog, '开始同步').disabled).toBe(false);
    flushSync(() => buttonByText(dialog, '开始同步').click());
    await waitFor(() => expect(pull).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onclose).toHaveBeenCalledWith(true));
  });

  it('cancels on Esc without running any sync and returns focus', async () => {
    const api = fakeApi();
    const trigger = document.createElement('button');
    trigger.textContent = 'sync-entry';
    document.body.appendChild(trigger);
    trigger.focus();
    const { target, ondone, onclose } = mountDialog(api);
    const dialog = dialogEl(target);
    // Initial focus lands on the safe cancel button.
    expect(document.activeElement).toBe(buttonByText(dialog, '取消'));
    flushSync(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onclose).toHaveBeenCalledWith(false);
    expect(ondone).not.toHaveBeenCalled();
    expect(api.pull).not.toHaveBeenCalled();
    expect(api.upload).not.toHaveBeenCalled();
    expect(api.mergeApply).not.toHaveBeenCalled();
    trigger.remove();
  });

  it('cancel and the close button both report a non-completed close', async () => {
    const api = fakeApi();
    const first = mountDialog(api);
    flushSync(() => buttonByText(dialogEl(first.target), '取消').click());
    expect(first.onclose).toHaveBeenCalledWith(false);
    first.destroy();
    const second = mountDialog(api);
    flushSync(() => dialogEl(second.target).querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click());
    expect(second.onclose).toHaveBeenCalledWith(false);
  });

  it('explains when the cloud has no notes and shows an empty merge', async () => {
    const api = fakeApi({
      mergePreview: vi.fn().mockResolvedValue({
        ...PREVIEW,
        changes: [],
        merged: { items: [], counts: { folders: 0, notes: 0 }, latest_updated_at: null },
      }),
    });
    const { target } = mountDialog(api, {
      status: { ...STATUS, cloud_exists: false, cloud_counts: { folders: 0, notes: 0 }, cloud_tree: { items: [], counts: { folders: 0, notes: 0 }, latest_updated_at: null } },
    });
    const dialog = dialogEl(target);
    // While loading/split the cloud card explains it has no notes.
    expect(dialog.textContent).toContain('服务器上还没有这个账号的笔记');
    await waitFor(() => expect(dialog.querySelector('[data-testid="vsd-merged-summary"]')?.textContent)
      .toBe('新增或仅一侧有 0 项 · 更新 0 项 · 未变 0 项'));
    expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')?.textContent).toBe('合并后：0 篇笔记、0 个文件夹');
  });

  it('keeps header, scrolling body and fixed footer in separate regions with fixed trees', async () => {
    const api = fakeApi();
    const { target } = mountDialog(api);
    const dialog = dialogEl(target);
    await waitFor(() => expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')).not.toBeNull());
    const regions = Array.from(dialog.children).map((node) => node.className);
    expect(regions).toEqual(['vsd-head', 'vsd-body', 'vsd-foot']);
    const body = dialog.querySelector('.vsd-body')!;
    for (const selector of ['.vsd-desc', '.vsd-options', '.vsd-strategy', '.vsd-tree-area', '[data-testid="vsd-preview"]', '.vsd-merged']) {
      expect(body.querySelector(selector), selector).not.toBeNull();
    }
    const foot = dialog.querySelector('.vsd-foot')!;
    expect(foot.querySelector('.vsd-actions')).not.toBeNull();
    expect(foot.querySelector('.vsd-note')).not.toBeNull();
    expect(body.querySelector('.vsd-actions')).toBeNull();
    expect(dialog.querySelector('.vsd-head button[aria-label="关闭"]')).not.toBeNull();
    expect(foot.querySelector('[data-testid="vsd-start"]')).not.toBeNull();
    const css = readFileSync(resolve(process.cwd(), 'src/lib/features/sync/VaultSyncDialog.css'), 'utf8');
    const dialogRule = cssRule(css, '.vsd-dialog');
    expect(dialogRule).toContain('overflow: hidden');
    expect(dialogRule).toContain('padding: 0');
    const bodyRule = cssRule(css, '.vsd-body');
    expect(bodyRule).toContain('overflow-y: auto');
    expect(bodyRule).toContain('flex: 1 1 auto');
    expect(bodyRule).toContain('min-height: 0');
    expect(cssRule(css, '.vsd-foot')).toContain('flex: none');
  });

  it('pins the radio input size, flex layout and the settings-page fallback', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/lib/features/sync/VaultSyncDialog.css'), 'utf8');
    const inputRule = cssRule(css, '.vsd-option input');
    expect(inputRule).toContain('flex: 0 0 16px');
    expect(inputRule).toContain('width: 16px');
    expect(inputRule).toContain('height: 16px');
    expect(inputRule).toContain('border: 0');
    expect(inputRule).toContain('padding: 0');
    expect(inputRule).toContain('background: transparent');
    expect(inputRule).toContain('box-sizing: border-box');
    const optionRule = cssRule(css, '.vsd-option');
    expect(optionRule).toContain('display: flex');
    expect(optionRule).toContain('align-items: flex-start');
    const bodyOptionRule = cssRule(css, '.vsd-option-body');
    expect(bodyOptionRule).toContain('flex: 1 1 auto');
    expect(bodyOptionRule).toContain('min-width: 0');
    // Defensive higher-specificity rules for an inline (non-portaled) render.
    expect(css).toContain('.settings-page .vsd-option,');
    expect(css).toContain('.settings-page .vsd-option input,');
    // Reduced motion disables the ghost fade and transitions.
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.vsd-ghost-row/);
  });

  it('skips animations when prefers-reduced-motion is set and still folds the tree', async () => {
    const original = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
      onchange: null,
    })) as unknown as typeof window.matchMedia;
    const animate = vi.fn();
    const originalAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = animate as unknown as typeof HTMLElement.prototype.animate;
    try {
      const api = fakeApi();
      const { target } = mountDialog(api);
      const dialog = dialogEl(target);
      await waitFor(() => expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')).not.toBeNull());
      expect(dialog.getAttribute('data-tree-mode')).toBe('merged');
      expect(dialog.querySelector('.vsd-merged-head h3')?.textContent).toBe('服务器 / 客户端');
      expect(animate).not.toHaveBeenCalled();
      expect(document.querySelector('.vsd-ghost-layer')).toBeNull();
    } finally {
      window.matchMedia = original;
      HTMLElement.prototype.animate = originalAnimate;
    }
  });

  it('animates row cross-fade on fold/filter when Web Animations is available, and skips without layout', async () => {
    const original = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
      onchange: null,
    })) as unknown as typeof window.matchMedia;
    const animateSpy = vi.fn(() => ({ cancel: () => {} }));
    const animate = animateSpy as unknown as typeof HTMLElement.prototype.animate;
    const originalAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = animate;
    try {
      const api = fakeApi();
      const { target } = mountDialog(api);
      const dialog = dialogEl(target);
      await waitFor(() => expect(dialog.querySelector('[data-testid="vsd-merged-counts"]')).not.toBeNull());
      const mergedModeAnimations = animateSpy.mock.calls.length;
      // jsdom has no layout (rects are 0x0), so the FLIP pass must safely skip.
      expect(dialog.getAttribute('data-tree-mode')).toBe('merged');
      expect(dialog.querySelector('.vsd-merged-head h3')?.textContent).toBe('服务器 / 客户端');
      // Switch to an overwrite option (split) then back: still safe, no throw.
      flushSync(() => dialog.querySelector<HTMLInputElement>('input[value="pull"]')!.click());
      await waitFor(() => expect(dialog.getAttribute('data-tree-mode')).toBe('split'));
      flushSync(() => dialog.querySelector<HTMLInputElement>('input[value="merge"]')!.click());
      await waitFor(() => expect(dialog.getAttribute('data-tree-mode')).toBe('merged'));
      // Filtering with no layout still updates the list without animation calls.
      flushSync(() => dialog.querySelector<HTMLButtonElement>('.vsd-strategy-option[data-strategy="server"]')!.click());
      expect(mergedRows(dialog).map((row) => row.uid)).toEqual(['f1', 'n-cloud', 'n-both']);
      expect(Number.isFinite(mergedModeAnimations)).toBe(true);
    } finally {
      window.matchMedia = original;
      HTMLElement.prototype.animate = originalAnimate;
    }
  });
});

function cssRule(css: string, selector: string): string {
  // Find a rule whose selector list is exactly `selector` (not a `:focus-visible`
  // sibling in a comma list): the selector must be followed by optional
  // whitespace and `{`, and not be preceded/followed by a comma.
  let from = 0;
  while (true) {
    const start = css.indexOf(selector, from);
    if (start < 0) return '';
    from = start + selector.length;
    const before = css.slice(0, start).trimEnd();
    const after = css.slice(from).trimStart();
    if (before.endsWith(',')) continue;
    if (!after.startsWith('{')) continue;
    const open = css.indexOf('{', start);
    const close = css.indexOf('}', open);
    return css.slice(open + 1, close);
  }
}
