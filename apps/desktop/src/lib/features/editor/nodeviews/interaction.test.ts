/**
 * N45 asset/event helpers — pure-logic tests.
 *
 * Covers the pieces the editor event wiring relies on: the paste/drop file
 * extraction, the native drag position hit-test, the visible import notice, and
 * the vault-scoped asset URL resolver (no Tauri host needed — `convertFileSrc`
 * is injected).
 */
import { describe, expect, it } from 'vitest';
import { EditorState, type Transaction } from 'prosemirror-state';

import { createEmptyDoc, editorSchema } from '../schema';
import {
  MAX_ATTACHMENT_BYTES,
  createAssetResolver,
  dropIntent,
  filesOf,
  importFilesWithNotice,
  importPathsWithNotice,
  isPointInsideRect,
  joinVaultPath,
  noticeForResults,
  pasteIntent,
  safeRelativeHref,
  vaultRootOf,
  type AttachmentFile,
  type EditorLike,
  type ImportBytesInvoker,
  type ImportPathInvoker,
  type ImportResult,
} from '../attachment';

function fileOf(name: string): AttachmentFile {
  return {
    name,
    type: 'image/png',
    size: 3,
    arrayBuffer: async () => new ArrayBuffer(3),
  };
}

function tooLargeResult(size = MAX_ATTACHMENT_BYTES + 1): ImportResult {
  return {
    ok: false,
    reason: 'too_large',
    message: '文件过大',
    size,
    maxBytes: MAX_ATTACHMENT_BYTES,
  };
}

function failedResult(message: string): ImportResult {
  return { ok: false, reason: 'error', message, size: null, maxBytes: null };
}

function okResult(): ImportResult {
  return {
    ok: true,
    attachment: {
      id: 1,
      uid: 'uid',
      node_id: 7,
      hash: 'a'.repeat(64),
      mime: 'image/png',
      size: 3,
      path: 'notes/assets/a.png',
      href: 'assets/a.png',
      filename: 'a.png',
      kind: 'image',
      deduplicated: false,
    },
  };
}

describe('paste/drop file extraction', () => {
  it('reads files from a paste or drop carrier', () => {
    const a = fileOf('a.png');
    const b = fileOf('b.png');
    expect(filesOf({ files: [a, b] })).toEqual([a, b]);
    expect(filesOf({ files: [a, null as unknown as AttachmentFile] })).toEqual([a]);
  });

  it('returns an empty list for text-only payloads', () => {
    expect(filesOf(null)).toEqual([]);
    expect(filesOf(undefined)).toEqual([]);
    expect(filesOf({})).toEqual([]);
    expect(filesOf({ files: null })).toEqual([]);
    expect(filesOf({ files: [] })).toEqual([]);
  });
});

describe('native drag position', () => {
  const rect = { left: 0, top: 0, right: 200, bottom: 100 };

  it('accepts drops inside the editor surface', () => {
    expect(isPointInsideRect({ x: 10, y: 10 }, rect)).toBe(true);
    expect(isPointInsideRect({ x: 200, y: 100 }, rect)).toBe(true);
  });

  it('rejects drops outside the editor surface', () => {
    expect(isPointInsideRect({ x: 201, y: 50 }, rect)).toBe(false);
    expect(isPointInsideRect({ x: 50, y: 101 }, rect)).toBe(false);
    expect(isPointInsideRect(null, rect)).toBe(false);
  });

  it('converts physical pixels to CSS pixels using the device ratio', () => {
    // A 2x display reports (100, 50) for a CSS point of (50, 25).
    expect(isPointInsideRect({ x: 100, y: 50 }, rect, 2)).toBe(true);
    expect(isPointInsideRect({ x: 500, y: 50 }, rect, 2)).toBe(false);
    // A non-positive ratio must not divide by zero.
    expect(isPointInsideRect({ x: 10, y: 10 }, rect, 0)).toBe(true);
  });
});

