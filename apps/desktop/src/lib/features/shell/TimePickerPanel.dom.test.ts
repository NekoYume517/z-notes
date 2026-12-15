import { createElement } from 'react';
import type { RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import TimePickerPanel, {
  dialAngleFromPoint,
  dialPoint,
  fromDraftTime,
  hourFromAngle,
  minuteFromAngle,
  toDraftTime,
  type TimePickerPanelProps,
} from './TimePickerPanel';

const mounted: Array<() => void> = [];
afterEach(() => {
  while (mounted.length) mounted.pop()?.();
});

function mount(overrides: Partial<TimePickerPanelProps> = {}) {
  const container = document.createElement('div');
  const anchor = document.createElement('button');
  anchor.type = 'button';
  anchor.textContent = 'trigger';
  const host = document.createElement('div');
  container.append(anchor, host);
  document.body.appendChild(container);

  const anchorRef: RefObject<HTMLElement | null> = { current: anchor };
  const containerRef: RefObject<HTMLElement | null> = { current: container };
  const props: TimePickerPanelProps = {
    initialTime: '21:38',
    anchorRef,
    containerRef,
    onCancel: vi.fn(),
    onConfirm: vi.fn(async () => true),
    ...overrides,
  };
  const root = createRoot(host);
  flushSync(() => root.render(createElement(TimePickerPanel, props)));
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

function dial(container: HTMLElement): HTMLElement {
  const element = panel(container).querySelector<HTMLElement>('.dtp-dial');
  if (!element) throw new Error('no dial');
  return element;
}

function confirmButton(container: HTMLElement): HTMLButtonElement {
  const button = panel(container).querySelector<HTMLButtonElement>('.dtp-confirm');
  if (!button) throw new Error('no confirm button');
  return button;
}

function labels(container: HTMLElement): string[] {
  return Array.from(panel(container).querySelectorAll('.dtp-dial-label')).map(
    (label) => label.textContent ?? '',
  );
}

function mockDialRect(element: HTMLElement): void {
  const rect = {
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 188,
    bottom: 188,
    width: 188,
    height: 188,
    toJSON: () => ({}),
  } as DOMRect;
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value: () => rect,
  });
}

function pointer(
  target: EventTarget,
  type: string,
  clientX: number,
  clientY: number,
): MouseEvent {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
  });
  flushSync(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function pressKey(target: EventTarget, key: string): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  flushSync(() => {
    target.dispatchEvent(event);
  });
  return event;
}

