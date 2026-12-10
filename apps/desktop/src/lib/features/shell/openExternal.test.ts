/**
 * Asset URL → file path decoding for the OS opener (N43 rework 3).
 *
 * `openExternal` itself calls Tauri, which needs a webview; this test pins the
 * pure conversion that decides whether a card goes through the app's
 * vault-checked `open_external` command (local file) or the opener plugin's
 * `openUrl` (web/mail link). The plugin is not granted a path permission.
 */
import { describe, expect, it } from 'vitest';

import { assetUrlToFilePath } from './openExternal';

describe('assetUrlToFilePath', () => {
  it('decodes the Windows http://asset.localhost spelling', () => {
    expect(
      assetUrlToFilePath('http://asset.localhost/C%3A%5Cvault%5Cnotes%5Cpaper.pdf'),
    ).toBe('C:\\vault\\notes\\paper.pdf');
  });

  it('decodes an asset:// URL with a percent-encoded path', () => {
    expect(assetUrlToFilePath('asset://localhost/C%3A%5Cvault%5Cclip.mp4')).toBe(
      'C:\\vault\\clip.mp4',
    );
    expect(assetUrlToFilePath('asset://localhost/%2Fhome%2Fu%2Fnote.pdf')).toBe(
      '/home/u/note.pdf',
    );
  });

  it('ignores regular web URLs and non-URLs', () => {
    expect(assetUrlToFilePath('https://example.com/a.pdf')).toBeNull();
    expect(assetUrlToFilePath('http://localhost:1420/x')).toBeNull();
    expect(assetUrlToFilePath('mailto:a@b.c')).toBeNull();
    expect(assetUrlToFilePath('')).toBeNull();
    expect(assetUrlToFilePath('not a url')).toBeNull();
  });

  it('rejects an empty asset path and a malformed escape', () => {
    expect(assetUrlToFilePath('asset://localhost/')).toBeNull();
    expect(assetUrlToFilePath('asset://localhost/%E0%A4%A')).toBeNull();
  });
});
