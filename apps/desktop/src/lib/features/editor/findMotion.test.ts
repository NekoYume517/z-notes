import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditorView } from 'prosemirror-view';

import {
  FIND_CARET_FADE_IN_DURATION,
  FIND_CARET_FADE_OUT_DURATION,
  FIND_CARET_FLIGHT_MAX,
  FIND_CARET_FLIGHT_MIN,
  FIND_EASE,
  FIND_PULSE_DURATION,
  FIND_SCROLL_DURATION_MAX,
  FIND_SCROLL_DURATION_MIN,
  caretPointFromCoords,
  createFindMotionController,
  findCaretFlightDuration,
  findEase,
  findScrollDuration,
  findScrollPlan,
  interpolateCaretPoint,
  type FindCaretPoint,
  type FindMotionDeps,
} from './findMotion';

interface RecordedAnimation {
  el: HTMLElement;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  cancelled: boolean;
}

interface Frame {
  handle: number;
  callback: FrameRequestCallback;
}

function frameQueue() {
  let next = 1;
  const frames = new Map<number, Frame>();
  const requestFrame = (callback: FrameRequestCallback): number => {
    const handle = next;
    next += 1;
    frames.set(handle, { handle, callback });
    return handle;
  };
  const cancelFrame = (handle: number): void => {
    frames.delete(handle);
  };
  const flush = (timestamp: number): void => {
    const pending = [...frames.values()];
    frames.clear();
    for (const frame of pending) frame.callback(timestamp);
  };
  return { frames, requestFrame, cancelFrame, flush };
}

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function setup(overrides: Partial<FindMotionDeps> = {}) {
  const animations: RecordedAnimation[] = [];
  const queue = frameQueue();
  let nowValue = 0;
  const host = document.createElement('div');
  const root = document.createElement('div');
  const caret = document.createElement('div');
  root.appendChild(caret);
  document.body.appendChild(root);
  let scrollTopValue = 0;
  Object.defineProperty(host, 'scrollTop', {
    get: () => scrollTopValue,
    set: (value: number) => {
      scrollTopValue = value;
    },
    configurable: true,
  });
  Object.defineProperty(host, 'clientHeight', { value: 400, configurable: true });
  Object.defineProperty(host, 'scrollHeight', { value: 2000, configurable: true });
  host.getBoundingClientRect = () => rect(0, 60, 600, 400);

  const positions = new Map<number, number>();
  // Viewport coords shift with the scroll offset, like the real editor.
  const view = {
    dom: host,
    coordsAtPos: (pos: number) => {
      const top = 100 + (positions.get(pos) ?? pos * 10) - scrollTopValue;
      return { left: 100, top, bottom: top + 20, right: 110 };
    },
  } as unknown as EditorView;

  const controller = createFindMotionController({
    getView: () => view,
    getRootEl: () => root,
    getCaretEl: () => caret,
    getScrollHost: () => host,
    deps: {
      animate: (el, keyframes, options) => {
        const record: RecordedAnimation = {
          el,
          keyframes: keyframes.map((frame) => ({ ...frame })),
          options: { ...options },
          cancelled: false,
        };
        animations.push(record);
        return {
          cancel: () => {
            record.cancelled = true;
          },
          addEventListener: () => {},
        };
      },
      requestFrame: queue.requestFrame,
      cancelFrame: queue.cancelFrame,
      now: () => nowValue,
      reduced: () => false,
      measure: (v, pos, rootEl) => {
        const coords = v.coordsAtPos(pos);
        const r = (rootEl ?? host).getBoundingClientRect();
        return caretPointFromCoords(coords, r);
      },
      ...overrides,
    },
  });
  root.getBoundingClientRect = () => rect(0, 60 - scrollTopValue, 600, 1000);

  return {
    animations,
    queue,
    host,
    root,
    caret,
    view,
    controller,
    positions,
    advanceNow: (delta: number) => {
      nowValue += delta;
    },
    scrollTop: () => scrollTopValue,
    setScrollTop: (value: number) => {
      scrollTopValue = value;
    },
    cleanup: () => {
      controller.destroy();
      root.remove();
    },
  };
}

const mounted: Array<() => void> = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.();
});

