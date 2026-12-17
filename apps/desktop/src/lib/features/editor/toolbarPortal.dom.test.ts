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
    const moreButton = () =>
      toolbar.querySelector<HTMLButtonElement>('[aria-label="更多工具"]')!;
    expect(moreButton().classList.contains('collapsed')).toBe(true);
    expect(toolbar.querySelector('[data-role="attachment"]')?.classList.contains('collapsed')).toBe(
      false,
    );
    const observer = FakeResizeObserver.instances[0];

    // Narrow host: the lowest-weight tools collapse into "更多" (staying mounted
    // so the CSS width/opacity transitions can animate smoothly).
    setWidths(slot, 360, 360);
    flushSync(() => observer.trigger());
    expect(moreButton().classList.contains('collapsed')).toBe(false);
    expect(moreButton().getAttribute('aria-hidden')).toBeNull();
    expect(toolbar.querySelector('[data-role="undo"]')?.classList.contains('collapsed')).toBe(false);
    // hr / attachment / math / details-toggle / callout / table / codeblock / quote / strike / task / indent /
    // outdent / h3 / inlinecode / link are hidden at this width.
    for (const key of ['hr', 'attachment', 'math', 'details-toggle', 'callout', 'table', 'codeblock', 'quote', 'strike', 'task', 'indent', 'outdent', 'align-left', 'align-center', 'align-right', 'h3', 'inlinecode', 'link']) {
      const button = toolbar.querySelector<HTMLElement>(`[data-role="${key}"]`)!;
      expect(button.classList.contains('collapsed'), key).toBe(true);
      expect(button.getAttribute('aria-hidden'), key).toBe('true');
      expect(button.tabIndex, key).toBe(-1);
    }
    // Original visual order is preserved.
    const visibleRoles = [...toolbar.querySelectorAll<HTMLElement>('button[data-role]')]
      .filter((button) => !button.classList.contains('collapsed') && button.dataset.role !== 'overflow')
      .map((button) => button.dataset.role);
    expect(visibleRoles).toEqual(['undo', 'redo', 'h1', 'h2', 'bold', 'italic', 'ordered', 'bullet']);

    flushSync(() => moreButton().click());
    const menu = document.querySelector<HTMLElement>('.znote-toolbar-overflow-menu');
    expect(menu).not.toBeNull();
    expect(menu?.classList.contains('znote-context-menu')).toBe(true);
    expect(menu?.textContent).toContain('附件');
    expect(menu?.querySelectorAll('.znote-context-menu-item-vertical').length).toBe(18);
    flushSync(() => menu?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(document.querySelector('.znote-toolbar-overflow-menu')).toBeNull();

    // Wide again: every tool is back and the overflow trigger collapses.
    setWidths(slot, 900, 900);
    flushSync(() => observer.trigger());
    expect(moreButton().classList.contains('collapsed')).toBe(true);
    expect(toolbar.querySelector('[data-role="attachment"]')?.classList.contains('collapsed')).toBe(
      false,
    );
  });

  it('caps a remembered width to the docked slot but does not cap it while floating', () => {
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    const mountSlot = (position: string | null) => {
      window.localStorage.setItem('znotes.formatToolbar.width', '900');
      if (position) {
        window.localStorage.setItem('znotes.formatToolbar.position', position);
      }
      const target = document.createElement('div');
      const slot = document.createElement('div');
      slot.className = 'editor-header-toolbar-slot';
      document.body.append(target, slot);
      const root = createRoot(target);
      flushSync(() => root.render(createElement(Editor, { toolbarSlot: slot } as never)));
      cleanups.push(() => {
        flushSync(() => root.unmount());
        target.remove();
        slot.remove();
      });
      const wrap = slot.querySelector<HTMLElement>('.znote-toolbar-wrap')!;
      const toolbar = slot.querySelector<HTMLElement>('[aria-label="格式工具栏"]')!;
      const observer = FakeResizeObserver.instances[FakeResizeObserver.instances.length - 1];
      setWidths(slot, 360, 360);
      flushSync(() => observer.trigger());
      return { wrap, toolbar };
    };

    // Docked: a 700px remembered width is clamped to the 360px slot and the
    // lower-weight tools move into "更多" so the bar remains one row.
    const docked = mountSlot(null);
    expect(docked.wrap.classList.contains('floating')).toBe(false);
    expect(docked.wrap.style.width).toBe('360px');
    expect(
      docked.toolbar.querySelector('[data-role="attachment"]')?.classList.contains('collapsed'),
    ).toBe(true);

    // Floating: the same 900px width is kept untouched (not capped to 360px)
    // and every tool stays visible because the bar itself is unbounded.
    window.localStorage.clear();
    const floating = mountSlot(JSON.stringify({ left: 40, top: 40 }));
    expect(floating.wrap.classList.contains('floating')).toBe(true);
    expect(floating.wrap.style.width).toBe('900px');
    expect(
      floating.toolbar.querySelector('[data-role="attachment"]')?.classList.contains('collapsed'),
    ).toBe(false);
  });
});
