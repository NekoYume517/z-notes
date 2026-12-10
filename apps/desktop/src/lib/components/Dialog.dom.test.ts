/**
 * Dialog behaviour in a real DOM (N62 rework).
 *
 * Vitest resolves bare `svelte` through its server entry, where `mount` is
 * unavailable, so this file points the component's own `svelte` import at the
 * client runtime (same technique as
 * `features/editor/source/exitContract.test.ts`). The dialog is then mounted
 * and driven through actual DOM events:
 *
 * * IME composition: Enter during, and immediately after, composition must not
 *   commit the pinyin (WebKit reports `isComposing === false` there);
 * * backdrop: a press inside the panel that ends on the backdrop keeps the
 *   draft; only presses that start and end on the backdrop dismiss;
 * * Tab cycles inside the panel, including from the panel itself;
 * * Escape closes, even when focus has left the panel;
 * * focus returns to the trigger on close;
 * * confirm is disabled while a required value is empty.
 */
// Vitest resolves bare `svelte` through its server entry, where lifecycle
// hooks and `mount` are unavailable. Point the component's own `svelte` import
// at the client runtime so it mounts for real in jsdom.
vi.mock('svelte', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../node_modules/svelte/src/index-client.js');
});
// The compiler prepends this side-effect import; its server entry is a no-op,
// so point it at the client one that installs the DOM operations.
vi.mock('svelte/internal/init-operations', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../node_modules/svelte/src/internal/init-operations.js');
});

// @ts-expect-error -- file-path import of the package's client entry
import { flushSync, mount, unmount } from '../../../node_modules/svelte/src/index-client.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import Dialog from './Dialog.svelte';
import { resolvePromptConfig, type PromptDialogConfig } from './promptDialog';

interface Harness {
  target: HTMLElement;
  confirmed: string[][];
  cancels: number[];
  destroy: () => void;
  panel: () => HTMLElement;
  layer: () => HTMLElement;
  inputs: () => HTMLInputElement[];
  firstInput: () => HTMLInputElement;
  confirmButton: () => HTMLButtonElement;
  cancelButton: () => HTMLButtonElement;
}

function mountDialog(config: PromptDialogConfig): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const confirmed: string[][] = [];
  const cancels: number[] = [];
  const instance = mount(Dialog as never, {
    target,
    props: {
      config: resolvePromptConfig(config),
      onconfirm: (value: string, extra: string[]) => confirmed.push([value, ...extra]),
      oncancel: () => cancels.push(Date.now()),
    } as never,
  });
  flushSync();

  let destroyed = false;
  const query = <T extends Element>(selector: string): T =>
    target.querySelector(selector) as T;

  return {
    target,
    confirmed,
    cancels,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      unmount(instance);
      target.remove();
    },
    panel: () => query<HTMLElement>('[role="dialog"]'),
    layer: () => query<HTMLElement>('.dialog-layer'),
    inputs: () => Array.from(target.querySelectorAll<HTMLInputElement>('input.dialog-field')),
    firstInput: () => query<HTMLInputElement>('input.dialog-field'),
    confirmButton: () => query<HTMLButtonElement>('button[type="submit"]'),
    cancelButton: () => query<HTMLButtonElement>('.dialog-actions button'),
  };
}

function key(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  flushSync(() => target.dispatchEvent(event));
  return event;
}

/** Enter, optionally flagged the way an IME reports it. */
function enter(
  target: EventTarget,
  flags: { isComposing?: boolean; keyCode?: number } = {},
): void {
  const event = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  });
  // jsdom derives these from `key`; an IME Enter needs them set explicitly.
  if (flags.isComposing !== undefined) {
    Object.defineProperty(event, 'isComposing', { value: flags.isComposing });
  }
  if (flags.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: flags.keyCode });
  }
  flushSync(() => target.dispatchEvent(event));
}

