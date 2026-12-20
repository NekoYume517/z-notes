import { createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Select, {
  SELECT_OPTION_HEIGHT,
  selectPanelNaturalHeight,
  selectPanelPlacement,
  type SelectOption,
  type SelectProps,
} from './Select';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, 'Select.css'), 'utf8');

const OPTIONS: SelectOption[] = [
  { value: 'relevance', label: '相关度' },
  { value: 'updated', label: '最近更新' },
  { value: 'created', label: '最近创建' },
];

interface Harness {
  target: HTMLElement;
  root: Root;
  changes: string[];
  trigger: () => HTMLButtonElement;
  panel: () => HTMLElement | null;
  options: () => HTMLElement[];
  destroy: () => void;
}

const mounted: Harness[] = [];

afterEach(() => {
  while (mounted.length > 0) {
    const harness = mounted.pop();
    harness?.root.unmount();
    harness?.target.remove();
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function ControlledSelect({
  initialValue,
  onChange,
  ...rest
}: Omit<SelectProps, 'value' | 'onChange'> & {
  initialValue: string;
  onChange: (value: string) => void;
}) {
  const [value, setValue] = useState(initialValue);
  return createElement(Select, {
    ...rest,
    value,
    onChange: (next: string) => {
      onChange(next);
      setValue(next);
    },
  });
}

function mount(
  props: Partial<SelectProps> & { initialValue?: string } = {},
): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const changes: string[] = [];
  const root = createRoot(target);
  const {
    initialValue = props.value ?? props.options?.[0]?.value ?? '',
    ...selectProps
  } = props;
  flushSync(() =>
    root.render(
      createElement(ControlledSelect, {
        ...selectProps,
        ariaLabel: selectProps.ariaLabel ?? '测试下拉',
        options: selectProps.options ?? OPTIONS,
        initialValue,
        onChange: (next: string) => changes.push(next),
      }),
    ),
  );
  const harness: Harness = {
    target,
    root,
    changes,
    trigger: () => target.querySelector<HTMLButtonElement>('.znote-select-trigger')!,
    panel: () => document.body.querySelector<HTMLElement>('.znote-select-panel'),
    options: () =>
      Array.from(document.body.querySelectorAll<HTMLElement>('.znote-select-option')),
    destroy: () => {
      root.unmount();
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function click(element: Element): void {
  flushSync(() => (element as HTMLElement).click());
}

function press(target: EventTarget, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  flushSync(() => target.dispatchEvent(event));
  return event;
}

describe('Select trigger and popover structure', () => {
  it('renders a combobox trigger with the selected label and opens a portaled listbox on click', () => {
    const h = mount({ initialValue: 'updated' });
    const trigger = h.trigger();
    expect(trigger.getAttribute('role')).toBe('combobox');
    expect(trigger.getAttribute('aria-haspopup')).toBe('listbox');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-label')).toBe('测试下拉');
    expect(trigger.querySelector('.znote-select-value')?.textContent).toBe('最近更新');
    expect(h.panel()).toBeNull();

    click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const panel = h.panel()!;
    expect(panel).not.toBeNull();
    expect(panel.parentElement).toBe(document.body);
    expect(h.target.contains(panel)).toBe(false);
    expect(trigger.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.getAttribute('role')).toBe('listbox');
    expect(panel.getAttribute('aria-label')).toBe('测试下拉');

    const opts = h.options();
    expect(opts.map((option) => [option.dataset.value, option.textContent])).toEqual([
      ['relevance', '相关度'],
      ['updated', '最近更新'],
      ['created', '最近创建'],
    ]);
    expect(opts.map((option) => option.getAttribute('role'))).toEqual([
      'option',
      'option',
      'option',
    ]);
    expect(opts.map((option) => option.getAttribute('aria-selected'))).toEqual([
      'false',
      'true',
      'false',
    ]);
    const selected = opts[1];
    expect(selected.classList.contains('selected')).toBe(true);
    expect(selected.querySelector('.znote-select-check svg')).not.toBeNull();
    expect(opts[0].querySelector('.znote-select-check svg')).toBeNull();
    // The selected option starts highlighted and referenced by the trigger.
    expect(selected.classList.contains('active')).toBe(true);
    expect(trigger.getAttribute('aria-activedescendant')).toBe(selected.id);
    expect(document.getElementById(selected.id)).toBe(selected);

    // Picking an option updates the value and closes the listbox.
    click(opts[2]);
    expect(h.changes).toEqual(['created']);
    expect(h.panel()).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-controls')).toBeNull();
    expect(trigger.querySelector('.znote-select-value')?.textContent).toBe('最近创建');
    expect(document.activeElement).toBe(trigger);
  });

  it('does not fire onChange when picking the already selected value', () => {
    const h = mount({ initialValue: 'relevance' });
    click(h.trigger());
    click(h.options()[0]);
    expect(h.changes).toEqual([]);
    expect(h.panel()).toBeNull();
  });

  it('clicking the trigger again closes the listbox without changing the value', () => {
    const h = mount();
    click(h.trigger());
    expect(h.panel()).not.toBeNull();
    click(h.trigger());
    expect(h.panel()).toBeNull();
    expect(h.changes).toEqual([]);
  });

  it('shows a placeholder when the value matches no option and renders option icons and hints', () => {
    const h = mount({
      initialValue: 'missing',
      placeholder: '请选择',
      options: [
        { value: 'a', label: '选项 A', icon: 'folder', hint: '提示' },
        { value: 'b', label: '选项 B' },
      ],
    });
    const trigger = h.trigger();
    const value = trigger.querySelector('.znote-select-value')!;
    expect(value.textContent).toBe('请选择');
    expect(value.classList.contains('placeholder')).toBe(true);
    click(trigger);
    const opts = h.options();
    expect(opts[0].querySelector('.znote-select-option-icon svg')).not.toBeNull();
    expect(opts[0].querySelector('.znote-select-option-hint')?.textContent).toBe('提示');
    expect(opts[1].querySelector('.znote-select-option-icon')).toBeNull();
    click(opts[1]);
    expect(h.changes).toEqual(['b']);
    expect(value.classList.contains('placeholder')).toBe(false);
    expect(value.textContent).toBe('选项 B');
  });

  it('forwards id, name (hidden input), data-testid and disabled to the trigger', () => {
    const h = mount({
      initialValue: 'updated',
      id: 'sort-field',
      name: 'sort',
      'data-testid': 'sort-select',
    });
    const trigger = h.trigger();
    expect(trigger.id).toBe('sort-field');
    expect(trigger.dataset.testid).toBe('sort-select');
    const hidden = h.target.querySelector<HTMLInputElement>('input[type="hidden"]')!;
    expect(hidden.name).toBe('sort');
    expect(hidden.value).toBe('updated');

    const disabled = mount({ disabled: true });
    const disabledTrigger = disabled.trigger();
    expect(disabledTrigger.disabled).toBe(true);
    click(disabledTrigger);
    expect(disabled.panel()).toBeNull();
    press(disabledTrigger, 'ArrowDown');
    expect(disabled.panel()).toBeNull();
  });
});

describe('Select keyboard interaction', () => {
  it('opens with Arrow/Enter/Space, moves with arrows and Home/End, and selects with Enter', () => {
    const h = mount({ initialValue: 'updated' });
    const trigger = h.trigger();
    trigger.focus();

    const opened = press(trigger, 'ArrowDown');
    expect(opened.defaultPrevented).toBe(true);
    expect(h.panel()).not.toBeNull();
    // Opens on the selected option.
    expect(h.options()[1].classList.contains('active')).toBe(true);

    press(trigger, 'ArrowDown');
    expect(h.options()[2].classList.contains('active')).toBe(true);
    press(trigger, 'ArrowDown');
    expect(h.options()[0].classList.contains('active')).toBe(true);
    press(trigger, 'ArrowUp');
    expect(h.options()[2].classList.contains('active')).toBe(true);
    press(trigger, 'Home');
    expect(h.options()[0].classList.contains('active')).toBe(true);
    press(trigger, 'End');
    expect(h.options()[2].classList.contains('active')).toBe(true);
    expect(trigger.getAttribute('aria-activedescendant')).toBe(h.options()[2].id);

    press(trigger, 'Enter');
    expect(h.changes).toEqual(['created']);
    expect(h.panel()).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Space reopens and picks the highlighted option too.
    press(trigger, ' ');
    expect(h.panel()).not.toBeNull();
    expect(h.options()[2].classList.contains('active')).toBe(true);
    press(trigger, 'ArrowUp');
    press(trigger, ' ');
    expect(h.changes).toEqual(['created', 'updated']);
    expect(h.panel()).toBeNull();

    // Enter also opens when closed.
    press(trigger, 'Enter');
    expect(h.panel()).not.toBeNull();
    press(trigger, 'Escape');
  });

  it('closes on Escape, keeps focus on the trigger and stops the event from reaching parents', () => {
    const h = mount({ initialValue: 'relevance' });
    const trigger = h.trigger();
    trigger.focus();
    const documentKeydown = vi.fn();
    document.addEventListener('keydown', documentKeydown);
    try {
      press(trigger, 'ArrowDown');
      expect(h.panel()).not.toBeNull();
      documentKeydown.mockClear();
      const event = press(trigger, 'Escape');
      expect(event.defaultPrevented).toBe(true);
      expect(h.panel()).toBeNull();
      expect(h.changes).toEqual([]);
      expect(document.activeElement).toBe(trigger);
      expect(documentKeydown).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', documentKeydown);
    }
  });

  it('closes on Tab without preventing the default focus move', () => {
    const h = mount();
    const trigger = h.trigger();
    trigger.focus();
    press(trigger, 'Enter');
    expect(h.panel()).not.toBeNull();
    const event = press(trigger, 'Tab');
    expect(event.defaultPrevented).toBe(false);
    expect(h.panel()).toBeNull();
    expect(h.changes).toEqual([]);
  });

  it('skips disabled options during keyboard navigation and ignores clicks on them', () => {
    const h = mount({
      initialValue: 'a',
      options: [
        { value: 'a', label: 'Alpha' },
        { value: 'b', label: 'Beta', disabled: true },
        { value: 'c', label: 'Gamma' },
      ],
    });
    const trigger = h.trigger();
    trigger.focus();
    press(trigger, 'ArrowDown');
    expect(h.options()[0].classList.contains('active')).toBe(true);
    press(trigger, 'ArrowDown');
    expect(h.options()[2].classList.contains('active')).toBe(true);
    press(trigger, 'ArrowUp');
    expect(h.options()[0].classList.contains('active')).toBe(true);
    press(trigger, 'End');
    expect(h.options()[2].classList.contains('active')).toBe(true);

    const disabledOption = h.options()[1];
    expect(disabledOption.getAttribute('aria-disabled')).toBe('true');
    click(disabledOption);
    expect(h.changes).toEqual([]);
    expect(h.panel()).not.toBeNull();
    press(trigger, 'Escape');
  });

  it('jumps to a matching option while typing (type-ahead)', () => {
    const fruits = mount({
      initialValue: 'a',
      options: [
        { value: 'a', label: 'Apple' },
        { value: 'b', label: 'Banana' },
        { value: 'c', label: 'Cherry' },
      ],
    });
    const fruitTrigger = fruits.trigger();
    fruitTrigger.focus();
    // Typing a printable character opens the list on the next matching label.
    press(fruitTrigger, 'c');
    expect(fruits.panel()).not.toBeNull();
    expect(fruits.options()[2].classList.contains('active')).toBe(true);
    press(fruitTrigger, 'Escape');
    expect(fruits.panel()).toBeNull();
    // Multi-character prefixes accumulate ("ba" -> Banana).
    press(fruitTrigger, 'b');
    expect(fruits.options()[1].classList.contains('active')).toBe(true);
    press(fruitTrigger, 'a');
    expect(fruits.options()[1].classList.contains('active')).toBe(true);
    press(fruitTrigger, 'Enter');
    expect(fruits.changes).toEqual(['b']);
  });
});

describe('Select dismissal', () => {
  it('closes on outside pointerdown but ignores pointers inside the popover or on the trigger', () => {
    const h = mount();
    click(h.trigger());
    const panel = h.panel()!;
    flushSync(() => panel.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })));
    expect(h.panel()).not.toBeNull();
    flushSync(() => h.trigger().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })));
    expect(h.panel()).not.toBeNull();
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    flushSync(() => outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })));
    expect(h.panel()).toBeNull();
    outside.remove();
  });

  it('closes on scrolling outside the list and on window resize, but keeps open for list scrolling', () => {
    const h = mount();
    click(h.trigger());
    const panel = h.panel()!;
    flushSync(() => panel.dispatchEvent(new Event('scroll')));
    expect(h.panel()).not.toBeNull();
    flushSync(() => window.dispatchEvent(new Event('scroll')));
    expect(h.panel()).toBeNull();

    click(h.trigger());
    expect(h.panel()).not.toBeNull();
    flushSync(() => window.dispatchEvent(new Event('resize')));
    expect(h.panel()).toBeNull();
  });

  it('removes the portal when unmounted while open', () => {
    const h = mount();
    click(h.trigger());
    expect(h.panel()).not.toBeNull();
    flushSync(() => h.root.unmount());
    expect(h.panel()).toBeNull();
  });

  it('hosts the listbox inside an open native dialog so the modal top layer never covers it', () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const root = createRoot(target);
    flushSync(() =>
      root.render(
        createElement(
          'dialog',
          { open: true },
          createElement(Select, {
            ariaLabel: '对话框下拉',
            value: 'a',
            options: [
              { value: 'a', label: 'A' },
              { value: 'b', label: 'B' },
            ],
            onChange: () => undefined,
          }),
        ),
      ),
    );
    const trigger = target.querySelector<HTMLButtonElement>('.znote-select-trigger')!;
    click(trigger);
    const panel = document.querySelector<HTMLElement>('.znote-select-panel')!;
    expect(panel.parentElement).toBe(target.querySelector('dialog'));
    flushSync(() => root.unmount());
    target.remove();
  });
});

