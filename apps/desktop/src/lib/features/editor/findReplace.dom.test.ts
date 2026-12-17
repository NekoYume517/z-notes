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
});
