import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Glyph from '../../design/Glyph';
import './CreatedAtField.css';

/**
 * Parse a stored UTC ISO timestamp. Returns `null` for an empty or malformed
 * value so the field can fall back instead of rendering `Invalid Date`.
 */
export function parseCreatedAt(value: string): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

/** Local calendar date (`YYYY-MM-DD`) for an `<input type="date">`. */
export function localDateInput(date: Date): string {
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Local clock time (`HH:mm`) for an `<input type="time">`. */
export function localTimeInput(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Local date (`YYYY-MM-DD`) shown in the date part, or `—` when unavailable. */
export function formatDatePart(value: string): string {
  const date = parseCreatedAt(value);
  return date ? localDateInput(date) : '—';
}

/** Local time (`HH:mm`) shown in the time part, or `—` when unavailable. */
export function formatTimePart(value: string): string {
  const date = parseCreatedAt(value);
  return date ? localTimeInput(date) : '—';
}

/**
 * Convert local date (`YYYY-MM-DD`) and time (`HH:mm` or `HH:mm:ss`) inputs
 * into a UTC ISO string for the backend.
 *
 * The local parts are validated by round-tripping through `Date`, which
 * rejects impossible dates (2024-02-30) and non-existent local wall-clock
 * times skipped by DST. Returns `null` for any empty/invalid input.
 */
export function combineLocalDateTime(dateValue: string, timeValue: string): string | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateValue.trim());
  const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(timeValue.trim());
  if (!dateMatch || !timeMatch) return null;
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = timeMatch[3] === undefined ? 0 : Number(timeMatch[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const date = new Date(year, month - 1, day, hour, minute, second, 0);
  // The Date constructor maps years 0–99 to 1900–1999; restore the real year.
  if (year < 100) date.setFullYear(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() + 1 !== month ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second
  ) {
    return null;
  }
  return date.toISOString();
}

export interface CreatedAtFieldProps {
  /** Stored creation timestamp (UTC ISO-8601). */
  value: string;
  /**
   * Persist a new UTC ISO timestamp. Return `false` (or reject) when the save
   * failed; the field then shows an inline error under the row.
   */
  onChange: (iso: string) => Promise<boolean | void> | boolean | void;
}

type PartKind = 'date' | 'time';

/**
 * Creation timestamp line under the note title.
 *
 * Renders two separate clickable parts — `[calendar] YYYY-MM-DD` and
 * `[clock] HH:mm` in local time. Each button opens the native date or time
 * picker for its own hidden input (via `showPicker()`), and a picker change
 * saves immediately: the changed half is combined with the other half of the
 * current value (defaulting a missing time to 00:00 and a missing date to
 * today) and converted to UTC before being handed to `onChange`.
 */
export default function CreatedAtField({ value, onChange }: CreatedAtFieldProps) {
  const [errorText, setErrorText] = useState('');
  const [saving, setSaving] = useState(false);

  const root = useRef<HTMLDivElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);
  const timeRef = useRef<HTMLInputElement>(null);
  const valueRef = useRef(value);
  const onChangeRef = useRef(onChange);
  const savingRef = useRef(false);
  valueRef.current = value;
  onChangeRef.current = onChange;

  const parsed = parseCreatedAt(value);
  const localDate = parsed ? localDateInput(parsed) : '';
  const localTime = parsed ? localTimeInput(parsed) : '';
  const dateText = formatDatePart(value);
  const timeText = formatTimePart(value);

  /** Current prop split into local date/time input values ('' if invalid). */
  function currentLocalParts(): { date: string; time: string } {
    const current = parseCreatedAt(valueRef.current);
    return {
      date: current ? localDateInput(current) : '',
      time: current ? localTimeInput(current) : '',
    };
  }

  // Keep the hidden native inputs in sync with the stored value. They are
  // uncontrolled so the native picker is the single source while open.
  useLayoutEffect(() => {
    if (dateRef.current) dateRef.current.value = localDate;
    if (timeRef.current) timeRef.current.value = localTime;
  }, [localDate, localTime]);

  async function commitParts(kind: PartKind, nextValue: string) {
    if (savingRef.current) return;
    const current = parseCreatedAt(valueRef.current);
    const currentDate = current ? localDateInput(current) : '';
    const currentTime = current ? localTimeInput(current) : '';
    const dateValue = kind === 'date' ? nextValue : currentDate || localDateInput(new Date());
    const timeValue = kind === 'time' ? nextValue : currentTime || '00:00';
    const iso = combineLocalDateTime(dateValue, timeValue);
    if (!iso) {
      setErrorText('请选择有效的日期和时间');
      return;
    }
    if (iso === valueRef.current) {
      setErrorText('');
      return;
    }
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setErrorText('');
    try {
      const result = await onChangeRef.current(iso);
      if (result === false) {
        setErrorText('修改失败，请重试');
      }
    } catch (error) {
      setErrorText(
        error instanceof Error && error.message ? error.message : '修改失败，请重试',
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  // The native pickers commit on `change`; listen natively so a picker that
  // emits `input` repeatedly while the user spins fields only saves once.
  useEffect(() => {
    const dateEl = dateRef.current;
    const timeEl = timeRef.current;
    if (!dateEl || !timeEl) return;

    function onDateChange() {
      if (!dateEl) return;
      const next = dateEl.value;
      if (!next) {
        dateEl.value = currentLocalParts().date;
        return;
      }
      void commitParts('date', next);
    }

    function onTimeChange() {
      if (!timeEl) return;
      const next = timeEl.value;
      if (!next) {
        timeEl.value = currentLocalParts().time;
        return;
      }
      void commitParts('time', next);
    }

    dateEl.addEventListener('change', onDateChange);
    timeEl.addEventListener('change', onTimeChange);
    return () => {
      dateEl.removeEventListener('change', onDateChange);
      timeEl.removeEventListener('change', onTimeChange);
    };
    // Mount-only: handlers read the latest value/onChange through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function openPicker(kind: PartKind) {
    if (savingRef.current) return;
    setErrorText('');
    const input = kind === 'date' ? dateRef.current : timeRef.current;
    if (!input) return;
    const current = currentLocalParts();
    input.value = kind === 'date' ? current.date : current.time;
    if (typeof input.showPicker === 'function') {
      try {
        input.showPicker();
        return;
      } catch {
        // Fall through to focusing the native input.
      }
    }
    input.focus();
  }

  return (
    <div className="created-at-field" ref={root}>
      <div className="created-at-parts">
        <div className="created-at-control">
          <button
            type="button"
            className="created-at-trigger created-at-date"
            aria-label={`修改创建日期，当前 ${dateText}`}
            title="点击修改日期"
            aria-disabled={saving || undefined}
            onClick={() => openPicker('date')}
          >
            <Glyph name="calendar" size={14} />
            <span className="created-at-text">{dateText}</span>
          </button>
          <input
            ref={dateRef}
            className="created-at-native"
            type="date"
            tabIndex={-1}
            aria-hidden="true"
          />
        </div>
        <div className="created-at-control">
          <button
            type="button"
            className="created-at-trigger created-at-time"
            aria-label={`修改创建时间，当前 ${timeText}`}
            title="点击修改时间"
            aria-disabled={saving || undefined}
            onClick={() => openPicker('time')}
          >
            <Glyph name="clock" size={14} />
            <span className="created-at-text">{timeText}</span>
          </button>
          <input
            ref={timeRef}
            className="created-at-native"
            type="time"
            step={60}
            tabIndex={-1}
            aria-hidden="true"
          />
        </div>
      </div>
      {errorText && (
        <p className="created-at-error" role="alert">
          {errorText}
        </p>
      )}
    </div>
  );
}
