import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import CreatedAtField, {
  combineLocalDateTime,
  formatCreatedAt,
  type CreatedAtFieldProps,
} from './CreatedAtField';

const STORED = '2026-12-15T03:00:00.000Z';

const mounted: Array<() => void> = [];
afterEach(() => {
  while (mounted.length) mounted.pop()?.();
});

const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

function type(input: HTMLInputElement, value: string): void {
  flushSync(() => {
    setNativeValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function localParts(date: Date): { date: string; time: string } {
  return {
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
  };
}

function mount(overrides: Partial<CreatedAtFieldProps> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  const props: CreatedAtFieldProps = {
    value: STORED,
    onChange: vi.fn(async () => true),
    ...overrides,
  };
  function render(next: Partial<CreatedAtFieldProps> = {}) {
    Object.assign(props, next);
    flushSync(() => root.render(createElement(CreatedAtField, props)));
  }
  render();
  mounted.push(() => {
    root.unmount();
    target.remove();
  });
  return { target, props, render };
}

function trigger(target: HTMLElement): HTMLButtonElement {
  const button = target.querySelector<HTMLButtonElement>('.created-at-trigger');
  if (!button) throw new Error('no created-at trigger');
  return button;
}

function dialog(target: HTMLElement): HTMLElement | null {
  return target.querySelector<HTMLElement>('.created-at-popover');
}

function dateInput(target: HTMLElement): HTMLInputElement {
  const input = target.querySelector<HTMLInputElement>('input[type="date"]');
  if (!input) throw new Error('no date input');
  return input;
}

function timeInput(target: HTMLElement): HTMLInputElement {
  const input = target.querySelector<HTMLInputElement>('input[type="time"]');
  if (!input) throw new Error('no time input');
  return input;
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error(`no button ${text}`);
  return found;
}

describe('CreatedAtField helpers', () => {
  it('formats a stored UTC timestamp in local time and tolerates invalid values', () => {
    const local = localParts(new Date(STORED));
    expect(formatCreatedAt(STORED)).toBe(`创建于 ${local.date} ${local.time}`);
    expect(formatCreatedAt('')).toBe('创建于 —');
    expect(formatCreatedAt('not-a-timestamp')).toBe('创建于 —');
  });

  it('converts local date + time inputs to a UTC ISO string and rejects bad values', () => {
    const expected = new Date(2026, 0, 2, 9, 5, 0, 0).toISOString();
    expect(combineLocalDateTime('2026-01-02', '09:05')).toBe(expected);
    expect(combineLocalDateTime('2024-02-29', '23:59')).toBe(
      new Date(2024, 1, 29, 23, 59, 0, 0).toISOString(),
    );
    expect(combineLocalDateTime('2026-01-02', '09:05:30')).toBe(
      new Date(2026, 0, 2, 9, 5, 30, 0).toISOString(),
    );
    for (const [date, time] of [
      ['', '09:05'],
      ['2026-01-02', ''],
      ['2024-02-30', '09:05'],
      ['2023-02-29', '09:05'],
      ['2026-13-01', '09:05'],
      ['2026-01-02', '24:00'],
      ['2026-01-02', '09:60'],
      ['not-a-date', '09:05'],
      ['2026-1-2', '09:05'],
    ]) {
      expect(combineLocalDateTime(date, time), `${date} ${time}`).toBeNull();
    }
  });
});

describe('CreatedAtField', () => {
  it('shows the local creation time and opens a prefilled date/time dialog', () => {
    const { target } = mount();
    const local = localParts(new Date(STORED));
    const button = trigger(target);
    expect(button.textContent).toContain(`创建于 ${local.date} ${local.time}`);
    expect(button.getAttribute('aria-label')).toBe('修改创建时间');
    expect(button.getAttribute('title')).toBe('修改创建时间');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(dialog(target)).toBeNull();

    flushSync(() => button.click());
    expect(dialog(target)).not.toBeNull();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(dateInput(target).value).toBe(local.date);
    expect(timeInput(target).value).toBe(local.time);
    expect(document.activeElement).toBe(dateInput(target));
  });

  it('submits the local date/time as the matching UTC ISO string', async () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ onChange });
    flushSync(() => trigger(target).click());
    type(dateInput(target), '2026-01-02');
    type(timeInput(target), '09:05');
    flushSync(() => buttonByText(target, '确定').click());

    await vi.waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(new Date(2026, 0, 2, 9, 5, 0, 0).toISOString());
    });
    await vi.waitFor(() => {
      expect(dialog(target)).toBeNull();
    });
  });

  it('confirms with Enter inside an input', async () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ onChange });
    flushSync(() => trigger(target).click());
    type(dateInput(target), '2025-06-07');
    type(timeInput(target), '18:45');
    flushSync(() => {
      timeInput(target).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    await vi.waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(new Date(2025, 5, 7, 18, 45, 0, 0).toISOString());
    });
  });

  it('does not submit when the date or time is empty, and reports the error', async () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ onChange });
    flushSync(() => trigger(target).click());
    type(dateInput(target), '');
    flushSync(() => buttonByText(target, '确定').click());
    expect(onChange).not.toHaveBeenCalled();
    expect(dialog(target)).not.toBeNull();
    expect(target.querySelector('[role="alert"]')?.textContent).toContain('有效的日期和时间');

    // Empty time is rejected the same way.
    type(dateInput(target), '2026-01-02');
    type(timeInput(target), '');
    flushSync(() => buttonByText(target, '确定').click());
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps the popover open and shows an error when saving fails', async () => {
    const onChange = vi.fn(async () => false);
    const { target } = mount({ onChange });
    flushSync(() => trigger(target).click());
    flushSync(() => buttonByText(target, '确定').click());
    await vi.waitFor(() => {
      expect(target.querySelector('[role="alert"]')?.textContent).toContain('修改失败');
    });
    expect(dialog(target)).not.toBeNull();
    expect(trigger(target).getAttribute('aria-expanded')).toBe('true');
  });

  it('closes on cancel, Escape and an outside pointer press without saving', () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ onChange });
    const focusSpy = vi.spyOn(trigger(target), 'focus');

    // Cancel button.
    flushSync(() => trigger(target).click());
    flushSync(() => buttonByText(target, '取消').click());
    expect(dialog(target)).toBeNull();
    expect(focusSpy).toHaveBeenCalled();

    // Escape closes and restores focus to the trigger.
    focusSpy.mockClear();
    flushSync(() => trigger(target).click());
    flushSync(() => {
      dialog(target)!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(dialog(target)).toBeNull();
    expect(focusSpy).toHaveBeenCalled();

    // Outside pointerdown closes; pointerdown inside the popover keeps it open.
    flushSync(() => trigger(target).click());
    flushSync(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(dialog(target)).toBeNull();

    flushSync(() => trigger(target).click());
    flushSync(() => {
      timeInput(target).dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(dialog(target)).not.toBeNull();

    expect(onChange).not.toHaveBeenCalled();
  });

  it('renders the fallback label for an invalid stored value and opens empty inputs', () => {
    const { target, render } = mount({ value: 'broken' });
    expect(trigger(target).textContent).toContain('创建于 —');
    flushSync(() => trigger(target).click());
    expect(dateInput(target).value).toBe('');
    expect(timeInput(target).value).toBe('');
    render({ value: STORED });
    const local = localParts(new Date(STORED));
    expect(trigger(target).textContent).toContain(`创建于 ${local.date} ${local.time}`);
  });
});
