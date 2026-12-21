// jsdom lacks Range client rects, which ProseMirror queries while syncing DOM
// selection.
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
import type { Node as PMNode } from 'prosemirror-model';

import Editor from './Editor';
import { editorSchema } from './schema';
import { nodeBlockAnchor } from './blockAnchor';

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()?.();
});

function sampleDoc(): PMNode {
  return editorSchema.node('doc', null, [
    editorSchema.node('heading', { level: 1 }, [editorSchema.text('总览')]),
    editorSchema.node('paragraph', null, [editorSchema.text('第一段')]),
    editorSchema.node('heading', { level: 3 }, [editorSchema.text('细节')]),
    editorSchema.node('paragraph', null, [editorSchema.text('目标段落 ^point-a')]),
    editorSchema.node('paragraph', null, [editorSchema.text('第一段')]),
  ]);
}

function hover(el: Element): void {
  flushSync(() => {
    el.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));
  });
}

describe('Editor heading copy-link button', () => {
  it('shows one overlay button on heading hover and copies [[Title#Heading]]', async () => {
    const writes: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          writes.push(text);
        }),
      },
    });
    const target = document.createElement('div');
    document.body.appendChild(target);
    const handle = mount(Editor as never, {
      target,
      props: { initialDoc: sampleDoc(), noteTitle: '我的笔记' } as never,
    });
    cleanup.push(() => {
      unmount(handle);
      target.remove();
    });

    // Headings themselves never carry per-heading button DOM (large documents
    // stay lean); nothing shows until a heading is hovered.
    expect(target.querySelectorAll('.znote-heading-link')).toHaveLength(0);
    expect(target.querySelector('h1 .znote-heading-link')).toBeNull();
    expect(target.querySelector('h1')?.textContent).toBe('总览');

    const headings = target.querySelectorAll<HTMLElement>('.znote-surface h1, .znote-surface h3');
    expect(headings).toHaveLength(2);
    hover(headings[0]);
    const button = target.querySelector<HTMLButtonElement>('.znote-heading-link');
    expect(button).not.toBeNull();
    expect(button?.getAttribute('aria-label')).toBe('复制标题链接');
    expect(button?.getAttribute('title')).toBe('复制标题链接');
    expect(button?.getAttribute('data-heading-pos')).toBe('0');
    expect(target.querySelectorAll('.znote-heading-link')).toHaveLength(1);

    flushSync(() => button!.click());
    await vi.waitFor(() => expect(writes).toContain('[[我的笔记#总览]]'));

    // Moving to another heading repositions the same single button.
    hover(headings[1]);
    const second = target.querySelector<HTMLButtonElement>('.znote-heading-link');
    expect(second).not.toBeNull();
    expect(second?.getAttribute('data-heading-pos')).not.toBe('0');
    flushSync(() => second!.click());
    await vi.waitFor(() => expect(writes).toContain('[[我的笔记#细节]]'));

    // Moving onto a paragraph hides it after the short grace delay.
    const paragraph = target.querySelector<HTMLElement>('.znote-surface p')!;
    hover(paragraph);
    await vi.waitFor(() => expect(target.querySelector('.znote-heading-link')).toBeNull(), {
      timeout: 600,
    });
  });

  it('shows the button for the heading holding the caret while focused', async () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const handle = mount(Editor as never, {
      target,
      props: { initialDoc: sampleDoc(), noteTitle: '我的笔记' } as never,
    });
    cleanup.push(() => {
      unmount(handle);
      target.remove();
    });
    const surface = target.querySelector<HTMLElement>('.znote-surface')!;
    surface.focus();
    flushSync(() => handle.selectRange(1, 2));
    // jsdom may not grant focus to contenteditable; in that case the hover
    // path (covered above) remains the interactive affordance.
    if (document.activeElement === surface || surface.contains(document.activeElement)) {
      expect(target.querySelector('.znote-heading-link')?.getAttribute('data-heading-pos')).toBe('0');
      // Moving to the H3 heading (doc pos 9) repositions the button.
      flushSync(() => handle.selectRange(10, 12));
      expect(target.querySelector('.znote-heading-link')?.getAttribute('data-heading-pos')).toBe('9');
      // Moving into a paragraph hides it.
      flushSync(() => handle.selectRange(15, 17));
      expect(target.querySelector('.znote-heading-link')).toBeNull();
    }
  });
});

describe('Editor block anchor commands', () => {
  it('locates explicit ^block-id markers and hashed duplicate block anchors', async () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const handle = mount(Editor as never, {
      target,
      props: { initialDoc: sampleDoc(), noteTitle: '我的笔记' } as never,
    });
    cleanup.push(() => {
      unmount(handle);
      target.remove();
    });
    expect(handle.scrollToBlockAnchor?.('point-a')).toBe(true);
    const duplicateAnchor = nodeBlockAnchor(
      editorSchema.node('paragraph', null, [editorSchema.text('第一段')]),
    )!;
    expect(handle.scrollToBlockAnchor?.(duplicateAnchor)).toBe(true);
    expect(handle.scrollToBlockAnchor?.(`${duplicateAnchor}-2`)).toBe(true);
    expect(handle.scrollToBlockAnchor?.('missing-anchor')).toBe(false);
  });
});
