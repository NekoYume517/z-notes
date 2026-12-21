import { describe, expect, it, vi } from 'vitest';

import {
  EXPORT_FORMATS,
  buildExportMarkdown,
  exportFilename,
  exportFormatInfo,
  normalizeNoteTitle,
  sanitizeExportFilename,
} from './formats';
import { renderNoteExport } from './noteExport';
import {
  decodeDataUrl,
  docxImageType,
  imageDimensions,
} from './renderDocx';
import {
  PDF_CONTENT_WIDTH_PT,
  PDF_MARGIN_PT,
  PDF_RENDER_WIDTH_PX,
  planPdfSlices,
  renderPdfNote,
  type PdfCanvasLike,
  type PdfDocLike,
} from './renderPdf';

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function tinyPng(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
}

function pngDataUrl(width = 100, height = 50): string {
  const bytes = tinyPng(width, height);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:image/png;base64,${btoa(binary)}`;
}

describe('export format metadata and filenames', () => {
  it('exposes Markdown, HTML, Word, PDF and plain text in menu order', () => {
    expect(EXPORT_FORMATS.map((format) => format.id)).toEqual([
      'md',
      'html',
      'docx',
      'pdf',
      'txt',
    ]);
    expect(EXPORT_FORMATS.map((format) => format.label)).toEqual([
      'Markdown (.md)',
      'HTML (.html)',
      'Word (.docx)',
      'PDF (.pdf)',
      '纯文本 (.txt)',
    ]);
    expect(exportFormatInfo('docx').extension).toBe('docx');
    expect(exportFormatInfo('docx').mime).toContain('wordprocessingml');
    expect(exportFormatInfo('pdf').mime).toBe('application/pdf');
    expect(() => exportFormatInfo('odt' as never)).toThrow('不支持的导出格式');
  });

  it('sanitises file names for every OS and caps long titles', () => {
    expect(sanitizeExportFilename('季度/报告: v1?')).toBe('季度_报告_ v1_');
    expect(sanitizeExportFilename('  ..笔记..  ')).toBe('..笔记');
    expect(sanitizeExportFilename('')).toBe('未命名');
    expect(sanitizeExportFilename('\n\t')).toBe('未命名');
    const long = sanitizeExportFilename('a'.repeat(200));
    expect(long.length).toBe(80);
    expect(exportFilename('周报', 'pdf')).toBe('周报.pdf');
    expect(exportFilename('', 'md')).toBe('未命名.md');
    expect(normalizeNoteTitle('第一行\n第二行')).toBe('第一行 第二行');
  });

  it('builds Markdown exports with the title heading and trimmed body', () => {
    expect(buildExportMarkdown({ title: '周报', markdown: '正文段落\n\n\n' })).toBe(
      '# 周报\n\n正文段落\n',
    );
    expect(buildExportMarkdown({ title: '空笔记', markdown: '   \n\n' })).toBe('# 空笔记\n');
    expect(buildExportMarkdown({ title: '', markdown: '正文' })).toBe('# 未命名\n\n正文\n');
  });
});

describe('Markdown / plain-text rendering', () => {
  it('renders Markdown with heading + body and UTF-8 bytes', async () => {
    const result = await renderNoteExport('md', {
      title: '我的笔记',
      markdown: '# 小节\n\n- 条目',
    });
    expect(result.mime).toContain('text/markdown');
    expect(decode(result.bytes)).toBe('# 我的笔记\n\n# 小节\n\n- 条目\n');
  });

  it('renders a readable plain-text outline', async () => {
    const markdown = [
      '# 一级标题',
      '',
      '段落有 **粗体** 和 [链接](https://example.com/a) 以及 `内联代码`。',
      '',
      '- 无序一',
      '  - 嵌套二',
      '- [ ] 待办',
      '- [x] 已完成',
      '',
      '1. 第一',
      '2. 第二',
      '',
      '> 引用内容',
      '',
      '```js',
      'const x = 1;',
      '```',
      '',
      '| 名称 | 值 |',
      '| --- | --- |',
      '| A | 12 |',
      '',
      '---',
      '',
      '![示意图](assets/a.png)',
    ].join('\n');
    const result = await renderNoteExport('txt', { title: '纯文本标题', markdown });
    const text = decode(result.bytes);
    expect(text).toContain('纯文本标题');
    expect(text).toContain('一级标题\n========');
    expect(text).toContain('段落有 粗体 和 链接 (https://example.com/a) 以及 内联代码。');
    expect(text).toContain('- 无序一');
    expect(text).toContain('  - 嵌套二');
    expect(text).toContain('- [ ] 待办');
    expect(text).toContain('- [x] 已完成');
    expect(text).toContain('1. 第一');
    expect(text).toContain('2. 第二');
    expect(text).toContain('> 引用内容');
    expect(text).toContain('const x = 1;');
    expect(text).toContain('名称');
    expect(text).toContain('A');
    expect(text).toContain('12');
    expect(text).toContain('-+-');
    expect(text).toContain('---');
    expect(text).toContain('[图片：示意图]');
    expect(text).not.toContain('**粗体**');
  });
});

