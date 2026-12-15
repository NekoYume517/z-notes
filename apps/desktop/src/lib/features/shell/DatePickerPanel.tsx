import { useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import Glyph from '../../design/Glyph';
import PickerFrame from './PickerFrame';
import './DateTimePicker.css';

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Local calendar date as `YYYY-MM-DD`. */
export function formatDateKey(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Strictly parse a local `YYYY-MM-DD` date key; invalid calendar dates return `null`. */
export function parseDateKey(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (year < 100) date.setFullYear(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() + 1 !== month ||
    date.getDate() !== day
  ) {
    return null;
  }
  return date;
}

export interface MonthGridCell {
  date: Date;
  key: string;
  day: number;
  inMonth: boolean;
  today: boolean;
}

/**
 * 42-cell month grid (6 weeks, Monday-first) with leading/trailing days from
 * the neighbouring months.
 */
export function buildMonthGrid(year: number, monthIndex: number): MonthGridCell[] {
  const first = new Date(year, monthIndex, 1, 0, 0, 0, 0);
  if (year < 100) first.setFullYear(year, monthIndex, 1);
  const offset = (first.getDay() + 6) % 7;
  const todayKey = formatDateKey(new Date());
  const cells: MonthGridCell[] = [];
  for (let index = 0; index < 42; index += 1) {
    const dayOffset = index - offset;
    const date = new Date(year, monthIndex, 1 + dayOffset, 0, 0, 0, 0);
    if (year < 100) date.setFullYear(year, monthIndex, 1 + dayOffset);
    const key = formatDateKey(date);
    cells.push({
      date,
      key,
      day: date.getDate(),
      inMonth: date.getFullYear() === year && date.getMonth() === monthIndex,
      today: key === todayKey,
    });
  }
  return cells;
}

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

export interface DatePickerPanelProps {
  /** Stored local date key, or `''` when the stored timestamp is invalid. */
  initialDate: string;
  anchorRef: RefObject<HTMLElement | null>;
  containerRef: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onConfirm: (localDate: string) => Promise<boolean>;
  /** Play the exit animation while the parent keeps the panel mounted. */
  leaving?: boolean;
}

type MonthDirection = 'next' | 'prev';

/** Hand-written calendar popover for editing a note's creation date. */
export default function DatePickerPanel({
  initialDate,
  anchorRef,
  containerRef,
  onCancel,
  onConfirm,
  leaving = false,
}: DatePickerPanelProps) {
  const parsedInitial = parseDateKey(initialDate);
  const initialView = parsedInitial ?? new Date();

  const [viewYear, setViewYear] = useState(initialView.getFullYear());
  const [viewMonth, setViewMonth] = useState(initialView.getMonth());
  const [direction, setDirection] = useState<MonthDirection | null>(null);
  const [selected, setSelected] = useState<string | null>(
    parsedInitial ? formatDateKey(parsedInitial) : null,
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const gridRef = useRef<HTMLDivElement>(null);
  const [indicator, setIndicator] = useState({
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    visible: false,
  });

  const cells = buildMonthGrid(viewYear, viewMonth);

  /** Move the viewed month and remember which way the grid should slide. */
  function goToMonth(year: number, monthIndex: number) {
    const delta = year * 12 + monthIndex - (viewYear * 12 + viewMonth);
    if (delta === 0) return;
    setDirection(delta > 0 ? 'next' : 'prev');
    setViewYear(year);
    setViewMonth(monthIndex);
  }

  function shiftMonth(delta: number) {
    if (savingRef.current) return;
    const total = viewYear * 12 + viewMonth + delta;
    goToMonth(Math.floor(total / 12), ((total % 12) + 12) % 12);
  }

  function selectDay(key: string, date: Date) {
    if (savingRef.current) return;
    setSelected(key);
    goToMonth(date.getFullYear(), date.getMonth());
    setError(null);
  }

  function selectToday() {
    if (savingRef.current) return;
    const today = new Date();
    goToMonth(today.getFullYear(), today.getMonth());
    setSelected(formatDateKey(today));
    setError(null);
  }

  // Slide the selected-day circle between cells of the visible month.
  useLayoutEffect(() => {
    const grid = gridRef.current;
    const cell =
      grid && selected
        ? grid.querySelector<HTMLElement>(`[data-date="${selected}"]`)
        : null;
    if (!cell) {
      setIndicator((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const next = {
      left: cell.offsetLeft,
      top: cell.offsetTop,
      width: cell.offsetWidth,
      height: cell.offsetHeight,
      visible: true,
    };
    setIndicator((prev) =>
      prev.left === next.left &&
      prev.top === next.top &&
      prev.width === next.width &&
      prev.height === next.height &&
      prev.visible === next.visible
        ? prev
        : next,
    );
  }, [selected, viewYear, viewMonth]);

  async function handleConfirm() {
    if (savingRef.current) return;
    if (!selected) {
      setError('请选择日期');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const result = await onConfirm(selected);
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

  return (
    <PickerFrame
      title="日期"
      anchorRef={anchorRef}
      containerRef={containerRef}
      onCancel={onCancel}
      onConfirm={handleConfirm}
      saving={saving}
      error={error}
      leaving={leaving}
      className="dtp-panel--date"
      footerStart={
        <button
          type="button"
          className="dtp-today"
          aria-disabled={saving || undefined}
          onClick={selectToday}
        >
          今天
        </button>
      }
    >
      <div className="dtp-month-bar">
        <button
          type="button"
          className="dtp-nav dtp-prev-month"
          aria-label="上个月"
          aria-disabled={saving || undefined}
          onClick={() => shiftMonth(-1)}
        >
          <Glyph name="chevron-left" size={16} />
        </button>
        <span className="dtp-month-label" key={`${viewYear}-${viewMonth}`}>
          {viewYear}年{viewMonth + 1}月
        </span>
        <button
          type="button"
          className="dtp-nav dtp-next-month"
          aria-label="下个月"
          aria-disabled={saving || undefined}
          onClick={() => shiftMonth(1)}
        >
          <Glyph name="chevron-right" size={16} />
        </button>
      </div>
      <div className="dtp-weekdays" aria-hidden="true">
        {WEEKDAYS.map((weekday) => (
          <span key={weekday} className="dtp-weekday">
            {weekday}
          </span>
        ))}
      </div>
      <div
        key={`${viewYear}-${viewMonth}`}
        ref={gridRef}
        className={'dtp-grid' + (direction ? ` dtp-grid--${direction}` : '')}
        role="grid"
      >
        <span
          className={'dtp-day-indicator' + (indicator.visible ? ' visible' : '')}
          aria-hidden="true"
          style={{
            width: `${indicator.width}px`,
            height: `${indicator.height}px`,
            transform: `translate(${indicator.left}px, ${indicator.top}px)`,
          }}
        />
        {cells.map((cell) => {
          const isSelected = cell.key === selected;
          const classes =
            'dtp-day' +
            (cell.inMonth ? '' : ' outside') +
            (isSelected ? ' selected' : '') +
            (cell.today ? ' today' : '');
          const label = `${cell.date.getFullYear()}年${cell.date.getMonth() + 1}月${cell.day}日${cell.today ? ' 今天' : ''}`;
          return (
            <button
              key={cell.key}
              type="button"
              className={classes}
              data-date={cell.key}
              aria-label={label}
              aria-pressed={isSelected}
              aria-disabled={saving || undefined}
              onClick={() => selectDay(cell.key, cell.date)}
            >
              {cell.day}
            </button>
          );
        })}
      </div>
    </PickerFrame>
  );
}
