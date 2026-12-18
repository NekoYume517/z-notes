import { describe, expect, it, vi } from 'vitest';

import type { ExportOutcomeDto, ImportOutcomeDto, TreeEntryDto } from '../../ipc/bindings';
import type { NotesStore } from '../../stores/notes';
import {
  blankImportParent,
  canExportCurrentFolder,
  createTransferCommandDeps,
  destinationTitle,
  exportNotice,
  importNotice,
  resolveImportParent,
  runExport,
  runImport,
  type TransferCommandDeps,
} from './transferFlow';

function folder(id: number, title: string, parentId: number | null = null): TreeEntryDto {
  return {
    depth: 0,
    node: {
      id,
      uid: `uid-${id}`,
      parent_id: parentId,
      node_type: 'folder',
      title,
      icon: null,
      sort: id,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
      deleted: false,
    },
  };
}

const store = {
  tree: [folder(1, '工作'), folder(2, '默认'), folder(3, '项目', 1)],
} as unknown as NotesStore;

const importOutcome: ImportOutcomeDto = {
  stats: { nodes: 3, files: 2, blocks: 2, assets: 1 },
  node_ids: [10, 11],
};

const exportOutcome: ExportOutcomeDto = {
  stats: { nodes: 3, files: 3, notes: 2, folders: 1, assets: 1, skipped: 0 },
  out_dir: 'D:/out/项目导出',
};

function fakeCommands(overrides: Partial<TransferCommandDeps> = {}): TransferCommandDeps {
  return {
    importInto: vi.fn(async () => importOutcome),
    importFiles: vi.fn(async () => importOutcome),
    exportNode: vi.fn(async () => exportOutcome),
    exportNodes: vi.fn(async () => exportOutcome),
    exportNoteFile: vi.fn(async () => ({ nodes: 1, files: 1 })),
    exportLibraryInto: vi.fn(async () => ({ ...exportOutcome, out_dir: 'D:/out/笔记库导出' })),
    ...overrides,
  };
}

describe('destination helpers', () => {
  it('resolves the destination title and falls back to 默认', () => {
    expect(destinationTitle(store, 1)).toBe('工作');
    expect(destinationTitle(store, null)).toBe('默认');
    expect(destinationTitle(store, 999)).toBe('未命名');
  });

  it('picks the explicit folder when given, otherwise the 默认 folder, otherwise null', () => {
    expect(resolveImportParent(store, 1)).toBe(1);
    expect(resolveImportParent(store, null)).toBe(2);
    expect(resolveImportParent(store, undefined)).toBe(2);
    const noDefault = { tree: [folder(1, '工作')] } as unknown as NotesStore;
    expect(resolveImportParent(noDefault, null)).toBeNull();
  });

  it('blank-space import targets the current folder in directory mode, else 默认', () => {
    expect(blankImportParent(store, 'tree', null)).toBe(2);
    expect(blankImportParent(store, 'directory', null)).toBe(2);
    expect(blankImportParent(store, 'directory', 1)).toBe(1);
    expect(blankImportParent(store, 'tree', 1)).toBe(2);
  });

  it('offers "导出当前文件夹…" only inside a directory-mode folder', () => {
    expect(canExportCurrentFolder('directory', 1)).toBe(true);
    expect(canExportCurrentFolder('directory', null)).toBe(false);
    expect(canExportCurrentFolder('tree', 1)).toBe(false);
  });
});

describe('notice wording', () => {
  it('describes an import with counts and destination', () => {
    expect(importNotice(importOutcome, '默认')).toBe('已导入 2 篇笔记、1 个附件到「默认」');
    const plain: ImportOutcomeDto = { stats: { nodes: 1, files: 1, blocks: 0, assets: 0 }, node_ids: [1] };
    expect(importNotice(plain, '工作')).toBe('已导入 1 篇笔记到「工作」');
  });

  it('describes an export with counts and the created directory', () => {
    expect(exportNotice(exportOutcome)).toBe('已导出 2 篇笔记、1 个文件夹、1 个附件到 D:/out/项目导出');
    const noAssets: ExportOutcomeDto = {
      stats: { nodes: 1, files: 1, notes: 1, folders: 0, assets: 0, skipped: 0 },
      out_dir: 'D:/out/x',
    };
    expect(exportNotice(noAssets)).toBe('已导出 1 篇笔记、0 个文件夹到 D:/out/x');
  });
});

