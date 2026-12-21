/**
 * Cross-platform "export this note" flow.
 *
 * Desktop (Tauri): native save dialog → backend `write_export_file` command.
 * Browser: render in memory → Blob download with the suggested filename.
 * The heavy renderer and the Tauri dialog plugin are both loaded lazily.
 */
import { commands } from '../../../ipc/bindings';
import {
  exportFilename,
  exportFormatInfo,
  normalizeNoteTitle,
  type ExportFormat,
  type ExportImageResolver,
  type NoteExportInput,
  type NoteExportRenderDeps,
  type RenderedExport,
} from './formats';
import { renderNoteExport } from './noteExport';

export interface NoteExportRunInput {
  format: ExportFormat;
  title: string;
  markdown: string;
}

export interface SaveDialogOptionsLike {
  title: string;
  defaultPath: string;
  filters: Array<{ name: string; extensions: string[] }>;
}

export interface NoteExportRunDeps {
  isTauri?: () => boolean;
  pickSavePath?: (options: SaveDialogOptionsLike) => Promise<string | null>;
  writeFile?: (dest: string, bytes: Uint8Array) => Promise<void>;
  downloadFile?: (filename: string, bytes: Uint8Array, mime: string) => void;
  resolveImage?: ExportImageResolver;
  render?: (
    format: ExportFormat,
    input: NoteExportInput,
    deps: NoteExportRenderDeps,
  ) => Promise<RenderedExport>;
}

export interface NoteExportRunResult {
  format: ExportFormat;
  formatName: string;
  filename: string;
  bytes: number;
  /** Chosen desktop path; `null` for browser downloads. */
  destination: string | null;
}

/** True inside Tauri's WebView (mirrors AppShell's `isTauriDesktop`). */
export function isTauriExportEnv(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== undefined
  );
}

/** Base64-encode bytes for Tauri's JSON IPC (chunked to avoid call-stack limits). */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const end = Math.min(bytes.length, offset + chunk);
    for (let index = offset; index < end; index += 1) {
      binary += String.fromCharCode(bytes[index]);
    }
  }
  return btoa(binary);
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('无法读取图片'));
    reader.readAsDataURL(blob);
  });
}

async function defaultPickSavePath(
  options: SaveDialogOptionsLike,
): Promise<string | null> {
  const { save } = await import('@tauri-apps/plugin-dialog');
  const picked = await save({
    title: options.title,
    defaultPath: options.defaultPath,
    filters: options.filters,
  });
  return typeof picked === 'string' && picked.trim().length > 0 ? picked : null;
}

async function defaultWriteFile(dest: string, bytes: Uint8Array): Promise<void> {
  const envelope = await commands.writeExportFile(dest, bytesToBase64(bytes));
  if (envelope.status === 'error') throw new Error(envelope.error.message);
}

function defaultDownloadFile(filename: string, bytes: Uint8Array, mime: string): void {
  if (typeof document === 'undefined') throw new Error('当前环境不支持下载文件');
  const blob = new Blob([bytes as unknown as BlobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }, 1000);
}

/**
 * Render the note in `format` and save it.
 *
 * Returns `null` when the user cancels the desktop save dialog (no error, no
 * notice). Errors from rendering, the dialog or file writing reject.
 */
export async function exportNoteToFile(
  input: NoteExportRunInput,
  deps: NoteExportRunDeps = {},
): Promise<NoteExportRunResult | null> {
  const format = input.format;
  const info = exportFormatInfo(format);
  const title = normalizeNoteTitle(input.title);
  const filename = exportFilename(title, format);
  const isTauri = (deps.isTauri ?? isTauriExportEnv)();

  let destination: string | null = null;
  if (isTauri) {
    const pickSavePath = deps.pickSavePath ?? defaultPickSavePath;
    destination = await pickSavePath({
      title: `导出为 ${info.label}`,
      defaultPath: filename,
      filters: [{ name: info.filterName, extensions: [info.extension] }],
    });
    if (destination === null || destination.trim() === '') return null;
  }

  const render = deps.render ?? renderNoteExport;
  const rendered = await render(
    format,
    { title, markdown: input.markdown ?? '' },
    { resolveImage: deps.resolveImage },
  );

  if (isTauri) {
    const write = deps.writeFile ?? defaultWriteFile;
    await write(destination!, rendered.bytes);
  } else {
    const download = deps.downloadFile ?? defaultDownloadFile;
    download(filename, rendered.bytes, rendered.mime);
  }

  return {
    format,
    formatName: info.name,
    filename,
    bytes: rendered.bytes.length,
    destination,
  };
}
