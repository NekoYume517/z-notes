import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RemoteCursors, {
  REMOTE_CARET_FADE_OUT_MS,
  REMOTE_SELECTION_FADE_OUT_MS,
  type RemotePosition,
} from './RemoteCursors';
import { cursorColor, type Presence } from './collabModel';
import { encodeCursor } from './cursorAnchor';
import { TYPE_CARET_EASE, TYPE_CARET_DURATION_MAX, TYPE_CARET_DURATION_MIN } from '../editor/typeMotion';

interface RecordedAnimation {
  el: Element;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  cancelled: boolean;
}

const animations: RecordedAnimation[] = [];
let root: Root | null = null;
let originalAnimate: typeof HTMLElement.prototype.animate | undefined;
let originalMatchMedia: typeof window.matchMedia | undefined;
let originalNow: ReturnType<typeof vi.spyOn> | null = null;
let clock = 0;

function installAnimateStub(): void {
  animations.length = 0;
  (HTMLElement.prototype as unknown as { animate: unknown }).animate = function animate(
    this: Element,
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
}

function setReducedMotion(reduced: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: reduced && query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function peer(clientId: number, overrides: Partial<Presence> = {}): Presence {
  return {
    docId: 'n-1',
    clientId,
    displayName: `user-${clientId}`,
    color: cursorColor(clientId),
    cursor: encodeCursor({ anchor: 1, head: 1 }),
    section: '正文',
    atMs: 1_000,
    ...overrides,
  };
}

const positions: Record<number, RemotePosition> = {};

function render(
  presence: Presence[],
  resolve: (item: Presence) => RemotePosition | { left: number; top: number } | null,
) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const host = createRoot(target);
  root = host;
  let currentResolve = resolve;
  const set = (next: Presence[], nextResolve?: typeof resolve) => {
    if (nextResolve) currentResolve = nextResolve;
    flushSync(() =>
      host.render(createElement(RemoteCursors, { presence: next, positions: currentResolve })),
    );
  };
  set(presence);
  return {
    target,
    set,
    unmount: () => {
      host.unmount();
      target.remove();
      if (root === host) root = null;
    },
  };
}

beforeEach(() => {
  originalAnimate = HTMLElement.prototype.animate;
  originalMatchMedia = window.matchMedia;
  installAnimateStub();
  setReducedMotion(false);
  clock = 0;
  originalNow = vi.spyOn(performance, 'now').mockImplementation(() => clock);
  for (const key of Object.keys(positions)) delete positions[Number(key)];
});

afterEach(() => {
  root?.unmount();
  root = null;
  document.body.replaceChildren();
  originalNow?.mockRestore();
  originalNow = null;
  if (originalAnimate === undefined) {
    delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
  } else {
    HTMLElement.prototype.animate = originalAnimate;
  }
  window.matchMedia = originalMatchMedia as typeof window.matchMedia;
});

describe('RemoteCursors rendering', () => {
  it('renders a translucent selection rect per line, the caret and the name label', () => {
    positions[2] = {
      caret: { left: 120, top: 40, height: 24 },
      selection: [
        { left: 100, top: 40, width: 80, height: 24 },
        { left: 20, top: 64, width: 60, height: 24 },
      ],
    };
    const view = render([peer(2, { displayName: 'bob', color: '#0091ff' })], (item) => positions[item.clientId]);
    const rects = view.target.querySelectorAll<HTMLElement>('.remote-cursor-selection');
    expect(rects).toHaveLength(2);
    expect(rects[0].style.left).toBe('100px');
    expect(rects[0].style.top).toBe('40px');
    expect(rects[0].style.width).toBe('80px');
    expect(rects[0].style.height).toBe('24px');
    expect(rects[0].style.getPropertyValue('--cursor-color')).toBe('#0091ff');
    expect(rects[1].style.top).toBe('64px');
    expect(rects[1].style.getPropertyValue('--cursor-color')).toBe('#0091ff');
    expect(rects[0].getAttribute('aria-hidden')).toBe('true');

    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    expect(cursor.dataset.clientId).toBe('2');
    expect(cursor.style.left).toBe('120px');
    expect(cursor.style.top).toBe('40px');
    expect(cursor.style.height).toBe('24px');
    expect(cursor.style.getPropertyValue('--cursor-color')).toBe('#0091ff');
    expect(view.target.querySelector('.caret')).not.toBeNull();
    expect(view.target.querySelector('.name')?.textContent).toBe('bob');
  });

  it('renders a caret without selection rects for a collapsed remote cursor', () => {
    positions[3] = { caret: { left: 10, top: 20, height: 22 }, selection: [] };
    const view = render([peer(3)], (item) => positions[item.clientId]);
    expect(view.target.querySelectorAll('.remote-cursor-selection')).toHaveLength(0);
    expect(view.target.querySelector('.cursor')).not.toBeNull();
    expect(view.target.querySelector('.name')?.textContent).toBe('user-3');
  });

  it('keeps ignoring the legacy {left, top} position shape and falls back to a generic label', () => {
    const view = render([peer(4, { displayName: '' })], () => ({ left: 30, top: 40 }));
    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    expect(cursor.style.left).toBe('30px');
    expect(cursor.style.top).toBe('40px');
    expect(view.target.querySelectorAll('.remote-cursor-selection')).toHaveLength(0);
    expect(view.target.querySelector('.name')?.textContent).toBe('用户 4');
  });

  it('shows peers without geometry in the presence rail and the summary', () => {
    const view = render([peer(5, { displayName: 'carol', section: '开头' })], () => null);
    const rail = view.target.querySelector('.rail-list')!;
    expect(rail.querySelectorAll('.rail-item')).toHaveLength(1);
    expect(rail.textContent).toContain('carol');
    expect(rail.textContent).toContain('开头');
    expect(view.target.querySelector('.summary')?.textContent).toBe('carol 也在编辑');
    expect(view.target.querySelector('.cursor')).toBeNull();
  });
});

describe('RemoteCursors motion', () => {
  it('glides the caret and name from the old point to the new one with the typing-caret curve', () => {
    const item = peer(2, { displayName: 'bob' });
    positions[2] = { caret: { left: 40, top: 100, height: 24 }, selection: [] };
    const view = render([item], (entry) => positions[entry.clientId]);
    // First appearance fades in on the spot: no flight transform.
    const first = animations.find((entry) => entry.el.classList.contains('cursor'));
    expect(first?.keyframes[0]).toMatchObject({ opacity: 0 });
    expect(animations).toHaveLength(1);

    // Move the caret right 300px at the same height.
    positions[2] = { caret: { left: 340, top: 100, height: 24 }, selection: [] };
    view.set([item]);
    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    expect(cursor.style.left).toBe('340px');
    const flight = animations.filter((entry) => entry.el === cursor).at(-1)!;
    expect(flight.keyframes[0].transform).toContain('translate(-300px, 0px)');
    expect(flight.options.easing).toBe(TYPE_CARET_EASE);
    expect(Number(flight.options.duration)).toBeGreaterThanOrEqual(TYPE_CARET_DURATION_MIN);
    expect(Number(flight.options.duration)).toBeLessThanOrEqual(TYPE_CARET_DURATION_MAX);
    // `fill: both` keeps the caret at the old spot only for the flight.
    expect(flight.options.fill).toBe('both');
    // The name label sits inside the moving cursor element.
    expect(cursor.querySelector('.name')?.textContent).toBe('bob');

    // Landing feedback: arrives with a slight vertical settle (scaleY 1.05).
    expect(flight.keyframes.at(-2)?.transform).toContain('scaleY(1.05)');
    expect(flight.keyframes.at(-1)?.transform).toContain('scaleY(1)');
  });

  it('cancels the previous flight and continues from the currently drawn mid-flight point', () => {
    const item = peer(2);
    positions[2] = { caret: { left: 0, top: 100, height: 24 }, selection: [] };
    const view = render([item], (entry) => positions[entry.clientId]);
    positions[2] = { caret: { left: 300, top: 100, height: 24 }, selection: [] };
    view.set([item]);
    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    const first = animations.filter((entry) => entry.el === cursor).at(-1)!;
    // Advance halfway through the flight (progress 0.5 with the strong
    // ease-out curve is already well past halfway).
    clock = Number(first.options.duration) / 2;
    positions[2] = { caret: { left: 900, top: 100, height: 24 }, selection: [] };
    view.set([item]);
    expect(first.cancelled).toBe(true);
    const second = animations.filter((entry) => entry.el === cursor).at(-1)!;
    expect(second).not.toBe(first);
    // The new flight starts from the drawn point (between 0 and 300 px left),
    // not from the previous target (300px) and not from the old anchor (0px).
    const match = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(String(second.keyframes[0].transform));
    expect(match).not.toBeNull();
    const dx = Number(match![1]);
    expect(dx).toBeLessThan(0);
    expect(dx).toBeGreaterThan(-900);
    // Mid-flight easing: at 50% time the strong ease-out curve has already
    // drawn the caret past halfway between 0 and 300px (drawn = 900 + dx).
    const drawn = 900 + dx;
    expect(drawn).toBeGreaterThan(150);
    expect(drawn).toBeLessThan(300);
    expect(first.keyframes[0].transform).toContain('translate(-300px');
  });

  it('does not cancel a finished flight when the same target repeats', () => {
    const item = peer(2);
    positions[2] = { caret: { left: 0, top: 100, height: 24 }, selection: [] };
    const view = render([item], (entry) => positions[entry.clientId]);
    positions[2] = { caret: { left: 200, top: 100, height: 24 }, selection: [] };
    view.set([item]);
    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    const count = animations.filter((entry) => entry.el === cursor).length;
    view.set([item]);
    expect(animations.filter((entry) => entry.el === cursor)).toHaveLength(count);
  });

  it('fades a selection in on change and keeps vanished caret/selection elements to fade out, then removes them', () => {
    vi.useFakeTimers();
    const item = peer(2);
    positions[2] = {
      caret: { left: 40, top: 100, height: 24 },
      selection: [{ left: 40, top: 100, width: 120, height: 24 }],
    };
    const view = render([item], (entry) => positions[entry.clientId]);
    const rect = view.target.querySelector<HTMLElement>('.remote-cursor-selection')!;
    const fadeIn = animations.find((entry) => entry.el === rect);
    expect(fadeIn?.keyframes[0]).toMatchObject({ opacity: 0 });
    expect(fadeIn?.keyframes[1]).toMatchObject({ opacity: 1 });
    expect(Number(fadeIn?.options.duration)).toBeGreaterThanOrEqual(120);
    expect(Number(fadeIn?.options.duration)).toBeLessThanOrEqual(160);

    // Selection collapses to a caret: the rect stays briefly as a ghost and
    // fades out, then is removed.
    positions[2] = { caret: { left: 40, top: 100, height: 24 }, selection: [] };
    view.set([item]);
    const ghost = view.target.querySelector<HTMLElement>('.remote-cursor-selection.leaving')!;
    expect(ghost).not.toBeNull();
    const fadeOut = animations.find((entry) => entry.el === ghost);
    expect(fadeOut?.keyframes.at(-1)).toMatchObject({ opacity: 0 });
    expect(REMOTE_SELECTION_FADE_OUT_MS).toBeGreaterThanOrEqual(100);
    expect(REMOTE_SELECTION_FADE_OUT_MS).toBeLessThanOrEqual(150);
    flushSync(() => vi.advanceTimersByTime(REMOTE_SELECTION_FADE_OUT_MS + 10));
    expect(view.target.querySelector('.remote-cursor-selection')).toBeNull();
    expect(view.target.querySelector('.cursor')).not.toBeNull();
    vi.useRealTimers();
  });

  it('fades a departing peer out and removes its caret, selection and name after the fade', () => {
    vi.useFakeTimers();
    const bob = peer(2, { displayName: 'bob' });
    const carol = peer(3, { displayName: 'carol' });
    positions[2] = { caret: { left: 40, top: 100, height: 24 }, selection: [] };
    positions[3] = { caret: { left: 80, top: 200, height: 24 }, selection: [] };
    const view = render([bob, carol], (entry) => positions[entry.clientId]);
    expect(view.target.querySelectorAll('.cursor')).toHaveLength(2);

    // bob leaves.
    view.set([carol]);
    const leaving = view.target.querySelector<HTMLElement>('.remote-peer[data-peer-id="2"]');
    expect(leaving).not.toBeNull();
    expect(leaving!.classList.contains('leaving')).toBe(true);
    const fade = animations.find((entry) => entry.el === leaving);
    expect(fade?.keyframes).toEqual([{ opacity: 1 }, { opacity: 0 }]);
    expect(fade?.options.easing).toBe(TYPE_CARET_EASE);
    expect(Number(fade?.options.duration)).toBe(REMOTE_CARET_FADE_OUT_MS);
    expect(view.target.querySelector('.remote-peer[data-peer-id="2"] .name')?.textContent).toBe('bob');

    flushSync(() => vi.advanceTimersByTime(REMOTE_CARET_FADE_OUT_MS + 10));
    expect(view.target.querySelector('.remote-peer[data-peer-id="2"]')).toBeNull();
    expect(view.target.querySelectorAll('.cursor')).toHaveLength(1);
    expect(view.target.querySelector('.name')?.textContent).toBe('carol');
    vi.useRealTimers();
  });

  it('cancels a fade-out when the peer returns before it finishes', () => {
    vi.useFakeTimers();
    const bob = peer(2, { displayName: 'bob' });
    positions[2] = { caret: { left: 40, top: 100, height: 24 }, selection: [] };
    const view = render([bob], (entry) => positions[entry.clientId]);
    view.set([]);
    const group = view.target.querySelector<HTMLElement>('.remote-peer[data-peer-id="2"]')!;
    const fade = animations.find((entry) => entry.el === group)!;
    view.set([bob]);
    expect(fade.cancelled).toBe(true);
    flushSync(() => vi.advanceTimersByTime(REMOTE_CARET_FADE_OUT_MS + 10));
    expect(view.target.querySelector('.remote-peer[data-peer-id="2"]')).not.toBeNull();
    expect(view.target.querySelector('.cursor')).not.toBeNull();
    vi.useRealTimers();
  });

  it('skips WAAPI under prefers-reduced-motion: positions land statically and departures remove at once', () => {
    setReducedMotion(true);
    const item = peer(2);
    positions[2] = { caret: { left: 40, top: 100, height: 24 }, selection: [] };
    const view = render([item], (entry) => positions[entry.clientId]);
    positions[2] = { caret: { left: 300, top: 100, height: 24 }, selection: [] };
    view.set([item]);
    expect(animations).toHaveLength(0);
    expect(view.target.querySelector<HTMLElement>('.cursor')!.style.left).toBe('300px');
    view.set([]);
    expect(animations).toHaveLength(0);
    expect(view.target.querySelector('.remote-peer')).toBeNull();
    expect(view.target.querySelector('.cursor')).toBeNull();
  });

  it('does nothing and does not throw without geometry (null positions)', () => {
    const view = render([peer(2)], () => null);
    expect(view.target.querySelector('.cursor')).toBeNull();
    expect(view.target.querySelectorAll('.remote-cursor-selection')).toHaveLength(0);
    view.set([peer(2), peer(3)]);
    expect(view.target.querySelectorAll('.rail-item')).toHaveLength(2);
  });
});