describe('runImport', () => {
  it('folder choice: opens the folder picker and imports into the chosen destination', async () => {
    const open = vi.fn(async () => 'D:/incoming');
    const commands = fakeCommands();
    const result = await runImport({
      dbPath: '/vault/.znotes/index.db',
      store,
      parentId: 1,
      choice: 'folder',
      pickers: { open },
      commands,
    });
    expect(open).toHaveBeenCalledWith({
      title: '选择要导入的文件夹（Markdown 目录或 Docmost 导出包）',
      directory: true,
      multiple: false,
    });
    expect(commands.importInto).toHaveBeenCalledWith('/vault/.znotes/index.db', 'D:/incoming', 1, null);
    expect(result?.revealId).toBe(10);
    expect(result?.folderTitle).toBe('工作');
    expect(result?.notice).toBe('已导入 2 篇笔记、1 个附件到「工作」');
  });

  it('files choice: one picked file goes through importInto, several through importFiles', async () => {
    const commands = fakeCommands();
    const single = await runImport({
      dbPath: '/db',
      store,
      parentId: null,
      choice: 'files',
      pickers: { open: vi.fn(async () => ['D:/a.md']) },
      commands,
    });
    expect(commands.importInto).toHaveBeenCalledWith('/db', 'D:/a.md', 2, null);
    expect(commands.importFiles).not.toHaveBeenCalled();
    expect(single?.folderTitle).toBe('默认');

    const several = await runImport({
      dbPath: '/db',
      store,
      parentId: 3,
      choice: 'files',
      pickers: { open: vi.fn(async () => ['D:/a.md', 'D:/b.md']) },
      commands,
    });
    expect(commands.importFiles).toHaveBeenCalledWith('/db', ['D:/a.md', 'D:/b.md'], 3);
    expect(several?.notice).toBe('已导入 2 篇笔记、1 个附件到「项目」');
  });

  it('returns null without touching the backend when the native dialog is cancelled', async () => {
    const commands = fakeCommands();
    const folder = await runImport({
      dbPath: '/db', store, parentId: null, choice: 'folder',
      pickers: { open: vi.fn(async () => null) }, commands,
    });
    expect(folder).toBeNull();
    const files = await runImport({
      dbPath: '/db', store, parentId: null, choice: 'files',
      pickers: { open: vi.fn(async () => null) }, commands,
    });
    expect(files).toBeNull();
    expect(commands.importInto).not.toHaveBeenCalled();
    expect(commands.importFiles).not.toHaveBeenCalled();
  });

  it('propagates backend errors (the caller turns them into a notice)', async () => {
    const commands = fakeCommands({
      importInto: vi.fn(async () => {
        throw new Error('所选内容中没有可导入的 Markdown 笔记（.md）或 Docmost 导出包');
      }),
    });
    await expect(
      runImport({
        dbPath: '/db', store, parentId: null, choice: 'folder',
        pickers: { open: vi.fn(async () => 'D:/empty') }, commands,
      }),
    ).rejects.toThrow('没有可导入');
  });
});

