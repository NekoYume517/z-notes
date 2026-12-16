import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it } from 'vitest';
import ConfirmPopover from './ConfirmPopover';

interface Harness {
  target: HTMLElement;
  confirms: number[];
  cancels: number[];
  destroy: () => void;
  popover: () => HTMLElement;
  buttons: () => HTMLButtonElement[];
  cancel: () => HTMLButtonElement;
  confirm: () => HTMLButtonElement;
}

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
  document.body.innerHTML = '';
});

function mount(
  props: Partial<{
    x: number;
    y: number;
    heading: string;
    detail: string;
    confirmLabel: string;
    cancelLabel: string;
  }> = {},
): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const confirms: number[] = [];
  const cancels: number[] = [];
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(ConfirmPopover, {
        x: props.x ?? 40,
        y: props.y ?? 60,
        heading: props.heading ?? '文件夹“工作”将会被放入回收站',
        detail: props.detail ?? '30天内可恢复或在回收站中永久删除',
        confirmLabel: props.confirmLabel,
        cancelLabel: props.cancelLabel,
        onconfirm: () => confirms.push(Date.now()),
        oncancel: () => cancels.push(Date.now()),
      }),
    ),
  );
  let destroyed = false;
  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    root.unmount();
    target.remove();
  };
  cleanup = destroy;
  return {
    target,
    confirms,
    cancels,
    destroy,
    popover: () => document.querySelector('[role="alertdialog"]') as HTMLElement,
    buttons: () => Array.from(document.querySelectorAll<HTMLButtonElement>('.confirm-popover-actions button')),
    cancel: () => document.querySelector<HTMLButtonElement>('.confirm-popover-actions button.cancel')!,
    confirm: () => document.querySelector<HTMLButtonElement>('.confirm-popover-actions button.danger')!,
  };
}

function press(target: EventTarget, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  flushSync(() => target.dispatchEvent(event));
  return event;
}

describe('ConfirmPopover', () => {
  it('renders an alertdialog with the heading, detail and left cancel / right danger confirm', () => {
    const h = mount();
    const popover = h.popover();
    expect(popover).not.toBeNull();
    expect(popover.classList.contains('confirm-popover')).toBe(true);
    const headingId = popover.getAttribute('aria-labelledby')!;
    const detailId = popover.getAttribute('aria-describedby')!;
    expect(document.getElementById(headingId)?.textContent).toBe('文件夹“工作”将会被放入回收站');
    expect(document.getElementById(detailId)?.textContent).toBe('30天内可恢复或在回收站中永久删除');
    // No modal layer, scrim or dropdown is involved.
    expect(document.querySelector('.dialog-layer')).toBeNull();
    expect(document.querySelector('.dialog-scrim')).toBeNull();
    expect(document.querySelector('select')).toBeNull();
    // Cancel comes before confirm in the DOM and in the action row.
    const buttons = h.buttons();
    expect(buttons.map((b) => b.textContent)).toEqual(['取消', '确认']);
    expect(buttons[0].classList.contains('cancel')).toBe(true);
    expect(buttons[1].classList.contains('danger')).toBe(true);
    expect(buttons[0].compareDocumentPosition(buttons[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('anchors at the given cursor position and clamps inside the viewport', () => {
    const h = mount({ x: 40, y: 60 });
    expect(h.popover().style.left).toBe('40px');
    expect(h.popover().style.top).toBe('60px');
    h.destroy();

    const edge = mount({ x: 5000, y: 5000 });
    const left = parseFloat(edge.popover().style.left);
    const top = parseFloat(edge.popover().style.top);
    expect(left).toBeLessThanOrEqual(window.innerWidth - 300 - 4);
    expect(top).toBeLessThanOrEqual(window.innerHeight - 132 - 4);
    expect(left).toBeGreaterThanOrEqual(4);
    expect(top).toBeGreaterThanOrEqual(4);
  });

  it('focuses 取消 by default and traps Tab between the two buttons', () => {
    const h = mount();
    expect(document.activeElement).toBe(h.cancel());

    // Tab from cancel -> confirm; Tab from confirm wraps to cancel.
    press(document.activeElement!, 'Tab');
    expect(document.activeElement).toBe(h.confirm());
    press(document.activeElement!, 'Tab');
    expect(document.activeElement).toBe(h.cancel());

    // Shift+Tab from cancel wraps to confirm, and back.
    press(document.activeElement!, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(h.confirm());
    press(document.activeElement!, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(h.cancel());
  });

  it('triggers confirm / cancel from the buttons', () => {
    const h = mount();
    flushSync(() => h.confirm().dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(h.confirms).toHaveLength(1);
    expect(h.cancels).toHaveLength(0);
    h.destroy();

    const second = mount();
    flushSync(() => second.cancel().dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(second.confirms).toHaveLength(0);
    expect(second.cancels).toHaveLength(1);
  });

  it('cancels on Escape and stops the event from reaching global listeners', () => {
    const h = mount();
    let globalEscapes = 0;
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape') globalEscapes += 1;
    };
    window.addEventListener('keydown', listener);
    try {
      press(document.activeElement!, 'Escape');
      expect(h.cancels).toHaveLength(1);
      expect(h.confirms).toHaveLength(0);
      expect(globalEscapes).toBe(0);
    } finally {
      window.removeEventListener('keydown', listener);
    }
  });

  it('cancels on an outside pointer press but not an inside one', () => {
    const h = mount();
    flushSync(() => {
      h.cancel().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(h.cancels).toHaveLength(0);
    flushSync(() => {
      h.popover().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(h.cancels).toHaveLength(0);
    flushSync(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(h.cancels).toHaveLength(1);
    expect(h.confirms).toHaveLength(0);
  });

  it('returns focus to the previously focused element when it closes', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    const h = mount();
    expect(document.activeElement).toBe(h.cancel());
    h.destroy();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('allows custom button labels', () => {
    const h = mount({ confirmLabel: '放入回收站', cancelLabel: '再想想' });
    expect(h.buttons().map((b) => b.textContent)).toEqual(['再想想', '放入回收站']);
  });
});
