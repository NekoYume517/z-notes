import { useEffect, useRef, type PointerEvent } from 'react';
import { stepWidth } from '../../stores/layout';
import Glyph from '../../design/Glyph';
import './PaneControls.css';

export function MenuButton({ expanded, controls, toggle }: { expanded: boolean; controls: string; toggle: () => void }) {
  return <button type="button" className="menu-button" aria-expanded={expanded} aria-controls={controls}
    aria-label={expanded ? '收起导航' : '展开导航'} onClick={toggle}>
    <Glyph name="menu" size={20} />
  </button>;
}

interface Props {
  value: number;
  min: number;
  max: number;
  label: string;
  resize: (value: number, commit: boolean) => void;
  onDragChange: (active: boolean) => void;
}

export function Splitter({ value, min, max, label, resize, onDragChange }: Props) {
  const drag = useRef<{ id: number; origin: number; last: number } | null>(null);
  useEffect(() => () => { if (drag.current) onDragChange(false); }, [onDragChange]);

  function finish(event: PointerEvent) {
    if (drag.current?.id !== event.pointerId) return;
    const { last } = drag.current;
    drag.current = null;
    onDragChange(false);
    resize(last, true);
  }

  return <div role="separator" className="splitter" tabIndex={0} aria-label={label} aria-orientation="vertical"
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={value} aria-valuetext={value + ' 像素'}
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { id: event.pointerId, origin: event.clientX - value, last: value };
      onDragChange(true);
      event.preventDefault();
    }}
    onPointerMove={event => {
      if (drag.current?.id !== event.pointerId) return;
      const width = Math.min(max, Math.max(min, Math.round(event.clientX - drag.current.origin)));
      drag.current.last = width;
      resize(width, false);
    }}
    onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
    onKeyDown={event => {
      const next = event.key === 'Home' ? min : event.key === 'End' ? max :
        event.key === 'ArrowLeft' ? stepWidth(value, -1, min, max, 16) :
        event.key === 'ArrowRight' ? stepWidth(value, 1, min, max, 16) : null;
      if (next === null) return;
      event.preventDefault();
      resize(next, true);
    }} />;
}