describe('HTML export', () => {
  it('produces a self-contained document with sanitised HTML and rich Markdown', async () => {
    const markdown = [
      '# 二级标题',
      '',
      '正文 **粗体** *斜体* ~~删除线~~ [外部](https://example.com) 与 <script>alert(1)</script>。',
      '',
      '- 普通项',
      '- [x] 完成任务',
      '- [ ] 未完成任务',
      '',
      '1. 第一项',
      '',
      '> 引用文字',
      '',
      '```js',
      'const answer = 42;',
      '```',
      '',
      '| 列一 | 列二 |',
      '| --- | --- |',
      '| 值一 | 值二 |',
      '',
      '---',
      '',
      '![alt 文本](assets/pic.png#znotes-w=240 "图片标题")',
      '',
      '![缺失](assets/missing.png)',
      '',
      '公式 $a^2 + b^2$ 与块级：',
      '',
      '$$',
      '\\frac{a}{b}',
      '$$',
    ].join('\n');
    const resolveImage = vi.fn(async (href: string) =>
      href.startsWith('assets/pic.png') ? { dataUrl: pngDataUrl(), mime: 'image/png' } : null,
    );
    const result = await renderNoteExport(
      'html',
      { title: 'HTML <测试>', markdown },
      { resolveImage },
    );
    const html = decode(result.bytes);
    expect(result.mime).toContain('text/html');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain('<title>HTML &lt;测试&gt;</title>');
    expect(html).toContain('<h1 class="note-title">HTML &lt;测试&gt;</h1>');
    expect(html).toContain('<h1>二级标题</h1>');
    expect(html).toContain('<strong>粗体</strong>');
    expect(html).toContain('<em>斜体</em>');
    expect(html).toContain('<s>删除线</s>');
    expect(html).toContain('target="_blank" rel="noopener noreferrer"');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('<ul>');
    expect(html).toContain('class="task-item"');
    expect(html).toContain('☑');
    expect(html).toContain('☐');
    expect(html).toContain('<ol>');
    expect(html).toContain('<blockquote>');
    expect(html).toContain('<pre><code class="language-js">');
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('<table>');
    expect(html).toContain('<th>列一</th>');
    expect(html).toContain('<td>值一</td>');
    expect(html).toContain('<hr>');
    expect(html).toContain(pngDataUrl());
    expect(html).toContain('width="240"');
    expect(html).toContain('src="assets/missing.png"');
    expect(resolveImage).toHaveBeenCalledWith('assets/pic.png#znotes-w=240');
    expect(html).toContain('class="katex"');
    expect(html).toContain('math-block');
    expect(html).toContain('.znote-export');
    expect(html).not.toMatch(/<script/i);
  });

  it('degrades formula errors and failed image resolution without aborting', async () => {
    const resolveImage = vi.fn(async () => {
      throw new Error('network down');
    });
    const result = await renderNoteExport(
      'html',
      { title: '降级', markdown: '![图](assets/x.png)\n\n$\\frac{1}{$\n\n$$x^2$$' },
      { resolveImage },
    );
    const html = decode(result.bytes);
    expect(html).toContain('src="assets/x.png"');
    expect(html).toContain('katex');
    expect(html).toContain('math-block');
    expect(html).toContain('katex-error');
    expect(html).toContain('\\frac{1}{');
  });
});

