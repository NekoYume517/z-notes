import { describe, expect, it, vi } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

import { editorSchema } from './schema';
import {
  copySelectionToClipboard,
  dispatchClipboardPaste,
  pasteFromSystemClipboard,
  payloadFromClipboardItems,
  readClipboardPayload,
  type ClipboardEnvironment,
  type ClipboardItemLike,
} from './clipboardActions';

function paragraph(text: string) {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function fakeView(text: string, from: number, to: number) {
  let state = EditorState.create({
    schema: editorSchema,
    doc: editorSchema.node('doc', null, [paragraph(text)]),
  });
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
  const dom = document.createElement('div');
  const focus = vi.fn();
  const dispatch = vi.fn((tr: import('prosemirror-state').Transaction) => {
    state = state.apply(tr);
  });
  const view = {
    dom,
    get state() {
      return state;
    },
    focus,
    dispatch,
    serializeForClipboard: () => {
      const wrap = document.createElement('div');
      wrap.innerHTML = '<p data-pm-slice="1 1 []">hello</p>';
      return { dom: wrap, text: 'hello' };
    },
  } as unknown as EditorView;
  return { view, dom, focus, dispatch, state: () => state };
}

class FakeClipboardItem {
  constructor(readonly items: Record<string, Blob>) {}
}

class FakeBlob {
  readonly textContent: string;
  readonly type: string;
  constructor(parts: BlobPart[], options?: { type?: string }) {
    this.textContent = parts.map((part) => String(part)).join('');
    this.type = options?.type ?? '';
  }
  async text(): Promise<string> {
    return this.textContent;
  }
}

const textBlob = (text: string, type = 'text/plain') =>
  new FakeBlob([text], { type }) as unknown as Blob;

describe('payloadFromClipboardItems', () => {
  it('collects html, plain text and image files from clipboard items', async () => {
    const items: ClipboardItemLike[] = [
      {
        types: ['text/html', 'text/plain'],
        getType: async (type) =>
          type === 'text/html'
            ? (new FakeBlob(['<p><strong>粗体</strong></p>'], { type }) as unknown as Blob)
            : textBlob('粗体'),
      },
      {
        types: ['image/png'],
        getType: async () =>
          new FakeBlob(['png-bytes'], { type: 'image/png' }) as unknown as Blob,
      },
    ];
    const payload = await payloadFromClipboardItems(items, { FileCtor: File });
    expect(payload?.html).toBe('<p><strong>粗体</strong></p>');
    expect(payload?.text).toBe('粗体');
    expect(payload?.files).toHaveLength(1);
    expect(payload?.files?.[0].name).toBe('clipboard-image.png');
    expect(payload?.files?.[0].type).toBe('image/png');
  });

  it('skips unreadable or unsupported flavours and returns null for nothing usable', async () => {
    const items: ClipboardItemLike[] = [
      {
        types: ['text/html', 'text/plain', 'application/x-custom'],
        getType: async (type) => {
          if (type === 'text/html') throw new Error('blocked');
          if (type === 'text/plain') return textBlob('仅文本');
          return new FakeBlob(['x'], { type }) as unknown as Blob;
        },
      },
    ];
    const payload = await payloadFromClipboardItems(items, { FileCtor: File });
    expect(payload).toEqual({ text: '仅文本' });
    expect(await payloadFromClipboardItems([], { FileCtor: File })).toBeNull();
  });
});

describe('readClipboardPayload', () => {
  it('prefers the rich read() path and falls back to readText()', async () => {
    const rich = await readClipboardPayload({
      clipboard: {
        read: async () => [
          {
            types: ['text/plain'],
            getType: async () => textBlob('富文本回退'),
          },
        ],
      },
    });
    expect(rich).toEqual({ text: '富文本回退' });

    const fallback = await readClipboardPayload({
      clipboard: {
        read: async () => {
          throw new Error('NotAllowedError');
        },
        readText: async () => '纯文本回退',
      },
    });
    expect(fallback).toEqual({ text: '纯文本回退' });

    const unavailable = await readClipboardPayload({
      clipboard: {
        read: async () => {
          throw new Error('NotAllowedError');
        },
        readText: async () => {
          throw new Error('NotAllowedError');
        },
      },
    });
    expect(unavailable).toBeNull();
  });
});

describe('copySelectionToClipboard', () => {
  it('uses the browser copy command first and never touches the fallback', async () => {
    const fake = fakeView('hello world', 1, 6);
    const execCommand = vi.fn(() => true);
    const clipboard = { write: vi.fn(), writeText: vi.fn() };
    const env: ClipboardEnvironment = {
      document: { execCommand } as unknown as Document,
      clipboard,
      ClipboardItemCtor: FakeClipboardItem as never,
      BlobCtor: FakeBlob as unknown as typeof Blob,
    };
    expect(await copySelectionToClipboard(fake.view, 'copy', env)).toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(fake.focus).toHaveBeenCalled();
    expect(clipboard.write).not.toHaveBeenCalled();
    expect(fake.state().doc.textContent).toBe('hello world');
  });

  it('falls back to writing HTML + text via the Clipboard API', async () => {
    const fake = fakeView('hello world', 1, 6);
    const written: unknown[] = [];
    const clipboard = {
      write: vi.fn(async (items: readonly unknown[]) => {
        written.push(...items);
      }),
    };
    const env: ClipboardEnvironment = {
      document: {} as Document,
      clipboard,
      ClipboardItemCtor: FakeClipboardItem as never,
      BlobCtor: FakeBlob as unknown as typeof Blob,
    };
    expect(await copySelectionToClipboard(fake.view, 'copy', env)).toBe(true);
    expect(clipboard.write).toHaveBeenCalledTimes(1);
    const item = written[0] as FakeClipboardItem;
    expect(await (item.items['text/plain'] as unknown as FakeBlob).text()).toBe('hello');
    expect(await (item.items['text/html'] as unknown as FakeBlob).text()).toContain(
      'data-pm-slice',
    );
    expect(fake.state().doc.textContent).toBe('hello world');
  });

  it('only deletes the selection on cut after the fallback write succeeded', async () => {
    const fake = fakeView('hello world', 1, 6);
    const env: ClipboardEnvironment = {
      document: {} as Document,
      clipboard: { writeText: vi.fn(async () => {}) },
    };
    expect(await copySelectionToClipboard(fake.view, 'cut', env)).toBe(true);
    expect(env.clipboard?.writeText).toHaveBeenCalledWith('hello');
    expect(fake.state().doc.textContent).toBe(' world');
  });

  it('does not delete anything when cut cannot reach the clipboard', async () => {
    const fake = fakeView('hello world', 1, 6);
    const env: ClipboardEnvironment = {
      document: {} as Document,
      clipboard: {
        write: async () => {
          throw new Error('denied');
        },
        writeText: async () => {
          throw new Error('denied');
        },
      },
      ClipboardItemCtor: FakeClipboardItem as never,
      BlobCtor: FakeBlob as unknown as typeof Blob,
    };
    expect(await copySelectionToClipboard(fake.view, 'cut', env)).toBe(false);
    expect(fake.state().doc.textContent).toBe('hello world');
  });

  it('returns false immediately for an empty selection', async () => {
    const fake = fakeView('hello', 2, 2);
    const execCommand = vi.fn(() => true);
    expect(
      await copySelectionToClipboard(fake.view, 'copy', {
        document: { execCommand } as unknown as Document,
      }),
    ).toBe(false);
    expect(execCommand).not.toHaveBeenCalled();
  });
});

describe('dispatchClipboardPaste and pasteFromSystemClipboard', () => {
  it('dispatches a synthetic paste event carrying text, html and files', () => {
    const fake = fakeView('body', 1, 1);
    const events: Event[] = [];
    fake.dom.addEventListener('paste', (event) => events.push(event));
    const file = new File(['bytes'], 'pic.png', { type: 'image/png' });
    expect(
      dispatchClipboardPaste(
        fake.view,
        { html: '<p><b>hi</b></p>', text: 'hi', files: [file] },
        { document, EventCtor: Event },
      ),
    ).toBe(true);
    expect(events).toHaveLength(1);
    const data = (events[0] as ClipboardEvent).clipboardData as unknown as {
      getData(type: string): string;
      files: ArrayLike<File>;
    };
    expect(data.getData('text/html')).toBe('<p><b>hi</b></p>');
    expect(data.getData('text/plain')).toBe('hi');
    expect(data.files[0]?.name).toBe('pic.png');
  });

  it('treats an empty clipboard as empty and reports unavailable when every path fails', async () => {
    const fake = fakeView('body', 1, 1);
    expect(
      await pasteFromSystemClipboard(fake.view, {
        clipboard: { readText: async () => '' },
      }),
    ).toBe('empty');
    expect(
      await pasteFromSystemClipboard(fake.view, {
        document: { execCommand: () => false } as unknown as Document,
        clipboard: {
          readText: async () => {
            throw new Error('denied');
          },
        },
      }),
    ).toBe('unavailable');
  });

  it('falls back to the legacy paste command when reading the clipboard is blocked', async () => {
    const fake = fakeView('body', 1, 1);
    const execCommand = vi.fn((command: string) => command === 'paste');
    expect(
      await pasteFromSystemClipboard(fake.view, {
        document: { execCommand } as unknown as Document,
        clipboard: {
          readText: async () => {
            throw new Error('denied');
          },
        },
      }),
    ).toBe('pasted');
    expect(execCommand).toHaveBeenCalledWith('paste');
  });
});
