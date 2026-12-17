import { afterEach, describe, expect, it } from 'vitest';
import { looksLikeMarkdownBlocks, markdownBlocksFromText } from './markdownPaste';
import { flushSync, mount, unmount } from './testEditor';

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () => [] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
}
if (typeof Element !== 'undefined') {
  Element.prototype.scrollIntoView = () => {};
}

import Editor from './Editor';
import { createEmptyDoc, editorSchema } from './schema';

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  instance: { scrollToPosition?: (pos: number) => void; selectRange?: (from: number, to: number) => void };
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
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

function paste(h: Harness, data: { text?: string; html?: string }): Event {
  const clipboardData = {
    files: [],
    items: [],
    getData: (type: string) => {
      if (type === 'text/html') return data.html ?? '';
      if (type === 'text/plain' || type === 'Text') return data.text ?? '';
      return '';
    },
    setData: () => {},
    clearData: () => {},
  };
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: clipboardData });
  flushSync(() => {
    h.surface.dispatchEvent(event);
  });
  return event;
}

describe('looksLikeMarkdownBlocks', () => {
  it('recognises block-level Markdown but ignores prose, URLs and single-line text', () => {
    expect(looksLikeMarkdownBlocks('# 标题\n正文')).toBe(true);
    expect(looksLikeMarkdownBlocks('- a\n- b')).toBe(true);
    expect(looksLikeMarkdownBlocks('```js\nx\n```')).toBe(true);
    expect(looksLikeMarkdownBlocks('| a | b |\n| --- | --- |\n| 1 | 2 |')).toBe(true);
    expect(looksLikeMarkdownBlocks('![img](assets/a.png)')).toBe(true);
    expect(looksLikeMarkdownBlocks('just a sentence')).toBe(false);
    expect(looksLikeMarkdownBlocks('https://example.com')).toBe(false);
    expect(looksLikeMarkdownBlocks('**bold** only')).toBe(false);
    expect(looksLikeMarkdownBlocks('')).toBe(false);
  });

  it('parses Markdown source into editor blocks', () => {
    const blocks = markdownBlocksFromText('# 标题\n\n- 一\n- 二')!;
    expect(blocks.map((block) => block.type.name)).toEqual(['heading', 'bullet_list']);
    expect(markdownBlocksFromText('plain text')).toBeNull();
  });
});

describe('Markdown plain-text paste', () => {
  it('converts pasted Markdown into rich blocks when it has block syntax', () => {
    const h = mountEditor();
    const event = paste(h, { text: '# 标题\n\n- 一\n- 二' });
    expect(event.defaultPrevented).toBe(true);
    expect(h.surface.querySelector('h1')?.textContent).toBe('标题');
    expect(h.surface.querySelectorAll('ul li')).toHaveLength(2);
  });

  it('keeps ordinary prose as plain text', () => {
    const h = mountEditor();
    paste(h, { text: 'hello world' });
    expect(h.surface.querySelector('p')?.textContent).toBe('hello world');
  });

  it('keeps Markdown text literal inside a code block', () => {
    const doc = editorSchema.node('doc', null, [editorSchema.node('code_block', null, [])]);
    const h = mountEditor(doc);
    h.instance.scrollToPosition!(1);
    paste(h, { text: '# 不是标题' });
    expect(h.surface.querySelector('h1')).toBeNull();
    expect(h.surface.querySelector('pre')?.textContent).toContain('# 不是标题');
  });

  it('leaves rich HTML pastes on the normal HTML parser path', () => {
    const h = mountEditor();
    paste(h, { html: '<p><strong>粗体</strong></p>', text: '# not markdown path' });
    expect(h.surface.querySelector('strong')?.textContent).toBe('粗体');
    expect(h.surface.querySelector('h1')).toBeNull();
  });
});

describe('URL paste auto-link', () => {
  it('turns a pasted bare URL into a link', () => {
    const h = mountEditor();
    const event = paste(h, { text: 'https://example.com/path' });
    expect(event.defaultPrevented).toBe(true);
    const anchor = h.surface.querySelector('a');
    expect(anchor?.getAttribute('href')).toBe('https://example.com/path');
    expect(anchor?.textContent).toBe('https://example.com/path');
  });

  it('wraps a selected range in the pasted URL', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [editorSchema.text('点击这里')]),
    ]);
    const h = mountEditor(doc);
    h.instance.selectRange!(1, 3);
    flushSync();
    const event = paste(h, { text: 'https://example.com' });
    expect(event.defaultPrevented).toBe(true);
    const anchor = h.surface.querySelector('a');
    expect(anchor?.getAttribute('href')).toBe('https://example.com');
    expect(anchor?.textContent).toBe('点击');
    expect(h.surface.textContent).toBe('点击这里');
  });
});
