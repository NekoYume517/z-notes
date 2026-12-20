import { showToast } from '../../components/toast';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SharePanel, { ShareButton } from './SharePanel';
import { TempShareApiError, type TempShareMapping } from './tempShare';

const NOW = 1_700_000_000;
const OWNER_TOKEN = `zt1.${'a'.repeat(64)}`;
const SHARE_URL = 'http://127.0.0.1:8787/share?token=zs1.abc.def';

const mapping: TempShareMapping = {
  note_id: 7,
  server_url: 'ws://127.0.0.1:8787',
  doc_id: 'temp-0123456789abcdef',
  share_id: 'b'.repeat(32),
  owner_token: OWNER_TOKEN,
  share_url: SHARE_URL,
  permission: 'write',
  title: '测试笔记',
  created_at: NOW - 10,
  expires_at: NOW + 3600,
};

const clipboard = { writeText: vi.fn() };
let root: Root | null = null;
let target: HTMLElement | null = null;

vi.mock('../../components/toast', () => ({ showToast: vi.fn() }));

beforeEach(() => {
  clipboard.writeText.mockReset();
  clipboard.writeText.mockResolvedValue(undefined);
  vi.mocked(showToast).mockClear();
});

afterEach(() => {
  if (root) {
    flushSync(() => root?.unmount());
    root = null;
  }
  target?.remove();
  target = null;
  document.body.innerHTML = '';
});

function renderTemp(overrides: {
  mapping?: TempShareMapping | null;
  getMarkdown?: () => string;
  onCreate?: (input: unknown) => Promise<TempShareMapping>;
  onRevoke?: (m: TempShareMapping) => Promise<void>;
  onForget?: (m: TempShareMapping) => Promise<void> | void;
  serverUrl?: string;
  noteTitle?: string;
  now?: () => number;
} = {}) {
  const onCreate = vi.fn(overrides.onCreate ?? (async () => mapping));
  const onRevoke = vi.fn(overrides.onRevoke ?? (async () => undefined));
  const onForget = vi.fn(overrides.onForget ?? (async () => undefined));
  target = document.createElement('div');
  document.body.appendChild(target);
  root = createRoot(target);
  flushSync(() =>
    root!.render(
      createElement(SharePanel, {
        docId: 'note-7',
        noteTitle: overrides.noteTitle ?? '测试笔记',
        mode: 'temp',
        serverUrl: overrides.serverUrl ?? 'ws://127.0.0.1:8787',
        now: overrides.now ?? (() => NOW),
        clipboard,
        tempShare: {
          noteId: 7,
          mapping: overrides.mapping === undefined ? null : overrides.mapping,
          getMarkdown: overrides.getMarkdown ?? (() => '# 测试笔记\n\n正文'),
          onCreate,
          onRevoke,
          onForget,
        },
      }),
    ),
  );
  return { target, onCreate, onRevoke, onForget };
}

