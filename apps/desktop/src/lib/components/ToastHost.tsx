import { useEffect, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import Glyph from '../design/Glyph';
import './Toast.css';

export type ToastTone = 'success' | 'info' | 'error' | 'warning';
type Toast = {
  id: number;
  message: string;
  tone: ToastTone;
  busy: boolean;
  leaving: boolean;
};

const icons = {
  success: 'callout-success', info: 'callout-info', error: 'callout-danger', warning: 'callout-warning',
} as const;
const limit = 3;
let sequence = 0;
let items: Toast[] = [];
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function snapshot() { return items; }
function update(next: Toast[]) {
  items = next;
  listeners.forEach(listener => listener());
}
function remove(item: Toast) {
  if (items.includes(item)) update(items.filter(entry => entry !== item));
}
function dismiss(item: Toast) {
  if (item.leaving || !items.includes(item)) return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return remove(item);
  update(items.map(entry => entry === item ? { ...item, leaving: true } : entry));
}
function enqueue(text: string, tone: ToastTone, busy: boolean) {
  const message = text.trim();
  if (!message) return;
  const duplicate = items.find(entry => entry.message === message && entry.tone === tone && entry.busy === busy);
  // Keep the same DOM element on repeat, but replace the timer (even mid-exit).
  const item = { id: duplicate?.id ?? ++sequence, message, tone, busy, leaving: false };
  const next = items.filter(entry => entry !== duplicate);
  if (next.length >= limit) {
    const oldest = next.find(entry => entry.leaving) ?? next.find(entry => !entry.busy) ?? next[0];
    next.splice(next.indexOf(oldest), 1);
  }
  update([...next, item]);
  return item;
}

export function showToast(message: string, tone: ToastTone = 'info'): void {
  enqueue(message, tone, false);
}

export function ToastMessage({ message, tone = 'info', busy = false, scoped = false }: {
  message: string | null | undefined;
  tone?: ToastTone;
  busy?: boolean;
  scoped?: boolean;
}) {
  useEffect(() => {
    if (!message) return;
    const item = enqueue(message, tone, busy);
    // Transient results outlive their source dialog. Progress belongs to it.
    if ((busy || scoped) && item) return () => remove(item);
  }, [message, tone, busy, scoped]);
  return null;
}

function ToastCard({ item }: { item: Toast }) {
  const hovered = useRef(false);
  const focused = useRef(false);
  const syncTimer = useRef(() => {});
  useEffect(() => {
    // Fallback for webviews that suppress animationend while hidden.
    if (item.leaving) {
      const timer = setTimeout(() => remove(item), 200);
      return () => clearTimeout(timer);
    }
    if (item.busy) return;
    let remaining = item.tone === 'error' ? 8000 : 4000;
    let start = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    syncTimer.current = () => {
      if (hovered.current || focused.current) {
        if (timer === undefined) return;
        clearTimeout(timer);
        timer = undefined;
        remaining -= Date.now() - start;
      } else if (timer === undefined) {
        start = Date.now();
        timer = setTimeout(() => dismiss(item), remaining);
      }
    };
    syncTimer.current();
    return () => { clearTimeout(timer); syncTimer.current = () => {}; };
  }, [item]);

  return (
    <div className="zn-toast" data-tone={item.tone} data-leaving={item.leaving}
      onAnimationEnd={() => { if (item.leaving) remove(item); }}
      onMouseEnter={() => { hovered.current = true; syncTimer.current(); }}
      onMouseLeave={() => { hovered.current = false; syncTimer.current(); }}
      onFocus={() => { focused.current = true; syncTimer.current(); }}
      onBlur={() => { focused.current = false; syncTimer.current(); }}>
      <Glyph name={icons[item.tone]} />
      <span role={item.tone === 'error' ? 'alert' : 'status'}>{item.message}</span>
      <button type="button" aria-label="关闭提示" onMouseDown={event => event.preventDefault()}
        onClick={() => dismiss(item)}><Glyph name="close" size={16} /></button>
    </div>
  );
}

export function ToastHost() {
  const notifications = useSyncExternalStore(subscribe, snapshot);
  return createPortal(
    <div className="zn-toast-host">
      {notifications.map(item => <ToastCard key={item.id} item={item} />)}
    </div>, document.body,
  );
}
