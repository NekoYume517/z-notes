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
  return { container, anchor, host, props, root };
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

/** A point at `angle` degrees clockwise from the top, 60px from the centre. */
function pointAt(angle: number): { x: number; y: number } {
  return dialPoint(angle, 60, 94, 94);
}

describe('TimePickerPanel helpers', () => {
  it('converts a 24-hour HH:mm string into draft parts', () => {
    expect(toDraftTime('00:05')).toEqual({ hour: 0, minute: 5 });
    expect(toDraftTime('09:38')).toEqual({ hour: 9, minute: 38 });
    expect(toDraftTime('12:00')).toEqual({ hour: 12, minute: 0 });
    expect(toDraftTime('21:38')).toEqual({ hour: 21, minute: 38 });
    expect(toDraftTime('23:59')).toEqual({ hour: 23, minute: 59 });
    for (const bad of ['', 'bad', '24:00', '12:60', '9:05', '09:5']) {
      expect(toDraftTime(bad), bad).toEqual({ hour: 0, minute: 0 });
    }
  });

  it('converts 24-hour draft parts back into HH:mm with wrapping', () => {
    expect(fromDraftTime(21, 38)).toBe('21:38');
    expect(fromDraftTime(0, 5)).toBe('00:05');
    expect(fromDraftTime(12, 0)).toBe('12:00');
    expect(fromDraftTime(23, 59)).toBe('23:59');
    expect(fromDraftTime(24, 0)).toBe('00:00');
    expect(fromDraftTime(25, 61)).toBe('01:01');
    expect(fromDraftTime(-1, -1)).toBe('23:59');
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

  it('snaps angles to 24-hour values and minutes', () => {
    expect(hourFromAngle(0)).toBe(0);
    expect(hourFromAngle(7)).toBe(0);
    expect(hourFromAngle(8)).toBe(1);
    expect(hourFromAngle(15)).toBe(1);
    expect(hourFromAngle(90)).toBe(6);
    expect(hourFromAngle(180)).toBe(12);
    expect(hourFromAngle(270)).toBe(18);
    expect(hourFromAngle(345)).toBe(23);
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

  it('finds dial points clockwise from an angle', () => {
    const top = dialPoint(0, 82, 94, 94);
    expect(top.x).toBeCloseTo(94, 5);
    expect(top.y).toBeCloseTo(12, 5);
    const right = dialPoint(90, 82, 94, 94);
    expect(right.x).toBeCloseTo(176, 5);
    expect(right.y).toBeCloseTo(94, 5);
    const bottom = dialPoint(180, 82, 94, 94);
    expect(bottom.x).toBeCloseTo(94, 5);
    expect(bottom.y).toBeCloseTo(176, 5);
    const left = dialPoint(270, 82, 94, 94);
    expect(left.x).toBeCloseTo(12, 5);
    expect(left.y).toBeCloseTo(94, 5);
  });
});

describe('TimePickerPanel', () => {
  it('renders 21:38 in 24-hour form on the hour dial without any period toggle', () => {
    const { container } = mount({ initialTime: '21:38' });
    const dialog = panel(container);
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-label')).toBe('时间');
    expect(dialog.classList.contains('dtp-panel--time')).toBe(true);
    expect(dialog.querySelector('.dtp-title')?.textContent).toBe('时间');
    expect(dialog.querySelector('.dtp-period')).toBeNull();
    expect(dialog.querySelector('.dtp-am')).toBeNull();
    expect(dialog.querySelector('.dtp-pm')).toBeNull();

    const hourDigit = dialog.querySelector<HTMLButtonElement>('.dtp-hour')!;
    const minuteDigit = dialog.querySelector<HTMLButtonElement>('.dtp-minute')!;
    expect(hourDigit.textContent).toBe('21');
    expect(minuteDigit.textContent).toBe('38');
    expect(hourDigit.classList.contains('active')).toBe(true);
    expect(hourDigit.getAttribute('aria-pressed')).toBe('true');
    expect(hourDigit.getAttribute('aria-label')).toBe('小时 21');
    expect(minuteDigit.classList.contains('active')).toBe(false);
    expect(minuteDigit.getAttribute('aria-pressed')).toBe('false');
    expect(minuteDigit.getAttribute('aria-label')).toBe('分钟 38');

    const slider = dial(container);
    expect(slider.getAttribute('role')).toBe('slider');
    expect(slider.getAttribute('tabindex')).toBe('0');
    expect(slider.classList.contains('is-hour')).toBe(true);
    expect(slider.getAttribute('aria-label')).toBe('小时');
    expect(slider.getAttribute('aria-valuemin')).toBe('0');
    expect(slider.getAttribute('aria-valuemax')).toBe('23');
    expect(slider.getAttribute('aria-valuenow')).toBe('21');
    expect(slider.getAttribute('aria-valuetext')).toBe('21 小时');
    expect(slider.style.width).toBe('188px');
    expect(slider.style.height).toBe('188px');

    const svg = slider.querySelector('svg.dtp-dial-svg')!;
    expect(svg.getAttribute('viewBox')).toBe('0 0 188 188');
    const background = slider.querySelector('circle')!;
    expect(background.getAttribute('cx')).toBe('94');
    expect(background.getAttribute('cy')).toBe('94');
    expect(background.getAttribute('r')).toBe('92');
    expect(background.getAttribute('fill')).toBe('var(--color-surface-muted)');

    // Hour labels are every 3 hours so the dial stays airy.
    expect(labels(container)).toEqual(['0', '3', '6', '9', '12', '15', '18', '21']);
    const selectedLabel = slider.querySelector('.dtp-dial-label.selected')!;
    expect(selectedLabel.textContent).toBe('21');
    expect(selectedLabel.getAttribute('fill')).toBe('var(--color-accent)');
    expect(selectedLabel.getAttribute('font-weight')).toBe('600');
    expect(selectedLabel.getAttribute('font-size')).toBe('12');

    const valueText = slider.querySelector('.dtp-dial-value')!;
    expect(valueText.textContent).toBe('21');
    expect(valueText.getAttribute('font-size')).toBe('28');
    expect(valueText.getAttribute('font-weight')).toBe('600');
    expect(valueText.getAttribute('fill')).toBe('var(--color-text)');
    const unitText = slider.querySelector('.dtp-dial-unit')!;
    expect(unitText.textContent).toBe('小时');
    expect(unitText.getAttribute('font-size')).toBe('11');
    expect(unitText.getAttribute('fill')).toBe('var(--color-text-muted)');

    const dot = slider.querySelector('.dtp-dial-dot')!;
    const expectedDot = dialPoint(21 * 15, 84, 94, 94);
    expect(Number(dot.getAttribute('cx'))).toBeCloseTo(expectedDot.x, 5);
    expect(Number(dot.getAttribute('cy'))).toBeCloseTo(expectedDot.y, 5);
    expect(dot.getAttribute('r')).toBe('5');
    expect(dot.getAttribute('fill')).toBe('var(--color-accent)');
  });

  it('switches to the minute dial when the minute digit is clicked', async () => {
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
    // 38 is not a multiple of 5, so no label is highlighted; the dot still
    // follows the exact minute angle.
    expect(panel(container).querySelector('.dtp-dial-label.selected')).toBeNull();
    expect(panel(container).querySelector('.dtp-dial-value')?.textContent).toBe('38');
    expect(panel(container).querySelector('.dtp-dial-unit')?.textContent).toBe('分钟');

    const dot = slider.querySelector('.dtp-dial-dot')!;
    const expected = dialPoint(38 * 6, 84, 94, 94);
    // The dot glides around the dial circle to the new angle.
    await vi.waitFor(() => {
      expect(Number(dot.getAttribute('cx'))).toBeCloseTo(expected.x, 5);
      expect(Number(dot.getAttribute('cy'))).toBeCloseTo(expected.y, 5);
    });

    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-minute')!.click());
    expect(dial(container).classList.contains('is-minute')).toBe(true);
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-hour')!.click());
    expect(dial(container).classList.contains('is-hour')).toBe(true);
    expect(labels(container).length).toBe(8);
    expect(labels(container)[7]).toBe('21');

    // A multiple-of-five minute highlights its matching label.
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-minute')!.click());
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-step-inc')!.click());
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-step-inc')!.click());
    expect(labels(container).length).toBe(12);
    expect(panel(container).querySelector('.dtp-dial-label.selected')?.textContent).toBe('40');

    // A non-multiple-of-3 hour highlights no label (the centre value + dot
    // still show the exact hour).
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-hour')!.click());
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-step-inc')!.click());
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-step-inc')!.click());
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('23');
    expect(panel(container).querySelector('.dtp-dial-label.selected')).toBeNull();
  });

  it('slides the active digit indicator between the hour and minute boxes', () => {
    const { container } = mount({ initialTime: '21:38' });
    const hourBtn = panel(container).querySelector<HTMLButtonElement>('.dtp-hour')!;
    const minuteBtn = panel(container).querySelector<HTMLButtonElement>('.dtp-minute')!;
    Object.defineProperty(hourBtn, 'offsetLeft', { configurable: true, value: 4 });
    Object.defineProperty(hourBtn, 'offsetTop', { configurable: true, value: 8 });
    Object.defineProperty(hourBtn, 'offsetWidth', { configurable: true, value: 36 });
    Object.defineProperty(hourBtn, 'offsetHeight', { configurable: true, value: 41 });
    Object.defineProperty(minuteBtn, 'offsetLeft', { configurable: true, value: 58 });
    Object.defineProperty(minuteBtn, 'offsetTop', { configurable: true, value: 8 });
    Object.defineProperty(minuteBtn, 'offsetWidth', { configurable: true, value: 36 });
    Object.defineProperty(minuteBtn, 'offsetHeight', { configurable: true, value: 41 });

    // Re-render to measure the mocked layout for each mode.
    const indicator = () => panel(container).querySelector<HTMLElement>('.dtp-digit-indicator')!;
    expect(indicator()).not.toBeNull();

    flushSync(() => minuteBtn.click());
    expect(indicator().style.transform).toBe('translate(58px, 8px)');
    expect(indicator().style.width).toBe('36px');

    flushSync(() => hourBtn.click());
    expect(indicator().style.transform).toBe('translate(4px, 8px)');
    expect(indicator().style.width).toBe('36px');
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
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('22');
    flushSync(() => inc().click());
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('23');
    flushSync(() => inc().click());
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('00');
    flushSync(() => dec().click());
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('23');
    expect(panel(container).querySelector('.dtp-dial-value')?.textContent).toBe('23');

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

  it('picks hours on the 24-hour dial, follows drags and auto-advances to minutes on release', async () => {
    const { container } = mount({ initialTime: '21:38' });
    let slider = dial(container);
    mockDialRect(slider);

    pointer(slider, 'pointerdown', 94, 10); // 12 o'clock → 00
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('00');
    expect(dial(container).getAttribute('aria-valuenow')).toBe('0');
    expect(panel(container).querySelector('.dtp-dial-value')?.textContent).toBe('0');
    expect(dial(container).classList.contains('is-hour')).toBe(true);

    const six = pointAt(90); // 3 o'clock → 06 on a 24-hour dial
    pointer(slider, 'pointermove', six.x, six.y);
    await settle();
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('06');
    expect(panel(container).querySelector('.dtp-dial-value')?.textContent).toBe('6');

    pointer(slider, 'pointerup', six.x, six.y);
    expect(dial(container).classList.contains('is-minute')).toBe(true);
    expect(dial(container).getAttribute('aria-label')).toBe('分钟');
    expect(panel(container).querySelector('.dtp-minute')?.classList.contains('active')).toBe(true);

    const second = mount({ initialTime: '21:38' });
    slider = dial(second.container);
    mockDialRect(slider);
    const three = pointAt(45); // between 45° → hour 3
    pointer(slider, 'pointerdown', three.x, three.y);
    expect(panel(second.container).querySelector('.dtp-hour')?.textContent).toBe('03');
    pointer(slider, 'pointerup', three.x, three.y);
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

    const point38 = dialPoint(38 * 6, 84, 94, 94);
    pointer(slider, 'pointermove', point38.x, point38.y);
    await settle();
    expect(panel(container).querySelector('.dtp-minute')?.textContent).toBe('38');
    const dot = slider.querySelector('.dtp-dial-dot')!;
    // The dot glides around the circle toward the pointer during the drag.
    await vi.waitFor(() => {
      expect(Number(dot.getAttribute('cx'))).toBeCloseTo(point38.x, 5);
      expect(Number(dot.getAttribute('cy'))).toBeCloseTo(point38.y, 5);
    });

    pointer(slider, 'pointerup', point38.x, point38.y);
    expect(dial(container).classList.contains('is-minute')).toBe(true);
  });

  it('ignores presses outside the ring and does not advance on pointercancel', () => {
    const { container } = mount({ initialTime: '21:38' });
    let slider = dial(container);
    mockDialRect(slider);

    pointer(slider, 'pointerdown', 1, 1);
    pointer(slider, 'pointerup', 1, 1);
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('21');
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
    expect(panel(fresh.container).querySelector('.dtp-hour')?.textContent).toBe('21');
  });

  it('changes the active value with keyboard controls without switching mode', () => {
    const { container } = mount({ initialTime: '21:38' });
    const hourText = () => panel(container).querySelector('.dtp-hour')?.textContent;
    const minuteText = () => panel(container).querySelector('.dtp-minute')?.textContent;

    expect(pressKey(dial(container), 'ArrowUp').defaultPrevented).toBe(true);
    expect(hourText()).toBe('22');
    pressKey(dial(container), 'ArrowDown');
    expect(hourText()).toBe('21');
    pressKey(dial(container), 'ArrowRight');
    expect(hourText()).toBe('22');
    pressKey(dial(container), 'ArrowLeft');
    expect(hourText()).toBe('21');
    pressKey(dial(container), 'Home');
    expect(hourText()).toBe('00');
    pressKey(dial(container), 'End');
    expect(hourText()).toBe('23');
    pressKey(dial(container), 'ArrowUp');
    expect(hourText()).toBe('00');
    pressKey(dial(container), 'PageDown');
    expect(hourText()).toBe('23');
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

    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-step-inc')!.click());
    flushSync(() => confirmButton(container).click());
    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));
    expect(onConfirm).toHaveBeenLastCalledWith('22:38');
  });

  it('confirms midnight and noon without any period control', async () => {
    const midnight = mount({ initialTime: '00:05' });
    flushSync(() => confirmButton(midnight.container).click());
    await vi.waitFor(() => expect(midnight.props.onConfirm).toHaveBeenCalledWith('00:05'));

    const noon = mount({ initialTime: '12:05' });
    flushSync(() => confirmButton(noon.container).click());
    await vi.waitFor(() => expect(noon.props.onConfirm).toHaveBeenCalledWith('12:05'));
  });

  it('adds the leaving class while the exit animation plays', () => {
    const { container, root, props } = mount();
    expect(panel(container).classList.contains('dtp-leaving')).toBe(false);
    flushSync(() =>
      root.render(createElement(TimePickerPanel, { ...props, leaving: true })),
    );
    expect(panel(container).classList.contains('dtp-leaving')).toBe(true);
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
    flushSync(() => panel(container).querySelector<HTMLButtonElement>('.dtp-minute')!.click());
    pressKey(dial(container), 'ArrowUp');
    expect(panel(container).querySelector('.dtp-hour')?.textContent).toBe('21');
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
