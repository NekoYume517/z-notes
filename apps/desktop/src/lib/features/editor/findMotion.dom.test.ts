/**
 * Find / replace motion through the real mounted Editor:
 * flying caret (`.znote-find-caret`) WAAPI keyframes, rAF-eased scrolling of
 * the editor scroll host, first-appearance fade-in, no-match fade-out,
 * rapid-step cancellation, reduced motion, and cleanup on close.
 */
import { flushSync, mount, unmount } from './testEditor';

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () => [new DOMRect(0, 0, 0, 0)] as unknown as DOMRectList;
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
import { FIND_CARET_FLIGHT_MAX, FIND_CARET_FLIGHT_MIN, FIND_EASE } from './findMotion';

interface RecordedAnimation {
  el: HTMLElement;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  cancelled: boolean;
}

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  caret: HTMLElement;
  scroll: HTMLElement;
  destroy: () => void;
}

const originals = {
  animate: HTMLElement.prototype.animate,
  raf: window.requestAnimationFrame,
  caf: window.cancelAnimationFrame,
  matchMedia: window.matchMedia,
  coords: EditorView.prototype.coordsAtPos,
};

function installAnimateStub(): RecordedAnimation[] {
  const animations: RecordedAnimation[] = [];
  (HTMLElement.prototype as unknown as { animate: unknown }).animate = function animate(
    this: HTMLElement,
    keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ): Animation {
    const record: RecordedAnimation = {
      el: this,
      keyframes: Array.isArray(keyframes) ? (keyframes as Keyframe[]) : [],
      options: typeof options === 'number' ? { duration: options } : (options ?? {}),
      cancelled: false,
    };
    animations.push(record);
    return {
      cancel: () => {
        record.cancelled = true;
      },
      addEventListener: () => {},
    } as unknown as Animation;
  };
  return animations;
}

interface FrameHandle {
  id: number;
  callback: FrameRequestCallback;
}

