/**
 * Component-level tests for the external-link hover card content:
 * read-only rendering, empty-input cancel, save-failure handling, IME Enter
 * guards and focus hand-off.
 */
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import UrlHoverCard from './UrlHoverCard';

const URL_VALUE = 'https://example.com/docs';

interface Options {
  url?: string;
  readonly?: boolean;
  onSave?: (next: string) => boolean;
}

interface Harness {
  target: HTMLElement;
  saved: string[];
  opened: string[];
  editing: boolean[];
  focusEditor: number;
  input: () => HTMLInputElement | null;
  edit: () => HTMLButtonElement | null;
  open: () => HTMLButtonElement;
  setReadonly: (value: boolean) => void;
  destroy: () => void;
}

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

function mount(options: Options = {}): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const saved: string[] = [];
  const opened: string[] = [];
  const editing: boolean[] = [];
  const focusCalls = { count: 0 };
  const root = createRoot(target);
  const render = (readonly: boolean): void => {
    root.render(
      createElement(UrlHoverCard, {
        url: options.url ?? URL_VALUE,
        readonly,
        onOpen: (url: string) => opened.push(url),
        onSave: (next: string) => {
          saved.push(next);
          return options.onSave ? options.onSave(next) : true;
        },
        onEditingChange: (value: boolean) => editing.push(value),
        onFocusEditor: () => {
          focusCalls.count += 1;
        },
      }),
    );
  };
  flushSync(() => render(options.readonly ?? false));
  const destroy = () => {
    root.unmount();
    target.remove();
  };
  cleanup = destroy;
  return {
    target,
    saved,
    opened,
    editing,
    get focusEditor() {
      return focusCalls.count;
    },
    input: () => target.querySelector<HTMLInputElement>('.znote-url-input'),
    edit: () => target.querySelector<HTMLButtonElement>('.znote-url-edit'),
    open: () => target.querySelector<HTMLButtonElement>('.znote-url-open')!,
    setReadonly: (value: boolean) => {
      flushSync(() => render(value));
    },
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

function click(element: Element): void {
  flushSync(() =>
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })),
  );
}

function startEdit(h: Harness): HTMLInputElement {
  const edit = h.edit();
  expect(edit).not.toBeNull();
  click(edit!);
  const input = h.input();
  expect(input).not.toBeNull();
  return input!;
}

describe('UrlHoverCard', () => {
  it('renders the plain URL and open button but no edit affordance when read-only', () => {
    const h = mount({ readonly: true });
    const span = h.target.querySelector('.znote-url-text');
    expect(span?.tagName).toBe('SPAN');
    expect(span?.getAttribute('role')).toBe('tooltip');
    expect(span?.textContent).toBe(URL_VALUE);
    expect(h.edit()).toBeNull();
    expect(h.input()).toBeNull();

    click(span!);
    expect(h.input()).toBeNull();
    expect(h.editing).toEqual([]);

    const open = h.open();
    expect(open.getAttribute('aria-label')).toBe('在浏览器中打开');
    expect(open.getAttribute('title')).toBe('在浏览器中打开');
    click(open);
    expect(h.opened).toEqual([URL_VALUE]);
  });

  it('cancels the edit when the input is emptied and Enter is pressed', () => {
    const h = mount();
    const input = startEdit(h);
    type(input, '   ');
    key(input, { key: 'Enter' });
    expect(h.saved).toEqual([]);
    expect(h.input()).toBeNull();
    expect(h.edit()?.textContent).toBe(URL_VALUE);
    expect(h.editing).toEqual([true, false]);
    expect(h.focusEditor).toBe(1);
  });

  it('keeps editing with a retry message when saving fails, and abandons on blur', () => {
    const h = mount({ onSave: () => false });
    const input = startEdit(h);
    type(input, 'https://new.example/page');
    key(input, { key: 'Enter' });
    const error = h.target.querySelector('.znote-url-error');
    expect(error?.getAttribute('role')).toBe('alert');
    expect(error?.textContent).toBe('无法更新链接，请重试');
    expect(h.input()).toBe(input);
    expect(h.saved).toEqual(['https://new.example/page']);
    expect(h.editing).toEqual([true]);

    flushSync(() => input.blur());
    expect(h.input()).toBeNull();
    expect(h.edit()?.textContent).toBe(URL_VALUE);
    expect(h.target.querySelector('.znote-url-error')).toBeNull();
    expect(h.editing).toEqual([true, false]);
  });

  it('returns focus to the editor on Enter and Escape, but not on blur', () => {
    const h = mount();
    let input = startEdit(h);
    key(input, { key: 'Escape' });
    expect(h.focusEditor).toBe(1);
    expect(h.input()).toBeNull();

    input = startEdit(h);
    type(input, URL_VALUE.replace('docs', 'guide'));
    key(input, { key: 'Enter' });
    expect(h.focusEditor).toBe(2);
    expect(h.saved).toEqual(['https://example.com/guide']);

    input = startEdit(h);
    type(input, 'https://example.com/blur');
    flushSync(() => input.blur());
    expect(h.saved).toEqual(['https://example.com/guide', 'https://example.com/blur']);
    expect(h.focusEditor).toBe(2);
  });

  it('ends the edit hold without saving when the card turns read-only mid-edit', () => {
    const h = mount();
    const input = startEdit(h);
    type(input, 'https://example.com/next');
    expect(h.editing).toEqual([true]);

    h.setReadonly(true);
    expect(h.input()).toBeNull();
    expect(h.edit()).toBeNull();
    expect(h.target.querySelector('.znote-url-text')?.tagName).toBe('SPAN');
    expect(h.target.querySelector('.znote-url-text')?.textContent).toBe(URL_VALUE);
    // The parent must be told editing stopped so the hover hold is released,
    // and the pending draft must not be saved.
    expect(h.editing).toEqual([true, false]);
    expect(h.saved).toEqual([]);
  });

  it('ignores Enter during and just after an IME composition', () => {
    vi.useFakeTimers();
    try {
      const h = mount();
      const input = startEdit(h);
      type(input, 'https://example.com/ime');

      flushSync(() =>
        input.dispatchEvent(new Event('compositionstart', { bubbles: true })),
      );
      key(input, { key: 'Enter', isComposing: true });
      key(input, { key: 'Enter', keyCode: 229 });
      expect(h.saved).toEqual([]);

      flushSync(() =>
        input.dispatchEvent(new Event('compositionend', { bubbles: true })),
      );
      key(input, { key: 'Enter' });
      expect(h.saved).toEqual([]);
      expect(h.input()).toBe(input);

      vi.advanceTimersByTime(60);
      key(input, { key: 'Enter' });
      expect(h.saved).toEqual(['https://example.com/ime']);
      expect(h.input()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