describe('Select placement', () => {
  const trigger = (left: number, top: number, width = 100, height = 30) => ({
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  });

  it('computes the natural panel height from the option count', () => {
    expect(selectPanelNaturalHeight(0)).toBe(44);
    expect(selectPanelNaturalHeight(3)).toBe(3 * SELECT_OPTION_HEIGHT + 2 * 2 + 12);
  });

  it('opens below with room, grows to the trigger width and clamps horizontally', () => {
    const below = selectPanelPlacement(trigger(100, 100), 124, { width: 1024, height: 768 });
    expect(below).toEqual({ left: 100, top: 134, width: 180, maxHeight: 124, placement: 'below' });

    const wide = selectPanelPlacement(trigger(100, 100, 300), 124, { width: 1024, height: 768 });
    expect(wide.width).toBe(300);

    const rightEdge = selectPanelPlacement(trigger(950, 100), 124, { width: 1024, height: 768 });
    expect(rightEdge.left).toBe(1024 - 180 - 8);
    expect(rightEdge.left + rightEdge.width).toBeLessThanOrEqual(1024 - 8);

    const leftEdge = selectPanelPlacement(trigger(-40, 100), 124, { width: 1024, height: 768 });
    expect(leftEdge.left).toBe(8);
  });

  it('flips above when there is no room below and caps the height to the space', () => {
    const above = selectPanelPlacement(trigger(300, 700), 124, { width: 1024, height: 800 });
    expect(above.placement).toBe('above');
    expect(above.maxHeight).toBe(124);
    expect(above.top).toBe(700 - 4 - 124);

    const tall = selectPanelPlacement(trigger(300, 500), 390, { width: 1024, height: 600 });
    expect(tall.placement).toBe('above');
    expect(tall.maxHeight).toBeLessThanOrEqual(500 - 4 - 8);
    expect(tall.top).toBeGreaterThanOrEqual(8);
  });

  it('never exceeds the viewport width on tiny screens', () => {
    const narrow = selectPanelPlacement(trigger(10, 10, 300), 124, { width: 160, height: 400 });
    expect(narrow.left).toBe(8);
    expect(narrow.width).toBe(160 - 16);
  });

  it('applies the computed placement to the portaled panel and flips near the bottom', () => {
    const h = mount();
    const rect = {
      left: 300,
      top: 700,
      right: 420,
      bottom: 730,
      width: 120,
      height: 30,
      x: 300,
      y: 700,
      toJSON: () => ({}),
    } as DOMRect;
    vi.spyOn(h.trigger(), 'getBoundingClientRect').mockReturnValue(rect);
    click(h.trigger());
    const panel = h.panel()!;
    expect(panel.dataset.placement).toBe('above');
    expect(panel.style.left).toBe('300px');
    expect(panel.style.top).toBe(`${700 - 4 - selectPanelNaturalHeight(3)}px`);
    expect(panel.style.width).toBe('180px');
    expect(panel.style.maxHeight).toBe(`${selectPanelNaturalHeight(3)}px`);
    expect(panel.style.visibility).toBe('visible');
  });
});

