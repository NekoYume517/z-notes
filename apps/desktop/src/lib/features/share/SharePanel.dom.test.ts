/**
 * Share panel integration (N38).
 *
 * Mounts the real `SharePanel.svelte` over a fake `ShareApi` and drives it with
 * DOM events: generate + copy a link, change permission/expiry in place, and
 * revoke through the two-step confirmation. The server's own enforcement is
 * covered by the Rust tests; this file pins the UI-to-API wiring and the
 * one-time-copy behaviour.
 */
// Vitest resolves bare `svelte` through its server entry, where lifecycle
// hooks and `mount` are unavailable. Point the component's own `svelte` import
// at the client runtime so it mounts for real in jsdom.
vi.mock('svelte', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../../node_modules/svelte/src/index-client.js');
});
// The compiler prepends this side-effect import; its server entry is a no-op,
// so point it at the client one that installs the DOM operations.
vi.mock('svelte/internal/init-operations', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../../node_modules/svelte/src/internal/init-operations.js');
});

// @ts-expect-error -- file-path import of the package's client entry
import { flushSync, mount, unmount } from '../../../../node_modules/svelte/src/index-client.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ShareButton from './ShareButton.svelte';
import SharePanel from './SharePanel.svelte';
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

afterEach(() => {
  while (mounted.length > 0) {
    mounted.pop()?.destroy();
  }
});

async function mountPanel(overrides: Record<string, unknown> = {}): Promise<Harness> {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(SharePanel as never, {
    target,
    props: {
      docId: DOC_ID,
      noteTitle: '测试笔记',
      api,
      serverUrl: 'ws://127.0.0.1:8787',
      now: () => NOW,
      clipboard,
      ...overrides,
    } as never,
  });
  flushSync();
  const harness: Harness = {
    target,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  await vi.waitFor(() => {
    expect(target.querySelector('select[aria-label="修改权限"]')).not.toBeNull();
  });
  return harness;
}

async function mountButton(overrides: Record<string, unknown> = {}): Promise<Harness> {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(ShareButton as never, {
    target,
    props: {
      docId: DOC_ID,
      noteTitle: '测试笔记',
      api,
      serverUrl: 'ws://127.0.0.1:8787',
      now: () => NOW,
      clipboard,
      ...overrides,
    } as never,
  });
  flushSync();
  const harness: Harness = {
    target,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error(`no button labelled ${text}`);
  return found;
}

function selectByLabel(target: HTMLElement, label: string): HTMLSelectElement {
  const found = target.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  if (!found) throw new Error(`no select labelled ${label}`);
  return found;
}

function choose(select: HTMLSelectElement, value: string): void {
  flushSync(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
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
      expect(target.textContent).toContain('链接已复制');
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
      expect(target.textContent).toContain('管理员令牌无效');
    });
    // The select snaps back to the still-authoritative permission.
    expect(selectByLabel(target, '修改权限').value).toBe('read');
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
      expect(target.textContent).toContain('链接已复制');
    });
  });

  it('switches an existing link to editable from the panel opened by the entry', async () => {
    const { target } = await mountButton();

    flushSync(() => buttonByText(target, '分享').click());
    await vi.waitFor(() => {
      expect(target.querySelector('select[aria-label="修改权限"]')).not.toBeNull();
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