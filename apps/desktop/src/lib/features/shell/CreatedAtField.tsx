import { useEffect, useRef, useState } from 'react';
import Glyph from '../../design/Glyph';
import DatePickerPanel from './DatePickerPanel';
import TimePickerPanel from './TimePickerPanel';
import './CreatedAtField.css';

/** Must match the `dtp-panel-out` animation duration in DateTimePicker.css. */
const LEAVE_DURATION_MS = 150;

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
   * failed; the open picker then shows an inline error.
   */
  onChange: (iso: string) => Promise<boolean | void> | boolean | void;
}

type PartKind = 'date' | 'time';

/**
 * Creation timestamp line under the note title.
 *
 * Renders two clickable parts — `[calendar] YYYY-MM-DD` and `[clock] HH:mm`
 * in local time, side by side on one 24px line. Each opens a hand-written
 * picker panel anchored beneath its trigger; confirming combines the changed
 * half with the other half of the current value (defaulting a missing time
 * to 00:00 and a missing date to today) and converts to UTC before being
 * handed to `onChange`. In the editor it shares `.editor-meta-row` with the
 * folder pill, which sits to its left and gives up width first.
 */
export default function CreatedAtField({ value, onChange }: CreatedAtFieldProps) {
  const [openPanel, setOpenPanel] = useState<PartKind | null>(null);
  const [leaving, setLeaving] = useState(false);
  const leavingRef = useRef(false);
  const leaveTimer = useRef<number | undefined>(undefined);

  const root = useRef<HTMLDivElement>(null);
  const dateTriggerRef = useRef<HTMLButtonElement>(null);
  const timeTriggerRef = useRef<HTMLButtonElement>(null);

  const parsed = parseCreatedAt(value);
  const dateText = formatDatePart(value);
  const timeText = formatTimePart(value);
  const initialDate = parsed ? localDateInput(parsed) : '';
  const initialTime = parsed ? localTimeInput(parsed) : localTimeInput(new Date());

  useEffect(
    () => () => {
      if (leaveTimer.current !== undefined) window.clearTimeout(leaveTimer.current);
    },
    [],
  );

  function cancelLeaving() {
    if (leaveTimer.current !== undefined) {
      window.clearTimeout(leaveTimer.current);
      leaveTimer.current = undefined;
    }
    leavingRef.current = false;
    setLeaving(false);
  }

  function openPanelFor(kind: PartKind) {
    cancelLeaving();
    setOpenPanel(kind);
  }

  function togglePanel(kind: PartKind) {
    if (openPanel === kind) {
      closePanel(kind);
      return;
    }
    openPanelFor(kind);
  }

  /**
   * Play the exit animation, then unmount the panel. All close paths (取消,
   * ✕, Esc, outside click, confirm) go through here so the enter and exit
   * animations stay symmetric.
   */
  function closePanel(kind: PartKind, refocus = true) {
    if (openPanel !== kind || leavingRef.current) return;
    if (refocus) {
      const trigger = kind === 'date' ? dateTriggerRef.current : timeTriggerRef.current;
      trigger?.focus();
    }
    leavingRef.current = true;
    setLeaving(true);
    leaveTimer.current = window.setTimeout(() => {
      leaveTimer.current = undefined;
      leavingRef.current = false;
      setLeaving(false);
      setOpenPanel((current) => (current === kind ? null : current));
    }, LEAVE_DURATION_MS);
  }

  async function confirmDate(localDate: string): Promise<boolean> {
    const current = parseCreatedAt(value);
    if (current && localDateInput(current) === localDate) {
      closePanel('date');
      return true;
    }
    const iso = combineLocalDateTime(localDate, current ? localTimeInput(current) : '00:00');
    if (!iso) return false;
    const result = await onChange(iso);
    if (result === false) return false;
    closePanel('date');
    return true;
  }

  async function confirmTime(localTime: string): Promise<boolean> {
    const current = parseCreatedAt(value);
    if (current && localTimeInput(current) === localTime) {
      closePanel('time');
      return true;
    }
    const datePart = current ? localDateInput(current) : localDateInput(new Date());
    const iso = combineLocalDateTime(datePart, localTime);
    if (!iso) return false;
    const result = await onChange(iso);
    if (result === false) return false;
    closePanel('time');
    return true;
  }

  return (
    <div className="created-at-field" ref={root}>
      <div className="created-at-parts">
        <div className="created-at-control">
          <button
            ref={dateTriggerRef}
            type="button"
            className="created-at-trigger created-at-date"
            aria-label={`修改创建日期，当前 ${dateText}`}
            title="点击修改日期"
            aria-haspopup="dialog"
            aria-expanded={openPanel === 'date'}
            onClick={() => togglePanel('date')}
          >
            <Glyph name="calendar" size={14} />
            <span className="created-at-text">{dateText}</span>
          </button>
        </div>
        <div className="created-at-control">
          <button
            ref={timeTriggerRef}
            type="button"
            className="created-at-trigger created-at-time"
            aria-label={`修改创建时间，当前 ${timeText}`}
            title="点击修改时间"
            aria-haspopup="dialog"
            aria-expanded={openPanel === 'time'}
            onClick={() => togglePanel('time')}
          >
            <Glyph name="clock" size={14} />
            <span className="created-at-text">{timeText}</span>
          </button>
        </div>
      </div>
      {openPanel === 'date' && (
        <DatePickerPanel
          key="date"
          initialDate={initialDate}
          anchorRef={dateTriggerRef}
          containerRef={root}
          leaving={leaving}
          onCancel={() => closePanel('date')}
          onConfirm={confirmDate}
        />
      )}
      {openPanel === 'time' && (
        <TimePickerPanel
          key="time"
          initialTime={initialTime}
          anchorRef={timeTriggerRef}
          containerRef={root}
          leaving={leaving}
          onCancel={() => closePanel('time')}
          onConfirm={confirmTime}
        />
      )}
    </div>
  );
}
