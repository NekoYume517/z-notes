import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { AttachmentUsageDto, StorageUsageDto } from '../../ipc/bindings';
import StorageSettingsSection from './StorageSettingsSection';
import type { SettingsApi } from './devicesApi';

const CANONICAL_PATH = '\\\\?\\C:\\Users\\alice\\AppData\\Roaming\\com.znotes.desktop\\vault';
const DISPLAY_PATH = 'C:\\Users\\alice\\AppData\\Roaming\\com.znotes.desktop\\vault';

function sampleUsage(overrides: Partial<StorageUsageDto> = {}): StorageUsageDto {
  return {
    vault_path: CANONICAL_PATH,
    total_bytes: 1000,
    note_bytes: 200,
    attachment_bytes: 800,
    db_bytes: 4096,
    note_count: 3,
    attachment_count: 4,
    attachment_file_count: 3,
    by_type: [
      { kind: 'text', bytes: 200, count: 3 },
      { kind: 'image', bytes: 500, count: 1 },
      { kind: 'video', bytes: 100, count: 1 },
      { kind: 'file', bytes: 200, count: 2 },
    ],
    by_folder: [
      {
        title: '工作',
        bytes: 600,
        note_count: 2,
        attachment_count: 3,
        bytes_by_type: [
          { kind: 'text', bytes: 100, count: 2 },
          { kind: 'image', bytes: 400, count: 1 },
          { kind: 'video', bytes: 100, count: 1 },
          { kind: 'file', bytes: 0, count: 0 },
        ],
      },
      {
        title: '默认',
        bytes: 400,
        note_count: 1,
        attachment_count: 1,
        bytes_by_type: [
          { kind: 'text', bytes: 100, count: 1 },
          { kind: 'image', bytes: 100, count: 0 },
          { kind: 'video', bytes: 0, count: 0 },
          { kind: 'file', bytes: 200, count: 1 },
        ],
      },
    ],
    attachment_kinds: [
      { kind: 'image', bytes: 500, count: 1 },
      { kind: 'pdf', bytes: 100, count: 1 },
      { kind: 'audio', bytes: 100, count: 1 },
    ],
    ...overrides,
  };
}

function emptyUsage(): StorageUsageDto {
  return sampleUsage({
    total_bytes: 0,
    note_bytes: 0,
    attachment_bytes: 0,
    db_bytes: 4096,
    note_count: 0,
    attachment_count: 0,
    attachment_file_count: 0,
    by_type: [
      { kind: 'text', bytes: 0, count: 0 },
      { kind: 'image', bytes: 0, count: 0 },
      { kind: 'video', bytes: 0, count: 0 },
      { kind: 'file', bytes: 0, count: 0 },
    ],
    by_folder: [],
    attachment_kinds: [],
  });
}

const LEGACY: AttachmentUsageDto = {
  total_bytes: 2048,
  total_count: 2,
  kinds: [{ kind: 'image', bytes: 2048, count: 2 }],
  top_notes: [],
};

function fakeApi(overrides: Partial<SettingsApi> = {}) {
  const api = {
    storageUsage: vi.fn().mockResolvedValue(sampleUsage()),
    attachmentUsage: vi.fn().mockResolvedValue(LEGACY),
    openVaultFolder: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return api as unknown as SettingsApi & typeof api;
}

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
});

function mount(api: SettingsApi, props: { vaultPath?: string; dbPath?: string | null } = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(StorageSettingsSection, {
        api,
        vaultPath: props.vaultPath === undefined ? CANONICAL_PATH : props.vaultPath,
        dbPath: props.dbPath === undefined ? 'C:\\Users\\alice\\vault\\.znotes\\index.db' : props.dbPath,
      }),
    ),
  );
  mounted.push({
    target,
    destroy: () => {
      root.unmount();
      target.remove();
    },
  });
  return target;
}

async function waitFor(fn: () => void): Promise<void> {
  await vi.waitFor(fn);
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error('no button labelled ' + text);
  return found;
}

