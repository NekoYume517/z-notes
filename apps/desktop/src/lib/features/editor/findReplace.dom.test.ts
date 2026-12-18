import { afterEach, describe, expect, it } from 'vitest';
import { findMatches } from './findReplace';
import { flushSync, mount, unmount } from './testEditor';

// jsdom lacks Range rects; ProseMirror queries them during DOM selection sync.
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
import { editorSchema } from './schema';

function paragraph(text: string) {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function makeDoc(...texts: string[]) {
  return editorSchema.node('doc', null, texts.map((text) => paragraph(text)));
}

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function mountEditor(doc = makeDoc('hello world', 'hello again')): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(Editor as never, {
    target,
    props: { initialDoc: doc } as never,
  });
  flushSync();
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  if (!surface) throw new Error('editor surface not mounted');
  const harness: Harness = {
    target,
    surface,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function pressKey(target: HTMLElement, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  flushSync(() => target.dispatchEvent(event));
  return event;
}

function setInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )?.set;
  flushSync(() => {
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function pointerEvent(type: string, x: number, y: number, pointerId = 1): PointerEvent {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
  });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  Object.defineProperty(event, 'button', { value: 0 });
  return event as unknown as PointerEvent;
}

describe('findMatches (pure)', () => {
  it('finds every occurrence per textblock with accurate positions', () => {
    const doc = makeDoc('one two one', 'one');
    const matches = findMatches(doc, 'one');
    expect(matches).toHaveLength(3);
    expect(doc.textBetween(matches[0].from, matches[0].to)).toBe('one');
    expect(doc.textBetween(matches[2].from, matches[2].to)).toBe('one');
    expect(findMatches(doc, 'ONE')).toHaveLength(3);
    expect(findMatches(doc, 'ONE', true)).toHaveLength(0);
    expect(findMatches(doc, '')).toEqual([]);
  });
});

describe('in-editor find / replace', () => {
  it('opens with Ctrl+F, highlights matches and steps through them', () => {
    const h = mountEditor();
    h.surface.focus();
    const event = pressKey(h.surface, 'f', { ctrlKey: true });
    expect(event.defaultPrevented).toBe(true);
    const bar = h.target.querySelector<HTMLElement>('.znote-find-bar');
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute('data-mode')).toBe('find');
    const input = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    expect(document.activeElement).toBe(input);

    setInput(input, 'hello');
    expect(h.surface.querySelectorAll('.znote-find-match')).toHaveLength(2);
    expect(h.surface.querySelectorAll('.znote-find-match-current')).toHaveLength(1);
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/2');

    pressKey(input, 'Enter');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('2/2');
    pressKey(input, 'Enter');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/2');
    pressKey(input, 'Enter', { shiftKey: true });
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('2/2');

    setInput(input, 'missing');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('无匹配');
    expect(h.surface.querySelectorAll('.znote-find-match')).toHaveLength(0);
  });

  it('toggles case sensitivity', () => {
    const h = mountEditor(makeDoc('Hello hello'));
    h.surface.focus();
    pressKey(h.surface, 'f', { ctrlKey: true });
    const input = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    setInput(input, 'Hello');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/2');
    const caseButton = h.target.querySelector<HTMLButtonElement>('.znote-find-case')!;
    flushSync(() => caseButton.click());
    expect(caseButton.getAttribute('aria-pressed')).toBe('true');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/1');
  });

  it('opens replace mode with Ctrl+H, replaces one and all, and undo restores', () => {
    const h = mountEditor();
    h.surface.focus();
    pressKey(h.surface, 'h', { ctrlKey: true });
    const bar = h.target.querySelector<HTMLElement>('.znote-find-bar');
    expect(bar?.getAttribute('data-mode')).toBe('replace');
    const query = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    const replacement = h.target.querySelector<HTMLInputElement>('.znote-replace-input')!;
    setInput(query, 'hello');
    setInput(replacement, 'hi');

    const replaceOne = h.target.querySelector<HTMLButtonElement>('.znote-replace-one')!;
    flushSync(() => replaceOne.click());
    expect(h.surface.textContent).toBe('hi worldhello again');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/1');

    const replaceAll = h.target.querySelector<HTMLButtonElement>('.znote-replace-all')!;
    setInput(replacement, 'hey');
    flushSync(() => replaceAll.click());
    expect(h.surface.textContent).toBe('hi worldhey again');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('无匹配');

    // One undo reverts the whole replace-all transaction.
    h.surface.focus();
    pressKey(h.surface, 'z', { ctrlKey: true });
    expect(h.surface.textContent).toBe('hi worldhello again');
  });

  it('closes on Escape and with the close button, clearing highlights', () => {
    const h = mountEditor();
    h.surface.focus();
    pressKey(h.surface, 'f', { ctrlKey: true });
    const input = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    setInput(input, 'hello');
    expect(h.surface.querySelectorAll('.znote-find-match').length).toBeGreaterThan(0);
    pressKey(input, 'Escape');
    expect(h.target.querySelector('.znote-find-bar')).toBeNull();
    expect(h.surface.querySelectorAll('.znote-find-match')).toHaveLength(0);

    pressKey(h.surface, 'f', { ctrlKey: true });
    const close = h.target.querySelector<HTMLButtonElement>('.znote-find-close')!;
    flushSync(() => close.click());
    expect(h.target.querySelector('.znote-find-bar')).toBeNull();
  });

  it('drags the bar by its grip, clamps it inside the viewport and resets on double-click', () => {
    const h = mountEditor();
    h.surface.focus();
    pressKey(h.surface, 'f', { ctrlKey: true });
    const bar = h.target.querySelector<HTMLElement>('.znote-find-bar')!;
    const handle = bar.querySelector<HTMLButtonElement>('.znote-find-handle')!;
    expect(handle).not.toBeNull();
    expect(handle.getAttribute('aria-label')).toBe('拖动查找栏');
    expect(handle.getAttribute('title')).toBe('拖动移动查找栏，双击复位');
    expect(handle.querySelector('svg path')?.getAttribute('d')).toBe(
      'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
    );
    // Default: no inline position, floating by the fixed CSS spot.
    expect(bar.style.left).toBe('');
    expect(bar.style.top).toBe('');
    expect(bar.classList.contains('moved')).toBe(false);

    // jsdom rects are zero; the bar falls back to the CSS default spot
    // (top 64, right 28) with a 430px fallback width.
    const startLeft = window.innerWidth - 28 - 430;
    flushSync(() => handle.dispatchEvent(pointerEvent('pointerdown', 600, 70)));
    expect(bar.classList.contains('moving')).toBe(true);
    flushSync(() => window.dispatchEvent(pointerEvent('pointermove', 500, 200)));
    expect(bar.style.left).toBe(`${startLeft - 100}px`);
    expect(bar.style.top).toBe('194px');
    expect(bar.style.right).toBe('auto');
    expect(bar.classList.contains('moved')).toBe(true);

    // Dragging far past the right/bottom edges clamps the whole bar inside.
    flushSync(() => window.dispatchEvent(pointerEvent('pointermove', 9999, 9999)));
    expect(bar.style.left).toBe(`${window.innerWidth - 430 - 8}px`);
    expect(bar.style.top).toBe(`${window.innerHeight - 80 - 8}px`);
    // …and past the top/left edges clamps to the 8px margin.
    flushSync(() => window.dispatchEvent(pointerEvent('pointermove', -9999, -9999)));
    expect(bar.style.left).toBe('8px');
    expect(bar.style.top).toBe('8px');
    flushSync(() => window.dispatchEvent(pointerEvent('pointerup', -9999, -9999)));
    expect(bar.classList.contains('moving')).toBe(false);

    // A later drag starts from the remembered position, not the CSS default.
    flushSync(() => handle.dispatchEvent(pointerEvent('pointerdown', 100, 100)));
    flushSync(() => window.dispatchEvent(pointerEvent('pointermove', 150, 160)));
    expect(bar.style.left).toBe('58px');
    expect(bar.style.top).toBe('68px');
    // pointercancel also ends the drag without leaving it stuck.
    flushSync(() => window.dispatchEvent(pointerEvent('pointercancel', 150, 160)));
    expect(bar.classList.contains('moving')).toBe(false);

    // Double-clicking the grip snaps back to the default fixed position.
    flushSync(() => handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(bar.style.left).toBe('');
    expect(bar.style.top).toBe('');
    expect(bar.classList.contains('moved')).toBe(false);
  });

  it('keeps typing and Escape working after dragging or resetting the bar', () => {
    const h = mountEditor();
    h.surface.focus();
    pressKey(h.surface, 'f', { ctrlKey: true });
    const bar = h.target.querySelector<HTMLElement>('.znote-find-bar')!;
    const handle = bar.querySelector<HTMLButtonElement>('.znote-find-handle')!;

    flushSync(() => handle.dispatchEvent(pointerEvent('pointerdown', 100, 100)));
    flushSync(() => window.dispatchEvent(pointerEvent('pointermove', 300, 300)));
    flushSync(() => window.dispatchEvent(pointerEvent('pointerup', 300, 300)));
    expect(bar.classList.contains('moved')).toBe(true);

    const input = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    setInput(input, 'hello');
    expect(h.surface.querySelectorAll('.znote-find-match')).toHaveLength(2);
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/2');
    pressKey(input, 'Enter');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('2/2');

    flushSync(() => handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(bar.classList.contains('moved')).toBe(false);
    setInput(input, 'again');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/1');

    pressKey(input, 'Escape');
    expect(h.target.querySelector('.znote-find-bar')).toBeNull();
    // Reopening starts from the default spot again (position is not persisted).
    pressKey(h.surface, 'f', { ctrlKey: true });
    const reopened = h.target.querySelector<HTMLElement>('.znote-find-bar')!;
    expect(reopened.style.left).toBe('');
    expect(reopened.style.top).toBe('');
  });
});
