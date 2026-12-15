/**
 * External-link hover card (URL + ↗ open-in-browser button).
 *
 * Mounts the real Editor, stubs `posAtCoords` (jsdom has no layout) and drives
 * mousemove events through the same throttle / 300 ms dwell path the wiki-link
 * preview uses. Covers hit-testing, card content, the arrow action, close
 * grace / keep-open, scroll dismissal, and coexistence with wiki-link cards.
 */
import { flushSync, mount, tick, unmount } from './testEditor';

// jsdom lacks Range rects; ProseMirror queries them while syncing selection.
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

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';

import type { LinkCompletionDto } from '../../ipc/bindings';
import type { LinksApi } from '../links/linksApi';
import Editor from './Editor';
import {
  createExternalLinkHrefTransaction,
  externalLinkAt,
  externalUrl,
  normalizeEditedExternalUrl,
} from './externalLink';
import { editorSchema } from './schema';

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                                */
/* -------------------------------------------------------------------------- */

function paragraph(...children: PMNode[]): PMNode {
  return editorSchema.node('doc', null, [editorSchema.node('paragraph', null, children)]);
}

describe('externalLink helpers', () => {
  it('accepts http/https/mailto and rejects relative or fragment links', () => {
    expect(externalUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(externalUrl('http://example.com')).toBe('http://example.com');
    expect(externalUrl('mailto:a@example.com')).toBe('mailto:a@example.com');
    expect(externalUrl('  https://example.com  ')).toBe('https://example.com');
    expect(externalUrl('assets/file.pdf')).toBeNull();
    expect(externalUrl('#heading')).toBeNull();
    expect(externalUrl('asset://localhost/x')).toBeNull();
    expect(externalUrl('')).toBeNull();
  });

  it('finds the whole link run around a position and ignores non-link text', () => {
    const link = editorSchema.marks.link.create({ href: 'https://example.com' });
    const doc = paragraph(
      editorSchema.text('外链', [link]),
      editorSchema.text(' 普通 '),
      editorSchema.text('内链', [
        editorSchema.marks.link.create({ href: 'assets/note.md' }),
      ]),
      editorSchema.text('尾', [link]),
    );
    // Positions: '外链' = 1..3, ' 普通 ' = 3..7, '内链' = 7..9, '尾' = 9..10.
    const state = EditorState.create({ schema: editorSchema, doc });
    expect(externalLinkAt(state, 2)).toEqual({
      url: 'https://example.com',
      from: 1,
      to: 3,
    });
    expect(externalLinkAt(state, 5)).toBeNull();
    expect(externalLinkAt(state, 8)).toBeNull();
    expect(externalLinkAt(state, 9)).toMatchObject({ url: 'https://example.com' });
  });

  it('normalizes edited external URLs and rejects unsupported schemes', () => {
    expect(normalizeEditedExternalUrl('example.com/a')).toBe('https://example.com/a');
    expect(normalizeEditedExternalUrl('  example.com/a  ')).toBe('https://example.com/a');
    expect(normalizeEditedExternalUrl('http://example.com')).toBe('http://example.com');
    expect(normalizeEditedExternalUrl('https://example.com/a?b=1')).toBe(
      'https://example.com/a?b=1',
    );
    expect(normalizeEditedExternalUrl('mailto:a@example.com')).toBe('mailto:a@example.com');
    expect(normalizeEditedExternalUrl('  HTTPS://Example.com/Path  ')).toBe(
      'HTTPS://Example.com/Path',
    );
    expect(normalizeEditedExternalUrl('ftp://example.com')).toBeNull();
    expect(normalizeEditedExternalUrl('file:///tmp/a.txt')).toBeNull();
    expect(normalizeEditedExternalUrl('asset://localhost/x')).toBeNull();
    expect(normalizeEditedExternalUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeEditedExternalUrl('javascript:123')).toBeNull();
    expect(normalizeEditedExternalUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(normalizeEditedExternalUrl('tel:+123456')).toBeNull();
    expect(normalizeEditedExternalUrl('hello world')).toBeNull();
    expect(normalizeEditedExternalUrl('https://example.com/a b')).toBeNull();
    expect(normalizeEditedExternalUrl('mailto:a b@example.com')).toBeNull();
    expect(normalizeEditedExternalUrl('localhost:3000')).toBe('https://localhost:3000');
    expect(normalizeEditedExternalUrl('localhost:3000/example.com:8080')).toBe(
      'https://localhost:3000/example.com:8080',
    );
    expect(normalizeEditedExternalUrl('example.com:8080/path')).toBe(
      'https://example.com:8080/path',
    );
    expect(normalizeEditedExternalUrl('')).toBeNull();
    expect(normalizeEditedExternalUrl('   ')).toBeNull();
    expect(normalizeEditedExternalUrl('https://')).toBeNull();
    expect(normalizeEditedExternalUrl('mailto:')).toBeNull();
  });

  it('rewrites matching link marks across a run while preserving title and other marks', () => {
    const old = 'https://old.example/a';
    const doc = paragraph(
      editorSchema.text('前缀'),
      editorSchema.text('查看', [
        editorSchema.marks.link.create({ href: old, title: '示例' }),
        editorSchema.marks.strong.create(),
      ]),
      editorSchema.text('文档', [editorSchema.marks.link.create({ href: old })]),
      editorSchema.text('尾', [
        editorSchema.marks.link.create({ href: 'https://other.example' }),
      ]),
    );
    // Positions: '前缀' 1..3, '查看' 3..5, '文档' 5..7, '尾' 7..8.
    const state = EditorState.create({ schema: editorSchema, doc });
    const nextUrl = 'https://new.example/b';
    const tr = createExternalLinkHrefTransaction(state, 3, 7, old, nextUrl);
    expect(tr).not.toBeNull();
    const next = state.apply(tr!);

    const nodes: PMNode[] = [];
    next.doc.descendants((node) => {
      if (node.isText) nodes.push(node);
    });
    const byText = (text: string) => nodes.find((node) => node.text === text)!;
    const linkOf = (node: PMNode) => node.marks.find((mark) => mark.type === editorSchema.marks.link);

    expect(linkOf(byText('查看'))?.attrs).toMatchObject({ href: nextUrl, title: '示例' });
    expect(byText('查看').marks.some((mark) => mark.type === editorSchema.marks.strong)).toBe(true);
    expect(linkOf(byText('文档'))?.attrs.href).toBe(nextUrl);
    expect(linkOf(byText('文档'))?.attrs.title).toBeNull();
    expect(linkOf(byText('尾'))?.attrs.href).toBe('https://other.example');
    expect(byText('前缀').marks).toHaveLength(0);
  });

  it('returns null when the range no longer holds the previous link or is invalid', () => {
    const old = 'https://old.example/a';
    const doc = paragraph(
      editorSchema.text('查看', [editorSchema.marks.link.create({ href: old })]),
    );
    // '查看' = 1..3.
    const state = EditorState.create({ schema: editorSchema, doc });
    const next = 'https://new.example';
    expect(createExternalLinkHrefTransaction(state, 1, 3, 'https://gone.example', next)).toBeNull();
    expect(createExternalLinkHrefTransaction(state, 1, 3, old, 'ftp://example.com')).toBeNull();
    expect(createExternalLinkHrefTransaction(state, 3, 1, old, next)).toBeNull();
    expect(createExternalLinkHrefTransaction(state, 0, 99, old, next)).toBeNull();
    expect(createExternalLinkHrefTransaction(state, -1, 3, old, next)).toBeNull();
    // Non-link text holds no matching mark.
    expect(createExternalLinkHrefTransaction(state, 0, 1, old, next)).toBeNull();
  });

  it('rejects partial, spanning or shifted ranges so a link is never split', () => {
    const old = 'https://old.example/a';
    const other = 'https://other.example';
    const doc = paragraph(
      editorSchema.text('查看', [editorSchema.marks.link.create({ href: old })]),
      editorSchema.text('尾', [editorSchema.marks.link.create({ href: other })]),
    );
    // '查看' = 1..3, '尾' = 3..4.
    const state = EditorState.create({ schema: editorSchema, doc });
    const next = 'https://new.example';
    expect(createExternalLinkHrefTransaction(state, 1, 2, old, next)).toBeNull();
    expect(createExternalLinkHrefTransaction(state, 2, 3, old, next)).toBeNull();
    expect(createExternalLinkHrefTransaction(state, 1, 4, old, next)).toBeNull();
    expect(createExternalLinkHrefTransaction(state, 1, 3, other, next)).toBeNull();

    // Stale range after a remote insert before the link: '前' = 1..2, '外链' = 2..4.
    const shifted = paragraph(
      editorSchema.text('前'),
      editorSchema.text('外链', [editorSchema.marks.link.create({ href: old })]),
    );
    const shiftedState = EditorState.create({ schema: editorSchema, doc: shifted });
    expect(createExternalLinkHrefTransaction(shiftedState, 1, 3, old, next)).toBeNull();
    expect(createExternalLinkHrefTransaction(shiftedState, 2, 4, old, next)).not.toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Mounted editor hover card                                                   */
/* -------------------------------------------------------------------------- */

const URL = 'https://example.com/docs/guide?lang=zh#part-2';
const LINK_TEXT = '外链';
const PLAIN_TEXT = ' 普通 ';
const WIKI_TEXT = '[[笔记]]';
// Paragraph content starts at doc position 1.
const LINK_POS = 2; // strictly inside '外链' (1..3)
const PLAIN_POS = 5; // inside ' 普通 ' (3..7)
const WIKI_POS = 10; // inside '[[笔记]]' (7..13)

const cleanup: Array<() => void> = [];
let pointerPos = PLAIN_POS;
let pointerInside = PLAIN_POS;
let posSpy: { mockRestore(): void } | null = null;

afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()?.();
  posSpy?.mockRestore();
  posSpy = null;
});

function linksApiStub(overrides: Partial<LinksApi> = {}): LinksApi {
  return {
    listBacklinks: async () => [],
    listUnresolvedLinks: async () => [],
    completeLinks: async (): Promise<LinkCompletionDto[]> => [
      { note_id: 9, title: '笔记' },
    ],
    retargetLinks: async () => 0,
    notePreview: async () => ({ id: 9, title: '笔记', excerpt: '预览正文' }),
    ...overrides,
  };
}

function makeDoc(): PMNode {
  return paragraph(
    editorSchema.text(LINK_TEXT, [
      editorSchema.marks.link.create({ href: URL, title: '示例' }),
    ]),
    editorSchema.text(PLAIN_TEXT),
    editorSchema.text(WIKI_TEXT),
  );
}

async function mountHoverEditor(options: { withWiki?: boolean } = {}) {
  pointerPos = PLAIN_POS;
  pointerInside = PLAIN_POS;
  posSpy = vi.spyOn(EditorView.prototype, 'posAtCoords').mockImplementation(() => ({
    pos: pointerPos,
    inside: pointerInside,
    affinity: 0,
  }));

  const openedUrls: string[] = [];
  const openedNotes: number[] = [];
  const changes: PMNode[] = [];
  const target = document.createElement('div');
  document.body.appendChild(target);
  const props: Record<string, unknown> = {
    initialDoc: makeDoc(),
    openUrl: (url: string) => openedUrls.push(url),
    onchange: (doc: PMNode) => changes.push(doc),
  };
  if (options.withWiki) {
    props.dbPath = '/vault.db';
    props.linkApi = linksApiStub();
    props.onopenlink = (noteId: number) => openedNotes.push(noteId);
  }
  const instance = mount(Editor as never, { target, props: props as never });
  flushSync();
  cleanup.push(() => {
    unmount(instance);
    target.remove();
  });

  if (options.withWiki) {
    await vi.waitFor(() =>
      expect(target.querySelector('[data-linkready="true"]')).not.toBeNull(),
    );
  }
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  if (!surface) throw new Error('editor surface not mounted');
  return { target, surface, instance, openedUrls, openedNotes, changes };
}

function move(surface: HTMLElement, pos: number, inside: number = pos): void {
  pointerPos = pos;
  pointerInside = inside;
  surface.dispatchEvent(
    new MouseEvent('mousemove', { bubbles: true, clientX: 10, clientY: 10 }),
  );
}

function urlCard(target: HTMLElement): HTMLElement | null {
  return target.querySelector<HTMLElement>('.znote-url-hover');
}

async function openUrlCard(target: HTMLElement, surface: HTMLElement): Promise<HTMLElement> {
  move(surface, LINK_POS);
  await vi.waitFor(() => expect(urlCard(target)).not.toBeNull(), { timeout: 3000 });
  return urlCard(target)!;
}

const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

function typeInto(input: HTMLInputElement, value: string): void {
  flushSync(() => {
    setNativeValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function pressKey(target: EventTarget, key: string): void {
  flushSync(() =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })),
  );
}

function click(target: EventTarget): void {
  flushSync(() =>
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })),
  );
}

function hoverCard(card: HTMLElement, related: HTMLElement): void {
  flushSync(() =>
    card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: related })),
  );
}

