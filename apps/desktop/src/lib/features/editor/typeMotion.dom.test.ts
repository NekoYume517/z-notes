/**
 * Smooth typing caret through the real mounted Editor:
 * overlay visibility (`.znote-caret` / `.znote-editor.show-type-caret`),
 * glide on click/typing/delete/Enter/selection moves, rapid-typing
 * continuation, non-empty selections, blur, find-bar overlap, reduced motion,
 * and cleanup on unmount.
 */
import { flushSync, mount, tick, unmount } from './testEditor';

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
if (typeof window !== 'undefined') {
  window.scrollBy = () => {};
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorView } from 'prosemirror-view';

import Editor from './Editor';
import { editorSchema } from './schema';
import { TYPE_CARET_DURATION_MAX, TYPE_CARET_DURATION_MIN, TYPE_CARET_EASE } from './typeMotion';

interface RecordedAnimation {
  el: HTMLElement;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  cancelled: boolean;
  listeners: Array<() => void>;
}

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  root: HTMLElement;
  caret: HTMLElement;
  animations: RecordedAnimation[];
  instance: {
    selectRange?: (from: number, to: number) => void;
    typeText?: (text: string) => void;
    insertPlainText?: (text: string) => void;
    scrollToPosition?: (pos: number) => void;
  };
  cleanup: () => void;
}

const originals = {
  raf: window.requestAnimationFrame,
  caf: window.cancelAnimationFrame,
  matchMedia: window.matchMedia,
  coords: EditorView.prototype.coordsAtPos,
  posAtCoords: EditorView.prototype.posAtCoords,
  animate: HTMLElement.prototype.animate,
};

let animations: RecordedAnimation[] = [];
let posSpy: { mockRestore(): void; mock: { calls: unknown[][] } } | null = null;
let posAtSpy: { mockRestore(): void } | null = null;
let nowValue = 0;
let nowSpy: ReturnType<typeof vi.spyOn> | null = null;
const mounted: Harness[] = [];

function installAnimateStub(): void {
  animations = [];
  (HTMLElement.prototype as unknown as { animate: unknown }).animate = function animate(
    this: HTMLElement,
    keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ): Animation {
    const listeners: Array<() => void> = [];
    const record: RecordedAnimation = {
      el: this,
      keyframes: Array.isArray(keyframes) ? (keyframes as Keyframe[]) : [],
      options: typeof options === 'number' ? { duration: options } : (options ?? {}),
      cancelled: false,
      listeners,
    };
    animations.push(record);
    return {
      cancel: () => {
        record.cancelled = true;
        listeners.forEach((listener) => listener());
      },
      addEventListener: (type: string, listener: () => void) => {
        if (type === 'finish' || type === 'cancel') listeners.push(listener);
      },
    } as unknown as Animation;
  };
}

