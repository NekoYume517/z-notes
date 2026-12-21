// jsdom lacks Range client rects, which ProseMirror queries while syncing DOM
// selection (same shim as linkPlugin.test.ts).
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

import { flushSync, mount, unmount } from './testEditor';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';

import Editor from './Editor';
import { editorSchema } from './schema';
import {
  buildWikiLinkDecorations,
  createWikiLinkPlugin,
  scanWikiLinks,
  type WikiLinkOpenTarget,
} from './wikiLinkDecorations';
import type { LinksApi } from '../links/linksApi';

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length > 0) {
    cleanup.pop()?.();
  }
});

function docWithText(text: string) {
  return editorSchema.node('doc', null, [
    editorSchema.node('paragraph', null, [editorSchema.text(text)]),
  ]);
}

function viewFor(text: string, resolveTitle: (title: string) => Promise<number | null>, onOpen?: (target: WikiLinkOpenTarget) => void) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const plugin = createWikiLinkPlugin({ resolveTitle, onOpen, debounceMs: 5 });
  const state = EditorState.create({ schema: editorSchema, doc: docWithText(text), plugins: [plugin] });
  const view = new EditorView(host, { state });
  cleanup.push(() => {
    view.destroy();
    host.remove();
  });
  return view;
}

function click(view: EditorView, pos: number, init: MouseEventInit = {}): boolean {
  let handled = false;
  view.someProp('handleClick', (handler) => {
    handled = handler(view, pos, new MouseEvent('click', { button: 0, bubbles: true, ...init })) === true;
    return handled;
  });
  return handled;
}

describe('scanWikiLinks / buildWikiLinkDecorations', () => {
  it('finds single-line link tokens with document positions', () => {
    const tokens = scanWikiLinks(docWithText('见 [[项目计划#小节|显示名]] 与 [[不存在]] 尾'));
    expect(tokens.map((token) => token.title)).toEqual(['项目计划', '不存在']);
    expect(tokens[0].heading).toBe('小节');
    expect(tokens[0].alias).toBe('显示名');
    expect(tokens[0].from).toBe(3);
    const text = '见 [[项目计划#小节|显示名]] 与 [[不存在]] 尾';
    expect(text.slice(tokens[1].from - 1, tokens[1].to - 1)).toBe('[[不存在]]');
  });

  it('skips code blocks and inline code marks', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [
        editorSchema.text('正常 [[甲]] '),
        editorSchema.text('[[代码]]', [editorSchema.marks.code.create()]),
      ]),
      editorSchema.node('code_block', null, [editorSchema.text('[[代码块]]')]),
    ]);
    expect(scanWikiLinks(doc).map((token) => token.title)).toEqual(['甲']);
  });

  it('leaves ![[…]] embeds to the embed atom (no link decoration)', () => {
    const doc = docWithText('链接 [[甲]] 嵌入 ![[乙]]');
    expect(scanWikiLinks(doc).map((token) => token.title)).toEqual(['甲']);
    const set = buildWikiLinkDecorations(doc, new Map([['甲', 7], ['乙', 8]]));
    expect(set.find()).toHaveLength(1);
  });

  it('marks unresolved targets with a warning class and tooltip', () => {
    const doc = docWithText('[[已存在]] 与 [[不存在]]');
    const resolved = new Map<string, number | null>([
      ['已存在', 7],
      ['不存在', null],
    ]);
    const set = buildWikiLinkDecorations(doc, resolved);
    const decorations = set.find();
    expect(decorations).toHaveLength(2);
    const attrsOf = (index: number) =>
      (decorations[index] as unknown as { type: { attrs: Record<string, string> } }).type.attrs;
    expect(attrsOf(0)).toMatchObject({
      class: 'znote-wikilink znote-wikilink-resolved',
      'data-wiki-target': '已存在',
    });
    expect(attrsOf(1)).toMatchObject({
      class: 'znote-wikilink znote-wikilink-unresolved',
      'data-wiki-target': '不存在',
      title: '未找到笔记《不存在》',
    });
  });
});

