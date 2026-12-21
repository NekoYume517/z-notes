/**
 * Word (.docx) export built with the pure-JS `docx` library.
 *
 * Markdown tokens are mapped onto WordprocessingML elements: title + headings,
 * bold/italic/strikethrough, inline code, links, bullet/ordered/task lists,
 * blockquotes, fenced code blocks, GFM tables, horizontal rules, images
 * (embedded from data URLs, scaled to the A4 text column) and formulas
 * (gracefully degraded to their LaTeX source in a math font).
 */
import type { Token } from 'markdown-it';

import {
  MAX_EMBEDDED_ATTACHMENT_BYTES,
  attachmentMimeLabel,
  dataUrlByteSize,
  formatFileSize,
  type ExportImage,
  type NoteExportInput,
  type NoteExportRenderDeps,
} from './formats';
import {
  attachmentInfoFromToken,
  createExportMarkdownIt,
  getAttr,
  isMathToken,
  mathDisplayMode,
  prepareExportTokens,
  type ExportAttachmentInfo,
} from './markdown';

const TEXT_FONT = {
  ascii: 'Calibri',
  hAnsi: 'Calibri',
  eastAsia: 'Microsoft YaHei',
  cs: 'Microsoft YaHei',
};
const MONO_FONT = 'Consolas';
const MATH_FONT = 'Cambria Math';

export function decodeDataUrl(
  dataUrl: string,
): { bytes: Uint8Array; mime: string } | null {
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i.exec(dataUrl ?? '');
  if (!match) return null;
  const mime = (match[1] || 'application/octet-stream').toLowerCase();
  try {
    if (match[2]) {
      const binary = atob(match[3]);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      return { bytes, mime };
    }
    const decoded = decodeURIComponent(match[3]);
    return { bytes: new TextEncoder().encode(decoded), mime };
  } catch {
    return null;
  }
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  let out = '';
  for (let index = 0; index < length && start + index < bytes.length; index += 1) {
    out += String.fromCharCode(bytes[start + index]);
  }
  return out;
}

function u16be(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 8) | bytes[offset + 1]) >>> 0;
}

function u32be(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0)
  );
}

function u16le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] | (bytes[offset + 1] << 8)) >>> 0;
}

function u32le(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0)
  );
}

/** Best-effort pixel dimensions from common raster headers (null if unknown). */
export function imageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length >= 24 && ascii(bytes, 1, 3) === 'PNG') {
    const width = u32be(bytes, 16);
    const height = u32be(bytes, 20);
    if (width > 0 && height > 0) return { width, height };
  }
  if (bytes.length >= 10 && ascii(bytes, 0, 3) === 'GIF') {
    const width = u16le(bytes, 6);
    const height = u16le(bytes, 8);
    if (width > 0 && height > 0) return { width, height };
  }
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const width = Math.abs(u32le(bytes, 18));
    const height = Math.abs(u32le(bytes, 22));
    if (width > 0 && height > 0) return { width, height };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const length = u16be(bytes, offset + 2);
      if (length < 2) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = u16be(bytes, offset + 5);
        const width = u16be(bytes, offset + 7);
        if (width > 0 && height > 0) return { width, height };
        break;
      }
      offset += 2 + length;
    }
  }
  if (bytes.length >= 30 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    const chunk = ascii(bytes, 12, 4);
    if (chunk === 'VP8X') {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === 'VP8 ') {
      const width = u16le(bytes, 26) & 0x3fff;
      const height = u16le(bytes, 28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === 'VP8L' && bytes.length >= 25) {
      const bits = u32le(bytes, 21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height };
    }
  }
  return null;
}

type DocxRasterType = 'png' | 'jpg' | 'gif' | 'bmp';

export function docxImageType(bytes: Uint8Array, mime: string): DocxRasterType | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG') return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.length >= 4 && ascii(bytes, 0, 3) === 'GIF') return 'gif';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  const normalized = mime.toLowerCase();
  if (normalized === 'image/png') return 'png';
  if (normalized === 'image/jpeg' || normalized === 'image/jpg') return 'jpg';
  if (normalized === 'image/gif') return 'gif';
  if (normalized === 'image/bmp') return 'bmp';
  return null;
}

