/**
 * Export one attachment to a user-chosen location.
 *
 * The native save dialog picks the destination; the app's vault-checked
 * `export_attachment` command then copies the attachment file there. Keeping
 * the dialog and command behind injectable dependencies lets the flow be
 * unit-tested without opening an OS dialog.
 */
import { save, type SaveDialogOptions } from '@tauri-apps/plugin-dialog';

import { commands } from '../../ipc/bindings';
import { assetUrlToFilePath } from './openExternal';

type SaveFn = (options?: SaveDialogOptions) => Promise<string | null>;
type ExportCommand = (
  path: string,
  dest: string,
) => Promise<
  | { status: 'ok'; data: null }
  | { status: 'error'; error: { message: string } }
>;

export interface AttachmentExportDeps {
  save?: SaveFn;
  exportAttachment?: ExportCommand;
}

/** Save-dialog filters inferred from the attachment's extension, if any. */
export function exportFileFilters(filename: string): SaveDialogOptions['filters'] {
  const base = (filename ?? '').trim().split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return undefined;
  const extension = base.slice(dot + 1).toLowerCase();
  if (!/^[a-z0-9_-]+$/.test(extension)) return undefined;
  return [{ name: extension.toUpperCase(), extensions: [extension] }];
}

/**
 * Ask where to save the attachment and copy it there.
 *
 * Returns the chosen destination path after a successful copy, or `null` when
 * the user cancels the save dialog. Errors from the dialog or command reject
 * so the caller can surface a notice.
 */
export async function exportAttachmentFile(
  url: string,
  filename: string,
  deps: AttachmentExportDeps = {},
): Promise<string | null> {
  const sourcePath = assetUrlToFilePath(url);
  if (sourcePath === null) throw new Error('无法定位要导出的附件文件');

  const pick = deps.save ?? save;
  const options: SaveDialogOptions = {
    title: '导出附件',
    defaultPath: filename || 'attachment',
  };
  const filters = exportFileFilters(filename);
  if (filters) options.filters = filters;

  const destPath = await pick(options);
  if (typeof destPath !== 'string' || destPath.trim() === '') return null;

  const invokeExport = deps.exportAttachment ?? commands.exportAttachment;
  const envelope = await invokeExport(sourcePath, destPath);
  if (envelope.status === 'error') throw new Error(envelope.error.message);
  return destPath;
}
