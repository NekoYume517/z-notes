import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

import { findEase } from './findMotion';
import { editorSchema } from './schema';
import {
  TYPE_CARET_DURATION_MAX,
  TYPE_CARET_DURATION_MIN,
  TYPE_CARET_EASE,
  TYPE_CARET_FADE_IN_DURATION,
  createTypeCaretController,
  sameCaretPoint,
  typeCaretDuration,
  typeCaretFadeInKeyframes,
  typeCaretKeyframes,
  type TypeCaretPoint,
} from './typeMotion';

interface RecordedAnimation {
  el: HTMLElement;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  cancelled: boolean;
  finish: () => void;
}

function paragraph(text: string) {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function stateWithSelection(from: number, to = from): EditorState {
  const doc = editorSchema.node('doc', null, [
    paragraph('abcdefghijklmnopqrstuvwxyz'),
    paragraph('0123456789'),
    paragraph('ABCDEFGHIJKLMNOPQRSTUVWXYZ'),
    paragraph('abcdefghijklmnopqrstuvwxyz'),
  ]);
  const base = EditorState.create({ schema: editorSchema, doc });
  const limit = base.doc.content.size;
  const anchor = Math.max(1, Math.min(limit - 1, from));
  const head = Math.max(1, Math.min(limit - 1, to));
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, anchor, head)));
}

function makeHarness(options: {
  selection: EditorState['selection'];
  reduced?: boolean;
  animateUnavailable?: boolean;
  shouldShow?: boolean;
}) {
  const dom = document.createElement('div');
  dom.setAttribute('contenteditable', 'true');
  document.body.appendChild(dom);
  const root = document.createElement('div');
  const caret = document.createElement('div');
  caret.className = 'znote-caret';
  root.appendChild(caret);

  const animations: RecordedAnimation[] = [];
  let nowValue = 0;
  const state = { selection: options.selection, doc: options.selection.$from.doc };
  const view = {
    dom,
    state,
    hasFocus: () => true,
    coordsAtPos: () => ({ left: 0, top: 0, bottom: 20, right: 0 }),
  } as unknown as EditorView;

  // Deterministic layout: each document position sits on its own row.
  const measure = (_v: EditorView, pos: number): TypeCaretPoint | null => ({
    left: 40 + (pos % 7) * 8,
    top: 100 + pos * 10,
    height: 24,
  });

  let visibleFlag = false;
  const changes: boolean[] = [];
  const controller = createTypeCaretController({
    getView: () => view,
    getRootEl: () => root,
    getCaretEl: () => caret,
    shouldShow: () => options.shouldShow !== false,
    onVisibilityChange: (visible) => {
      visibleFlag = visible;
      changes.push(visible);
    },
    deps: {
      animate: options.animateUnavailable
        ? () => null
        : (el, keyframes, timing) => {
            const listeners: Array<() => void> = [];
            const record: RecordedAnimation = {
              el,
              keyframes: keyframes.map((frame) => ({ ...frame })),
              options: { ...timing },
              cancelled: false,
              finish: () => listeners.forEach((listener) => listener()),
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
            };
          },
      now: () => nowValue,
      reduced: () => options.reduced === true,
      measure,
    },
  });

  return {
    dom,
    root,
    caret,
    view,
    state,
    animations,
    changes,
    controller,
    visible: () => visibleFlag,
    advanceNow: (delta: number) => {
      nowValue += delta;
    },
    cleanup: () => {
      controller.destroy();
      dom.remove();
      root.remove();
    },
  };
}

const here = dirname(fileURLToPath(import.meta.url));
const mounted: Array<() => void> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.();
  vi.restoreAllMocks();
});

