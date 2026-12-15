import { useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from 'react';
import PickerFrame from './PickerFrame';
import './DateTimePicker.css';

export interface DraftTime {
  hour: number;
  minute: number;
}

/** Convert a local 24-hour `HH:mm` string into draft parts (0..23 / 0..59). */
export function toDraftTime(hhmm: string): DraftTime {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return { hour: 0, minute: 0 };
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return { hour: 0, minute: 0 };
  return { hour, minute };
}

/** Convert 24-hour draft parts back into an `HH:mm` string. */
export function fromDraftTime(hour: number, minute: number): string {
  const normalizedHour = ((hour % 24) + 24) % 24;
  const normalizedMinute = ((minute % 60) + 60) % 60;
  return `${String(normalizedHour).padStart(2, '0')}:${String(normalizedMinute).padStart(2, '0')}`;
}

/** Clockwise angle in degrees (0 at 12 o'clock) from a point relative to centre. */
export function dialAngleFromPoint(x: number, y: number, cx: number, cy: number): number {
  const dx = x - cx;
  const dy = y - cy;
  const degrees = (Math.atan2(dx, -dy) * 180) / Math.PI;
  return ((degrees % 360) + 360) % 360;
}

export function hourFromAngle(angle: number): number {
  return ((Math.round(angle / 15) % 24) + 24) % 24;
}

export function minuteFromAngle(angle: number): number {
  return ((Math.round(angle / 6) % 60) + 60) % 60;
}

/** Point on the dial at `angleDegrees` clockwise from the top. */
export function dialPoint(
  angleDegrees: number,
  radius: number,
  cx: number,
  cy: number,
): { x: number; y: number } {
  const radians = (angleDegrees * Math.PI) / 180;
  return {
    x: cx + radius * Math.sin(radians),
    y: cy - radius * Math.cos(radians),
  };
}

const DIAL_SIZE = 188;
const CENTER = 94;
const LABEL_RADIUS = 64;
const DOT_RADIUS = 84;
const HIT_RADIUS = 100;
/** Smoothing time constants for the selection dot's circular glide (ms). */
const DOT_TAU_IDLE = 46;
const DOT_TAU_DRAG = 28;

/** Shortest signed angle from `from` to `to`, in (-180, 180]. */
function shortestAngleDelta(from: number, to: number): number {
  const raw = (((to - from) % 360) + 360) % 360;
  return raw > 180 ? raw - 360 : raw;
}

export interface TimePickerPanelProps {
  /** Local 24-hour `HH:mm` time. */
  initialTime: string;
  anchorRef: RefObject<HTMLElement | null>;
  containerRef: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onConfirm: (localTime: string) => Promise<boolean>;
  /** Play the exit animation while the parent keeps the panel mounted. */
  leaving?: boolean;
}

/** Hand-written 24-hour clock-dial popover for editing a note's creation time. */
export default function TimePickerPanel({
  initialTime,
  anchorRef,
  containerRef,
  onCancel,
  onConfirm,
  leaving = false,
}: TimePickerPanelProps) {
  const initial = toDraftTime(initialTime);
  const [hour, setHour] = useState(initial.hour);
  const [minute, setMinute] = useState(initial.minute);
  const [mode, setMode] = useState<'hour' | 'minute'>('hour');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const savingRef = useRef(false);
  const dialRef = useRef<HTMLDivElement>(null);
  const displayRef = useRef<HTMLDivElement>(null);
  const hourDigitRef = useRef<HTMLButtonElement>(null);
  const minuteDigitRef = useRef<HTMLButtonElement>(null);
  const draggingRef = useRef(false);
  const dragModeRef = useRef<'hour' | 'minute'>('hour');
  const [indicator, setIndicator] = useState({ left: 0, top: 0, width: 0, height: 0 });

  // The selection dot follows the dial's circle smoothly for every change —
  // clicks, keyboard, stepper and dragging alike. During drag a shorter time
  // constant keeps it glued to the pointer while still gliding around the arc.
  const dotTargetAngle = mode === 'hour' ? hour * 15 : minute * 6;
  const [dotAngle, setDotAngle] = useState(dotTargetAngle);
  const dotAngleRef = useRef(dotTargetAngle);
  const dotTargetRef = useRef(dotTargetAngle);
  dotTargetRef.current = dotTargetAngle;
  const dotRafRef = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    const target = dotTargetAngle;
    if (Math.abs(shortestAngleDelta(dotAngleRef.current, target)) < 0.01) return;
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced || typeof requestAnimationFrame !== 'function') {
      if (dotRafRef.current !== undefined) cancelAnimationFrame(dotRafRef.current);
      dotRafRef.current = undefined;
      dotAngleRef.current = target;
      setDotAngle(target);
      return;
    }
    // One continuous frame loop reads the latest target every frame, so
    // pointer moves during a drag only update the target without restarting
    // (or stuttering) the animation.
    if (dotRafRef.current !== undefined) return;
    let last: number | null = null;
    const tick = (now: number) => {
      const goal = dotTargetRef.current;
      const current = dotAngleRef.current;
      const delta = shortestAngleDelta(current, goal);
      if (Math.abs(delta) < 0.2) {
        dotAngleRef.current = goal;
        setDotAngle(goal);
        dotRafRef.current = undefined;
        return;
      }
      if (last === null) last = now;
      const dt = Math.min(50, Math.max(0, now - last));
      last = now;
      const tau = draggingRef.current ? DOT_TAU_DRAG : DOT_TAU_IDLE;
      const alpha = 1 - Math.exp(-dt / tau);
      const next = current + delta * alpha;
      dotAngleRef.current = next;
      setDotAngle(next);
      dotRafRef.current = requestAnimationFrame(tick);
    };
    dotRafRef.current = requestAnimationFrame(tick);
  }, [dotTargetAngle]);

  useLayoutEffect(
    () => () => {
      if (dotRafRef.current !== undefined) {
        cancelAnimationFrame(dotRafRef.current);
        dotRafRef.current = undefined;
      }
    },
    [],
  );

  // Slide the white active chip between the hour and minute boxes.
  useLayoutEffect(() => {
    const target = mode === 'hour' ? hourDigitRef.current : minuteDigitRef.current;
    if (!target) return;
    setIndicator({
      left: target.offsetLeft,
      top: target.offsetTop,
      width: target.offsetWidth,
      height: target.offsetHeight,
    });
  }, [mode]);

  function switchMode(next: 'hour' | 'minute') {
    if (savingRef.current) return;
    setMode(next);
  }

  function adjust(targetMode: 'hour' | 'minute', delta: number) {
    if (savingRef.current) return;
    if (targetMode === 'hour') {
      setHour((value) => (((value + delta) % 24) + 24) % 24);
    } else {
      setMinute((value) => (((value + delta) % 60) + 60) % 60);
    }
    setError(null);
  }

  function setActiveValue(value: number) {
    if (savingRef.current) return;
    if (mode === 'hour') setHour(((value % 24) + 24) % 24);
    else setMinute(((value % 60) + 60) % 60);
    setError(null);
  }

  function localPoint(
    event: ReactPointerEvent<HTMLDivElement>,
  ): { x: number; y: number } | null {
    const el = dialRef.current ?? event.currentTarget;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: ((event.clientX - rect.left) * DIAL_SIZE) / rect.width,
      y: ((event.clientY - rect.top) * DIAL_SIZE) / rect.height,
    };
  }

  function applyValueFromPoint(x: number, y: number, targetMode: 'hour' | 'minute') {
    if (savingRef.current) return;
    const angle = dialAngleFromPoint(x, y, CENTER, CENTER);
    if (targetMode === 'hour') setHour(hourFromAngle(angle));
    else setMinute(minuteFromAngle(angle));
    setError(null);
  }

  function handleDialPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (savingRef.current) return;
    const point = localPoint(event);
    if (!point) return;
    if (Math.hypot(point.x - CENTER, point.y - CENTER) > HIT_RADIUS) return;
    draggingRef.current = true;
    dragModeRef.current = mode;
    const el = event.currentTarget;
    if (typeof el.setPointerCapture === 'function') {
      try {
        el.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointers in tests have no active pointer id to capture.
      }
    }
    applyValueFromPoint(point.x, point.y, mode);
  }

  function handleDialPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!draggingRef.current || savingRef.current) return;
    const point = localPoint(event);
    if (!point) return;
    applyValueFromPoint(point.x, point.y, dragModeRef.current);
  }

  function handleDialPointerEnd(event: ReactPointerEvent<HTMLDivElement>, complete: boolean) {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const el = event.currentTarget;
    if (typeof el.releasePointerCapture === 'function') {
      try {
        el.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore uncaptured synthetic pointer ids.
      }
    }
    if (complete && dragModeRef.current === 'hour' && !savingRef.current) {
      setMode('minute');
    }
  }

  function handleDialKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (savingRef.current) return;
    let handled = true;
    switch (event.key) {
      case 'ArrowUp':
      case 'ArrowRight':
        adjust(mode, 1);
        break;
      case 'ArrowDown':
      case 'ArrowLeft':
        adjust(mode, -1);
        break;
      case 'Home':
        setActiveValue(0);
        break;
      case 'End':
        setActiveValue(mode === 'hour' ? 23 : 59);
        break;
      case 'PageUp':
        adjust(mode, mode === 'minute' ? 5 : 1);
        break;
      case 'PageDown':
        adjust(mode, mode === 'minute' ? -5 : -1);
        break;
      default:
        handled = false;
    }
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  async function handleConfirm() {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const time24 = fromDraftTime(hour, minute);
      const result = await onConfirm(time24);
      if (result === false) setError('修改失败，请重试');
    } catch (caught) {
      setError(
        caught instanceof Error && caught.message ? caught.message : '修改失败，请重试',
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const dot = dialPoint(dotAngle, DOT_RADIUS, CENTER, CENTER);
  const labelValues =
    mode === 'hour'
      ? Array.from({ length: 8 }, (_, index) => index * 3)
      : Array.from({ length: 12 }, (_, index) => index * 5);
  const indicatorStyle: CSSProperties = {
    width: `${indicator.width}px`,
    height: `${indicator.height}px`,
    transform: `translate(${indicator.left}px, ${indicator.top}px)`,
  };

  return (
    <PickerFrame
      title="时间"
      anchorRef={anchorRef}
      containerRef={containerRef}
      onCancel={onCancel}
      onConfirm={handleConfirm}
      saving={saving}
      error={error}
      leaving={leaving}
      className="dtp-panel--time"
    >
      <div className="dtp-time-main">
        <div className="dtp-time-side">
          <div className="dtp-time-display" ref={displayRef}>
            <span className="dtp-digit-indicator" aria-hidden="true" style={indicatorStyle} />
            <button
              ref={hourDigitRef}
              type="button"
              className={'dtp-digit dtp-hour' + (mode === 'hour' ? ' active' : '')}
              aria-label={`小时 ${hour}`}
              aria-pressed={mode === 'hour'}
              aria-disabled={saving || undefined}
              onClick={() => switchMode('hour')}
            >
              {String(hour).padStart(2, '0')}
            </button>
            <span className="dtp-colon" aria-hidden="true">
              :
            </span>
            <button
              ref={minuteDigitRef}
              type="button"
              className={'dtp-digit dtp-minute' + (mode === 'minute' ? ' active' : '')}
              aria-label={`分钟 ${minute}`}
              aria-pressed={mode === 'minute'}
              aria-disabled={saving || undefined}
              onClick={() => switchMode('minute')}
            >
              {String(minute).padStart(2, '0')}
            </button>
          </div>
          <div className="dtp-stepper">
            <button
              type="button"
              className="dtp-step-dec"
              aria-label={mode === 'hour' ? '减少小时' : '减少分钟'}
              aria-disabled={saving || undefined}
              onClick={() => adjust(mode, -1)}
            >
              −
            </button>
            <span className="dtp-step-divider" aria-hidden="true" />
            <button
              type="button"
              className="dtp-step-inc"
              aria-label={mode === 'hour' ? '增加小时' : '增加分钟'}
              aria-disabled={saving || undefined}
              onClick={() => adjust(mode, 1)}
            >
              +
            </button>
          </div>
        </div>
        <div
          ref={dialRef}
          className={'dtp-dial' + (mode === 'hour' ? ' is-hour' : ' is-minute')}
          role="slider"
          tabIndex={0}
          aria-label={mode === 'hour' ? '小时' : '分钟'}
          aria-valuemin={0}
          aria-valuemax={mode === 'hour' ? 23 : 59}
          aria-valuenow={mode === 'hour' ? hour : minute}
          aria-valuetext={mode === 'hour' ? `${hour} 小时` : `${minute} 分钟`}
          style={{ width: '188px', height: '188px' }}
          onPointerDown={handleDialPointerDown}
          onPointerMove={handleDialPointerMove}
          onPointerUp={(event) => handleDialPointerEnd(event, true)}
          onPointerCancel={(event) => handleDialPointerEnd(event, false)}
          onKeyDown={handleDialKeyDown}
        >
          <svg className="dtp-dial-svg" viewBox="0 0 188 188" aria-hidden="true" focusable="false">
            <circle cx={CENTER} cy={CENTER} r={92} fill="var(--color-surface-muted)" />
            {labelValues.map((value, index) => {
              const selected = mode === 'hour' ? value === hour : value === minute;
              const angle = mode === 'hour' ? value * 15 : index * 30;
              const point = dialPoint(angle, LABEL_RADIUS, CENTER, CENTER);
              return (
                <text
                  key={value}
                  className={'dtp-dial-label' + (selected ? ' selected' : '')}
                  x={point.x}
                  y={point.y}
                  fontSize={12}
                  fontWeight={selected ? 600 : undefined}
                  fill={selected ? 'var(--color-accent)' : 'var(--color-text-muted)'}
                  textAnchor="middle"
                  dominantBaseline="central"
                  pointerEvents="none"
                >
                  {value}
                </text>
              );
            })}
            <circle
              className="dtp-dial-dot"
              cx={dot.x}
              cy={dot.y}
              r={5}
              fill="var(--color-accent)"
            />
            <text
              className="dtp-dial-value"
              x={CENTER}
              y={84}
              fontSize={28}
              fontWeight={600}
              fill="var(--color-text)"
              textAnchor="middle"
              dominantBaseline="central"
              pointerEvents="none"
            >
              {mode === 'hour' ? hour : minute}
            </text>
            <text
              className="dtp-dial-unit"
              x={CENTER}
              y={106}
              fontSize={11}
              fill="var(--color-text-muted)"
              textAnchor="middle"
              dominantBaseline="central"
              pointerEvents="none"
            >
              {mode === 'hour' ? '小时' : '分钟'}
            </text>
          </svg>
        </div>
      </div>
    </PickerFrame>
  );
}
