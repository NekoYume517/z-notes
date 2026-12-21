import { inflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';

// Vitest's CSS pipeline returns empty for `?raw` CSS imports; provide a
// representative KaTeX @font-face sheet so the inline-font rewrite is tested.
vi.mock('katex/dist/katex.min.css?raw', () => ({
  default:
    '@font-face{font-family:KaTeX_Main;font-style:normal;font-weight:400;src:url(fonts/KaTeX_Main-Regular.woff2) format("woff2"),url(fonts/KaTeX_Main-Regular.woff) format("woff"),url(fonts/KaTeX_Main-Regular.ttf) format("truetype")}' +
    '@font-face{font-family:KaTeX_Math;font-style:italic;font-weight:400;src:url(fonts/KaTeX_Math-Italic.woff2) format("woff2"),url(fonts/KaTeX_Math-Italic.woff) format("woff"),url(fonts/KaTeX_Math-Italic.ttf) format("truetype")}',
}));

import {
  EXPORT_FORMATS,
  buildExportMarkdown,
  exportFilename,
  exportFormatInfo,
  normalizeNoteTitle,
  sanitizeExportFilename,
} from './formats';
import { renderNoteExport } from './noteExport';
import { EXPORT_BASE_CSS } from './renderHtml';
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
  restoreClonedInlineStyles,
  restoreInlineStyles,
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
  it('produces a self-contained document with sanitised HTML and rich Markdown', { timeout: 15000 }, async () => {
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

  it('degrades formula errors and failed image resolution without aborting', { timeout: 15000 }, async () => {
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

/** Minimal ZIP local-file reader used to inspect generated DOCX packages. */
function unzipEntries(bytes: Uint8Array): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  const buffer = Buffer.from(bytes);
  let offset = 0;
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const flags = buffer.readUInt16LE(offset + 6);
    const method = buffer.readUInt16LE(offset + 8);
    const compressedSize = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = buffer.subarray(nameStart, nameStart + nameLength).toString('utf8');
    const dataStart = nameStart + nameLength + extraLength;
    if (flags & 0x08) break; // data-descriptor entries are not expected from Packer
    const data = buffer.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) entries.set(name, Buffer.from(data));
    else if (method === 8) entries.set(name, inflateRawSync(data));
    offset = dataStart + compressedSize;
  }
  return entries;
}

function dataUrlFor(mime: string, text: string): string {
  return `data:${mime};base64,${btoa(text)}`;
}

describe('local reference decoding and attachment support', () => {
  it('decodes percent-encoded Chinese/space image paths before resolving and keeps Markdown refs raw', async () => {
    const markdown = [
      '![图 31](assets/墙体样条线轮廓-5d438219.png#znotes-w=240)',
      '',
      '![空格](<assets/图 1.png>)',
      '',
      '![带目录](<../old/assets/图 2.png>)',
    ].join('\n');
    const seen: string[] = [];
    const resolveImage = vi.fn(async (href: string) => {
      seen.push(href);
      if (href.startsWith('assets/墙') || href === 'assets/图 1.png' || href === 'assets/图 2.png') {
        return { dataUrl: pngDataUrl(), mime: 'image/png' };
      }
      return null;
    });
    const html = decode(
      (await renderNoteExport('html', { title: '中文图片', markdown }, { resolveImage })).bytes,
    );
    expect(seen).toContain('assets/墙体样条线轮廓-5d438219.png#znotes-w=240');
    expect(seen).toContain('assets/图 1.png');
    expect(seen.some((value) => value.startsWith('assets/墙体'))).toBe(true);
    expect(seen.every((value) => !/墙体.*%E5/.test(value))).toBe(true);
    expect(seen).toContain('../old/assets/图 2.png');
    expect(seen).toContain('assets/图 2.png');
    expect(html).toContain(pngDataUrl());
    expect(html).toContain('width="240"');
    expect(html).not.toContain('assets/%E5');

    const md = decode((await renderNoteExport('md', { title: '中文图片', markdown })).bytes);
    expect(md).toContain('![图 31](assets/墙体样条线轮廓-5d438219.png#znotes-w=240)');
    expect(md).toContain('![空格](<assets/图 1.png>)');
    expect(md).not.toContain('data:image');
  });

  it('tries canonical/raw candidates and degrades to the original image when every candidate fails', async () => {
    const encoded = 'assets/%E5%9B%BE%201.png';
    const calls: string[] = [];
    const resolveFallback = vi.fn(async (href: string) => {
      calls.push(href);
      if (href === encoded) return { dataUrl: pngDataUrl(), mime: 'image/png' };
      return null;
    });
    const htmlFallback = decode(
      (
        await renderNoteExport(
          'html',
          { title: '回退', markdown: `![图 1](<assets/图 1.png>)` },
          { resolveImage: resolveFallback },
        )
      ).bytes,
    );
    expect(calls).toEqual(['assets/图 1.png', encoded]);
    expect(htmlFallback).toContain(pngDataUrl());

    const resolveNone = vi.fn(async () => {
      throw new Error('missing');
    });
    const htmlMissing = decode(
      (
        await renderNoteExport(
          'html',
          { title: '缺失', markdown: `![图 1](<assets/图 1.png>)` },
          { resolveImage: resolveNone },
        )
      ).bytes,
    );
    expect(htmlMissing).toContain('src="assets/%E5%9B%BE%201.png"');
    expect(htmlMissing).toContain('alt="图 1"');
  });

  it('renders PDF/audio/video attachments and preserves external/unresolved links in HTML', async () => {
    const markdown = [
      '[报告.pdf](assets/报告-1a2b3c4d.pdf "application/pdf")',
      '',
      '[录音.mp3](assets/录音-4d5e6f70.mp3 "audio/mpeg")',
      '',
      '[演示.mp4](assets/演示-778899aa.mp4 "video/mp4")',
      '',
      '[缺附件.pdf](assets/缺失-bbccddee.pdf "application/pdf")',
      '',
      '[外部](https://example.com/file.pdf)',
    ].join('\n');
    const pdfData = dataUrlFor('application/pdf', 'PDFDATA');
    const audioData = dataUrlFor('audio/mpeg', 'AUDIO');
    const videoData = dataUrlFor('video/mp4', 'VIDEO');
    const seen: string[] = [];
    const resolveImage = vi.fn(async (href: string) => {
      seen.push(href);
      if (href === 'assets/报告-1a2b3c4d.pdf') {
        return { dataUrl: pdfData, mime: 'application/pdf', filename: '报告-1a2b3c4d.pdf' };
      }
      if (href === 'assets/录音-4d5e6f70.mp3') {
        return { dataUrl: audioData, mime: 'audio/mpeg', filename: '录音-4d5e6f70.mp3' };
      }
      if (href === 'assets/演示-778899aa.mp4') {
        return { dataUrl: videoData, mime: 'video/mp4', filename: '演示-778899aa.mp4' };
      }
      return null;
    });
    const html = decode(
      (await renderNoteExport('html', { title: '附件', markdown }, { resolveImage })).bytes,
    );
    expect(seen).toContain('assets/报告-1a2b3c4d.pdf');
    expect(seen).toContain('assets/录音-4d5e6f70.mp3');
    expect(seen).toContain('assets/演示-778899aa.mp4');
    expect(html).toContain('class="attachment-link"');
    expect(html).toContain(`href="${pdfData}"`);
    expect(html).toContain('download="报告.pdf"');
    expect(html).toContain('class="attachment-meta">PDF');
    expect(html).toContain(`<audio controls preload="metadata" src="${audioData}"></audio>`);
    expect(html).toContain(
      `<video controls preload="metadata" playsinline src="${videoData}"></video>`,
    );
    expect(html).toContain('class="attachment-meta">音频');
    expect(html).toContain('class="attachment-meta">视频');
    expect(html).toContain('📎');
    // Unresolved local attachment keeps the original link text/href.
    expect(html).toContain('href="assets/%E7%BC%BA%E5%A4%B1-bbccddee.pdf"');
    expect(html).toContain('缺附件.pdf');
    // External links still open in a new tab and are never sent to the resolver.
    expect(html).toContain(
      'href="https://example.com/file.pdf" target="_blank" rel="noopener noreferrer"',
    );
    expect(seen).not.toContain('https://example.com/file.pdf');
  });

  it('renders PDF attachment notes instead of local links and embeds decoded Chinese images', async () => {
    let capturedHtml = '';
    class FakePdfDoc implements PdfDocLike {
      addImage = vi.fn();
      addPage = vi.fn();
      output = vi.fn(() => new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer);
    }
    const markdown = [
      '![图 31](assets/墙体样条线轮廓-5d438219.png#znotes-w=240)',
      '',
      '[报告.pdf](assets/报告-1a2b3c4d.pdf "application/pdf")',
      '',
      '[录音.mp3](assets/录音-4d5e6f70.mp3 "audio/mpeg")',
      '',
      '[缺附件.pdf](assets/缺失-bbccddee.pdf "application/pdf")',
    ].join('\n');
    const png = pngDataUrl();
    const resolveImage = vi.fn(async (href: string) => {
      if (href.startsWith('assets/墙')) return { dataUrl: png, mime: 'image/png' };
      if (href === 'assets/报告-1a2b3c4d.pdf') {
        return {
          dataUrl: dataUrlFor('application/pdf', 'PDFDATA'),
          mime: 'application/pdf',
          filename: '报告-1a2b3c4d.pdf',
        };
      }
      if (href === 'assets/录音-4d5e6f70.mp3') {
        return {
          dataUrl: dataUrlFor('audio/mpeg', 'AUDIO'),
          mime: 'audio/mpeg',
          filename: '录音-4d5e6f70.mp3',
        };
      }
      return null;
    });
    const sourceCanvas: PdfCanvasLike = {
      width: PDF_RENDER_WIDTH_PX * 2,
      height: 400,
      getContext: () => ({ getImageData: () => ({ data: [] }) }),
      toDataURL: () => '',
    };
    await renderPdfNote(
      { title: 'PDF 附件', markdown },
      { resolveImage },
      {
        html2canvas: async (element) => {
          capturedHtml = element.innerHTML;
          return sourceCanvas;
        },
        jsPDF: FakePdfDoc,
        waitForImages: async () => {},
        createCanvas: () =>
          ({
            width: 10,
            height: 10,
            getContext: () => ({ drawImage: () => {} }),
            toDataURL: () => 'data:image/jpeg;base64,page',
          }) as PdfCanvasLike,
      },
    );
    expect(capturedHtml).toContain(`<img src="${png}"`);
    expect(capturedHtml).toContain('class="attachment-note"');
    expect(capturedHtml).toContain('附件：报告.pdf');
    expect(capturedHtml).toContain('（PDF');
    expect(capturedHtml).toContain('附件：录音.mp3');
    expect(capturedHtml).toContain('（音频');
    expect(capturedHtml).toContain('附件：缺附件.pdf');
    expect(capturedHtml).not.toContain('href="data:application/pdf');
    expect(capturedHtml).not.toContain('href="assets/');
    expect(capturedHtml).not.toContain('<audio');
  });

  it('summarises attachments and image file names in plain text', async () => {
    const markdown = [
      '![图 31](assets/墙体样条线轮廓-5d438219.png#znotes-w=240)',
      '',
      '[报告.pdf](assets/报告-1a2b3c4d.pdf "application/pdf")',
      '',
      '[录音.mp3](assets/录音-4d5e6f70.mp3 "audio/mpeg")',
      '',
      '[缺附件.pdf](assets/缺失-bbccddee.pdf "application/pdf")',
      '',
      '[外部](https://example.com/file.pdf)',
    ].join('\n');
    const resolveImage = vi.fn(async (href: string) => {
      if (href.startsWith('assets/墙')) return { dataUrl: pngDataUrl(), mime: 'image/png' };
      if (href === 'assets/报告-1a2b3c4d.pdf') {
        return {
          dataUrl: dataUrlFor('application/pdf', 'PDFDATA'),
          mime: 'application/pdf',
          filename: '报告-1a2b3c4d.pdf',
        };
      }
      return null;
    });
    const text = decode(
      (await renderNoteExport('txt', { title: '文本附件', markdown }, { resolveImage })).bytes,
    );
    expect(text).toContain('[图片：图 31]');
    expect(text).toContain('[附件] 报告.pdf（application/pdf）');
    expect(text).toContain('[附件] 录音.mp3（audio/mpeg）');
    expect(text).toContain('[附件] 缺附件.pdf（application/pdf）');
    expect(text).toContain('外部 (https://example.com/file.pdf)');
  });

  it('embeds Chinese images and attachment lines in DOCX (zip media + document.xml)', async () => {
    const markdown = [
      '![图 31](assets/墙体样条线轮廓-5d438219.png#znotes-w=240)',
      '',
      '[报告.pdf](assets/报告-1a2b3c4d.pdf "application/pdf")',
      '',
      '[外部](https://example.com)',
    ].join('\n');
    const seen: string[] = [];
    const resolveImage = vi.fn(async (href: string) => {
      seen.push(href);
      if (href.startsWith('assets/墙')) {
        return { dataUrl: pngDataUrl(120, 60), mime: 'image/png', filename: '墙体样条线轮廓-5d438219.png' };
      }
      if (href === 'assets/报告-1a2b3c4d.pdf') {
        return {
          dataUrl: dataUrlFor('application/pdf', 'PDFDATA'),
          mime: 'application/pdf',
          filename: '报告-1a2b3c4d.pdf',
        };
      }
      return null;
    });
    const result = await renderNoteExport(
      'docx',
      { title: 'DOCX 附件', markdown },
      { resolveImage },
    );
    expect(seen[0]).toBe('assets/墙体样条线轮廓-5d438219.png#znotes-w=240');
    const entries = unzipEntries(result.bytes);
    expect(entries.has('word/document.xml')).toBe(true);
    const media = Array.from(entries.keys()).filter((name) => name.startsWith('word/media/'));
    expect(media.length).toBe(1);
    expect(media[0]).toMatch(/\.png$/i);
    const documentXml = entries.get('word/document.xml')!.toString('utf8');
    expect(documentXml).toContain('📎 附件：报告.pdf（application/pdf');
    expect(documentXml).toContain('<w:hyperlink');
    expect(documentXml).toContain('图 31');
    const rels = entries.get('word/_rels/document.xml.rels')!.toString('utf8');
    expect(rels).toContain('https://example.com');
  });

  it('degrades unsupported DOCX image formats (WebP in jsdom) to a text placeholder', async () => {
    const webpLike = 'data:image/webp;base64,' + btoa('RIFFxxxxWEBPfake');
    const result = await renderNoteExport(
      'docx',
      { title: 'WebP', markdown: '![矢量图](assets/icon-1234abcd.webp)' },
      {
        resolveImage: async () => ({
          dataUrl: webpLike,
          mime: 'image/webp',
          filename: 'icon-1234abcd.webp',
        }),
      },
    );
    const entries = unzipEntries(result.bytes);
    const media = Array.from(entries.keys()).filter((name) => name.startsWith('word/media/'));
    expect(media.length).toBe(0);
    const documentXml = entries.get('word/document.xml')!.toString('utf8');
    expect(documentXml).toContain('[图片：矢量图]');
  });
});

describe('formula export (OMML DOCX, offline HTML fonts, PDF light colors)', () => {
  it('embeds KaTeX woff2 fonts in standalone HTML so formulas render offline', { timeout: 15000 }, async () => {
    const markdown = [
      '行内 $\\frac{a}{b}$ 公式。',
      '',
      '$$',
      '\\sqrt{x^2 + y^2}',
      '$$',
    ].join('\n');
    const html = decode(
      (await renderNoteExport('html', { title: '公式导出', markdown })).bytes,
    );
    expect(html).toContain('class="katex"');
    expect(html).toContain('class="katex-display"');
    expect(html).toContain('@font-face');
    expect(html).toContain('data:font/woff2;base64,');
    expect(html).toContain('KaTeX_Main');
    expect(html).not.toMatch(/url\(fonts\//);
    expect(html).not.toContain('fonts/KaTeX_');
    expect(html).not.toContain('\\frac{a}{b}');
    expect(html).not.toContain('\\sqrt{x^2 + y^2}');
  });

  it('writes native OMML for common LaTeX formulas in DOCX and falls back for invalid ones', { timeout: 15000 }, async () => {
    const markdown = [
      '前文 $\\frac{a}{b}$ 与 $x^2 + y_1$ 以及 $\\sqrt{x}$ 后文。',
      '',
      '$$',
      '\\sum_{i=1}^{n} i',
      '$$',
      '',
      '$$',
      '\\int_0^1 x dx',
      '$$',
      '',
      '$$',
      '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}',
      '$$',
      '',
      '$$',
      '\\begin{cases} x & x>0 \\\\ -x & x\\le 0 \\end{cases}',
      '$$',
      '',
      '$\\left( \\text{中文} + \\alpha \\le \\beta \\right)$',
      '',
      '非法公式 $\\frac{1}{$ 应回退源码。',
    ].join('\n');
    const result = await renderNoteExport('docx', { title: '公式', markdown });
    const entries = unzipEntries(result.bytes);
    const xml = entries.get('word/document.xml')!.toString('utf8');
    expect(xml).toContain('<m:oMath');
    expect(xml).toContain('xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"');
    expect(xml).toContain('<m:f>');
    expect(xml).toContain('<m:sSup>');
    expect(xml).toContain('<m:sSub>');
    expect(xml).toContain('<m:rad>');
    expect(xml).toContain('<m:nary');
    expect(xml).toContain('∑');
    expect(xml).toContain('∫');
    expect(xml).toContain('<m:m>');
    expect(xml).toContain('中文');
    expect(xml).toContain('\\frac{1}{');
    // Inline formula stays in order: text before → oMath → text after.
    const before = xml.indexOf('前文');
    const firstMath = xml.indexOf('<m:oMath');
    const middle = xml.indexOf('与');
    const after = xml.indexOf('后文');
    expect(before).toBeGreaterThan(-1);
    expect(firstMath).toBeGreaterThan(before);
    expect(middle).toBeGreaterThan(firstMath);
    expect(after).toBeGreaterThan(middle);
    // No loose OMML text directly inside m:e (the converter's integral bug).
    expect(xml).not.toMatch(/<\/m:r>dx<\/m:e>/);
    expect(xml).toContain('<m:r><m:t xml:space="preserve">dx</m:t></m:r>');
    const parsedXml = new DOMParser().parseFromString(xml, 'application/xml');
    expect(parsedXml.querySelector('parsererror')).toBeNull();
    expect(parsedXml.getElementsByTagName('m:oMath').length).toBe(8);

    // Equation-numbered display math keeps the number as normal text.
    const eq = await renderNoteExport('docx', { title: '编号', markdown: '$$x^2$$ (1)' });
    const eqXml = unzipEntries(eq.bytes).get('word/document.xml')!.toString('utf8');
    expect(eqXml).toContain('<m:sSup>');
    expect(eqXml).toContain('(1)');
  });

  it('keeps PDF formula export light-on-dark-theme with KaTeX DOM in the container', async () => {
    const root = document.documentElement;
    const previousTheme = root.getAttribute('data-theme');
    const previousRootScheme = root.style.getPropertyValue('color-scheme');
    const previousBodyColor = document.body.style.color;
    const previousBodyScheme = document.body.style.getPropertyValue('color-scheme');
    root.setAttribute('data-theme', 'dark');
    root.style.setProperty('color-scheme', 'dark');
    document.body.style.color = '#ffffff';
    document.body.style.setProperty('color-scheme', 'dark');
    try {
      let captured: HTMLElement | null = null;
      let hostStyle = '';
      const sourceCanvas: PdfCanvasLike = {
        width: PDF_RENDER_WIDTH_PX * 2,
        height: 300,
        getContext: () => ({ getImageData: () => ({ data: [] }) }),
        toDataURL: () => '',
      };
      class FakePdfDoc implements PdfDocLike {
        addImage = vi.fn();
        addPage = vi.fn();
        output = vi.fn(() => new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer);
      }
      await renderPdfNote(
        {
          title: '深色公式',
          markdown: '公式 $\\frac{a}{b}$ 与\n\n$$\n\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}\n$$',
        },
        {},
        {
          html2canvas: async (element) => {
            captured = element;
            hostStyle = element.parentElement?.getAttribute('style') ?? '';
            return sourceCanvas;
          },
          jsPDF: FakePdfDoc,
          waitForImages: async () => {},
          createCanvas: () =>
            ({
              width: 10,
              height: 10,
              getContext: () => ({ drawImage: () => {} }),
              toDataURL: () => 'data:image/jpeg;base64,page',
            }) as PdfCanvasLike,
        },
      );
      expect(captured).not.toBeNull();
      const element = captured!;
      // Shared CSS fixes the export palette regardless of the app theme.
      expect(EXPORT_BASE_CSS).toContain('color: #1f2328');
      expect(EXPORT_BASE_CSS).toContain('color-scheme: light');
      // Host and content container both pin the light palette inline.
      expect(hostStyle).toMatch(/color:\s*(#1f2328|rgb\(31,\s*35,\s*40\))/i);
      expect(hostStyle).toContain('color-scheme: light');
      expect(element.style.getPropertyValue('color-scheme')).toBe('light');
      expect(element.getAttribute('style')).toMatch(/color:\s*(#1f2328|rgb\(31,\s*35,\s*40\))/i);
      expect(element.getAttribute('style')).toContain('background:');
      // KaTeX DOM is present (not source text) and resolved in the container.
      expect(element.querySelector('.katex')).not.toBeNull();
      expect(element.querySelector('.katex-display')).not.toBeNull();
      expect(element.innerHTML).not.toContain('\\frac{a}{b}');
      expect(element.innerHTML).not.toContain('\\begin{pmatrix}');
      // jsdom resolves the injected .znote-export palette to dark text on white.
      const computed = getComputedStyle(element);
      expect(computed.color).toBe('rgb(31, 35, 40)');
      expect(computed.backgroundColor).toBe('rgb(255, 255, 255)');
      const titleElement = element.querySelector<HTMLElement>('.note-title');
      expect(titleElement).not.toBeNull();
      expect(getComputedStyle(titleElement!).color).toBe('rgb(31, 35, 40)');
      expect(EXPORT_BASE_CSS).toMatch(/\.znote-export \.note-title\s*\{[^}]*color: #1f2328/);
      expect(EXPORT_BASE_CSS).toMatch(/\.znote-export th, \.znote-export td\s*\{[^}]*color: #1f2328/);
    } finally {
      if (previousTheme === null) root.removeAttribute('data-theme');
      else root.setAttribute('data-theme', previousTheme);
      if (previousRootScheme) root.style.setProperty('color-scheme', previousRootScheme);
      else root.style.removeProperty('color-scheme');
      document.body.style.color = previousBodyColor;
      if (previousBodyScheme) document.body.style.setProperty('color-scheme', previousBodyScheme);
      else document.body.style.removeProperty('color-scheme');
    }
  });
});

describe('PDF CSP inline-style restoration', () => {
  it('re-applies raw style attributes via CSSOM (CSP blocks parsed inline styles)', () => {
    const fakeStyle = { cssText: '' };
    const fakeElement = {
      getAttribute: (name: string) => (name === 'style' ? 'height: 2.4em; top: -1.2em' : null),
      style: fakeStyle,
    };
    const fakeRoot = {
      querySelectorAll: (selector: string) => (selector === '[style]' ? [fakeElement] : []),
    };
    restoreInlineStyles(fakeRoot as unknown as ParentNode);
    expect(fakeStyle.cssText).toBe('height: 2.4em; top: -1.2em');
  });

  it('copies CSSOM inline styles onto a clone whose style attributes were stripped', () => {
    const source = document.createElement('div');
    source.innerHTML =
      '<span class="vlist" style="height:2.4em;top:-1.2em"><i style="width:3px;border-bottom-width:0.04em"></i></span>';
    const clone = source.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('[style]').forEach((element) => {
      element.removeAttribute('style');
      (element as HTMLElement).style.cssText = '';
    });
    restoreClonedInlineStyles(source, clone);
    const clonedVlist = clone.querySelector<HTMLElement>('.vlist')!;
    expect(clonedVlist.style.height).toBe('2.4em');
    expect(clonedVlist.style.top).toBe('-1.2em');
    const clonedLine = clone.querySelector<HTMLElement>('i')!;
    expect(clonedLine.style.width).toBe('3px');
    expect(clonedLine.style.borderBottomWidth).toBe('0.04em');
  });

  it('restores KaTeX vlist styles in the PDF container and its html2canvas clone', { timeout: 15000 }, async () => {
    const sourceCanvas: PdfCanvasLike = {
      width: PDF_RENDER_WIDTH_PX * 2,
      height: 300,
      getContext: () => ({ getImageData: () => ({ data: [] }) }),
      toDataURL: () => '',
    };
    class FakePdfDoc implements PdfDocLike {
      addImage = vi.fn();
      addPage = vi.fn();
      output = vi.fn(() => new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer);
    }
    let capturedElement: HTMLElement | null = null;
    let capturedOptions: Record<string, unknown> | null = null;
    let cloneResult: {
      cloned: HTMLElement;
      clonedDoc: Document;
    } | null = null;

    await renderPdfNote(
      {
        title: '公式排版',
        markdown: '行内 $\\frac{a}{b}$ 与\n\n$$\n\\sqrt{x^2 + y^2}\n$$',
      },
      {},
      {
        html2canvas: async (element, options) => {
          capturedElement = element;
          capturedOptions = options ?? null;
          const onclone = options?.onclone as
            | ((doc: Document, ref: HTMLElement) => Promise<void> | void)
            | undefined;
          expect(typeof onclone).toBe('function');
          // Simulate html2canvas cloning into an about:blank iframe under the
          // app CSP: clone nodes, then drop every inline style attribute/CSSOM.
          const clonedDoc = document.implementation.createHTMLDocument('clone');
          const cloned = element.cloneNode(true) as HTMLElement;
          clonedDoc.body.appendChild(cloned);
          const strip = (root: HTMLElement): void => {
            if (root.hasAttribute('style')) {
              root.removeAttribute('style');
              root.style.cssText = '';
            }
            root.querySelectorAll('[style]').forEach((node) => {
              node.removeAttribute('style');
              (node as HTMLElement).style.cssText = '';
            });
          };
          strip(cloned);
          expect(cloned.querySelector<HTMLElement>('.vlist')?.style.height).toBe('');
          await onclone?.(clonedDoc, cloned);
          cloneResult = { cloned, clonedDoc };
          return sourceCanvas;
        },
        jsPDF: FakePdfDoc,
        waitForImages: async () => {},
        createCanvas: () =>
          ({
            width: 10,
            height: 10,
            getContext: () => ({ drawImage: () => {} }),
            toDataURL: () => 'data:image/jpeg;base64,page',
          }) as PdfCanvasLike,
      },
    );

    // Main container: real KaTeX output carries inline style attributes that
    // must be applied through CSSOM (vlist height/top, fraction line width).
    expect(capturedElement).not.toBeNull();
    const main = capturedElement!;
    const mainVlist = main.querySelector<HTMLElement>('.vlist');
    expect(mainVlist).not.toBeNull();
    expect(mainVlist!.getAttribute('style')).toContain('height:');
    expect(mainVlist!.style.height).not.toBe('');
    const mainFracLine = main.querySelector<HTMLElement>('.frac-line');
    expect(mainFracLine).not.toBeNull();
    expect(mainFracLine!.style.borderBottomWidth).not.toBe('');
    expect((capturedOptions as Record<string, unknown> | null)?.onclone).toBeTypeOf('function');

    // Clone (after simulated CSP stripping): onclone restored every inline
    // style via CSSOM, including the root light palette, and installed the
    // export stylesheet without relying on an inline <style> under CSP.
    expect(cloneResult).not.toBeNull();
    const { cloned, clonedDoc } = cloneResult!;
    const clonedVlist = cloned.querySelector<HTMLElement>('.vlist');
    expect(clonedVlist).not.toBeNull();
    expect(clonedVlist!.style.height).toBe(mainVlist!.style.height);
    expect(clonedVlist!.style.top).toBe(mainVlist!.style.top);
    const clonedFracLine = cloned.querySelector<HTMLElement>('.frac-line');
    expect(clonedFracLine).not.toBeNull();
    expect(clonedFracLine!.style.borderBottomWidth).toBe(
      mainFracLine!.style.borderBottomWidth,
    );
    expect(cloned.style.getPropertyValue('color-scheme')).toBe('light');
    expect(cloned.style.color).not.toBe('');
    const adopted = clonedDoc.adoptedStyleSheets;
    const clonedCss =
      adopted && adopted.length > 0
        ? Array.from(adopted)
            .map((sheet) =>
              Array.from(sheet.cssRules)
                .map((rule) => rule.cssText)
                .join('\n'),
            )
            .join('\n')
        : Array.from(clonedDoc.querySelectorAll('style'))
            .map((style) => style.textContent ?? '')
            .join('\n');
    expect(clonedCss).toContain('.znote-export');
    expect(clonedCss).toContain('color: #1f2328');
    expect(cloned.querySelector('.katex')).not.toBeNull();
  });
});
