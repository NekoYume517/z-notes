/**
 * Attachment import for the editor (N16, editor wiring N45).
 *
 * Paste and drag/drop both end here:
 *
 * * DOM paste/drop hands the editor `File` objects → {@link importAttachmentFile}
 *   reads the bytes and calls the `import_attachment` command;
 * * native drag/drop hands absolute OS paths → {@link importAttachmentPath}
 *   calls `import_attachment_from_path`, so the backend reads the file itself.
 *
 * The backend stores the bytes in the note's sibling `assets/` directory,
 * de-duplicates them by BLAKE3 hash and returns metadata plus an `href`
 * relative to the note. This module turns that result into ProseMirror inline
 * nodes:
 *
 * * images become `image` nodes (inline preview);
 * * PDF / audio / video (and everything else) become `attachment` cards that
 *   carry the MIME type and size for the node view.
 *
 * N45 adds the pieces the editor needs to make that path visible:
 *
 * * {@link pasteIntent} / {@link dropIntent} decide whether an event imports
 *   files or stays a normal ProseMirror paste/drag;
 * * {@link noticeForResults} turns a batch of results into the status message
 *   the editor shows (oversized and failed imports are never silent);
 * * {@link createAssetResolver} maps stored relative hrefs to vault-scoped
 *   `asset:` URLs, refusing anything that would escape the vault.
 *
 * Every function that talks over IPC never throws: failures are returned as an
 * {@link ImportResult} with `ok: false`, so a bad paste cannot break editing.
 */

import { convertFileSrc, invoke as invokeCommand, isTauri } from '@tauri-apps/api/core';
import { Fragment, type Node as PMNode, type NodeType, type ResolvedPos, type Schema } from 'prosemirror-model';
import { TextSelection, type EditorState, type Transaction } from 'prosemirror-state';

import { commands } from '../../ipc/bindings';
import type { AppError, AttachmentDto } from '../../ipc/bindings';
import { stripWidthRef } from './md/attachment-markdown';

/** Mirrors `znotes_core::attachments::MAX_ATTACHMENT_BYTES` (50 MiB). */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/** How an attachment is rendered: an inline image or one of the card kinds. */
export type AttachmentKind = 'image' | 'pdf' | 'audio' | 'video' | 'file';

/* -------------------------------------------------------------------------- */
/* Classification                                                              */
/* -------------------------------------------------------------------------- */

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  avif: 'image/avif',
  heic: 'image/heic',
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
  ogv: 'video/ogg',
  txt: 'text/plain',
  md: 'text/plain',
  json: 'application/json',
  csv: 'text/csv',
  zip: 'application/zip',
};

const EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/tiff': 'tif',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
  'audio/opus': 'opus',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/x-msvideo': 'avi',
  'video/ogg': 'ogv',
  'text/plain': 'txt',
  'application/json': 'json',
  'text/csv': 'csv',
  'application/zip': 'zip',
};

/** Final path component of a file name (`/` and `\` both count). */
export function basename(fileName: string): string {
  const parts = fileName.split(/[\\/]/);
  return (parts[parts.length - 1] ?? '').trim();
}

/** Best-effort MIME type from a file extension, mirroring the backend table. */
export function mimeForFileName(fileName: string): string | null {
  const base = basename(fileName);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return MIME_BY_EXTENSION[ext] ?? null;
}

/** Classify an attachment for rendering. Unknown kinds degrade to `file`. */
export function kindFor(
  mime: string | null | undefined,
  fileName: string,
): AttachmentKind {
  const explicit = (mime ?? '').trim().toLowerCase();
  const type =
    explicit.length > 0
      ? explicit
      : (mimeForFileName(fileName) ?? '').trim().toLowerCase();
  if (type === 'application/pdf') return 'pdf';
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('audio/')) return 'audio';
  if (type.startsWith('video/')) return 'video';
  return 'file';
}

/** Normalize a wire `kind` string, falling back to `file`. */
export function normalizeKind(raw: string | null | undefined): AttachmentKind {
  switch (raw) {
    case 'image':
    case 'pdf':
    case 'audio':
    case 'video':
    case 'file':
      return raw;
    default:
      return 'file';
  }
}

