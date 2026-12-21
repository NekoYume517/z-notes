/**
 * Formats offered by the editor's "导出为" submenu.
 *
 * This module is dependency-free on purpose: the menus and the shell import
 * its types/metadata, while the heavy renderers (`docx`, `pdf`, `markdown-it`,
 * `katex`, ...) are pulled in through dynamic `import()` only when the user
 * actually exports. That keeps them out of both first-paint bundles.
 */

export type ExportFormat = 'md' | 'html' | 'docx' | 'pdf' | 'txt';

export interface ExportFormatInfo {
  id: ExportFormat;
  /** Menu label, e.g. `Markdown (.md)`. */
  label: string;
  /** Short human name used in notices, e.g. `Markdown`. */
  name: string;
  extension: string;
  mime: string;
  /** Native save-dialog filter name. */
  filterName: string;
}

export const EXPORT_FORMATS: readonly ExportFormatInfo[] = [
  {
    id: 'md',
    label: 'Markdown (.md)',
    name: 'Markdown',
    extension: 'md',
    mime: 'text/markdown;charset=utf-8',
    filterName: 'Markdown',
  },
  {
    id: 'html',
    label: 'HTML (.html)',
    name: 'HTML',
    extension: 'html',
    mime: 'text/html;charset=utf-8',
    filterName: 'HTML',
  },
  {
    id: 'docx',
    label: 'Word (.docx)',
    name: 'Word',
    extension: 'docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    filterName: 'Word 文档',
  },
  {
    id: 'pdf',
    label: 'PDF (.pdf)',
    name: 'PDF',
    extension: 'pdf',
    mime: 'application/pdf',
    filterName: 'PDF 文档',
  },
  {
    id: 'txt',
    label: '纯文本 (.txt)',
    name: '纯文本',
    extension: 'txt',
    mime: 'text/plain;charset=utf-8',
    filterName: '纯文本',
  },
];

export function exportFormatInfo(format: ExportFormat): ExportFormatInfo {
  const info = EXPORT_FORMATS.find((item) => item.id === format);
  if (!info) throw new Error(`不支持的导出格式：${format}`);
  return info;
}

/** A local attachment resolved to a self-contained data URL. */
export interface ExportImage {
  dataUrl: string;
  filename?: string;
  mime?: string;
}

export type ExportImageResolver = (
  href: string,
) => Promise<ExportImage | null> | ExportImage | null;

export interface NoteExportInput {
  title: string;
  markdown: string;
}

export interface NoteExportRenderDeps {
  /** Resolve `assets/<name>` references to data URLs; failures degrade gracefully. */
  resolveImage?: ExportImageResolver;
}

export interface RenderedExport {
  format: ExportFormat;
  bytes: Uint8Array;
  mime: string;
}

/** Collapse line breaks and blank titles into one safe document title. */
export function normalizeNoteTitle(title: string | null | undefined): string {
  const cleaned = (title ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return cleaned || '未命名';
}

/**
 * Make a filename safe on Windows, macOS and Linux. Characters the OS rejects
 * become `_`, trailing dots/spaces are dropped and over-long titles are cut to
 * 80 characters (a generous file-name budget shared across all formats).
 */
export function sanitizeExportFilename(title: string | null | undefined): string {
  const cleaned = normalizeNoteTitle(title)
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  const limited = Array.from(cleaned).slice(0, 80).join('').trim().replace(/[. ]+$/g, '');
  return limited || '未命名';
}

/** Suggested filename including the format extension. */
export function exportFilename(title: string | null | undefined, format: ExportFormat): string {
  return `${sanitizeExportFilename(title)}.${exportFormatInfo(format).extension}`;
}

/**
 * The Markdown export: a `# Title` heading followed by the note body exactly
 * as the editor serialized it (only trailing blank space is trimmed).
 */
export function buildExportMarkdown(input: NoteExportInput): string {
  const heading = `# ${normalizeNoteTitle(input.title)}`;
  const body = (input.markdown ?? '').replace(/^\s*\n/, '').replace(/\s+$/, '');
  return body ? `${heading}\n\n${body}\n` : `${heading}\n`;
}

export function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
