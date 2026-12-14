import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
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

/** Human-readable local creation timestamp shown on the trigger row. */
export function formatCreatedAt(value: string): string {
  const date = parseCreatedAt(value);
  if (!date) return '创建于 —';
  return `创建于 ${localDateInput(date)} ${localTimeInput(date)}`;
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
   * failed; the popover then stays open with an inline error.
   */
  onChange: (iso: string) => Promise<boolean | void> | boolean | void;
}

const VIEWPORT_MARGIN = 8;
const POPOVER_GAP = 6;
const POPOVER_FALLBACK_WIDTH = 288;
const POPOVER_FALLBACK_HEIGHT = 184;

/**
 * Creation timestamp line under the note title.
 *
 * Shows the stored creation time in local time; clicking it opens a small
 * anchored popover with native date and time inputs pre-filled from the
 * current value. Confirm converts the local wall-clock choice to UTC and
 * hands it to `onChange`; cancel / Escape / outside pointer press close it
 * without saving.
 */
export default function CreatedAtField({ value, onChange }: CreatedAtFieldProps) {
  const [open, setOpen] = useState(false);
  const [dateInput, setDateInput] = useState('');
  const [timeInput, setTimeInput] = useState('');
  const [errorText, setErrorText] = useState('');
  const [saving, setSaving] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const dateInputRef = useRef<HTMLInputElement>(null);
  const savingRef = useRef(false);

  const display = formatCreatedAt(value);

  function close(refocus = false) {
    if (savingRef.current) return;
    setOpen(false);
    setErrorText('');
    if (refocus) trigger.current?.focus();
  }

  function toggle() {
    if (open) {
      close();
      return;
    }
    const current = parseCreatedAt(value);
    setDateInput(current ? localDateInput(current) : '');
    setTimeInput(current ? localTimeInput(current) : '');
    setErrorText('');
    setPosition(null);
    setOpen(true);
  }

  // Dismiss on Escape (capture so the editor's own Escape handlers stay out of
  // it) and on a pointer press outside the trigger + popover.
  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
    function onPointerDown(event: PointerEvent) {
      if (event.target instanceof Node && root.current?.contains(event.target)) return;
      close();
    }
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open]);

  // Focus the date input when the popover opens.
  useEffect(() => {
    if (open) dateInputRef.current?.focus();
  }, [open]);

  // Place the popover just below the trigger, clamped inside the viewport
  // (flipping above when there is not enough room below).
  useLayoutEffect(() => {
    if (!open) return;
    function place() {
      const triggerEl = trigger.current;
      if (!triggerEl) return;
      const rect = triggerEl.getBoundingClientRect();
      const width = popover.current?.offsetWidth || POPOVER_FALLBACK_WIDTH;
      const height = popover.current?.offsetHeight || POPOVER_FALLBACK_HEIGHT;
      const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
      const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
      const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - width - VIEWPORT_MARGIN);
      const left = Math.min(Math.max(VIEWPORT_MARGIN, rect.left), maxLeft);
      let top = rect.bottom + POPOVER_GAP;
      if (viewportHeight > 0 && top + height > viewportHeight - VIEWPORT_MARGIN) {
        const above = rect.top - height - POPOVER_GAP;
        top =
          above >= VIEWPORT_MARGIN
            ? above
            : Math.max(VIEWPORT_MARGIN, viewportHeight - height - VIEWPORT_MARGIN);
      }
      setPosition((prev) => (prev && prev.left === left && prev.top === top ? prev : { left, top }));
    }
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  async function submit() {
    if (savingRef.current) return;
    const iso = combineLocalDateTime(dateInput, timeInput);
    if (!iso) {
      setErrorText('请选择有效的日期和时间');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setErrorText('');
    try {
      const result = await onChange(iso);
      if (result === false) {
        setErrorText('修改失败，请重试');
        return;
      }
      setOpen(false);
      trigger.current?.focus();
    } catch (error) {
      setErrorText(
        error instanceof Error && error.message ? error.message : '修改失败，请重试',
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      void submit();
    }
  }

  return (
    <div className="created-at-field" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="created-at-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="修改创建时间"
        title="修改创建时间"
        onClick={toggle}
      >
        <Glyph name="calendar" size={14} />
        <span className="created-at-text">{display}</span>
      </button>
      {open && (
        <div
          ref={popover}
          className="created-at-popover"
          role="dialog"
          aria-label="修改创建时间面板"
          style={{
            left: position?.left ?? 0,
            top: position?.top ?? 0,
            visibility: position ? 'visible' : 'hidden',
          }}
          onKeyDown={handleKeyDown}
        >
          <div className="created-at-fields">
            <label className="created-at-label">
              <span>日期</span>
              <input
                ref={dateInputRef}
                type="date"
                className="created-at-input"
                aria-label="创建日期"
                value={dateInput}
                disabled={saving}
                onChange={(event) => setDateInput(event.target.value)}
              />
            </label>
            <label className="created-at-label">
              <span>时间</span>
              <input
                type="time"
                step={60}
                className="created-at-input"
                aria-label="创建时间"
                value={timeInput}
                disabled={saving}
                onChange={(event) => setTimeInput(event.target.value)}
              />
            </label>
          </div>
          {errorText && (
            <p className="created-at-error" role="alert">
              {errorText}
            </p>
          )}
          <div className="created-at-actions">
            <button
              type="button"
              className="created-at-button"
              disabled={saving}
              onClick={() => close(true)}
            >
              取消
            </button>
            <button
              type="button"
              className="created-at-button created-at-confirm"
              disabled={saving}
              onClick={() => void submit()}
            >
              确定
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
