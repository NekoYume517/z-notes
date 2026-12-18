/**
 * Import / export flow logic for the explorer context menus and command
 * palette: choosing a source or destination through the native picker,
 * calling the backend command, and describing the result for the notice bar.
 *
 * Every dependency (pickers + backend calls) is injectable so the flow can be
 * unit-tested without an OS dialog or Tauri host.
 */
import { commands } from '../../ipc/bindings';
import type { ExportOutcomeDto, ImportOutcomeDto } from '../../ipc/bindings';
import type { NotesStore } from '../../stores/notes';
import { findDefaultFolder } from '../explorer/folders';
import {
  noteSaveDefaultPath,
  pickDirectory,
  pickMarkdownFiles,
  pickNoteSavePath,
  type PickerDeps,
} from './pickers';

/** Backend calls the flow needs; defaults call the generated commands. */
export interface TransferCommandDeps {
  importInto(
    dbPath: string,
    src: string | null,
    parentId: number | null,
    files: string[] | null,
  ): Promise<ImportOutcomeDto>;
  importFiles(dbPath: string, files: string[], parentId: number | null): Promise<ImportOutcomeDto>;
  exportNode(dbPath: string, nodeId: number, dest: string): Promise<ExportOutcomeDto>;
  exportNodes(dbPath: string, nodeIds: number[], dest: string): Promise<ExportOutcomeDto>;
  exportNoteFile(dbPath: string, nodeId: number, dest: string): Promise<{ nodes: number; files: number }>;
  exportLibraryInto(dbPath: string, dest: string): Promise<ExportOutcomeDto>;
}

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: { message: string; detail?: string | null } };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    const { message, detail } = envelope.error;
    throw new Error(detail ? `${message}（${detail}）` : message);
  }
  return envelope.data;
}

/** Default command bindings over the generated Tauri accessors. */
export function createTransferCommandDeps(): TransferCommandDeps {
  return {
    importInto: async (dbPath, src, parentId, files) =>
      unwrap(await commands.importInto(dbPath, src, parentId, files)),
    importFiles: async (dbPath, files, parentId) =>
      unwrap(await commands.importFiles(dbPath, files, parentId)),
    exportNode: async (dbPath, nodeId, dest) =>
      unwrap(await commands.exportNode(dbPath, nodeId, dest)),
    exportNodes: async (dbPath, nodeIds, dest) =>
      unwrap(await commands.exportNodes(dbPath, nodeIds, dest)),
    exportNoteFile: async (dbPath, nodeId, dest) =>
      unwrap(await commands.exportNoteFile(dbPath, nodeId, dest)),
    exportLibraryInto: async (dbPath, dest) =>
      unwrap(await commands.exportLibraryInto(dbPath, dest)),
  };
}

/** What the user picks in the import chooser: a folder or one/more files. */
export type ImportChoice = 'folder' | 'files';

/** The folder title for a destination id (`默认` for null / missing). */
export function destinationTitle(store: NotesStore, parentId: number | null): string {
  if (parentId === null) return '默认';
  const node = store.tree.find(({ node: n }) => n.id === parentId)?.node;
  return node?.title.trim() || '未命名';
}

/** The destination folder id: explicit wins, otherwise the vault's `默认`. */
export function resolveImportParent(
  store: NotesStore,
  explicit: number | null | undefined,
): number | null {
  if (explicit != null) return explicit;
  return findDefaultFolder(store.tree)?.id ?? null;
}

/** Blank-space import target: current folder in directory mode, else `默认`. */
export function blankImportParent(
  store: NotesStore,
  browseMode: 'tree' | 'directory',
  currentDir: number | null,
): number | null {
  if (browseMode === 'directory' && currentDir !== null) return currentDir;
  return findDefaultFolder(store.tree)?.id ?? null;
}

/** Whether the blank-space menu offers "导出当前文件夹…". */
export function canExportCurrentFolder(
  browseMode: 'tree' | 'directory',
  currentDir: number | null,
): boolean {
  return browseMode === 'directory' && currentDir !== null;
}

/** Notice wording for a successful import. */
export function importNotice(outcome: ImportOutcomeDto, folderTitle: string): string {
  const count = outcome.stats.files;
  const assets = outcome.stats.assets > 0 ? `、${outcome.stats.assets} 个附件` : '';
  return `已导入 ${count} 篇笔记${assets}到「${folderTitle}」`;
}

