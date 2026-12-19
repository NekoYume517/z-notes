import { createRoot } from 'react-dom/client';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import HistoryPanel from './HistoryPanel';
import {
  HISTORY_OFFLINE_MESSAGE,
  historyErrorMessage,
  type BlockAttributionDto,
  type HistoryApi,
  type NoteHistoryDto,
  type NoteHistoryRollbackDto,
  type NoteVersionDetailDto,
  type NoteVersionSummaryDto,
} from './historyApi';
import { showToast } from '../../components/toast';

vi.mock('../../components/toast', () => ({ showToast: vi.fn() }));

interface Harness {
  target: HTMLElement;
  destroy: () => void;
}

const mounted: Harness[] = [];

afterEach(() => {
  while (mounted.length > 0) {
    mounted.pop()?.destroy();
  }
  vi.mocked(showToast).mockClear();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const T_LATEST = new Date(2026, 11, 20, 2, 15).toISOString();
const T_OLDER = new Date(2026, 11, 19, 18, 5).toISOString();

function version(
  id: string,
  overrides: Partial<NoteVersionSummaryDto> = {},
): NoteVersionSummaryDto {
  return {
    id,
    created_at: T_OLDER,
    author: 'bob@example.com',
    device: '笔记本',
    chars: 120,
    preview: `${id} 的预览`,
    current: false,
    ...overrides,
  };
}

function detail(id: string, markdown: string): NoteVersionDetailDto {
  return {
    id,
    created_at: T_OLDER,
    author: 'bob@example.com',
    device: '笔记本',
    markdown,
  };
}

function attribution(
  hash: string,
  preview: string,
  author: string,
  device: string,
  updatedAt = T_OLDER,
): BlockAttributionDto {
  return { hash, preview, author, device, updated_at: updatedAt };
}

function fakeApi(overrides: Partial<HistoryApi> = {}): HistoryApi {
  const versions = [
    version('v2', {
      created_at: T_LATEST,
      author: 'alice@example.com',
      device: 'DESKTOP-ALICE',
      preview: '最新正文预览',
      current: true,
    }),
    version('v1', { preview: '旧版预览' }),
  ];
  const details: Record<string, string> = {
    v2: '最新版本的完整正文',
    v1: '旧版本的完整正文',
  };
  return {
    listHistory: vi.fn(async () => ({ versions, attribution: [] })),
    readVersion: vi.fn(async (_uid: string, id: string) =>
      detail(id, details[id] ?? `正文 ${id}`),
    ),
    rollbackToVersion: vi.fn(async () => ({
      version: 3,
      updated_at: T_LATEST,
      markdown: '回滚后的正文',
      title: '笔记标题',
    })),
    ...overrides,
  };
}

function mountPanel(
  api: HistoryApi,
  options: { noteUid?: string; onRolledBack?: () => void } = {},
): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(HistoryPanel, {
        noteUid: options.noteUid ?? 'note-1',
        onRolledBack: options.onRolledBack,
        api,
      }),
    ),
  );
  const harness: Harness = {
    target,
    destroy: () => {
      root.unmount();
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error(`no button labelled ${text}`);
  return found;
}

function buttonByLabel(target: HTMLElement, label: string): HTMLButtonElement {
  const found = target.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`no button labelled ${label}`);
  return found;
}

function versionButton(target: HTMLElement, id: string): HTMLButtonElement {
  const found = target.querySelector<HTMLButtonElement>(
    `.history-version-item[data-version-id="${id}"]`,
  );
  if (!found) throw new Error(`no version button ${id}`);
  return found;
}

function click(element: HTMLElement): void {
  flushSync(() => element.click());
}

