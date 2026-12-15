import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ICONS } from '../../design/icon/icons';
import CreatedAtField, {
  combineLocalDateTime,
  formatDatePart,
  formatTimePart,
  localDateInput,
  localTimeInput,
  parseCreatedAt,
  type CreatedAtFieldProps,
} from './CreatedAtField';

const STORED = '2026-12-15T03:00:00.000Z';

const mounted: Array<() => void> = [];
afterEach(() => {
  while (mounted.length) mounted.pop()?.();
});

const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

function pick(input: HTMLInputElement, value: string): void {
  flushSync(() => {
    setNativeValue.call(input, value);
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

function dateButton(target: HTMLElement): HTMLButtonElement {
  const button = target.querySelector<HTMLButtonElement>('.created-at-date');
  if (!button) throw new Error('no created-at date button');
  return button;
}

function timeButton(target: HTMLElement): HTMLButtonElement {
  const button = target.querySelector<HTMLButtonElement>('.created-at-time');
  if (!button) throw new Error('no created-at time button');
  return button;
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

function stubShowPicker(input: HTMLInputElement, spy = vi.fn()): ReturnType<typeof vi.fn> {
  Object.defineProperty(input, 'showPicker', { value: spy, configurable: true });
  return spy;
}

describe('CreatedAtField helpers', () => {
  it('parses a stored UTC timestamp and tolerates empty or invalid values', () => {
    const parsed = parseCreatedAt(STORED);
    expect(parsed).toBeInstanceOf(Date);
    expect(parsed?.toISOString()).toBe(STORED);
    expect(parseCreatedAt('')).toBeNull();
    expect(parseCreatedAt('not-a-timestamp')).toBeNull();
  });

  it('formats local date and time input values with zero padding', () => {
    const date = new Date(2026, 0, 2, 9, 5, 0, 0);
    expect(localDateInput(date)).toBe('2026-01-02');
    expect(localTimeInput(date)).toBe('09:05');
  });

  it('formats the displayed date and time parts in local time with fallbacks', () => {
    const local = localParts(new Date(STORED));
    expect(formatDatePart(STORED)).toBe(local.date);
    expect(formatTimePart(STORED)).toBe(local.time);
    expect(formatDatePart('')).toBe('—');
    expect(formatDatePart('not-a-timestamp')).toBe('—');
    expect(formatTimePart('')).toBe('—');
    expect(formatTimePart('not-a-timestamp')).toBe('—');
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
  it('renders separate date and time buttons with calendar/clock icons and no combined label', () => {
    const { target } = mount();
    const local = localParts(new Date(STORED));

    expect(target.querySelectorAll('.created-at-trigger')).toHaveLength(2);
    expect(target.textContent).not.toContain('创建于');
    expect(target.querySelector('.created-at-popover')).toBeNull();

    const dateBtn = dateButton(target);
    expect(dateBtn.textContent).toBe(local.date);
    expect(dateBtn.getAttribute('aria-label')).toBe(`修改创建日期，当前 ${local.date}`);
    expect(dateBtn.getAttribute('title')).toBe('点击修改日期');
    expect(dateBtn.querySelector('svg path')?.getAttribute('d')).toBe(ICONS.calendar.paths[0]);

    const timeBtn = timeButton(target);
    expect(timeBtn.textContent).toBe(local.time);
    expect(timeBtn.getAttribute('aria-label')).toBe(`修改创建时间，当前 ${local.time}`);
    expect(timeBtn.getAttribute('title')).toBe('点击修改时间');
    expect(timeBtn.querySelector('svg path')?.getAttribute('d')).toBe(ICONS.clock.paths[0]);

    expect(dateInput(target).value).toBe(local.date);
    expect(timeInput(target).value).toBe(local.time);
  });

  it('opens only its own native picker when each part is clicked', () => {
    const { target } = mount();
    const showDate = stubShowPicker(dateInput(target));
    const showTime = stubShowPicker(timeInput(target));

    flushSync(() => dateButton(target).click());
    expect(showDate).toHaveBeenCalledTimes(1);
    expect(showTime).not.toHaveBeenCalled();

    flushSync(() => timeButton(target).click());
    expect(showTime).toHaveBeenCalledTimes(1);
    expect(showDate).toHaveBeenCalledTimes(1);
  });

  it('falls back to focusing the native input when showPicker is unavailable', () => {
    const { target } = mount();
    Object.defineProperty(dateInput(target), 'showPicker', { value: undefined, configurable: true });
    Object.defineProperty(timeInput(target), 'showPicker', { value: undefined, configurable: true });

    expect(() => flushSync(() => dateButton(target).click())).not.toThrow();
    expect(document.activeElement).toBe(dateInput(target));

    expect(() => flushSync(() => timeButton(target).click())).not.toThrow();
    expect(document.activeElement).toBe(timeInput(target));
  });

  it('commits a picked date together with the current local time', async () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ onChange });
    const local = localParts(new Date(STORED));

    pick(dateInput(target), '2026-01-02');

    await vi.waitFor(() => {
      expect(onChange).toHaveBeenCalledTimes(1);
    });
    expect(onChange).toHaveBeenCalledWith(combineLocalDateTime('2026-01-02', local.time));
  });

  it('commits a picked time together with the current local date', async () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ onChange });
    const local = localParts(new Date(STORED));

    pick(timeInput(target), '09:05');

    await vi.waitFor(() => {
      expect(onChange).toHaveBeenCalledTimes(1);
    });
    expect(onChange).toHaveBeenCalledWith(combineLocalDateTime(local.date, '09:05'));
  });

  it('ignores clearing a native input and restores the current local value', async () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ onChange });
    const local = localParts(new Date(STORED));

    pick(dateInput(target), '');
    expect(onChange).not.toHaveBeenCalled();
    expect(dateInput(target).value).toBe(local.date);

    pick(timeInput(target), '');
    expect(onChange).not.toHaveBeenCalled();
    expect(timeInput(target).value).toBe(local.time);

    await Promise.resolve();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('does not save when the picked value matches the stored one', async () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ onChange });
    const local = localParts(new Date(STORED));

    pick(dateInput(target), local.date);
    pick(timeInput(target), local.time);

    await Promise.resolve();
    expect(onChange).not.toHaveBeenCalled();
    expect(target.querySelector('[role="alert"]')).toBeNull();
  });

  it('shows an inline error when saving fails and clears it on a later success', async () => {
    const onChange = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const { target } = mount({ onChange });
    const local = localParts(new Date(STORED));

    pick(dateInput(target), '2026-01-02');

    await vi.waitFor(() => {
      expect(target.querySelector('[role="alert"]')?.textContent).toBe('修改失败，请重试');
    });
    expect(dateButton(target).textContent).toBe(local.date);
    expect(timeButton(target).textContent).toBe(local.time);
    expect(dateButton(target).getAttribute('aria-disabled')).toBeNull();
    expect(timeButton(target).getAttribute('aria-disabled')).toBeNull();

    pick(dateInput(target), '2026-01-03');

    await vi.waitFor(() => {
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(target.querySelector('[role="alert"]')).toBeNull();
    });
    expect(onChange).toHaveBeenLastCalledWith(combineLocalDateTime('2026-01-03', local.time));
  });

  it('resyncs the native input and clears the error before reopening the picker', async () => {
    const onChange = vi.fn(async () => false);
    const { target } = mount({ onChange });
    const local = localParts(new Date(STORED));
    pick(dateInput(target), '2026-01-02');
    await vi.waitFor(() => {
      expect(target.querySelector('[role="alert"]')).not.toBeNull();
    });
    expect(dateInput(target).value).toBe('2026-01-02');

    let valueAtOpen = '';
    const showDate = vi.fn(() => {
      valueAtOpen = dateInput(target).value;
    });
    Object.defineProperty(dateInput(target), 'showPicker', {
      value: showDate,
      configurable: true,
    });

    flushSync(() => dateButton(target).click());
    expect(showDate).toHaveBeenCalledTimes(1);
    expect(valueAtOpen).toBe(local.date);
    expect(dateInput(target).value).toBe(local.date);
    expect(target.querySelector('[role="alert"]')).toBeNull();
  });

  it('shows the thrown error message, falling back to the generic message', async () => {
    const failing = vi.fn(async () => {
      throw new Error('网络错误');
    });
    const first = mount({ onChange: failing });
    pick(dateInput(first.target), '2026-01-02');
    await vi.waitFor(() => {
      expect(first.target.querySelector('[role="alert"]')?.textContent).toBe('网络错误');
    });

    const throwingString = vi.fn(async () => {
      throw 'boom';
    });
    const second = mount({ onChange: throwingString });
    pick(timeInput(second.target), '09:05');
    await vi.waitFor(() => {
      expect(second.target.querySelector('[role="alert"]')?.textContent).toBe('修改失败，请重试');
    });
  });

  it('shows fallback dashes for an invalid stored value and fills the missing half on pick', async () => {
    const onChangeDate = vi.fn(async () => true);
    const dateMount = mount({ value: 'broken', onChange: onChangeDate });
    expect(dateButton(dateMount.target).textContent).toBe('—');
    expect(timeButton(dateMount.target).textContent).toBe('—');
    expect(dateInput(dateMount.target).value).toBe('');
    expect(timeInput(dateMount.target).value).toBe('');

    pick(dateInput(dateMount.target), '2026-03-04');
    await vi.waitFor(() => {
      expect(onChangeDate).toHaveBeenCalledTimes(1);
    });
    expect(onChangeDate).toHaveBeenLastCalledWith(
      combineLocalDateTime('2026-03-04', '00:00'),
    );

    const onChangeTime = vi.fn(async () => true);
    const timeMount = mount({ value: 'broken', onChange: onChangeTime });
    pick(timeInput(timeMount.target), '09:30');
    await vi.waitFor(() => {
      expect(onChangeTime).toHaveBeenCalledTimes(1);
    });
    expect(onChangeTime).toHaveBeenLastCalledWith(
      combineLocalDateTime(localDateInput(new Date()), '09:30'),
    );
  });

  it('re-renders the displayed parts and resyncs the hidden inputs when the value prop changes', () => {
    const { target, render } = mount();
    const other = new Date(2025, 5, 7, 18, 45, 0, 0);

    render({ value: 'broken' });
    expect(dateButton(target).textContent).toBe('—');
    expect(timeButton(target).textContent).toBe('—');
    expect(dateInput(target).value).toBe('');
    expect(timeInput(target).value).toBe('');

    render({ value: other.toISOString() });
    expect(dateButton(target).textContent).toBe('2025-06-07');
    expect(timeButton(target).textContent).toBe('18:45');
    expect(dateInput(target).value).toBe('2025-06-07');
    expect(timeInput(target).value).toBe('18:45');
  });

  it('marks the triggers aria-disabled while a save is pending, ignores further changes, and keeps focus', async () => {
    let resolveSave!: (value: boolean) => void;
    const onChange = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const { target } = mount({ onChange });
    const dateBtn = dateButton(target);
    const timeBtn = timeButton(target);
    dateBtn.focus();
    expect(document.activeElement).toBe(dateBtn);

    pick(dateInput(target), '2026-01-02');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(dateBtn.getAttribute('aria-disabled')).toBe('true');
    expect(timeBtn.getAttribute('aria-disabled')).toBe('true');
    // Native `disabled` would blur the focused trigger, so it must stay enabled.
    expect(dateBtn.disabled).toBe(false);
    expect(timeBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(dateBtn);

    const showDate = stubShowPicker(dateInput(target));
    const showTime = stubShowPicker(timeInput(target));
    flushSync(() => dateBtn.click());
    flushSync(() => timeBtn.click());
    expect(showDate).not.toHaveBeenCalled();
    expect(showTime).not.toHaveBeenCalled();

    pick(dateInput(target), '2026-01-03');
    pick(timeInput(target), '09:05');
    await Promise.resolve();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(dateBtn);

    resolveSave(true);
    await vi.waitFor(() => {
      expect(dateBtn.getAttribute('aria-disabled')).toBeNull();
      expect(timeBtn.getAttribute('aria-disabled')).toBeNull();
    });
    expect(document.activeElement).toBe(dateBtn);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
