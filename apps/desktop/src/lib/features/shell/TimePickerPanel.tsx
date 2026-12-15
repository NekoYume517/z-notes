import { useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from 'react';
import PickerFrame from './PickerFrame';
import './DateTimePicker.css';

export interface DraftTime {
  hour12: number;
  minute: number;
  period: 'am' | 'pm';
}

/** Convert a local 24-hour `HH:mm` string into 12-hour draft parts. */
export function toDraftTime(hhmm: string): DraftTime {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return { hour12: 0, minute: 0, period: 'am' };
  const hour24 = Number(match[1]);
  const minute = Number(match[2]);
  if (hour24 > 23 || minute > 59) return { hour12: 0, minute: 0, period: 'am' };
  return {
    hour12: hour24 % 12,
    minute,
    period: hour24 >= 12 ? 'pm' : 'am',
  };
}

/** Convert 12-hour draft parts back into a 24-hour `HH:mm` string. */
export function fromDraftTime(hour12: number, minute: number, period: 'am' | 'pm'): string {
  const normalizedHour = (((hour12 % 12) + 12) % 12) + (period === 'pm' ? 12 : 0);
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
  return ((Math.round(angle / 30) % 12) + 12) % 12;
}

export function minuteFromAngle(angle: number): number {
  return ((Math.round(angle / 6) % 60) + 60) % 60;
}

/** Point on the dial at `index * 30°` clockwise from the top. */
export function dialPoint(
  index: number,
  radius: number,
  cx: number,
  cy: number,
): { x: number; y: number } {
  const radians = (index * 30 * Math.PI) / 180;
  return {
    x: cx + radius * Math.sin(radians),
    y: cy - radius * Math.cos(radians),
  };
}

const DIAL_SIZE = 188;
const CENTER = 94;
const LABEL_RADIUS = 62;
const DOT_RADIUS = 82;
const HIT_RADIUS = 100;

export interface TimePickerPanelProps {
  /** Local 24-hour `HH:mm` time. */
  initialTime: string;
  anchorRef: RefObject<HTMLElement | null>;
  containerRef: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onConfirm: (localTime: string) => Promise<boolean>;
}

/** Hand-written clock-dial popover for editing a note's creation time. */
export default function TimePickerPanel({
  initialTime,
  anchorRef,
  containerRef,
  onCancel,
  onConfirm,
}: TimePickerPanelProps) {
  const initial = toDraftTime(initialTime);
  const [hour12, setHour12] = useState(initial.hour12);
  const [minute, setMinute] = useState(initial.minute);
  const [period, setPeriod] = useState<'am' | 'pm'>(initial.period);
  const [mode, setMode] = useState<'hour' | 'minute'>('hour');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const savingRef = useRef(false);
  const dialRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const dragModeRef = useRef<'hour' | 'minute'>('hour');

  function switchMode(next: 'hour' | 'minute') {
    if (savingRef.current) return;
    setMode(next);
  }

  function adjust(targetMode: 'hour' | 'minute', delta: number) {
    if (savingRef.current) return;
    if (targetMode === 'hour') {
      setHour12((value) => (((value + delta) % 12) + 12) % 12);
    } else {
      setMinute((value) => (((value + delta) % 60) + 60) % 60);
    }
    setError(null);
  }

  function setActiveValue(value: number) {
    if (savingRef.current) return;
    if (mode === 'hour') setHour12(((value % 12) + 12) % 12);
    else setMinute(((value % 60) + 60) % 60);
    setError(null);
  }

  function choosePeriod(next: 'am' | 'pm') {
    if (savingRef.current) return;
    setPeriod(next);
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
    if (targetMode === 'hour') setHour12(hourFromAngle(angle));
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
        setActiveValue(mode === 'hour' ? 11 : 59);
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
      const time24 = fromDraftTime(hour12, minute, period);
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

  const selectedLabelIndex = mode === 'hour' ? hour12 : Math.round(minute / 5) % 12;
  const dotAngle = mode === 'hour' ? hour12 * 30 : minute * 6;
  const dot = dialPoint(dotAngle / 30, DOT_RADIUS, CENTER, CENTER);

  return (
    <PickerFrame
      title="时间"
      anchorRef={anchorRef}
      containerRef={containerRef}
      onCancel={onCancel}
      onConfirm={handleConfirm}
      saving={saving}
      error={error}
      className="dtp-panel--time"
    >
      <div className="dtp-time-main">
        <div className="dtp-time-side">
          <div className="dtp-time-display">
            <button
              type="button"
              className={'dtp-digit dtp-hour' + (mode === 'hour' ? ' active' : '')}
              aria-label={`小时 ${hour12}`}
              aria-pressed={mode === 'hour'}
              aria-disabled={saving || undefined}
              onClick={() => switchMode('hour')}
            >
              {String(hour12).padStart(2, '0')}
            </button>
            <span className="dtp-colon" aria-hidden="true">
              :
            </span>
            <button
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
          <div className="dtp-period" role="group" aria-label="上午或下午">
            <button
              type="button"
              className={'dtp-am' + (period === 'am' ? ' active' : '')}
              aria-pressed={period === 'am'}
              aria-disabled={saving || undefined}
              onClick={() => choosePeriod('am')}
            >
              上午
            </button>
            <button
              type="button"
              className={'dtp-pm' + (period === 'pm' ? ' active' : '')}
              aria-pressed={period === 'pm'}
              aria-disabled={saving || undefined}
              onClick={() => choosePeriod('pm')}
            >
              下午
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
          aria-valuemax={mode === 'hour' ? 11 : 59}
          aria-valuenow={mode === 'hour' ? hour12 : minute}
          aria-valuetext={mode === 'hour' ? `${hour12} 小时` : `${minute} 分钟`}
          style={{ width: '188px', height: '188px' }}
          onPointerDown={handleDialPointerDown}
          onPointerMove={handleDialPointerMove}
          onPointerUp={(event) => handleDialPointerEnd(event, true)}
          onPointerCancel={(event) => handleDialPointerEnd(event, false)}
          onKeyDown={handleDialKeyDown}
        >
          <svg className="dtp-dial-svg" viewBox="0 0 188 188" aria-hidden="true" focusable="false">
            <circle cx={CENTER} cy={CENTER} r={92} fill="var(--color-surface-muted)" />
            {Array.from({ length: 12 }, (_, index) => {
              const value = mode === 'hour' ? index : index * 5;
              const selected = index === selectedLabelIndex;
              const point = dialPoint(index, LABEL_RADIUS, CENTER, CENTER);
              return (
                <text
                  key={index}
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
              {mode === 'hour' ? hour12 : minute}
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
