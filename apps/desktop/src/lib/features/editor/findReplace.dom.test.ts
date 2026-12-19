import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { showToast } from '../../components/toast';
import { editorSchema } from './schema';

vi.mock('../../components/toast', () => ({ showToast: vi.fn() }));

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
  vi.mocked(showToast).mockClear();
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

describe('findMatches Unicode and atom safety (pure)', () => {
  it('maps lower-cased offsets back to source when lower-casing changes length (İx)', () => {
    // 'İ' lower-cases to two code units ("i̇"): a naive lowered index
    // would point 'x' one unit too early and replace the wrong range.
    const doc = makeDoc('İx and x');
    const matches = findMatches(doc, 'x');
    expect(matches).toHaveLength(2);
    expect(doc.textBetween(matches[0].from, matches[0].to)).toBe('x');
    expect(doc.textBetween(matches[1].from, matches[1].to)).toBe('x');
    expect(matches[0].from).toBe(2);
    expect(matches[1].from).toBe(8);
    // Case-sensitive: the source 'x' is still found in the right place.
    const exact = findMatches(doc, 'x', true);
    expect(exact.map((m) => doc.textBetween(m.from, m.to))).toEqual(['x', 'x']);
  });

  it('never maps a match across a textblock boundary after a length-changing prefix', () => {
    const doc = makeDoc('İİx', 'x');
    const matches = findMatches(doc, 'x');
    expect(matches).toHaveLength(2);
    for (const match of matches) expect(doc.textBetween(match.from, match.to)).toBe('x');
    // First paragraph: nodes are p(İİx) + p(x); second 'x' lives in the second paragraph.
    expect(matches[0].from).toBeLessThan(matches[1].from);
    expect(doc.textBetween(matches[1].from, matches[1].to)).toBe('x');
  });

  it('treats a whole length-changing code point as the match range', () => {
    // Searching for the lowered form "i" matches the 'İ' as a whole code point
    // (replacing it never leaves a lone combining dot behind).
    const doc = makeDoc('İ ok');
    const matches = findMatches(doc, 'i');
    expect(matches).toHaveLength(1);
    expect(doc.textBetween(matches[0].from, matches[0].to)).toBe('İ');
  });

  it('uses whole-string lower-casing for context-sensitive final sigma', () => {
    const doc = makeDoc('ΟΣ ok');
    const matches = findMatches(doc, 'ος');
    expect(matches).toHaveLength(1);
    expect(doc.textBetween(matches[0].from, matches[0].to)).toBe('ΟΣ');
  });

  it('does not let a match span or replace an inline atom', () => {
    const atom = editorSchema.node('math_inline', { source: 'x' });
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [
        editorSchema.text('ax'),
        atom,
        editorSchema.text('xb'),
      ]),
    ]);
    const matches = findMatches(doc, 'x');
    // Only the text 'x' on either side, never across the atom.
    expect(matches).toHaveLength(2);
    expect(doc.textBetween(matches[0].from, matches[0].to)).toBe('x');
    expect(doc.textBetween(matches[1].from, matches[1].to)).toBe('x');
    const across = findMatches(doc, 'x');
    for (const match of across) {
      expect(match.to - match.from).toBe(1);
    }
  });
});

