import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import Glyph from '../design/Glyph';
import type { IconName } from '../design/icon/icons';
import './Select.css';

/** One row of a {@link Select}. */
export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  /** Optional leading icon (same glyph set as the rest of the app). */
  icon?: IconName;
  /** Optional muted trailing hint (e.g. a short capability note). */
  hint?: string;
}

export interface SelectProps {
  /** Currently selected option value. */
  value: string;
  options: readonly SelectOption[];
  /** Called with the newly picked value (never for the current value). */
  onChange: (value: string) => void;
  /** Accessible name for the trigger (aria-label). */
  ariaLabel?: string;
  /** JSX-friendly alias so call sites can keep `aria-label="…"`. */
  'aria-label'?: string;
  /** id placed on the trigger so a `<label htmlFor>` targets it. */
  id?: string;
  /** Form field name: renders a hidden input carrying the current value. */
  name?: string;
  disabled?: boolean;
  /** Shown (muted) when `value` matches no option. */
  placeholder?: string;
  /** Extra class on the root wrapper (layout / context box styling). */
  className?: string;
  /** Extra class on the trigger button (context styling such as `.dialog-field`). */
  triggerClassName?: string;
  /** data-testid placed on the trigger button. */
  testId?: string;
  /** JSX-friendly alias for `testId`. */
  'data-testid'?: string;
  /** Accessible name for the listbox; defaults to the trigger label. */
  listLabel?: string;
  /** Minimum panel width in px (defaults to 180). */
  minPanelWidth?: number;
  /** Maximum panel width in px (defaults to 420). */
  maxPanelWidth?: number;
  /** Maximum panel height in px (defaults to 320). */
  maxPanelHeight?: number;
}

export interface SelectRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface SelectViewport {
  width: number;
  height: number;
}

export interface SelectPanelPlacement {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  placement: 'below' | 'above';
}

export interface SelectPlacementLimits {
  minWidth?: number;
  maxWidth?: number;
  maxHeight?: number;
}

export const SELECT_EDGE = 8;
export const SELECT_GAP = 4;
export const SELECT_MIN_WIDTH = 180;
export const SELECT_MAX_WIDTH = 420;
export const SELECT_MAX_HEIGHT = 320;
export const SELECT_OPTION_HEIGHT = 36;
export const SELECT_OPTION_GAP = 2;
export const SELECT_PANEL_PADDING = 6;
export const SELECT_LEAVE_MS = 130;

/** Natural height of the portaled panel for `count` options. */
export function selectPanelNaturalHeight(count: number): number {
  if (count <= 0) return 44;
  return count * SELECT_OPTION_HEIGHT + Math.max(0, count - 1) * SELECT_OPTION_GAP + SELECT_PANEL_PADDING * 2;
}

/**
 * Position the portaled listbox under (or above) its trigger. Pure so the
 * flip / clamp branches are unit-tested: the panel is at least `minWidth` and
 * at most `maxWidth` wide, never wider than the viewport, and flips above the
 * trigger when there is more room there. `panelHeight` is the natural content
 * height (see {@link selectPanelNaturalHeight}).
 */
export function selectPanelPlacement(
  trigger: SelectRect,
  panelHeight: number,
  viewport: SelectViewport,
  limits: SelectPlacementLimits = {},
): SelectPanelPlacement {
  const edge = SELECT_EDGE;
  const gap = SELECT_GAP;
  const minWidth = limits.minWidth ?? SELECT_MIN_WIDTH;
  const maxWidth = limits.maxWidth ?? SELECT_MAX_WIDTH;
  const heightLimit = limits.maxHeight ?? SELECT_MAX_HEIGHT;
  const availableWidth = Math.max(1, viewport.width - edge * 2);
  const width = Math.max(1, Math.min(Math.max(trigger.width, minWidth), maxWidth, availableWidth));
  const maxLeft = Math.max(edge, viewport.width - width - edge);
  const left = Math.max(edge, Math.min(trigger.left, maxLeft));

  const natural = Math.min(panelHeight, heightLimit, Math.max(1, viewport.height - edge * 2));
  const spaceBelow = viewport.height - trigger.bottom - gap - edge;
  const spaceAbove = trigger.top - gap - edge;
  const placement: 'below' | 'above' =
    natural <= spaceBelow || spaceBelow >= spaceAbove ? 'below' : 'above';
  const available = placement === 'below' ? spaceBelow : spaceAbove;
  const maxHeight = Math.max(48, Math.min(natural, Math.max(48, available)));
  const usedHeight = Math.min(natural, maxHeight);
  let top = placement === 'below' ? trigger.bottom + gap : trigger.top - gap - usedHeight;
  top = Math.max(edge, Math.min(top, Math.max(edge, viewport.height - usedHeight - edge)));
  return { left, top, width, maxHeight, placement };
}

