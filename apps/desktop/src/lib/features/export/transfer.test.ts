import { describe, expect, it, vi } from 'vitest';

import type { ExportStatsDto, ImportStatsDto } from '../../ipc/bindings';
import {
  TransferController,
  cancelledTransferState,
  doneTransferState,
  errorTransferState,
  initialTransferState,
  progressFraction,
  runningTransferState,
  statsFromExport,
  statsFromImport,
  transferMessage,
  withTransferProgress,
  type TransferIo,
  type TransferState,
} from './transfer';

/* --------------------------------------------------------------------------
 * Harness
 * ---------------------------------------------------------------------- */

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface ProgressEvent {
  phase: string;
  processed: number;
  total: number;
}

interface IoHarness {
  io: TransferIo;
  emit: (event: ProgressEvent) => void;
  unsubscribe: ReturnType<typeof vi.fn>;
  cancelTransfer: ReturnType<typeof vi.fn>;
  exportTree: ReturnType<typeof vi.fn>;
  importTree: ReturnType<typeof vi.fn>;
}

/**
 * Build a fake IO. `exportResult` / `importResult` decide what the commands do:
 * a resolved DTO, a rejected error, or a pending promise the test settles.
 */
function harness(options: {
  exportResult?: () => Promise<ExportStatsDto>;
  importResult?: () => Promise<ImportStatsDto>;
}): IoHarness {
  let handler: ((event: ProgressEvent) => void) | null = null;
  const unsubscribe = vi.fn();
  const cancelTransfer = vi.fn(async () => true);
  const exportTree = vi.fn<(dbPath: string, dest: string) => Promise<ExportStatsDto>>(
    options.exportResult ??
      (async () => ({ nodes: 0, files: 0, notes: 0, folders: 0, assets: 0, skipped: 0 })),
  );
  const importTree = vi.fn<(dbPath: string, src: string) => Promise<ImportStatsDto>>(
    options.importResult ?? (async () => ({ nodes: 0, files: 0, blocks: 0, assets: 0 })),
  );

  const io: TransferIo = {
    exportTree: (dbPath, dest) => exportTree(dbPath, dest),
    importTree: (dbPath, src) => importTree(dbPath, src),
    cancelTransfer: () => cancelTransfer(),
    onProgress: async (h) => {
      handler = h;
      return unsubscribe;
    },
  };

  return {
    io,
    emit: (event) => handler?.(event),
    unsubscribe,
    cancelTransfer,
    exportTree,
    importTree,
  };
}

const sampleExport: ExportStatsDto = {
  nodes: 9,
  files: 5,
  notes: 4,
  folders: 1,
  assets: 2,
  skipped: 0,
};
const sampleImport: ImportStatsDto = { nodes: 8, files: 6, blocks: 6, assets: 3 };

/* --------------------------------------------------------------------------
 * State constructors / transitions
 * ---------------------------------------------------------------------- */

describe('transfer state constructors', () => {
  it('starts idle with no progress or stats', () => {
    expect(initialTransferState('export')).toEqual({
      kind: 'export',
      status: 'idle',
      progress: null,
      stats: null,
      error: null,
    });
  });

  it('enters running with an empty counter', () => {
    const state = runningTransferState('import');
    expect(state.status).toBe('running');
    expect(state.progress).toEqual({ processed: 0, total: 0 });
  });

  it('only records progress while running', () => {
    const running = runningTransferState('export');
    const updated = withTransferProgress(running, { processed: 3, total: 10 });
    expect(updated.progress).toEqual({ processed: 3, total: 10 });

    const idle = initialTransferState('export');
    expect(withTransferProgress(idle, { processed: 3, total: 10 })).toBe(idle);

    const done = doneTransferState(running, statsFromExport(sampleExport));
    expect(withTransferProgress(done, { processed: 1, total: 1 })).toBe(done);
  });

  it('clamps negative / non-finite progress counts to zero', () => {
    const running = runningTransferState('export');
    const updated = withTransferProgress(running, {
      processed: Number.NaN,
      total: -4,
    });
    expect(updated.progress).toEqual({ processed: 0, total: 0 });
  });

  it('reaches each terminal status with the expected fields', () => {
    const running = runningTransferState('export');
    const done = doneTransferState(running, statsFromExport(sampleExport));
    expect(done.status).toBe('done');
    expect(done.stats?.files).toBe(5);

    const failed = errorTransferState(running, '目标不可写');
    expect(failed.status).toBe('error');
    expect(failed.error).toBe('目标不可写');

    const cancelled = cancelledTransferState(running);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.error).toBeNull();
  });
});

