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
import { formatDateKey } from './DatePickerPanel';
import { fromDraftTime, toDraftTime } from './TimePickerPanel';

const STORED = '2026-12-15T03:00:00.000Z';

const mounted: Array<() => void> = [];
afterEach(() => {
  while (mounted.length) mounted.pop()?.();
});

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

function dialog(target: HTMLElement): HTMLElement | null {
  return target.querySelector<HTMLElement>('[role="dialog"]');
}

function dayCell(target: HTMLElement, key: string): HTMLButtonElement {
  const button = target.querySelector<HTMLButtonElement>(`.dtp-day[data-date="${key}"]`);
  if (!button) throw new Error(`no day ${key}`);
  return button;
}

/** Pick an in-month date different from `localDate` (day 01 or 02). */
function differentDayKey(localDate: string): string {
  return `${localDate.slice(0, 8)}${localDate.endsWith('-01') ? '02' : '01'}`;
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
  it('renders separate date and time trigger buttons without native inputs', () => {
    const { target } = mount();
    const local = localParts(new Date(STORED));

    expect(target.querySelectorAll('.created-at-trigger')).toHaveLength(2);
    // Date then time, side by side inside the same `.created-at-parts` row
    // (the editor puts this row after the folder pill in `.editor-meta-row`).
    const controls = Array.from(target.querySelectorAll('.created-at-parts > .created-at-control'));
    expect(controls).toHaveLength(2);
    expect(controls[0].querySelector('.created-at-date')).not.toBeNull();
    expect(controls[1].querySelector('.created-at-time')).not.toBeNull();
    expect(target.textContent).not.toContain('创建于');
    expect(target.querySelector('input')).toBeNull();
    expect(target.querySelector('input[type="date"]')).toBeNull();
    expect(target.querySelector('input[type="time"]')).toBeNull();
    expect(dialog(target)).toBeNull();

    const dateBtn = dateButton(target);
    expect(dateBtn.textContent).toBe(local.date);
    expect(dateBtn.getAttribute('aria-label')).toBe(`修改创建日期，当前 ${local.date}`);
    expect(dateBtn.getAttribute('title')).toBe('点击修改日期');
    expect(dateBtn.getAttribute('aria-haspopup')).toBe('dialog');
    expect(dateBtn.getAttribute('aria-expanded')).toBe('false');
    expect(dateBtn.querySelector('svg path')?.getAttribute('d')).toBe(ICONS.calendar.paths[0]);

    const timeBtn = timeButton(target);
    expect(timeBtn.textContent).toBe(local.time);
    expect(timeBtn.getAttribute('aria-label')).toBe(`修改创建时间，当前 ${local.time}`);
    expect(timeBtn.getAttribute('title')).toBe('点击修改时间');
    expect(timeBtn.getAttribute('aria-haspopup')).toBe('dialog');
    expect(timeBtn.getAttribute('aria-expanded')).toBe('false');
    expect(timeBtn.querySelector('svg path')?.getAttribute('d')).toBe(ICONS.clock.paths[0]);
  });

  it('opens the date dialog on the month and day of the stored value', () => {
    const { target } = mount();
    const local = localParts(new Date(STORED));
    const [year, month] = local.date.split('-').map(Number);
    const dateBtn = dateButton(target);

    flushSync(() => dateBtn.click());
    const panel = dialog(target);
    expect(panel).not.toBeNull();
    expect(panel!.getAttribute('aria-label')).toBe('日期');
    expect(panel!.classList.contains('dtp-panel--date')).toBe(true);
    expect(panel!.querySelector('.dtp-month-label')?.textContent).toBe(`${year}年${month}月`);
    const selected = panel!.querySelector<HTMLButtonElement>('.dtp-day.selected');
    expect(selected?.dataset.date).toBe(local.date);
    expect(selected?.getAttribute('aria-pressed')).toBe('true');
    expect(dateBtn.getAttribute('aria-expanded')).toBe('true');
    expect(timeButton(target).getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(panel);
  });

  it('opens the time dialog initialized from the stored value', () => {
    const { target } = mount();
    const local = localParts(new Date(STORED));
    const draft = toDraftTime(local.time);
    const timeBtn = timeButton(target);

    flushSync(() => timeBtn.click());
    const panel = dialog(target);
    expect(panel).not.toBeNull();
    expect(panel!.getAttribute('aria-label')).toBe('时间');
    expect(panel!.classList.contains('dtp-panel--time')).toBe(true);
    expect(panel!.querySelector('.dtp-hour')?.textContent).toBe(pad(draft.hour));
    expect(panel!.querySelector('.dtp-minute')?.textContent).toBe(pad(draft.minute));
    expect(panel!.querySelector('.dtp-period')).toBeNull();
    expect(panel!.querySelector('.dtp-dial')?.getAttribute('aria-valuenow')).toBe(
      String(draft.hour),
    );
    expect(timeBtn.getAttribute('aria-expanded')).toBe('true');
    expect(dateButton(target).getAttribute('aria-expanded')).toBe('false');
  });

  it('switches directly between the date and time panels', () => {
    const { target } = mount();
    flushSync(() => dateButton(target).click());
    expect(target.querySelector('.dtp-panel--date')).not.toBeNull();
    expect(target.querySelector('.dtp-panel--time')).toBeNull();
    expect(dateButton(target).getAttribute('aria-expanded')).toBe('true');
    expect(timeButton(target).getAttribute('aria-expanded')).toBe('false');

    // Pressing the other trigger (inside the field root) switches panels
    // rather than counting as an outside click.
    flushSync(() => {
      timeButton(target).dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      timeButton(target).click();
    });
    expect(target.querySelector('.dtp-panel--date')).toBeNull();
    expect(target.querySelector('.dtp-panel--time')).not.toBeNull();
    expect(target.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(dateButton(target).getAttribute('aria-expanded')).toBe('false');
    expect(timeButton(target).getAttribute('aria-expanded')).toBe('true');

    flushSync(() => dateButton(target).click());
    expect(target.querySelector('.dtp-panel--date')).not.toBeNull();
    expect(target.querySelector('.dtp-panel--time')).toBeNull();
    expect(target.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  });

  it('toggles a panel closed when its trigger is clicked again', async () => {
    const { target } = mount();
    flushSync(() => dateButton(target).click());
    expect(dialog(target)).not.toBeNull();
    flushSync(() => dateButton(target).click());
    // The exit animation plays before the panel unmounts.
    expect(dialog(target)?.classList.contains('dtp-leaving')).toBe(true);
    await vi.waitFor(() => expect(dialog(target)).toBeNull());
    expect(dateButton(target).getAttribute('aria-expanded')).toBe('false');
  });

  it('confirms a date with the current local time, closes the panel and refocuses the trigger', async () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ onChange });
    const local = localParts(new Date(STORED));
    const chosen = differentDayKey(local.date);

    flushSync(() => dateButton(target).click());
    flushSync(() => dayCell(target, chosen).click());
    flushSync(() => dialog(target)!.querySelector<HTMLButtonElement>('.dtp-confirm')!.click());

    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenCalledWith(combineLocalDateTime(chosen, local.time));
    await vi.waitFor(() => expect(dialog(target)).toBeNull());
    expect(dateButton(target).getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(dateButton(target));
  });

  it('confirms a time with the current local date, closes the panel and refocuses the trigger', async () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ onChange });
    const local = localParts(new Date(STORED));
    const draft = toDraftTime(local.time);
    const expectedTime = fromDraftTime((draft.hour + 1) % 24, draft.minute);
    expect(expectedTime).not.toBe(local.time);

    flushSync(() => timeButton(target).click());
    flushSync(() => dialog(target)!.querySelector<HTMLButtonElement>('.dtp-step-inc')!.click());
    flushSync(() => dialog(target)!.querySelector<HTMLButtonElement>('.dtp-confirm')!.click());

    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenCalledWith(combineLocalDateTime(local.date, expectedTime));
    await vi.waitFor(() => expect(dialog(target)).toBeNull());
    expect(timeButton(target).getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(timeButton(target));
  });

  it('cancels the date panel via 取消 and the close button without saving', async () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ onChange });

    flushSync(() => dateButton(target).click());
    flushSync(() => dialog(target)!.querySelector<HTMLButtonElement>('.dtp-cancel')!.click());
    expect(dialog(target)?.classList.contains('dtp-leaving')).toBe(true);
    await vi.waitFor(() => expect(dialog(target)).toBeNull());
    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(dateButton(target));

    flushSync(() => dateButton(target).click());
    flushSync(() => dialog(target)!.querySelector<HTMLButtonElement>('.dtp-close')!.click());
    await vi.waitFor(() => expect(dialog(target)).toBeNull());
    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(dateButton(target));
  });

  it('closes on Escape and outside clicks without saving', async () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ onChange });

    flushSync(() => timeButton(target).click());
    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    flushSync(() => {
      dialog(target)!.dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(true);
    expect(dialog(target)?.classList.contains('dtp-leaving')).toBe(true);
    await vi.waitFor(() => expect(dialog(target)).toBeNull());
    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(timeButton(target));

    flushSync(() => dateButton(target).click());
    expect(dialog(target)).not.toBeNull();
    // A pointerdown inside the field root (on a trigger) does not dismiss.
    flushSync(() => {
      timeButton(target).dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(dialog(target)).not.toBeNull();
    // An outside pointerdown dismisses without saving.
    flushSync(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(dialog(target)?.classList.contains('dtp-leaving')).toBe(true);
    await vi.waitFor(() => expect(dialog(target)).toBeNull());
    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(dateButton(target));
  });

  it('shows fallback dashes for an invalid stored value and still opens working pickers', async () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ value: 'broken', onChange });
    expect(dateButton(target).textContent).toBe('—');
    expect(timeButton(target).textContent).toBe('—');

    const now = new Date();
    flushSync(() => dateButton(target).click());
    const dateDialog = dialog(target)!;
    expect(dateDialog.getAttribute('aria-label')).toBe('日期');
    expect(dateDialog.querySelector('.dtp-month-label')?.textContent).toBe(
      `${now.getFullYear()}年${now.getMonth() + 1}月`,
    );
    expect(dateDialog.querySelector('.dtp-day.selected')).toBeNull();

    flushSync(() => dateDialog.querySelector<HTMLButtonElement>('.dtp-confirm')!.click());
    expect(dateDialog.querySelector('.dtp-error')?.textContent).toBe('请选择日期');
    expect(onChange).not.toHaveBeenCalled();

    // Selecting today fills the missing time half with 00:00.
    flushSync(() => dateDialog.querySelector<HTMLButtonElement>('.dtp-today')!.click());
    const todayKey = formatDateKey(new Date());
    expect(
      dateDialog.querySelector<HTMLButtonElement>('.dtp-day.selected')?.dataset.date,
    ).toBe(todayKey);
    flushSync(() => dateDialog.querySelector<HTMLButtonElement>('.dtp-confirm')!.click());
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenLastCalledWith(combineLocalDateTime(todayKey, '00:00'));
    await vi.waitFor(() => expect(dialog(target)).toBeNull());

    // Opening the time picker on an invalid stored value defaults to now.
    const before = toDraftTime(localTimeInput(new Date()));
    flushSync(() => timeButton(target).click());
    const after = toDraftTime(localTimeInput(new Date()));
    const timeDialog = dialog(target);
    expect(timeDialog).not.toBeNull();
    expect(timeDialog!.getAttribute('aria-label')).toBe('时间');
    const hourText = timeDialog!.querySelector('.dtp-hour')?.textContent ?? '';
    const minuteText = timeDialog!.querySelector('.dtp-minute')?.textContent ?? '';
    const matches = (draft: { hour: number; minute: number }) =>
      hourText === pad(draft.hour) && minuteText === pad(draft.minute);
    expect(matches(before) || matches(after)).toBe(true);
  });

  it('keeps the panel open with an error when saving fails, then closes on retry', async () => {
    const onChange = vi.fn(async () => false);
    const { target } = mount({ onChange });
    const local = localParts(new Date(STORED));
    const chosen = differentDayKey(local.date);

    flushSync(() => dateButton(target).click());
    flushSync(() => dayCell(target, chosen).click());
    flushSync(() => dialog(target)!.querySelector<HTMLButtonElement>('.dtp-confirm')!.click());

    await vi.waitFor(() => {
      expect(dialog(target)?.querySelector('.dtp-error')?.textContent).toBe('修改失败，请重试');
    });
    expect(dialog(target)).not.toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(combineLocalDateTime(chosen, local.time));
    expect(
      dialog(target)!.querySelector('.dtp-confirm')?.getAttribute('aria-disabled'),
    ).toBeNull();

    onChange.mockResolvedValueOnce(true);
    flushSync(() => dialog(target)!.querySelector<HTMLButtonElement>('.dtp-confirm')!.click());
    await vi.waitFor(() => expect(dialog(target)).toBeNull());
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(dateButton(target));
  });

  it('shows thrown error messages in the open panel, falling back to the generic one', async () => {
    const failing = vi.fn(async () => {
      throw new Error('网络错误');
    });
    const first = mount({ onChange: failing });
    const local = localParts(new Date(STORED));
    flushSync(() => dateButton(first.target).click());
    flushSync(() => dayCell(first.target, differentDayKey(local.date)).click());
    flushSync(() =>
      dialog(first.target)!.querySelector<HTMLButtonElement>('.dtp-confirm')!.click(),
    );
    await vi.waitFor(() => {
      expect(dialog(first.target)?.querySelector('.dtp-error')?.textContent).toBe('网络错误');
    });
    expect(dialog(first.target)).not.toBeNull();

    const throwingString = vi.fn(async () => {
      throw 'boom';
    });
    const second = mount({ onChange: throwingString });
    flushSync(() => timeButton(second.target).click());
    flushSync(() =>
      dialog(second.target)!.querySelector<HTMLButtonElement>('.dtp-step-inc')!.click(),
    );
    flushSync(() =>
      dialog(second.target)!.querySelector<HTMLButtonElement>('.dtp-confirm')!.click(),
    );
    await vi.waitFor(() => {
      expect(dialog(second.target)?.querySelector('.dtp-error')?.textContent).toBe(
        '修改失败，请重试',
      );
    });
    expect(dialog(second.target)).not.toBeNull();
  });

  it('does not call onChange when confirming the unchanged date or time', async () => {
    const onChange = vi.fn(async () => true);
    const { target } = mount({ onChange });

    flushSync(() => dateButton(target).click());
    expect(dialog(target)).not.toBeNull();
    flushSync(() => dialog(target)!.querySelector<HTMLButtonElement>('.dtp-confirm')!.click());
    await vi.waitFor(() => {
      expect(dialog(target)).toBeNull();
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(target.querySelector('[role="alert"]')).toBeNull();

    flushSync(() => timeButton(target).click());
    expect(dialog(target)).not.toBeNull();
    flushSync(() => dialog(target)!.querySelector<HTMLButtonElement>('.dtp-confirm')!.click());
    await vi.waitFor(() => {
      expect(dialog(target)).toBeNull();
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(target.querySelector('[role="alert"]')).toBeNull();
  });

  it('re-renders the displayed parts when the value prop changes', () => {
    const { target, render } = mount();
    const other = new Date(2025, 5, 7, 18, 45, 0, 0);

    render({ value: 'broken' });
    expect(dateButton(target).textContent).toBe('—');
    expect(timeButton(target).textContent).toBe('—');

    render({ value: other.toISOString() });
    expect(dateButton(target).textContent).toBe('2025-06-07');
    expect(timeButton(target).textContent).toBe('18:45');
  });
});