describe('findMotion pure helpers', () => {
  it('evaluates the strong ease-out curve with exact endpoints and monotonic growth', () => {
    expect(FIND_EASE).toBe('cubic-bezier(0.16, 1, 0.3, 1)');
    expect(findEase(0)).toBe(0);
    expect(findEase(1)).toBe(1);
    expect(findEase(-1)).toBe(0);
    expect(findEase(2)).toBe(1);
    expect(findEase(Number.NaN)).toBe(0);
    let previous = 0;
    for (let step = 1; step <= 20; step += 1) {
      const value = findEase(step / 20);
      expect(value).toBeGreaterThanOrEqual(previous);
      expect(value).toBeLessThanOrEqual(1);
      previous = value;
    }
    // Strong ease-out front-loads progress: a quarter of the time covers far
    // more than a quarter of the distance.
    expect(findEase(0.25)).toBeGreaterThan(0.6);
    expect(findEase(0.5)).toBeGreaterThan(0.85);
    // The curve is symmetric around the middle of the y-axis.
    expect(findEase(0.5) + findEase(0.5)).toBeCloseTo(findEase(0.5) * 2, 6);
  });

  it('scales and caps scroll and caret durations', () => {
    expect(findScrollDuration(0)).toBe(FIND_SCROLL_DURATION_MIN);
    expect(findScrollDuration(100)).toBeGreaterThan(FIND_SCROLL_DURATION_MIN);
    expect(findScrollDuration(99999)).toBe(FIND_SCROLL_DURATION_MAX);
    expect(findScrollDuration(Number.NaN)).toBe(FIND_SCROLL_DURATION_MIN);
    expect(findCaretFlightDuration(0)).toBe(FIND_CARET_FLIGHT_MIN);
    expect(findCaretFlightDuration(99999)).toBe(FIND_CARET_FLIGHT_MAX);
    expect(findCaretFlightDuration(-50)).toBe(findCaretFlightDuration(50));
  });

  it('plans scroll targets with the third-of-viewport margin and clamps to the scroll range', () => {
    // A match already on the first screen needs no scrolling.
    expect(
      findScrollPlan({ matchTop: 120, hostTop: 60, scrollTop: 0, viewportHeight: 400 }),
    ).toBeNull();
    // Below the fold: leaves a third of the viewport above the match.
    const plan = findScrollPlan({ matchTop: 1060, hostTop: 60, scrollTop: 0, viewportHeight: 400 });
    expect(plan).not.toBeNull();
    expect(plan!.target).toBeCloseTo(1060 - 60 - 400 / 3, 6);
    expect(plan!.duration).toBeGreaterThanOrEqual(FIND_SCROLL_DURATION_MIN);
    expect(plan!.duration).toBeLessThanOrEqual(FIND_SCROLL_DURATION_MAX);
    // Clamped to the bottom of the scroll range.
    const clamped = findScrollPlan({
      matchTop: 1060,
      hostTop: 60,
      scrollTop: 0,
      viewportHeight: 400,
      maxScroll: 300,
    });
    expect(clamped?.target).toBe(300);
    // Match already exactly at the resting spot (a third below the top): no animation.
    expect(
      findScrollPlan({ matchTop: 60 + 400 / 3, hostTop: 60, scrollTop: 1000, viewportHeight: 400 }),
    ).toBeNull();
    // No layout (jsdom): no plan instead of throwing.
    expect(
      findScrollPlan({ matchTop: 1060, hostTop: 60, scrollTop: 0, viewportHeight: 0 }),
    ).toBeNull();
    expect(
      findScrollPlan({ matchTop: Number.NaN, hostTop: 60, scrollTop: 0, viewportHeight: 400 }),
    ).toBeNull();
  });

  it('converts viewport coords to caret points in editor space and interpolates them', () => {
    expect(caretPointFromCoords({ left: 140, top: 200, bottom: 226 }, { left: 100, top: 60 })).toEqual({
      left: 40,
      top: 140,
      height: 26,
    });
    expect(caretPointFromCoords({ left: 10, top: 10, bottom: 10 }, { left: 0, top: 0 })).toBeNull();
    expect(
      caretPointFromCoords({ left: Number.NaN, top: 0, bottom: 10 }, { left: 0, top: 0 }),
    ).toBeNull();
    const from: FindCaretPoint = { left: 0, top: 0, height: 20 };
    const to: FindCaretPoint = { left: 100, top: 200, height: 40 };
    expect(interpolateCaretPoint(from, to, 0)).toEqual(from);
    expect(interpolateCaretPoint(from, to, 1)).toEqual(to);
    expect(interpolateCaretPoint(from, to, 0.5)).toEqual({ left: 50, top: 100, height: 30 });
    expect(interpolateCaretPoint(from, to, 2)).toEqual(to);
  });
});