describe('wiki link decoration plugin', () => {
  it('resolves targets and decorates resolved and unresolved links', async () => {
    const resolveTitle = vi.fn(async (title: string) => (title === '项目计划' ? 7 : null));
    const view = viewFor('见 [[项目计划]] 与 [[不存在]] 尾', resolveTitle);

    await vi.waitFor(() => {
      expect(view.dom.querySelectorAll('.znote-wikilink')).toHaveLength(2);
      expect(view.dom.querySelectorAll('.znote-wikilink-resolved')).toHaveLength(1);
      expect(view.dom.querySelectorAll('.znote-wikilink-unresolved')).toHaveLength(1);
    });
    const links = Array.from(view.dom.querySelectorAll('.znote-wikilink'));
    expect(links[0].classList.contains('znote-wikilink-resolved')).toBe(true);
    expect(links[1].classList.contains('znote-wikilink-unresolved')).toBe(true);
    expect(links[1].getAttribute('title')).toBe('未找到笔记《不存在》');
    expect(resolveTitle).toHaveBeenCalledWith('项目计划');
    expect(resolveTitle).toHaveBeenCalledWith('不存在');
  });

  it('opens a resolved link on click, ignores unresolved links and Alt-clicks', async () => {
    const opened: WikiLinkOpenTarget[] = [];
    const view = viewFor(
      '见 [[项目计划]] 与 [[不存在]] 尾',
      async (title) => (title === '项目计划' ? 7 : null),
      (target) => opened.push(target),
    );
    await vi.waitFor(() => {
      expect(view.dom.querySelectorAll('.znote-wikilink')).toHaveLength(2);
      expect(view.dom.querySelectorAll('.znote-wikilink-resolved')).toHaveLength(1);
      expect(view.dom.querySelectorAll('.znote-wikilink-unresolved')).toHaveLength(1);
    });

    // Positions: paragraph content starts at 1; [[项目计划]] spans text 2..10.
    expect(click(view, 1 + 6)).toBe(true);
    expect(opened).toEqual([
      { noteId: 7, title: '项目计划', heading: null, block: null },
    ]);

    // Alt-click leaves the click to the editor (caret placement).
    expect(click(view, 1 + 6, { altKey: true })).toBe(false);
    expect(opened).toHaveLength(1);

    // Unresolved link: not navigated, click falls through to the editor.
    expect(click(view, 1 + 16)).toBe(false);
    expect(opened).toHaveLength(1);

    // Plain text: not handled.
    expect(click(view, 1)).toBe(false);
  });

  it('passes the heading anchor from [[Title#Heading|alias]] to onOpen', async () => {
    const opened: WikiLinkOpenTarget[] = [];
    const view = viewFor(
      '[[项目计划#里程碑|显示名]]',
      async () => 9,
      (target) => opened.push(target),
    );
    await vi.waitFor(() => expect(view.dom.querySelector('.znote-wikilink-resolved')).not.toBeNull());
    expect(click(view, 1 + 4)).toBe(true);
    expect(opened).toEqual([
      { noteId: 9, title: '项目计划', heading: '里程碑', block: null },
    ]);
  });

  it('passes the block anchor from [[Title#^anchor]] to onOpen', async () => {
    const opened: WikiLinkOpenTarget[] = [];
    const view = viewFor(
      '[[项目计划#^b-1a2b3c4d]]',
      async () => 9,
      (target) => opened.push(target),
    );
    await vi.waitFor(() => expect(view.dom.querySelector('.znote-wikilink-resolved')).not.toBeNull());
    const span = view.dom.querySelector('.znote-wikilink');
    expect(span?.getAttribute('data-wiki-block')).toBe('b-1a2b3c4d');
    expect(span?.getAttribute('data-wiki-heading')).toBeNull();
    expect(click(view, 1 + 4)).toBe(true);
    expect(opened).toEqual([
      { noteId: 9, title: '项目计划', heading: null, block: 'b-1a2b3c4d' },
    ]);
  });

  it('resolves newly typed links after the document changes', async () => {
    const resolveTitle = vi.fn(async (title: string) =>
      title === '旧目标' ? 1 : title === '新目标' ? 2 : null,
    );
    const view = viewFor('[[旧目标]]', resolveTitle);
    await vi.waitFor(() => expect(view.dom.querySelectorAll('.znote-wikilink-resolved')).toHaveLength(1));

    view.dispatch(view.state.tr.insertText(' 与 [[新目标]]', view.state.doc.content.size - 1));
    await vi.waitFor(() => {
      expect(view.dom.querySelectorAll('.znote-wikilink')).toHaveLength(2);
      expect(view.dom.querySelectorAll('.znote-wikilink-resolved')).toHaveLength(2);
    });
    expect(view.dom.querySelectorAll('.znote-wikilink-unresolved')).toHaveLength(0);
    expect(resolveTitle).toHaveBeenCalledWith('新目标');
  });

  it('re-checks unresolved targets when the window regains focus', async () => {
    let created = false;
    const resolveTitle = vi.fn(async (title: string) => (title === '稍后创建' && created ? 5 : null));
    const view = viewFor('[[稍后创建]]', resolveTitle);
    await vi.waitFor(() => {
      expect(view.dom.querySelector('.znote-wikilink-unresolved')).not.toBeNull();
    });

    created = true;
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => {
      expect(view.dom.querySelector('.znote-wikilink-unresolved')).toBeNull();
    });
    expect(resolveTitle.mock.calls.filter(([title]) => title === '稍后创建').length).toBeGreaterThanOrEqual(2);
  });
});

