import { beforeEach, describe, expect, it } from 'vitest';
import { EditorState, type Transaction } from '../../../desktop/node_modules/prosemirror-state';

import { clearSession, saveSession, type Session } from './auth';
import { configureBridge, invoke } from './bridge';
import { MemoryCache } from './cache';
import { createEmptyDoc, editorSchema } from '../../../desktop/src/lib/features/editor/schema';
import {
  dropIntent,
  importFilesWithNotice,
  pasteIntent,
  type EditorLike,
} from '../../../desktop/src/lib/features/editor/attachment';
import { createAttachmentNodeView } from '../../../desktop/src/lib/features/editor/nodeviews/attachment';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'user-1',
  email: 'u@example.com',
  deviceId: 'web-device',
  serverUrl: 'http://127.0.0.1:8787',
  issuedAt: Date.now(),
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  clearSession();
  configureBridge({ cache: new MemoryCache() });
});

describe('web attachment upload (browser import_attachment)', () => {
  it('uploads raw bytes to POST /api/vault/attachments and returns the desktop DTO shape', async () => {
    saveSession({ ...SESSION });
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    configureBridge({
      cache: new MemoryCache(),
      fetchImpl: async (url, init) => {
        requests.push({ url, init });
        return jsonResponse({
          ok: true,
          name: 'photo-deadbeef.png',
          filename: 'photo-deadbeef.png',
          hash: 'deadbeef'.padEnd(64, '0'),
          size: 3,
          mime: 'image/png',
          kind: 'image',
          href: 'assets/photo-deadbeef.png',
          path: 'assets/photo-deadbeef.png',
          note_uid: 'n-7',
          deduplicated: false,
        });
      },
    });
    const dto = await invoke<any>('import_attachment', {
      dbPath: 'z-notes-web',
      noteId: 7,
      fileName: 'photo.png',
      bytes: [1, 2, 3],
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(
      'http://127.0.0.1:8787/api/vault/attachments?filename=photo.png&note_id=7',
    );
    expect(requests[0].init?.method).toBe('POST');
    expect((requests[0].init?.headers as Record<string, string>).authorization).toBe(
      'Bearer za1.access',
    );
    expect(Array.from(requests[0].init?.body as Uint8Array)).toEqual([1, 2, 3]);
    expect(dto).toMatchObject({
      node_id: 7,
      uid: 'web-attachment-photo-deadbeef.png',
      filename: 'photo-deadbeef.png',
      href: 'assets/photo-deadbeef.png',
      kind: 'image',
      mime: 'image/png',
      size: 3,
      deduplicated: false,
    });
  });

  it('refreshes once on 401 and replays the upload with the rotated token', async () => {
    saveSession({ ...SESSION });
    const uploadTokens: string[] = [];
    let refreshCalls = 0;
    configureBridge({
      cache: new MemoryCache(),
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/auth/refresh')) {
          refreshCalls += 1;
          return jsonResponse({
            access_token: 'za1.fresh',
            refresh_token: 'zr1.fresh',
            user_id: 'user-1',
            device_id: 'web-device',
            expires_in: 900,
          });
        }
        const headers = init?.headers as Record<string, string>;
        uploadTokens.push(headers.authorization);
        if (uploadTokens.length === 1) {
          return jsonResponse({ error: 'invalid_token', message: 'expired' }, 401);
        }
        return jsonResponse({
          ok: true,
          name: 'doc-01234567.pdf',
          filename: 'doc-01234567.pdf',
          hash: '01234567'.padEnd(64, '0'),
          size: 4,
          mime: 'application/pdf',
          kind: 'pdf',
          href: 'assets/doc-01234567.pdf',
          deduplicated: false,
        });
      },
    });
    const dto = await invoke<any>('import_attachment', {
      dbPath: 'z-notes-web',
      noteId: 9,
      fileName: 'doc.pdf',
      bytes: [37, 80, 68, 70],
    });
    expect(refreshCalls).toBe(1);
    expect(uploadTokens).toEqual(['Bearer za1.access', 'Bearer za1.fresh']);
    expect(dto.kind).toBe('pdf');
  });

  it('surfaces server errors with their message and maps 413 to TOO_LARGE', async () => {
    saveSession({ ...SESSION });
    configureBridge({
      cache: new MemoryCache(),
      fetchImpl: async () => jsonResponse({ error: 'not_found', message: '这条笔记不存在' }, 404),
    });
    await expect(
      invoke('import_attachment', {
        dbPath: 'z-notes-web',
        noteId: 99,
        fileName: 'a.png',
        bytes: [1],
      }),
    ).rejects.toMatchObject({ code: 'not_found', message: '这条笔记不存在' });

    configureBridge({
      cache: new MemoryCache(),
      fetchImpl: async () => new Response('{}', { status: 413 }),
    });
    await expect(
      invoke('import_attachment', {
        dbPath: 'z-notes-web',
        noteId: 9,
        fileName: 'big.png',
        bytes: [1, 2],
      }),
    ).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });

  it('rejects path imports with an actionable browser-only message', async () => {
    saveSession({ ...SESSION });
    configureBridge({ cache: new MemoryCache(), fetchImpl: async () => jsonResponse({}) });
    await expect(
      invoke('import_attachment_from_path', {
        dbPath: 'z-notes-web',
        noteId: 7,
        sourcePath: 'C:\\notes\\a.png',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_QUERY' });
  });
});

describe('dropped and pasted files in the browser editor pipeline', () => {
  function fakeFile(name: string, type: string, bytes: number[]) {
    return {
      name,
      type,
      size: bytes.length,
      arrayBuffer: async () => new Uint8Array(bytes).buffer,
    };
  }

  it('uploads dropped image / pasted PDF files, inserts isolated paragraphs and renders the attachment card', async () => {
    saveSession({ ...SESSION });
    const uploaded: string[] = [];
    configureBridge({
      cache: new MemoryCache(),
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        const filename = parsed.searchParams.get('filename') ?? 'file';
        uploaded.push(filename);
        const isPdf = filename.endsWith('.pdf');
        const stem = filename.split('.')[0];
        const hash = isPdf ? 'bbbbbbbb' : 'aaaaaaaa';
        const name = `${stem}-${hash}.${isPdf ? 'pdf' : 'png'}`;
        return jsonResponse({
          ok: true,
          name,
          filename: name,
          hash: hash.padEnd(64, '0'),
          size: 4,
          mime: isPdf ? 'application/pdf' : 'image/png',
          kind: isPdf ? 'pdf' : 'image',
          href: `assets/${name}`,
          path: `assets/${name}`,
          deduplicated: false,
        });
      },
    });

    let state = EditorState.create({ schema: editorSchema, doc: createEmptyDoc() });
    const editorView: EditorLike = {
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

    // Simulated drop event carrying a File through its DataTransfer subset.
    const dataTransfer = { files: [fakeFile('photo.png', 'image/png', [137, 80, 78, 71])] };
    const drop = dropIntent(dataTransfer, { x: 120, y: 80 });
    expect(drop.handled).toBe(true);
    const dropBatch = await importFilesWithNotice(
      editorView,
      editorSchema,
      { dbPath: 'z-notes-web', noteId: 7 },
      drop.files,
    );
    expect(dropBatch.notice).toEqual({ severity: 'success', message: '已添加 1 个附件' });
    expect(uploaded).toEqual(['photo.png']);

    let imageSrc: string | null = null;
    state.doc.descendants((node) => {
      if (node.type.name === 'image') imageSrc = node.attrs.src;
      return true;
    });
    expect(imageSrc).toBe('assets/photo-aaaaaaaa.png');

    // Simulated paste carrying a PDF file.
    const clipboard = { files: [fakeFile('report.pdf', 'application/pdf', [37, 80, 68, 70])] };
    const paste = pasteIntent(clipboard);
    expect(paste.handled).toBe(true);
    const pasteBatch = await importFilesWithNotice(
      editorView,
      editorSchema,
      { dbPath: 'z-notes-web', noteId: 7 },
      paste.files,
    );
    expect(pasteBatch.notice?.severity).toBe('success');
    expect(uploaded).toEqual(['photo.png', 'report.pdf']);

    let attachmentNode: any = null;
    const blockKinds: string[] = [];
    state.doc.forEach((child) => {
      if (child.childCount > 0) blockKinds.push(child.firstChild!.type.name);
    });
    state.doc.descendants((node) => {
      if (node.type.name === 'attachment') attachmentNode = node;
      return true;
    });
    expect(attachmentNode).not.toBeNull();
    expect(attachmentNode.attrs.href).toBe('assets/report-bbbbbbbb.pdf');
    expect(attachmentNode.attrs.filename).toBe('report-bbbbbbbb.pdf');
    expect(attachmentNode.attrs.size).toBe(4);
    expect(attachmentNode.attrs.mime).toBe('application/pdf');
    // Every attachment lives in its own paragraph ("one file, one line").
    expect(blockKinds).toEqual(['image', 'attachment']);

    // The node view renders the attachment card with filename and size.
    const nodeView = createAttachmentNodeView(attachmentNode, null, null, {
      resolveAsset: (href) =>
        href
          ? `http://127.0.0.1:8787/api/vault/attachments/${href.replace(/^assets\//, '')}`
          : null,
    });
    expect(nodeView.dom.getAttribute('data-kind')).toBe('pdf');
    expect(nodeView.dom.textContent).toContain('report-bbbbbbbb.pdf');
    expect(nodeView.dom.textContent).toContain('4 B');
  });
});
