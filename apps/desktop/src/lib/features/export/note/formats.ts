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

/** Largest embedded attachment payload accepted for HTML/DOCX/PDF output. */
export const MAX_EMBEDDED_ATTACHMENT_BYTES = 24 * 1024 * 1024;

/** True for relative local references (no URL scheme and not protocol-relative). */
export function isLocalRef(ref: string | null | undefined): boolean {
  const raw = (ref ?? '').trim();
  if (!raw) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return false;
  if (raw.startsWith('//')) return false;
  return true;
}

/**
 * Decode a local export reference that markdown-it percent-encoded.
 *
 * The `#znotes-w=<px>` width fragment is kept verbatim (it is a literal
 * marker, not an encoded path segment). Only the path portion is decoded; if
 * the whole string is not valid percent-encoding, each segment is decoded
 * independently and failures keep that segment as-is.
 */
export function decodeLocalRef(ref: string | null | undefined): string {
  const raw = (ref ?? '').trim();
  if (!raw || !isLocalRef(raw)) return raw;
  const fragmentIndex = raw.indexOf('#znotes-w=');
  const base = fragmentIndex >= 0 ? raw.slice(0, fragmentIndex) : raw;
  const fragment = fragmentIndex >= 0 ? raw.slice(fragmentIndex) : '';
  let decoded = base;
  try {
    decoded = decodeURIComponent(base);
  } catch {
    decoded = base
      .split('/')
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      })
      .join('/');
  }
  return decoded + fragment;
}

/**
 * Canonical `assets/<name>` tail of a decoded local reference, if any.
 * Handles `assets/name`, `../old/assets/name` and backslash spellings while
 * rejecting traversals, nested folders and non-asset paths.
 */
export function assetTailFromDecoded(decoded: string): string | null {
  const pathPart = decoded.split(/[?#]/)[0] ?? '';
  const segments = pathPart
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.');
  const index = segments.lastIndexOf('assets');
  if (index < 0 || index !== segments.length - 2) return null;
  const name = segments[segments.length - 1];
  if (!name || name === '.' || name === '..' || name.includes('..')) return null;
  return `assets/${name}`;
}

/** True when a raw reference points at an `assets/...` attachment. */
export function looksLikeLocalAssetRef(ref: string | null | undefined): boolean {
  const raw = (ref ?? '').trim();
  if (!isLocalRef(raw)) return false;
  return assetTailFromDecoded(decodeLocalRef(raw)) !== null;
}

/**
 * Ordered resolver candidates for a local reference:
 * decoded href first, then canonical `assets/<name>` tail, then the raw href.
 */
export function assetRefCandidates(ref: string | null | undefined): string[] {
  const raw = (ref ?? '').trim();
  if (!raw || !isLocalRef(raw)) return [];
  const decoded = decodeLocalRef(raw);
  const candidates: string[] = [];
  const push = (value: string): void => {
    if (value && !candidates.includes(value)) candidates.push(value);
  };
  push(decoded);
  const tail = assetTailFromDecoded(decoded);
  if (tail) push(tail);
  push(raw);
  return candidates;
}

/** Final path component of a decoded local reference (ignoring fragment/query). */
export function localRefBasename(ref: string | null | undefined): string {
  const decoded = decodeLocalRef(ref);
  const base = decoded.split(/[?#]/)[0] ?? '';
  const normalized = base.replace(/\\/g, '/');
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? '';
}

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  opus: 'audio/opus',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  txt: 'text/plain',
  md: 'text/markdown',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  json: 'application/json',
  xml: 'application/xml',
  csv: 'text/csv',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function mimeFromFilename(filename: string | null | undefined): string | undefined {
  const base = localRefBasename(filename ?? '');
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return undefined;
  return MIME_BY_EXTENSION[base.slice(dot + 1).toLowerCase()];
}

export function mimeFromDataUrl(dataUrl: string | null | undefined): string | undefined {
  const match = /^data:([^;,]+)/i.exec(dataUrl ?? '');
  return match ? match[1].toLowerCase() : undefined;
}

/** Approximate decoded byte size of a base64/percent-encoded data URL. */
export function dataUrlByteSize(dataUrl: string | null | undefined): number {
  const match = /^data:([^,]*),([\s\S]*)$/i.exec(dataUrl ?? '');
  if (!match) return 0;
  const header = match[1] ?? '';
  const payload = match[2] ?? '';
  if (/;base64/i.test(header)) {
    const clean = payload.replace(/\s+/g, '');
    const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
  }
  try {
    return new TextEncoder().encode(decodeURIComponent(payload)).length;
  } catch {
    return payload.length;
  }
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export type AttachmentKind = 'image' | 'pdf' | 'audio' | 'video' | 'file';

export function attachmentKind(
  mime: string | null | undefined,
  filename?: string | null,
): AttachmentKind {
  const resolved = (mime || mimeFromFilename(filename) || '').toLowerCase();
  if (resolved.startsWith('image/')) return 'image';
  if (resolved === 'application/pdf' || /\.pdf$/i.test(filename ?? '')) return 'pdf';
  if (resolved.startsWith('audio/')) return 'audio';
  if (resolved.startsWith('video/')) return 'video';
  return 'file';
}

/** Short Chinese label used in export attachment meta lines. */
export function attachmentTypeLabel(
  mime: string | null | undefined,
  filename?: string | null,
): string {
  const kind = attachmentKind(mime, filename);
  switch (kind) {
    case 'image':
      return '图片';
    case 'pdf':
      return 'PDF';
    case 'audio':
      return '音频';
    case 'video':
      return '视频';
    default:
      return '文件';
  }
}

/** MIME string for DOCX/TXT attachment lines, falling back to short label. */
export function attachmentMimeLabel(
  mime: string | null | undefined,
  filename?: string | null,
): string {
  const resolved = (mime || mimeFromFilename(filename) || '').trim();
  return resolved || attachmentTypeLabel(mime, filename);
}

export function isMimeType(value: string | null | undefined): boolean {
  const raw = (value ?? '').trim();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(raw);
}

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
