/**
 * Format toolbar portal + responsive metrics.
 *
 * Covers the shell layout change: the toolbar can be portaled into a header
 * slot (and falls back inline when no slot is supplied), and the compact /
 * scrollable decisions follow the toolbar's real container width so nothing is
 * clipped without a menu entry once the bar moves above the title.
 */
import { flushSync, mount, unmount } from './testEditor';

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () => [new DOMRect(8, 20, 40, 18)] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(8, 20, 40, 18);
}
if (typeof window !== 'undefined') window.scrollBy = () => {};
if (typeof Element !== 'undefined') Element.prototype.scrollIntoView = () => {};

import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import Editor from './Editor';

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  observed: Element[] = [];
  constructor(private readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this);
  }
  observe(target: Element): void {
    this.observed.push(target);
  }
  unobserve(): void {}
  disconnect(): void {
    this.observed = [];
  }
  trigger(): void {
    this.callback([], this as unknown as ResizeObserver);
  }
}

const originalResizeObserver = globalThis.ResizeObserver;
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  FakeResizeObserver.instances = [];
  if (originalResizeObserver === undefined) {
    delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
  } else {
    globalThis.ResizeObserver = originalResizeObserver;
  }
});

function setWidths(element: HTMLElement, clientWidth: number, scrollWidth = clientWidth): void {
  Object.defineProperty(element, 'clientWidth', { configurable: true, value: clientWidth });
  Object.defineProperty(element, 'scrollWidth', { configurable: true, value: scrollWidth });
}

describe('editor format toolbar portal', () => {
  it('stays inline inside the editor when no slot is supplied', () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = mount(Editor as never, {
      target,
      props: { initialDoc: undefined } as never,
    });
    cleanups.push(() => {
      unmount(instance);
      target.remove();
    });
    flushSync();
    const toolbar = target.querySelector('[aria-label="格式工具栏"]');
    expect(toolbar).not.toBeNull();
    expect(target.querySelector('.znote-editor .znote-toolbar-wrap')).not.toBeNull();
  });

  it('portals into the header slot once one is provided and observes its width', () => {
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    const target = document.createElement('div');
    const slot = document.createElement('div');
    slot.className = 'editor-header-toolbar-slot';
    document.body.append(target, slot);
    const root: Root = createRoot(target);
    const render = (props: Record<string, unknown>) =>
      flushSync(() => root.render(createElement(Editor, props as never)));
    cleanups.push(() => {
      flushSync(() => root.unmount());
      target.remove();
      slot.remove();
    });

    render({});
    expect(target.querySelector('[aria-label="格式工具栏"]')).not.toBeNull();
    expect(slot.querySelector('[aria-label="格式工具栏"]')).toBeNull();

    render({ toolbarSlot: slot });
    // Moved out of the editor body and into the header slot.
    expect(target.querySelector('[aria-label="格式工具栏"]')).toBeNull();
    expect(slot.querySelector('[aria-label="格式工具栏"]')).not.toBeNull();
    expect(slot.querySelector('.znote-toolbar-wrap')).not.toBeNull();
    // The observer follows both the editor root and the slot it now fills.
    const observer = FakeResizeObserver.instances[0];
    expect(observer.observed).toContain(slot);
  });

  it('collapses trailing tools into a context-menu-styled overflow popup when the host is narrow', () => {
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    const target = document.createElement('div');
    const slot = document.createElement('div');
    document.body.append(target, slot);
    const root = createRoot(target);
    cleanups.push(() => {
      flushSync(() => root.unmount());
      target.remove();
      slot.remove();
    });
    flushSync(() =>
      root.render(createElement(Editor, { toolbarSlot: slot } as never)),
    );

    const toolbar = slot.querySelector<HTMLElement>('[aria-label="格式工具栏"]')!;
    expect(toolbar.querySelector('[aria-label="更多工具"]')).toBeNull();
    expect(toolbar.querySelector('[data-role="attachment"]')).not.toBeNull();
    const observer = FakeResizeObserver.instances[0];

    // Narrow host: the trailing tools collapse into the "更多" trigger.
    setWidths(slot, 360, 360);
    flushSync(() => observer.trigger());
    const trigger = toolbar.querySelector<HTMLButtonElement>('[aria-label="更多工具"]');
    expect(trigger).not.toBeNull();
    expect(toolbar.querySelector('[data-role="undo"]')).not.toBeNull();
    expect(toolbar.querySelector('[data-role="attachment"]')).toBeNull();

    flushSync(() => trigger?.click());
    const menu = document.querySelector<HTMLElement>('.znote-toolbar-overflow-menu');
    expect(menu).not.toBeNull();
    expect(menu?.classList.contains('znote-context-menu')).toBe(true);
    expect(menu?.textContent).toContain('附件');
    expect(menu?.querySelectorAll('.znote-context-menu-item-vertical').length).toBeGreaterThan(0);
    flushSync(() => menu?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(document.querySelector('.znote-toolbar-overflow-menu')).toBeNull();

    // Wide again: every tool is back and the overflow trigger disappears.
    setWidths(slot, 700, 700);
    flushSync(() => observer.trigger());
    expect(toolbar.querySelector('[aria-label="更多工具"]')).toBeNull();
    expect(toolbar.querySelector('[data-role="attachment"]')).not.toBeNull();
  });
});