describe('DOCX export', () => {
  it('reads image dimensions from PNG/GIF/BMP headers and data URLs', () => {
    const png = tinyPng(320, 180);
    expect(imageDimensions(png)).toEqual({ width: 320, height: 180 });
    expect(imageDimensions(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(docxImageType(png, 'image/png')).toBe('png');
    expect(
      docxImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'application/octet-stream'),
    ).toBe('jpg');
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00]);
    expect(imageDimensions(gif)).toEqual({ width: 320, height: 240 });
    const decoded = decodeDataUrl(pngDataUrl(12, 34));
    expect(decoded?.mime).toBe('image/png');
    expect(imageDimensions(decoded!.bytes)).toEqual({ width: 12, height: 34 });
    expect(decodeDataUrl('not-a-data-url')).toBeNull();
  });

  it('writes a real .docx package (PK zip) for rich content and images', async () => {
    const markdown = [
      '# 章节一',
      '',
      '正文 **粗体** *斜体* ~~删除~~ `代码` [链接](https://example.com)。',
      '',
      '- 无序项',
      '  - 嵌套项',
      '- [x] 勾选',
      '',
      '1. 有序一',
      '2. 有序二',
      '',
      '> 引用',
      '',
      '```python',
      'print("hi")',
      '```',
      '',
      '| 甲 | 乙 |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '---',
      '',
      '![图片](assets/pic.png#znotes-w=300 "说明")',
      '![缺图](assets/none.png)',
      '',
      '公式 $x^2$ 与',
      '',
      '$$',
      '\\sum_{i=1}^n i',
      '$$',
    ].join('\n');
    const result = await renderNoteExport(
      'docx',
      { title: 'Word 测试', markdown },
      {
        resolveImage: async (href) =>
          href === 'assets/pic.png#znotes-w=300'
            ? { dataUrl: pngDataUrl(400, 200), mime: 'image/png', filename: 'pic.png' }
            : null,
      },
    );
    expect(result.mime).toContain('wordprocessingml');
    expect(result.bytes.length).toBeGreaterThan(2000);
    expect(result.bytes[0]).toBe(0x50);
    expect(result.bytes[1]).toBe(0x4b);
  });
});

