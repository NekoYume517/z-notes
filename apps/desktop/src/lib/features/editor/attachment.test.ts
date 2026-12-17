/**
 * N16 attachment import — pure-logic tests.
 *
 * The IPC layer is injected, so these exercise the real paste/drop pipeline
 * (size checks, byte reading, error mapping, node building and insertion into a
 * real ProseMirror state) without a Tauri host.
 */
import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import { history, undo } from 'prosemirror-history';

import type { AttachmentDto_Serialize, AppError } from '../../ipc/bindings';
import { createEmptyDoc, editorSchema } from './schema';
import {
  MAX_ATTACHMENT_BYTES,
  basename,
  buildAttachmentNode,
  buildAttachmentSizeMap,
  cardMeta,
  formatBytes,
  importAndInsert,
  importAttachmentFile,
  importAttachmentPath,
  importFilesAndInsert,
  importPathsAndInsert,
  insertAttachment,
  insertAttachments,
  kindFor,
  lookupAttachmentSize,
  mimeForFileName,
  normalizeKind,
  suggestFileName,
  type AttachmentFile,
  type EditorLike,
  type ImportBytesInvoker,
  type ImportEnvelope,
  type ImportPathInvoker,
} from './attachment';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

type WireAttachment = AttachmentDto_Serialize;

function dto(overrides: Partial<WireAttachment> = {}): WireAttachment {
  return {
    id: 1,
    uid: 'attachment-uid',
    node_id: 7,
    hash: 'a'.repeat(64),
    mime: 'image/png',
    size: 4,
    path: 'notes/assets/photo-aaaaaaaa.png',
    href: 'assets/photo-aaaaaaaa.png',
    filename: 'photo-aaaaaaaa.png',
    kind: 'image',
    deduplicated: false,
    ...overrides,
  };
}

function fileOf(name: string, type: string, bytes: number[]): AttachmentFile {
  return {
    name,
    type,
    size: bytes.length,
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
  };
}

/** A view over real editor state, so transactions actually apply. */
function fakeView(
  initial?: ReturnType<typeof createEmptyDoc>,
  selection?: { from: number; to?: number },
): EditorLike {
  let state = EditorState.create({ schema: editorSchema, doc: initial ?? createEmptyDoc() });
  if (selection) {
    state = state.apply(
      state.tr.setSelection(
        TextSelection.create(state.doc, selection.from, selection.to ?? selection.from),
      ),
    );
  }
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

function collectTextNodes(view: EditorLike, name: string): number {
  let count = 0;
  view.state.doc.descendants((node) => {
    if (node.type === editorSchema.nodes[name]) count += 1;
    return true;
  });
  return count;
}

/* -------------------------------------------------------------------------- */
/* Classification                                                              */
/* -------------------------------------------------------------------------- */

describe('attachment classification', () => {
  it('maps extensions to MIME types', () => {
    expect(mimeForFileName('photo.PNG')).toBe('image/png');
    expect(mimeForFileName('clip.webm')).toBe('video/webm');
    expect(mimeForFileName('voice.m4a')).toBe('audio/mp4');
    expect(mimeForFileName('paper.pdf')).toBe('application/pdf');
    expect(mimeForFileName('mystery.xyz')).toBeNull();
    expect(mimeForFileName('noextension')).toBeNull();
  });

  it('classifies images, PDFs, audio and video for inline cards', () => {
    expect(kindFor('image/png', 'x')).toBe('image');
    expect(kindFor('application/pdf', 'x.pdf')).toBe('pdf');
    expect(kindFor('audio/mpeg', 'x.mp3')).toBe('audio');
    expect(kindFor('video/mp4', 'x.mp4')).toBe('video');
    expect(kindFor('application/zip', 'x.zip')).toBe('file');
    // Falls back to the file name when the MIME type is missing.
    expect(kindFor(null, 'photo.jpeg')).toBe('image');
    expect(kindFor('', 'song.flac')).toBe('audio');
    expect(kindFor(undefined, 'unknown.bin')).toBe('file');
  });

  it('normalizes wire kind strings', () => {
    expect(normalizeKind('audio')).toBe('audio');
    expect(normalizeKind('nonsense')).toBe('file');
    expect(normalizeKind(null)).toBe('file');
  });

  it('formats byte sizes for the card subtitle', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(820)).toBe('820 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(2 * 1024 * 1024)).toBe('2.0 MB');
  });

  it('suggests names for nameless clipboard images', () => {
    expect(suggestFileName('photo.png', 'image/png')).toBe('photo.png');
    expect(suggestFileName('C:\\Users\\me\\photo.png', 'image/png')).toBe('photo.png');
    expect(suggestFileName('', 'image/png')).toBe('pasted-image.png');
    expect(suggestFileName(null, 'video/mp4')).toBe('pasted-video.mp4');
    expect(suggestFileName('   ', null)).toBe('pasted-file.bin');
    expect(basename('dir/sub/file.txt')).toBe('file.txt');
  });
});

