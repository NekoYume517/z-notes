import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
  it('renders a translucent selection rect per line, the caret, the dot and a hidden detail', () => {
    positions[2] = {
      caret: { left: 120, top: 40, height: 27 },
      selection: [
        { left: 100, top: 40, width: 80, height: 27 },
        { left: 20, top: 67, width: 60, height: 27 },
      ],
    };
    const view = render(
      [peer(2, { displayName: 'alice@example.com', device: 'DESKTOP-ALICE · Z-Notes · Windows', color: '#6e56cf' })],
      (item) => positions[item.clientId],
    );
    const rects = view.target.querySelectorAll<HTMLElement>('.remote-cursor-selection');
    expect(rects).toHaveLength(2);
    expect(rects[0].style.left).toBe('100px');
    expect(rects[0].style.top).toBe('40px');
    expect(rects[0].style.width).toBe('80px');
    expect(rects[0].style.height).toBe('27px');
    expect(rects[0].style.getPropertyValue('--cursor-color')).toBe('#6e56cf');
    expect(rects[1].style.top).toBe('67px');
    expect(rects[0].getAttribute('aria-hidden')).toBe('true');

    // Caret anchor carries the real line height from geometry (no fixed em).
    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    expect(cursor.dataset.clientId).toBe('2');
    expect(cursor.style.left).toBe('120px');
    expect(cursor.style.top).toBe('40px');
    expect(cursor.style.height).toBe('27px');
    expect(cursor.style.getPropertyValue('--cursor-color')).toBe('#6e56cf');
    expect(cursor.querySelector('.caret')).not.toBeNull();
    // Collapsed state: only the dot is visible; no permanent `.name` label.
    expect(cursor.querySelector('.remote-cursor-dot')).not.toBeNull();
    expect(cursor.querySelector('.name')).toBeNull();
    expect(view.target.querySelector('.name')).toBeNull();
    // The detail exists but is collapsed (CSS opacity 0/visibility hidden).
    const detail = cursor.querySelector<HTMLElement>('.remote-cursor-detail')!;
    expect(detail.getAttribute('role')).toBe('tooltip');
    expect(detail.textContent).toContain('alice@example.com');
    expect(detail.textContent).toContain('DESKTOP-ALICE · Z-Notes · Windows');
    expect(cursor.dataset.open).toBe('false');
  });

  it('renders a caret without selection rects for a collapsed remote cursor', () => {
    positions[3] = { caret: { left: 10, top: 20, height: 22 }, selection: [] };
    const view = render([peer(3)], (item) => positions[item.clientId]);
    expect(view.target.querySelectorAll('.remote-cursor-selection')).toHaveLength(0);
    expect(view.target.querySelector('.cursor')).not.toBeNull();
    const detail = view.target.querySelector<HTMLElement>('.remote-cursor-detail')!;
    expect(detail.querySelector('.remote-cursor-name')?.textContent).toBe('user-3');
    expect(detail.querySelector('.remote-cursor-device')).toBeNull();
  });

  it('keeps ignoring the legacy {left, top} position shape and falls back to a generic label', () => {
    const view = render([peer(4, { displayName: '' })], () => ({ left: 30, top: 40 }));
    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    expect(cursor.style.left).toBe('30px');
    expect(cursor.style.top).toBe('40px');
    expect(view.target.querySelectorAll('.remote-cursor-selection')).toHaveLength(0);
    expect(view.target.querySelector('.remote-cursor-name')?.textContent).toBe('用户 4');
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

describe('RemoteCursors dot and hover detail', () => {
  it('expands the detail on pointer enter and collapses it on leave', () => {
    const item = peer(2, { displayName: 'alice@example.com', device: 'DESKTOP-ALICE · Z-Notes · Windows' });
    positions[2] = { caret: { left: 40, top: 100, height: 27 }, selection: [] };
    const view = render([item], (entry) => positions[entry.clientId]);
    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    const dot = cursor.querySelector<HTMLElement>('.remote-cursor-dot')!;
    expect(cursor.classList.contains('open')).toBe(false);
    expect(cursor.dataset.open).toBe('false');

    act(() => {
      dot.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
    });
    expect(cursor.classList.contains('open')).toBe(true);
    expect(cursor.dataset.open).toBe('true');
    const detail = cursor.querySelector<HTMLElement>('.remote-cursor-detail')!;
    expect(detail.textContent).toContain('alice@example.com');
    expect(detail.textContent).toContain('DESKTOP-ALICE · Z-Notes · Windows');

    // Leaving the cursor (dot + detail share one anchor) collapses it again.
    act(() => {
      cursor.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
    });
    expect(cursor.classList.contains('open')).toBe(false);
    expect(cursor.dataset.open).toBe('false');
  });

  it('opens the detail when the dot receives keyboard focus, closes on Escape', () => {
    const item = peer(2, { displayName: 'bob', device: '浏览器' });
    positions[2] = { caret: { left: 40, top: 100, height: 27 }, selection: [] };
    const view = render([item], (entry) => positions[entry.clientId]);
    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    const dot = cursor.querySelector<HTMLElement>('.remote-cursor-dot')!;
    expect(dot.tabIndex).toBe(0);
    act(() => dot.focus());
    expect(cursor.classList.contains('open')).toBe(true);
    expect(dot.getAttribute('aria-label')).toContain('bob');
    expect(dot.getAttribute('aria-label')).toContain('浏览器');
    act(() => {
      dot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(cursor.classList.contains('open')).toBe(false);
  });

  it('keeps pressing the dot from stealing focus or moving the editor caret', () => {
    const item = peer(2, { displayName: 'bob' });
    positions[2] = { caret: { left: 40, top: 100, height: 27 }, selection: [] };
    const view = render([item], (entry) => positions[entry.clientId]);
    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    const dot = cursor.querySelector<HTMLElement>('.remote-cursor-dot')!;
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    flushSync(() => dot.dispatchEvent(down));
    expect(down.defaultPrevented).toBe(true);
    const pointer = new Event('pointerdown', { bubbles: true, cancelable: true });
    flushSync(() => dot.dispatchEvent(pointer));
    // The pointerdown does not bubble out of the cursor anchor to the editor.
    expect(pointer.defaultPrevented).toBe(false);
  });

  it('keeps the detail attached to the moving caret anchor', () => {
    const item = peer(2, { displayName: 'bob' });
    positions[2] = { caret: { left: 40, top: 100, height: 27 }, selection: [] };
    const view = render([item], (entry) => positions[entry.clientId]);
    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    const dot = cursor.querySelector<HTMLElement>('.remote-cursor-dot')!;
    const detail = cursor.querySelector<HTMLElement>('.remote-cursor-detail')!;
    expect(dot.parentElement).toBe(cursor);
    expect(detail.parentElement).toBe(cursor);
    act(() => dot.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })));
    positions[2] = { caret: { left: 340, top: 160, height: 27 }, selection: [] };
    view.set([item]);
    expect(cursor.classList.contains('open')).toBe(true);
    expect(cursor.style.left).toBe('340px');
    expect(cursor.style.top).toBe('160px');
  });

  it('keeps the caret height from geometry (no fixed 1.2em) and scales only the caret bar on flight', () => {
    const item = peer(2, { displayName: 'bob' });
    positions[2] = { caret: { left: 40, top: 100, height: 27 }, selection: [] };
    const view = render([item], (entry) => positions[entry.clientId]);
    positions[2] = { caret: { left: 340, top: 100, height: 27 }, selection: [] };
    view.set([item]);
    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    const caretEl = cursor.querySelector<HTMLElement>('.caret')!;
    const dot = cursor.querySelector<HTMLElement>('.remote-cursor-dot')!;
    const detail = cursor.querySelector<HTMLElement>('.remote-cursor-detail')!;
    // The wrapper only glides; the caret bar alone carries the scale settle.
    const glide = animations.filter((entry) => entry.el === cursor).at(-1)!;
    expect(glide.keyframes.every((frame) => String(frame.transform ?? '').indexOf('scaleY') < 0)).toBe(true);
    const settle = animations.filter((entry) => entry.el === caretEl).at(-1)!;
    expect(String(settle.keyframes.at(-2)?.transform)).toContain('scaleY(1.05)');
    expect(String(settle.keyframes.at(-1)?.transform)).toContain('scaleY(1)');
    // Neither the dot nor the detail is ever scaled by the landing settle.
    const touched = animations.filter((entry) => entry.el === dot || entry.el === detail);
    expect(touched).toHaveLength(0);
  });
});

describe('RemoteCursors motion', () => {
  it('glides the caret and dot from the old point to the new one with the typing-caret curve', () => {
    const item = peer(2, { displayName: 'bob' });
    positions[2] = { caret: { left: 40, top: 100, height: 27 }, selection: [] };
    const view = render([item], (entry) => positions[entry.clientId]);
    // First appearance fades in on the spot: no flight transform.
    const first = animations.find((entry) => entry.el.classList.contains('cursor'));
    expect(first?.keyframes[0]).toMatchObject({ opacity: 0 });

    // Move the caret right 300px at the same height.
    positions[2] = { caret: { left: 340, top: 100, height: 27 }, selection: [] };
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
    // The dot and detail live inside the moving cursor anchor.
    expect(cursor.querySelector('.remote-cursor-dot')).not.toBeNull();
    expect(cursor.querySelector('.remote-cursor-detail')).not.toBeNull();
  });

  it('cancels the previous flight and continues from the currently drawn mid-flight point', () => {
    const item = peer(2);
    positions[2] = { caret: { left: 0, top: 100, height: 27 }, selection: [] };
    const view = render([item], (entry) => positions[entry.clientId]);
    positions[2] = { caret: { left: 300, top: 100, height: 27 }, selection: [] };
    view.set([item]);
    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    const first = animations.filter((entry) => entry.el === cursor).at(-1)!;
    clock = Number(first.options.duration) / 2;
    positions[2] = { caret: { left: 900, top: 100, height: 27 }, selection: [] };
    view.set([item]);
    expect(first.cancelled).toBe(true);
    const second = animations.filter((entry) => entry.el === cursor).at(-1)!;
    expect(second).not.toBe(first);
    const match = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(String(second.keyframes[0].transform));
    expect(match).not.toBeNull();
    const dx = Number(match![1]);
    expect(dx).toBeLessThan(0);
    expect(dx).toBeGreaterThan(-900);
    const drawn = 900 + dx;
    expect(drawn).toBeGreaterThan(150);
    expect(drawn).toBeLessThan(300);
    expect(first.keyframes[0].transform).toContain('translate(-300px');
  });

  it('does not cancel a finished flight when the same target repeats', () => {
    const item = peer(2);
    positions[2] = { caret: { left: 0, top: 100, height: 27 }, selection: [] };
    const view = render([item], (entry) => positions[entry.clientId]);
    positions[2] = { caret: { left: 200, top: 100, height: 27 }, selection: [] };
    view.set([item]);
    const cursor = view.target.querySelector<HTMLElement>('.cursor')!;
    const count = animations.filter((entry) => entry.el === cursor).length;
    view.set([item]);
    expect(animations.filter((entry) => entry.el === cursor)).toHaveLength(count);
  });

  it('fades a selection in on change and keeps vanished selection elements to fade out, then removes them', () => {
    vi.useFakeTimers();
    const item = peer(2);
    positions[2] = {
      caret: { left: 40, top: 100, height: 27 },
      selection: [{ left: 40, top: 100, width: 120, height: 27 }],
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
    positions[2] = { caret: { left: 40, top: 100, height: 27 }, selection: [] };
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

  it('fades a departing peer out and removes its caret, dot and detail after the fade', () => {
    vi.useFakeTimers();
    const bob = peer(2, { displayName: 'bob' });
    const carol = peer(3, { displayName: 'carol' });
    positions[2] = { caret: { left: 40, top: 100, height: 27 }, selection: [] };
    positions[3] = { caret: { left: 80, top: 200, height: 27 }, selection: [] };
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
    expect(view.target.querySelector('.remote-peer[data-peer-id="2"] .remote-cursor-detail')?.textContent).toContain('bob');

    flushSync(() => vi.advanceTimersByTime(REMOTE_CARET_FADE_OUT_MS + 10));
    expect(view.target.querySelector('.remote-peer[data-peer-id="2"]')).toBeNull();
    expect(view.target.querySelectorAll('.cursor')).toHaveLength(1);
    expect(view.target.querySelector('.remote-cursor-detail')?.textContent).toContain('carol');
    vi.useRealTimers();
  });

  it('cancels a fade-out when the peer returns before it finishes', () => {
    vi.useFakeTimers();
    const bob = peer(2, { displayName: 'bob' });
    positions[2] = { caret: { left: 40, top: 100, height: 27 }, selection: [] };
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
    positions[2] = { caret: { left: 40, top: 100, height: 27 }, selection: [] };
    const view = render([item], (entry) => positions[entry.clientId]);
    positions[2] = { caret: { left: 300, top: 100, height: 27 }, selection: [] };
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


describe('RemoteCursors CSS contract', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/lib/features/collab/RemoteCursors.css'), 'utf8');

  function ruleBody(selector: string): string {
    const marker = '\n  ' + selector + ' {';
    const start = css.indexOf(marker);
    if (start < 0) throw new Error('missing rule ' + selector);
    const from = start + marker.length;
    const end = css.indexOf('}', from);
    return css.slice(from, end);
  }

  it('fills the caret to the anchor height with no offset and keeps no permanent label in flow', () => {
    const cursor = ruleBody('.cursor');
    expect(cursor).not.toContain('translateY');
    const caret = ruleBody('.caret');
    expect(caret).toContain('height: 100%');
    expect(caret).toContain('width: 2px');
    expect(caret).not.toContain('1.2em');
  });

  it('puts the collapsed dot at the caret top-right, 75% opaque and hoverable', () => {
    const dot = ruleBody('.remote-cursor-dot');
    expect(dot).toContain('opacity: 0.75');
    expect(dot).toContain('pointer-events: auto');
    expect(dot).toContain('border-radius: 50%');
    expect(dot).toContain('left: 4px');
    expect(dot).toContain('top: -3px');
  });

  it('expands the detail at the caret top-right, 75% opaque, with smooth transitions', () => {
    const detail = ruleBody('.remote-cursor-detail');
    expect(detail).toContain('left: 8px');
    expect(detail).toContain('top: -6px');
    expect(detail).toContain('opacity: 0');
    expect(detail).toContain('pointer-events: auto');
    expect(detail).toContain('transform-origin: left top');
    expect(detail).toContain('180ms cubic-bezier(0.16, 1, 0.3, 1)');
    const open = ruleBody('.cursor.open .remote-cursor-detail');
    expect(open).toContain('opacity: 0.75');
    expect(open).toContain('visibility: visible');
    expect(open).toContain('scale(1)');
    // Reduced motion: transitions off and no transform.
    const reduce = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduce).toContain('.remote-cursor-detail');
    expect(reduce).toContain('transition: none');
    expect(reduce).toContain('transform: none');
  });
});