describe('visible import notice', () => {
  it('is silent for an empty batch', () => {
    expect(noticeForResults([])).toBeNull();
  });

  it('reports oversized files with the limit', () => {
    const notice = noticeForResults([tooLargeResult()]);
    expect(notice?.severity).toBe('error');
    expect(notice?.message).toContain('文件过大');
    expect(notice?.message).toContain('50.0 MB');
  });

  it('mentions additional failures alongside oversized files', () => {
    const notice = noticeForResults([tooLargeResult(), failedResult('boom')]);
    expect(notice?.severity).toBe('error');
    expect(notice?.message).toContain('另有 1 个导入失败');
  });

  it('reports backend failures', () => {
    const notice = noticeForResults([failedResult('disk gone')]);
    expect(notice?.severity).toBe('error');
    expect(notice?.message).toBe('附件导入失败：disk gone');
  });

  it('confirms successful imports', () => {
    const notice = noticeForResults([okResult(), okResult()]);
    expect(notice).toEqual({ severity: 'success', message: '已添加 2 个附件' });
  });
});

describe('paste/drop dispatch', () => {
  it('imports a paste that carries files', () => {
    const intent = pasteIntent({ files: [fileOf('a.png')] });
    expect(intent.handled).toBe(true);
    expect(intent.files).toHaveLength(1);
    expect(intent.point).toBeNull();
  });

  it('leaves a text paste to ProseMirror', () => {
    expect(pasteIntent(null).handled).toBe(false);
    expect(pasteIntent({ files: [] }).handled).toBe(false);
  });

  it('imports a drop that carries files at the pointer', () => {
    const intent = dropIntent({ files: [fileOf('a.png')] }, { x: 40, y: 12 });
    expect(intent.handled).toBe(true);
    expect(intent.point).toEqual({ x: 40, y: 12 });
  });

  it('converts a physical-pixel drop position to CSS pixels', () => {
    const intent = dropIntent({ files: [fileOf('a.png')] }, { x: 80, y: 24 }, 2);
    expect(intent.point).toEqual({ x: 40, y: 12 });
  });

  it('leaves an internal node drag to ProseMirror', () => {
    const intent = dropIntent({ files: [] }, { x: 10, y: 10 });
    expect(intent.handled).toBe(false);
    expect(intent.point).toBeNull();
  });
});