function type(input: HTMLInputElement, value: string): void {
  flushSync(() => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function composition(target: EventTarget, type: 'compositionstart' | 'compositionend'): void {
  flushSync(() => target.dispatchEvent(new Event(type, { bubbles: true })));
}

function pointer(target: Element, type: 'pointerdown' | 'pointerup'): void {
  flushSync(() => target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true })));
}

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe('Dialog IME guard', () => {
  it('does not submit while a composition is active', () => {
    const h = mountDialog({ title: '重命名', initialValue: 'ni', confirmLabel: '重命名' });
    cleanup = h.destroy;
    const input = h.firstInput();

    composition(input, 'compositionstart');
    enter(input, { isComposing: true });

    expect(h.confirmed).toHaveLength(0);
    expect(h.cancels).toHaveLength(0);
  });

  it('ignores an Enter that arrives right after compositionend (WebKit)', () => {
    const h = mountDialog({ title: '重命名', initialValue: 'ni', confirmLabel: '重命名' });
    cleanup = h.destroy;
    const input = h.firstInput();

    composition(input, 'compositionstart');
    composition(input, 'compositionend');
    // WebKit reports this Enter with isComposing === false; the grace window
    // must still keep the pinyin out of the submitted title.
    enter(input);

    expect(h.confirmed).toHaveLength(0);
    expect(h.cancels).toHaveLength(0);
  });

  it('treats keyCode 229 as an IME key', () => {
    const h = mountDialog({ title: '重命名', initialValue: 'ni', confirmLabel: '重命名' });
    cleanup = h.destroy;

    enter(h.firstInput(), { keyCode: 229 });

    expect(h.confirmed).toHaveLength(0);
  });

  it('submits a plain Enter when no composition is involved', () => {
    const h = mountDialog({ title: '重命名', initialValue: '旧名', confirmLabel: '重命名' });
    cleanup = h.destroy;

    enter(h.firstInput());

    expect(h.confirmed).toEqual([['旧名']]);
  });
});

describe('Dialog backdrop dismissal', () => {
  it('keeps the draft when a press inside the panel ends on the backdrop', () => {
    const h = mountDialog({ title: '重命名', initialValue: '旧名', confirmLabel: '重命名' });
    cleanup = h.destroy;

    pointer(h.firstInput(), 'pointerdown');
    pointer(h.layer(), 'pointerup');

    expect(h.cancels).toHaveLength(0);
  });

  it('keeps the dialog when a backdrop press ends inside the panel', () => {
    const h = mountDialog({ title: '重命名', initialValue: '旧名', confirmLabel: '重命名' });
    cleanup = h.destroy;

    pointer(h.layer(), 'pointerdown');
    pointer(h.firstInput(), 'pointerup');

    expect(h.cancels).toHaveLength(0);
  });

  it('dismisses when both press and release happen on the backdrop', () => {
    const h = mountDialog({ title: '重命名', initialValue: '旧名', confirmLabel: '重命名' });
    cleanup = h.destroy;

    pointer(h.layer(), 'pointerdown');
    pointer(h.layer(), 'pointerup');

    expect(h.cancels).toHaveLength(1);
  });
});

