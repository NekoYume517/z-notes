import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import InlineRename from './InlineRename';

interface Harness {
  target: HTMLElement;
  input: () => HTMLInputElement;
  commits: string[];
  cancels: number[];
  destroy: () => void;
}

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

function mount(initialValue = '工作'): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const commits: string[] = [];
  const cancels: number[] = [];
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(InlineRename, {
        initialValue,
        onCommit: (title: string) => commits.push(title),
        onCancel: () => cancels.push(Date.now()),
      }),
    ),
  );
  let destroyed = false;
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    root.unmount();
    target.remove();
  };
  cleanup = destroy;
  return {
    target,
    input: () => target.querySelector('input.inline-rename-input') as HTMLInputElement,
    commits,
    cancels,
    destroy,
  };
}

const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

function type(input: HTMLInputElement, value: string): void {
  flushSync(() => {
    setNativeValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function key(
  target: EventTarget,
  init: KeyboardEventInit & { isComposing?: boolean; keyCode?: number },
): void {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  if (init.isComposing !== undefined) {
    Object.defineProperty(event, 'isComposing', { value: init.isComposing });
  }
  if (init.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: init.keyCode });
  }
  flushSync(() => target.dispatchEvent(event));
}

function blur(input: HTMLInputElement): void {
  flushSync(() => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
}

describe('InlineRename', () => {
  it('focuses the input and selects the current name on mount', () => {
    const h = mount('工作');
    const input = h.input();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('工作');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(2);
  });

  it('commits the trimmed title on Enter', () => {
    const h = mount('工作');
    const input = h.input();
    type(input, '  项目  ');
    key(input, { key: 'Enter' });
    expect(h.commits).toEqual(['项目']);
    expect(h.cancels).toHaveLength(0);
  });

  it('cancels on Escape without committing', () => {
    const h = mount('工作');
    const input = h.input();
    type(input, '项目');
    key(input, { key: 'Escape' });
    expect(h.commits).toHaveLength(0);
    expect(h.cancels).toHaveLength(1);
  });

  it('commits on blur (focusout)', () => {
    const h = mount('工作');
    const input = h.input();
    type(input, '项目');
    blur(input);
    expect(h.commits).toEqual(['项目']);
  });

  it('does not commit an empty, whitespace-only or unchanged name', () => {
    for (const next of ['', '   ', '工作']) {
      const h = mount('工作');
      const input = h.input();
      type(input, next);
      key(input, { key: 'Enter' });
      expect(h.commits).toHaveLength(0);
      expect(h.cancels).toHaveLength(1);
      h.destroy();
      cleanup = null;
    }
  });

  it('ignores Enter while an IME composition is active or just ended', () => {
    vi.useFakeTimers();
    try {
      const h = mount('工作');
      const input = h.input();
      type(input, 'xiangmu');

      flushSync(() =>
        input.dispatchEvent(new Event('compositionstart', { bubbles: true })),
      );
      key(input, { key: 'Enter', isComposing: true });
      expect(h.commits).toHaveLength(0);

      key(input, { key: 'Enter', keyCode: 229 });
      expect(h.commits).toHaveLength(0);

      // WebKit reports the Enter ending a composition as a plain Enter; the
      // grace window right after compositionend still keeps the pinyin out.
      flushSync(() =>
        input.dispatchEvent(new Event('compositionend', { bubbles: true })),
      );
      key(input, { key: 'Enter' });
      expect(h.commits).toHaveLength(0);

      vi.advanceTimersByTime(60);
      key(input, { key: 'Enter' });
      expect(h.commits).toEqual(['xiangmu']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops key and click events from reaching the tree / list container', () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const bubble = vi.fn();
    const root = createRoot(target);
    flushSync(() =>
      root.render(
        createElement(
          'div',
          { onKeyDown: bubble, onClick: bubble, onContextMenu: bubble },
          createElement(InlineRename, {
            initialValue: '工作',
            onCommit: vi.fn(),
            onCancel: vi.fn(),
          }),
        ),
      ),
    );
    cleanup = () => {
      root.unmount();
      target.remove();
    };
    const input = target.querySelector('input') as HTMLInputElement;
    key(input, { key: 'ArrowDown' });
    flushSync(() => input.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    flushSync(() =>
      input.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
    );
    expect(bubble).not.toHaveBeenCalled();
  });
});
