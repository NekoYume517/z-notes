import { describe, expect, it } from 'vitest';

import {
  attachmentNameFromHref,
  createAccountAssetResolver,
  createServerAssetResolver,
  createShareAssetResolver,
  normalizeAttachmentServerInfo,
} from './attachmentUrl';

describe('attachmentNameFromHref', () => {
  it('extracts the stored name from canonical assets references', () => {
    expect(attachmentNameFromHref('assets/pic-1a2b3c4d.png')).toBe('pic-1a2b3c4d.png');
    expect(attachmentNameFromHref('assets/pic.png#znotes-w=300')).toBe('pic.png');
    expect(attachmentNameFromHref('./assets/report.pdf')).toBe('report.pdf');
    expect(attachmentNameFromHref('assets\\clip.mp4')).toBe('clip.mp4');
  });

  it('rejects external, absolute, traversal and nested references', () => {
    expect(attachmentNameFromHref('https://example.com/a.png')).toBeNull();
    expect(attachmentNameFromHref('data:image/png;base64,AAAA')).toBeNull();
    expect(attachmentNameFromHref('/assets/a.png')).toBeNull();
    expect(attachmentNameFromHref('C:/vault/assets/a.png')).toBeNull();
    expect(attachmentNameFromHref('../assets/a.png')).toBeNull();
    expect(attachmentNameFromHref('assets/../a.png')).toBeNull();
    expect(attachmentNameFromHref('assets/a.png/extra')).toBeNull();
    expect(attachmentNameFromHref('notes/assets/a.png')).toBeNull();
    expect(attachmentNameFromHref('')).toBeNull();
    expect(attachmentNameFromHref(null)).toBeNull();
  });
});

describe('server asset resolvers', () => {
  it('maps assets references to the account attachment route with the access token', () => {
    const resolve = createAccountAssetResolver('http://127.0.0.1:8787/', 'za1.abc+/=');
    expect(resolve('assets/pic-1.png')).toBe(
      'http://127.0.0.1:8787/api/vault/attachments/pic-1.png?token=za1.abc%2B%2F%3D',
    );
    expect(resolve('assets/pic-1.png#znotes-w=420')).toBe(
      'http://127.0.0.1:8787/api/vault/attachments/pic-1.png?token=za1.abc%2B%2F%3D',
    );
    expect(resolve('assets/报告 1.pdf')).toBe(
      'http://127.0.0.1:8787/api/vault/attachments/%E6%8A%A5%E5%91%8A%201.pdf?token=za1.abc%2B%2F%3D',
    );
  });

  it('passes external URLs through and rejects unsafe references', () => {
    const resolve = createAccountAssetResolver('http://127.0.0.1:8787', 'za1.abc');
    expect(resolve('https://cdn.example.com/a.png')).toBe('https://cdn.example.com/a.png');
    expect(resolve('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(resolve('../secret.png')).toBeNull();
    expect(resolve('other/pic.png')).toBeNull();
    expect(resolve('')).toBeNull();
  });

  it('uses the share attachment route for share links', () => {
    const resolve = createShareAssetResolver('https://notes.example.com', 'zs1.share');
    expect(resolve('assets/doc-1.pdf')).toBe(
      'https://notes.example.com/api/web/share/attachment/doc-1.pdf?token=zs1.share',
    );
  });

  it('supports a custom route and empty base / token', () => {
    const custom = createServerAssetResolver('', '', '/custom');
    expect(custom('assets/a.png')).toBe('/custom/a.png');
  });
});

describe('normalizeAttachmentServerInfo', () => {
  it('accepts valid coordinates and strips trailing slashes', () => {
    expect(
      normalizeAttachmentServerInfo({ baseUrl: ' http://127.0.0.1:8787// ', token: ' za1.x ' }),
    ).toEqual({ baseUrl: 'http://127.0.0.1:8787', token: 'za1.x' });
  });

  it('rejects missing or malformed fields', () => {
    expect(normalizeAttachmentServerInfo(null)).toBeNull();
    expect(normalizeAttachmentServerInfo({})).toBeNull();
    expect(normalizeAttachmentServerInfo({ baseUrl: 'http://x', token: '' })).toBeNull();
    expect(normalizeAttachmentServerInfo({ baseUrl: '', token: 'za1.x' })).toBeNull();
  });
});