describe('typeMotion pure helpers', () => {
  it('scales caret duration with distance inside 120–300ms', () => {
    expect(typeCaretDuration(0)).toBe(TYPE_CARET_DURATION_MIN);
    expect(typeCaretDuration(Number.NaN)).toBe(TYPE_CARET_DURATION_MIN);
    expect(typeCaretDuration(-50)).toBe(typeCaretDuration(50));
    expect(typeCaretDuration(20)).toBeGreaterThan(TYPE_CARET_DURATION_MIN);
    expect(typeCaretDuration(20)).toBeLessThan(TYPE_CARET_DURATION_MAX);
    expect(typeCaretDuration(99999)).toBe(TYPE_CARET_DURATION_MAX);
    for (let d = 0; d <= 1000; d += 25) {
      expect(typeCaretDuration(d)).toBeGreaterThanOrEqual(TYPE_CARET_DURATION_MIN);
      expect(typeCaretDuration(d)).toBeLessThanOrEqual(TYPE_CARET_DURATION_MAX);
    }
  });

  it('compares caret points within sub-pixel tolerance', () => {
    const a: TypeCaretPoint = { left: 10, top: 20, height: 24 };
    expect(sameCaretPoint(a, { left: 10.2, top: 20.1, height: 24 })).toBe(true);
    expect(sameCaretPoint(a, { left: 12, top: 20, height: 24 })).toBe(false);
    expect(sameCaretPoint(a, { left: 10, top: 20, height: 28 })).toBe(false);
  });

  it('builds flight keyframes from the old position to the new one with a slight settle', () => {
    const from: TypeCaretPoint = { left: 100, top: 200, height: 20 };
    const to: TypeCaretPoint = { left: 130, top: 260, height: 24 };
    const frames = typeCaretKeyframes(from, to);
    expect(frames).toHaveLength(3);
    expect(frames[0].offset).toBe(0);
    expect(String(frames[0].transform)).toContain('translate(-30px, -60px)');
    expect(String(frames[0].transform)).toContain('scaleY(0.833');
    expect(String(frames[1].transform)).toContain('translate(0px, 0px)');
    expect(String(frames[1].transform)).toContain('scaleY(1.05)');
    expect(frames[2].offset).toBe(1);
    expect(frames[2].transform).toBe('translate(0px, 0px) scaleY(1)');
    // A same-line hop only translates horizontally.
    const hop = typeCaretKeyframes({ left: 10, top: 40, height: 24 }, { left: 18, top: 40, height: 24 });
    expect(String(hop[0].transform)).toContain('translate(-8px, 0px)');
    expect(String(hop[0].transform)).toContain('scaleY(1)');
  });

  it('builds fade-in keyframes without any translate', () => {
    const frames = typeCaretFadeInKeyframes();
    expect(frames).toHaveLength(2);
    expect(frames[0].opacity).toBe(0);
    expect(frames[1].opacity).toBe(1);
    expect(JSON.stringify(frames)).not.toContain('translate');
    expect(TYPE_CARET_FADE_IN_DURATION).toBeGreaterThanOrEqual(120);
    expect(TYPE_CARET_FADE_IN_DURATION).toBeLessThanOrEqual(160);
  });
});

