import { createElement } from 'react';
import type { RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import DatePickerPanel, {
  buildMonthGrid,
  formatDateKey,
  parseDateKey,
  type DatePickerPanelProps,
} from './DatePickerPanel';

const mounted: Array<() => void> = [];
afterEach(() => {
  while (mounted.length) mounted.pop()?.();
});

function mount(overrides: Partial<DatePickerPanelProps> = {}) {
  const container = document.createElement('div');
  const anchor = document.createElement('button');
  anchor.type = 'button';
  anchor.textContent = 'trigger';
  const host = document.createElement('div');
  container.append(anchor, host);
  document.body.appendChild(container);

  const anchorRef: RefObject<HTMLElement | null> = { current: anchor };
  const containerRef: RefObject<HTMLElement | null> = { current: container };
  const props: DatePickerPanelProps = {
    initialDate: '2026-12-15',
    anchorRef,
    containerRef,
    onCancel: vi.fn(),
    onConfirm: vi.fn(async () => true),
    ...overrides,
  };
  const root = createRoot(host);
  flushSync(() => root.render(createElement(DatePickerPanel, props)));
  mounted.push(() => {
    root.unmount();
    container.remove();
  });
  return { container, anchor, host, props };
}

function panel(container: HTMLElement): HTMLElement {
  const element = container.querySelector<HTMLElement>('.dtp-panel');
  if (!element) throw new Error('no picker panel');
  return element;
}

function day(container: HTMLElement, key: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(`.dtp-day[data-date="${key}"]`);
  if (!button) throw new Error(`no day ${key}`);
  return button;
}

function confirmButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>('.dtp-confirm');
  if (!button) throw new Error('no confirm button');
  return button;
}