describe('StorageSettingsSection', () => {
  it('shows the normalized path, summary tiles and the type / folder / detail charts', async () => {
    const api = fakeApi();
    const target = mount(api);
    await waitFor(() => {
      expect(target.querySelector('[data-testid="storage-summary"]')).not.toBeNull();
    });
    expect(api.storageUsage).toHaveBeenCalledWith('C:\\Users\\alice\\vault\\.znotes\\index.db');

    const path = target.querySelector('[data-testid="storage-path"]');
    expect(path?.textContent).toBe(DISPLAY_PATH);
    expect(path?.textContent).not.toContain('\\\\?\\');
    expect(path?.getAttribute('title')).toBe(DISPLAY_PATH);

    expect(target.querySelector('[data-testid="storage-summary-total"]')?.textContent).toContain('1000 B');
    expect(target.querySelector('[data-testid="storage-summary-notes"]')?.textContent).toContain('3');
    expect(target.querySelector('[data-testid="storage-summary-attachments"]')?.textContent).toContain('4');
    expect(target.querySelector('[data-testid="storage-summary-attachments"]')?.textContent).toContain('3 个文件');
    expect(target.querySelector('[data-testid="storage-summary-db"]')?.textContent).toContain('4.0 KB');

    const textRow = target.querySelector('[data-testid="storage-type-text"]')?.textContent ?? '';
    expect(textRow).toContain('文本');
    expect(textRow).toContain('200 B');
    expect(textRow).toContain('20%');
    expect(textRow).toContain('3 篇笔记');
    const imageRow = target.querySelector('[data-testid="storage-type-image"]')?.textContent ?? '';
    expect(imageRow).toContain('图片');
    expect(imageRow).toContain('500 B');
    expect(imageRow).toContain('50%');
    expect(imageRow).toContain('1 个附件');

    const donut = target.querySelector('[data-testid="storage-donut"]');
    expect(donut?.getAttribute('aria-label')).toContain('文本 200 B（20%）');
    expect(target.querySelectorAll('.storage-donut-segment')).toHaveLength(4);
    expect(target.querySelector('[data-testid="storage-donut-segment-image"]')).not.toBeNull();

    const folderRows = Array.from(target.querySelectorAll('[data-testid="storage-folder-row"]'));
    expect(folderRows.map((row) => row.getAttribute('data-folder'))).toEqual(['工作', '默认']);
    expect(folderRows[0].textContent).toContain('工作');
    expect(folderRows[0].textContent).toContain('600 B');
    expect(folderRows[0].textContent).toContain('60%');
    expect(folderRows[0].textContent).toContain('2 篇笔记');
    expect(folderRows[0].textContent).toContain('3 个附件');
    expect(folderRows[0].querySelectorAll('.storage-folder-seg')).toHaveLength(3);
    expect(folderRows[0].querySelector<HTMLElement>('.storage-folder-bar')?.style.width).toBe('100%');

    expect(target.querySelector('[data-testid="storage-detail-note-text"]')?.textContent).toContain('笔记正文');
    expect(target.querySelector('[data-testid="storage-detail-kind-pdf"]')?.textContent).toContain('PDF');
    expect(target.querySelector('[data-testid="storage-detail-kind-audio"]')?.textContent).toContain('音频');
    expect(target.querySelector('[data-testid="storage-detail-card"]')?.textContent).toContain('数据库文件');
  });

  it('copies the normalized path and opens the vault folder with the raw path', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const api = fakeApi();
    const target = mount(api);
    await waitFor(() => {
      expect(target.querySelector('[data-testid="storage-copy-path"]')).not.toBeNull();
    });
    const copy = target.querySelector<HTMLButtonElement>('[data-testid="storage-copy-path"]')!;
    flushSync(() => copy.click());
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(DISPLAY_PATH));
    await waitFor(() => expect(copy.textContent).toContain('已复制'));

    flushSync(() => buttonByText(target, '在文件夹中打开').click());
    await waitFor(() => expect(api.openVaultFolder).toHaveBeenCalledWith(CANONICAL_PATH));
  });

  it('shows empty chart states for an empty vault', async () => {
    const api = fakeApi({ storageUsage: vi.fn().mockResolvedValue(emptyUsage()) });
    const target = mount(api);
    await waitFor(() => {
      expect(target.querySelector('[data-testid="storage-type-empty"]')).not.toBeNull();
    });
    expect(target.querySelector('[data-testid="storage-type-empty"]')?.textContent).toBe('暂无占用数据');
    expect(target.querySelector('[data-testid="storage-detail-empty"]')).not.toBeNull();
    expect(target.querySelector('[data-testid="storage-folder-empty"]')?.textContent).toContain('还没有根目录文件夹');
    expect(target.querySelector('[data-testid="storage-summary-total"]')?.textContent).toContain('0 B');
    expect(target.querySelectorAll('.storage-donut-segment')).toHaveLength(0);
    expect(target.querySelector('[data-testid="storage-path"]')?.textContent).toBe(DISPLAY_PATH);
  });

  it('shows an error with retry and recovers on the next attempt', async () => {
    const storageUsage = vi
      .fn()
      .mockRejectedValueOnce(new Error('数据库被占用'))
      .mockResolvedValue(sampleUsage());
    const api = fakeApi({ storageUsage });
    const target = mount(api);
    await waitFor(() => {
      expect(target.querySelector('[data-testid="storage-error"]')?.textContent).toContain('数据库被占用');
    });
    expect(target.querySelector('[data-testid="storage-summary"]')).toBeNull();
    flushSync(() => buttonByText(target, '重试').click());
    await waitFor(() => {
      expect(target.querySelector('[data-testid="storage-summary"]')).not.toBeNull();
    });
    expect(storageUsage).toHaveBeenCalledTimes(2);
    expect(target.querySelector('[data-testid="storage-error"]')).toBeNull();
  });

  it('falls back to the legacy attachment usage payload when storageUsage is unavailable', async () => {
    const api = fakeApi({ storageUsage: undefined });
    const target = mount(api);
    await waitFor(() => {
      expect(target.querySelector('[data-testid="storage-summary"]')).not.toBeNull();
    });
    expect(api.attachmentUsage).toHaveBeenCalledWith('C:\\Users\\alice\\vault\\.znotes\\index.db');
    expect(target.querySelector('[data-testid="storage-summary-total"]')?.textContent).toContain('2.0 KB');
    expect(target.querySelector('[data-testid="storage-summary-attachments"]')?.textContent).toContain('2');
    expect(target.querySelector('[data-testid="storage-folder-empty"]')).not.toBeNull();
    expect(target.querySelector('[data-testid="storage-type-image"]')?.textContent).toContain('2.0 KB');
  });

  it('shows the no-vault state and disables actions without a vault or database', async () => {
    const api = fakeApi();
    const target = mount(api, { vaultPath: '', dbPath: null });
    await waitFor(() => {
      expect(target.querySelector('[data-testid="storage-no-vault"]')).not.toBeNull();
    });
    expect(target.querySelector('[data-testid="storage-path"]')?.textContent).toBe('尚未打开笔记库');
    expect(target.querySelector<HTMLButtonElement>('[data-testid="storage-open-folder"]')?.disabled).toBe(true);
    expect(target.querySelector<HTMLButtonElement>('[data-testid="storage-refresh"]')?.disabled).toBe(true);
    expect(target.querySelector<HTMLButtonElement>('[data-testid="storage-copy-path"]')?.disabled).toBe(true);
    expect(api.storageUsage).not.toHaveBeenCalled();
  });

  it('refreshes on demand and keeps the loading label while in flight', async () => {
    let resolveSecond: ((value: StorageUsageDto) => void) | null = null;
    const storageUsage = vi
      .fn()
      .mockResolvedValueOnce(sampleUsage())
      .mockImplementationOnce(() => new Promise<StorageUsageDto>((resolve) => { resolveSecond = resolve; }));
    const api = fakeApi({ storageUsage });
    const target = mount(api);
    await waitFor(() => {
      expect(target.querySelector('[data-testid="storage-summary"]')).not.toBeNull();
    });
    flushSync(() => target.querySelector<HTMLButtonElement>('[data-testid="storage-refresh"]')!.click());
    await waitFor(() => {
      expect(target.querySelector<HTMLButtonElement>('[data-testid="storage-refresh"]')?.textContent).toContain('统计中');
    });
    flushSync(() => resolveSecond?.(sampleUsage({ total_bytes: 2048 })));
    await waitFor(() => {
      expect(target.querySelector('[data-testid="storage-summary-total"]')?.textContent).toContain('2.0 KB');
    });
    expect(storageUsage).toHaveBeenCalledTimes(2);
  });

  it('refetches when the settings tab becomes active again (attachments added in another tab)', async () => {
    const storageUsage = vi
      .fn()
      .mockResolvedValueOnce(sampleUsage({ attachment_count: 0, attachment_bytes: 0 }))
      .mockResolvedValueOnce(sampleUsage({ attachment_count: 4, attachment_bytes: 800 }));
    const api = fakeApi({ storageUsage });
    const target = document.createElement('div');
    document.body.appendChild(target);
    const root = createRoot(target);
    const render = (active: boolean) => {
      flushSync(() =>
        root.render(
          createElement(StorageSettingsSection, {
            api,
            vaultPath: CANONICAL_PATH,
            dbPath: 'C:\Users\alice\vault\.znotes\index.db',
            active,
          }),
        ),
      );
    };
    mounted.push({
      target,
      destroy: () => {
        root.unmount();
        target.remove();
      },
    });

    // Hidden settings tab (stayed mounted while the user edited notes): no
    // fetch and no stale summary shown.
    render(false);
    expect(storageUsage).not.toHaveBeenCalled();
    expect(target.querySelector('[data-testid="storage-summary"]')).toBeNull();

    // Visible: fetches once.
    render(true);
    await waitFor(() => {
      expect(target.querySelector('[data-testid="storage-summary-attachments"]')?.textContent).toContain('0');
    });
    expect(storageUsage).toHaveBeenCalledTimes(1);

    // Leave to another tab (hidden), then return: refetches and shows the
    // newly added attachment usage.
    render(false);
    render(true);
    await waitFor(() => {
      expect(target.querySelector('[data-testid="storage-summary-attachments"]')?.textContent).toContain('4');
    });
    expect(storageUsage).toHaveBeenCalledTimes(2);
  });
});