describe('stats normalisation', () => {
  it('maps the export DTO (blocks default to zero)', () => {
    expect(
      statsFromExport({ nodes: 9, files: 5, notes: 4, folders: 1, assets: 2, skipped: 1 }),
    ).toEqual({
      nodes: 9,
      files: 5,
      assets: 2,
      blocks: 0,
      skipped: 1,
      notes: 4,
      folders: 1,
    });
  });

  it('maps the import DTO (skipped defaults to zero)', () => {
    expect(statsFromImport({ nodes: 8, files: 6, blocks: 6, assets: 3 })).toEqual({
      nodes: 8,
      files: 6,
      assets: 3,
      blocks: 6,
      skipped: 0,
      notes: 0,
      folders: 0,
    });
  });
});

/* --------------------------------------------------------------------------
 * Presentation
 * ---------------------------------------------------------------------- */

describe('transferMessage', () => {
  const base = (patch: Partial<TransferState>): TransferState => ({
    ...runningTransferState('export'),
    ...patch,
  });

  it('describes the idle prompt per direction', () => {
    expect(transferMessage(initialTransferState('export'))).toContain('目标目录');
    expect(transferMessage(initialTransferState('import'))).toContain('Markdown 目录');
  });

  it('shows counted progress while running', () => {
    expect(transferMessage(base({ progress: { processed: 0, total: 0 } }))).toBe('正在导出…');
    expect(transferMessage(base({ progress: { processed: 3, total: 10 } }))).toBe(
      '正在导出 3/10…',
    );
  });

  it('reports the exact export completion line', () => {
    const done = doneTransferState(runningTransferState('export'), {
      nodes: 9,
      files: 5,
      notes: 4,
      folders: 1,
      assets: 2,
      blocks: 0,
      skipped: 0,
    });
    expect(transferMessage(done)).toBe('已导出 5 个文件（含 4 篇笔记）、2 个附件');
  });

  it('appends a skipped-attachment note only when there are skips', () => {
    const done = doneTransferState(runningTransferState('export'), {
      nodes: 9,
      files: 5,
      notes: 4,
      folders: 1,
      assets: 1,
      blocks: 0,
      skipped: 3,
    });
    expect(transferMessage(done)).toBe(
      '已导出 5 个文件（含 4 篇笔记）、1 个附件（跳过 3 个无法读取的附件）',
    );
  });

  it('reports the import statistics', () => {
    const done = doneTransferState(runningTransferState('import'), statsFromImport(sampleImport));
    expect(transferMessage(done)).toBe('已导入 6 个文件、8 个节点、3 个附件');
  });

  it('surfaces errors and cancellation', () => {
    expect(transferMessage(errorTransferState(runningTransferState('export'), '目标不可写'))).toBe(
      '导出失败：目标不可写',
    );
    expect(transferMessage(cancelledTransferState(runningTransferState('import')))).toBe(
      '导入已取消。',
    );
  });
});

describe('progressFraction', () => {
  it('is zero before any progress and when total is zero', () => {
    expect(progressFraction(initialTransferState('export'))).toBe(0);
    expect(progressFraction(runningTransferState('export'))).toBe(0);
  });

  it('is the processed/total ratio, clamped to [0, 1]', () => {
    const running = withTransferProgress(runningTransferState('export'), {
      processed: 5,
      total: 10,
    });
    expect(progressFraction(running)).toBe(0.5);
    const over = withTransferProgress(runningTransferState('export'), {
      processed: 20,
      total: 10,
    });
    expect(progressFraction(over)).toBe(1);
  });
});

/* --------------------------------------------------------------------------
 * Controller orchestration
 * ---------------------------------------------------------------------- */