function pressEscape(target: EventTarget): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  flushSync(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('DatePickerPanel helpers', () => {
  it('formats local dates and strictly parses YYYY-MM-DD keys', () => {
    expect(formatDateKey(new Date(2026, 11, 5))).toBe('2026-12-05');
    expect(formatDateKey(new Date(2024, 1, 29))).toBe('2024-02-29');
    expect(formatDateKey(new Date(2026, 0, 2))).toBe('2026-01-02');

    const parsed = parseDateKey('2026-12-15');
    expect(parsed).not.toBeNull();
    expect(parsed!.getFullYear()).toBe(2026);
    expect(parsed!.getMonth()).toBe(11);
    expect(parsed!.getDate()).toBe(15);
    expect(parsed!.getHours()).toBe(0);
    expect(parsed!.getMinutes()).toBe(0);

    expect(parseDateKey('2024-02-29')).not.toBeNull();
    for (const bad of [
      '',
      'broken',
      '2026-1-2',
      '2026-12-5',
      '2026-00-10',
      '2026-13-01',
      '2026-12-00',
      '2026-02-30',
      '2023-02-29',
    ]) {
      expect(parseDateKey(bad), bad).toBeNull();
    }
  });

  it('builds a 42-cell Monday-first month grid with neighbouring days', () => {
    const grid = buildMonthGrid(2026, 11);
    expect(grid).toHaveLength(42);
    expect(grid[0].date.getDay()).toBe(1);
    // Dec 1 2026 is a Tuesday, so Monday Nov 30 leads the grid.
    expect(grid[0].key).toBe('2026-11-30');
    expect(grid[0].day).toBe(30);
    expect(grid[0].inMonth).toBe(false);
    expect(grid[1].key).toBe('2026-12-01');
    expect(grid[1].day).toBe(1);
    expect(grid[1].inMonth).toBe(true);
    expect(grid[grid.length - 1].key).toBe('2027-01-10');
    expect(grid[grid.length - 1].inMonth).toBe(false);
    expect(grid.filter((cell) => cell.inMonth)).toHaveLength(31);
  });

  it('handles Sunday-starting months, leap years, year boundaries and today', () => {
    // Nov 1 2026 is a Sunday, so it sits in the seventh (last) Monday-first column.
    const nov = buildMonthGrid(2026, 10);
    expect(nov[0].date.getDay()).toBe(1);
    expect(nov[0].inMonth).toBe(false);
    expect(nov[6].key).toBe('2026-11-01');
    expect(nov[6].inMonth).toBe(true);
    expect(nov.filter((cell) => cell.inMonth)).toHaveLength(30);

    const leap = buildMonthGrid(2024, 1);
    expect(leap.filter((cell) => cell.inMonth)).toHaveLength(29);
    expect(leap.some((cell) => cell.key === '2024-02-29' && cell.inMonth)).toBe(true);

    const nonLeap = buildMonthGrid(2025, 1);
    expect(nonLeap.filter((cell) => cell.inMonth)).toHaveLength(28);
    expect(nonLeap.some((cell) => cell.key === '2025-02-29')).toBe(false);

    const dec = buildMonthGrid(2026, 11);
    expect(dec.some((cell) => cell.key === '2027-01-01' && !cell.inMonth)).toBe(true);

    const now = new Date();
    const current = buildMonthGrid(now.getFullYear(), now.getMonth());
    const todayCells = current.filter((cell) => cell.today);
    expect(todayCells).toHaveLength(1);
    expect(todayCells[0].key).toBe(formatDateKey(now));
  });
});

describe('DatePickerPanel', () => {
  it('renders the viewed month, weekdays, selected day and focuses the dialog', () => {
    const { container } = mount({ initialDate: '2026-12-15' });
    const dialog = panel(container);
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-label')).toBe('日期');
    expect(dialog.classList.contains('dtp-panel--date')).toBe(true);
    expect(dialog.querySelector('.dtp-title')?.textContent).toBe('日期');
    expect(dialog.querySelector('.dtp-month-label')?.textContent).toBe('2026年12月');

    const weekdays = Array.from(dialog.querySelectorAll('.dtp-weekday')).map(
      (el) => el.textContent,
    );
    expect(weekdays).toEqual(['一', '二', '三', '四', '五', '六', '日']);
    expect(dialog.querySelectorAll('.dtp-day')).toHaveLength(42);

    const selected = dialog.querySelector<HTMLButtonElement>('.dtp-day.selected');
    expect(selected?.dataset.date).toBe('2026-12-15');
    expect(selected?.textContent).toBe('15');
    expect(selected?.getAttribute('aria-pressed')).toBe('true');
    expect(selected?.getAttribute('aria-label')).toBe(
      `2026年12月15日${selected?.classList.contains('today') ? ' 今天' : ''}`,
    );
    expect(day(container, '2026-12-16').getAttribute('aria-pressed')).toBe('false');
    expect(document.activeElement).toBe(dialog);
  });

  it('opens on the current month with no selection when initialDate is empty', () => {
    const now = new Date();
    const { container } = mount({ initialDate: '' });
    expect(panel(container).querySelector('.dtp-month-label')?.textContent).toBe(
      `${now.getFullYear()}年${now.getMonth() + 1}月`,
    );
    expect(panel(container).querySelector('.dtp-day.selected')).toBeNull();
  });

  it('navigates months with prev/next while keeping the selection', () => {
    const { container } = mount({ initialDate: '2026-12-15' });
    const prev = panel(container).querySelector<HTMLButtonElement>('.dtp-prev-month')!;
    const next = panel(container).querySelector<HTMLButtonElement>('.dtp-next-month')!;
    expect(prev.getAttribute('aria-label')).toBe('上个月');
    expect(next.getAttribute('aria-label')).toBe('下个月');

    flushSync(() => prev.click());
    expect(panel(container).querySelector('.dtp-month-label')?.textContent).toBe('2026年11月');
    expect(panel(container).querySelector('.dtp-day.selected')).toBeNull();

    flushSync(() => next.click());
    expect(panel(container).querySelector('.dtp-month-label')?.textContent).toBe('2026年12月');
    expect(
      panel(container).querySelector<HTMLButtonElement>('.dtp-day.selected')?.dataset.date,
    ).toBe('2026-12-15');

    // Year rollover backward and forward.
    flushSync(() => next.click());
    expect(panel(container).querySelector('.dtp-month-label')?.textContent).toBe('2027年1月');
    flushSync(() => prev.click());
    flushSync(() => prev.click());
    expect(panel(container).querySelector('.dtp-month-label')?.textContent).toBe('2026年11月');
  });

  it('selects a clicked day', () => {
    const { container } = mount();
    flushSync(() => day(container, '2026-12-20').click());
    expect(day(container, '2026-12-20').classList.contains('selected')).toBe(true);
    expect(day(container, '2026-12-20').getAttribute('aria-pressed')).toBe('true');
    expect(day(container, '2026-12-15').classList.contains('selected')).toBe(false);
    expect(day(container, '2026-12-15').getAttribute('aria-pressed')).toBe('false');
    expect(panel(container).querySelectorAll('.dtp-day.selected')).toHaveLength(1);
  });

  it('selects an outside-month day and switches the viewed month', () => {
    const { container } = mount();
    const outside = day(container, '2027-01-05');
    expect(outside.classList.contains('outside')).toBe(true);
    expect(outside.classList.contains('selected')).toBe(false);

    flushSync(() => outside.click());
    expect(panel(container).querySelector('.dtp-month-label')?.textContent).toBe('2027年1月');
    const selected = panel(container).querySelector<HTMLButtonElement>('.dtp-day.selected');
    expect(selected?.dataset.date).toBe('2027-01-05');
    expect(selected?.classList.contains('outside')).toBe(false);

    // Leading days of the previous month work the same way.
    const prevOutside = day(container, '2026-12-31');
    expect(prevOutside.classList.contains('outside')).toBe(true);
    flushSync(() => prevOutside.click());
    expect(panel(container).querySelector('.dtp-month-label')?.textContent).toBe('2026年12月');
    expect(
      panel(container).querySelector<HTMLButtonElement>('.dtp-day.selected')?.dataset.date,
    ).toBe('2026-12-31');
  });

  it('highlights today and selects it from 今天', () => {
    const now = new Date();
    const todayKey = formatDateKey(now);
    const { container } = mount({ initialDate: '2020-01-15' });
    const todayButton = panel(container).querySelector<HTMLButtonElement>('.dtp-today')!;
    expect(todayButton.textContent).toBe('今天');

    flushSync(() => todayButton.click());
    expect(panel(container).querySelector('.dtp-month-label')?.textContent).toBe(
      `${now.getFullYear()}年${now.getMonth() + 1}月`,
    );
    const todayCell = day(container, todayKey);
    expect(todayCell.classList.contains('today')).toBe(true);
    expect(todayCell.classList.contains('selected')).toBe(true);
    expect(todayCell.getAttribute('aria-pressed')).toBe('true');
    expect(todayCell.getAttribute('aria-label')).toBe(
      `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 今天`,
    );
  });

  it('calls onConfirm with the selected date and ignores edits while saving', async () => {
    let resolveSave!: (value: boolean) => void;
    const onConfirm = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const { container } = mount({ onConfirm });
    flushSync(() => day(container, '2026-12-20').click());
    const confirm = confirmButton(container);
    expect(confirm.textContent).toBe('确定');

    flushSync(() => confirm.click());
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith('2026-12-20');
    expect(confirm.getAttribute('aria-disabled')).toBe('true');
    expect(
      panel(container).querySelector('.dtp-cancel')?.getAttribute('aria-disabled'),
    ).toBe('true');

    // Second confirm, day clicks, navigation and 今天 are ignored while saving.
    flushSync(() => confirm.click());
    flushSync(() => day(container, '2026-12-21').click());
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-next-month')!.click());
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-today')!.click());
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(
      panel(container).querySelector<HTMLButtonElement>('.dtp-day.selected')?.dataset.date,
    ).toBe('2026-12-20');
    expect(panel(container).querySelector('.dtp-month-label')?.textContent).toBe('2026年12月');

    resolveSave(true);
    await vi.waitFor(() => {
      expect(confirm.getAttribute('aria-disabled')).toBeNull();
    });
  });

  it('requires a selection before confirming', () => {
    const onConfirm = vi.fn(async () => true);
    const { container } = mount({ initialDate: '', onConfirm });
    expect(panel(container).querySelector('.dtp-day.selected')).toBeNull();

    flushSync(() => confirmButton(container).click());
    expect(panel(container).querySelector('.dtp-error')?.textContent).toBe('请选择日期');
    expect(onConfirm).not.toHaveBeenCalled();

    const now = new Date();
    flushSync(() => day(container, formatDateKey(now)).click());
    expect(panel(container).querySelector('.dtp-error')).toBeNull();
  });

  it('keeps the panel open with an error when saving fails or throws', async () => {
    const onConfirm = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('网络错误'))
      .mockRejectedValueOnce('boom');
    const { container } = mount({ onConfirm });

    flushSync(() => confirmButton(container).click());
    await vi.waitFor(() => {
      expect(panel(container).querySelector('.dtp-error')?.textContent).toBe(
        '修改失败，请重试',
      );
    });
    expect(container.querySelector('.dtp-panel')).not.toBeNull();
    expect(confirmButton(container).getAttribute('aria-disabled')).toBeNull();
    expect(onConfirm).toHaveBeenLastCalledWith('2026-12-15');

    flushSync(() => confirmButton(container).click());
    await vi.waitFor(() => {
      expect(panel(container).querySelector('.dtp-error')?.textContent).toBe('网络错误');
    });
    expect(container.querySelector('.dtp-panel')).not.toBeNull();

    flushSync(() => confirmButton(container).click());
    await vi.waitFor(() => {
      expect(panel(container).querySelector('.dtp-error')?.textContent).toBe(
        '修改失败，请重试',
      );
    });
    expect(container.querySelector('.dtp-panel')).not.toBeNull();
  });

  it('cancels from 取消 without confirming', () => {
    const { container, props } = mount();
    const cancel = panel(container).querySelector<HTMLButtonElement>('.dtp-cancel')!;
    expect(cancel.textContent).toBe('取消');
    flushSync(() => cancel.click());
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

  it('cancels from the circular close button without confirming', () => {
    const { container, props } = mount();
    const close = panel(container).querySelector<HTMLButtonElement>('.dtp-close')!;
    expect(close.getAttribute('aria-label')).toBe('关闭');
    expect(close.getAttribute('title')).toBe('关闭');
    expect(close.querySelector('svg')).not.toBeNull();
    flushSync(() => close.click());
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

  it('cancels on Escape and stops propagation', () => {
    const { container, props } = mount();
    const bubble = vi.fn();
    document.addEventListener('keydown', bubble);
    try {
      const event = pressEscape(panel(container));
      expect(event.defaultPrevented).toBe(true);
      expect(bubble).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', bubble);
    }
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

  it('cancels on an outside pointerdown but ignores presses inside the container', () => {
    const { container, anchor, props } = mount();

    flushSync(() => {
      anchor.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      panel(container).dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(props.onCancel).not.toHaveBeenCalled();

    flushSync(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

  it('ignores Escape and outside presses while saving', async () => {
    let resolveSave!: (value: boolean) => void;
    const onConfirm = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const { container, props } = mount({ onConfirm });
    flushSync(() => confirmButton(container).click());

    const event = pressEscape(panel(container));
    expect(event.defaultPrevented).toBe(true);
    flushSync(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(props.onCancel).not.toHaveBeenCalled();

    resolveSave(true);
    await vi.waitFor(() => {
      expect(confirmButton(container).getAttribute('aria-disabled')).toBeNull();
    });
  });
});