/** React schedules pointermove updates at continuous priority; let them flush. */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe('TimePickerPanel helpers', () => {
  it('converts 24-hour HH:mm into 12-hour draft parts', () => {
    expect(toDraftTime('00:05')).toEqual({ hour12: 0, minute: 5, period: 'am' });
    expect(toDraftTime('09:38')).toEqual({ hour12: 9, minute: 38, period: 'am' });
    expect(toDraftTime('12:00')).toEqual({ hour12: 0, minute: 0, period: 'pm' });
    expect(toDraftTime('12:30')).toEqual({ hour12: 0, minute: 30, period: 'pm' });
    expect(toDraftTime('21:38')).toEqual({ hour12: 9, minute: 38, period: 'pm' });
    expect(toDraftTime('23:59')).toEqual({ hour12: 11, minute: 59, period: 'pm' });
    for (const bad of ['', 'bad', '24:00', '12:60', '9:05', '09:5']) {
      expect(toDraftTime(bad), bad).toEqual({ hour12: 0, minute: 0, period: 'am' });
    }
  });

  it('converts 12-hour draft parts back into 24-hour HH:mm', () => {
    expect(fromDraftTime(9, 38, 'pm')).toBe('21:38');
    expect(fromDraftTime(0, 5, 'am')).toBe('00:05');
    expect(fromDraftTime(0, 0, 'pm')).toBe('12:00');
    expect(fromDraftTime(11, 59, 'am')).toBe('11:59');
    expect(fromDraftTime(11, 59, 'pm')).toBe('23:59');
    expect(fromDraftTime(12, 0, 'am')).toBe('00:00');
  });

  it('computes clockwise dial angles from top', () => {
    expect(dialAngleFromPoint(94, 10, 94, 94)).toBeCloseTo(0, 5);
    expect(dialAngleFromPoint(178, 94, 94, 94)).toBeCloseTo(90, 5);
    expect(dialAngleFromPoint(94, 178, 94, 94)).toBeCloseTo(180, 5);
    expect(dialAngleFromPoint(10, 94, 94, 94)).toBeCloseTo(270, 5);
    const radians = Math.PI / 4;
    expect(
      dialAngleFromPoint(94 + 50 * Math.sin(radians), 94 - 50 * Math.cos(radians), 94, 94),
    ).toBeCloseTo(45, 5);
  });

  it('snaps angles to hours and minutes', () => {
    expect(hourFromAngle(0)).toBe(0);
    expect(hourFromAngle(15)).toBe(1);
    expect(hourFromAngle(30)).toBe(1);
    expect(hourFromAngle(90)).toBe(3);
    expect(hourFromAngle(270)).toBe(9);
    expect(hourFromAngle(345)).toBe(0);
    expect(hourFromAngle(359)).toBe(0);

    expect(minuteFromAngle(0)).toBe(0);
    expect(minuteFromAngle(3)).toBe(1);
    expect(minuteFromAngle(6)).toBe(1);
    expect(minuteFromAngle(90)).toBe(15);
    expect(minuteFromAngle(180)).toBe(30);
    expect(minuteFromAngle(228)).toBe(38);
    expect(minuteFromAngle(354)).toBe(59);
    expect(minuteFromAngle(357)).toBe(0);
    expect(minuteFromAngle(359)).toBe(0);
  });

  it('finds dial points clockwise from the top', () => {
    const top = dialPoint(0, 82, 94, 94);
    expect(top.x).toBeCloseTo(94, 5);
    expect(top.y).toBeCloseTo(12, 5);
    const right = dialPoint(3, 82, 94, 94);
    expect(right.x).toBeCloseTo(176, 5);
    expect(right.y).toBeCloseTo(94, 5);
    const bottom = dialPoint(6, 82, 94, 94);
    expect(bottom.x).toBeCloseTo(94, 5);
    expect(bottom.y).toBeCloseTo(176, 5);
    const left = dialPoint(9, 82, 94, 94);
    expect(left.x).toBeCloseTo(12, 5);
    expect(left.y).toBeCloseTo(94, 5);
  });
});