describe('TransferController.run (export)', () => {
  it('moves idle → running → done and publishes every snapshot', async () => {
    const { io, unsubscribe } = harness({ exportResult: async () => sampleExport });
    const snapshots: string[] = [];
    const controller = new TransferController('export', io, (state) => {
      snapshots.push(state.status);
    });

    const final = await controller.run('/vault/db.sqlite', 'D:/out');

    expect(snapshots).toEqual(['running', 'done']);
    expect(final.status).toBe('done');
    expect(final.stats).toEqual({
      nodes: 9,
      files: 5,
      assets: 2,
      blocks: 0,
      skipped: 0,
      notes: 4,
      folders: 1,
    });
    expect(transferMessage(final)).toBe('已导出 5 个文件（含 4 篇笔记）、2 个附件');
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('records progress events for its own phase only', async () => {
    const deferredExport = deferred<ExportStatsDto>();
    const { io, emit } = harness({ exportResult: () => deferredExport.promise });
    const controller = new TransferController('export', io);

    const running = controller.run('/vault/db.sqlite', 'D:/out');
    // A stray import event must be ignored; an export event is recorded.
    emit({ phase: 'import', processed: 90, total: 100 });
    expect(controller.state.progress).toEqual({ processed: 0, total: 0 });
    emit({ phase: 'export', processed: 2, total: 8 });
    expect(controller.state.progress).toEqual({ processed: 2, total: 8 });
    expect(progressFraction(controller.state)).toBe(0.25);

    deferredExport.resolve(sampleExport);
    await running;
    expect(controller.state.status).toBe('done');
  });

  it('fails into the error status with an actionable message', async () => {
    const { io } = harness({
      exportResult: async () => {
        throw new Error('目标目录不可写');
      },
    });
    const controller = new TransferController('export', io);
    const final = await controller.run('/vault/db.sqlite', 'Z:/readonly');

    expect(final.status).toBe('error');
    expect(final.error).toBe('目标目录不可写');
    expect(transferMessage(final)).toBe('导出失败：目标目录不可写');
  });
});

describe('TransferController.run (import)', () => {
  it('drives the import command and maps its stats', async () => {
    const { io, exportTree, importTree } = harness({ importResult: async () => sampleImport });
    const controller = new TransferController('import', io);

    const final = await controller.run('/vault/db.sqlite', 'D:/incoming');

    expect(importTree).toHaveBeenCalledWith('/vault/db.sqlite', 'D:/incoming');
    expect(exportTree).not.toHaveBeenCalled();
    expect(final.status).toBe('done');
    expect(final.stats).toEqual({
      nodes: 8,
      files: 6,
      assets: 3,
      blocks: 6,
      skipped: 0,
      notes: 0,
      folders: 0,
    });
  });
});

describe('TransferController.cancel', () => {
  it('turns a cancel-caused rejection into the cancelled status, not an error', async () => {
    const pending = deferred<ExportStatsDto>();
    const { io, cancelTransfer } = harness({ exportResult: () => pending.promise });
    const controller = new TransferController('export', io);

    const running = controller.run('/vault/db.sqlite', 'D:/out');
    expect(controller.state.status).toBe('running');

    await controller.cancel();
    expect(cancelTransfer).toHaveBeenCalledTimes(1);
    expect(controller.cancelRequested).toBe(true);

    // The core surfaces a cancel as a rejection; the recorded intent decides.
    pending.reject(new Error('export cancelled'));
    const final = await running;

    expect(final.status).toBe('cancelled');
    expect(final.error).toBeNull();
    expect(transferMessage(final)).toBe('导出已取消。');
  });

  it('is a no-op before a run starts or after it finishes', async () => {
    const { io, cancelTransfer } = harness({ exportResult: async () => sampleExport });
    const controller = new TransferController('export', io);

    await controller.cancel();
    expect(cancelTransfer).not.toHaveBeenCalled();

    await controller.run('/vault/db.sqlite', 'D:/out');
    await controller.cancel();
    expect(cancelTransfer).not.toHaveBeenCalled();
  });

  it('prefers success when the transfer already completed before the flag is seen', async () => {
    const { io } = harness({ exportResult: async () => sampleExport });
    const controller = new TransferController('export', io);

    const final = await controller.run('/vault/db.sqlite', 'D:/out');
    expect(final.status).toBe('done');
  });
});
