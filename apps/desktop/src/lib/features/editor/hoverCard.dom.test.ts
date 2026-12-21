import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MissingNoteHoverCard, NoteHoverCard } from './EditorOverlays';

const originalRect = HTMLElement.prototype.getBoundingClientRect;
const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
const originalHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');

const mounted: Array<() => void> = [];

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height });
}

let cardSize = { width: 340, height: 150 };

function mockCardRect(): void {
  HTMLElement.prototype.getBoundingClientRect = function mock(this: HTMLElement) {
    if (this.classList.contains('znote-link-hover')) {
      const left = Number.parseFloat(this.style.left) || 0;
      const top = Number.parseFloat(this.style.top) || 0;
      const { width, height } = cardSize;
      return {
        x: left,
        y: top,
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return originalRect.call(this);
  };
}

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.();
  HTMLElement.prototype.getBoundingClientRect = originalRect;
  if (originalWidth) Object.defineProperty(window, 'innerWidth', originalWidth);
  if (originalHeight) Object.defineProperty(window, 'innerHeight', originalHeight);
  cardSize = { width: 340, height: 150 };
});

function mountCard(props: {
  left: number;
  top: number;
  anchorTop?: number | null;
}): { target: HTMLElement; card: HTMLElement } {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(NoteHoverCard, {
        left: props.left,
        top: props.top,
        anchorTop: props.anchorTop,
        onMouseEnter: () => {},
        onMouseLeave: () => {},
        onOpen: () => {},
        children: createElement('div', { className: 'hover-card' }, '预览'),
      }),
    ),
  );
  mounted.push(() => {
    root.unmount();
    target.remove();
  });
  const card = target.querySelector<HTMLElement>('.znote-link-hover')!;
  return { target, card };
}

describe('NoteHoverCard viewport clamping', () => {
  it('clamps the right edge inside the viewport', () => {
    setViewport(1200, 800);
    cardSize = { width: 340, height: 150 };
    mockCardRect();
    const { card } = mountCard({ left: 1100, top: 100, anchorTop: 80 });
    expect(card.style.left).toBe(`${1200 - 340 - 8}px`);
    expect(card.style.top).toBe('100px');
    expect(card.dataset.hoverPlacement).toBe('below');
  });

  it('flips above the link when there is not enough room below', () => {
    setViewport(1200, 800);
    cardSize = { width: 340, height: 200 };
    mockCardRect();
    const { card } = mountCard({ left: 300, top: 700, anchorTop: 680 });
    expect(card.dataset.hoverPlacement).toBe('above');
    expect(card.style.top).toBe(`${680 - 6 - 200}px`);
    expect(Number.parseFloat(card.style.top) + 200).toBeLessThanOrEqual(800 - 8);
  });

  it('re-clamps when the window resizes without remounting the card', async () => {
    setViewport(1200, 800);
    cardSize = { width: 340, height: 150 };
    mockCardRect();
    const { card } = mountCard({ left: 800, top: 100, anchorTop: 80 });
    expect(card.style.left).toBe('800px');

    setViewport(700, 800);
    window.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => expect(card.style.left).toBe(`${700 - 340 - 8}px`));
  });

  it('re-measures after async content grows and flips if needed', async () => {
    setViewport(1200, 800);
    cardSize = { width: 340, height: 100 };
    mockCardRect();
    const { card } = mountCard({ left: 300, top: 600, anchorTop: 580 });
    expect(card.dataset.hoverPlacement).toBe('below');
    expect(card.style.top).toBe('600px');

    // Simulate the preview arriving and making the card taller.
    cardSize = { width: 340, height: 300 };
    card.querySelector('.hover-card')!.appendChild(document.createElement('p'));
    await vi.waitFor(() => expect(card.dataset.hoverPlacement).toBe('above'));
    expect(card.style.top).toBe(`${580 - 6 - 300}px`);
  });

  it('caps max width and height to the viewport', () => {
    setViewport(300, 280);
    cardSize = { width: 340, height: 360 };
    mockCardRect();
    const { card } = mountCard({ left: 40, top: 40, anchorTop: 20 });
    expect(card.style.maxWidth).toBe('284px');
    expect(card.style.maxHeight).toBe('264px');
    expect(card.style.left).toBe('8px');
    expect(card.style.top).toBe('8px');
  });

  it('clamps the missing-note card too', () => {
    setViewport(1000, 700);
    cardSize = { width: 340, height: 120 };
    mockCardRect();
    const target = document.createElement('div');
    document.body.appendChild(target);
    const root = createRoot(target);
    flushSync(() =>
      root.render(
        createElement(MissingNoteHoverCard, {
          left: 980,
          top: 680,
          anchorTop: 660,
          title: '未创建',
          onMouseEnter: () => {},
          onMouseLeave: () => {},
        }),
      ),
    );
    mounted.push(() => {
      root.unmount();
      target.remove();
    });
    const card = target.querySelector<HTMLElement>('.znote-link-hover-missing')!;
    expect(card.style.left).toBe(`${1000 - 340 - 8}px`);
    expect(card.dataset.hoverPlacement).toBe('above');
  });
});
