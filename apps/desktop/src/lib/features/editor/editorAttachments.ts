/**
 * Attachment import runners shared by paste, drop, file input and the native
 * Tauri drag/drop event. The editor session supplies the live view, current
 * attachment target and notice callback.
 */
import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { editorSchema } from './schema';
import {
  importFilesWithNotice,
  importPathsWithNotice,
  type AttachmentFile,
  type AttachmentTarget,
  type ImportNotice,
} from './attachment';

export type AttachmentNotice = (notice: ImportNotice | null) => void;

/** Put the caret where the user dropped, so attachments land at the pointer. */
export function placeCaretAt(editorView: EditorView, clientX: number, clientY: number): void {
  const coords = editorView.posAtCoords({ left: clientX, top: clientY });
  if (!coords) return;
  const selection = TextSelection.near(editorView.state.doc.resolve(coords.pos));
  editorView.dispatch(editorView.state.tr.setSelection(selection));
}

export async function runAttachmentFiles(
  v: EditorView | null,
  files: ArrayLike<AttachmentFile>,
  target: () => AttachmentTarget | null,
  showNotice: AttachmentNotice,
): Promise<void> {
  if (!v || files.length === 0) return;
  const resolved = target();
  if (resolved === null) {
    showNotice({ severity: 'error', message: '尚未打开笔记，无法添加附件' });
    return;
  }
  try {
    const batch = await importFilesWithNotice(v, editorSchema, resolved, files);
    showNotice(batch.notice);
  } catch (cause) {
    showNotice({
      severity: 'error',
      message: `附件导入失败：${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }
}

export async function runAttachmentPaths(
  v: EditorView | null,
  paths: readonly string[],
  target: () => AttachmentTarget | null,
  showNotice: AttachmentNotice,
): Promise<void> {
  if (!v || paths.length === 0) return;
  const resolved = target();
  if (resolved === null) {
    showNotice({ severity: 'error', message: '尚未打开笔记，无法添加附件' });
    return;
  }
  try {
    const batch = await importPathsWithNotice(v, editorSchema, resolved, paths);
    showNotice(batch.notice);
  } catch (cause) {
    showNotice({
      severity: 'error',
      message: `附件导入失败：${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }
}