describe('import batch dispatch', () => {
  /** A view over real editor state, so inserted nodes actually land. */
  function fakeView(): EditorLike {
    let state = EditorState.create({ schema: editorSchema, doc: createEmptyDoc() });
    return {
      get state() {
        return state;
      },
      dispatch(transaction: Transaction) {
        state = state.apply(transaction);
      },
      focus() {
        /* no-op */
      },
    };
  }

  function count(view: EditorLike, name: string): number {
    let found = 0;
    view.state.doc.descendants((node) => {
      if (node.type === editorSchema.nodes[name]) found += 1;
      return true;
    });
    return found;
  }

  const target = { dbPath: 'C:/vault/.znotes/index.db', noteId: 7 };

  it('imports pasted files and returns a success notice', async () => {
    const view = fakeView();
    const ok = okResult();
    const invoke: ImportBytesInvoker = async () => ({
      status: 'ok',
      data: ok.ok ? ok.attachment : (null as never),
    });

    const batch = await importFilesWithNotice(view, editorSchema, target, [fileOf('a.png')], invoke);
    expect(batch.results).toHaveLength(1);
    expect(batch.notice).toEqual({ severity: 'success', message: '已添加 1 个附件' });
    expect(count(view, 'image')).toBe(1);
  });

  it('surfaces an oversized paste as an error notice and inserts nothing', async () => {
    const view = fakeView();
    const huge: AttachmentFile = {
      name: 'huge.png',
      type: 'image/png',
      size: MAX_ATTACHMENT_BYTES + 1,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
    const batch = await importFilesWithNotice(view, editorSchema, target, [huge]);
    expect(batch.results[0].ok).toBe(false);
    expect(batch.notice?.severity).toBe('error');
    expect(batch.notice?.message).toContain('文件过大');
    expect(count(view, 'image')).toBe(0);
  });

  it('imports native drop paths and reports the notice', async () => {
    const view = fakeView();
    const invoke: ImportPathInvoker = async () => ({
      status: 'ok',
      data: {
        id: 2,
        uid: 'uid2',
        node_id: 7,
        hash: 'b'.repeat(64),
        mime: 'application/pdf',
        size: 2048,
        path: 'notes/assets/p.pdf',
        href: 'assets/p.pdf',
        filename: 'p.pdf',
        kind: 'pdf',
        deduplicated: false,
      },
    });
    const batch = await importPathsWithNotice(
      view,
      editorSchema,
      target,
      ['C:\\vault\\p.pdf'],
      invoke,
    );
    expect(batch.results[0].ok).toBe(true);
    expect(batch.notice?.severity).toBe('success');
    expect(count(view, 'attachment')).toBe(1);
  });
});

describe('vault-scoped asset resolution', () => {
  const convert = (path: string): string => `asset://localhost/${path.replace(/\\/g, '/')}`;

  it('locates the vault root two levels above the index database', () => {
    expect(vaultRootOf('C:/vault/.znotes/index.db')).toBe('C:/vault');
    expect(vaultRootOf('C:\\vault\\.znotes\\index.db')).toBe('C:\\vault');
    expect(vaultRootOf('\\\\?\\C:\\vault\\.znotes\\index.db')).toBe('C:\\vault');
    expect(vaultRootOf('/vault/.znotes/index.db')).toBe('/vault');
    expect(vaultRootOf('index.db')).toBe('');
  });

  it('joins paths keeping the base separator style', () => {
    expect(joinVaultPath('C:/vault', 'assets/a.png')).toBe('C:/vault/assets/a.png');
    expect(joinVaultPath('C:\\vault', 'assets/a.png')).toBe('C:\\vault\\assets\\a.png');
    expect(joinVaultPath('C:\\vault', 'notes/日记/assets/a.png')).toBe(
      'C:\\vault\\notes\\日记\\assets\\a.png',
    );
    expect(joinVaultPath('C:/vault/', '/assets/a.png')).toBe('C:/vault/assets/a.png');
    expect(joinVaultPath('', 'assets/a.png')).toBe('assets/a.png');
  });

  it('rejects references that could escape the vault', () => {
    expect(safeRelativeHref('assets/a.png')).toBe('assets/a.png');
    expect(safeRelativeHref('./assets//a.png')).toBe('assets/a.png');
    expect(safeRelativeHref('../secret.txt')).toBeNull();
    expect(safeRelativeHref('assets/../../secret.txt')).toBeNull();
    expect(safeRelativeHref('C:\\Windows\\win.ini')).toBeNull();
    expect(safeRelativeHref('/etc/passwd')).toBeNull();
    expect(safeRelativeHref('   ')).toBeNull();
  });

  it('drops the editor-only width fragment before resolving a path', () => {
    expect(safeRelativeHref('assets/a.png#znotes-w=420')).toBe('assets/a.png');
    expect(safeRelativeHref('assets/video.mp4#znotes-w=600')).toBe('assets/video.mp4');
    const resolve = createAssetResolver('C:/vault/.znotes/index.db', 'notes', convert);
    expect(resolve('assets/a.png#znotes-w=420')).toBe(
      'asset://localhost/C:/vault/notes/assets/a.png',
    );
    expect(resolve('assets/clip.mp4#znotes-w=600')).toBe(
      'asset://localhost/C:/vault/notes/assets/clip.mp4',
    );
    // An unrelated fragment is still part of the reference and is kept.
    expect(resolve('assets/page.pdf#section')).toBe(
      'asset://localhost/C:/vault/notes/assets/page.pdf#section',
    );
  });

  it('resolves note-relative hrefs under the note directory', () => {
    const resolve = createAssetResolver('C:/vault/.znotes/index.db', 'notes/项目', convert);
    expect(resolve('assets/photo.png')).toBe(
      'asset://localhost/C:/vault/notes/项目/assets/photo.png',
    );
  });

  it('resolves against the vault root when the note directory is unknown', () => {
    const resolve = createAssetResolver('C:\\vault\\.znotes\\index.db', null, convert);
    expect(resolve('notes/assets/photo.png')).toBe(
      'asset://localhost/C:/vault/notes/assets/photo.png',
    );
  });

  it('passes through already-displayable URLs and refuses unsafe ones', () => {
    const resolve = createAssetResolver('C:/vault/.znotes/index.db', 'notes', convert);
    expect(resolve('https://example.com/a.png')).toBe('https://example.com/a.png');
    expect(resolve('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(resolve('../../outside.png')).toBeNull();
    expect(resolve('C:\\Windows\\x.png')).toBeNull();
    expect(resolve('')).toBeNull();
  });

  it('refuses to resolve anything without a usable vault root', () => {
    const resolve = createAssetResolver('index.db', null, convert);
    expect(resolve('assets/a.png')).toBeNull();
  });
});