describe('findMotion controller — reduced motion and core behaviours', () => {
  it('lands instantly without WAAPI when reduced motion is requested', () => {
    const s = setup({ reduced: () => true });
    mounted.push(s.cleanup);
    s.positions.set(10, 1200);
    const active = { from: 10, to: 14 };

    s.controller.notify({ active, scroll: true, pulse: true });

    // Scroll jumps straight to the target on the first notify, no frame queued.
    expect(s.queue.frames.size).toBe(0);
    expect(s.scrollTop()).toBeGreaterThan(0);
    // Caret is statically placed at the match, opacity 1, no WAAPI at all.
    expect(s.caret.style.opacity).toBe('1');
    expect(s.caret.style.top).toBe('1240px');
    expect(s.caret.style.left).toBe('100px');
    expect(s.caret.style.height).toBe('20px');
    expect(s.animations).toHaveLength(0);

    s.controller.notify({ active: null });
    expect(s.caret.style.opacity).toBe('0');
    expect(s.animations).toHaveLength(0);
  });

  it('fades in on first appearance, flies on changes, and fades out on no match', () => {
    const s = setup();
    mounted.push(s.cleanup);

    // First appearance: fade-in keyframes, no translate flight.
    s.controller.notify({ active: { from: 2, to: 6 }, scroll: false });
    const first = s.animations.at(-1)!;
    expect(first.el).toBe(s.caret);
    expect(first.options.duration).toBe(FIND_CARET_FADE_IN_DURATION);
    expect(first.options.easing).toBe(FIND_EASE);
    expect(first.keyframes[0].opacity).toBe(0);
    expect(first.keyframes[1].opacity).toBe(1);
    expect(JSON.stringify(first.keyframes)).not.toContain('translate');

    // Changing match: flight from the previous point to the new one.
    s.animations.length = 0;
    s.positions.set(2, 0);
    s.positions.set(40, 200);
    s.controller.notify({ active: { from: 40, to: 44 }, scroll: false });
    const flight = s.animations.find((entry) => entry.el === s.caret)!;
    expect(flight).toBeDefined();
    expect(String(flight.keyframes[0].transform)).toContain('translate(');
    // New point top = coords.top(300) - rootRect.top(60) = 240;
    // the caret first appeared at coords.top(120) - 60 = 60, so dy = 60 - 240 = -180.
    expect(String(flight.keyframes[0].transform)).toContain('translate(0px, -180px)');
    expect(String(flight.keyframes[1].transform)).toContain('translate(0px, 0px)');
    expect(flight.options.duration).toBeGreaterThanOrEqual(FIND_CARET_FLIGHT_MIN);
    expect(flight.options.duration).toBeLessThanOrEqual(FIND_CARET_FLIGHT_MAX);
    expect(flight.options.easing).toBe(FIND_EASE);
    expect(s.caret.style.top).toBe('240px');

    // No match: fades the caret out and hides it.
    s.animations.length = 0;
    s.controller.notify({ active: null });
    expect(s.caret.style.opacity).toBe('0');
    const fade = s.animations.at(-1)!;
    expect(fade.el).toBe(s.caret);
    expect(fade.options.duration).toBe(FIND_CARET_FADE_OUT_DURATION);
    expect(fade.keyframes).toEqual([{ opacity: 1 }, { opacity: 0 }]);

    // Coming back from no match fades in again, it does not fly from the old point.
    s.animations.length = 0;
    s.controller.notify({ active: { from: 80, to: 84 }, scroll: false });
    const again = s.animations.at(-1)!;
    expect(again.keyframes[0].opacity).toBe(0);
    expect(JSON.stringify(again.keyframes)).not.toContain('translate');
  });

  it('pulses the active highlight span with a light opacity pulse', () => {
    const s = setup();
    mounted.push(s.cleanup);
    const span = document.createElement('span');
    span.className = 'znote-find-match-current';
    s.root.appendChild(span);
    s.controller.notify({ active: { from: 2, to: 6 }, pulse: true });
    const pulse = s.animations.find((entry) => entry.el === span)!;
    expect(pulse).toBeDefined();
    expect(pulse.options.duration).toBe(FIND_PULSE_DURATION);
    expect(pulse.options.easing).toBe(FIND_EASE);
    expect(pulse.keyframes[0].opacity).toBe(0.45);
    expect(pulse.keyframes[1].opacity).toBe(1);
  });

  it('eases the scroll host over multiple frames and cancels a superseded loop', () => {
    const s = setup();
    mounted.push(s.cleanup);
    s.positions.set(50, 1000);
    s.positions.set(90, 1400);

    s.controller.notify({ active: { from: 50, to: 54 }, scroll: true });
    // First frame only starts the clock; the host has not jumped to the target.
    s.queue.flush(0);
    expect(s.scrollTop()).toBe(0);
    expect(s.queue.frames.size).toBe(1);
    s.queue.flush(60);
    const midway = s.scrollTop();
    expect(midway).toBeGreaterThan(0);
    expect(midway).toBeLessThan(900);
    // Only one scroll loop exists at any time.
    expect(s.queue.frames.size).toBe(1);

    // A new step cancels the old loop and starts from the real current offset.
    s.controller.notify({ active: { from: 90, to: 94 }, scroll: true });
    expect(s.queue.frames.size).toBe(1);
    let timestamp = 60;
    for (let i = 0; i < 12; i += 1) {
      s.queue.flush(timestamp);
      timestamp += 40;
    }
    // Target for pos 90: 100 + 1400 - 60 - 400/3 ≈ 1307, clamped by maxScroll 1600.
    expect(s.scrollTop()).toBeCloseTo(1306.67, 1);
    expect(s.scrollTop()).toBeLessThanOrEqual(1600);
    expect(s.queue.frames.size).toBe(0);
    s.queue.flush(timestamp + 40);

    // A recent notify with scroll:false cancels the pending loop instead of leaving it queued.
    s.controller.notify({ active: { from: 50, to: 54 }, scroll: true });
    expect(s.queue.frames.size).toBe(1);
    s.controller.notify({ active: { from: 50, to: 54 }, scroll: false });
    expect(s.queue.frames.size).toBe(0);

    // No match stops everything queued for the old target.
    s.controller.notify({ active: { from: 50, to: 54 }, scroll: true });
    expect(s.queue.frames.size).toBe(1);
    s.controller.notify({ active: null });
    expect(s.queue.frames.size).toBe(0);
    expect(s.caret.style.opacity).toBe('0');
  });

  it('clamps the scroll target to the bottom of the scroll range', () => {
    const s = setup();
    mounted.push(s.cleanup);
    Object.defineProperty(s.host, 'scrollHeight', { value: 1000, configurable: true });
    s.positions.set(500, 5000);
    s.controller.notify({ active: { from: 500, to: 504 }, scroll: true });
    let timestamp = 0;
    for (let i = 0; i < 12; i += 1) {
      s.queue.flush(timestamp);
      timestamp += 40;
    }
    expect(s.scrollTop()).toBe(600);
  });

  it('yields to a user wheel gesture and to an external scroll change', () => {
    const s = setup();
    mounted.push(s.cleanup);
    s.positions.set(50, 1000);
    s.controller.notify({ active: { from: 50, to: 54 }, scroll: true });
    s.queue.flush(0);
    s.queue.flush(60);
    const midway = s.scrollTop();
    // The user scrolls with the wheel: the loop stops and does not fight back.
    s.host.dispatchEvent(new Event('wheel'));
    expect(s.queue.frames.size).toBe(0);
    s.setScrollTop(10);
    s.queue.flush(120);
    expect(s.scrollTop()).toBe(10);
    expect(midway).toBeGreaterThan(10);

    // Scrollbar drag / keyboard scroll moves the host away from where the loop
    // last wrote: the next frame detects the deviation and stops.
    s.controller.notify({ active: { from: 50, to: 54 }, scroll: true });
    s.queue.flush(0);
    s.setScrollTop(1234);
    s.queue.flush(60);
    expect(s.queue.frames.size).toBe(0);
    expect(s.scrollTop()).toBe(1234);
  });

  it('continues from the currently drawn caret position when a flight is interrupted', () => {
    const s = setup();
    mounted.push(s.cleanup);
    s.positions.set(10, 0); // point top 40
    s.positions.set(20, 100); // point top 140
    s.positions.set(30, 300); // point top 340

    s.controller.notify({ active: { from: 10, to: 12 } });
    s.controller.notify({ active: { from: 20, to: 22 } });
    const firstFlight = s.animations.at(-1)!;
    expect(firstFlight.el).toBe(s.caret);
    const duration = Number(firstFlight.options.duration);
    // Advance the clock to a quarter of the flight: ease-out puts the caret
    // well past halfway toward the new target.
    s.advanceNow(duration * 0.25);
    const eased = findEase(0.25);
    const drawnTop = 40 + (140 - 40) * eased;

    s.animations.length = 0;
    // Interrupt before the old animation finishes.
    s.controller.notify({ active: { from: 30, to: 32 } });
    expect(firstFlight.cancelled).toBe(true);
    const nextFlight = s.animations.find((entry) => entry.el === s.caret)!;
    expect(nextFlight).toBeDefined();
    const start = String(nextFlight.keyframes[0].transform);
    const match = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(start);
    expect(match).not.toBeNull();
    // dy = drawnTop - 340 (new target point). Starting from the previous
    // *target* (140) instead would have produced 140 - 340 = -200.
    expect(Number(match![2])).toBeCloseTo(drawnTop - 340, 3);
    expect(Number(match![2])).toBeLessThan(140 - 340);
    expect(s.caret.style.top).toBe('340px');
  });

  it('hide() and clear() cancel animations, scroll and hide the caret immediately', () => {
    const s = setup();
    mounted.push(s.cleanup);
    s.positions.set(50, 1000);
    s.controller.notify({ active: { from: 50, to: 54 }, scroll: true, pulse: true });
    s.queue.flush(0);
    expect(s.queue.frames.size).toBe(1);
    const started = s.animations.slice();
    expect(started.length).toBeGreaterThan(0);
    s.controller.clear();
    expect(s.queue.frames.size).toBe(0);
    expect(s.caret.style.opacity).toBe('0');
    expect(started.some((entry) => entry.cancelled)).toBe(true);
    expect(s.animations.filter((entry) => !started.includes(entry))).toHaveLength(0);
    s.controller.destroy();
  });

  it('falls back to an instant jump when rAF is unavailable', () => {
    const s = setup({
      requestFrame: () => {
        throw Object.assign(new Error('no raf'), {});
      },
    });
    mounted.push(s.cleanup);
    s.positions.set(50, 1000);
    expect(() => s.controller.notify({ active: { from: 50, to: 54 }, scroll: true })).not.toThrow();
  });

  it('never throws when the caret element is missing', () => {
    const animations: RecordedAnimation[] = [];
    const host = document.createElement('div');
    const controller = createFindMotionController({
      getView: () => ({ dom: host, coordsAtPos: () => ({ left: 0, top: 0, bottom: 10 }) }) as unknown as EditorView,
      getRootEl: () => null,
      getCaretEl: () => null,
      getScrollHost: () => null,
      deps: {
        animate: (el, keyframes, options) => {
          animations.push({ el, keyframes, options, cancelled: false });
          return null;
        },
        reduced: () => false,
      },
    });
    expect(() => controller.notify({ active: { from: 1, to: 2 }, scroll: true, pulse: true })).not.toThrow();
    expect(() => controller.notify({ active: null })).not.toThrow();
    expect(animations).toHaveLength(0);
    controller.destroy();
    vi.restoreAllMocks();
  });
});
