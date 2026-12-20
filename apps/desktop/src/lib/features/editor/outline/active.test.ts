/**
 * Active-heading + navigation tests (node N15, contract item 2).
 *
 * The rule is a pure calculation over numbers; the DOM part is exercised in
 * jsdom with stubbed geometry, so no real layout is needed.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  createOutlineTracker,
  pickActiveHeading,
  scrollToHeading,
  type HeadingScrollTarget,
} from './active';

function rect(top: number): DOMRect {
  return {
    top,
    bottom: top + 20,
    left: 0,
    right: 0,
    width: 0,
    height: 20,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

describe('pickActiveHeading', () => {
  const offsets = [
    { id: 'a', top: 0 },
    { id: 'b', top: 100 },
    { id: 'c', top: 200 },
  ];

  it('returns null without headings', () => {
    expect(pickActiveHeading([], 0)).toBeNull();
  });

  it('picks the last heading at or above the activation line', () => {
    expect(pickActiveHeading(offsets, 0)).toBe('a');
    expect(pickActiveHeading(offsets, 120)).toBe('b');
    expect(pickActiveHeading(offsets, 200)).toBe('c');
    expect(pickActiveHeading(offsets, 10_000)).toBe('c');
  });

  it('keeps the first heading while scrolled above it', () => {
    expect(pickActiveHeading(offsets, -400)).toBe('a');
  });

  it('activates a heading slightly before it reaches y=0', () => {
    const two = [
      { id: 'a', top: 0 },
      { id: 'b', top: 100 },
    ];
    expect(pickActiveHeading(two, 91, 8)).toBe('a');
    expect(pickActiveHeading(two, 92, 8)).toBe('b');
  });
});

describe('scrollToHeading', () => {
  it('scrolls the node at the heading position', () => {
    const calls: Array<ScrollIntoViewOptions | undefined> = [];
    const element = {
      scrollIntoView: (options?: ScrollIntoViewOptions) => calls.push(options),
    };
    const view: HeadingScrollTarget = {
      nodeDOM: (pos) => (pos === 4 ? (element as unknown as Node) : null),
    };

    expect(scrollToHeading(view, 4)).toBe(true);
    expect(calls).toEqual([{ block: 'start', behavior: 'smooth' }]);
  });

  it('returns false for a stale position', () => {
    const view: HeadingScrollTarget = { nodeDOM: () => null };
    expect(scrollToHeading(view, 12)).toBe(false);
  });
});

describe('createOutlineTracker', () => {
  function setup(): {
    container: HTMLElement;
    setScroll: (value: number) => void;
    headings: Array<{ id: string; element: HTMLElement }>;
  } {
    let scrollTop = 0;
    const container = document.createElement('div');
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    container.getBoundingClientRect = () => rect(0);

    const first = document.createElement('h1');
    first.getBoundingClientRect = () => rect(10 - scrollTop);
    const second = document.createElement('h2');
    second.getBoundingClientRect = () => rect(100 - scrollTop);

    return {
      container,
      setScroll: (value) => {
        scrollTop = value;
      },
      headings: [
        { id: 'heading-0', element: first },
        { id: 'heading-10', element: second },
      ],
    };
  }

  it('measures on creation and on refresh', () => {
    const { container, setScroll, headings } = setup();
    const seen: Array<string | null> = [];
    const tracker = createOutlineTracker({
      container,
      headings: () => headings,
      onActive: (id) => seen.push(id),
    });

    expect(seen).toEqual(['heading-0']);

    setScroll(100);
    tracker.refresh();
    expect(seen).toEqual(['heading-0', 'heading-10']);

    tracker.destroy();
  });

  it('reports null when headings disappear', () => {
    const { container } = setup();
    const seen: Array<string | null> = [];
    const tracker = createOutlineTracker({
      container,
      headings: () => [],
      onActive: (id) => seen.push(id),
    });
    expect(seen).toEqual([null]);
    tracker.destroy();
  });

  it('detaches its scroll listener on destroy', () => {
    const { container, headings } = setup();
    const remove = vi.spyOn(container, 'removeEventListener');
    const tracker = createOutlineTracker({
      container,
      headings: () => headings,
      onActive: () => {},
    });
    tracker.destroy();
    expect(remove).toHaveBeenCalledWith('scroll', expect.any(Function));
  });

  it('uses cached offsets on scroll without re-querying headings or geometry', () => {
    const { container, setScroll, headings } = setup();
    const headingsSpy = vi.fn(() => headings);
    const rectSpy = vi.fn(() => rect(10));
    headings[0].element.getBoundingClientRect = rectSpy;
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const seen: Array<string | null> = [];
    try {
      const tracker = createOutlineTracker({
        container,
        headings: headingsSpy,
        onActive: (id) => seen.push(id),
      });
      expect(seen).toEqual(['heading-0']);
      expect(headingsSpy).toHaveBeenCalledTimes(1);
      headingsSpy.mockClear();
      rectSpy.mockClear();

      setScroll(100);
      container.dispatchEvent(new Event('scroll'));
      while (frames.length > 0) frames.shift()!(0);
      expect(headingsSpy).not.toHaveBeenCalled();
      expect(rectSpy).not.toHaveBeenCalled();
      expect(seen).toEqual(['heading-0', 'heading-10']);

      // An explicit refresh (layout/content change) re-measures once.
      tracker.refresh();
      expect(headingsSpy).toHaveBeenCalledTimes(1);
      expect(rectSpy).toHaveBeenCalledTimes(1);
      tracker.destroy();
    } finally {
      raf.mockRestore();
    }
  });
});