describe('typeMotion controller', () => {
  it('fades in on first appearance, glides on moves and pauses blink while moving', () => {
    const s = makeHarness({ selection: stateWithSelection(2).selection });
    mounted.push(s.cleanup);
    s.controller.sync();
    expect(s.visible()).toBe(true);
    expect(s.caret.classList.contains('is-visible')).toBe(true);
    expect(s.caret.classList.contains('is-moving')).toBe(true);
    expect(s.caret.style.left).toBe('56px');
    expect(s.caret.style.top).toBe('120px');
    expect(s.caret.style.height).toBe('24px');
    const fade = s.animations.at(-1)!;
    expect(fade.el).toBe(s.caret);
    expect(fade.options.duration).toBe(TYPE_CARET_FADE_IN_DURATION);
    expect(fade.keyframes[0].opacity).toBe(0);
    expect(JSON.stringify(fade.keyframes)).not.toContain('translate');

    // Landing ends the movement (blink resumes).
    fade.finish();
    expect(s.caret.classList.contains('is-visible')).toBe(true);
    expect(s.caret.classList.contains('is-moving')).toBe(false);

    // Moving the caret glides with the project curve and an adaptive duration.
    s.animations.length = 0;
    s.state.selection = stateWithSelection(10).selection;
    s.controller.sync();
    const glide = s.animations.at(-1)!;
    expect(glide.el).toBe(s.caret);
    expect(glide.options.easing).toBe(TYPE_CARET_EASE);
    expect(TYPE_CARET_EASE).toBe('cubic-bezier(0.16, 1, 0.3, 1)');
    expect(Number(glide.options.duration)).toBeGreaterThanOrEqual(TYPE_CARET_DURATION_MIN);
    expect(Number(glide.options.duration)).toBeLessThanOrEqual(TYPE_CARET_DURATION_MAX);
    expect(String(glide.keyframes[0].transform)).toContain('translate(');
    expect(String(glide.keyframes[0].transform)).not.toContain('translate(0px, 0px)');
    expect(glide.keyframes.at(-1)!.transform).toBe('translate(0px, 0px) scaleY(1)');
    expect(s.caret.classList.contains('is-moving')).toBe(true);
    // Persistent placement is the new position; motion is transform-only.
    expect(s.caret.style.top).toBe('200px');
    glide.finish();
    expect(s.caret.classList.contains('is-moving')).toBe(false);

    // Syncing the same selection again does nothing.
    s.animations.length = 0;
    s.controller.sync();
    expect(s.animations).toHaveLength(0);
  });

  it('lands long jumps within the 300ms cap and short hops near the 120ms floor', () => {
    const s = makeHarness({ selection: stateWithSelection(2).selection });
    mounted.push(s.cleanup);
    s.controller.sync();
    s.animations.at(-1)!.finish();

    // Short hop: +8px horizontally only (left wraps every 7 positions).
    s.animations.length = 0;
    s.state.selection = stateWithSelection(1).selection;
    s.controller.sync();
    const shortHop = Number(s.animations.at(-1)!.options.duration);
    expect(shortHop).toBeGreaterThanOrEqual(120);
    expect(shortHop).toBeLessThan(160);
    s.animations.at(-1)!.finish();

    // Long jump to a far position.
    s.animations.length = 0;
    s.state.selection = stateWithSelection(85).selection;
    s.controller.sync();
    const longJump = Number(s.animations.at(-1)!.options.duration);
    expect(longJump).toBeGreaterThan(shortHop);
    expect(longJump).toBeLessThanOrEqual(TYPE_CARET_DURATION_MAX);
  });

  it('rapid moves cancel the old animation and continue from the currently drawn point', () => {
    const s = makeHarness({ selection: stateWithSelection(2).selection });
    mounted.push(s.cleanup);
    s.controller.sync();
    s.animations.at(-1)!.finish();

    // First glide: pos 2 → pos 12.
    s.animations.length = 0;
    s.state.selection = stateWithSelection(12).selection;
    s.controller.sync();
    const first = s.animations.at(-1)!;
    const duration = Number(first.options.duration);
    // Advance to a quarter of the flight: ease-out draws the caret far along.
    s.advanceNow(duration * 0.25);
    const startTop = 100 + 2 * 10;
    const endTop = 100 + 12 * 10;
    const eased = findEase(0.25);
    const drawnTop = startTop + (endTop - startTop) * eased;

    // Interrupt toward pos 20 before the first animation completes.
    s.animations.length = 0;
    s.state.selection = stateWithSelection(20).selection;
    s.controller.sync();
    expect(first.cancelled).toBe(true);
    const next = s.animations.filter((entry) => entry.el === s.caret);
    expect(next).toHaveLength(1);
    const match = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(
      String(next[0].keyframes[0].transform),
    )!;
    expect(match).not.toBeNull();
    // Starting from the previous *target* (pos 12, top 220) would have given
    // 220 - 300 = -80; continuing from the drawn point (above the target,
    // still arriving) gives a larger negative offset.
    expect(Number(match[2])).toBeCloseTo(drawnTop - (100 + 20 * 10), 0);
    expect(Number(match[2])).toBeLessThan(12 - 20);
    expect(s.caret.style.top).toBe('300px');
    expect(next[0].cancelled).toBe(false);
  });

  it('hides for non-empty selections and restores on collapsed selection', () => {
    const handle = makeHarness({ selection: stateWithSelection(3).selection });
    mounted.push(handle.cleanup);
    handle.controller.sync();
    expect(handle.visible()).toBe(true);
    // Non-empty selection: overlay hides and native selection shows.
    handle.state.selection = stateWithSelection(3, 8).selection;
    handle.controller.sync();
    expect(handle.visible()).toBe(false);
    expect(handle.caret.classList.contains('is-visible')).toBe(false);
    expect(handle.changes).toEqual([true, false]);
    // Collapsed again: fades in at the new caret point.
    handle.animations.length = 0;
    handle.state.selection = stateWithSelection(6).selection;
    handle.controller.sync();
    expect(handle.visible()).toBe(true);
    expect(handle.animations.at(-1)!.keyframes[0].opacity).toBe(0);
    expect(JSON.stringify(handle.animations.at(-1)!.keyframes)).not.toContain('translate');
  });

  it('hides when shouldShow is false and when layout is unavailable', () => {
    const hidden = makeHarness({ selection: stateWithSelection(2).selection, shouldShow: false });
    mounted.push(hidden.cleanup);
    hidden.controller.sync();
    expect(hidden.visible()).toBe(false);
    expect(hidden.animations).toHaveLength(0);

    const dom = document.createElement('div');
    const root = document.createElement('div');
    const caret = document.createElement('div');
    const animations: RecordedAnimation[] = [];
    const selection = stateWithSelection(2).selection;
    const view = {
      dom,
      state: { selection },
      hasFocus: () => true,
    } as unknown as EditorView;
    const controller = createTypeCaretController({
      getView: () => view,
      getRootEl: () => root,
      getCaretEl: () => caret,
      shouldShow: () => true,
      deps: {
        animate: (el, keyframes, options) => {
          animations.push({ el, keyframes, options, cancelled: false, finish: () => {} });
          return null;
        },
        measure: () => null,
      },
    });
    mounted.push(() => controller.destroy());
    expect(() => controller.sync()).not.toThrow();
    expect(caret.classList.contains('is-visible')).toBe(false);
    expect(animations).toHaveLength(0);
  });

  it('lands statically without WAAPI under reduced motion', () => {
    const s = makeHarness({ selection: stateWithSelection(2).selection, reduced: true });
    mounted.push(s.cleanup);
    s.controller.sync();
    expect(s.visible()).toBe(true);
    expect(s.animations).toHaveLength(0);
    expect(s.caret.style.top).toBe('120px');
    expect(s.caret.classList.contains('is-visible')).toBe(true);
    expect(s.caret.classList.contains('is-moving')).toBe(false);

    // Next move also skips animation and lands directly.
    s.state.selection = stateWithSelection(30).selection;
    s.controller.sync();
    expect(s.animations).toHaveLength(0);
    expect(s.caret.style.top).toBe('400px');
    expect(s.caret.classList.contains('is-moving')).toBe(false);
  });

  it('degrades safely when Element.animate is unavailable', () => {
    const s = makeHarness({ selection: stateWithSelection(2).selection, animateUnavailable: true });
    mounted.push(s.cleanup);
    expect(() => s.controller.sync()).not.toThrow();
    expect(s.visible()).toBe(true);
    expect(s.caret.classList.contains('is-visible')).toBe(true);
    expect(s.caret.classList.contains('is-moving')).toBe(false);
    s.state.selection = stateWithSelection(9).selection;
    expect(() => s.controller.sync()).not.toThrow();
    expect(s.caret.style.top).toBe('190px');
    expect(s.caret.classList.contains('is-moving')).toBe(false);
  });

  it('hides on reset, cancels motion and clears timers on destroy', () => {
    const s = makeHarness({ selection: stateWithSelection(2).selection });
    mounted.push(s.cleanup);
    s.controller.sync();
    s.animations.at(-1)!.finish();
    s.animations.length = 0;
    s.state.selection = stateWithSelection(15).selection;
    s.controller.sync();
    const running = s.animations.at(-1)!;
    s.controller.destroy();
    expect(running.cancelled).toBe(true);
    expect(s.caret.classList.contains('is-visible')).toBe(false);
    expect(s.caret.classList.contains('is-moving')).toBe(false);
    expect(s.visible()).toBe(false);
    // After destroy the controller is inert.
    s.animations.length = 0;
    s.controller.sync();
    expect(s.visible()).toBe(false);
    expect(s.animations).toHaveLength(0);
  });

  it('re-fades at a corrected target when a click follows a focus while fading in', () => {
    const s = makeHarness({ selection: stateWithSelection(2).selection });
    mounted.push(s.cleanup);
    s.controller.sync();
    const fade = s.animations.at(-1)!;
    expect(JSON.stringify(fade.keyframes)).not.toContain('translate');
    // The caret lands on another position while the fade is still running.
    s.state.selection = stateWithSelection(40).selection;
    s.controller.sync();
    expect(fade.cancelled).toBe(true);
    const next = s.animations.at(-1)!;
    expect(next.keyframes[0].opacity).toBe(0);
    expect(JSON.stringify(next.keyframes)).not.toContain('translate');
    expect(s.caret.style.top).toBe('500px');
  });

  it('responds to selectionchange / keyup / mouseup DOM events', () => {
    const s = makeHarness({ selection: stateWithSelection(2).selection });
    mounted.push(s.cleanup);
    s.controller.sync();
    s.animations.at(-1)!.finish();
    s.animations.length = 0;
    s.state.selection = stateWithSelection(12).selection;
    s.dom.ownerDocument.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight' }));
    expect(s.animations.length).toBeGreaterThan(0);
    s.animations.at(-1)!.finish();
    s.animations.length = 0;
    s.state.selection = stateWithSelection(20).selection;
    s.dom.ownerDocument.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    expect(s.animations.length).toBeGreaterThan(0);
    s.animations.at(-1)!.finish();
    s.animations.length = 0;
    s.state.selection = stateWithSelection(20).selection;
    s.dom.ownerDocument.dispatchEvent(new Event('selectionchange'));
    expect(s.animations.length).toBe(0);
  });
});