describe('HistoryPanel', () => {
  it('shows a light loading state, then renders versions and auto-selects the newest', async () => {
    const pending = deferred<NoteHistoryDto>();
    const api = fakeApi({ listHistory: vi.fn(() => pending.promise) });
    const h = mountPanel(api);

    expect(h.target.textContent).toContain('正在读取历史版本…');
    expect(buttonByLabel(h.target, '刷新历史版本').disabled).toBe(true);

    pending.resolve({
      versions: [
        version('v2', {
          created_at: T_LATEST,
          author: 'alice@example.com',
          device: 'DESKTOP-ALICE',
          preview: '最新正文预览',
          current: true,
        }),
        version('v1', { preview: '旧版预览' }),
      ],
      attribution: [],
    });

    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.history-version-item')).toHaveLength(2);
      expect(h.target.querySelector('.history-preview-body')?.textContent).toContain(
        '最新版本的完整正文',
      );
    });

    expect(api.listHistory).toHaveBeenCalledWith('note-1');
    expect(api.readVersion).toHaveBeenCalledWith('note-1', 'v2');
    expect(h.target.textContent).not.toContain('正在读取历史版本…');
    expect(buttonByLabel(h.target, '刷新历史版本').disabled).toBe(false);

    const newest = versionButton(h.target, 'v2');
    expect(newest.getAttribute('role')).toBe('option');
    expect(newest.getAttribute('aria-selected')).toBe('true');
    expect(newest.textContent).toContain('2026-12-20 02:15');
    expect(newest.textContent).toContain('alice@example.com');
    expect(newest.textContent).toContain('DESKTOP-ALICE');
    expect(newest.textContent).toContain('最新正文预览');
    expect(newest.querySelector('.history-current-badge')?.textContent).toBe('当前');

    const older = versionButton(h.target, 'v1');
    expect(older.getAttribute('aria-selected')).toBe('false');
    expect(older.querySelector('.history-current-badge')).toBeNull();
  });

  it('loads an older version on click and only enables rollback for non-current versions', async () => {
    const api = fakeApi();
    const h = mountPanel(api);

    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.history-version-item')).toHaveLength(2);
      expect(h.target.querySelector('.history-preview-body')?.textContent).toContain(
        '最新版本的完整正文',
      );
    });

    const rollbackButton = () => buttonByText(h.target, '回滚到此版本');
    expect(rollbackButton().disabled).toBe(true);

    click(versionButton(h.target, 'v1'));
    await vi.waitFor(() => {
      expect(h.target.querySelector('.history-preview-body')?.textContent).toContain(
        '旧版本的完整正文',
      );
    });

    expect(api.readVersion).toHaveBeenCalledWith('note-1', 'v1');
    expect(versionButton(h.target, 'v1').getAttribute('aria-selected')).toBe('true');
    expect(versionButton(h.target, 'v2').getAttribute('aria-selected')).toBe('false');
    expect(rollbackButton().disabled).toBe(false);

    click(versionButton(h.target, 'v2'));
    await vi.waitFor(() => {
      expect(h.target.querySelector('.history-preview-body')?.textContent).toContain(
        '最新版本的完整正文',
      );
    });
    expect(rollbackButton().disabled).toBe(true);
  });

  it('confirms rollback inline, cancels without calling the API, then rolls back and refreshes', async () => {
    const onRolledBack = vi.fn();
    const rollbackDeferred = deferred<NoteHistoryRollbackDto>();
    let versionsState: NoteVersionSummaryDto[] = [
      version('v2', {
        created_at: T_LATEST,
        author: 'alice@example.com',
        device: 'DESKTOP-ALICE',
        preview: '最新正文预览',
        current: true,
      }),
      version('v1', { preview: '旧版预览' }),
    ];
    const rollbackToVersion = vi.fn(async (_uid: string, _id: string) => {
      const result = await rollbackDeferred.promise;
      versionsState = [
        version('v3', {
          created_at: T_LATEST,
          author: 'alice@example.com',
          device: 'DESKTOP-ALICE',
          preview: '回滚后的正文',
          current: true,
        }),
        ...versionsState.map((item) => ({ ...item, current: false })),
      ];
      return result;
    });
    const api = fakeApi({
      listHistory: vi.fn(async () => ({ versions: versionsState, attribution: [] })),
      readVersion: vi.fn(async (_uid: string, id: string) =>
        detail(id, id === 'v3' ? '回滚后的完整正文' : `正文 ${id}`),
      ),
      rollbackToVersion,
    });
    const h = mountPanel(api, { onRolledBack });

    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.history-version-item')).toHaveLength(2);
      expect(h.target.querySelector('.history-preview-body')?.textContent).toContain('正文 v2');
    });

    click(versionButton(h.target, 'v1'));
    await vi.waitFor(() => {
      expect(h.target.querySelector('.history-preview-body')?.textContent).toContain('正文 v1');
    });

    click(buttonByText(h.target, '回滚到此版本'));
    const confirm = h.target.querySelector<HTMLElement>('.history-confirm');
    expect(confirm).not.toBeNull();
    expect(confirm?.textContent).toContain(
      '回滚到这一版本？当前内容会自动保留为新版本，之后可以再回滚回来。',
    );
    expect(confirm?.getAttribute('role')).toBe('alertdialog');

    click(buttonByText(h.target, '取消'));
    expect(h.target.querySelector('.history-confirm')).toBeNull();
    expect(rollbackToVersion).not.toHaveBeenCalled();

    click(buttonByText(h.target, '回滚到此版本'));
    click(buttonByText(h.target, '确认回滚'));

    // While in flight the primary button keeps its label and is disabled, and
    // the progress text sits beside it (never inside the button).
    const primary = buttonByText(h.target, '回滚到此版本');
    expect(primary.disabled).toBe(true);
    expect(primary.textContent?.trim()).toBe('回滚到此版本');
    expect(h.target.querySelector('.history-status')?.textContent).toBe('正在回滚…');
    expect(rollbackToVersion).toHaveBeenCalledWith('note-1', 'v1');

    rollbackDeferred.resolve({
      version: 3,
      updated_at: T_LATEST,
      markdown: '回滚后的完整正文',
      title: '笔记标题',
    });

    await vi.waitFor(() => {
      expect(onRolledBack).toHaveBeenCalledTimes(1);
      expect(h.target.querySelector('.history-preview-body')?.textContent).toContain(
        '回滚后的完整正文',
      );
    });

    expect(showToast).toHaveBeenCalledWith('已回滚到所选版本', 'success');
    expect(api.listHistory).toHaveBeenCalledTimes(2);
    expect(api.readVersion).toHaveBeenLastCalledWith('note-1', 'v3');
    expect(h.target.querySelectorAll('.history-version-item')).toHaveLength(3);
    expect(versionButton(h.target, 'v3').getAttribute('aria-selected')).toBe('true');
    expect(versionButton(h.target, 'v3').querySelector('.history-current-badge')?.textContent).toBe(
      '当前',
    );
    expect(h.target.querySelector('.history-status')).toBeNull();
    expect(h.target.querySelector('.history-confirm')).toBeNull();
    expect(buttonByText(h.target, '回滚到此版本').disabled).toBe(true);
  });

  it('shows an inline rollback error, restores the button and keeps the selection', async () => {
    const api = fakeApi({
      rollbackToVersion: vi.fn(async () => {
        throw new Error('服务器暂时不可用');
      }),
    });
    const h = mountPanel(api);

    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.history-version-item')).toHaveLength(2);
    });

    click(versionButton(h.target, 'v1'));
    await vi.waitFor(() => {
      expect(h.target.querySelector('.history-preview-body')?.textContent).toContain(
        '旧版本的完整正文',
      );
    });

    click(buttonByText(h.target, '回滚到此版本'));
    click(buttonByText(h.target, '确认回滚'));

    await vi.waitFor(() => {
      expect(h.target.querySelector('.history-rollback-error')?.textContent).toContain(
        '回滚失败：服务器暂时不可用',
      );
    });
    expect(api.rollbackToVersion).toHaveBeenCalledWith('note-1', 'v1');
    expect(showToast).not.toHaveBeenCalled();
    expect(versionButton(h.target, 'v1').getAttribute('aria-selected')).toBe('true');
    expect(h.target.querySelector('.history-preview-body')?.textContent).toContain(
      '旧版本的完整正文',
    );
    expect(buttonByText(h.target, '回滚到此版本').disabled).toBe(false);
    expect(h.target.querySelector('.history-confirm')).toBeNull();
    expect(h.target.querySelector('.history-status')).toBeNull();
  });

  it('shows an offline error with retry and recovers when retried', async () => {
    const api = fakeApi({
      listHistory: vi
        .fn()
        .mockRejectedValueOnce(new Error(HISTORY_OFFLINE_MESSAGE))
        .mockResolvedValueOnce({
          versions: [
            version('v2', { created_at: T_LATEST, current: true, preview: '最新正文预览' }),
          ],
          attribution: [],
        }),
    });
    const h = mountPanel(api);

    await vi.waitFor(() => {
      const alert = h.target.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain('无法连接服务器，暂时看不到历史版本');
    });
    expect(h.target.textContent).not.toContain('正在读取历史版本…');
    const retry = buttonByText(h.target, '重试');
    click(retry);

    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.history-version-item')).toHaveLength(1);
      expect(h.target.querySelector('.history-preview-body')?.textContent).toContain(
        '最新版本的完整正文',
      );
    });
    expect(api.listHistory).toHaveBeenCalledTimes(2);
    expect(h.target.querySelector('[role="alert"]')).toBeNull();
  });

  it('lists per-block attribution in order and shows empty states', async () => {
    const rows = [
      attribution('h1', '第一段内容', 'alice@example.com', '桌面端', T_LATEST),
      attribution('h2', '第二段内容', 'bob@example.com', '浏览器', T_OLDER),
    ];
    const api = fakeApi({
      listHistory: vi.fn(async () => ({
        versions: [version('v2', { created_at: T_LATEST, current: true })],
        attribution: rows,
      })),
    });
    const h = mountPanel(api);

    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.history-attribution-row')).toHaveLength(2);
    });

    const items = Array.from(h.target.querySelectorAll<HTMLElement>('.history-attribution-row'));
    expect(items[0].querySelector('.history-attr-preview')?.textContent).toBe('第一段内容');
    expect(items[0].querySelector('.history-attr-author')?.textContent).toBe('alice@example.com');
    expect(items[0].querySelector('.history-attr-device')?.getAttribute('title')).toBe('桌面端');
    expect(items[0].querySelector('.history-attr-time')?.textContent).toBe('2026-12-20 02:15');
    expect(items[1].querySelector('.history-attr-preview')?.textContent).toBe('第二段内容');
    expect(items[1].querySelector('.history-attr-author')?.textContent).toBe('bob@example.com');
    expect(items[1].querySelector('.history-attr-device')?.getAttribute('title')).toBe('浏览器');
    expect(items[1].querySelector('.history-attr-time')?.textContent).toBe('2026-12-19 18:05');
    expect(h.target.textContent).toContain('各段修改者');

    const emptyApi = fakeApi({
      listHistory: vi.fn(async () => ({ versions: [], attribution: [] })),
    });
    const empty = mountPanel(emptyApi, { noteUid: 'note-empty' });
    await vi.waitFor(() => {
      expect(empty.target.textContent).toContain('这篇笔记还没有历史版本');
      expect(empty.target.textContent).toContain('暂无修改记录');
    });
    expect(empty.target.querySelector('.history-preview')).toBeNull();
  });

  it('reloads from the refresh button and when mounted for another note', async () => {
    const second = deferred<NoteHistoryDto>();
    const api = fakeApi();
    vi.mocked(api.listHistory)
      .mockResolvedValueOnce({
        versions: [version('v2', { created_at: T_LATEST, current: true })],
        attribution: [],
      })
      .mockReturnValueOnce(second.promise);
    const h = mountPanel(api);

    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.history-version-item')).toHaveLength(1);
    });
    expect(api.listHistory).toHaveBeenCalledTimes(1);

    click(buttonByLabel(h.target, '刷新历史版本'));
    expect(buttonByLabel(h.target, '刷新历史版本').disabled).toBe(true);
    second.resolve({
      versions: [
        version('v3', { created_at: T_LATEST, current: true, preview: '刷新后的预览' }),
        version('v2', { preview: '旧版预览' }),
      ],
      attribution: [],
    });
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.history-version-item')).toHaveLength(2);
    });
    expect(api.listHistory).toHaveBeenCalledTimes(2);
    expect(api.listHistory).toHaveBeenLastCalledWith('note-1');
    expect(buttonByLabel(h.target, '刷新历史版本').disabled).toBe(false);

    h.destroy();
    const otherApi = fakeApi({
      listHistory: vi.fn(async () => ({
        versions: [version('n2-v1', { created_at: T_LATEST, current: true })],
        attribution: [],
      })),
    });
    const other = mountPanel(otherApi, { noteUid: 'note-2' });
    expect(other.target.querySelector('.history-panel')).not.toBeNull();
    await vi.waitFor(() => {
      expect(otherApi.readVersion).toHaveBeenCalledWith('note-2', 'n2-v1');
    });
    expect(otherApi.listHistory).toHaveBeenCalledWith('note-2');
  });

  it('discards stale version details when the user switches quickly', async () => {
    const slowOld = deferred<NoteVersionDetailDto>();
    const fastNew = deferred<NoteVersionDetailDto>();
    let calls = 0;
    const readVersion = vi.fn(
      async (_uid: string, _id: string): Promise<NoteVersionDetailDto> => {
        calls += 1;
        if (calls === 1) return detail('v2', '初次加载的 v2');
        if (calls === 2) return slowOld.promise;
        return fastNew.promise;
      },
    );
    const api = fakeApi({ readVersion });
    const h = mountPanel(api);

    await vi.waitFor(() => {
      expect(h.target.querySelector('.history-preview-body')?.textContent).toContain(
        '初次加载的 v2',
      );
    });

    click(versionButton(h.target, 'v1'));
    click(versionButton(h.target, 'v2'));
    fastNew.resolve(detail('v2', '最新的 v2'));
    await vi.waitFor(() => {
      expect(h.target.querySelector('.history-preview-body')?.textContent).toContain('最新的 v2');
    });

    slowOld.resolve(detail('v1', '过期的 v1'));
    await Promise.resolve();
    await Promise.resolve();
    flushSync(() => {});
    expect(h.target.querySelector('.history-preview-body')?.textContent).toContain('最新的 v2');
    expect(h.target.querySelector('.history-preview-body')?.textContent).not.toContain('过期的 v1');
  });
});

describe('historyErrorMessage', () => {
  it('keeps the backend Chinese message when present', () => {
    expect(historyErrorMessage(new Error('这条笔记不存在'), HISTORY_OFFLINE_MESSAGE).message).toBe(
      '这条笔记不存在',
    );
  });

  it('maps network errors and empty errors to the readable offline fallback', () => {
    expect(historyErrorMessage(new Error('Failed to fetch'), HISTORY_OFFLINE_MESSAGE).message).toBe(
      HISTORY_OFFLINE_MESSAGE,
    );
    expect(historyErrorMessage(undefined, HISTORY_OFFLINE_MESSAGE).message).toBe(
      HISTORY_OFFLINE_MESSAGE,
    );
    expect(historyErrorMessage({ message: 'NetworkError when attempting to fetch' }, '备用文案').message).toBe(
      '备用文案',
    );
  });
});