describe('TimePickerPanel', () => {
  it('renders 21:38 as 下午 09:38 on the hour dial', () => {
    const { container } = mount({ initialTime: '21:38' });
    const dialog = panel(container);
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-label')).toBe('时间');
    expect(dialog.classList.contains('dtp-panel--time')).toBe(true);
    expect(dialog.querySelector('.dtp-title')?.textContent).toBe('时间');

    const am = dialog.querySelector<HTMLButtonElement>('.dtp-am')!;
    const pm = dialog.querySelector<HTMLButtonElement>('.dtp-pm')!;
    expect(am.textContent).toBe('上午');
    expect(pm.textContent).toBe('下午');
    expect(pm.classList.contains('active')).toBe(true);
    expect(pm.getAttribute('aria-pressed')).toBe('true');
    expect(am.classList.contains('active')).toBe(false);
    expect(am.getAttribute('aria-pressed')).toBe('false');
    expect(dialog.querySelector('.dtp-period')?.getAttribute('aria-label')).toBe('上午或下午');

    const hourDigit = dialog.querySelector<HTMLButtonElement>('.dtp-hour')!;
    const minuteDigit = dialog.querySelector<HTMLButtonElement>('.dtp-minute')!;
    expect(hourDigit.textContent).toBe('09');
    expect(minuteDigit.textContent).toBe('38');
    expect(hourDigit.classList.contains('active')).toBe(true);
    expect(hourDigit.getAttribute('aria-pressed')).toBe('true');
    expect(hourDigit.getAttribute('aria-label')).toBe('小时 9');
    expect(minuteDigit.classList.contains('active')).toBe(false);
    expect(minuteDigit.getAttribute('aria-pressed')).toBe('false');
    expect(minuteDigit.getAttribute('aria-label')).toBe('分钟 38');

    const slider = dial(container);
    expect(slider.getAttribute('role')).toBe('slider');
    expect(slider.getAttribute('tabindex')).toBe('0');
    expect(slider.classList.contains('is-hour')).toBe(true);
    expect(slider.getAttribute('aria-label')).toBe('小时');
    expect(slider.getAttribute('aria-valuemin')).toBe('0');
    expect(slider.getAttribute('aria-valuemax')).toBe('11');
    expect(slider.getAttribute('aria-valuenow')).toBe('9');
    expect(slider.getAttribute('aria-valuetext')).toBe('9 小时');
    expect(slider.style.width).toBe('188px');
    expect(slider.style.height).toBe('188px');

    const svg = slider.querySelector('svg.dtp-dial-svg')!;
    expect(svg.getAttribute('viewBox')).toBe('0 0 188 188');
    const background = slider.querySelector('circle')!;
    expect(background.getAttribute('cx')).toBe('94');
    expect(background.getAttribute('cy')).toBe('94');
    expect(background.getAttribute('r')).toBe('92');
    expect(background.getAttribute('fill')).toBe('var(--color-surface-muted)');

    expect(labels(container)).toEqual([
      '0',
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
      '10',
      '11',
    ]);
    const selectedLabel = slider.querySelector('.dtp-dial-label.selected')!;
    expect(selectedLabel.textContent).toBe('9');
    expect(selectedLabel.getAttribute('fill')).toBe('var(--color-accent)');
    expect(selectedLabel.getAttribute('font-weight')).toBe('600');

    const valueText = slider.querySelector('.dtp-dial-value')!;
    expect(valueText.textContent).toBe('9');
    expect(valueText.getAttribute('font-size')).toBe('28');
    expect(valueText.getAttribute('font-weight')).toBe('600');
    expect(valueText.getAttribute('fill')).toBe('var(--color-text)');
    const unitText = slider.querySelector('.dtp-dial-unit')!;
    expect(unitText.textContent).toBe('小时');
    expect(unitText.getAttribute('font-size')).toBe('11');
    expect(unitText.getAttribute('fill')).toBe('var(--color-text-muted)');

    const dot = slider.querySelector('.dtp-dial-dot')!;
    const expectedDot = dialPoint(9, 82, 94, 94);
    expect(Number(dot.getAttribute('cx'))).toBeCloseTo(expectedDot.x, 5);
    expect(Number(dot.getAttribute('cy'))).toBeCloseTo(expectedDot.y, 5);
    expect(dot.getAttribute('r')).toBe('5');
    expect(dot.getAttribute('fill')).toBe('var(--color-accent)');
  });

  it('switches to the minute dial when the minute digit is clicked', () => {
    const { container } = mount({ initialTime: '21:38' });
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-minute')!.click());

    const slider = dial(container);
    expect(slider.classList.contains('is-minute')).toBe(true);
    expect(slider.classList.contains('is-hour')).toBe(false);
    expect(slider.getAttribute('aria-label')).toBe('分钟');
    expect(slider.getAttribute('aria-valuemax')).toBe('59');
    expect(slider.getAttribute('aria-valuenow')).toBe('38');
    expect(slider.getAttribute('aria-valuetext')).toBe('38 分钟');
    expect(panel(container).querySelector('.dtp-minute')?.classList.contains('active')).toBe(true);
    expect(panel(container).querySelector('.dtp-hour')?.classList.contains('active')).toBe(false);

    expect(labels(container)).toEqual([
      '0',
      '5',
      '10',
      '15',
      '20',
      '25',
      '30',
      '35',
      '40',
      '45',
      '50',
      '55',
    ]);
    expect(panel(container).querySelector('.dtp-dial-label.selected')?.textContent).toBe('40');
    expect(panel(container).querySelector('.dtp-dial-value')?.textContent).toBe('38');
    expect(panel(container).querySelector('.dtp-dial-unit')?.textContent).toBe('分钟');

    // The dot follows the exact minute angle (38 * 6 = 228°).
    const dot = slider.querySelector('.dtp-dial-dot')!;
    const expected = dialPoint(38 / 5, 82, 94, 94);
    expect(Number(dot.getAttribute('cx'))).toBeCloseTo(expected.x, 5);
    expect(Number(dot.getAttribute('cy'))).toBeCloseTo(expected.y, 5);

    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-hour')!.click());
    expect(dial(container).classList.contains('is-hour')).toBe(true);
    expect(labels(container)[11]).toBe('11');
  });

  it('toggles between 上午 and 下午', () => {
    const { container } = mount({ initialTime: '21:38' });
    const am = () => panel(container).querySelector<HTMLButtonElement>('.dtp-am')!;
    const pm = () => panel(container).querySelector<HTMLButtonElement>('.dtp-pm')!;
    expect(panel(container).querySelector('[role="group"]')?.getAttribute('aria-label')).toBe(
      '上午或下午',
    );

    flushSync(() => am().click());
    expect(am().classList.contains('active')).toBe(true);
    expect(am().getAttribute('aria-pressed')).toBe('true');
    expect(pm().classList.contains('active')).toBe(false);
    expect(pm().getAttribute('aria-pressed')).toBe('false');

    flushSync(() => pm().click());
    expect(pm().classList.contains('active')).toBe(true);
    expect(pm().getAttribute('aria-pressed')).toBe('true');
    expect(am().getAttribute('aria-pressed')).toBe('false');
  });

  it('steps the active unit with the −/+ pill and wraps around', () => {
    const { container } = mount({ initialTime: '21:38' });
    const dec = () => panel(container).querySelector<HTMLButtonElement>('.dtp-step-dec')!;
    const inc = () => panel(container).querySelector<HTMLButtonElement>('.dtp-step-inc')!;
    expect(dec().textContent).toBe('−');
    expect(inc().textContent).toBe('+');
    expect(dec().getAttribute('aria-label')).toBe('减少小时');
    expect(inc().getAttribute('aria-label')).toBe('增加小时');

    flushSync(() => inc().click());
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('10');
    flushSync(() => inc().click());
    flushSync(() => inc().click());
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('00');
    flushSync(() => dec().click());
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('11');
    expect(panel(container).querySelector('.dtp-dial-value')?.textContent).toBe('11');

    const second = mount({ initialTime: '23:59' });
    flushSync(() => panel(second.container).querySelector<HTMLButtonElement>('.dtp-minute')!.click());
    expect(
      panel(second.container).querySelector('.dtp-step-dec')?.getAttribute('aria-label'),
    ).toBe('减少分钟');
    expect(
      panel(second.container).querySelector('.dtp-step-inc')?.getAttribute('aria-label'),
    ).toBe('增加分钟');
    flushSync(() => panel(second.container).querySelector<HTMLButtonElement>('.dtp-step-inc')!.click());
    expect(panel(second.container).querySelector('.dtp-minute')?.textContent).toBe('00');
    flushSync(() => panel(second.container).querySelector<HTMLButtonElement>('.dtp-step-dec')!.click());
    expect(panel(second.container).querySelector('.dtp-minute')?.textContent).toBe('59');
  });

  it('picks hours on the dial, follows drags and auto-advances to minutes on release', async () => {
    const { container } = mount({ initialTime: '21:38' });
    let slider = dial(container);
    mockDialRect(slider);

    pointer(slider, 'pointerdown', 94, 10); // 12 o'clock
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('00');
    expect(dial(container).getAttribute('aria-valuenow')).toBe('0');
    expect(panel(container).querySelector('.dtp-dial-value')?.textContent).toBe('0');
    expect(dial(container).classList.contains('is-hour')).toBe(true);

    pointer(slider, 'pointermove', 178, 94); // drag to 3 o'clock
    await settle();
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('03');
    expect(panel(container).querySelector('.dtp-dial-value')?.textContent).toBe('3');

    pointer(slider, 'pointerup', 178, 94);
    expect(dial(container).classList.contains('is-minute')).toBe(true);
    expect(dial(container).getAttribute('aria-label')).toBe('分钟');
    expect(panel(container).querySelector('.dtp-minute')?.classList.contains('active')).toBe(true);

    const second = mount({ initialTime: '21:38' });
    slider = dial(second.container);
    mockDialRect(slider);
    pointer(slider, 'pointerdown', 178, 94);
    expect(panel(second.container).querySelector('.dtp-hour')?.textContent).toBe('03');
    pointer(slider, 'pointerup', 178, 94);
    expect(dial(second.container).classList.contains('is-minute')).toBe(true);
  });

  it('picks minutes on the dial with continuous drag feedback', async () => {
    const { container } = mount({ initialTime: '21:38' });
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-minute')!.click());
    const slider = dial(container);
    mockDialRect(slider);

    pointer(slider, 'pointerdown', 94, 178); // bottom → 30 minutes
    expect(panel(container).querySelector('.dtp-minute')?.textContent).toBe('30');
    expect(slider.getAttribute('aria-valuenow')).toBe('30');
    expect(panel(container).querySelector('.dtp-dial-value')?.textContent).toBe('30');

    pointer(slider, 'pointermove', 178, 94); // 3 o'clock → 15 minutes
    await settle();
    expect(panel(container).querySelector('.dtp-minute')?.textContent).toBe('15');

    const point38 = dialPoint(38 / 5, 82, 94, 94);
    pointer(slider, 'pointermove', point38.x, point38.y);
    await settle();
    expect(panel(container).querySelector('.dtp-minute')?.textContent).toBe('38');
    const dot = slider.querySelector('.dtp-dial-dot')!;
    expect(Number(dot.getAttribute('cx'))).toBeCloseTo(point38.x, 5);
    expect(Number(dot.getAttribute('cy'))).toBeCloseTo(point38.y, 5);

    pointer(slider, 'pointerup', point38.x, point38.y);
    expect(dial(container).classList.contains('is-minute')).toBe(true);
  });

  it('ignores presses outside the ring and does not advance on pointercancel', () => {
    const { container } = mount({ initialTime: '21:38' });
    let slider = dial(container);
    mockDialRect(slider);

    pointer(slider, 'pointerdown', 1, 1);
    pointer(slider, 'pointerup', 1, 1);
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('09');
    expect(dial(container).classList.contains('is-hour')).toBe(true);

    pointer(slider, 'pointerdown', 94, 10);
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('00');
    pointer(slider, 'pointercancel', 94, 10);
    expect(dial(container).classList.contains('is-hour')).toBe(true);
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('00');

    // Presses before any dial rect is available are ignored cleanly.
    const fresh = mount({ initialTime: '21:38' });
    slider = dial(fresh.container);
    pointer(slider, 'pointerdown', 94, 10);
    expect(panel(fresh.container).querySelector('.dtp-hour')?.textContent).toBe('09');
  });

  it('changes the active value with keyboard controls without switching mode', () => {
    const { container } = mount({ initialTime: '21:38' });
    const hourText = () => panel(container).querySelector('.dtp-hour')?.textContent;
    const minuteText = () => panel(container).querySelector('.dtp-minute')?.textContent;

    expect(pressKey(dial(container), 'ArrowUp').defaultPrevented).toBe(true);
    expect(hourText()).toBe('10');
    pressKey(dial(container), 'ArrowDown');
    expect(hourText()).toBe('09');
    pressKey(dial(container), 'ArrowRight');
    expect(hourText()).toBe('10');
    pressKey(dial(container), 'ArrowLeft');
    expect(hourText()).toBe('09');
    pressKey(dial(container), 'Home');
    expect(hourText()).toBe('00');
    pressKey(dial(container), 'End');
    expect(hourText()).toBe('11');
    pressKey(dial(container), 'ArrowUp');
    expect(hourText()).toBe('00');
    pressKey(dial(container), 'PageDown');
    expect(hourText()).toBe('11');
    pressKey(dial(container), 'PageUp');
    expect(hourText()).toBe('00');
    expect(dial(container).classList.contains('is-hour')).toBe(true);

    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-minute')!.click());
    const bubble = vi.fn();
    document.addEventListener('keydown', bubble);
    try {
      const event = pressKey(dial(container), 'ArrowUp');
      expect(event.defaultPrevented).toBe(true);
      expect(bubble).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', bubble);
    }
    expect(minuteText()).toBe('39');
    pressKey(dial(container), 'ArrowDown');
    expect(minuteText()).toBe('38');
    pressKey(dial(container), 'ArrowLeft');
    expect(minuteText()).toBe('37');
    pressKey(dial(container), 'ArrowRight');
    expect(minuteText()).toBe('38');
    pressKey(dial(container), 'Home');
    expect(minuteText()).toBe('00');
    pressKey(dial(container), 'End');
    expect(minuteText()).toBe('59');
    pressKey(dial(container), 'ArrowUp');
    expect(minuteText()).toBe('00');
    pressKey(dial(container), 'PageUp');
    expect(minuteText()).toBe('05');
    pressKey(dial(container), 'PageDown');
    expect(minuteText()).toBe('00');
    pressKey(dial(container), 'PageUp');
    pressKey(dial(container), 'PageUp');
    expect(minuteText()).toBe('10');
    expect(dial(container).classList.contains('is-minute')).toBe(true);

    // Unrelated keys are left alone.
    const other = pressKey(dial(container), 'a');
    expect(other.defaultPrevented).toBe(false);
  });

  it('confirms the draft as 24-hour HH:mm', async () => {
    const onConfirm = vi.fn(async () => true);
    const { container } = mount({ initialTime: '21:38', onConfirm });

    flushSync(() => confirmButton(container).click());
    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm).toHaveBeenLastCalledWith('21:38');

    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-am')!.click());
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-step-inc')!.click());
    flushSync(() => confirmButton(container).click());
    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));
    expect(onConfirm).toHaveBeenLastCalledWith('10:38');
  });

  it('confirms midnight and noon period conversions', async () => {
    const midnight = mount({ initialTime: '00:05' });
    flushSync(() => confirmButton(midnight.container).click());
    await vi.waitFor(() => expect(midnight.props.onConfirm).toHaveBeenCalledWith('00:05'));

    const noon = mount({ initialTime: '00:05' });
    flushSync(() => panel(noon.container).querySelector<HTMLButtonElement>('.dtp-pm')!.click());
    flushSync(() => confirmButton(noon.container).click());
    await vi.waitFor(() => expect(noon.props.onConfirm).toHaveBeenCalledWith('12:05'));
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
    expect(close.querySelector('svg')).not.toBeNull();
    flushSync(() => close.click());
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

  it('cancels on Escape and stops propagation', () => {
    const { container, props } = mount();
    const bubble = vi.fn();
    document.addEventListener('keydown', bubble);
    let event!: KeyboardEvent;
    try {
      event = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      flushSync(() => {
        panel(container).dispatchEvent(event);
      });
    } finally {
      document.removeEventListener('keydown', bubble);
    }
    expect(event.defaultPrevented).toBe(true);
    expect(bubble).not.toHaveBeenCalled();
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

  it('keeps the panel open with an error when saving fails', async () => {
    const onConfirm = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('网络错误'))
      .mockRejectedValueOnce('boom');
    const { container } = mount({ onConfirm });

    for (const expected of ['修改失败，请重试', '网络错误', '修改失败，请重试']) {
      flushSync(() => confirmButton(container).click());
      await vi.waitFor(() => {
        expect(panel(container).querySelector('.dtp-error')?.textContent).toBe(expected);
      });
      expect(container.querySelector('.dtp-panel')).not.toBeNull();
      expect(confirmButton(container).getAttribute('aria-disabled')).toBeNull();
    }
    expect(onConfirm).toHaveBeenCalledTimes(3);
  });

  it('ignores edits and dismissal while saving', async () => {
    let resolveSave!: (value: boolean) => void;
    const onConfirm = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const { container, props } = mount({ initialTime: '21:38', onConfirm });
    flushSync(() => confirmButton(container).click());
    expect(onConfirm).toHaveBeenCalledWith('21:38');
    expect(confirmButton(container).getAttribute('aria-disabled')).toBe('true');
    expect(panel(container).querySelector('.dtp-cancel')?.getAttribute('aria-disabled')).toBe(
      'true',
    );

    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-step-inc')!.click());
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-am')!.click());
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-minute')!.click());
    pressKey(dial(container), 'ArrowUp');
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('09');
    expect(panel(container).querySelector('.dtp-pm')?.classList.contains('active')).toBe(true);
    expect(dial(container).classList.contains('is-hour')).toBe(true);

    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-cancel')!.click());
    expect(props.onCancel).not.toHaveBeenCalled();
    pressKey(panel(container), 'Escape');
    expect(props.onCancel).not.toHaveBeenCalled();
    flushSync(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(props.onCancel).not.toHaveBeenCalled();

    flushSync(() => confirmButton(container).click());
    expect(onConfirm).toHaveBeenCalledTimes(1);

    resolveSave(false);
    await vi.waitFor(() => {
      expect(panel(container).querySelector('.dtp-error')?.textContent).toBe('修改失败，请重试');
    });
    expect(confirmButton(container).getAttribute('aria-disabled')).toBeNull();
  });
});