/** Human-readable byte size (e.g. `1.5 MB`, `820 B`). */
export function formatBytes(bytes: number | null | undefined): string {
  const value =
    typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * A usable display name for a pasted/dropped file.
 *
 * Clipboard images often arrive without a name; those get one derived from
 * their MIME type (`pasted-image.png`). Path separators are stripped so the
 * name can never smuggle a directory over IPC.
 */
export function suggestFileName(
  name: string | null | undefined,
  mime: string | null | undefined,
): string {
  const cleaned = basename(name ?? '');
  if (cleaned.length > 0) return cleaned;
  const type = (mime ?? '').trim().toLowerCase();
  const ext = EXTENSION_BY_MIME[type] ?? 'bin';
  const kind = kindFor(type, `pasted.${ext}`);
  return `pasted-${kind}.${ext}`;
}

/* -------------------------------------------------------------------------- */
/* Asset URLs (display only)                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Converts an absolute file path to a URL the webview may load.
 *
 * Defaults to Tauri's `convertFileSrc` (the `asset:` protocol); tests inject a
 * stub so path construction is verified without a Tauri host.
 */
export type FileUrlConverter = (filePath: string) => string;

/** Scheme prefixes that are already displayable and need no conversion. */
const DISPLAYABLE_SCHEME = /^(?:https?|data|blob|asset|tauri):/i;

/** A Windows drive path (`C:\…`) or a POSIX-style absolute path. */
function isAbsolutePath(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    DISPLAYABLE_SCHEME.test(value)
  );
}

/**
 * Normalize a vault/note-relative reference for safe joining.
 *
 * Returns `null` for absolute references, empty references and any reference
 * containing a `..` segment. This is the front-end half of the vault
 * containment rule: even though attachment hrefs come from the backend, the
 * editor never asks the asset protocol for a path outside the vault.
 */
export function safeRelativeHref(href: string | null | undefined): string | null {
  // `#znotes-w=…` is editor display state, never part of the file path; remove
  // it before containment checks and before the path is joined or opened.
  const raw = stripWidthRef((href ?? '').trim());
  if (raw.length === 0 || raw.includes('\0')) return null;
  if (isAbsolutePath(raw)) return null;
  const segments = raw.split(/[\\/]+/).filter((segment) => segment.length > 0 && segment !== '.');
  if (segments.length === 0 || segments.includes('..')) return null;
  return segments.join('/');
}