/* -------------------------------------------------------------------------- */
/* Paste (bytes)                                                               */
/* -------------------------------------------------------------------------- */

describe('importAttachmentFile', () => {
  it('reads the file and sends display name plus bytes over IPC', async () => {
    const calls: Array<{ dbPath: string; noteId: number; fileName: string; bytes: number[] }> = [];
    const invoke: ImportBytesInvoker = async (dbPath, noteId, fileName, bytes) => {
      calls.push({ dbPath, noteId, fileName, bytes });
      return { status: 'ok', data: dto() };
    };

    const result = await importAttachmentFile(
      'db.sqlite',
      7,
      fileOf('photo.png', 'image/png', [1, 2, 3, 4]),
      invoke,
    );

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.attachment.href).toBe('assets/photo-aaaaaaaa.png');
    expect(calls).toEqual([
      { dbPath: 'db.sqlite', noteId: 7, fileName: 'photo.png', bytes: [1, 2, 3, 4] },
    ]);
  });

  it('rejects an oversized file before reading it', async () => {
    let read = false;
    const file: AttachmentFile = {
      name: 'huge.bin',
      type: 'application/octet-stream',
      size: MAX_ATTACHMENT_BYTES + 1,
      arrayBuffer: async () => {
        read = true;
        return new ArrayBuffer(0);
      },
    };
    let invoked = false;
    const invoke: ImportBytesInvoker = async () => {
      invoked = true;
      return { status: 'ok', data: dto() };
    };

    const result = await importAttachmentFile('db.sqlite', 7, file, invoke);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('too_large');
      expect(result.maxBytes).toBe(MAX_ATTACHMENT_BYTES);
    }
    expect(read).toBe(false);
    expect(invoked).toBe(false);
  });

  it('re-checks the size after reading the bytes', async () => {
    const file: AttachmentFile = {
      name: 'liar.bin',
      type: 'application/octet-stream',
      size: 1,
      arrayBuffer: async () => new ArrayBuffer(MAX_ATTACHMENT_BYTES + 1),
    };
    const invoke: ImportBytesInvoker = async () => ({ status: 'ok', data: dto() });

    const result = await importAttachmentFile('db.sqlite', 7, file, invoke);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('too_large');
  });

  it('maps the backend TOO_LARGE error to a promptable failure', async () => {
    const error: AppError = {
      code: 'TOO_LARGE',
      message: 'attachment is too large',
      detail: `size=${MAX_ATTACHMENT_BYTES + 1} max=${MAX_ATTACHMENT_BYTES}`,
    };
    const invoke: ImportBytesInvoker = async () => ({ status: 'error', error });

    const result = await importAttachmentFile(
      'db.sqlite',
      7,
      fileOf('big.png', 'image/png', [1]),
      invoke,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('too_large');
      expect(result.message).toContain('过大');
    }
  });

  it('does not treat INVALID_QUERY with a "too large" message as the size limit', async () => {
    // The size limit now has its own code, so a same-worded INVALID_QUERY error
    // must fall through to the generic failure path (no message sniffing).
    const error: AppError = {
      code: 'INVALID_QUERY',
      message: 'attachment is too large',
    };
    const invoke: ImportBytesInvoker = async () => ({ status: 'error', error });

    const result = await importAttachmentFile(
      'db.sqlite',
      7,
      fileOf('odd.png', 'image/png', [1]),
      invoke,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('error');
      expect(result.message).toBe('attachment is too large');
    }
  });

  it('maps other backend failures and transport throws without throwing', async () => {
    const failing: ImportBytesInvoker = async () => ({
      status: 'error',
      error: { code: 'NOT_FOUND', message: 'note 9 not found' },
    });
    const notFound = await importAttachmentFile(
      'db.sqlite',
      9,
      fileOf('x.png', 'image/png', [1]),
      failing,
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.message).toBe('note 9 not found');

    const broken: ImportBytesInvoker = async () => {
      throw new Error('ipc down');
    };
    const failed = await importAttachmentFile(
      'db.sqlite',
      7,
      fileOf('x.png', 'image/png', [1]),
      broken,
    );
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.reason).toBe('error');
      expect(failed.message).toBe('ipc down');
    }
  });

  it('reports a read failure instead of throwing', async () => {
    const file: AttachmentFile = {
      name: 'x.bin',
      type: 'application/octet-stream',
      size: 10,
      arrayBuffer: async () => {
        throw new Error('disk gone');
      },
    };
    const result = await importAttachmentFile('db.sqlite', 7, file);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toBe('disk gone');
  });
});