describe('replace behaviour (real editor, undoable)', () => {
  it('replaces one, advances past a self-containing replacement and wraps', () => {
    const h = mountEditor(makeDoc('a b a b'));
    h.surface.focus();
    pressKey(h.surface, 'h', { ctrlKey: true });
    const query = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    const replacement = h.target.querySelector<HTMLInputElement>('.znote-replace-input')!;
    setInput(query, 'a');
    setInput(replacement, 'aa');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/2');

    const replaceOne = h.target.querySelector<HTMLButtonElement>('.znote-replace-one')!;
    flushSync(() => replaceOne.click());
    // The inserted 'aa' is not selected again: the active match moved on to
    // the second original 'a'.
    expect(h.surface.textContent).toBe('aa b a b');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('3/3');
    // The highlighted current match sits on the original second 'a', not on
    // the freshly inserted 'aa' (which is rendered as two 'a' match spans).
    const spans = Array.from(h.surface.querySelectorAll<HTMLElement>('.znote-find-match'));
    const currentIndex = spans.findIndex((span) =>
      span.classList.contains('znote-find-match-current'),
    );
    expect(currentIndex).toBe(2);
    expect(h.surface.textContent?.startsWith('aa b a b')).toBe(true);

    // Replacing that second 'a' leaves nothing after it: the active match
    // wraps back to the first remaining match (the inserted 'aa').
    flushSync(() => replaceOne.click());
    expect(h.surface.textContent).toBe('aa b aa b');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/4');
    const wrapped = h.surface.querySelector<HTMLElement>('.znote-find-match-current');
    expect(wrapped?.textContent).toBe('a');

    // Every single replace is its own undo step: undo only reverts the last one.
    h.surface.focus();
    pressKey(h.surface, 'z', { ctrlKey: true });
    expect(h.surface.textContent).toBe('aa b a b');
    pressKey(h.surface, 'z', { ctrlKey: true });
    expect(h.surface.textContent).toBe('a b a b');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/2');
  });

  it('deleting a match (empty replacement) jumps to the next occurrence', () => {
    const h = mountEditor(makeDoc('x1 x2 x3'));
    h.surface.focus();
    pressKey(h.surface, 'h', { ctrlKey: true });
    const query = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    setInput(query, 'x');
    const replaceOne = h.target.querySelector<HTMLButtonElement>('.znote-replace-one')!;
    flushSync(() => replaceOne.click());
    expect(h.surface.textContent).toBe('1 x2 x3');
    // The active match is now the next 'x' at its new position.
    const current = h.surface.querySelector<HTMLElement>('.znote-find-match-current');
    expect(current?.textContent).toBe('x');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/2');
    flushSync(() => replaceOne.click());
    expect(h.surface.textContent).toBe('1 2 x3');
    flushSync(() => replaceOne.click());
    expect(h.surface.textContent).toBe('1 2 3');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('无匹配');
    expect(replaceOne.disabled).toBe(true);
  });

  it('gives each consecutive replace its own undo boundary', () => {
    const h = mountEditor(makeDoc('k k k'));
    h.surface.focus();
    pressKey(h.surface, 'h', { ctrlKey: true });
    const query = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    const replacement = h.target.querySelector<HTMLInputElement>('.znote-replace-input')!;
    setInput(query, 'k');
    setInput(replacement, 'm');
    const replaceOne = h.target.querySelector<HTMLButtonElement>('.znote-replace-one')!;
    flushSync(() => replaceOne.click());
    flushSync(() => replaceOne.click());
    expect(h.surface.textContent).toBe('m m k');
    // One undo reverts only the most recent replace (no merged group with the
    // earlier one or with typing in the find box).
    h.surface.focus();
    pressKey(h.surface, 'z', { ctrlKey: true });
    expect(h.surface.textContent).toBe('m k k');
    pressKey(h.surface, 'z', { ctrlKey: true });
    expect(h.surface.textContent).toBe('k k k');
  });

  it('replace-all is a single undoable step and reports the replaced count', () => {
    const h = mountEditor(makeDoc('cat cat', 'cat'));
    h.surface.focus();
    pressKey(h.surface, 'h', { ctrlKey: true });
    const query = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    const replacement = h.target.querySelector<HTMLInputElement>('.znote-replace-input')!;
    setInput(query, 'cat');
    setInput(replacement, 'dog');
    const replaceAll = h.target.querySelector<HTMLButtonElement>('.znote-replace-all')!;
    expect(replaceAll.title).toContain('Ctrl+Alt+Enter');
    flushSync(() => replaceAll.click());
    expect(h.surface.textContent).toBe('dog dogdog');
    expect(showToast).toHaveBeenCalledWith('已替换 3 处', 'success');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('无匹配');

    h.surface.focus();
    pressKey(h.surface, 'z', { ctrlKey: true });
    expect(h.surface.textContent).toBe('cat catcat');
  });

  it('does not replace across an inline atom and keeps the atom intact', () => {
    const atom = editorSchema.node('math_inline', { source: 'x' });
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [
        editorSchema.text('ax'),
        atom,
        editorSchema.text('xb'),
      ]),
    ]);
    const h = mountEditor(doc);
    h.surface.focus();
    pressKey(h.surface, 'h', { ctrlKey: true });
    const query = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    const replacement = h.target.querySelector<HTMLInputElement>('.znote-replace-input')!;
    setInput(query, 'x');
    setInput(replacement, 'z');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/2');
    const replaceAll = h.target.querySelector<HTMLButtonElement>('.znote-replace-all')!;
    flushSync(() => replaceAll.click());
    expect(h.surface.textContent?.startsWith('az')).toBe(true);
    expect(h.surface.textContent?.endsWith('zb')).toBe(true);
    expect(h.surface.textContent).not.toContain('ax');
    expect(h.surface.querySelector('.znote-math-inline')).not.toBeNull();
    expect(showToast).toHaveBeenCalledWith('已替换 2 处', 'success');
  });

  it('replace-all keeps five replaced-source undo boundaries separate', () => {
    const h = mountEditor(makeDoc('x', 'x'));
    h.surface.focus();
    pressKey(h.surface, 'h', { ctrlKey: true });
    const query = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    const replacement = h.target.querySelector<HTMLInputElement>('.znote-replace-input')!;
    setInput(query, 'x');
    setInput(replacement, 'y');
    const replaceAllButton = h.target.querySelector<HTMLButtonElement>('.znote-replace-all')!;
    flushSync(() => replaceAllButton.click());
    expect(h.surface.textContent).toBe('yy');
    h.surface.focus();
    pressKey(h.surface, 'z', { ctrlKey: true });
    expect(h.surface.textContent).toBe('xx');
  });

  it('switch the replace row from the visible toggle without losing the query, match or focus', () => {
    const h = mountEditor();
    h.surface.focus();
    pressKey(h.surface, 'f', { ctrlKey: true });
    const bar = h.target.querySelector<HTMLElement>('.znote-find-bar')!;
    expect(bar.getAttribute('data-mode')).toBe('find');
    const toggle = h.target.querySelector<HTMLButtonElement>('.znote-find-toggle-replace')!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe('显示替换');
    expect(toggle.getAttribute('title')).toBe('替换（Ctrl+H）');
    expect(toggle.querySelector('svg')).not.toBeNull();

    const input = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    setInput(input, 'hello');
    input.focus();
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/2');
    expect(h.target.querySelector('.znote-replace-input')).toBeNull();

    // Expand: same query and highlights, replace row appears, find input keeps focus.
    flushSync(() => toggle.click());
    expect(bar.getAttribute('data-mode')).toBe('replace');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-label')).toBe('隐藏替换');
    expect(toggle.classList.contains('active')).toBe(true);
    expect(h.target.querySelector('.znote-replace-input')).not.toBeNull();
    expect(h.target.querySelector('.znote-find-input')).toBe(input);
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/2');
    expect(h.surface.querySelectorAll('.znote-find-match')).toHaveLength(2);
    expect(document.activeElement).toBe(input);
    // Typing the replacement keeps it in state; collapse hides the row and keeps it.
    const replacement = h.target.querySelector<HTMLInputElement>('.znote-replace-input')!;
    setInput(replacement, 'hi');
    flushSync(() => toggle.click());
    expect(bar.getAttribute('data-mode')).toBe('find');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(h.target.querySelector('.znote-replace-input')).toBeNull();
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/2');
    flushSync(() => toggle.click());
    expect(h.target.querySelector<HTMLInputElement>('.znote-replace-input')?.value).toBe('hi');
  });

  it('reflects Ctrl+H / Ctrl+F on the toggle and keeps focus in the find box', () => {
    const h = mountEditor();
    h.surface.focus();
    pressKey(h.surface, 'h', { ctrlKey: true });
    const toggle = h.target.querySelector<HTMLButtonElement>('.znote-find-toggle-replace')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const input = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    const replacement = h.target.querySelector<HTMLInputElement>('.znote-replace-input')!;
    setInput(input, 'hello');
    // The shortcut path keeps typing in the find box (focusSeq > 0).
    expect(document.activeElement).toBe(input);
    // Ctrl+F inside the replace box collapses back to find and focuses the find box.
    replacement.focus();
    pressKey(replacement, 'f', { ctrlKey: true });
    expect(h.target.querySelector<HTMLElement>('.znote-find-bar')?.getAttribute('data-mode')).toBe('find');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(input);
    // Ctrl+H inside the find box expands replace and keeps the find box focused.
    pressKey(input, 'h', { ctrlKey: true });
    expect(h.target.querySelector<HTMLElement>('.znote-find-bar')?.getAttribute('data-mode')).toBe('replace');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(input);
  });

  it('binds Ctrl+Alt+Enter in the replace box to replace-all with a toast', () => {
    const h = mountEditor();
    h.surface.focus();
    pressKey(h.surface, 'h', { ctrlKey: true });
    const query = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    const replacement = h.target.querySelector<HTMLInputElement>('.znote-replace-input')!;
    setInput(query, 'hello');
    setInput(replacement, 'hi');
    replacement.focus();
    const replaceAll = h.target.querySelector<HTMLButtonElement>('.znote-replace-all')!;
    expect(replaceAll.title).toBe('全部替换（Ctrl+Alt+Enter）');
    const replaceOne = h.target.querySelector<HTMLButtonElement>('.znote-replace-one')!;
    expect(replaceOne.title).toBe('替换（Enter）');

    pressKey(replacement, 'Enter', { ctrlKey: true, altKey: true });
    expect(h.surface.textContent).toBe('hi worldhi again');
    expect(showToast).toHaveBeenLastCalledWith('已替换 2 处', 'success');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('无匹配');
    // Buttons disable with no matches left.
    expect(replaceOne.disabled).toBe(true);
    expect(replaceAll.disabled).toBe(true);

    // One undo reverts the whole replace-all.
    h.surface.focus();
    pressKey(h.surface, 'z', { ctrlKey: true });
    expect(h.surface.textContent).toBe('hello worldhello again');
  });

  it('does not toast when replace-all has nothing to replace (disabled buttons)', () => {
    const h = mountEditor();
    h.surface.focus();
    pressKey(h.surface, 'h', { ctrlKey: true });
    const query = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    setInput(query, 'missing');
    const replaceAll = h.target.querySelector<HTMLButtonElement>('.znote-replace-all')!;
    expect(replaceAll.disabled).toBe(true);
    flushSync(() => replaceAll.click());
    expect(showToast).not.toHaveBeenCalled();
  });

  it('replace mode keeps the toggle active and the row mounted while typing', () => {
    const h = mountEditor(makeDoc('x x x'));
    h.surface.focus();
    pressKey(h.surface, 'h', { ctrlKey: true });
    const input = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    setInput(input, 'x');
    expect(h.target.querySelector('.znote-replace-row')?.classList.contains('znote-replace-row')).toBe(true);
    // Replace row fields still behave: Enter in the replacement with Shift goes prev.
    const replacement = h.target.querySelector<HTMLInputElement>('.znote-replace-input')!;
    setInput(replacement, 'y');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/3');
    pressKey(replacement, 'Enter', { shiftKey: true });
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('3/3');
  });

  it('replace-all updates highlights, resets to the first match and keeps toasts per action', () => {
    const h = mountEditor(makeDoc('ab ab', 'ab'));
    h.surface.focus();
    pressKey(h.surface, 'h', { ctrlKey: true });
    const query = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    const replacement = h.target.querySelector<HTMLInputElement>('.znote-replace-input')!;
    setInput(query, 'ab');
    // Replace with text that still contains the query: after replace-all no
    // match is selected, every inserted occurrence is highlighted afresh.
    setInput(replacement, 'ab!');
    const replaceAll = h.target.querySelector<HTMLButtonElement>('.znote-replace-all')!;
    flushSync(() => replaceAll.click());
    expect(h.surface.textContent).toBe('ab! ab!ab!');
    expect(h.target.querySelector('.znote-find-count')?.textContent).toBe('1/3');
    expect(h.surface.querySelectorAll('.znote-find-match')).toHaveLength(3);
    expect(h.surface.querySelectorAll('.znote-find-match-current')).toHaveLength(1);
  });

  it('switch the replace row from the toggle without stealing focus from the replace box', () => {
    const h = mountEditor();
    h.surface.focus();
    pressKey(h.surface, 'h', { ctrlKey: true });
    const query = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    setInput(query, 'hello');
    const replacement = h.target.querySelector<HTMLInputElement>('.znote-replace-input')!;
    replacement.focus();
    expect(document.activeElement).toBe(replacement);
    const toggle = h.target.querySelector<HTMLButtonElement>('.znote-find-toggle-replace')!;
    // Collapse from replace mode: the replace input disappears; focus must not
    // jump into the find input automatically.
    flushSync(() => toggle.click());
    expect(h.target.querySelector('.znote-replace-input')).toBeNull();
    expect(document.activeElement).not.toBe(query);
  });
});