describe('Select styling contract', () => {
  it('uses design tokens only and matches the folder picker popover look', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\(/i);
    expect(css).toContain('var(--color-surface)');
    expect(css).toContain('var(--color-surface-muted)');
    expect(css).toContain('var(--color-accent-soft)');
    expect(css).toContain('var(--color-accent)');
    expect(css).toContain('var(--color-border)');
    expect(css).toContain('var(--color-focus-ring)');
    expect(css).toContain('var(--shadow-popover)');
    expect(css).toContain('border-radius: 13px');
    expect(css).toContain('min-height: 36px');
    expect(css).toContain('z-index: var(--z-modal)');
    // The trigger chevron rotates while open.
    expect(css).toMatch(/\[aria-expanded='true'\] \.znote-select-chevron \{[^}]*transform: rotate\(180deg\)/);
  });

  it('animates the popover only when reduced motion is not requested', () => {
    expect(css).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(css).toContain('@keyframes znote-select-in');
    expect(css).toContain('translateY(-4px) scale(0.97)');
    expect(css).toContain('@keyframes znote-select-in-above');
    expect(css).toContain('translateY(4px) scale(0.97)');
    expect(css).toContain('animation: znote-select-in var(--duration-base)');
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.znote-select-panel \{[\s\S]*animation: none/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*transition: none/);
  });
});
