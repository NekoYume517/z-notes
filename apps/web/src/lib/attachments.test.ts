import { beforeEach, describe, expect, it } from 'vitest';

import { clearSession, saveSession, type Session } from './auth';
import { configureBridge, invoke } from './bridge';
import { MemoryCache } from './cache';
import {
  attachmentNameFromHref,
  createAccountAssetResolver,
  createShareAssetResolver,
} from '../../../desktop/src/lib/features/sync/attachmentUrl';
import { resolveAssetSrc } from '../../../desktop/src/lib/features/editor/nodeviews/assets';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'user-1',
  email: 'u@example.com',
  deviceId: 'web-device',
  serverUrl: 'http://127.0.0.1:8787',
  issuedAt: Date.now(),
};

beforeEach(() => {
  clearSession();
  configureBridge({ cache: new MemoryCache() });
});

describe('web attachment URL resolution', () => {
  it('resolves assets/<name> through the account attachment endpoint', () => {
    const resolve = createAccountAssetResolver(SESSION.serverUrl, SESSION.access);
    // The editor node views pass stored hrefs through resolveAssetSrc (which
    // strips the width fragment before calling the resolver).
    const src = resolveAssetSrc(resolve, 'assets/photo-1a2b3c4d.png#znotes-w=360');
    expect(src).toBe(
      'http://127.0.0.1:8787/api/vault/attachments/photo-1a2b3c4d.png?token=za1.access',
    );
    const attachment = resolveAssetSrc(resolve, 'assets/report-9f8e.pdf');
    expect(attachment).toBe(
      'http://127.0.0.1:8787/api/vault/attachments/report-9f8e.pdf?token=za1.access',
    );
  });

  it('resolves assets/<name> through the share attachment endpoint', () => {
    const resolve = createShareAssetResolver('http://127.0.0.1:8787', 'zs1.share-token');
    expect(resolveAssetSrc(resolve, 'assets/pic.png')).toBe(
      'http://127.0.0.1:8787/api/web/share/attachment/pic.png?token=zs1.share-token',
    );
  });

  it('leaves external image URLs alone and marks traversal references missing', () => {
    const resolve = createAccountAssetResolver(SESSION.serverUrl, SESSION.access);
    expect(resolveAssetSrc(resolve, 'https://cdn.example.com/a.png')).toBe(
      'https://cdn.example.com/a.png',
    );
    expect(resolveAssetSrc(resolve, '../outside.png')).toBeNull();
    expect(attachmentNameFromHref('assets/中文 名称.pdf')).toBe('中文 名称.pdf');
  });
});

describe('attachment_server_info bridge command', () => {
  it('returns the signed-in session server origin and access token', async () => {
    saveSession({ ...SESSION });
    const info = await invoke<{ baseUrl: string; token: string } | null>(
      'attachment_server_info',
      {},
    );
    expect(info).toEqual({ baseUrl: 'http://127.0.0.1:8787', token: 'za1.access' });
  });

  it('returns null when signed out', async () => {
    const info = await invoke<unknown>('attachment_server_info', {});
    expect(info).toBeNull();
  });

  it('rotates an aging access token before returning it', async () => {
    saveSession({ ...SESSION, issuedAt: Date.now() - 13 * 60 * 1000 });
    let refreshCalls = 0;
    configureBridge({
      cache: new MemoryCache(),
      fetchImpl: async (url) => {
        refreshCalls += 1;
        expect(url).toBe('http://127.0.0.1:8787/api/auth/refresh');
        return new Response(
          JSON.stringify({
            access_token: 'za1.fresh',
            refresh_token: 'zr1.fresh',
            user_id: 'user-1',
            device_id: 'web-device',
            expires_in: 900,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const info = await invoke<{ baseUrl: string; token: string } | null>(
      'attachment_server_info',
      {},
    );
    expect(refreshCalls).toBe(1);
    expect(info).toEqual({ baseUrl: 'http://127.0.0.1:8787', token: 'za1.fresh' });
  });
});