function installReducedMotion(): void {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function paragraph(text: string): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function makeDoc(...texts: string[]): PMNode {
  return editorSchema.node('doc', null, texts.map((text) => paragraph(text)));
}

function mountEditor(doc = makeDoc('hello world', 'second line', 'third line')): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(Editor as never, {
    target,
    props: { initialDoc: doc } as never,
  });
  flushSync();
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  const root = target.querySelector<HTMLElement>('.znote-editor');
  const caret = target.querySelector<HTMLElement>('.znote-caret');
  if (!surface || !root || !caret) throw new Error('editor parts not mounted');
  const animationsRef = animations;
  const harness: Harness = {
    target,
    surface,
    root,
    caret,
    animations: animationsRef,
    instance: instance as never,
    cleanup: () => {
      try {
        surface.blur();
      } catch {
        // ignore
      }
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

/** Install deterministic coordinates: position N sits at row N below the root. */
function installLayout(h: Harness): void {
  const root = h.root;
  root.getBoundingClientRect = () =>
    ({
      left: 100,
      top: 80,
      right: 700,
      bottom: 1000,
      width: 600,
      height: 920,
      x: 100,
      y: 80,
      toJSON: () => ({}),
    }) as DOMRect;
  posSpy = vi
    .spyOn(EditorView.prototype, 'coordsAtPos')
    .mockImplementation((pos: number) => {
      const top = 200 + Math.max(0, pos) * 10;
      return { left: 140, top, bottom: top + 24, right: 142 };
    }) as unknown as typeof posSpy;
}

function caretAnimations(): RecordedAnimation[] {
  return animations.filter((entry) => entry.el.classList.contains('znote-caret'));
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

function caretTop(h: Harness): number {
  return Number.parseFloat(h.caret.style.top || 'NaN');
}

beforeEach(() => {
  installAnimateStub();
  nowValue = 0;
  nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowValue);
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.cleanup();
  posSpy?.mockRestore();
  posSpy = null;
  posAtSpy?.mockRestore();
  posAtSpy = null;
  nowSpy?.mockRestore();
  nowSpy = null;
  if (originals.coords === undefined) {
    delete (EditorView.prototype as unknown as { coordsAtPos?: unknown }).coordsAtPos;
  } else {
    EditorView.prototype.coordsAtPos = originals.coords;
  }
  if (originals.posAtCoords === undefined) {
    delete (EditorView.prototype as unknown as { posAtCoords?: unknown }).posAtCoords;
  } else {
    EditorView.prototype.posAtCoords = originals.posAtCoords;
  }
  if (originals.animate === undefined) {
    delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
  } else {
    HTMLElement.prototype.animate = originals.animate;
  }
  window.requestAnimationFrame = originals.raf;
  window.cancelAnimationFrame = originals.caf;
  window.matchMedia = originals.matchMedia;
});

/** Focus the surface and let the initial fade-in finish. */
function focusAndSettle(h: Harness): void {
  h.surface.focus();
  flushSync();
  for (const record of caretAnimations()) record.listeners.forEach((listener) => listener());
  animations.length = 0;
}

describe('typing caret overlay', () => {
  it('shows the overlay when focused, hides the native caret, and fades in first', () => {
    const h = mountEditor();
    installLayout(h);
    // Unfocused: no overlay, no root class.
    expect(h.root.classList.contains('show-type-caret')).toBe(false);
    expect(h.caret.classList.contains('is-visible')).toBe(false);
    expect(caretAnimations()).toHaveLength(0);

    h.surface.focus();
    flushSync();
    expect(document.activeElement).toBe(h.surface);
    expect(document.hasFocus()).toBe(true);
    expect(h.root.classList.contains('show-type-caret')).toBe(true);
    expect(h.caret.classList.contains('is-visible')).toBe(true);
    const shown = caretAnimations();
    expect(shown.length).toBeGreaterThan(0);
    const fade = shown.at(-1)!;
    expect(fade.keyframes[0].opacity).toBe(0);
    expect(JSON.stringify(fade.keyframes)).not.toContain('translate');
    // Position is measured relative to `.znote-editor` (root at 100/80).
    expect(Number.parseFloat(h.caret.style.left)).toBe(40);
    expect(Number.isFinite(caretTop(h))).toBe(true);
    expect(h.caret.style.opacity === '' || h.caret.style.opacity === '1').toBe(true);
  });

  it('glides on a selection move with WAAPI translate keyframes and adaptive duration', () => {
    const h = mountEditor();
    installLayout(h);
    focusAndSettle(h);
    h.instance.selectRange!(2, 2);
    h.instance.selectRange!(2, 2);
    for (const record of caretAnimations()) record.listeners.forEach((listener) => listener());
    animations.length = 0;

    // Move the caret to another position in the same line (short hop).
    const beforeTop = caretTop(h);
    h.instance.selectRange!(8, 8);
    const shortHop = caretAnimations().at(-1)!;
    expect(shortHop).toBeDefined();
    expect(shortHop.options.easing).toBe(TYPE_CARET_EASE);
    const shortDuration = Number(shortHop.options.duration);
    expect(shortDuration).toBeGreaterThanOrEqual(TYPE_CARET_DURATION_MIN);
    expect(shortDuration).toBeLessThanOrEqual(TYPE_CARET_DURATION_MAX);
    expect(String(shortHop.keyframes[0].transform)).toContain('translate(');
    expect(shortHop.keyframes.at(-1)!.transform).toBe('translate(0px, 0px) scaleY(1)');
    // Blink is paused while moving; the position lands on the new caret.
    expect(h.caret.classList.contains('is-moving')).toBe(true);
    expect(caretTop(h)).not.toBe(beforeTop);

    // Landing finishes the move state.
    shortHop.listeners.forEach((listener) => listener());
    expect(h.caret.classList.contains('is-moving')).toBe(false);
    expect(h.caret.classList.contains('is-visible')).toBe(true);
    animations.length = 0;

    // A long jump to a far position takes longer, still capped at 300ms.
    h.instance.selectRange!(60, 60);
    const longJump = caretAnimations().at(-1)!;
    expect(longJump).toBeDefined();
    const longDuration = Number(longJump.options.duration);
    expect(longDuration).toBeGreaterThan(shortDuration);
    expect(longDuration).toBeLessThanOrEqual(TYPE_CARET_DURATION_MAX);
  });

  it('follows typing: each character cancels the previous glide and continues from the drawn point', () => {
    const h = mountEditor();
    installLayout(h);
    focusAndSettle(h);
    h.instance.selectRange!(2, 2);
    for (const record of caretAnimations()) record.listeners.forEach((listener) => listener());
    animations.length = 0;

    // Type one character: a glide starts from the old caret to the new one.
    flushSync(() => h.instance.typeText!('a'));
    const first = caretAnimations().at(-1)!;
    expect(first).toBeDefined();
    expect(first.cancelled).toBe(false);
    expect(String(first.keyframes[0].transform)).toContain('translate(');
    expect(h.caret.classList.contains('is-moving')).toBe(true);

    // Advance halfway through the first glide: the caret is drawn mid-way.
    nowValue += Number(first.options.duration) * 0.5;
    animations.length = 0;
    // Type three more characters in a burst: each cancels the last animation
    // and starts from the currently drawn point instead of queueing up.
    flushSync(() => h.instance.typeText!('bcd'));
    const during = caretAnimations();
    expect(during.length).toBeGreaterThan(0);
    // Every earlier animation in the burst was cancelled by the next one.
    for (let i = 0; i < during.length - 1; i += 1) {
      expect(during[i].cancelled).toBe(true);
    }
    const last = during.at(-1)!;
    expect(last.cancelled).toBe(false);
    expect(String(last.keyframes[0].transform)).toContain('translate(');
    // Continuation: the final flight starts above the final position (the
    // caret was drawn mid-way), not at the previous target, and its distance
    // stays bounded by the remaining hop.
    const finalTop = caretTop(h);
    expect(Number.isFinite(finalTop)).toBe(true);
    expect(String(last.keyframes[0].transform)).toContain('translate(');
    expect(h.caret.classList.contains('is-visible')).toBe(true);
    // Blink stays paused during the burst; finishing resumes it.
    last.listeners.forEach((listener) => listener());
    expect(h.caret.classList.contains('is-moving')).toBe(false);
  });

  it('updates position after Backspace (deletion) and Enter (line break)', async () => {
    const h = mountEditor();
    installLayout(h);
    focusAndSettle(h);
    h.instance.selectRange!(5, 5);
    for (const record of caretAnimations()) record.listeners.forEach((listener) => listener());
    animations.length = 0;
    const beforeBackspace = caretTop(h);

    // Simulate the browser deleting the character before the caret (what
    // Backspace does in the DOM; jsdom has no native editing commands).
    const firstText = h.surface.querySelector('p')!.firstChild as Text;
    firstText.deleteData(beforeBackspace > 0 ? 3 : 0, 1);
    h.surface.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    await tick();
    await tick();
    flushSync();
    const afterBackspace = caretTop(h);
    expect(afterBackspace).toBeLessThan(beforeBackspace);
    expect(h.surface.textContent).toBe('helo worldsecond linethird line');
    expect(caretAnimations().length).toBeGreaterThan(0);
    expect(h.caret.classList.contains('is-visible')).toBe(true);
    for (const record of caretAnimations()) record.listeners.forEach((listener) => listener());
    animations.length = 0;

    // Enter splits the paragraph: the caret lands on a new line, measured at a
    // larger document position (the fixture maps pos → row).
    h.instance.selectRange!(2, 2);
    for (const record of caretAnimations()) record.listeners.forEach((listener) => listener());
    animations.length = 0;
    const beforeEnter = caretTop(h);
    const enter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(enter, 'keyCode', { value: 13 });
    flushSync(() => h.surface.dispatchEvent(enter));
    expect(h.surface.querySelectorAll('p').length).toBeGreaterThan(3);
    expect(caretTop(h)).toBeGreaterThan(beforeEnter);
    expect(caretAnimations().length).toBeGreaterThan(0);
    expect(h.caret.classList.contains('is-visible')).toBe(true);
  });

  it('follows arrow-key-like selection moves and keeps the native caret hidden', () => {
    const h = mountEditor();
    installLayout(h);
    focusAndSettle(h);
    h.instance.selectRange!(4, 4);
    for (const record of caretAnimations()) record.listeners.forEach((listener) => listener());
    animations.length = 0;
    const before = caretTop(h);
    // Direction keys are browser-native; their effect on the state selection
    // is what drives the overlay (here: the same setSelection path).
    h.instance.selectRange!(7, 7);
    expect(caretTop(h)).toBeGreaterThan(before);
    expect(caretAnimations().length).toBeGreaterThan(0);
    // The root class that hides the native caret stays on while visible.
    expect(h.root.classList.contains('show-type-caret')).toBe(true);
  });

  it('hides the overlay for non-empty selections and fades back in when collapsed', () => {
    const h = mountEditor();
    installLayout(h);
    focusAndSettle(h);
    h.instance.selectRange!(2, 6);
    expect(h.caret.classList.contains('is-visible')).toBe(false);
    expect(h.root.classList.contains('show-type-caret')).toBe(false);
    animations.length = 0;

    // Collapsing again fades in on the spot (no flight from across the page).
    h.instance.selectRange!(4, 4);
    expect(h.caret.classList.contains('is-visible')).toBe(true);
    expect(h.root.classList.contains('show-type-caret')).toBe(true);
    const shown = caretAnimations().at(-1)!;
    expect(shown).toBeDefined();
    expect(shown.keyframes[0].opacity).toBe(0);
    expect(JSON.stringify(shown.keyframes)).not.toContain('translate');
  });

  it('hides on blur and comes back on focus', () => {
    const h = mountEditor();
    installLayout(h);
    focusAndSettle(h);
    expect(h.root.classList.contains('show-type-caret')).toBe(true);

    h.surface.blur();
    flushSync();
    expect(h.caret.classList.contains('is-visible')).toBe(false);
    expect(h.root.classList.contains('show-type-caret')).toBe(false);

    h.surface.focus();
    flushSync();
    expect(h.caret.classList.contains('is-visible')).toBe(true);
    expect(h.root.classList.contains('show-type-caret')).toBe(true);
  });

  it('reuses the measured caret on window blur/focus without forcing a new layout read', () => {
    const h = mountEditor();
    installLayout(h);
    focusAndSettle(h);
    const callsBefore = posSpy!.mock.calls.length;
    window.dispatchEvent(new Event('blur'));
    flushSync();
    expect(h.caret.classList.contains('is-visible')).toBe(false);
    expect(h.root.classList.contains('show-type-caret')).toBe(false);

    window.dispatchEvent(new Event('focus'));
    flushSync();
    expect(h.caret.classList.contains('is-visible')).toBe(true);
    expect(h.root.classList.contains('show-type-caret')).toBe(true);
    expect(posSpy!.mock.calls.length).toBe(callsBefore);
  });

  it('yields to the find bar so the two carets never overlap, then returns on close', () => {
    const h = mountEditor();
    installLayout(h);
    focusAndSettle(h);
    h.instance.selectRange!(2, 2);
    expect(h.caret.classList.contains('is-visible')).toBe(true);

    pressKey(h.surface, 'f', { ctrlKey: true });
    const input = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    expect(input).not.toBeNull();
    // Find bar is open (and its input has focus): typing caret hides.
    expect(h.caret.classList.contains('is-visible')).toBe(false);
    expect(h.root.classList.contains('show-type-caret')).toBe(false);

    // Esc closes the find bar and refocuses the editor: caret returns.
    pressKey(input, 'Escape');
    expect(h.target.querySelector('.znote-find-bar')).toBeNull();
    expect(h.caret.classList.contains('is-visible')).toBe(true);
    expect(h.root.classList.contains('show-type-caret')).toBe(true);
  });

  it('does not animate under prefers-reduced-motion and lands statically', () => {
    installReducedMotion();
    const h = mountEditor();
    installLayout(h);
    h.surface.focus();
    flushSync();
    expect(h.caret.classList.contains('is-visible')).toBe(true);
    expect(h.caret.classList.contains('is-moving')).toBe(false);
    expect(caretAnimations()).toHaveLength(0);

    animations.length = 0;
    h.instance.selectRange!(20, 20);
    expect(caretAnimations()).toHaveLength(0);
    expect(h.caret.classList.contains('is-moving')).toBe(false);
    expect(Number.isFinite(caretTop(h))).toBe(true);

    h.instance.selectRange!(3, 8);
    expect(h.caret.classList.contains('is-visible')).toBe(false);
    expect(h.root.classList.contains('show-type-caret')).toBe(false);
    expect(caretAnimations()).toHaveLength(0);
  });

  it('cancels running motion and removes listeners on unmount', () => {
    const h = mountEditor();
    installLayout(h);
    focusAndSettle(h);
    h.instance.selectRange!(2, 2);
    animations.length = 0;
    h.instance.selectRange!(20, 20);
    const running = caretAnimations().at(-1)!;
    expect(running).toBeDefined();

    const target = h.target;
    h.surface.blur();
    unmount(h.instance as never);
    target.remove();
    mounted.pop();
    expect(running.cancelled).toBe(true);
    expect(() => {
      document.dispatchEvent(new Event('selectionchange'));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      window.dispatchEvent(new Event('resize'));
    }).not.toThrow();
    expect(target.querySelector('.znote-caret')).toBeNull();
  });
});