function firstEnabledIndex(options: readonly SelectOption[]): number {
  return options.findIndex((option) => !option.disabled);
}

function lastEnabledIndex(options: readonly SelectOption[]): number {
  for (let index = options.length - 1; index >= 0; index -= 1) {
    if (!options[index]?.disabled) return index;
  }
  return -1;
}

function nextEnabledIndex(options: readonly SelectOption[], from: number, step: 1 | -1): number {
  const count = options.length;
  if (count === 0) return -1;
  let index = from;
  for (let stepCount = 0; stepCount < count; stepCount += 1) {
    index = (index + step + count) % count;
    if (!options[index]?.disabled) return index;
  }
  return from;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Shared custom dropdown replacing native `<select>`: a token-styled trigger
 * button with a rotating chevron and a portaled listbox that matches the
 * editor folder picker (13px surface panel, 36px rows, selected row with an
 * accent check). Keyboard: Arrow/Home/End move the highlight, Enter/Space
 * pick, Esc closes and keeps focus on the trigger, Tab closes, printable
 * characters jump to a matching option. Outside pointerdown, scrolling
 * outside the panel and window resize close it. The listbox renders in a
 * portal on `document.body` and flips above the trigger when the viewport has
 * no room below.
 */
export default function Select({
  value,
  options,
  onChange,
  ariaLabel,
  'aria-label': ariaLabelAttr,
  id,
  name,
  disabled = false,
  placeholder,
  className,
  triggerClassName,
  testId,
  'data-testid': testIdAttr,
  listLabel,
  minPanelWidth = SELECT_MIN_WIDTH,
  maxPanelWidth = SELECT_MAX_WIDTH,
  maxPanelHeight = SELECT_MAX_HEIGHT,
}: SelectProps) {
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<number | null>(null);
  const typeBuffer = useRef<{ text: string; timer: number | null }>({ text: '', timer: null });
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [placement, setPlacement] = useState<SelectPanelPlacement | null>(null);

  const label = ariaLabel ?? ariaLabelAttr;
  const resolvedTestId = testId ?? testIdAttr;
  const selectedIndex = options.findIndex((option) => option.value === value);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const active = open && activeIndex >= 0 && activeIndex < options.length ? activeIndex : -1;
  const optionId = (index: number) => `${listId}-option-${index}`;

  function clearCloseTimer(): void {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }

  function resetTypeBuffer(): void {
    if (typeBuffer.current.timer !== null) {
      window.clearTimeout(typeBuffer.current.timer);
      typeBuffer.current.timer = null;
    }
    typeBuffer.current.text = '';
  }

  useEffect(() => () => {
    clearCloseTimer();
    resetTypeBuffer();
  }, []);

  // Place the portaled listbox under the trigger (flipping above when there is
  // more room there) and keep it inside the viewport. Runs before paint so the
  // panel never flashes at 0,0.
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const next = selectPanelPlacement(
      {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      },
      selectPanelNaturalHeight(options.length),
      { width: window.innerWidth || 1024, height: window.innerHeight || 768 },
      { minWidth: minPanelWidth, maxWidth: maxPanelWidth, maxHeight: maxPanelHeight },
    );
    setPlacement((previous) =>
      previous &&
      previous.left === next.left &&
      previous.top === next.top &&
      previous.width === next.width &&
      previous.maxHeight === next.maxHeight &&
      previous.placement === next.placement
        ? previous
        : next,
    );
  }, [open, options.length, minPanelWidth, maxPanelWidth, maxPanelHeight]);

  // Keep the highlighted option visible inside the scrolling panel.
  useEffect(() => {
    if (!open || active < 0) return;
    const panel = panelRef.current;
    const row = panel?.querySelector<HTMLElement>(`[data-option-index="${active}"]`);
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active]);

  // While open: outside pointerdown, scrolling outside the panel and resizing
  // close the listbox. Escape is captured so an enclosing Dialog or the search
  // page does not also react to it.
  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: Event): void {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      closeList();
    }
    function onScroll(event: Event): void {
      const target = event.target;
      if (target instanceof Node && panelRef.current?.contains(target)) return;
      closeList();
    }
    function onResize(): void {
      closeList();
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeList(true);
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKeyDown, true);
    };
    // closeList only touches refs and state setters, all stable for this lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function openList(prefer: 'selected' | 'last' = 'selected'): void {
    if (disabled) return;
    clearCloseTimer();
    const panel = panelRef.current;
    panel?.getAnimations?.().forEach((animation) => animation.cancel());
    const selectedEnabled = options.findIndex(
      (option) => option.value === value && !option.disabled,
    );
    setActiveIndex(
      selectedEnabled >= 0
        ? selectedEnabled
        : prefer === 'last'
          ? lastEnabledIndex(options)
          : firstEnabledIndex(options),
    );
    setPlacement(null);
    setOpen(true);
    setMounted(true);
  }

  function closeList(refocus = false): void {
    if (!open && !mounted) return;
    setOpen(false);
    setActiveIndex(-1);
    resetTypeBuffer();
    const panel = panelRef.current;
    const canAnimateClose =
      mounted && panel && typeof panel.animate === 'function' && !prefersReducedMotion();
    if (canAnimateClose && panel) {
      const dy = placement?.placement === 'above' ? 4 : -4;
      try {
        panel.animate(
          [
            { opacity: 1, transform: 'translateY(0) scale(1)' },
            { opacity: 0, transform: `translateY(${dy}px) scale(0.97)` },
          ],
          { duration: SELECT_LEAVE_MS, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'forwards' },
        );
      } catch {
        // Animation is cosmetic; still unmount on the timer below.
      }
      clearCloseTimer();
      closeTimer.current = window.setTimeout(() => {
        closeTimer.current = null;
        setMounted(false);
        setPlacement(null);
      }, SELECT_LEAVE_MS);
    } else {
      clearCloseTimer();
      setMounted(false);
      setPlacement(null);
    }
    if (refocus) triggerRef.current?.focus();
  }

  function choose(option: SelectOption): void {
    if (option.disabled) return;
    const next = option.value;
    closeList(true);
    if (next !== value) onChange(next);
  }

  function moveActive(step: 1 | -1): void {
    const from = active >= 0 ? active : step === 1 ? -1 : options.length;
    const next = nextEnabledIndex(options, from, step);
    if (next >= 0) setActiveIndex(next);
  }

  /** Jump the highlight to the next option whose label starts with the typed text. */
  function typeAhead(char: string, from: number | null): number {
    const state = typeBuffer.current;
    if (state.timer !== null) window.clearTimeout(state.timer);
    state.text = (state.text + char).toLowerCase();
    state.timer = window.setTimeout(() => {
      state.text = '';
      state.timer = null;
    }, 600);
    const query = state.text;
    const count = options.length;
    if (count === 0) return -1;
    if (
      query.length > 1 &&
      from !== null &&
      from >= 0 &&
      from < count &&
      options[from] &&
      !options[from].disabled &&
      options[from].label.toLowerCase().startsWith(query)
    ) {
      return from;
    }
    const start = from === null ? 0 : from;
    for (let offset = 0; offset < count; offset += 1) {
      const index = (start + offset) % count;
      const option = options[index];
      if (!option || option.disabled) continue;
      if (option.label.toLowerCase().startsWith(query)) return index;
    }
    return from ?? -1;
  }

  function handleTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>): void {
    if (event.nativeEvent.isComposing) return;
    const key = event.key;
    if (!open) {
      if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter' || key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        openList(key === 'ArrowUp' ? 'last' : 'selected');
        return;
      }
      if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && key !== ' ') {
        event.preventDefault();
        const match = typeAhead(key, selectedIndex >= 0 ? selectedIndex : null);
        if (match >= 0) {
          setActiveIndex(match);
          setPlacement(null);
          setOpen(true);
          setMounted(true);
        }
      }
      return;
    }
    if (key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeList(true);
      return;
    }
    switch (key) {
      case 'ArrowDown':
        event.preventDefault();
        event.stopPropagation();
        moveActive(1);
        return;
      case 'ArrowUp':
        event.preventDefault();
        event.stopPropagation();
        moveActive(-1);
        return;
      case 'Home':
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex(firstEnabledIndex(options));
        return;
      case 'End':
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex(lastEnabledIndex(options));
        return;
      case 'Enter':
      case ' ': {
        event.preventDefault();
        event.stopPropagation();
        const option = active >= 0 ? options[active] : undefined;
        if (option) choose(option);
        return;
      }
      case 'Tab':
        closeList(false);
        return;
      default:
        if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && key !== ' ') {
          event.preventDefault();
          event.stopPropagation();
          const match = typeAhead(key, active >= 0 ? active : null);
          if (match >= 0) setActiveIndex(match);
        }
    }
  }

  const rootClass = className ? `znote-select ${className}` : 'znote-select';
  const triggerClass = triggerClassName
    ? `znote-select-trigger ${triggerClassName}`
    : 'znote-select-trigger';
  const valueLabel = selected ? selected.label : placeholder ?? '';
  const showPlaceholder = !selected && Boolean(placeholder);
  const listboxLabel = listLabel ?? label ?? placeholder ?? '选择';
  // A native modal <dialog> lives in the top layer, above any portal on
  // document.body; host the listbox inside it when the trigger lives there so
  // the panel is not hidden behind the dialog.
  const portalHost = triggerRef.current?.closest('dialog[open]') ?? document.body;

  return (
    <span className={rootClass} data-open={open ? 'true' : undefined}>
      <button
        ref={triggerRef}
        type="button"
        id={id}
        className={triggerClass}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={label}
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        data-testid={resolvedTestId}
        title={selected ? selected.label : undefined}
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          if (open) closeList(true);
          else openList();
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        {selected?.icon && (
          <span className="znote-select-trigger-icon" aria-hidden="true">
            <Glyph name={selected.icon} size={16} />
          </span>
        )}
        <span className={'znote-select-value' + (showPlaceholder ? ' placeholder' : '')}>
          {valueLabel}
        </span>
        <span className="znote-select-chevron" aria-hidden="true">
          <Glyph name="chevron-down" size={14} />
        </span>
      </button>
      {name && <input type="hidden" name={name} value={value} />}
      {mounted &&
        createPortal(
          <div
            ref={panelRef}
            id={listId}
            className={'znote-select-panel' + (open ? '' : ' leaving')}
            role="listbox"
            aria-label={listboxLabel}
            tabIndex={-1}
            data-placement={placement?.placement}
            style={{
              left: placement?.left ?? 0,
              top: placement?.top ?? 0,
              width: placement?.width,
              maxHeight: placement?.maxHeight,
              visibility: placement ? 'visible' : 'hidden',
            }}
            onMouseDown={(event) => event.preventDefault()}
          >
            {options.length === 0 ? (
              <p className="znote-select-empty">没有可选项</p>
            ) : (
              options.map((option, index) => {
                const isSelected = index === selectedIndex;
                const isActive = index === active;
                const optionClass =
                  'znote-select-option' +
                  (isSelected ? ' selected' : '') +
                  (isActive ? ' active' : '') +
                  (option.disabled ? ' disabled' : '');
                return (
                  <div
                    key={option.value}
                    id={optionId(index)}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={option.disabled ? 'true' : undefined}
                    data-value={option.value}
                    data-option-index={index}
                    className={optionClass}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => {
                      if (!option.disabled) setActiveIndex(index);
                    }}
                    onClick={() => choose(option)}
                  >
                    {option.icon && (
                      <span className="znote-select-option-icon" aria-hidden="true">
                        <Glyph name={option.icon} size={16} />
                      </span>
                    )}
                    <span className="znote-select-option-label">{option.label}</span>
                    {option.hint && <span className="znote-select-option-hint">{option.hint}</span>}
                    <span className="znote-select-check" aria-hidden="true">
                      {isSelected && <Glyph name="check" size={14} />}
                    </span>
                  </div>
                );
              })
            )}
          </div>,
          portalHost,
        )}
    </span>
  );
}