/* -------------------------------------------------------------------------- */
/* Native drag/drop (paths)                                                    */
/* -------------------------------------------------------------------------- */

describe('importAttachmentPath', () => {
  it('passes the OS path straight to the backend', async () => {
    const calls: string[] = [];
    const invoke: ImportPathInvoker = async (_dbPath, _noteId, sourcePath) => {
      calls.push(sourcePath);
      return { status: 'ok', data: dto({ kind: 'pdf', mime: 'application/pdf' }) };
    };

    const result = await importAttachmentPath(
      'db.sqlite',
      7,
      'C:\\vault\\paper.pdf',
      invoke,
    );

    expect(calls).toEqual(['C:\\vault\\paper.pdf']);
    expect(result.ok).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Nodes and insertion                                                         */
/* -------------------------------------------------------------------------- */

describe('editor node building', () => {
  it('uses an image node for images and an attachment card otherwise', () => {
    const image = buildAttachmentNode(dto(), editorSchema);
    expect(image.type).toBe(editorSchema.nodes.image);
    expect(image.attrs.src).toBe('assets/photo-aaaaaaaa.png');
    expect(image.attrs.alt).toBe('photo-aaaaaaaa.png');

    const pdf = buildAttachmentNode(
      dto({ kind: 'pdf', mime: 'application/pdf', filename: 'paper-12345678.pdf' }),
      editorSchema,
    );
    expect(pdf.type).toBe(editorSchema.nodes.attachment);
    expect(pdf.attrs.href).toBe('assets/photo-aaaaaaaa.png');
    expect(pdf.attrs.filename).toBe('paper-12345678.pdf');
    expect(pdf.attrs.mime).toBe('application/pdf');
    expect(pdf.attrs.size).toBe(4);

    for (const kind of ['audio', 'video', 'file'] as const) {
      const node = buildAttachmentNode(dto({ kind, mime: `${kind}/x` }), editorSchema);
      expect(node.type).toBe(editorSchema.nodes.attachment);
    }
  });

  it('inserts the node at the selection of a real editor state', () => {
    const view = fakeView();
    const node = buildAttachmentNode(dto(), editorSchema);
    view.dispatch(view.state.tr.replaceSelectionWith(node));

    expect(collectTextNodes(view, 'image')).toBe(1);
    const paragraph = view.state.doc.firstChild;
    expect(paragraph?.textContent).toBe('');
    expect(paragraph?.firstChild?.type).toBe(editorSchema.nodes.image);
  });

  it('importAndInsert only inserts on success', async () => {
    const view = fakeView();
    const ok: ImportBytesInvoker = async () => ({ status: 'ok', data: dto() });
    const result = await importAndInsert(
      view,
      editorSchema,
      'db.sqlite',
      7,
      fileOf('photo.png', 'image/png', [1, 2, 3, 4]),
      ok,
    );
    expect(result.ok).toBe(true);
    expect(collectTextNodes(view, 'image')).toBe(1);

    const failing: ImportBytesInvoker = async () => ({
      status: 'error',
      error: { code: 'INTERNAL', message: 'boom' },
    });
    const failedView = fakeView();
    const failed = await importAndInsert(
      failedView,
      editorSchema,
      'db.sqlite',
      7,
      fileOf('photo.png', 'image/png', [1]),
      failing,
    );
    expect(failed.ok).toBe(false);
    expect(collectTextNodes(failedView, 'image')).toBe(0);
  });

  it('imports several dropped files or paths in order', async () => {
    const view = fakeView();
    let call = 0;
    const bytesInvoke: ImportBytesInvoker = async () => {
      call += 1;
      return { status: 'ok', data: dto({ id: call }) };
    };
    const results = await importFilesAndInsert(
      view,
      editorSchema,
      'db.sqlite',
      7,
      [
        fileOf('a.png', 'image/png', [1]),
        fileOf('b.png', 'image/png', [2]),
      ],
      bytesInvoke,
    );
    expect(results).toHaveLength(2);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(collectTextNodes(view, 'image')).toBe(2);

    const pathView = fakeView();
    const pathInvoke: ImportPathInvoker = async (_db, _note, sourcePath) => ({
      status: 'ok',
      data: dto({ kind: 'pdf', mime: 'application/pdf', filename: sourcePath }),
    });
    const pathResults = await importPathsAndInsert(
      pathView,
      editorSchema,
      'db.sqlite',
      7,
      ['C:\\vault\\a.pdf'],
      pathInvoke,
    );
    expect(pathResults).toHaveLength(1);
    expect(collectTextNodes(pathView, 'attachment')).toBe(1);
  });

  it('inserts an attachment as its own paragraph and keeps surrounding text intact', () => {
    const emptyView = fakeView();
    insertAttachment(
      emptyView,
      editorSchema,
      dto({ kind: 'pdf', mime: 'application/pdf', filename: 'a.pdf' }),
    );
    expect(emptyView.state.doc.childCount).toBe(1);
    expect(emptyView.state.doc.firstChild?.firstChild?.type.name).toBe('attachment');
    expect(emptyView.state.selection.head).toBe(2);

    const textDoc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [editorSchema.text('hello world')]),
    ]);
    const textView = fakeView(textDoc, { from: 3 });
    insertAttachment(
      textView,
      editorSchema,
      dto({ kind: 'pdf', mime: 'application/pdf', filename: 'b.pdf' }),
    );
    expect(textView.state.doc.childCount).toBe(2);
    expect(textView.state.doc.child(0).textContent).toBe('hello world');
    expect(textView.state.doc.child(1).firstChild?.type.name).toBe('attachment');
    expect(textView.state.selection.head).toBeGreaterThan(textView.state.doc.child(0).nodeSize);
    expect(() => textView.state.doc.check()).not.toThrow();

    const selectedView = fakeView(textDoc, { from: 1, to: 6 });
    insertAttachment(
      selectedView,
      editorSchema,
      dto({ kind: 'pdf', mime: 'application/pdf', filename: 'c.pdf' }),
    );
    expect(selectedView.state.doc.child(0).textContent).toBe('hello world');
    expect(selectedView.state.doc.childCount).toBe(2);
  });

  it('never replaces an existing attachment when inserting next to one', () => {
    const attachmentDoc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [
        editorSchema.node('attachment', {
          href: 'assets/a.pdf',
          filename: 'a.pdf',
          mime: 'application/pdf',
        }),
      ]),
    ]);
    const view = fakeView(attachmentDoc, { from: 2 });
    insertAttachment(
      view,
      editorSchema,
      dto({ kind: 'pdf', mime: 'application/pdf', filename: 'b.pdf' }),
    );
    expect(view.state.doc.childCount).toBe(2);
    expect(view.state.doc.child(0).firstChild?.attrs.filename).toBe('a.pdf');
    expect(view.state.doc.child(1).firstChild?.attrs.filename).toBe('b.pdf');
  });

  it('inserts image files as their own paragraph too', () => {
    const textDoc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [editorSchema.text('caption')]),
    ]);
    const view = fakeView(textDoc, { from: 8 });
    insertAttachment(view, editorSchema, dto({ kind: 'image', filename: 'photo.png' }));
    expect(view.state.doc.child(0).textContent).toBe('caption');
    expect(view.state.doc.child(1).firstChild?.type.name).toBe('image');
  });

  it('puts every file of a batch into its own paragraph in order', async () => {
    const view = fakeView();
    let call = 0;
    const invoke: ImportBytesInvoker = async () => {
      call += 1;
      return {
        status: 'ok',
        data: dto({
          id: call,
          kind: 'pdf',
          mime: 'application/pdf',
          filename: call === 1 ? 'first.pdf' : 'second.pdf',
          href: call === 1 ? 'assets/first.pdf' : 'assets/second.pdf',
        }),
      };
    };
    const results = await importFilesAndInsert(
      view,
      editorSchema,
      'db.sqlite',
      7,
      [fileOf('first.pdf', 'application/pdf', [1]), fileOf('second.pdf', 'application/pdf', [2])],
      invoke,
    );
    expect(results.every((result) => result.ok)).toBe(true);
    expect(view.state.doc.childCount).toBe(2);
    expect(view.state.doc.child(0).firstChild?.type.name).toBe('attachment');
    expect(view.state.doc.child(1).firstChild?.type.name).toBe('attachment');
    expect(view.state.doc.child(0).firstChild?.attrs.filename).toBe('first.pdf');
    expect(view.state.doc.child(1).firstChild?.attrs.filename).toBe('second.pdf');
    expect(view.state.doc.child(0).childCount).toBe(1);
    expect(view.state.doc.child(1).childCount).toBe(1);
  });

  it('describes cards for PDF, audio, video and files', () => {
    expect(cardMeta(dto({ kind: 'pdf', filename: 'paper.pdf', size: 2048 }))).toEqual({
      kind: 'pdf',
      title: 'paper.pdf',
      subtitle: 'PDF · 2.0 KB',
    });
    expect(cardMeta(dto({ kind: 'audio', size: 512 })).subtitle).toBe('音频 · 512 B');
    expect(cardMeta(dto({ kind: 'video', size: 0 })).subtitle).toBe('视频 · 0 B');
    expect(cardMeta(dto({ kind: 'file', size: 5 })).subtitle).toBe('5 B');
    expect(cardMeta(dto({ kind: 'mystery' })).kind).toBe('file');
  });

  it('never shows 0 B when an attachment size is unknown', () => {
    const unknown = [null, undefined, Number.NaN, -1];
    for (const size of unknown) {
      expect(
        cardMeta({ kind: 'file', filename: 'archive.zip', mime: 'application/zip', size }).subtitle,
      ).toBe('文件');
      expect(
        cardMeta({ kind: 'pdf', filename: 'paper.pdf', mime: 'application/pdf', size }).subtitle,
      ).toBe('PDF');
      expect(
        cardMeta({ kind: 'audio', filename: 'voice.m4a', mime: 'audio/mp4', size }).subtitle,
      ).toBe('音频');
      expect(
        cardMeta({ kind: 'video', filename: 'clip.mp4', mime: 'video/mp4', size }).subtitle,
      ).toBe('视频');
    }
    // A known zero-byte size is still real and keeps its display.
    expect(cardMeta({ kind: 'file', filename: 'empty.txt', size: 0 }).subtitle).toBe('0 B');
  });

  it('builds a basename size map and looks up sizes by href or filename', () => {
    const map = buildAttachmentSizeMap([
      {
        filename: 'vulkan-1-3144b302.dll',
        path: '.znotes/cache/attachments/4/assets/vulkan-1-3144b302.dll',
        size: 944_128,
      },
      { filename: 'paper.pdf', path: 'notes/old/assets/paper.pdf', size: 2048 },
      { filename: 'bad.bin', path: 'assets/bad.bin', size: -1 },
    ]);
    expect(lookupAttachmentSize(map, 'assets/vulkan-1-3144b302.dll')).toBe(944_128);
    expect(lookupAttachmentSize(map, '../a/assets/vulkan-1-3144b302.dll#znotes-w=600')).toBe(
      944_128,
    );
    expect(lookupAttachmentSize(map, 'assets/missing.pdf', 'paper.pdf')).toBe(2048);
    expect(lookupAttachmentSize(map, 'VULKAN-1-3144B302.DLL')).toBe(944_128);
    expect(lookupAttachmentSize(map, 'assets/bad.bin')).toBeNull();
    expect(lookupAttachmentSize(map, 'assets/nope.bin')).toBeNull();
    expect(lookupAttachmentSize({}, 'assets/nope.bin')).toBeNull();
    expect(lookupAttachmentSize(null, 'assets/nope.bin')).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Wire envelope typing sanity                                                 */
/* -------------------------------------------------------------------------- */

describe('envelope handling', () => {
  it('accepts the tauri-specta result shape', async () => {
    const envelope: ImportEnvelope = { status: 'ok', data: dto() };
    const invoke: ImportBytesInvoker = async () => envelope;
    const result = await importAttachmentFile(
      'db.sqlite',
      7,
      fileOf('photo.png', 'image/png', [1]),
      invoke,
    );
    expect(result.ok).toBe(true);
  });
});

describe('batch attachment insertion and undo', () => {
  it('inserts a whole drop/paste batch in one transaction so one undo removes every file', () => {
    let state = EditorState.create({
      schema: editorSchema,
      doc: createEmptyDoc(),
      plugins: [history()],
    });
    let dispatches = 0;
    const view: EditorLike = {
      get state() {
        return state;
      },
      dispatch(tr: Transaction) {
        dispatches += 1;
        state = state.apply(tr);
      },
      focus() {},
    };
    insertAttachments(view, editorSchema, [
      dto({ id: 1, kind: 'pdf', mime: 'application/pdf', filename: 'a.pdf', href: 'assets/a.pdf' }),
      dto({ id: 2, kind: 'file', mime: 'application/zip', filename: 'b.zip', href: 'assets/b.zip' }),
    ]);
    expect(dispatches).toBe(1);
    expect(collectTextNodes(view, 'attachment')).toBe(2);
    expect(view.state.doc.childCount).toBe(2);

    let undone = false;
    undo(state, (tr) => {
      undone = true;
      state = state.apply(tr);
    });
    expect(undone).toBe(true);
    expect(collectTextNodes(view, 'attachment')).toBe(0);
  });
});