describe('Editor wiring', () => {
  it('decorates wiki links in a mounted editor through the link API', async () => {
    const completeLinks = vi.fn(async (_dbPath: string, query: string) =>
      query === '项目计划' ? [{ note_id: 7, title: '项目计划' }] : [],
    );
    const api: LinksApi = {
      listBacklinks: async () => [],
      listUnresolvedLinks: async () => [],
      completeLinks,
      retargetLinks: async () => 0,
      notePreview: async () => ({ id: 7, title: '项目计划', excerpt: '正文' }),
    };
    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = mount(Editor as never, {
      target,
      props: {
        initialDoc: docWithText('见 [[项目计划]] 与 [[未创建]]'),
        dbPath: '/vault.db',
        linkApi: api,
      } as never,
    });
    cleanup.push(() => {
      unmount(instance);
      target.remove();
    });
    await vi.waitFor(() =>
      expect(target.querySelector('[data-linkready="true"]')).not.toBeNull(),
    );
    await vi.waitFor(() => {
      expect(target.querySelectorAll('.znote-wikilink')).toHaveLength(2);
      expect(target.querySelectorAll('.znote-wikilink-resolved')).toHaveLength(1);
      expect(target.querySelectorAll('.znote-wikilink-unresolved')).toHaveLength(1);
    });
    flushSync();
  });
});

describe('wiki link DOM click navigation', () => {
  it('opens a resolved link when the decorated span itself is clicked', async () => {
    const opened: WikiLinkOpenTarget[] = [];
    const view = viewFor(
      '见 [[项目计划#里程碑]] 尾',
      async () => 9,
      (target) => opened.push(target),
    );
    await vi.waitFor(() => expect(view.dom.querySelector('.znote-wikilink-resolved')).not.toBeNull());
    const span = view.dom.querySelector<HTMLElement>('.znote-wikilink-resolved')!;
    expect(span.getAttribute('data-wiki-target')).toBe('项目计划');
    expect(span.getAttribute('data-wiki-heading')).toBe('里程碑');
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    span.dispatchEvent(event);
    expect(opened).toEqual([
      { noteId: 9, title: '项目计划', heading: '里程碑', block: null },
    ]);
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves Alt-clicks and drag selections to the editor', async () => {
    const opened: WikiLinkOpenTarget[] = [];
    const view = viewFor('见 [[项目计划]] 尾', async () => 9, (target) => opened.push(target));
    await vi.waitFor(() => expect(view.dom.querySelector('.znote-wikilink-resolved')).not.toBeNull());
    const span = view.dom.querySelector<HTMLElement>('.znote-wikilink-resolved')!;
    span.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, altKey: true }));
    expect(opened).toHaveLength(0);
  });
});