describe('runExport', () => {
  it('library scope: picks a directory and exports into a fresh sub-folder', async () => {
    const open = vi.fn(async () => 'D:/backups');
    const commands = fakeCommands();
    const result = await runExport({
      dbPath: '/db', scope: { kind: 'library' }, pickers: { open }, commands,
    });
    expect(open).toHaveBeenCalledWith({
      title: '选择导出位置（将在其中创建新的导出文件夹）',
      directory: true,
      multiple: false,
    });
    expect(commands.exportLibraryInto).toHaveBeenCalledWith('/db', 'D:/backups');
    expect(result?.outDir).toBe('D:/out/笔记库导出');
    expect(result?.notice).toContain('D:/out/笔记库导出');
  });

  it('folder scope: exports that subtree into a fresh sub-folder', async () => {
    const commands = fakeCommands();
    const result = await runExport({
      dbPath: '/db',
      scope: { kind: 'folder', nodeId: 3 },
      pickers: { open: vi.fn(async () => 'D:/out') },
      commands,
    });
    expect(commands.exportNode).toHaveBeenCalledWith('/db', 3, 'D:/out');
    expect(commands.exportNodes).not.toHaveBeenCalled();
    expect(result?.notice).toBe('已导出 2 篇笔记、1 个文件夹、1 个附件到 D:/out/项目导出');
  });

  it('nodes scope: one node uses exportNode, several use exportNodes', async () => {
    const commands = fakeCommands();
    await runExport({
      dbPath: '/db', scope: { kind: 'nodes', nodeIds: [5] }, pickers: { open: vi.fn(async () => 'D:/out') }, commands,
    });
    expect(commands.exportNode).toHaveBeenCalledWith('/db', 5, 'D:/out');
    await runExport({
      dbPath: '/db', scope: { kind: 'nodes', nodeIds: [5, 6] }, pickers: { open: vi.fn(async () => 'D:/out') }, commands,
    });
    expect(commands.exportNodes).toHaveBeenCalledWith('/db', [5, 6], 'D:/out');
  });

  it('single note scope: uses the save dialog and the exact .md path', async () => {
    const save = vi.fn(async () => 'D:/out/周报.md');
    const commands = fakeCommands();
    const result = await runExport({
      dbPath: '/db',
      scope: { kind: 'note-file', nodeId: 7, title: '周报' },
      pickers: { save },
      commands,
    });
    expect(save).toHaveBeenCalledWith({
      title: '导出笔记',
      defaultPath: '周报.md',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    expect(commands.exportNoteFile).toHaveBeenCalledWith('/db', 7, 'D:/out/周报.md');
    expect(result?.notice).toBe('已导出笔记到 D:/out/周报.md');
  });

  it('returns null without calling the backend when the dialog is cancelled', async () => {
    const commands = fakeCommands();
    expect(
      await runExport({ dbPath: '/db', scope: { kind: 'library' }, pickers: { open: vi.fn(async () => null) }, commands }),
    ).toBeNull();
    expect(
      await runExport({
        dbPath: '/db', scope: { kind: 'note-file', nodeId: 1, title: 'x' },
        pickers: { save: vi.fn(async () => null) }, commands,
      }),
    ).toBeNull();
    expect(commands.exportLibraryInto).not.toHaveBeenCalled();
    expect(commands.exportNoteFile).not.toHaveBeenCalled();
  });

  it('propagates backend errors', async () => {
    const commands = fakeCommands({
      exportNode: vi.fn(async () => {
        throw new Error('导出目标不能位于笔记库的 notes 或 .znotes 目录内');
      }),
    });
    await expect(
      runExport({
        dbPath: '/db', scope: { kind: 'folder', nodeId: 1 },
        pickers: { open: vi.fn(async () => 'D:/vault/notes') }, commands,
      }),
    ).rejects.toThrow('不能位于笔记库');
  });
});

describe('createTransferCommandDeps', () => {
  it('exposes every command binding the flow needs', () => {
    const deps = createTransferCommandDeps();
    expect(typeof deps.importInto).toBe('function');
    expect(typeof deps.importFiles).toBe('function');
    expect(typeof deps.exportNode).toBe('function');
    expect(typeof deps.exportNodes).toBe('function');
    expect(typeof deps.exportNoteFile).toBe('function');
    expect(typeof deps.exportLibraryInto).toBe('function');
  });
});