/** Join a base directory and a relative path, keeping the base's separator style. */
export function joinVaultPath(base: string, relative: string): string {
  const trimmedBase = base.trim().replace(/[\\/]+$/, '');
  const trimmedRelative = relative.replace(/^[\\/]+/, '');
  if (trimmedBase.length === 0) return trimmedRelative;
  if (trimmedRelative.length === 0) return trimmedBase;
  const separator = trimmedBase.includes('\\') && !trimmedBase.includes('/') ? '\\' : '/';
  // A Windows base must not be joined with forward slashes: `\\?\C:\…\notes/x`
  // is not a valid path for canonicalization or the asset protocol.
  const normalizedRelative =
    separator === '\\' ? trimmedRelative.replace(/\//g, '\\') : trimmedRelative;
  return `${trimmedBase}${separator}${normalizedRelative}`;
}

/** Strip Windows' extended-length prefix (`\\?\` / `//?/`) and UNC spelling. */
export function stripExtendedPathPrefix(path: string): string {
  if (path.startsWith('\\\\?\\UNC\\')) return `\\\\${path.slice(8)}`;
  if (path.startsWith('\\\\?\\')) return path.slice(4);
  if (path.startsWith('//?/UNC/')) return `//${path.slice(8)}`;
  if (path.startsWith('//?/')) return path.slice(4);
  return path;
}

/**
 * The vault root that owns a database file.
 *
 * The database lives at `<vault>/.znotes/index.db`, so the root is two levels
 * up. Mirrors the backend's `vault_root` helper.
 */
export function vaultRootOf(dbPath: string): string {
  let current = dbPath.trim().replace(/[\\/]+$/, '');
  for (let depth = 0; depth < 2; depth += 1) {
    const cut = Math.max(current.lastIndexOf('/'), current.lastIndexOf('\\'));
    if (cut <= 0) return '';
    current = current.slice(0, cut);
  }
  // The backend canonicalizes the vault path, so `dbPath` can arrive as
  // `\\?\C:\…`. That prefix is valid for std::fs but not for Chromium's asset
  // URL or for a mixed-separator join; strip it before building asset paths.
  return stripExtendedPathPrefix(current);
}

/**
 * Build an href → `asset:` URL resolver for the open note.
 *
 * * `dbPath` locates the vault root;
 * * `noteDir` (vault-relative, optional) is the directory of the open note,
 *   because attachment `href`s are relative to the note;
 * * `convert` defaults to `convertFileSrc` and is injectable for tests.
 *
 * References that would escape the base directory resolve to `null`, so a bad
 * href renders as a broken/missing card instead of a request outside the vault.
 */
export function createAssetResolver(
  dbPath: string,
  noteDir?: string | null,
  convert: FileUrlConverter = convertFileSrc,
): (href: string | null | undefined) => string | null {
  const root = vaultRootOf(dbPath);
  const safeNoteDir = noteDir ? safeRelativeHref(noteDir) : null;
  const base = safeNoteDir ? joinVaultPath(root, safeNoteDir) : root;
  return (href) => {
    // Strip the editor-only width fragment first: `assets/a.mp4#znotes-w=600`
    // must resolve (and open) as `assets/a.mp4`, never as a file named after
    // the fragment.
    const raw = stripWidthRef((href ?? '').trim());
    if (raw.length === 0) return null;
    if (DISPLAYABLE_SCHEME.test(raw)) return raw;
    if (base.length === 0) return null;
    const relative = safeRelativeHref(raw);
    if (relative === null) return null;
    return convert(joinVaultPath(base, relative));
  };
}

/* -------------------------------------------------------------------------- */
/* IPC                                                                         */
/* -------------------------------------------------------------------------- */

/** The subset of a DOM `File` this module needs (easy to fake in tests). */
export interface AttachmentFile {
  name?: string;
  type?: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** The envelope shape generated by tauri-specta (`typedError`). */
export type ImportEnvelope =
  | { status: 'ok'; data: AttachmentDto }
  | { status: 'error'; error: AppError };

export type ImportBytesInvoker = (
  dbPath: string,
  noteId: number,
  fileName: string,
  bytes: number[],
) => Promise<ImportEnvelope>;

export type ImportPathInvoker = (
  dbPath: string,
  noteId: number,
  sourcePath: string,
) => Promise<ImportEnvelope>;

/** Why an import did not produce an attachment. */
export type ImportFailureReason = 'too_large' | 'error';

/** Outcome of one import; never thrown. */
export type ImportResult =
  | { ok: true; attachment: AttachmentDto }
  | {
      ok: false;
      reason: ImportFailureReason;
      message: string;
      size: number | null;
      maxBytes: number | null;
    };

/** The clipboard/drag payload this module reads (a DOM `DataTransfer` subset). */
export interface FileCarrier {
  files?: ArrayLike<AttachmentFile> | null;
}

/** The files carried by a paste or drop, or an empty array when there are none. */
export function filesOf(carrier: FileCarrier | null | undefined): AttachmentFile[] {
  const files = carrier?.files;
  if (!files) return [];
  return Array.from(files).filter((file): file is AttachmentFile => file != null);
}

/** A point in window coordinates (Tauri reports native drag positions in physical pixels). */
export interface Point2D {
  x: number;
  y: number;
}

/** The subset of `DOMRect` hit-testing needs. */
export interface Rect2D {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Whether a native drag position falls on an element's rectangle.
 *
 * Tauri reports physical pixels; divide by the device pixel ratio before
 * comparing with the CSS-pixel rectangle `getBoundingClientRect` returns.
 */
export function isPointInsideRect(
  position: Point2D | null | undefined,
  rect: Rect2D,
  devicePixelRatio = 1,
): boolean {
  if (!position) return false;
  const scale = devicePixelRatio > 0 ? devicePixelRatio : 1;
  const x = position.x / scale;
  const y = position.y / scale;
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/** A user-visible import summary shown by the editor. */
export interface ImportNotice {
  severity: 'error' | 'success';
  message: string;
}

/**
 * Collapse a batch of import results into one visible message.
 *
 * The editor shows this in a status bar so an oversized paste or a backend
 * failure is never silent (N45). Returns `null` for an empty batch.
 */
export function noticeForResults(results: readonly ImportResult[]): ImportNotice | null {
  if (results.length === 0) return null;

  const tooLarge = results.filter(
    (result): result is Extract<ImportResult, { ok: false }> =>
      !result.ok && result.reason === 'too_large',
  );
  const failed = results.filter(
    (result): result is Extract<ImportResult, { ok: false }> =>
      !result.ok && result.reason !== 'too_large',
  );

  if (tooLarge.length > 0) {
    const extra = failed.length > 0 ? `，另有 ${failed.length} 个导入失败` : '';
    // Include the actual size whenever it is known: the old message only said
    // "over the limit", which made a false rejection impossible to diagnose.
    const first = tooLarge[0];
    const limit = first.maxBytes ?? MAX_ATTACHMENT_BYTES;
    const detail =
      first.size === null
        ? `上限 ${formatBytes(limit)}`
        : `${formatBytes(first.size)}，上限 ${formatBytes(limit)}`;
    return {
      severity: 'error',
      message: tooLarge.length === 1
        ? `文件过大，未导入 1 个文件（${detail}）${extra}`
        : `文件过大，未导入 ${tooLarge.length} 个文件（单个上限 ${formatBytes(MAX_ATTACHMENT_BYTES)}）${extra}`,
    };
  }
  if (failed.length > 0) {
    return { severity: 'error', message: `附件导入失败：${failed[0].message}` };
  }

  const imported = results.filter((result) => result.ok).length;
  return { severity: 'success', message: `已添加 ${imported} 个附件` };
}

/**
 * What a paste/drop event should do: either import these files, or let
 * ProseMirror handle the event normally (text paste, block move, …).
 */
export interface AttachmentIntent {
  handled: boolean;
  files: AttachmentFile[];
  /** Caret position in CSS pixels, when the event carries one. */
  point: Point2D | null;
}

/**
 * Decide what a paste does.
 *
 * A paste with files (an image from the clipboard) imports them; a paste
 * without files stays a text paste. This is the whole dispatch rule, kept pure
 * so `handlePaste` is a two-line wrapper and the decision is unit-testable.
 */
export function pasteIntent(carrier: FileCarrier | null | undefined): AttachmentIntent {
  const files = filesOf(carrier);
  return { handled: files.length > 0, files, point: null };
}

/**
 * Decide what a drop does.
 *
 * A drop with files imports them at the pointer; a drop without files is left
 * to ProseMirror (dragging a node inside the document). The pointer is
 * converted from physical to CSS pixels so it can be handed to
 * `EditorView.posAtCoords`.
 */
export function dropIntent(
  carrier: FileCarrier | null | undefined,
  position: Point2D | null | undefined,
  devicePixelRatio = 1,
): AttachmentIntent {
  const files = filesOf(carrier);
  if (files.length === 0) return { handled: false, files, point: null };
  const scale = devicePixelRatio > 0 ? devicePixelRatio : 1;
  const point =
    position && Number.isFinite(position.x) && Number.isFinite(position.y)
      ? { x: position.x / scale, y: position.y / scale }
      : null;
  return { handled: true, files, point };
}

/** The open note an import targets. */
export interface AttachmentTarget {
  dbPath: string;
  noteId: number;
}

/** One import batch plus the notice the editor should show for it. */
export interface AttachmentImportBatch {
  results: ImportResult[];
  notice: ImportNotice | null;
}

const invokeBytes: ImportBytesInvoker = (dbPath, noteId, fileName, bytes) =>
  commands.importAttachment(dbPath, noteId, fileName, bytes) as Promise<ImportEnvelope>;

const invokePath: ImportPathInvoker = (dbPath, noteId, sourcePath) =>
  commands.importAttachmentFromPath(dbPath, noteId, sourcePath) as Promise<ImportEnvelope>;

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function tooLarge(size: number | null, maxBytes = MAX_ATTACHMENT_BYTES): ImportResult {
  return {
    ok: false,
    reason: 'too_large',
    message: `文件过大（${size === null ? '大小未知' : formatBytes(size)}，上限 ${formatBytes(maxBytes)}）`,
    size,
    maxBytes,
  };
}

/**
 * True when the backend rejected a payload for exceeding the size limit.
 *
 * Oversized imports carry the dedicated `TOO_LARGE` code, so the decision is a
 * plain enum check with no message parsing.
 */
export function isTooLargeError(error: AppError): boolean {
  return error.code === 'TOO_LARGE';
}

async function runImport(
  call: () => Promise<ImportEnvelope>,
  knownSize: number | null,
): Promise<ImportResult> {
  let envelope: ImportEnvelope;
  try {
    envelope = await call();
  } catch (cause) {
    return {
      ok: false,
      reason: 'error',
      message: messageOf(cause),
      size: knownSize,
      maxBytes: null,
    };
  }
  if (envelope.status === 'error') {
    if (isTooLargeError(envelope.error)) {
      const size = /\bsize=(\d+)/.exec(envelope.error.detail ?? '');
      const max = /\bmax=(\d+)/.exec(envelope.error.detail ?? '');
      const actual = size ? Number(size[1]) : knownSize;
      const limit = max ? Number(max[1]) : MAX_ATTACHMENT_BYTES;
      if (actual === null || actual > limit) return tooLarge(actual, limit);
      return {
        ok: false,
        reason: 'error',
        message: `传输未完成（文件 ${formatBytes(actual)}，上限 ${formatBytes(limit)}）`,
        size: actual,
        maxBytes: limit,
      };
    }
    return {
      ok: false,
      reason: 'error',
      message: envelope.error.message,
      size: knownSize,
      maxBytes: null,
    };
  }
  return { ok: true, attachment: envelope.data };
}

async function importBinary(
  dbPath: string, noteId: number, fileName: string, bytes: Uint8Array,
): Promise<ImportEnvelope> {
  const metadata = new TextEncoder().encode(JSON.stringify({ dbPath, noteId, fileName }));
  const packet = new Uint8Array(4 + metadata.length + bytes.length);
  new DataView(packet.buffer).setUint32(0, metadata.length, true);
  packet.set(metadata, 4);
  packet.set(bytes, 4 + metadata.length);
  try {
    const data = await invokeCommand<AttachmentDto>('import_attachment_binary', packet);
    return { status: 'ok', data };
  } catch (cause) {
    if (cause && typeof cause === 'object' && 'code' in cause && 'message' in cause) {
      return { status: 'error', error: cause as AppError };
    }
    throw cause;
  }
}

/**
 * Import a pasted/dropped `File` by reading its bytes.
 *
 * The size limit is checked before and after reading, so an oversized paste is
 * rejected locally without sending anything over IPC.
 */
export async function importAttachmentFile(
  dbPath: string,
  noteId: number,
  file: AttachmentFile,
  invoke: ImportBytesInvoker = invokeBytes,
): Promise<ImportResult> {
  if (file.size > MAX_ATTACHMENT_BYTES) return tooLarge(file.size);

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch (cause) {
    return {
      ok: false,
      reason: 'error',
      message: messageOf(cause),
      size: file.size,
      maxBytes: null,
    };
  }
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) return tooLarge(bytes.byteLength);

  const fileName = suggestFileName(file.name, file.type);
  return runImport(
    () => invoke === invokeBytes && isTauri()
      ? importBinary(dbPath, noteId, fileName, bytes)
      : invoke(dbPath, noteId, fileName, Array.from(bytes)),
    bytes.byteLength,
  );
}

/** Import a native drag/drop path; the backend reads and size-checks the file. */
export async function importAttachmentPath(
  dbPath: string,
  noteId: number,
  sourcePath: string,
  invoke: ImportPathInvoker = invokePath,
): Promise<ImportResult> {
  return runImport(() => invoke(dbPath, noteId, sourcePath), null);
}

/* -------------------------------------------------------------------------- */
/* Editor integration                                                          */
/* -------------------------------------------------------------------------- */

/** What {@link insertAttachment} needs from an `EditorView`. */
export interface EditorLike {
  state: EditorState;
  dispatch(tr: Transaction): void;
  focus?: () => void;
}

/**
 * Build the inline ProseMirror node for an imported attachment.
 *
 * Images use the `image` node (inline preview); everything else uses the
 * `attachment` card node with `filename` / `mime` / `size` attributes.
 */
export function buildAttachmentNode(attachment: AttachmentDto, schema: Schema): PMNode {
  if (normalizeKind(attachment.kind) === 'image') {
    return schema.nodes.image.create({
      src: attachment.href,
      alt: attachment.filename,
      title: attachment.filename,
    });
  }
  return schema.nodes.attachment.create({
    href: attachment.href,
    filename: attachment.filename,
    mime: attachment.mime ?? '',
    // Imported files carry no caption yet; the Markdown adapter fills it in.
    caption: '',
    size: attachment.size,
  });
}

/**
 * Find the position right after the block containing the selection where a
 * paragraph of `paragraphType` can be inserted. Walking up covers selections
 * inside special containers (a details summary, for example) whose immediate
 * parent cannot take another paragraph.
 */
function insertAfterBlockFor(
  doc: PMNode,
  $from: ResolvedPos,
  paragraphType: NodeType,
): number {
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    const after = $from.after(depth);
    const $after = doc.resolve(after);
    const parent = $after.parent;
    if (parent.canReplaceWith($after.index(), $after.index(), paragraphType)) return after;
  }
  return doc.content.size;
}

/** Replace an empty paragraph with `replacement`; returns its start position. */
function replaceEmptyParagraph(
  tr: Transaction,
  $from: ResolvedPos,
  replacement: PMNode,
): number {
  const start = $from.before($from.depth);
  tr.replaceWith(start, $from.after($from.depth), replacement);
  return start;
}

/**
 * Insert a batch of attachments as plain paragraphs in one transaction.
 *
 * Every attachment gets its own paragraph ("one file, one line"): an empty
 * paragraph at the selection is reused for the first file, otherwise the new
 * paragraphs are inserted after the block containing the selection; the
 * remaining files are inserted right after the first in order. All successful
 * imports of one paste/drop therefore undo together with a single Ctrl+Z.
 * Returns the built inline nodes in import order.
 */
export function insertAttachments(
  view: EditorLike,
  schema: Schema,
  attachments: readonly AttachmentDto[],
): PMNode[] {
  if (attachments.length === 0) return [];
  const nodes = attachments.map((attachment) => buildAttachmentNode(attachment, schema));
  const paragraphs = nodes.map((node) => schema.nodes.paragraph.create(null, [node]));
  const tr = view.state.tr;
  const selection = view.state.selection;
  const $from = selection.$from;
  let blockStart: number;

  // An empty paragraph (or a freshly created one) is reused so a new note does
  // not keep a stray blank line above the first card.
  const emptyParagraph =
    selection.empty &&
    $from.depth >= 1 &&
    $from.parent.type === schema.nodes.paragraph &&
    $from.parent.content.size === 0;

  if (emptyParagraph) {
    blockStart = replaceEmptyParagraph(tr, $from, paragraphs[0]);
    if (paragraphs.length > 1) {
      tr.insert(blockStart + paragraphs[0].nodeSize, Fragment.fromArray(paragraphs.slice(1)));
    }
  } else {
    const after = insertAfterBlockFor(tr.doc, $from, schema.nodes.paragraph);
    tr.insert(after, Fragment.fromArray(paragraphs));
    blockStart = after;
  }

  // Caret goes inside the last attachment paragraph, after its card.
  let lastStart = blockStart;
  for (let i = 0; i < paragraphs.length - 1; i += 1) lastStart += paragraphs[i].nodeSize;
  const lastNode = nodes[nodes.length - 1];
  const cursor = Math.min(lastStart + 1 + lastNode.nodeSize, tr.doc.content.size);
  tr.setSelection(TextSelection.create(tr.doc, cursor));
  view.dispatch(tr);
  view.focus?.();
  return nodes;
}

/** Insert one attachment as its own paragraph ("one file, one line"). */
export function insertAttachment(
  view: EditorLike,
  schema: Schema,
  attachment: AttachmentDto,
): PMNode {
  return insertAttachments(view, schema, [attachment])[0];
}

/** Import one file and insert its node. */
export async function importAndInsert(
  view: EditorLike,
  schema: Schema,
  dbPath: string,
  noteId: number,
  file: AttachmentFile,
  invoke: ImportBytesInvoker = invokeBytes,
): Promise<ImportResult> {
  const result = await importAttachmentFile(dbPath, noteId, file, invoke);
  if (result.ok) insertAttachment(view, schema, result.attachment);
  return result;
}

/** Import every file of a DOM paste/drop; the successful ones insert as one undo step. */
export async function importFilesAndInsert(
  view: EditorLike,
  schema: Schema,
  dbPath: string,
  noteId: number,
  files: ArrayLike<AttachmentFile>,
  invoke: ImportBytesInvoker = invokeBytes,
): Promise<ImportResult[]> {
  const results: ImportResult[] = [];
  for (const file of Array.from(files)) {
    results.push(await importAttachmentFile(dbPath, noteId, file, invoke));
  }
  const attachments = results.flatMap((result) => (result.ok ? [result.attachment] : []));
  if (attachments.length > 0) insertAttachments(view, schema, attachments);
  return results;
}

/** Import every path of a native drag/drop; the successful ones insert as one undo step. */
export async function importPathsAndInsert(
  view: EditorLike,
  schema: Schema,
  dbPath: string,
  noteId: number,
  paths: readonly string[],
  invoke: ImportPathInvoker = invokePath,
): Promise<ImportResult[]> {
  const results: ImportResult[] = [];
  for (const sourcePath of paths) {
    results.push(await importAttachmentPath(dbPath, noteId, sourcePath, invoke));
  }
  const attachments = results.flatMap((result) => (result.ok ? [result.attachment] : []));
  if (attachments.length > 0) insertAttachments(view, schema, attachments);
  return results;
}

/**
 * Import pasted/dropped files and return the notice the editor should show.
 *
 * This is the single entry point behind `handlePaste` / `handleDrop`, so the
 * dispatch decision (files present → import, otherwise let ProseMirror handle
 * the event) and the visible feedback stay testable outside a mounted editor.
 */
export async function importFilesWithNotice(
  view: EditorLike,
  schema: Schema,
  target: AttachmentTarget,
  files: ArrayLike<AttachmentFile>,
  invoke: ImportBytesInvoker = invokeBytes,
): Promise<AttachmentImportBatch> {
  const results = await importFilesAndInsert(
    view,
    schema,
    target.dbPath,
    target.noteId,
    files,
    invoke,
  );
  return { results, notice: noticeForResults(results) };
}

/** Import native drag/drop paths and return the notice the editor should show. */
export async function importPathsWithNotice(
  view: EditorLike,
  schema: Schema,
  target: AttachmentTarget,
  paths: readonly string[],
  invoke: ImportPathInvoker = invokePath,
): Promise<AttachmentImportBatch> {
  const results = await importPathsAndInsert(
    view,
    schema,
    target.dbPath,
    target.noteId,
    paths,
    invoke,
  );
  return { results, notice: noticeForResults(results) };
}

/* -------------------------------------------------------------------------- */
/* Card metadata                                                               */
/* -------------------------------------------------------------------------- */

/** Label/subtitle a PDF/audio/video/file card shows. */
export interface AttachmentCardMeta {
  kind: AttachmentKind;
  title: string;
  subtitle: string;
}

const KIND_LABEL: Record<AttachmentKind, string> = {
  image: '图片',
  pdf: 'PDF',
  audio: '音频',
  video: '视频',
  file: '文件',
};

/**
 * The card-relevant fields of an attachment.
 *
 * An imported `AttachmentDto` satisfies this directly; a node view builds it
 * from node attributes, where only `filename` / `mime` / `size` exist (and the
 * kind is derived from the MIME type).
 */
export interface AttachmentCardInput {
  filename: string;
  mime?: string | null;
  size?: number | null;
  kind?: string | null;
  href?: string;
}

/** Whether a byte count is known (0 is a known size; null/NaN/negative are not). */
function knownAttachmentSize(size: number | null | undefined): number | null {
  return typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : null;
}

/** Card text for an imported attachment (images still render inline). */
export function cardMeta(attachment: AttachmentCardInput): AttachmentCardMeta {
  const kind =
    attachment.kind == null || attachment.kind === ''
      ? kindFor(attachment.mime, attachment.filename)
      : normalizeKind(attachment.kind);
  const size = knownAttachmentSize(attachment.size);
  // Markdown does not store attachment sizes, so a reopened note has no size
  // on its node until the shell resolves it from the vault database. An
  // unknown size is shown as the kind label only — never as `0 B`, which would
  // make a perfectly good file look empty.
  const subtitle =
    size === null
      ? KIND_LABEL[kind]
      : kind === 'file'
        ? formatBytes(size)
        : `${KIND_LABEL[kind]} · ${formatBytes(size)}`;
  return {
    kind,
    title: attachment.filename,
    subtitle,
  };
}

/* -------------------------------------------------------------------------- */
/* Attachment sizes resolved from the vault database                          */
/* -------------------------------------------------------------------------- */

/** The fields of an `attachments` row needed to recover card sizes. */
export interface AttachmentSizeEntry {
  path?: string | null;
  filename?: string | null;
  size?: number | null;
}

/** Basename → byte size lookup (includes lowercase keys for Windows spelling). */
export type AttachmentSizeMap = Readonly<Record<string, number>>;

function attachmentSizeKey(value: string | null | undefined): string {
  const raw = stripWidthRef(String(value ?? ''));
  return basename(raw);
}

/**
 * Build a basename → size map from attachment rows. Markdown does not carry
 * sizes, so on note open the shell resolves them from the vault database and
 * hands this map to the editor; the node view reads it when its own `size`
 * attribute is absent.
 */
export function buildAttachmentSizeMap(
  entries: readonly AttachmentSizeEntry[],
): AttachmentSizeMap {
  const map: Record<string, number> = {};
  for (const entry of entries) {
    const size = knownAttachmentSize(entry.size);
    if (size === null) continue;
    for (const raw of [entry.filename, entry.path]) {
      const key = attachmentSizeKey(raw);
      if (!key) continue;
      map[key] = size;
      map[key.toLowerCase()] = size;
    }
  }
  return map;
}

/**
 * Look up an attachment's size by href basename first, then by its display
 * filename. Width fragments (`#znotes-w=…`) and relative directory prefixes are
 * ignored; missing entries return `null` (so unknown sizes never become 0 B).
 */
export function lookupAttachmentSize(
  map: AttachmentSizeMap | null | undefined,
  href: string | null | undefined,
  filename?: string | null,
): number | null {
  if (!map) return null;
  for (const raw of [href, filename]) {
    const key = attachmentSizeKey(raw);
    if (!key) continue;
    const exact = map[key];
    if (typeof exact === 'number') return exact;
    const lower = map[key.toLowerCase()];
    if (typeof lower === 'number') return lower;
  }
  return null;
}