describe('PDF export', () => {
  it('plans A4 page slices with remainder and optional clean breaks', () => {
    expect(planPdfSlices(0, 100)).toEqual([]);
    expect(planPdfSlices(80, 100)).toEqual([{ top: 0, height: 80 }]);
    expect(planPdfSlices(250, 100)).toEqual([
      { top: 0, height: 100 },
      { top: 100, height: 100 },
      { top: 200, height: 50 },
    ]);
    // findBreak is honoured when inside (top, maxEnd].
    const slices = planPdfSlices(250, 100, (_start, maxEnd, minEnd) => {
      if (minEnd <= 88 && maxEnd >= 88) return 88;
      return null;
    });
    expect(slices[0]).toEqual({ top: 0, height: 88 });
    expect(slices[slices.length - 1].top + slices[slices.length - 1].height).toBe(250);
    // Invalid break results are ignored in favour of the hard cut.
    expect(
      planPdfSlices(250, 100, () => 5),
    ).toEqual([
      { top: 0, height: 100 },
      { top: 100, height: 100 },
      { top: 200, height: 50 },
    ]);
    expect(planPdfSlices(250, 100, () => Number.NaN)).toEqual([
      { top: 0, height: 100 },
      { top: 100, height: 100 },
      { top: 200, height: 50 },
    ]);
  });

  it('rasterises HTML, slices pages and writes them into a jsPDF document', async () => {
    const containerCalls: HTMLElement[] = [];
    const addImage = vi.fn();
    const addPage = vi.fn();
    const setProperties = vi.fn();
    const drawImage = vi.fn();
    const toDataURLCalls: Array<{ type?: string; quality?: number }> = [];
    const pdfInstances: FakePdfDoc[] = [];

    class FakePdfDoc implements PdfDocLike {
      constructor(public options?: Record<string, unknown>) {
        pdfInstances.push(this);
      }
      addImage = addImage;
      addPage = addPage;
      setProperties = setProperties;
      output = vi.fn((type: 'arraybuffer') => {
        expect(type).toBe('arraybuffer');
        return new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer;
      });
    }

    const sourceCanvas: PdfCanvasLike = {
      width: PDF_RENDER_WIDTH_PX * 2,
      height: 5000,
      getContext: () => ({ getImageData: () => ({ data: [] }) }),
      toDataURL: () => '',
    };
    const html2canvas = vi.fn(async (element: HTMLElement, options?: Record<string, unknown>) => {
      containerCalls.push(element);
      expect(options?.scale).toBe(2);
      expect(options?.backgroundColor).toBe('#ffffff');
      expect(element.className).toContain('znote-export');
      expect(element.className).toContain('znote-export-pdf');
      return sourceCanvas;
    });

    const result = await renderPdfNote(
      { title: 'PDF 测试', markdown: '# 标题\n\n正文 **粗体**' },
      {},
      {
        html2canvas,
        jsPDF: FakePdfDoc,
        waitForImages: async () => {},
        createCanvas: (_doc, width, height) =>
          ({
            width,
            height,
            getContext: () => ({ drawImage }),
            toDataURL: (type?: string, quality?: number) => {
              toDataURLCalls.push({ type, quality });
              return `data:image/jpeg;base64,page${toDataURLCalls.length}`;
            },
          }) as PdfCanvasLike,
      },
    );

    expect(containerCalls).toHaveLength(1);
    expect(pdfInstances).toHaveLength(1);
    expect(pdfInstances[0].options).toMatchObject({ unit: 'pt', format: 'a4' });
    expect(setProperties).toHaveBeenCalledWith({ title: 'PDF 测试', creator: 'Z-Notes' });
    // 5000px at slice height ~2017px -> 3 pages.
    expect(toDataURLCalls).toHaveLength(3);
    expect(addPage).toHaveBeenCalledTimes(2);
    expect(drawImage).toHaveBeenCalledTimes(3);
    expect(addImage).toHaveBeenCalledTimes(3);
    const sliceHeight = Math.floor((PDF_RENDER_WIDTH_PX * 2) * ((841.89 - PDF_MARGIN_PT * 2) / PDF_CONTENT_WIDTH_PT));
    expect(addImage.mock.calls[0].slice(0, 5)).toEqual([
      'data:image/jpeg;base64,page1',
      'JPEG',
      PDF_MARGIN_PT,
      PDF_MARGIN_PT,
      PDF_CONTENT_WIDTH_PT,
    ]);
    expect(addImage.mock.calls[0][5]).toBeCloseTo(sliceHeight * (PDF_CONTENT_WIDTH_PT / (PDF_RENDER_WIDTH_PX * 2)), 5);
    // The temporary container and injected CSS are removed after capture.
    expect(document.querySelector('[data-znotes-export-pdf-host]')).toBeNull();
    expect(document.querySelector('[data-znotes-export-pdf-style]')).toBeNull();
    expect(Array.from(result)).toEqual([0x25, 0x50, 0x44, 0x46]);
  });

  it('throws a clear error when the captured canvas is empty', async () => {
    await expect(
      renderPdfNote(
        { title: '空', markdown: '' },
        {},
        {
          html2canvas: async () =>
            ({
              width: 0,
              height: 0,
              getContext: () => null,
              toDataURL: () => '',
            }) as PdfCanvasLike,
          jsPDF: class {
            addImage() {}
            addPage() {}
            output() {
              return new ArrayBuffer(0);
            }
          },
          waitForImages: async () => {},
        },
      ),
    ).rejects.toThrow('无法渲染笔记内容');
    expect(document.querySelector('[data-znotes-export-pdf-host]')).toBeNull();
  });
});
