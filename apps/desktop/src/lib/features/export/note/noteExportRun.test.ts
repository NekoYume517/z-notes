import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../ipc/bindings', () => ({
  commands: {
    writeExportFile: vi.fn(async () => ({ status: 'ok', data: null })),
  },
}));

import { commands } from '../../../ipc/bindings';
import type { RenderedExport } from './formats';
import {
  blobToDataUrl,
  bytesToBase64,
  exportNoteToFile,
  isTauriExportEnv,
} from './noteExportRun';

const writeCommand = commands.writeExportFile as unknown as ReturnType<typeof vi.fn>;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  writeCommand.mockReset();
  writeCommand.mockResolvedValue({ status: 'ok', data: null });
});

function rendered(format: 'md' | 'html' | 'docx' | 'pdf' | 'txt', bytes: number[]): RenderedExport {
  return {
    format,
    bytes: new Uint8Array(bytes),
    mime: format === 'pdf' ? 'application/pdf' : 'text/markdown;charset=utf-8',
  };
}

describe('exportNoteToFile', () => {
  it('desktop: asks for a save path, renders and writes the bytes', async () => {
    const pickSavePath = vi.fn(async () => 'D:\\out\\季度报告.pdf');
    const writeFile = vi.fn(async (_path: string, _bytes: Uint8Array) => {});
    const resolveImage = vi.fn(async () => null);
    const render = vi.fn(async () => rendered('pdf', [1, 2, 3, 4]));

    const result = await exportNoteToFile(
      { format: 'pdf', title: '季度/报告', markdown: '正文 **粗体**' },
      { isTauri: () => true, pickSavePath, writeFile, resolveImage, render },
    );

    expect(pickSavePath).toHaveBeenCalledWith({
      title: '导出为 PDF (.pdf)',
      defaultPath: '季度_报告.pdf',
      filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
    });
    expect(render).toHaveBeenCalledWith(
      'pdf',
      { title: '季度/报告', markdown: '正文 **粗体**' },
      { resolveImage },
    );
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile.mock.calls[0][0]).toBe('D:\\out\\季度报告.pdf');
    expect(Array.from(writeFile.mock.calls[0][1] as Uint8Array)).toEqual([1, 2, 3, 4]);
    expect(result).toEqual({
      format: 'pdf',
      formatName: 'PDF',
      filename: '季度_报告.pdf',
      bytes: 4,
      destination: 'D:\\out\\季度报告.pdf',
    });
  });

  it('desktop: cancelling the dialog returns null without rendering or writing', async () => {
    const render = vi.fn(async () => rendered('md', [1]));
    const writeFile = vi.fn(async () => {});
    const result = await exportNoteToFile(
      { format: 'md', title: '笔记', markdown: '' },
      {
        isTauri: () => true,
        pickSavePath: async () => null,
        writeFile,
        render,
      },
    );
    expect(result).toBeNull();
    expect(render).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('desktop: the default writer calls write_export_file with base64 bytes', async () => {
    const result = await exportNoteToFile(
      { format: 'md', title: '笔记', markdown: '正文' },
      {
        isTauri: () => true,
        pickSavePath: async () => 'D:\\out\\笔记.md',
        render: async () => rendered('md', [0x41, 0x42, 0x43]),
      },
    );
    await vi.waitFor(() => expect(writeCommand).toHaveBeenCalledTimes(1));
    expect(writeCommand).toHaveBeenCalledWith('D:\\out\\笔记.md', 'QUJD');
    expect(result?.bytes).toBe(3);
  });

  it('desktop: backend write errors reject with the backend message', async () => {
    writeCommand.mockResolvedValueOnce({
      status: 'error',
      error: { message: '无法写入导出文件' },
    });
    await expect(
      exportNoteToFile(
        { format: 'md', title: '笔记', markdown: '' },
        {
          isTauri: () => true,
          pickSavePath: async () => 'D:\\out\\笔记.md',
          render: async () => rendered('md', [1]),
        },
      ),
    ).rejects.toThrow('无法写入导出文件');
  });

  it('browser: renders and downloads with the suggested filename and MIME', async () => {
    const downloadFile = vi.fn();
    const pickSavePath = vi.fn();
    const render = vi.fn(async () => rendered('html', [9, 8, 7]));
    const result = await exportNoteToFile(
      { format: 'html', title: '网页', markdown: '# 标题' },
      { isTauri: () => false, pickSavePath, downloadFile, render },
    );
    expect(pickSavePath).not.toHaveBeenCalled();
    expect(downloadFile).toHaveBeenCalledTimes(1);
    expect(downloadFile.mock.calls[0][0]).toBe('网页.html');
    expect(Array.from(downloadFile.mock.calls[0][1] as Uint8Array)).toEqual([9, 8, 7]);
    expect(downloadFile.mock.calls[0][2]).toBe('text/markdown;charset=utf-8');
    expect(result).toMatchObject({
      format: 'html',
      formatName: 'HTML',
      filename: '网页.html',
      bytes: 3,
      destination: null,
    });
  });

  it('browser: the default download path creates an anchor with a Blob URL', async () => {
    vi.useFakeTimers();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:znotes-export');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    let downloadedName = '';
    let clicked = 0;
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        clicked += 1;
        downloadedName = this.download;
        expect(this.href).toContain('blob:znotes-export');
      });
    try {
      await exportNoteToFile(
        { format: 'txt', title: '文本笔记', markdown: '内容' },
        {
          isTauri: () => false,
          render: async () => ({
            format: 'txt',
            bytes: new Uint8Array([0x61]),
            mime: 'text/plain;charset=utf-8',
          }),
        },
      );
      expect(clicked).toBe(1);
      expect(downloadedName).toBe('文本笔记.txt');
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      const blob = createObjectURL.mock.calls[0][0] as Blob;
      expect(blob.type).toBe('text/plain;charset=utf-8');
      vi.runAllTimers();
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:znotes-export');
    } finally {
      clickSpy.mockRestore();
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreate });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevoke });
    }
  });

  it('detects the Tauri environment and encodes base64 / data URLs', async () => {
    expect(isTauriExportEnv()).toBe(false);
    const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
    w.__TAURI_INTERNALS__ = {};
    expect(isTauriExportEnv()).toBe(true);
    delete w.__TAURI_INTERNALS__;

    expect(bytesToBase64(new Uint8Array([0, 1, 2, 255]))).toBe('AAEC/w==');
    const dataUrl = await blobToDataUrl(new Blob(['hello'], { type: 'text/plain' }));
    expect(dataUrl).toContain('data:text/plain');
    expect(atob(dataUrl.split(',')[1])).toBe('hello');
  });
});
