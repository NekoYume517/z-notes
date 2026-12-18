/**
 * Native pickers for import / export flows.
 *
 * Wraps `@tauri-apps/plugin-dialog` behind injectable functions so the flow
 * logic (`features/export/transferFlow.ts`) can be unit-tested with fakes and
 * the app only opens a real OS dialog at the last moment.
 */
import { open, save, type OpenDialogOptions, type SaveDialogOptions } from '@tauri-apps/plugin-dialog';

export type OpenFn = (options?: OpenDialogOptions) => Promise<string | string[] | null>;
export type SaveFn = (options?: SaveDialogOptions) => Promise<string | null>;

export interface PickerDeps {
  open?: OpenFn;
  save?: SaveFn;
}

/** Normalise the dialog's return value (string, list, or null on cancel). */
export function toPaths(value: string | string[] | null | undefined): string[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return value.length > 0 ? [value] : [];
}

/** Pick a single directory (import source or export destination). */
export async function pickDirectory(
  title: string,
  deps: PickerDeps = {},
): Promise<string | null> {
  const invoke = deps.open ?? open;
  const picked = toPaths(await invoke({ title, directory: true, multiple: false }));
  return picked[0] ?? null;
}

/** Pick one or more Markdown files (`.md` / `.markdown`) for import. */
export async function pickMarkdownFiles(
  title = '选择要导入的 Markdown 文件（可多选）',
  deps: PickerDeps = {},
): Promise<string[]> {
  const invoke = deps.open ?? open;
  return toPaths(
    await invoke({
      title,
      multiple: true,
      directory: false,
      filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }],
    }),
  );
}

/** Pick one Markdown file (for prompts where a single note import is expected). */
export async function pickMarkdownFile(
  title = '选择要导入的 Markdown 文件',
  deps: PickerDeps = {},
): Promise<string | null> {
  const invoke = deps.open ?? open;
  return toPaths(await invoke({ title, multiple: false, directory: false, filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }] }))[0] ?? null;
}

/** Pick a single `.md` file path to save a note export to. */
export async function pickNoteSavePath(
  title: string,
  defaultPath: string,
  deps: PickerDeps = {},
): Promise<string | null> {
  const invoke = deps.save ?? save;
  const picked = await invoke({
    title,
    defaultPath,
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  return picked && picked.trim().length > 0 ? picked : null;
}

/** The fields of a `SaveDialogOptions` (default file name for a note export). */
export function noteSaveDefaultPath(title: string): string {
  // The native dialog handles the extension itself; keep characters that are
  // unsafe in a Windows file name out of the suggested name.
  const cleaned = title
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '');
  return `${cleaned || '未命名'}.md`;
}