/**
 * Convert a browser-decodable image (WebP/SVG/AVIF/...) to PNG bytes through
 * `Image` + canvas. Returns null in environments without a 2D canvas (jsdom,
 * tests, headless SSR), so the caller can fall back to a text placeholder.
 */
async function rasterizeImageDataUrlToPng(dataUrl: string): Promise<Uint8Array | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null;
  // jsdom exposes `canvas` but has no 2D backend (and logs a not-implemented
  // error when getContext is called), so skip conversion in test DOMs.
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return null;
  let canvas: HTMLCanvasElement;
  try {
    canvas = document.createElement('canvas');
  } catch {
    return null;
  }
  try {
    if (!canvas.getContext || !canvas.getContext('2d')) return null;
  } catch {
    return null;
  }
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = dataUrl;
    const loaded = new Promise<void>((resolve, reject) => {
      if (typeof image.decode === 'function') {
        image.decode().then(resolve, reject);
        return;
      }
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('image load failed'));
    });
    await Promise.race([
      loaded,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('image load timeout')), 5000),
      ),
    ]);
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (!width || !height) return null;
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.drawImage(image, 0, 0);
    const pngUrl = canvas.toDataURL('image/png');
    const decoded = decodeDataUrl(pngUrl);
    return decoded && decoded.mime === 'image/png' ? decoded.bytes : null;
  } catch {
    return null;
  }
}

interface DocxImageMeta {
  image?: ExportImage | null;
  width?: number | null;
  docxImage?: { bytes: Uint8Array; type: DocxRasterType } | null;
}

interface DocxMathMeta {
  ommlXml?: string | null;
  mathSource?: string;
}

type KatexMathMlRenderer = {
  renderToString(source: string, options?: Record<string, unknown>): string;
};
type Mml2OmmlFn = (mml: string, options?: { disableDecode?: boolean }) => string;

/** Pull the `<math>…</math>` element out of KaTeX's MathML output (drop `<annotation>`). */
export function extractKatexMathMl(rendered: string): string | null {
  const start = rendered.indexOf('<math');
  const end = rendered.lastIndexOf('</math>');
  if (start < 0 || end <= start) return null;
  return rendered
    .slice(start, end + '</math>'.length)
    .replace(/<annotation[\s\S]*?<\/annotation>/g, '');
}

/**
 * mathml2omml occasionally emits loose text nodes directly under `m:e` (for
 * example the `dx` tail of an integral). Wrap any text not already inside
 * `m:t`/`w:t` in `<m:r><m:t xml:space="preserve">…</m:t></m:r>` so the OMML
 * stays schema-friendly for Word.
 */
export function wrapLooseOmmlText(omml: string): string {
  const tokenPattern = /<[^>]+>|[^<]+/g;
  const out: string[] = [];
  const stack: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(omml)) !== null) {
    const chunk = match[0];
    if (chunk.startsWith('<')) {
      if (/^<\//.test(chunk)) {
        const close = /^<\/([^\s>]+)/.exec(chunk);
        if (close) {
          const index = stack.lastIndexOf(close[1]);
          if (index >= 0) stack.length = index;
          else if (stack.length > 0) stack.pop();
        }
      } else if (!/^<\?/.test(chunk) && !/^<!/.test(chunk) && !/\/>$/.test(chunk)) {
        const open = /^<([^\s/>]+)/.exec(chunk);
        if (open) stack.push(open[1]);
      }
      out.push(chunk);
    } else if (chunk.trim().length === 0) {
      out.push(chunk);
    } else {
      const parent = stack[stack.length - 1] ?? '';
      if (parent === 'm:t' || parent === 'w:t') {
        out.push(chunk);
      } else {
        out.push(`<m:r><m:t xml:space="preserve">${chunk}</m:t></m:r>`);
      }
    }
  }
  return out.join('');
}