describe('Dialog focus trap', () => {
  it('cycles Tab between the first and last control', () => {
    const h = mountDialog({ title: '重命名', initialValue: '旧名', confirmLabel: '重命名' });
    cleanup = h.destroy;
    const first = h.firstInput();
    const last = h.confirmButton();

    last.focus();
    key(last, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    first.focus();
    key(first, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it('treats the panel itself as both ends of the trap', () => {
    const h = mountDialog({ title: '重命名', initialValue: '旧名', confirmLabel: '重命名' });
    cleanup = h.destroy;
    const panel = h.panel();
    const first = h.firstInput();
    const last = h.confirmButton();

    panel.focus();
    key(panel, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    panel.focus();
    key(panel, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
  });
});

describe('Dialog Escape and focus return', () => {
  it('closes on Escape from a field', () => {
    const h = mountDialog({ title: '重命名', initialValue: '旧名', confirmLabel: '重命名' });
    cleanup = h.destroy;

    key(h.firstInput(), { key: 'Escape' });

    expect(h.cancels).toHaveLength(1);
  });

  it('closes on Escape even when focus has left the panel, without double-cancelling', () => {
    const h = mountDialog({ title: '重命名', initialValue: '旧名', confirmLabel: '重命名' });
    cleanup = h.destroy;

    (document.activeElement as HTMLElement | null)?.blur();
    key(document.body, { key: 'Escape' });

    expect(h.cancels).toHaveLength(1);
  });

  it('returns focus to the element that opened it', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();

    const h = mountDialog({ title: '重命名', initialValue: '旧名', confirmLabel: '重命名' });
    expect(document.activeElement).toBe(h.firstInput());

    h.destroy();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});

describe('Dialog value contract', () => {
  it('disables confirm while the value is empty', () => {
    const h = mountDialog({ title: '新建笔记', confirmLabel: '新建' });
    cleanup = h.destroy;

    expect(h.confirmButton().disabled).toBe(true);

    type(h.firstInput(), '草稿');
    expect(h.confirmButton().disabled).toBe(false);
  });

  it('submits every field of a two-field prompt', () => {
    const h = mountDialog({
      title: '插入链接',
      label: '链接地址',
      initialValue: 'https://a.example',
      confirmLabel: '插入',
      fields: [{ label: '显示文字', optional: true }],
    });
    cleanup = h.destroy;
    const [url, text] = h.inputs();

    type(text, '示例');
    enter(url);

    expect(h.confirmed).toEqual([['https://a.example', '示例']]);
  });

  it('offers a colour palette instead of free-form colour input', () => {
    const h = mountDialog({
      title: '设置标签颜色',
      label: '颜色',
      swatches: ['#111111', '#222222'],
      confirmLabel: '应用',
    });
    cleanup = h.destroy;

    const swatches = Array.from(h.target.querySelectorAll<HTMLButtonElement>('.dialog-swatch'));
    expect(swatches).toHaveLength(3);
    expect(h.confirmButton().disabled).toBe(false);

    flushSync(() => swatches[1].click());
    flushSync(() => h.confirmButton().click());

    expect(h.confirmed).toEqual([['#111111']]);
  });

  it('submits a custom colour picked outside the palette', () => {
    const h = mountDialog({
      title: '设置标签颜色',
      label: '颜色',
      swatches: ['#111111', '#222222'],
      confirmLabel: '应用',
    });
    cleanup = h.destroy;
    const custom = h.target.querySelector<HTMLInputElement>('input.dialog-color');
    expect(custom).not.toBeNull();

    type(custom!, '#123456');
    expect(h.confirmButton().disabled).toBe(false);

    flushSync(() => h.confirmButton().click());
    expect(h.confirmed).toEqual([['#123456']]);
  });

  it('keeps a prefilled colour outside the palette and submits it unchanged', () => {
    const h = mountDialog({
      title: '设置标签颜色',
      label: '颜色',
      initialValue: '#abcdef',
      swatches: ['#111111'],
      confirmLabel: '应用',
    });
    cleanup = h.destroy;
    const custom = h.target.querySelector<HTMLInputElement>('input.dialog-color');

    // The prefill survived resolvePromptConfig and is visible in the picker.
    expect(custom?.value).toBe('#abcdef');
    expect(h.confirmButton().disabled).toBe(false);

    flushSync(() => h.confirmButton().click());
    expect(h.confirmed).toEqual([['#abcdef']]);
  });

  it('cancels from the cancel button', () => {
    const h = mountDialog({ title: '重命名', initialValue: '旧名', confirmLabel: '重命名' });
    cleanup = h.destroy;

    flushSync(() => h.cancelButton().click());

    expect(h.cancels).toHaveLength(1);
  });
});
