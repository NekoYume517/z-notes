import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn() }));

import { exportAttachmentFile, exportFileFilters } from './attachmentExport';

const assetUrl = 'http://asset.localhost/C%3A%5Cvault%5Cassets%5Creport.pdf';

describe('exportFileFilters', () => {
  it('builds a single extension filter from the filename', () => {
    expect(exportFileFilters('report.PDF')).toEqual([
      { name: 'PDF', extensions: ['pdf'] },
    ]);
    expect(exportFileFilters('my.file.tar.gz')).toEqual([
      { name: 'GZ', extensions: ['gz'] },
    ]);
  });

  it('omits filters when there is no usable extension', () => {
    expect(exportFileFilters('README')).toBeUndefined();
    expect(exportFileFilters('.gitignore')).toBeUndefined();
    expect(exportFileFilters('a.b c')).toBeUndefined();
    expect(exportFileFilters('')).toBeUndefined();
  });
});

describe('exportAttachmentFile', () => {
  it('asks the save dialog and copies only after a destination is chosen', async () => {
    const save = vi.fn(async () => 'D:\\Exports\\report-copy.pdf');
    const exportAttachment = vi.fn(async () => ({ status: 'ok' as const, data: null }));
    const dest = await exportAttachmentFile(assetUrl, 'report.pdf', {
      save,
      exportAttachment,
    });

    expect(dest).toBe('D:\\Exports\\report-copy.pdf');
    expect(save).toHaveBeenCalledWith({
      title: '导出附件',
      defaultPath: 'report.pdf',
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    expect(exportAttachment).toHaveBeenCalledWith(
      'C:\\vault\\assets\\report.pdf',
      'D:\\Exports\\report-copy.pdf',
    );
  });

  it('returns null and does not call the backend when the dialog is cancelled', async () => {
    const save = vi.fn(async () => null);
    const exportAttachment = vi.fn();
    const dest = await exportAttachmentFile(assetUrl, 'report.pdf', {
      save,
      exportAttachment,
    });
    expect(dest).toBeNull();
    expect(exportAttachment).not.toHaveBeenCalled();
  });

  it('omits filters for an extensionless filename', async () => {
    const save = vi.fn(async () => 'D:\\Exports\\README');
    const exportAttachment = vi.fn(async () => ({ status: 'ok' as const, data: null }));
    await exportAttachmentFile(assetUrl, 'README', { save, exportAttachment });
    expect(save).toHaveBeenCalledWith({ title: '导出附件', defaultPath: 'README' });
  });

  it('propagates a backend error envelope', async () => {
    const save = vi.fn(async () => 'D:\\Exports\\out.pdf');
    const exportAttachment = vi.fn(async () => ({
      status: 'error' as const,
      error: { code: 'IO', message: 'failed to export the attachment' },
    }));
    await expect(
      exportAttachmentFile(assetUrl, 'report.pdf', { save, exportAttachment }),
    ).rejects.toThrow('failed to export the attachment');
  });

  it('rejects a non-asset URL before opening the dialog', async () => {
    const save = vi.fn();
    await expect(
      exportAttachmentFile('https://example.com/a.pdf', 'a.pdf', { save }),
    ).rejects.toThrow('无法定位');
    expect(save).not.toHaveBeenCalled();
  });
});
