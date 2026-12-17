/**
 * Asset URL → file path decoding for the OS opener (N43 rework 3).
 *
 * `openExternal` itself calls Tauri, which needs a webview; this test pins the
 * pure conversion that decides whether a card goes through the app's
 * vault-checked `open_external` command (local file) or the opener plugin's
 * `openUrl` (web/mail link). The plugin is not granted a path permission.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const commandMocks = vi.hoisted(() => ({
  revealExternal: vi.fn(),
}));
vi.mock('../../ipc/bindings', () => ({
  commands: commandMocks,
}));

import { assetUrlToFilePath, revealExternal } from './openExternal';

beforeEach(() => {
  commandMocks.revealExternal.mockReset();
});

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

describe('revealExternal', () => {
  it('decodes the asset URL and calls the vault-checked reveal command with the display name', async () => {
    commandMocks.revealExternal.mockResolvedValue({
      status: 'ok',
      data: 'C:\\Users\\u\\Temp\\znotes-attachments\\abcd\\vulkan.dll',
    });
    const extracted = await revealExternal(
      'http://asset.localhost/C%3A%5Cvault%5Cassets%5Cvulkan.dll',
      'vulkan.dll',
    );
    expect(commandMocks.revealExternal).toHaveBeenCalledWith(
      'C:\\vault\\assets\\vulkan.dll',
      'vulkan.dll',
    );
    expect(extracted).toBe('C:\\Users\\u\\Temp\\znotes-attachments\\abcd\\vulkan.dll');
  });

  it('passes null when no display name is supplied', async () => {
    commandMocks.revealExternal.mockResolvedValue({ status: 'ok', data: 'C:\\tmp\\a.dll' });
    await revealExternal('asset://localhost/C%3A%5Cvault%5Cassets%5Ca.dll');
    expect(commandMocks.revealExternal).toHaveBeenCalledWith(
      'C:\\vault\\assets\\a.dll',
      null,
    );
  });

  it('propagates an error envelope from the backend', async () => {
    commandMocks.revealExternal.mockResolvedValue({
      status: 'error',
      error: { code: 'INVALID_QUERY', message: 'can only access attachments inside the open vault' },
    });
    await expect(
      revealExternal('asset://localhost/C%3A%5Cvault%5Cassets%5Ca.dll'),
    ).rejects.toThrow('can only access attachments inside the open vault');
  });

  it('rejects a non-asset URL without invoking Tauri', async () => {
    await expect(revealExternal('https://example.com/a.pdf')).rejects.toThrow('无法定位');
    expect(commandMocks.revealExternal).not.toHaveBeenCalled();
  });
});
