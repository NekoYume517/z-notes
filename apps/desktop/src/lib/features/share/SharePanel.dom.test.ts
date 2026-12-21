import { showToast } from '../../components/toast';
import { createElement, type ElementType } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SharePanel, { ShareButton } from './SharePanel';
import { buildSnapshotLink, type IssuedShare, type ShareSummary } from './shareModel';

const NOW = 1_700_000_000;
const TOKEN = `zs1.${'a'.repeat(32)}.${'b'.repeat(64)}`;
const DOC_ID = 'note-7';

const existing: ShareSummary = {
  share_id: 'c'.repeat(32),
  doc_id: DOC_ID,
  permission: 'read',
  expires_at: null,
  revoked: false,
  created_at: NOW - 60,
};

const issued: IssuedShare = {
  share_id: 'd'.repeat(32),
  doc_id: DOC_ID,
  permission: 'read',
  expires_at: NOW + 86_400,
  created_at: NOW,
  token: TOKEN,
};

const api = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  revoke: vi.fn(),
}));

const clipboard = {
  writeText: vi.fn(),
};

interface Harness {
  target: HTMLElement;
  destroy: () => void;
}

const mounted: Harness[] = [];

beforeEach(() => {
  for (const spy of Object.values(api)) spy.mockReset();
  clipboard.writeText.mockReset();
  clipboard.writeText.mockResolvedValue(undefined);
  api.list.mockResolvedValue([existing]);
  api.create.mockResolvedValue(issued);
  api.update.mockImplementation(async (_id: string, update: Record<string, unknown>) => ({
    ...existing,
    ...(update.permission ? { permission: update.permission } : {}),
    ...(update.expiresInSecs ? { expires_at: NOW + Number(update.expiresInSecs) } : {}),
    ...(update.neverExpires ? { expires_at: null } : {}),
  }));
  api.revoke.mockResolvedValue(undefined);
});

vi.mock('../../components/toast', () => ({ showToast: vi.fn() }));

afterEach(() => {
  vi.mocked(showToast).mockClear();
  while (mounted.length > 0) {
    mounted.pop()?.destroy();
  }
});

function renderShare(Component: ElementType, overrides: Record<string, unknown>): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() => root.render(createElement(Component, {
    docId: DOC_ID, noteTitle: '测试笔记', api, serverUrl: 'ws://127.0.0.1:8787',
    now: () => NOW, clipboard, ...overrides,
  })));
  const harness = { target, destroy: () => { root.unmount(); target.remove(); } };
  mounted.push(harness);
  return harness;
}

async function mountPanel(overrides: Record<string, unknown> = {}) {
  const harness = renderShare(SharePanel, overrides);
  await vi.waitFor(() => expect(harness.target.querySelector('[role="combobox"][aria-label="修改权限"]')).not.toBeNull());
  return harness;
}

function mountButton(overrides: Record<string, unknown> = {}) {
  return renderShare(ShareButton, overrides);
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error(`no button labelled ${text}`);
  return found;
}

function selectByLabel(target: HTMLElement, label: string): HTMLButtonElement {
  const found = target.querySelector<HTMLButtonElement>(
    `[role="combobox"][aria-label="${label}"]`,
  );
  if (!found) throw new Error(`no select labelled ${label}`);
  return found;
}

