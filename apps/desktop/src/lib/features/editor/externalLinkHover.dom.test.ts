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
import { externalLinkAt, externalUrl } from './externalLink';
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
  const target = document.createElement('div');
  document.body.appendChild(target);
  const props: Record<string, unknown> = {
    initialDoc: makeDoc(),
    openUrl: (url: string) => openedUrls.push(url),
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
  return { target, surface, openedUrls, openedNotes };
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