async function openUrlEditor(target: HTMLElement, surface: HTMLElement) {
  const card = await openUrlCard(target, surface);
  hoverCard(card, surface);
  const edit = card.querySelector<HTMLButtonElement>('.znote-url-edit');
  if (!edit) throw new Error('edit button missing');
  click(edit);
  const input = card.querySelector<HTMLInputElement>('.znote-url-input');
  if (!input) throw new Error('url input missing');
  return { card, input };
}

describe('Editor external-link hover card', () => {
  it('opens below the link after a 300 ms dwell with the URL and an arrow button', async () => {
    const { target, surface } = await mountHoverEditor();

    move(surface, LINK_POS);
    await new Promise((resolve) => setTimeout(resolve, 150));
    flushSync();
    expect(urlCard(target)).toBeNull();

    await vi.waitFor(() => expect(urlCard(target)).not.toBeNull(), { timeout: 3000 });
    const card = urlCard(target)!;
    expect(card.textContent).toContain(URL);
    const open = card.querySelector<HTMLButtonElement>('.znote-url-open');
    expect(open).not.toBeNull();
    expect(open!.getAttribute('aria-label')).toBe('在浏览器中打开');
    expect(open!.getAttribute('title')).toBe('在浏览器中打开');
    expect(open!.textContent?.trim()).toBe('↗');
  });

  it('opens the URL through openUrl when the arrow is clicked, without moving the caret', async () => {
    const { target, surface, openedUrls } = await mountHoverEditor();
    const card = await openUrlCard(target, surface);
    const open = card.querySelector<HTMLButtonElement>('.znote-url-open')!;

    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    flushSync(() => open.dispatchEvent(down));
    expect(down.defaultPrevented).toBe(true);

    flushSync(() =>
      open.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })),
    );

    expect(openedUrls).toEqual([URL]);
    expect(urlCard(target)).toBeNull();
  });

  it('stays open while hovered and closes after the leave grace period', async () => {
    const { target, surface } = await mountHoverEditor();
    const card = await openUrlCard(target, surface);

    surface.dispatchEvent(new MouseEvent('mouseleave'));
    card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));

    await new Promise((resolve) => setTimeout(resolve, 350));
    flushSync();
    expect(urlCard(target)).not.toBeNull();

    card.dispatchEvent(
      new MouseEvent('mouseout', { bubbles: true, relatedTarget: surface }),
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    flushSync();
    expect(urlCard(target)).not.toBeNull();

    await vi.waitFor(() => expect(urlCard(target)).toBeNull(), { timeout: 1500 });
  });

  it('stays open when ProseMirror mouseleave arrives after the card mouseenter', async () => {
    // Real browsers dispatch React's card `mouseenter` before ProseMirror's
    // delegated `mouseleave` handler; the leave event must not re-arm the
    // close timer when the pointer landed on the card, or the card vanishes
    // before its arrow can be clicked.
    const { target, surface } = await mountHoverEditor();
    const card = await openUrlCard(target, surface);

    flushSync(() =>
      card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: surface })),
    );
    flushSync(() =>
      surface.dispatchEvent(new MouseEvent('mouseleave', { relatedTarget: card })),
    );

    await new Promise((resolve) => setTimeout(resolve, 350));
    flushSync();
    expect(urlCard(target)).not.toBeNull();
  });

  it('clicks the URL text into a focused, fully selected input without touching the document', async () => {
    const { target, surface, changes } = await mountHoverEditor();
    const card = await openUrlCard(target, surface);
    const edit = card.querySelector<HTMLButtonElement>('.znote-url-edit')!;
    expect(edit).not.toBeNull();
    expect(edit.getAttribute('aria-label')).toBe('编辑链接地址');
    expect(edit.getAttribute('title')).toBe('点击编辑链接地址');
    expect(edit.textContent).toBe(URL);

    hoverCard(card, surface);
    click(edit);
    const input = card.querySelector<HTMLInputElement>('.znote-url-input')!;
    expect(input).not.toBeNull();
    expect(input.getAttribute('aria-label')).toBe('链接地址');
    expect(input.value).toBe(URL);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(URL.length);
    // Nothing reaches the document before the edit is committed.
    expect(surface.querySelector('a')?.getAttribute('href')).toBe(URL);
    expect(changes).toHaveLength(0);
  });

  it('saves a new href on Enter, updates the card and keeps it open', async () => {
    const { target, surface, changes } = await mountHoverEditor();
    const { card, input } = await openUrlEditor(target, surface);
    const next = 'https://example.org/new?x=1';
    typeInto(input, next);
    expect(changes).toHaveLength(0);
    expect(surface.querySelector('a')?.getAttribute('href')).toBe(URL);

    pressKey(input, 'Enter');
    const anchor = surface.querySelector('a')!;
    expect(anchor.getAttribute('href')).toBe(next);
    expect(anchor.getAttribute('title')).toBe('示例');
    expect(changes).toHaveLength(1);
    expect(card.querySelector('.znote-url-input')).toBeNull();
    expect(card.querySelector('.znote-url-edit')?.textContent).toBe(next);
    expect(urlCard(target)).toBe(card);
    expect(document.activeElement).toBe(surface);
  });

  it('prepends https:// to a scheme-less input on save', async () => {
    const { target, surface, changes } = await mountHoverEditor();
    const { card, input } = await openUrlEditor(target, surface);
    typeInto(input, '  example.com/path  ');
    pressKey(input, 'Enter');
    expect(surface.querySelector('a')?.getAttribute('href')).toBe('https://example.com/path');
    expect(changes).toHaveLength(1);
    expect(card.querySelector('.znote-url-edit')?.textContent).toBe('https://example.com/path');
  });

  it('keeps editing and shows an inline error for an invalid URL on Enter', async () => {
    const { target, surface, changes } = await mountHoverEditor();
    const { card, input } = await openUrlEditor(target, surface);
    typeInto(input, 'ftp://example.com/file');
    pressKey(input, 'Enter');
    const error = card.querySelector('.znote-url-error');
    expect(error?.getAttribute('role')).toBe('alert');
    expect(error?.textContent).toBe('请输入有效的网址（以 http://、https:// 或 mailto: 开头）');
    expect(card.querySelector('.znote-url-input')).toBe(input);
    expect(changes).toHaveLength(0);
    expect(surface.querySelector('a')?.getAttribute('href')).toBe(URL);
  });

  it('cancels on Escape without changing the document and refocuses the editor', async () => {
    const { target, surface, changes } = await mountHoverEditor();
    const { card, input } = await openUrlEditor(target, surface);
    typeInto(input, 'https://changed.example');
    pressKey(input, 'Escape');
    expect(changes).toHaveLength(0);
    expect(surface.querySelector('a')?.getAttribute('href')).toBe(URL);
    expect(card.querySelector('.znote-url-input')).toBeNull();
    expect(card.querySelector('.znote-url-edit')?.textContent).toBe(URL);
    expect(document.activeElement).toBe(surface);
  });

  it('saves a valid change on blur without stealing focus back to the editor', async () => {
    const { target, surface, changes } = await mountHoverEditor();
    const { card, input } = await openUrlEditor(target, surface);
    typeInto(input, 'https://blur.example/page');
    flushSync(() => input.blur());
    expect(surface.querySelector('a')?.getAttribute('href')).toBe('https://blur.example/page');
    expect(changes).toHaveLength(1);
    expect(card.querySelector('.znote-url-edit')?.textContent).toBe('https://blur.example/page');
    expect(document.activeElement).not.toBe(surface);
  });

  it('abandons an invalid edit silently on blur', async () => {
    const { target, surface, changes } = await mountHoverEditor();
    const { card, input } = await openUrlEditor(target, surface);
    typeInto(input, 'ftp://bad.example');
    flushSync(() => input.blur());
    expect(changes).toHaveLength(0);
    expect(surface.querySelector('a')?.getAttribute('href')).toBe(URL);
    expect(card.querySelector('.znote-url-error')).toBeNull();
    expect(card.querySelector('.znote-url-edit')?.textContent).toBe(URL);
  });

  it('stays open while editing across surface leave, move and scroll, then closes when editing ends', async () => {
    const { target, surface } = await mountHoverEditor();
    const card = await openUrlCard(target, surface);
    click(card.querySelector<HTMLButtonElement>('.znote-url-edit')!);

    flushSync(() => surface.dispatchEvent(new MouseEvent('mouseleave')));
    move(surface, PLAIN_POS);
    const section = target.querySelector<HTMLElement>('.znote-surface');
    flushSync(() => section!.dispatchEvent(new Event('scroll')));

    await new Promise((resolve) => setTimeout(resolve, 400));
    flushSync();
    expect(urlCard(target)).toBe(card);
    expect(card.querySelector('.znote-url-input')).not.toBeNull();

    // Pointer is not over the card, so leaving edit mode starts the close grace.
    pressKey(card.querySelector<HTMLInputElement>('.znote-url-input')!, 'Escape');
    expect(card.querySelector('.znote-url-edit')).not.toBeNull();
    await vi.waitFor(() => expect(urlCard(target)).toBeNull(), { timeout: 1500 });
  });

  it('opens the saved new URL from the arrow while editing', async () => {
    const { target, surface, openedUrls, changes } = await mountHoverEditor();
    const { card, input } = await openUrlEditor(target, surface);
    const next = 'https://example.org/opened';
    typeInto(input, next);
    const open = card.querySelector<HTMLButtonElement>('.znote-url-open')!;
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    flushSync(() => open.dispatchEvent(down));
    expect(down.defaultPrevented).toBe(true);
    click(open);
    expect(openedUrls).toEqual([next]);
    expect(surface.querySelector('a')?.getAttribute('href')).toBe(next);
    expect(changes).toHaveLength(1);
    expect(urlCard(target)).toBeNull();
  });

  it('does not open from the arrow while editing an invalid draft', async () => {
    const { target, surface, openedUrls, changes } = await mountHoverEditor();
    const { card, input } = await openUrlEditor(target, surface);
    typeInto(input, 'ftp://bad.example');
    const open = card.querySelector<HTMLButtonElement>('.znote-url-open')!;
    click(open);
    expect(openedUrls).toEqual([]);
    expect(changes).toHaveLength(0);
    expect(card.querySelector('.znote-url-error')?.textContent).toBe(
      '请输入有效的网址（以 http://、https:// 或 mailto: 开头）',
    );
    expect(card.querySelector('.znote-url-input')).toBe(input);
  });

  it('tracks the link across a remote document change while the URL input is open', async () => {
    const { target, surface, instance, changes } = await mountHoverEditor();
    const { card, input } = await openUrlEditor(target, surface);
    const shifted = paragraph(
      editorSchema.text('前'),
      editorSchema.text(LINK_TEXT, [
        editorSchema.marks.link.create({ href: URL, title: '示例' }),
      ]),
      editorSchema.text(PLAIN_TEXT),
      editorSchema.text(WIKI_TEXT),
    );
    instance.applyRemoteDocument(shifted);

    expect(card.querySelector('.znote-url-input')).toBe(input);
    const next = 'https://example.org/shifted';
    typeInto(input, next);
    pressKey(input, 'Enter');

    const anchors = Array.from(surface.querySelectorAll('a'));
    expect(anchors).toHaveLength(1);
    expect(anchors[0].getAttribute('href')).toBe(next);
    expect(anchors[0].getAttribute('title')).toBe('示例');
    expect(anchors[0].textContent).toBe(LINK_TEXT);
    expect(changes).toHaveLength(1);
    expect(card.querySelector('.znote-url-error')).toBeNull();
  });

  it('resyncs the card when the document link reverts so editing still works', async () => {
    const { target, surface, instance, changes } = await mountHoverEditor();
    const { card, input } = await openUrlEditor(target, surface);
    const edited = 'https://example.org/edited';
    typeInto(input, edited);
    pressKey(input, 'Enter');
    expect(surface.querySelector('a')?.getAttribute('href')).toBe(edited);

    // Undo / peer change reverts the href while the card stays open.
    instance.applyRemoteDocument(makeDoc());
    expect(urlCard(target)).toBe(card);
    expect(card.querySelector('.znote-url-edit')?.textContent).toBe(URL);

    const edit = card.querySelector<HTMLButtonElement>('.znote-url-edit')!;
    click(edit);
    const nextInput = card.querySelector<HTMLInputElement>('.znote-url-input')!;
    expect(nextInput.value).toBe(URL);
    const again = 'https://example.org/again';
    typeInto(nextInput, again);
    pressKey(nextInput, 'Enter');
    expect(card.querySelector('.znote-url-error')).toBeNull();
    expect(surface.querySelector('a')?.getAttribute('href')).toBe(again);
    expect(changes).toHaveLength(2);
  });

  it('opens the current document URL from the arrow after the link href reverts', async () => {
    const { target, surface, instance, openedUrls } = await mountHoverEditor();
    const { card, input } = await openUrlEditor(target, surface);
    typeInto(input, 'https://example.org/edited');
    pressKey(input, 'Enter');

    instance.applyRemoteDocument(makeDoc());
    expect(card.querySelector('.znote-url-edit')?.textContent).toBe(URL);
    click(card.querySelector<HTMLButtonElement>('.znote-url-open')!);
    expect(openedUrls).toEqual([URL]);
  });

  it('tracks the link across a local edit before it while the card is open', async () => {
    const { target, surface, instance, changes } = await mountHoverEditor();
    const { card, input } = await openUrlEditor(target, surface);
    const edited = 'https://example.org/edited';
    typeInto(input, edited);
    pressKey(input, 'Enter');
    expect(surface.querySelector('a')?.getAttribute('href')).toBe(edited);

    instance.selectRange(1, 1);
    instance.typeText('前');
    expect(card.querySelector('.znote-url-edit')?.textContent).toBe(edited);

    click(card.querySelector<HTMLButtonElement>('.znote-url-edit')!);
    const nextInput = card.querySelector<HTMLInputElement>('.znote-url-input')!;
    const again = 'https://example.org/again';
    typeInto(nextInput, again);
    pressKey(nextInput, 'Enter');

    const anchors = Array.from(surface.querySelectorAll('a'));
    expect(anchors).toHaveLength(1);
    expect(anchors[0].getAttribute('href')).toBe(again);
    expect(anchors[0].textContent).toBe(LINK_TEXT);
    // First save, the local edit before the link, and the second save.
    expect(changes).toHaveLength(3);
  });

  it('closes after moving off the link to plain text', async () => {
    const { target, surface } = await mountHoverEditor();
    await openUrlCard(target, surface);

    move(surface, PLAIN_POS);
    await new Promise((resolve) => setTimeout(resolve, 80));
    flushSync();
    expect(urlCard(target)).not.toBeNull();

    await vi.waitFor(() => expect(urlCard(target)).toBeNull(), { timeout: 1500 });
  });

  it('closes on scroll and cancels a pending dwell', async () => {
    const { target, surface } = await mountHoverEditor();
    await openUrlCard(target, surface);

    const section = target.querySelector<HTMLElement>('.znote-surface');
    flushSync(() => section!.dispatchEvent(new Event('scroll')));
    await tick();
    flushSync();
    expect(urlCard(target)).toBeNull();

    // Pending dwell before opening is also cancelled by a scroll.
    posSpy!.mockRestore();
    const { target: target2, surface: surface2 } = await mountHoverEditor();
    move(surface2, LINK_POS);
    await new Promise((resolve) => setTimeout(resolve, 50));
    flushSync();
    const section2 = target2.querySelector<HTMLElement>('.znote-surface');
    flushSync(() => section2!.dispatchEvent(new Event('scroll')));
    await new Promise((resolve) => setTimeout(resolve, 400));
    flushSync();
    expect(urlCard(target2)).toBeNull();
  });

  it('does not open when the pointer is outside the text block', async () => {
    const { target, surface } = await mountHoverEditor();
    move(surface, LINK_POS, -1);
    await new Promise((resolve) => setTimeout(resolve, 400));
    flushSync();
    expect(urlCard(target)).toBeNull();
  });

  it('keeps wiki links on the note preview card and switches cleanly', async () => {
    const { target, surface } = await mountHoverEditor({ withWiki: true });

    move(surface, WIKI_POS);
    await vi.waitFor(
      () => expect(target.querySelector('.znote-link-hover .title')?.textContent).toBe('笔记'),
      { timeout: 3000 },
    );
    expect(urlCard(target)).toBeNull();

    // Moving onto the ordinary external link replaces the note card with the
    // URL card instead of stacking the two.
    move(surface, LINK_POS);
    await vi.waitFor(() => expect(urlCard(target)).not.toBeNull(), { timeout: 3000 });
    expect(target.querySelector('.znote-link-hover .title')).toBeNull();
  });
});