function choose(trigger: HTMLButtonElement, value: string): void {
  flushSync(() => trigger.click());
  const list = document.querySelector<HTMLElement>('.znote-select-panel[role="listbox"]');
  if (!list) throw new Error('select did not open');
  const option = list.querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`);
  if (!option) throw new Error(`no option ${value}`);
  flushSync(() => option.click());
}

describe('SharePanel', () => {
  it('generates a link, copies it once and refreshes the list', async () => {
    const { target } = await mountPanel();

    flushSync(() => buttonByText(target, '生成链接').click());
    await vi.waitFor(() => {
      expect(api.create).toHaveBeenCalledWith({
        docId: DOC_ID,
        permission: 'read',
        expiresInSecs: 86_400,
      });
    });

    const expectedLink = buildSnapshotLink('ws://127.0.0.1:8787', TOKEN);
    await vi.waitFor(() => {
      const input = target.querySelector<HTMLInputElement>('input.share-link');
      expect(input?.value).toBe(expectedLink);
    });
    expect(api.list).toHaveBeenCalledTimes(2);

    flushSync(() => buttonByText(target, '复制链接').click());
    await vi.waitFor(() => {
      expect(clipboard.writeText).toHaveBeenCalledWith(expectedLink);
    });
    // The displayed link and the clipboard text are the same characters.
    expect(target.querySelector<HTMLInputElement>('input.share-link')?.value).toBe(
      clipboard.writeText.mock.calls[0][0],
    );
    // A plain-language instruction sits next to the link.
    expect(target.textContent).toContain('在 Z-Notes 或浏览器中打开');
    await vi.waitFor(() => {
      expect(showToast).toHaveBeenCalledWith('链接已复制', 'success');
      expect(target.textContent).not.toContain('链接已复制');
    });
    // The masked token is displayed, the secret is not.
    expect(target.textContent).not.toContain(TOKEN);
    expect(target.textContent).toContain(`zs1.${'a'.repeat(8)}…`);
  });

  it('changes a live link to writable and shortens its expiry in place', async () => {
    const { target } = await mountPanel();

    choose(selectByLabel(target, '修改权限'), 'write');
    await vi.waitFor(() => {
      expect(api.update).toHaveBeenCalledWith(existing.share_id, { permission: 'write' });
    });
    await vi.waitFor(() => {
      expect(target.textContent).toContain('可编辑');
    });

    api.update.mockResolvedValueOnce({
      ...existing,
      permission: 'write',
      expires_at: NOW + 3_600,
    });
    await vi.waitFor(() => expect(selectByLabel(target, '修改有效期').disabled).toBe(false));
    choose(selectByLabel(target, '修改有效期'), '0');
    await vi.waitFor(() => {
      expect(api.update).toHaveBeenCalledWith(existing.share_id, { expiresInSecs: 3_600 });
    });
    await vi.waitFor(() => {
      expect(target.textContent).toContain('1 小时后过期');
    });
  });

  it('revokes only after the inline confirmation and refreshes', async () => {
    const { target } = await mountPanel();

    flushSync(() => buttonByText(target, '撤销').click());
    expect(target.textContent).toContain('确认撤销');
    expect(api.revoke).not.toHaveBeenCalled();

    api.list.mockResolvedValueOnce([{ ...existing, revoked: true }]);
    flushSync(() => buttonByText(target, '确认撤销').click());
    await vi.waitFor(() => {
      expect(api.revoke).toHaveBeenCalledWith(existing.share_id);
    });
    await vi.waitFor(() => {
      expect(target.textContent).toContain('已撤销');
    });
  });

  it('shows an actionable message when the API rejects a change', async () => {
    const { target } = await mountPanel();
    api.update.mockRejectedValueOnce(new Error('管理员令牌无效'));

    choose(selectByLabel(target, '修改权限'), 'write');
    await vi.waitFor(() => {
      expect(showToast).toHaveBeenCalledWith('管理员令牌无效', 'error');
      expect(target.textContent).not.toContain('管理员令牌无效');
    });
    // The select snaps back to the still-authoritative permission.
    expect(
      selectByLabel(target, '修改权限').querySelector('.znote-select-value')?.textContent,
    ).toBe('只读');
  });

  it('renders the polished modal structure: header + close, permission cards, link card and rows', async () => {
    const onclose = vi.fn();
    const { target } = await mountPanel({ onclose });

    expect(target.querySelector('.share-panel-head h2')?.textContent).toBe('分享「测试笔记」');
    const close = target.querySelector<HTMLButtonElement>('button.share-close');
    expect(close?.getAttribute('aria-label')).toBe('关闭分享');
    flushSync(() => close!.click());
    expect(onclose).toHaveBeenCalledTimes(1);

    expect(target.querySelectorAll('.share-permissions .share-permission-option')).toHaveLength(2);
    expect(target.querySelectorAll('.share-permissions input[type="radio"]')).toHaveLength(2);
    expect(target.querySelector('.share-issue-row button.issue-link')?.textContent).toBe('生成链接');
    expect(target.querySelector('.share-list-head strong')?.textContent).toBe('这篇笔记的链接');

    const row = target.querySelector('.share-row');
    expect(row?.getAttribute('data-status')).toBe('active');
    expect(row?.querySelector('.share-row-head .share-row-title')?.textContent).toContain('有效');
    expect(row?.querySelector('.share-row-actions button.danger')?.textContent).toBe('撤销');

    flushSync(() => buttonByText(target, '生成链接').click());
    await vi.waitFor(() => {
      expect(target.querySelector('.share-result-card input.share-link')).not.toBeNull();
    });
    const card = target.querySelector('.share-result-card')!;
    expect(card.querySelector('.share-result-label')?.textContent).toBe('链接仅显示一次，请立即复制');
    expect(card.querySelector('.share-result-foot button.primary')?.textContent).toBe('复制链接');
    expect(card.querySelector('.share-result-foot code')?.textContent).toBe(`zs1.${'a'.repeat(8)}…`);
  });
});

/* --------------------------------------------------------------------------
 * N94 — publish the note before creating a share
 * ---------------------------------------------------------------------- */

describe('SharePanel (N94 publish-before-share)', () => {
  it('pushes the note to the server before POSTing the share', async () => {
    const order: string[] = [];
    const ensurePublished = vi.fn(async (docId: string) => {
      order.push(`publish:${docId}`);
      return { outcome: 'pushed' as const, doc_id: docId, message: '' };
    });
    api.create.mockImplementation(async () => {
      order.push('create');
      return issued;
    });

    const { target } = await mountPanel({ ensurePublished });

    flushSync(() => buttonByText(target, '生成链接').click());
    await vi.waitFor(() => {
      expect(api.create).toHaveBeenCalledTimes(1);
    });
    expect(ensurePublished).toHaveBeenCalledWith(DOC_ID);
    // Publishing must complete before the share is minted.
    expect(order).toEqual([`publish:${DOC_ID}`, 'create']);
    // The link and its copy affordance behave exactly as before.
    const expectedLink = buildSnapshotLink('ws://127.0.0.1:8787', TOKEN);
    await vi.waitFor(() => {
      expect(target.querySelector<HTMLInputElement>('input.share-link')?.value).toBe(expectedLink);
    });
  });

  it('does not POST a share while the note is not synced, and retries', async () => {
    const ensurePublished = vi
      .fn()
      .mockResolvedValueOnce({
        outcome: 'not_synced' as const,
        doc_id: DOC_ID,
        message: '这篇笔记还没有同步到服务器，连接同步后再试',
      })
      .mockResolvedValueOnce({ outcome: 'pushed' as const, doc_id: DOC_ID, message: '' });
    const retrySync = vi.fn(async () => undefined);

    const { target } = await mountPanel({ ensurePublished, retrySync });

    flushSync(() => buttonByText(target, '生成链接').click());
    await vi.waitFor(() => {
      expect(target.textContent).toContain('这篇笔记还没有同步到服务器，连接同步后再试');
    });
    // Critically, no share was requested, so the server's raw
    // "document not found" can never reach the user.
    expect(api.create).not.toHaveBeenCalled();

    flushSync(() => buttonByText(target, '重试').click());
    await vi.waitFor(() => {
      expect(api.create).toHaveBeenCalledTimes(1);
    });
    expect(retrySync).toHaveBeenCalledTimes(1);
    expect(ensurePublished).toHaveBeenCalledTimes(2);
  });

  it('shows the human message when publishing throws, never the raw server error', async () => {
    const ensurePublished = vi.fn(async () => {
      throw new Error('document not found');
    });
    const { target } = await mountPanel({ ensurePublished });

    flushSync(() => buttonByText(target, '生成链接').click());
    await vi.waitFor(() => {
      expect(target.querySelector('.share-publish-blocked')).not.toBeNull();
    });
    expect(api.create).not.toHaveBeenCalled();
    // The retry affordance is offered so the user can act.
    expect(buttonByText(target, '重试')).toBeTruthy();
  });
});

/* --------------------------------------------------------------------------
 * N85 — the toolbar entry the shell mounts next to the note actions
 * ---------------------------------------------------------------------- */

describe('ShareButton (shell entry)', () => {
  it('opens the panel from the toolbar and copies an http link', async () => {
    const { target } = await mountButton();

    flushSync(() => buttonByText(target, '分享').click());
    await vi.waitFor(() => {
      expect(target.querySelector('[aria-label="分享笔记"]')).not.toBeNull();
    });

    flushSync(() => buttonByText(target, '生成链接').click());
    await vi.waitFor(() => {
      expect(api.create).toHaveBeenCalledWith({
        docId: DOC_ID,
        permission: 'read',
        expiresInSecs: 86_400,
      });
    });

    const expectedLink = buildSnapshotLink('ws://127.0.0.1:8787', TOKEN);
    // The one-click copy must be an http(s) URL the recipient can open, never
    // a ws(s) address or the WebSocket upgrade endpoint.
    expect(expectedLink.startsWith('http://')).toBe(true);
    expect(new URL(expectedLink).pathname).toBe('/share');
    expect(expectedLink).not.toContain('/sync');
    await vi.waitFor(() => {
      const input = target.querySelector<HTMLInputElement>('input.share-link');
      expect(input?.value).toBe(expectedLink);
    });

    flushSync(() => buttonByText(target, '复制链接').click());
    await vi.waitFor(() => {
      expect(clipboard.writeText).toHaveBeenCalledWith(expectedLink);
    });
    // Copy and display never drift apart.
    expect(target.querySelector<HTMLInputElement>('input.share-link')?.value).toBe(
      clipboard.writeText.mock.calls[0][0],
    );
    await vi.waitFor(() => {
      expect(showToast).toHaveBeenCalledWith('链接已复制', 'success');
      expect(target.textContent).not.toContain('链接已复制');
    });
  });

  it('switches an existing link to editable from the panel opened by the entry', async () => {
    const { target } = await mountButton();

    flushSync(() => buttonByText(target, '分享').click());
    await vi.waitFor(() => {
      expect(target.querySelector('[role="combobox"][aria-label="修改权限"]')).not.toBeNull();
    });

    choose(selectByLabel(target, '修改权限'), 'write');
    await vi.waitFor(() => {
      expect(api.update).toHaveBeenCalledWith(existing.share_id, { permission: 'write' });
    });
    await vi.waitFor(() => {
      expect(target.textContent).toContain('可编辑');
    });
  });

  it('explains why sharing is unavailable rather than opening an empty panel', async () => {
    const { target } = await mountButton({
      disabled: true,
      disabledReason: '先连接同步服务器才能分享',
    });

    flushSync(() => buttonByText(target, '分享').click());
    expect(target.querySelector('[aria-label="分享笔记"]')).toBeNull();
    expect(target.textContent).toContain('先连接同步服务器才能分享');
    expect(buttonByText(target, '分享').getAttribute('aria-disabled')).toBe('true');
  });
});

/* --------------------------------------------------------------------------
 * Whole-vault mode: the server assigns its own `note-<id>` document ids
 * ---------------------------------------------------------------------- */

describe('SharePanel (whole-vault server doc id)', () => {
  const SERVER_DOC = 'note-122';
  const serverRow: ShareSummary = {
    ...existing,
    share_id: 'f'.repeat(32),
    doc_id: SERVER_DOC,
  };
  const otherRow: ShareSummary = {
    ...existing,
    share_id: 'e'.repeat(32),
    doc_id: 'note-999',
  };

  it('filters rows by the resolved server doc id and creates with the published doc id', async () => {
    api.list.mockResolvedValue([otherRow, serverRow]);
    const resolveDocId = vi.fn(async (id: string) => (id === DOC_ID ? SERVER_DOC : null));
    const ensurePublished = vi.fn(async () => ({
      outcome: 'already_published' as const,
      doc_id: 'note-123',
      message: '',
    }));
    const { target } = await mountPanel({ resolveDocId, ensurePublished });

    await vi.waitFor(() => expect(resolveDocId).toHaveBeenCalledWith(DOC_ID));
    await vi.waitFor(() => {
      expect(target.querySelectorAll('.share-row')).toHaveLength(1);
    });

    flushSync(() => buttonByText(target, '生成链接').click());
    await vi.waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(ensurePublished).toHaveBeenCalledWith(SERVER_DOC);
    expect(api.create).toHaveBeenCalledWith({
      docId: 'note-123',
      permission: 'read',
      expiresInSecs: 86_400,
    });
  });

  it('uses the doc id returned by ensurePublished when creating the share', async () => {
    const ensurePublished = vi.fn(async () => ({
      outcome: 'pushed' as const,
      doc_id: 'note-55',
      message: '',
    }));
    const { target } = await mountPanel({ ensurePublished });

    flushSync(() => buttonByText(target, '生成链接').click());
    await vi.waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(ensurePublished).toHaveBeenCalledWith(DOC_ID);
    expect(api.create).toHaveBeenCalledWith({
      docId: 'note-55',
      permission: 'read',
      expiresInSecs: 86_400,
    });
  });

  it('falls back to the original doc id when resolving fails or returns null', async () => {
    const resolveDocId = vi.fn(async () => {
      throw new Error('offline');
    });
    const ensurePublished = vi.fn(async (id: string) => ({
      outcome: 'already_published' as const,
      doc_id: id,
      message: '',
    }));
    const { target } = await mountPanel({ resolveDocId, ensurePublished });

    await vi.waitFor(() => expect(resolveDocId).toHaveBeenCalledWith(DOC_ID));
    await vi.waitFor(() => expect(target.querySelectorAll('.share-row')).toHaveLength(1));

    flushSync(() => buttonByText(target, '生成链接').click());
    await vi.waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(ensurePublished).toHaveBeenCalledWith(DOC_ID);
    expect(api.create).toHaveBeenCalledWith({
      docId: DOC_ID,
      permission: 'read',
      expiresInSecs: 86_400,
    });
  });

  it('falls back to the original doc id when the resolver returns null', async () => {
    const resolveDocId = vi.fn(async () => null);
    const { target } = await mountPanel({ resolveDocId });

    await vi.waitFor(() => expect(resolveDocId).toHaveBeenCalledWith(DOC_ID));
    await vi.waitFor(() => expect(target.querySelectorAll('.share-row')).toHaveLength(1));

    flushSync(() => buttonByText(target, '生成链接').click());
    await vi.waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(api.create).toHaveBeenCalledWith({
      docId: DOC_ID,
      permission: 'read',
      expiresInSecs: 86_400,
    });
  });
});