function installFrameQueue(): { frames: Map<number, FrameHandle>; flush: (t: number) => void } {
  let next = 1;
  const frames = new Map<number, FrameHandle>();
  window.requestAnimationFrame = ((callback: FrameRequestCallback): number => {
    const id = next;
    next += 1;
    frames.set(id, { id, callback });
    return id;
  }) as typeof window.requestAnimationFrame;
  window.cancelAnimationFrame = ((id: number): void => {
    frames.delete(id);
  }) as typeof window.cancelAnimationFrame;
  return {
    frames,
    flush: (timestamp: number) => {
      const pending = [...frames.values()];
      frames.clear();
      for (const frame of pending) frame.callback(timestamp);
    },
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

const mounted: Harness[] = [];
let posSpy: { mockRestore(): void } | null = null;

function mountEditor(doc = makeDoc('hello world', 'one two', 'hello again')): Harness {
  // Mirror the shell: the editor lives inside a shared `.editor-scroll` host.
  const scroller = document.createElement('div');
  scroller.className = 'editor-scroll';
  const target = document.createElement('div');
  scroller.appendChild(target);
  document.body.appendChild(scroller);
  const instance = mount(Editor as never, {
    target,
    props: { initialDoc: doc } as never,
  });
  flushSync();
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  const caret = target.querySelector<HTMLElement>('.znote-find-caret');
  if (!surface || !caret) throw new Error('editor parts not mounted');
  const harness: Harness = {
    target,
    surface,
    caret,
    scroll: scroller,
    destroy: () => {
      unmount(instance);
      target.remove();
      scroller.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

/** Give the editor's scroll host real layout numbers in jsdom. */
function layoutScroll(h: Harness): HTMLElement {
  const host = h.scroll;
  let scrollTop = 0;
  Object.defineProperty(host, 'scrollTop', {
    get: () => scrollTop,
    set: (value: number) => {
      // Browsers clamp; jsdom does not (ProseMirror's own scrollRectIntoView
      // can push a negative value in a zero-layout environment).
      scrollTop = Math.max(0, value);
    },
    configurable: true,
  });
  Object.defineProperty(host, 'clientHeight', { value: 300, configurable: true });
  Object.defineProperty(host, 'scrollHeight', { value: 2000, configurable: true });
  host.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 50,
      right: 600,
      bottom: 350,
      width: 600,
      height: 300,
      x: 0,
      y: 50,
      toJSON: () => ({}),
    }) as DOMRect;
  return host;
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
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  flushSync(() => {
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/**
 * Stub ProseMirror's coordinate query so document position `pos` maps to a
 * predictable viewport rect. The doc runs `hello world / one two / hello again`:
 * the two "hello" matches sit at positions 1 and 19 (second paragraph holds
 * "one two", third "hello again").
 */
function stubCoords(h: Harness, scrollHost: HTMLElement): void {
  posSpy?.mockRestore();
  const root = h.target.querySelector<HTMLElement>('.znote-editor')!;
  // Root rect moves with the scroll offset like a real scrolling container.
  root.getBoundingClientRect = () =>
    ({
      left: 100,
      top: 80 - scrollHost.scrollTop,
      right: 700,
      bottom: 1000 - scrollHost.scrollTop,
      width: 600,
      height: 920,
      x: 100,
      y: 80 - scrollHost.scrollTop,
      toJSON: () => ({}),
    }) as DOMRect;
  posSpy = vi
    .spyOn(EditorView.prototype, 'coordsAtPos')
    .mockImplementation((pos: number) => {
      // Deterministic document layout: each character sits 50px below the
      // previous one, starting at 200px. Viewport top shifts with the scroll.
      const docTop = 200 + (Math.max(1, pos) - 1) * 50;
      const top = docTop - scrollHost.scrollTop;
      return { left: 140, top, bottom: top + 24, right: 180 };
    });
}

beforeEach(() => {
  // No real exit animations.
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
  while (mounted.length > 0) mounted.pop()?.destroy();
  posSpy?.mockRestore();
  posSpy = null;
  if (originals.animate === undefined) {
    delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
  } else {
    HTMLElement.prototype.animate = originals.animate;
  }
  window.requestAnimationFrame = originals.raf;
  window.cancelAnimationFrame = originals.caf;
  window.matchMedia = originals.matchMedia;
  EditorView.prototype.coordsAtPos = originals.coords;
});

describe('in-editor find motion', () => {
  it('glides the caret and eases the scroll host when stepping to the next match', () => {
    const animations = installAnimateStub();
    const queue = installFrameQueue();
    const h = mountEditor();
    const host = layoutScroll(h);
    stubCoords(h, host);
    h.surface.focus();
    pressKey(h.surface, 'f', { ctrlKey: true });
    const input = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    setInput(input, 'hello');
    // First appearance: fade-in, not a flight.
    const fade = animations.filter((entry) => entry.el === h.caret).at(-1);
    expect(fade).toBeDefined();
    expect(fade!.keyframes[0].opacity).toBe(0);
    expect(fade!.keyframes[1].opacity).toBe(1);
    expect(JSON.stringify(fade!.keyframes)).not.toContain('translate');

    animations.length = 0;
    queue.frames.clear();
    queue.flush(0);
    queue.flush(2000);
    // First match sits on the first screen with scrollTop 0: no scroll needed.
    expect(host.scrollTop).toBe(0);

    // Enter steps to the second match (pos 23, far below): caret flies down
    // and the scroll eases toward it.
    animations.length = 0;
    queue.frames.clear();
    pressKey(input, 'Enter');
    const flight = animations.find((entry) => entry.el === h.caret)!;
    expect(flight).toBeDefined();
    expect(flight.options.easing).toBe(FIND_EASE);
    expect(Number(flight.options.duration)).toBeGreaterThanOrEqual(FIND_CARET_FLIGHT_MIN);
    expect(Number(flight.options.duration)).toBeLessThanOrEqual(FIND_CARET_FLIGHT_MAX);
    const transform = String(flight.keyframes[0].transform);
    const start = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(transform);
    expect(start).not.toBeNull();
    expect(Number(start![2])).toBeLessThan(0);
    expect(String(flight.keyframes[1].transform)).toContain('translate(0px, 0px)');
    // The caret's persistent position is the new match; the flight is transform-only.
    expect(h.caret.style.opacity).toBe('1');
    expect(h.caret.style.top).toBe('1220px');
    expect(h.caret.style.left).toBe('40px');
    expect(h.caret.style.height).toBe('24px');

    // Scroll is rAF-eased over multiple frames, not an instant jump.
    expect(queue.frames.size).toBe(1);
    queue.flush(0);
    expect(host.scrollTop).toBe(0);
    queue.flush(40);
    const midway = host.scrollTop;
    expect(midway).toBeGreaterThan(0);
    const targetTop = 1300 - 50 - 300 / 3;
    expect(midway).toBeLessThan(targetTop);
    let t = 40;
    for (let i = 0; i < 10; i += 1) {
      t += 40;
      queue.flush(t);
    }
    expect(host.scrollTop).toBeCloseTo(targetTop, 1);
    expect(queue.frames.size).toBe(0);

    // Landing pulse on the new active highlight.
    const current = h.surface.querySelector<HTMLElement>('.znote-find-match-current')!;
    const pulse = animations.find((entry) => entry.el === current);
    expect(pulse).toBeDefined();
    expect(pulse!.keyframes).toEqual([{ opacity: 0.45 }, { opacity: 1 }]);
  });

  it('eases scroll and glides the caret while typing and deleting query characters', () => {
    const animations = installAnimateStub();
    const queue = installFrameQueue();
    const h = mountEditor();
    const host = layoutScroll(h);
    stubCoords(h, host);
    h.surface.focus();
    pressKey(h.surface, 'f', { ctrlKey: true });
    const input = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;

    // "on" matches only the middle paragraph (pos 14): first appearance fades in.
    setInput(input, 'on');
    expect(h.caret.style.opacity).toBe('1');
    const first = animations.filter((entry) => entry.el === h.caret).at(-1)!;
    expect(first.keyframes[0].opacity).toBe(0);
    expect(first.keyframes[1].opacity).toBe(1);
    queue.flush(0);
    queue.flush(2000);
    const settledTop = host.scrollTop;
    expect(settledTop).toBeCloseTo(850 - 50 - 100, 1);

    // Typing "e" keeps the same first match (pos 14): the caret stays put and
    // no flight is started.
    animations.length = 0;
    queue.frames.clear();
    setInput(input, 'one');
    expect(
      animations.filter(
        (entry) =>
          entry.el === h.caret && String(entry.keyframes[0]?.transform ?? '').includes('translate'),
      ),
    ).toHaveLength(0);

    // Replacing the query with "hello" resets the active match to the first
    // paragraph: the caret flies up and the scroll eases back toward the top.
    animations.length = 0;
    queue.frames.clear();
    setInput(input, 'hello');
    const upFlight = animations.find(
      (entry) =>
        entry.el === h.caret && String(entry.keyframes[0]?.transform ?? '').includes('translate'),
    )!;
    expect(upFlight).toBeDefined();
    expect(String(upFlight.keyframes[0].transform)).toContain('translate(');
    expect(String(upFlight.keyframes[1].transform)).toContain('translate(0px, 0px)');
    expect(queue.frames.size).toBe(1);
    queue.flush(0);
    queue.flush(60);
    const backMidway = host.scrollTop;
    expect(backMidway).toBeLessThan(settledTop);
    expect(backMidway).toBeGreaterThan(0);
    queue.flush(2000);
    const topRest = host.scrollTop;
    expect(topRest).toBeCloseTo(50, 1);

    // Typing " again" moves the active match deep into the last paragraph:
    // the caret flies down and the scroll eases down again.
    animations.length = 0;
    queue.frames.clear();
    setInput(input, 'hello again');
    const downFlight = animations.find(
      (entry) =>
        entry.el === h.caret && String(entry.keyframes[0]?.transform ?? '').includes('translate'),
    )!;
    expect(downFlight).toBeDefined();
    expect(String(downFlight.keyframes[0].transform)).toContain('translate(');
    expect(queue.frames.size).toBe(1);
    queue.flush(0);
    queue.flush(60);
    const deeper = host.scrollTop;
    expect(deeper).toBeGreaterThan(topRest);
    queue.flush(2000);
    const bottomTop = host.scrollTop;
    expect(bottomTop).toBeCloseTo(1300 - 50 - 100, 1);
    expect(bottomTop).toBeGreaterThan(deeper);

    // Deleting the whole query: no matches, the caret fades out, and any
    // pending scroll for the old target is cancelled.
    animations.length = 0;
    setInput(input, '');
    expect(h.caret.style.opacity).toBe('0');
    const fade = animations.filter((entry) => entry.el === h.caret).at(-1)!;
    expect(fade.keyframes).toEqual([{ opacity: 1 }, { opacity: 0 }]);
    expect(queue.frames.size).toBe(0);

    // Becoming a match again: fade-in, not a flight from the old place.
    animations.length = 0;
    setInput(input, 'one');
    const fadeIn = animations.filter((entry) => entry.el === h.caret).at(-1)!;
    expect(fadeIn.keyframes[0].opacity).toBe(0);
    expect(JSON.stringify(fadeIn.keyframes)).not.toContain('translate');
  });

  it('cancels a running flight and scroll loop on rapid stepping and keeps only the last target', () => {
    const animations = installAnimateStub();
    const queue = installFrameQueue();
    const h = mountEditor();
    const host = layoutScroll(h);
    stubCoords(h, host);
    h.surface.focus();
    pressKey(h.surface, 'f', { ctrlKey: true });
    const input = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    setInput(input, 'hello');
    animations.length = 0;
    queue.frames.clear();

    pressKey(input, 'Enter');
    const firstFlight = animations.filter((entry) => entry.el === h.caret).at(-1)!;
    const firstFrameHandle = [...queue.frames.keys()][0];
    expect(firstFrameHandle).toBeDefined();
    // Zero-length scroll frames cannot be observed once flushed; instead step
    // again *before* the first frame runs and confirm it was replaced.
    pressKey(input, 'Enter');
    expect(firstFlight.cancelled).toBe(true);
    // The wrapped-around first match sits on the first screen at the current
    // scrollTop, so no new scroll loop starts and the old one was cancelled.
    expect(queue.frames.size).toBe(0);
    const flights = animations.filter((entry) => entry.el === h.caret);
    expect(flights.length).toBeGreaterThanOrEqual(2);
    expect(flights.at(-1)!.cancelled).toBe(false);
    // The second step (wrap back to the first match) targets the first match.
    expect(h.caret.style.top).toBe('120px');
    expect(() => {
      queue.flush(0);
      queue.flush(2000);
    }).not.toThrow();
  });

  it('does not animate under prefers-reduced-motion and lands statically on the match', () => {
    const animations = installAnimateStub();
    const queue = installFrameQueue();
    installReducedMotion();
    const h = mountEditor();
    const host = layoutScroll(h);
    stubCoords(h, host);
    h.surface.focus();
    pressKey(h.surface, 'f', { ctrlKey: true });
    const input = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    setInput(input, 'hello');
    pressKey(input, 'Enter');
    expect(animations).toHaveLength(0);
    expect(queue.frames.size).toBe(0);
    // Scroll jumped straight to the bottom match's resting spot.
    expect(host.scrollTop).toBeCloseTo(1300 - 50 - 300 / 3, 0);
    expect(h.caret.style.opacity).toBe('1');
    expect(h.caret.style.top).toBe('1220px');
    expect(h.caret.style.left).toBe('40px');

    setInput(input, 'zzz');
    expect(animations).toHaveLength(0);
    expect(h.caret.style.opacity).toBe('0');
  });

  it('clears the caret and cancels pending scroll when the bar closes', () => {
    const animations = installAnimateStub();
    const queue = installFrameQueue();
    const h = mountEditor();
    const host = layoutScroll(h);
    stubCoords(h, host);
    h.surface.focus();
    pressKey(h.surface, 'f', { ctrlKey: true });
    const input = h.target.querySelector<HTMLInputElement>('.znote-find-input')!;
    setInput(input, 'hello');
    animations.length = 0;
    pressKey(input, 'Enter');
    queue.flush(0);
    expect(queue.frames.size).toBe(1);
    const flight = animations.filter((entry) => entry.el === h.caret).at(-1)!;
    expect(flight).toBeDefined();

    pressKey(input, 'Escape');
    expect(h.target.querySelector('.znote-find-bar')).toBeNull();
    expect(h.caret.style.opacity).toBe('0');
    expect(flight.cancelled).toBe(true);
    expect(queue.frames.size).toBe(0);
    // No late frame keeps scrolling after the bar is gone.
    const frozen = host.scrollTop;
    queue.flush(4000);
    expect(host.scrollTop).toBe(frozen);
  });
});
