/**
 * Rich-text paste/copy through a real mounted Editor.
 *
 * Verifies that:
 * * clipboard files still take priority over HTML/text (attachment path is
 *   triggered, nothing is inserted);
 * * HTML-only paste goes through ProseMirror and produces rich nodes/marks;
 * * plain-text paste keeps ProseMirror's original behaviour;
 * * copying writes both HTML (from toDOM) and readable plain text.
 */
import { flushSync, mount, tick, unmount } from './testEditor';

// jsdom lacks Range rects; a single zero rect is enough for ProseMirror to sync.
const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () => [new DOMRect(8, 20, 40, 18)] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(8, 20, 40, 18);
}
if (typeof Element !== 'undefined') {
  Element.prototype.scrollIntoView = () => {};
}
if (typeof window !== 'undefined') {
  window.scrollBy = () => {};
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import { showToast } from '../../components/toast';

import Editor from './Editor';
import { createEmptyDoc, editorSchema } from './schema';

vi.mock('../../components/toast', () => ({ showToast: vi.fn() }));

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  instance: { selectRange?: (from: number, to: number) => void };
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  vi.mocked(showToast).mockClear();
});

function mountEditor(initialDoc = createEmptyDoc()): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(Editor as never, {
    target,
    props: { initialDoc } as never,
  });
  flushSync();
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  if (!surface) throw new Error('editor surface not mounted');
  const harness: Harness = {
    target,
    surface,
    instance: instance as never,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function fileOf(name: string) {
  return {
    name,
    type: 'image/png',
    size: 3,
    arrayBuffer: async () => new ArrayBuffer(3),
  };
}

function withClipboardData(
  event: Event,
  data: {
    html?: string;
    text?: string;
    files?: unknown[];
    setData?: (type: string, value: string) => void;
    clearData?: () => void;
  },
): Event {
  const files = data.files ?? [];
  const clipboardData = {
    files,
    items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
    getData: (type: string) => {
      if (type === 'text/html') return data.html ?? '';
      if (type === 'text/plain' || type === 'Text') return data.text ?? '';
      return '';
    },
    setData: data.setData ?? (() => {}),
    clearData: data.clearData ?? (() => {}),
  };
  Object.defineProperty(event, 'clipboardData', { value: clipboardData });
  return event;
}

function paste(
  h: Harness,
  data: { html?: string; text?: string; files?: unknown[] },
): Event {
  const event = withClipboardData(
    new Event('paste', { bubbles: true, cancelable: true }),
    data,
  );
  flushSync(() => {
    h.surface.dispatchEvent(event);
  });
  return event;
}

describe('Editor clipboard paste', () => {
  it('keeps attachment-file pastes ahead of rich HTML', async () => {
    const h = mountEditor();
    const event = paste(h, {
      files: [fileOf('shot.png')],
      html: '<p><strong>不应出现</strong></p>',
      text: '不应出现',
    });
    await tick();
    flushSync();

    expect(event.defaultPrevented).toBe(true);
    expect(h.surface.querySelector('strong')).toBeNull();
    expect(h.surface.textContent).not.toContain('不应出现');
    // Without an open note target the attachment path reports its normal
    // error toast, proving the file branch ran instead of the rich-text paste.
    expect(showToast).toHaveBeenCalledWith('尚未打开笔记，无法添加附件', 'error');
  });

  it('pastes rich HTML into nodes and marks', async () => {
    const h = mountEditor();
    const event = paste(h, {
      html: '<h2>标题</h2><p><strong>粗体</strong> <a href="https://example.com/x">链接</a></p><ul><li>项目</li></ul>',
      text: '标题\n粗体 链接\n项目',
    });
    await tick();
    flushSync();

    expect(event.defaultPrevented).toBe(true);
    expect(h.surface.querySelector('h2')?.textContent).toBe('标题');
    expect(h.surface.querySelector('strong')?.textContent).toBe('粗体');
    const link = h.surface.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://example.com/x');
    expect(link?.textContent).toBe('链接');
    expect(h.surface.querySelector('ul li')?.textContent).toContain('项目');
  });

  it('still pastes plain text normally', async () => {
    const h = mountEditor();
    const event = paste(h, { text: '第一行\n第二行' });
    await tick();
    flushSync();

    expect(event.defaultPrevented).toBe(true);
    const paragraphs = Array.from(h.surface.querySelectorAll('p'));
    expect(paragraphs.map((p) => p.textContent)).toEqual(['第一行', '第二行', '']);
  });
});

describe('Editor clipboard copy', () => {
  it('writes HTML with marks/hrefs and readable plain text', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [
        editorSchema.text('粗体', [editorSchema.marks.strong.create()]),
        editorSchema.text('链接', [
          editorSchema.marks.link.create({ href: 'https://example.com/copy' }),
        ]),
      ]),
    ]);
    const h = mountEditor(doc);
    h.instance.selectRange?.(1, 5);
    flushSync();

    const setData = vi.fn();
    const clearData = vi.fn();
    const event = withClipboardData(
      new Event('copy', { bubbles: true, cancelable: true }),
      { setData, clearData },
    );
    flushSync(() => {
      h.surface.dispatchEvent(event);
    });

    const htmlCall = setData.mock.calls.find(([type]) => type === 'text/html');
    const textCall = setData.mock.calls.find(([type]) => type === 'text/plain');
    expect(htmlCall?.[1]).toContain('<strong>粗体</strong>');
    expect(htmlCall?.[1]).toContain('href="https://example.com/copy"');
    expect(textCall?.[1]).toBe('粗体链接');
  });
});