function buttonByText(text: string): HTMLButtonElement {
  const found = Array.from(target!.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error(`no button labelled ${text}`);
  return found;
}

describe('SharePanel temporary share mode', () => {
  it('creates a temporary single-note share and shows the link + copy', async () => {
    const { target: el, onCreate } = renderTemp();
    expect(el.textContent).toContain('未登录也可以分享');
    expect(el.querySelector<HTMLInputElement>('input[aria-label="分享服务器地址"]')?.value).toBe(
      'ws://127.0.0.1:8787',
    );
    const ttlTrigger = el.querySelector<HTMLButtonElement>(
      '[role="combobox"][aria-label="临时分享有效期"]',
    );
    expect(ttlTrigger).not.toBeNull();
    flushSync(() => ttlTrigger!.click());
    expect(document.querySelectorAll('.znote-select-panel [role="option"]')).toHaveLength(3);
    flushSync(() => ttlTrigger!.click());
    // Pick "可编辑" and generate.
    const writeRadio = Array.from(el.querySelectorAll<HTMLInputElement>('input[type="radio"]')).find(
      (radio) => radio.parentElement?.textContent?.includes('可编辑'),
    )!;
    flushSync(() => writeRadio.click());
    flushSync(() => buttonByText('生成临时链接').click());
    await vi.waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate).toHaveBeenCalledWith({
      noteId: 7,
      serverUrl: 'http://127.0.0.1:8787',
      permission: 'write',
      expiresInSecs: 86_400,
      title: '测试笔记',
      markdown: '# 测试笔记\n\n正文',
    });
    await vi.waitFor(() =>
      expect(el.querySelector<HTMLInputElement>('input[aria-label="临时分享链接"]')?.value).toBe(SHARE_URL),
    );
    // The owner token is never rendered in the panel.
    expect(el.innerHTML).not.toContain(OWNER_TOKEN);
    expect(el.textContent).toContain('可编辑');
    flushSync(() => buttonByText('复制链接').click());
    await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith(SHARE_URL));
    expect(showToast).toHaveBeenCalledWith('链接已复制', 'success');
  });

  it('uses an edited server address and surfaces creation errors', async () => {
    const { target: el, onCreate } = renderTemp({
      onCreate: async () => {
        throw new TempShareApiError(0, 'network_error', 'offline');
      },
    });
    const input = el.querySelector<HTMLInputElement>('input[aria-label="分享服务器地址"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, 'https://notes.example.com/');
    flushSync(() => input.dispatchEvent(new Event('input', { bubbles: true })));
    flushSync(() => buttonByText('生成临时链接').click());
    await vi.waitFor(() => expect(onCreate).toHaveBeenCalled());
    expect((onCreate.mock.calls[0] as unknown[])[0]).toMatchObject({
      serverUrl: 'https://notes.example.com',
    });
    await vi.waitFor(() => expect(el.querySelector('[role="alert"]')?.textContent).toContain('无法连接分享服务器'));
    expect(showToast).toHaveBeenCalledWith('无法连接分享服务器，请检查服务器地址和网络', 'error');
  });

  it('shows the active mapping with expiry, revokes after confirmation and calls onRevoke', async () => {
    const { target: el, onRevoke } = renderTemp({ mapping });
    expect(el.querySelector<HTMLInputElement>('input[aria-label="临时分享链接"]')?.value).toBe(SHARE_URL);
    expect(el.textContent).toContain('1 小时后过期');
    expect(el.innerHTML).not.toContain(OWNER_TOKEN);
    // No create form while a share is active.
    expect(el.querySelector('button.issue-link')).toBeNull();

    flushSync(() => buttonByText('撤销分享').click());
    expect(onRevoke).not.toHaveBeenCalled();
    flushSync(() => buttonByText('确认撤销').click());
    await vi.waitFor(() => expect(onRevoke).toHaveBeenCalledWith(mapping));
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('临时分享已撤销，服务器上的临时内容已删除', 'success'));
    // After revocation the create form returns.
    await vi.waitFor(() => expect(el.querySelector('button.issue-link')).not.toBeNull());
  });

  it('shows an expired mapping and lets the user clear the record', async () => {
    const { target: el, onForget } = renderTemp({ mapping: { ...mapping, expires_at: NOW - 1 } });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('临时分享已过期');
    expect(el.querySelector('.share-alert.share-alert-warning')?.textContent).toContain('临时分享已过期');
    expect(el.querySelector<HTMLInputElement>('input[aria-label="临时分享链接"]')).toBeNull();
    expect(el.querySelector('.share-actions button')?.textContent).toBe('清除记录');
    flushSync(() => buttonByText('清除记录').click());
    await vi.waitFor(() => expect(onForget).toHaveBeenCalledWith({ ...mapping, expires_at: NOW - 1 }));
    await vi.waitFor(() => expect(el.querySelector('button.issue-link')).not.toBeNull());
  });

  it('renders the styled temporary share form and issued-link card structure', async () => {
    const { target: el } = renderTemp();
    expect(el.querySelector('.share-panel-head h2')?.textContent).toBe('分享「测试笔记」');
    expect(el.querySelectorAll('.share-intro small')).toHaveLength(2);
    expect(el.querySelector('.share-field .share-input')?.getAttribute('aria-label')).toBe('分享服务器地址');
    expect(el.querySelectorAll('.share-fieldset .share-permission-option')).toHaveLength(2);
    expect(el.querySelector('.share-fieldset-hint')?.textContent).toContain('拿到链接的人');
    expect(el.querySelector('.share-issue-row .share-select')?.getAttribute('aria-label')).toBe('临时分享有效期');
    expect(el.querySelector('.share-issue-row button.issue-link')?.textContent).toBe('生成临时链接');

    flushSync(() => buttonByText('生成临时链接').click());
    await vi.waitFor(() => expect(el.querySelector('.share-result-card input.share-link')).not.toBeNull());
    const card = el.querySelector('.share-result-card')!;
    expect(card.querySelector('.share-result-label')?.textContent).toBe('临时分享链接');
    expect(card.querySelectorAll('.share-hint')).toHaveLength(2);
    expect(el.querySelector('.share-actions button.primary')?.textContent).toBe('复制链接');
    expect(el.querySelector('.share-actions button.danger')?.textContent).toBe('撤销分享');
  });

  it('keeps the revoke error visible and does not drop the mapping', async () => {
    const { target: el, onRevoke } = renderTemp({
      mapping,
      onRevoke: async () => {
        throw new TempShareApiError(0, 'network_error', 'offline');
      },
    });
    flushSync(() => buttonByText('撤销分享').click());
    flushSync(() => buttonByText('确认撤销').click());
    await vi.waitFor(() => expect(onRevoke).toHaveBeenCalled());
    await vi.waitFor(() => expect(el.textContent).toContain('无法连接分享服务器'));
    expect(el.querySelector<HTMLInputElement>('input[aria-label="临时分享链接"]')?.value).toBe(SHARE_URL);
  });

  it('opens the temporary panel from the share trigger when signed out', () => {
    target = document.createElement('div');
    document.body.appendChild(target);
    root = createRoot(target);
    flushSync(() =>
      root!.render(
        createElement(ShareButton, {
          docId: 'note-7',
          noteTitle: '测试笔记',
          serverUrl: 'ws://127.0.0.1:8787',
          mode: 'temp',
          accessToken: '',
          onOpenChange: () => undefined,
          tempShare: {
            noteId: 7,
            mapping: null,
            getMarkdown: () => '# 标题',
            onCreate: async () => mapping,
            onRevoke: async () => undefined,
          },
        }),
      ),
    );
    flushSync(() => buttonByText('分享').click());
    expect(target.querySelector('dialog.share-popover')).not.toBeNull();
    expect(target.textContent).toContain('未登录也可以分享');
  });
});