describe('typeMotion CSS contract', () => {
  it('hides the native caret only while the overlay is visible and layers below remote cursors', () => {
    const css = readFileSync(resolve(here, 'Editor.css'), 'utf8');
    expect(css).toMatch(/\.znote-editor\.show-type-caret\s+\.znote-surface\s*\{[^}]*caret-color:\s*transparent/);
    const caretRule = /\.znote-caret\s*\{([^}]*)\}/.exec(css);
    expect(caretRule).not.toBeNull();
    expect(caretRule![1]).toContain('pointer-events: none');
    expect(caretRule![1]).toContain('position: absolute');
    const z = /z-index:\s*(\d+)/.exec(caretRule![1]);
    expect(z).not.toBeNull();
    expect(Number(z![1])).toBeGreaterThan(0);
    expect(Number(z![1])).toBeLessThan(20); // below .znote-collab
    expect(css).toContain('var(--color-accent)');
    // Finite blink session: only `.is-blinking` animates (10 iterations of
    // 1 s, removed by JS after ~10 s) and the resting caret stays solid.
    expect(css).toMatch(/\.znote-caret\.is-visible\s*\{[^}]*opacity:\s*1/);
    expect(css).toMatch(/\.znote-caret\.is-visible\.is-blinking\s*\{[^}]*animation:\s*znote-caret-blink\s+1s\s+steps\(1,\s*end\)\s+10/);
    expect(css).toMatch(/@keyframes\s+znote-caret-blink/);
    // Reduced motion keeps the same steady solid caret and disables blink.
    const reduce = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduce).toMatch(/\.znote-caret\.is-visible\.is-blinking\s*\{[^}]*opacity:\s*1[^}]*animation:\s*none/);
  });
});

