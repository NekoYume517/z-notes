/**
 * Editor interaction wiring (N95).
 *
 * Mounts the real `Editor.svelte` and drives the four features end to end:
 * `baseKeymap` Enter (paragraph / list / empty-item / code), Shift+Enter soft
 * break, Markdown input rules (typed through the real `handleTextInput` path),
 * the `/` slash menu (open / filter / execute / Esc), and the selection floating
 * toolbar (appears / applies a mark / Esc hides). It also checks that an IME
 * composition is not intercepted.
 */
import { flushSync, mount, unmount } from './testEditor';

// jsdom lacks Range rects; a single zero rect is enough for ProseMirror to sync.
const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () =>
    [new DOMRect(8, 20, 40, 18)] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(8, 20, 40, 18);
}

// jsdom does not implement scrolling; ProseMirror's scrollIntoView calls these.
if (typeof window !== 'undefined') {
  window.scrollBy = () => {};
}
if (typeof Element !== 'undefined') {
  Element.prototype.scrollIntoView = () => {};
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import Editor from './Editor';
import { editorSchema } from './schema';

interface Harness {
  target: HTMLElement;
  instance: {
    typeText?: (text: string) => void;
    selectRange?: (from: number, to: number) => void;
    scrollToPosition?: (pos: number) => void;
  };
  surface: HTMLElement;
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function mountEditor(initialDoc?: PMNode): Harness {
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
    instance: instance as never,
    surface,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function paragraph(text = ''): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}
function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}
function listItem(...blocks: PMNode[]): PMNode {
  return editorSchema.node('list_item', null, blocks);
}

/** Dispatch a keydown the way a real keyboard would. */
function press(h: Harness, key: string, init: KeyboardEventInit = {}): void {
  h.surface.focus();
  flushSync(() => {
    h.surface.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  });
}

/* -------------------------------------------------------------------------- */
/* baseKeymap Enter                                                            */
/* -------------------------------------------------------------------------- */

describe('Enter (baseKeymap)', () => {
  it('splits a paragraph into two', () => {
    const h = mountEditor(doc(paragraph('ab')));
    h.instance.scrollToPosition!(2);
    press(h, 'Enter');
    // Two content paragraphs plus the auto trailing blank paragraph.
    expect(h.surface.querySelectorAll('p').length).toBe(3);
  });

  it('splits a list item into a new item', () => {
    const initial = doc(
      editorSchema.node('bullet_list', null, [listItem(paragraph('a')), listItem(paragraph('b'))]),
    );
    const h = mountEditor(initial);
    h.instance.scrollToPosition!(4);
    press(h, 'Enter');
    expect(h.surface.querySelectorAll('ul > li').length).toBe(3);
  });

  it('exits an empty list item back to a paragraph', () => {
    const initial = doc(editorSchema.node('bullet_list', null, [listItem(paragraph())]));
    const h = mountEditor(initial);
    h.instance.scrollToPosition!(3);
    press(h, 'Enter');
    expect(h.surface.querySelector('ul')).toBeNull();
    expect(h.surface.querySelector('p')).not.toBeNull();
  });

  it('inserts a newline inside a code block', () => {
    const initial = doc(editorSchema.node('code_block', null, [editorSchema.text('x')]));
    const h = mountEditor(initial);
    h.instance.scrollToPosition!(2);
    press(h, 'Enter');
    const pre = h.surface.querySelector('pre');
    expect(pre?.textContent).toBe('x\n');
  });
});

describe('Shift+Enter soft break', () => {
  it('inserts a <br> in a paragraph', () => {
    const h = mountEditor(doc(paragraph('ab')));
    h.instance.scrollToPosition!(3);
    press(h, 'Enter', { shiftKey: true });
    expect(h.surface.querySelector('p br')).not.toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Markdown input rules                                                        */
/* -------------------------------------------------------------------------- */

describe('Markdown input rules (typed)', () => {
  it('converts "# " to a heading', () => {
    const h = mountEditor();
    h.instance.typeText!('# ');
    expect(h.surface.querySelector('h1')).not.toBeNull();
  });

  it('converts "- " to a bullet list', () => {
    const h = mountEditor();
    h.instance.typeText!('- ');
    expect(h.surface.querySelector('ul')).not.toBeNull();
  });

  it('converts "1. " to an ordered list', () => {
    const h = mountEditor();
    h.instance.typeText!('1. ');
    expect(h.surface.querySelector('ol')).not.toBeNull();
  });

  it('converts "> " to a blockquote', () => {
    const h = mountEditor();
    h.instance.typeText!('> ');
    expect(h.surface.querySelector('blockquote')).not.toBeNull();
  });

  it('converts "```" to a code block', () => {
    const h = mountEditor();
    h.instance.typeText!('```');
    expect(h.surface.querySelector('pre')).not.toBeNull();
  });

  it('converts "---" to a horizontal rule', () => {
    const h = mountEditor();
    h.instance.typeText!('---');
    expect(h.surface.querySelector('hr')).not.toBeNull();
  });

  it('does not convert during an IME composition', () => {
    const h = mountEditor();
    h.surface.focus();
    flushSync(() => {
      h.surface.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    h.instance.typeText!('# ');
    flushSync(() => {
      h.surface.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    expect(h.surface.querySelector('h1')).toBeNull();
    expect(h.surface.querySelector('p')?.textContent).toBe('# ');
  });
});

/* -------------------------------------------------------------------------- */
/* Slash menu                                                                  */
/* -------------------------------------------------------------------------- */

describe('slash menu', () => {
  it('opens on "/" and filters as you type', () => {
    const h = mountEditor();
    h.instance.typeText!('/');
    flushSync();
    expect(h.target.querySelector('.znote-slash-menu')).not.toBeNull();
    // Every entry is offered for the empty query.
    expect(h.target.querySelectorAll('[data-slash-id]').length).toBe(19);

    h.instance.typeText!('h2');
    flushSync();
    const ids = Array.from(h.target.querySelectorAll('[data-slash-id]')).map((el) =>
      el.getAttribute('data-slash-id'),
    );
    expect(ids).toEqual(['h2']);
  });

  it('executes the highlighted entry on Enter and removes the "/"', async () => {
    const h = mountEditor();
    h.instance.typeText!('/h2');
    flushSync();
    press(h, 'Enter');
    const heading = h.surface.querySelector('h2');
    expect(heading).not.toBeNull();
    // The card stays mounted briefly to play the shared exit animation.
    expect(h.target.querySelector('.znote-slash-menu')?.classList.contains('znote-slash-leaving')).toBe(true);
    await vi.waitFor(() => {
      expect(h.target.querySelector('.znote-slash-menu')).toBeNull();
    });
    expect(h.surface.textContent).not.toContain('/');
  });

  it('moves the highlight with the arrow keys before executing', () => {
    const h = mountEditor();
    h.instance.typeText!('/');
    flushSync();
    // Down moves from item 0 (标题 1) to item 1 (标题 2).
    press(h, 'ArrowDown');
    press(h, 'Enter');
    const heading = h.surface.querySelector('h2');
    expect(heading).not.toBeNull();
    expect(Number(heading!.tagName.slice(1))).toBe(2);
  });

  it('closes on Escape without inserting anything', async () => {
    const h = mountEditor();
    h.instance.typeText!('/');
    flushSync();
    press(h, 'Escape');
    expect(h.target.querySelector('.znote-slash-menu')?.classList.contains('znote-slash-leaving')).toBe(true);
    await vi.waitFor(() => {
      expect(h.target.querySelector('.znote-slash-menu')).toBeNull();
    });
    // The literal "/" the user typed stays.
    expect(h.surface.textContent).toContain('/');
  });
});

/* -------------------------------------------------------------------------- */
/* Floating selection toolbar                                                  */
/* -------------------------------------------------------------------------- */

describe('floating selection toolbar', () => {
  it('appears when text is selected', () => {
    const h = mountEditor(doc(paragraph('hello')));
    h.instance.selectRange!(1, 6);
    flushSync();
    expect(h.target.querySelector('[data-floating-toolbar]')).not.toBeNull();
  });

  it('applies bold to the selection when the bold button is clicked', () => {
    const h = mountEditor(doc(paragraph('hello')));
    h.instance.selectRange!(1, 6);
    flushSync();
    const bold = h.target.querySelector<HTMLButtonElement>('[data-floating-toolbar] [data-role="bold"]');
    expect(bold).not.toBeNull();
    flushSync(() => bold!.click());
    expect(h.surface.querySelector('strong')?.textContent).toBe('hello');
  });

  it('hides on Escape', () => {
    const h = mountEditor(doc(paragraph('hello')));
    h.instance.selectRange!(1, 6);
    flushSync();
    expect(h.target.querySelector('[data-floating-toolbar]')).not.toBeNull();
    flushSync(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(h.target.querySelector('[data-floating-toolbar]')).toBeNull();
  });

  it('shows across paragraphs, keeps inline marks, and disables the link button', () => {
    // p1 "first line" spans 1..11; p2 text starts at 12 ("second line").
    const h = mountEditor(doc(paragraph('first line'), paragraph('second line')));
    h.instance.selectRange!(1, 18);
    flushSync();
    expect(h.target.querySelector('[data-floating-toolbar]')).not.toBeNull();
    const link = h.target.querySelector<HTMLButtonElement>(
      '[data-floating-toolbar] [data-role="link"]',
    );
    expect(link).not.toBeNull();
    expect(link!.disabled).toBe(true);
    const bold = h.target.querySelector<HTMLButtonElement>(
      '[data-floating-toolbar] [data-role="bold"]',
    );
    flushSync(() => bold!.click());
    // Each paragraph's selected words gain their own mark; structure survives.
    expect(h.surface.querySelectorAll('strong').length).toBe(2);
    expect(h.surface.querySelectorAll('p').length).toBe(3);
  });
});