/** Notice wording for a successful export. */
export function exportNotice(outcome: ExportOutcomeDto): string {
  const { notes, folders, assets } = outcome.stats;
  const assetPart = assets > 0 ? `、${assets} 个附件` : '';
  return `已导出 ${notes} 篇笔记、${folders} 个文件夹${assetPart}到 ${outcome.out_dir}`;
}

export interface ImportRunDeps {
  dbPath: string;
  store: NotesStore;
  /** Destination folder id; `null` = the vault's `默认` folder. */
  parentId: number | null;
  /** Which picker the user already chose ('folder' or 'files'). */
  choice: ImportChoice;
  pickers?: PickerDeps;
  commands?: Partial<TransferCommandDeps>;
}

export interface ImportRunResult {
  outcome: ImportOutcomeDto;
  folderTitle: string;
  /** First top-level node created (for the explorer to reveal), if any. */
  revealId: number | null;
  notice: string;
}

/**
 * Run one import for an already-chosen kind: open the matching native dialog,
 * call the backend, and describe the result. Returns `null` when the native
 * dialog is cancelled (no error, no notice).
 */
export async function runImport(deps: ImportRunDeps): Promise<ImportRunResult | null> {
  const { dbPath, store, choice } = deps;
  const api = { ...createTransferCommandDeps(), ...(deps.commands ?? {}) };
  const pickers: PickerDeps = deps.pickers ?? {};
  const parentId = resolveImportParent(store, deps.parentId);
  const folderTitle = destinationTitle(store, parentId);

  let outcome: ImportOutcomeDto;
  if (choice === 'folder') {
    const dir = await pickDirectory('选择要导入的文件夹（Markdown 目录或 Docmost 导出包）', pickers);
    if (dir === null) return null;
    outcome = await api.importInto(dbPath, dir, parentId, null);
  } else {
    const files = await pickMarkdownFiles(undefined, pickers);
    if (files.length === 0) return null;
    outcome = files.length === 1
      ? await api.importInto(dbPath, files[0], parentId, null)
      : await api.importFiles(dbPath, files, parentId);
  }
  const revealId = outcome.node_ids[0] ?? null;
  return { outcome, folderTitle, revealId, notice: importNotice(outcome, folderTitle) };
}

export type ExportScope =
  | { kind: 'library' }
  | { kind: 'folder'; nodeId: number }
  | { kind: 'nodes'; nodeIds: number[] }
  | { kind: 'note-file'; nodeId: number; title: string };

export interface ExportRunDeps {
  dbPath: string;
  scope: ExportScope;
  pickers?: PickerDeps;
  commands?: Partial<TransferCommandDeps>;
}

/**
 * Run one export: the folder / selection scopes ask for a destination
 * directory through the native folder picker (content lands in a fresh
 * `<title>导出` sub-folder); the single-note scope asks for a `.md` file via
 * the save dialog. Returns `null` when the dialog is cancelled.
 */
export async function runExport(
  deps: ExportRunDeps,
): Promise<{ notice: string; outDir: string | null } | null> {
  const api = { ...createTransferCommandDeps(), ...(deps.commands ?? {}) };
  const pickers: PickerDeps = deps.pickers ?? {};
  const { dbPath, scope } = deps;

  if (scope.kind === 'note-file') {
    const dest = await pickNoteSavePath('导出笔记', noteSaveDefaultPath(scope.title), pickers);
    if (dest === null) return null;
    await api.exportNoteFile(dbPath, scope.nodeId, dest);
    return { notice: `已导出笔记到 ${dest}`, outDir: null };
  }

  const dir = await pickDirectory(
    scope.kind === 'library'
      ? '选择导出位置（将在其中创建新的导出文件夹）'
      : '选择导出位置（将在其中创建「…导出」文件夹）',
    pickers,
  );
  if (dir === null) return null;

  let outcome: ExportOutcomeDto;
  if (scope.kind === 'library') {
    outcome = await api.exportLibraryInto(dbPath, dir);
  } else if (scope.kind === 'folder') {
    outcome = await api.exportNode(dbPath, scope.nodeId, dir);
  } else {
    outcome = scope.nodeIds.length === 1
      ? await api.exportNode(dbPath, scope.nodeIds[0], dir)
      : await api.exportNodes(dbPath, scope.nodeIds, dir);
  }
  return { notice: exportNotice(outcome), outDir: outcome.out_dir };
}
