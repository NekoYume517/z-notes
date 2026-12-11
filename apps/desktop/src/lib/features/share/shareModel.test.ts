/**
 * Share-link presentation rules (N38).
 *
 * These are the pure decisions the dialog trusts: what a permission means,
 * when a link is dead, how the expiry reads, and how a server address becomes
 * the link a recipient receives. None of this needs a WebView or a server.
 */

import { describe, expect, it } from 'vitest';

import {
  SHARE_TTL_OPTIONS,
  buildShareLink,
  buildSnapshotLink,
  docIdForNote,
  formatCreatedAt,
  formatExpiry,
  maskToken,
  normalizeServerBase,
  permissionHint,
  permissionLabel,
  shareStatus,
  statusLabel,
  tokenFromShareLink,
  validateAdminToken,
} from './shareModel';

const TOKEN = `zs1.${'a'.repeat(32)}.${'b'.repeat(64)}`;

describe('document ids and permissions', () => {
  it('names the sync document from a numeric note id', () => {
    expect(docIdForNote(7)).toBe('note-7');
    expect(docIdForNote(7.9)).toBe('note-7');
  });

  it('labels both permissions with the action they allow', () => {
    expect(permissionLabel('read')).toBe('只读');
    expect(permissionLabel('write')).toBe('可编辑');
    expect(permissionHint('read')).toContain('不能修改');
    expect(permissionHint('write')).toContain('编辑');
  });
});

describe('share status', () => {
  it('treats revocation as final and expiry as inclusive', () => {
    expect(shareStatus({ revoked: false, expires_at: null }, 100)).toBe('active');
    expect(shareStatus({ revoked: true, expires_at: null }, 100)).toBe('revoked');
    expect(shareStatus({ revoked: true, expires_at: 50 }, 100)).toBe('revoked');
    expect(shareStatus({ revoked: false, expires_at: 101 }, 100)).toBe('active');
    expect(shareStatus({ revoked: false, expires_at: 100 }, 100)).toBe('expired');
    expect(shareStatus({ revoked: false, expires_at: 99 }, 100)).toBe('expired');
  });

  it('labels every status', () => {
    expect(statusLabel('active')).toBe('有效');
    expect(statusLabel('expired')).toBe('已过期');
    expect(statusLabel('revoked')).toBe('已撤销');
  });
});

describe('expiry wording', () => {
  const now = 1_700_000_000;

  it('describes permanent, imminent and distant expiries', () => {
    expect(formatExpiry(null, now)).toBe('永久有效');
    expect(formatExpiry(now, now)).toBe('已过期');
    expect(formatExpiry(now + 30, now)).toBe('不到 1 分钟后过期');
    expect(formatExpiry(now + 120, now)).toBe('2 分钟后过期');
    expect(formatExpiry(now + 3_600, now)).toBe('1 小时后过期');
    expect(formatExpiry(now + 86_400 * 2, now)).toBe('2 天后过期');
  });

  it('rounds partial units up so "0 分钟" never appears', () => {
    expect(formatExpiry(now + 61, now)).toBe('2 分钟后过期');
    expect(formatExpiry(now + 3_601, now)).toBe('2 小时后过期');
  });

  it('formats creation time and tolerates missing values', () => {
    expect(formatCreatedAt(0)).toBe('—');
    expect(formatCreatedAt(Number.NaN)).toBe('—');
    expect(formatCreatedAt(now)).toMatch(/2023/);
  });
});

describe('token display', () => {
  it('masks the secret but keeps enough id to recognise a link', () => {
    const masked = maskToken(TOKEN);
    expect(masked).toBe(`zs1.${'a'.repeat(8)}…`);
    expect(masked).not.toContain('b'.repeat(64));
  });

  it('never pretends malformed tokens are masked correctly', () => {
    expect(maskToken('not-a-token')).toBe('••••••');
  });
});

describe('server address normalisation', () => {
  it('accepts every supported scheme and returns a WebSocket base', () => {
    expect(normalizeServerBase('ws://127.0.0.1:8787')).toBe('ws://127.0.0.1:8787');
    expect(normalizeServerBase('http://127.0.0.1:8787/')).toBe('ws://127.0.0.1:8787');
    expect(normalizeServerBase('https://notes.example.com')).toBe('wss://notes.example.com');
    expect(normalizeServerBase('wss://notes.example.com/znotes/')).toBe(
      'wss://notes.example.com/znotes',
    );
  });

  it('reduces a pasted sync endpoint back to its base', () => {
    expect(normalizeServerBase('ws://host:1/znotes/sync')).toBe('ws://host:1/znotes');
    expect(normalizeServerBase('wss://host/sync/')).toBe('wss://host');
  });

  it('rejects addresses that cannot be requested', () => {
    expect(() => normalizeServerBase('')).toThrow();
    expect(() => normalizeServerBase('ftp://host')).toThrow();
    expect(() => normalizeServerBase('host:8787')).toThrow();
    expect(() => normalizeServerBase('ws://')).toThrow();
  });

  it('requires an admin token before connecting', () => {
    expect(validateAdminToken('  ')).toBe('请输入管理令牌');
    expect(validateAdminToken('secret')).toBeNull();
  });
});

describe('share links', () => {
  it('builds a clickable http link carrying the token and document', () => {
    const link = buildShareLink('http://127.0.0.1:8787/', TOKEN, 'note-7');
    const url = new URL(link);
    expect(url.protocol).toBe('http:');
    expect(url.host).toBe('127.0.0.1:8787');
    expect(url.pathname).toBe('/sync');
    expect(url.searchParams.get('token')).toBe(TOKEN);
    expect(url.searchParams.get('doc')).toBe('note-7');
  });

  it('never hands the user a ws:// link', () => {
    expect(buildShareLink('ws://127.0.0.1:8787', TOKEN, 'note-7')).toMatch(
      /^http:\/\/127\.0\.0\.1:8787\/sync\?/,
    );
    expect(buildShareLink('wss://notes.example.com', TOKEN, 'note-7')).toMatch(
      /^https:\/\/notes\.example\.com\/sync\?/,
    );
  });

  it('keeps a reverse-proxy prefix in the link', () => {
    const link = buildShareLink('https://notes.example.com/znotes', TOKEN, 'note-7');
    expect(link.startsWith('https://notes.example.com/znotes/sync?')).toBe(true);
  });

  it('builds the read-only snapshot link over http(s)', () => {
    const link = buildSnapshotLink('ws://127.0.0.1:8787', TOKEN);
    expect(link.startsWith('http://127.0.0.1:8787/api/shared/doc?token=')).toBe(true);
    const secure = buildSnapshotLink('wss://notes.example.com', TOKEN);
    expect(secure.startsWith('https://notes.example.com/api/shared/doc?')).toBe(true);
  });

  it('extracts the token from a share link and rejects anything else', () => {
    expect(tokenFromShareLink(buildShareLink('ws://host', TOKEN, 'note-1'))).toBe(TOKEN);
    expect(tokenFromShareLink('https://example.com/notes')).toBeNull();
    expect(tokenFromShareLink('not a url')).toBeNull();
    expect(tokenFromShareLink('ws://host/sync?token=abc')).toBeNull();
  });
});

describe('expiry choices', () => {
  it('offers bounded lifetimes and an explicit permanent option', () => {
    expect(SHARE_TTL_OPTIONS.map((option) => option.seconds)).toEqual([
      3_600, 86_400, 604_800, 2_592_000, null,
    ]);
    for (const option of SHARE_TTL_OPTIONS) {
      expect(option.label.length).toBeGreaterThan(0);
    }
  });
});