function findClose(tokens: Token[], openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    const nesting = tokens[index].nesting;
    if (nesting === 1) depth += 1;
    else if (nesting === -1) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return tokens.length - 1;
}

const HEADING_BY_LEVEL = ['HEADING_1', 'HEADING_2', 'HEADING_3', 'HEADING_4', 'HEADING_5', 'HEADING_6'] as const;

export async function renderDocxNote(
  input: NoteExportInput,
  deps: NoteExportRenderDeps = {},
): Promise<Uint8Array> {
  const docx = await import('docx');
  const md = await createExportMarkdownIt();
  const tokens = await prepareExportTokens(md, input.markdown, deps.resolveImage);

  // Pre-decode images: pass PNG/JPG/GIF/BMP through, rasterise WebP/SVG/AVIF
  // via canvas to PNG when available, otherwise leave the placeholder path.
  const imageJobs: Array<Promise<void>> = [];
  const visitImages = (list: Token[]): void => {
    for (const token of list) {
      if (token.type === 'image') {
        imageJobs.push(
          (async () => {
            const meta = (token.meta ?? {}) as DocxImageMeta;
            const image = meta.image;
            if (!image?.dataUrl) return;
            if (dataUrlByteSize(image.dataUrl) > MAX_EMBEDDED_ATTACHMENT_BYTES) return;
            const decoded = decodeDataUrl(image.dataUrl);
            if (!decoded) return;
            const directType = docxImageType(decoded.bytes, image.mime || decoded.mime);
            if (directType) {
              meta.docxImage = { bytes: decoded.bytes, type: directType };
              token.meta = meta as unknown as Record<string, unknown>;
              return;
            }
            const pngBytes = await rasterizeImageDataUrlToPng(image.dataUrl);
            if (pngBytes) {
              meta.docxImage = { bytes: pngBytes, type: 'png' };
              token.meta = meta as unknown as Record<string, unknown>;
            }
          })(),
        );
      }
      if (token.children) visitImages(token.children);
    }
  };
  visitImages(tokens);
  await Promise.all(imageJobs);

  const {
    Document,
    Packer,
    Paragraph,
    TextRun,
    HeadingLevel,
    ExternalHyperlink,
    ImageRun,
    ImportedXmlComponent,
    Table,
    TableRow,
    TableCell,
    WidthType,
    BorderStyle,
    ShadingType,
    AlignmentType,
    LevelFormat,
  } = docx;

  type DocxParagraph = InstanceType<typeof Paragraph>;
  type DocxTable = InstanceType<typeof Table>;
  type DocxChild = DocxParagraph | DocxTable;
  type DocxInline = InstanceType<typeof TextRun> | InstanceType<typeof ExternalHyperlink> | InstanceType<typeof ImageRun>;

  // Convert LaTeX formulas to native Office Math (OMML): KaTeX MathML →
  // mathml2omml → ImportedXmlComponent. Invalid formulas or converter
  // failures leave `ommlXml` null so the renderers fall back to source text.
  const mathTokens: Token[] = [];
  const visitMath = (list: Token[]): void => {
    for (const token of list) {
      if (isMathToken(token.type)) mathTokens.push(token);
      if (token.children) visitMath(token.children);
    }
  };
  visitMath(tokens);
  if (mathTokens.length > 0) {
    let katexRenderer: KatexMathMlRenderer | null = null;
    let mml2omml: Mml2OmmlFn | null = null;
    try {
      const [katexModule, ommlModule] = await Promise.all([
        import('katex'),
        import('mathml2omml'),
      ]);
      const katexCandidate = ((katexModule as unknown as { default?: KatexMathMlRenderer }).default ??
        katexModule) as unknown as KatexMathMlRenderer;
      if (typeof katexCandidate?.renderToString === 'function') katexRenderer = katexCandidate;
      const converter = (ommlModule as unknown as { mml2omml?: Mml2OmmlFn }).mml2omml;
      if (typeof converter === 'function') mml2omml = converter;
    } catch {
      /* Fall back to LaTeX source text below. */
    }
    await Promise.all(
      mathTokens.map(async (token) => {
        const latex = (token.content ?? '').trim();
        const baseMeta = (token.meta ?? {}) as Record<string, unknown>;
        let ommlXml: string | null = null;
        if (latex && katexRenderer && mml2omml) {
          try {
            const rendered = katexRenderer.renderToString(latex, {
              output: 'mathml',
              displayMode: mathDisplayMode(token.type),
              throwOnError: false,
              strict: 'ignore',
            });
            const mathml = extractKatexMathMl(rendered);
            if (mathml) {
              const converted = mml2omml(mathml);
              if (
                converted &&
                converted.includes('<m:oMath') &&
                converted.includes('</m:oMath>')
              ) {
                const sanitized = wrapLooseOmmlText(converted);
                // Validate that docx's XML importer can parse the OMML.
                ImportedXmlComponent.fromXmlString(sanitized);
                ommlXml = sanitized;
              }
            }
          } catch {
            ommlXml = null;
          }
        }
        token.meta = { ...baseMeta, ommlXml, mathSource: latex };
      }),
    );
  }

  const MAX_IMAGE_WIDTH = 600;
  const QUOTE_BORDER = {
    left: { style: BorderStyle.SINGLE, size: 12, space: 8, color: 'D0D7DE' },
  };
  const TABLE_BORDER = {
    style: BorderStyle.SINGLE,
    size: 4,
    color: 'D0D7DE',
  };

  function attachmentDocxLine(info: ExportAttachmentInfo): string {
    const size = info.resolved?.dataUrl ? dataUrlByteSize(info.resolved.dataUrl) : 0;
    const sizePart = size > 0 ? ` · ${formatFileSize(size)}` : '';
    const captionPart = info.caption ? ` · ${info.caption}` : '';
    return `📎 附件：${info.filename}（${attachmentMimeLabel(info.mime, info.filename)}${sizePart}${captionPart}）`;
  }

  function mathInline(token: Token): DocxInline {
    const meta = (token.meta ?? {}) as DocxMathMeta;
    if (meta.ommlXml) {
      try {
        return ImportedXmlComponent.fromXmlString(meta.ommlXml) as unknown as DocxInline;
      } catch {
        /* Fall back to the source text in a math font. */
      }
    }
    return new TextRun({
      text: (token.content ?? '').trim(),
      font: MATH_FONT,
      color: '374151',
    });
  }

  function mathBlockParagraph(
    token: Token,
    quoteDepth: number,
    extraLeft = 0,
  ): DocxParagraph {
    const meta = (token.meta ?? {}) as DocxMathMeta;
    const runs: DocxInline[] = [];
    if (meta.ommlXml) {
      try {
        runs.push(ImportedXmlComponent.fromXmlString(meta.ommlXml) as unknown as DocxInline);
      } catch {
        runs.push(
          new TextRun({ text: (token.content ?? '').trim(), font: MATH_FONT, color: '374151' }),
        );
      }
    } else {
      runs.push(
        new TextRun({ text: (token.content ?? '').trim(), font: MATH_FONT, color: '374151' }),
      );
    }
    if (token.type === 'math_block_eqno' && token.info) {
      runs.push(new TextRun({ text: `  (${token.info})`, color: '57606A' }));
    }
    return new Paragraph({
      children: runs,
      alignment: AlignmentType.CENTER,
      ...quoteExtras(quoteDepth, extraLeft),
    });
  }

  function imageInline(token: Token): DocxInline {
    const meta = (token.meta ?? {}) as DocxImageMeta;
    const alt = (token.content ?? '').trim();
    const image = meta.image;
    const altLabel = alt || image?.filename || '';
    const placeholder = () =>
      new TextRun({
        text: altLabel ? `[图片：${altLabel}]` : '[图片]',
        italics: true,
        color: '6B7280',
      });
    const prepared = meta.docxImage;
    if (!prepared) return placeholder();
    const dims = imageDimensions(prepared.bytes);
    let width = meta.width && meta.width > 0 ? meta.width : dims ? dims.width : 480;
    const ratio = dims && dims.width > 0 ? dims.height / dims.width : 0.75;
    if (width > MAX_IMAGE_WIDTH) width = MAX_IMAGE_WIDTH;
    width = Math.max(16, Math.round(width));
    let height = Math.max(16, Math.round(width * ratio));
    if (height > 800) {
      height = 800;
      width = Math.max(16, Math.round(height / ratio));
    }
    return new ImageRun({
      type: prepared.type,
      data: prepared.bytes,
      transformation: { width, height },
      altText: {
        name: alt || image?.filename || 'image',
        description: alt || image?.filename || 'image',
        title: alt || undefined,
      },
    });
  }

  function buildInline(
    inline: Token | undefined,
    quoteDepth: number,
    forceBold = false,
  ): DocxInline[] {
    const out: DocxInline[] = [];
    if (!inline?.children) return out;
    const marks = { bold: 0, italics: 0, strike: 0 };
    type LinkFrame =
      | { kind: 'link'; href: string; external: boolean; startIndex: number }
      | { kind: 'attachment'; info: ExportAttachmentInfo; startIndex: number };
    const links: LinkFrame[] = [];

    const makeText = (text: string, extra: Record<string, unknown> = {}): InstanceType<typeof TextRun> => {
      const inExternalLink = links.some((link) => link.kind === 'link' && link.external);
      const bold = forceBold || marks.bold > 0;
      return new TextRun({
        text,
        bold: bold || undefined,
        italics: marks.italics > 0 || undefined,
        strike: marks.strike > 0 || undefined,
        ...(inExternalLink ? { color: '0563C1', underline: {} } : {}),
        ...(quoteDepth > 0 ? { color: '57606A' } : {}),
        ...extra,
      });
    };

    for (const child of inline.children) {
      switch (child.type) {
        case 'strong_open':
          marks.bold += 1;
          break;
        case 'strong_close':
          marks.bold = Math.max(0, marks.bold - 1);
          break;
        case 'em_open':
          marks.italics += 1;
          break;
        case 'em_close':
          marks.italics = Math.max(0, marks.italics - 1);
          break;
        case 's_open':
          marks.strike += 1;
          break;
        case 's_close':
          marks.strike = Math.max(0, marks.strike - 1);
          break;
        case 'text':
          if (child.content) out.push(makeText(child.content));
          break;
        case 'code_inline':
          out.push(
            makeText(child.content, {
              font: MONO_FONT,
              size: 20,
              shading: { type: ShadingType.CLEAR, fill: 'F3F4F6' },
            }),
          );
          break;
        case 'softbreak':
          out.push(makeText(' '));
          break;
        case 'hardbreak':
          out.push(new TextRun({ text: '', break: 1 }));
          break;
        case 'task_checkbox':
          break;
        case 'image':
          out.push(imageInline(child));
          break;
        case 'link_open': {
          const attachment = attachmentInfoFromToken(child);
          if (attachment) {
            links.push({ kind: 'attachment', info: attachment, startIndex: out.length });
            break;
          }
          const href = getAttr(child, 'href') ?? '';
          links.push({
            kind: 'link',
            href,
            external: /^(?:https?:|mailto:)/i.test(href.trim()),
            startIndex: out.length,
          });
          break;
        }
        case 'link_close': {
          const link = links.pop();
          if (!link) break;
          const inner = out.splice(link.startIndex);
          if (link.kind === 'attachment') {
            out.push(new TextRun({ text: attachmentDocxLine(link.info), color: '374151' }));
          } else if (link.external) {
            const textOnly = inner.every((item) => item instanceof TextRun);
            if (textOnly) {
              const children = inner.length > 0
                ? (inner as Array<InstanceType<typeof TextRun>>)
                : [new TextRun({ text: link.href, color: '0563C1', underline: {} })];
              out.push(new ExternalHyperlink({ link: link.href, children }));
            } else {
              out.push(...inner);
              out.push(makeText(` (${link.href})`));
            }
          } else {
            out.push(...inner);
          }
          break;
        }
        default:
          if (isMathToken(child.type)) {
            out.push(mathInline(child));
          }
          break;
      }
    }
    return out;
  }

  function quoteExtras(quoteDepth: number, extraLeft = 0): Record<string, unknown> {
    if (quoteDepth <= 0) return extraLeft > 0 ? { indent: { left: extraLeft } } : {};
    return {
      border: QUOTE_BORDER,
      indent: { left: extraLeft + 360 * quoteDepth },
    };
  }

  function codeParagraph(code: string, quoteDepth: number, extraLeft = 0): DocxParagraph {
    const lines = code.replace(/\n$/, '').split('\n');
    const runs: Array<InstanceType<typeof TextRun>> = [];
    lines.forEach((line, index) => {
      runs.push(
        new TextRun({
          text: line.length > 0 ? line : '',
          font: MONO_FONT,
          size: 20,
          color: '24292F',
          break: index > 0 ? 1 : undefined,
        }),
      );
    });
    return new Paragraph({
      children: runs,
      shading: { type: ShadingType.CLEAR, fill: 'F6F8FA' },
      spacing: { before: 80, after: 120, line: 260 },
      indent: { left: 120 + extraLeft + 360 * quoteDepth },
    });
  }

  function buildTable(start: number, end: number, quoteDepth: number): DocxTable | null {
    const rows: Array<InstanceType<typeof TableRow>> = [];
    let cells: Array<InstanceType<typeof TableCell>> = [];
    let inHeader = false;
    for (let index = start + 1; index < end; index += 1) {
      const token = tokens[index];
      if (token.type === 'thead_open') {
        inHeader = true;
        continue;
      }
      if (token.type === 'thead_close') {
        inHeader = false;
        continue;
      }
      if (token.type === 'tr_open') {
        cells = [];
        continue;
      }
      if (token.type === 'tr_close') {
        if (cells.length > 0) rows.push(new TableRow({ children: cells }));
        continue;
      }
      if (token.type === 'th_open' || token.type === 'td_open') {
        const header = token.type === 'th_open' || inHeader;
        const close = findClose(tokens, index);
        const inline = tokens[index + 1];
        const runs = buildInline(inline && inline.type === 'inline' ? inline : undefined, quoteDepth, header);
        const paragraph = new Paragraph({
          children: runs.length > 0 ? runs : [new TextRun({ text: '' })],
          spacing: { before: 20, after: 20, line: 280 },
        });
        cells.push(
          new TableCell({
            children: [paragraph],
            shading: header ? { type: ShadingType.CLEAR, fill: 'F3F4F6' } : undefined,
          }),
        );
        index = close;
      }
    }
    if (rows.length === 0) return null;
    return new Table({
      rows,
      width: { size: 100, type: WidthType.PERCENTAGE },
      borders: {
        top: TABLE_BORDER,
        bottom: TABLE_BORDER,
        left: TABLE_BORDER,
        right: TABLE_BORDER,
        insideHorizontal: TABLE_BORDER,
        insideVertical: TABLE_BORDER,
      },
    });
  }

  interface BlockContext {
    quoteDepth: number;
  }

  function parseList(
    listToken: Token,
    openIndex: number,
    closeIndex: number,
    listLevel: number,
    quoteDepth: number,
  ): DocxChild[] {
    const ordered = listToken.type === 'ordered_list_open';
    const elements: DocxChild[] = [];
    let index = openIndex + 1;
    let itemNumber = ordered ? Number(getAttr(listToken, 'start') ?? '1') || 1 : 1;
    const level = Math.min(listLevel, 8);

    while (index < closeIndex) {
      const item = tokens[index];
      if (item.type !== 'list_item_open') {
        index += 1;
        continue;
      }
      const itemClose = findClose(tokens, index);
      const meta = item.meta as { task?: boolean; checked?: boolean } | null;
      const isTask = !!meta?.task;
      const checked = !!meta?.checked;
      const marker = isTask ? (checked ? '☑ ' : '☐ ') : ordered ? `${itemNumber}. ` : '';
      const left = 360 * (listLevel + 1);
      let firstBlock = true;
      let probe = index + 1;

      while (probe < itemClose) {
        const child = tokens[probe];
        if (child.type === 'paragraph_open') {
          const close = findClose(tokens, probe);
          const inline = tokens[probe + 1];
          const runs = buildInline(inline && inline.type === 'inline' ? inline : undefined, quoteDepth);
          if (firstBlock) {
            if (marker) {
              runs.unshift(
                new TextRun({
                  text: marker,
                  bold: isTask ? true : undefined,
                  color: isTask ? (checked ? '2563EB' : '6B7280') : undefined,
                }),
              );
            }
            if (isTask || ordered) {
              elements.push(
                new Paragraph({
                  children: runs,
                  spacing: { after: 40, line: 300 },
                  ...quoteExtras(quoteDepth, left),
                }),
              );
            } else {
              elements.push(
                new Paragraph({
                  children: runs,
                  numbering: { reference: 'znotes-bullets', level },
                  spacing: { after: 40, line: 300 },
                  ...quoteExtras(quoteDepth),
                }),
              );
            }
            firstBlock = false;
          } else {
            elements.push(
              new Paragraph({
                children: runs,
                spacing: { after: 40, line: 300 },
                ...quoteExtras(quoteDepth, left + 240),
              }),
            );
          }
          probe = close + 1;
          continue;
        }
        if (child.type === 'bullet_list_open' || child.type === 'ordered_list_open') {
          const close = findClose(tokens, probe);
          elements.push(
            ...parseList(child, probe, close, Math.min(listLevel + 1, 8), quoteDepth),
          );
          probe = close + 1;
          continue;
        }
        if (child.type === 'fence' || child.type === 'code_block') {
          elements.push(codeParagraph(child.content, quoteDepth, left));
          probe += 1;
          continue;
        }
        if (child.type === 'blockquote_open') {
          const close = findClose(tokens, probe);
          elements.push(...buildBlocks(probe + 1, close, { quoteDepth: quoteDepth + 1 }));
          probe = close + 1;
          continue;
        }
        if (isMathToken(child.type)) {
          elements.push(mathBlockParagraph(child, quoteDepth, left));
          probe += 1;
          continue;
        }
        probe += 1;
      }
      if (firstBlock) {
        const runs = marker ? [new TextRun({ text: marker.trim() })] : [];
        elements.push(
          new Paragraph({
            children: runs,
            ...(isTask || ordered
              ? quoteExtras(quoteDepth, left)
              : { numbering: { reference: 'znotes-bullets', level }, ...quoteExtras(quoteDepth) }),
          }),
        );
      }
      index = itemClose + 1;
      itemNumber += 1;
    }
    return elements;
  }

  function buildBlocks(start: number, end: number, ctx: BlockContext): DocxChild[] {
    const children: DocxChild[] = [];
    let index = start;
    while (index < end) {
      const token = tokens[index];
      if (token.type === 'heading_open') {
        const close = findClose(tokens, index);
        const level = Math.min(6, Math.max(1, Number(token.tag.slice(1)) || 1));
        const inline = tokens[index + 1];
        const runs = buildInline(inline && inline.type === 'inline' ? inline : undefined, ctx.quoteDepth);
        children.push(
          new Paragraph({
            heading: HeadingLevel[HEADING_BY_LEVEL[level - 1]],
            children: runs,
            ...quoteExtras(ctx.quoteDepth),
          }),
        );
        index = close + 1;
        continue;
      }
      if (token.type === 'paragraph_open') {
        const close = findClose(tokens, index);
        const inline = tokens[index + 1];
        const runs = buildInline(inline && inline.type === 'inline' ? inline : undefined, ctx.quoteDepth);
        if (runs.length > 0) {
          children.push(new Paragraph({ children: runs, ...quoteExtras(ctx.quoteDepth) }));
        }
        index = close + 1;
        continue;
      }
      if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') {
        const close = findClose(tokens, index);
        children.push(...parseList(token, index, close, 0, ctx.quoteDepth));
        index = close + 1;
        continue;
      }
      if (token.type === 'blockquote_open') {
        const close = findClose(tokens, index);
        children.push(...buildBlocks(index + 1, close, { quoteDepth: ctx.quoteDepth + 1 }));
        index = close + 1;
        continue;
      }
      if (token.type === 'fence' || token.type === 'code_block') {
        if (token.content.replace(/\n$/, '').length > 0) {
          children.push(codeParagraph(token.content, ctx.quoteDepth));
        }
        index += 1;
        continue;
      }
      if (token.type === 'table_open') {
        const close = findClose(tokens, index);
        const table = buildTable(index, close, ctx.quoteDepth);
        if (table) children.push(table);
        index = close + 1;
        continue;
      }
      if (token.type === 'hr') {
        children.push(
          new Paragraph({
            children: [],
            border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'D0D7DE', space: 1 } },
            spacing: { before: 120, after: 160 },
          }),
        );
        index += 1;
        continue;
      }
      if (isMathToken(token.type)) {
        const mathMeta = (token.meta ?? {}) as DocxMathMeta;
        if (token.content.trim() || mathMeta.ommlXml) {
          children.push(mathBlockParagraph(token, ctx.quoteDepth));
        }
        index += 1;
        continue;
      }
      index += 1;
    }
    return children;
  }

  const title = (input.title ?? '').replace(/[\r\n\t]+/g, ' ').trim() || '未命名';
  const children: DocxChild[] = [
    new Paragraph({
      heading: HeadingLevel.TITLE,
      children: [new TextRun({ text: title })],
    }),
    ...buildBlocks(0, tokens.length, { quoteDepth: 0 }),
  ];
  if (children.length === 1) {
    children.push(new Paragraph({ children: [] }));
  }

  const bulletLevels = Array.from({ length: 9 }, (_, level) => ({
    level,
    format: LevelFormat.BULLET,
    text: level % 2 === 0 ? '•' : '◦',
    alignment: AlignmentType.LEFT,
    style: {
      paragraph: {
        indent: { left: 360 * (level + 1), hanging: 240 },
      },
    },
  }));

  const doc = new Document({
    title,
    creator: 'Z-Notes',
    styles: {
      default: {
        document: {
          run: { font: TEXT_FONT, size: 22, color: '1F2328' },
          paragraph: { spacing: { after: 120, line: 300 } },
        },
        title: {
          run: { font: TEXT_FONT, size: 44, bold: true, color: '1F2328' },
          paragraph: { spacing: { after: 240 } },
        },
        heading1: {
          run: { font: TEXT_FONT, size: 36, bold: true, color: '1F2328' },
          paragraph: { spacing: { before: 240, after: 120 } },
        },
        heading2: {
          run: { font: TEXT_FONT, size: 30, bold: true, color: '1F2328' },
          paragraph: { spacing: { before: 200, after: 100 } },
        },
        heading3: {
          run: { font: TEXT_FONT, size: 26, bold: true, color: '1F2328' },
          paragraph: { spacing: { before: 180, after: 80 } },
        },
        heading4: { run: { font: TEXT_FONT, size: 24, bold: true, color: '1F2328' } },
        heading5: { run: { font: TEXT_FONT, size: 22, bold: true, color: '1F2328' } },
        heading6: { run: { font: TEXT_FONT, size: 20, bold: true, color: '57606A' } },
      },
    },
    numbering: {
      config: [{ reference: 'znotes-bullets', levels: bulletLevels }],
    },
    sections: [
      {
        properties: {
          page: {
            size: { width: 11906, height: 16838 },
            margin: { top: 1134, bottom: 1134, left: 1134, right: 1134 },
          },
        },
        children,
      },
    ],
  });

  const buffer = await Packer.toArrayBuffer(doc);
  return new Uint8Array(buffer);
}