describe('typeMotion finite caret blink', () => {
  it('blinks for ten seconds after showing, then rests solid', () => {
    vi.useFakeTimers();
    try {
      const s = makeHarness({ selection: stateWithSelection(3).selection, animateUnavailable: true });
      s.controller.sync();
      expect(s.caret.classList.contains('is-visible')).toBe(true);
      expect(s.caret.classList.contains('is-blinking')).toBe(true);
      vi.advanceTimersByTime(9_999);
      expect(s.caret.classList.contains('is-blinking')).toBe(true);
      vi.advanceTimersByTime(1);
      expect(s.caret.classList.contains('is-blinking')).toBe(false);
      expect(s.caret.classList.contains('is-visible')).toBe(true);
      s.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it('restarts the blink session on cursor moves and never blinks under reduced motion', () => {
    vi.useFakeTimers();
    try {
      const s = makeHarness({ selection: stateWithSelection(3).selection, animateUnavailable: true });
      s.controller.sync();
      vi.advanceTimersByTime(6_000);
      s.state.selection = stateWithSelection(8).selection;
      s.controller.sync();
      vi.advanceTimersByTime(6_000);
      expect(s.caret.classList.contains('is-blinking')).toBe(true);
      vi.advanceTimersByTime(4_000);
      expect(s.caret.classList.contains('is-blinking')).toBe(false);
      s.cleanup();

      const reduced = makeHarness({
        selection: stateWithSelection(3).selection,
        animateUnavailable: true,
        reduced: true,
      });
      reduced.controller.sync();
      expect(reduced.caret.classList.contains('is-blinking')).toBe(false);
      expect(reduced.caret.classList.contains('is-visible')).toBe(true);
      reduced.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });
});
