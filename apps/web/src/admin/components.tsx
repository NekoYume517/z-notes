/** Shared admin UI primitives built on Z-Notes design tokens. */

import {
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  readStoredTheme,
  setTheme,
  type ThemePreference,
} from '../../../desktop/src/lib/design/theme';
import { Icon, type AdminIconName } from './icons';

export function Card({
  children,
  className = '',
  title,
  subtitle,
  actions,
  padded = true,
}: {
  children?: ReactNode;
  className?: string;
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  padded?: boolean;
}) {
  return (
    <section className={`admin-card ${padded ? 'admin-card-padded' : ''} ${className}`.trim()}>
      {(title || actions || subtitle) && (
        <header className="admin-card-head">
          <div className="admin-card-titles">
            {title && <h2 className="admin-card-title">{title}</h2>}
            {subtitle && <p className="admin-card-subtitle">{subtitle}</p>}
          </div>
          {actions && <div className="admin-card-actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function StatCard({
  label,
  value,
  hint,
  icon,
  tone = 'default',
  loading = false,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  icon?: AdminIconName;
  tone?: 'default' | 'accent' | 'success' | 'warning' | 'danger' | 'info';
  loading?: boolean;
}) {
  return (
    <div className={`admin-stat admin-stat-${tone}`}>
      <div className="admin-stat-top">
        <span className="admin-stat-label">{label}</span>
        {icon && (
          <span className="admin-stat-icon" aria-hidden="true">
            <Icon name={icon} size={16} />
          </span>
        )}
      </div>
      <div className={`admin-stat-value ${loading ? 'admin-skeleton-text' : ''}`}>{value}</div>
      {hint && <div className="admin-stat-hint">{hint}</div>}
    </div>
  );
}

export type BadgeTone = 'neutral' | 'success' | 'warning' | 'danger' | 'accent' | 'info';

export function Badge({
  children,
  tone = 'neutral',
}: {
  children: ReactNode;
  tone?: BadgeTone;
}) {
  return <span className={`admin-badge admin-badge-${tone}`}>{children}</span>;
}

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-ghost';

export function Button({
  children,
  variant = 'secondary',
  size = 'md',
  icon,
  busy = false,
  className = '',
  disabled,
  type = 'button',
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: 'sm' | 'md';
  icon?: AdminIconName;
  busy?: boolean;
}) {
  return (
    <button
      type={type}
      className={`admin-btn admin-btn-${variant} admin-btn-${size} ${busy ? 'is-busy' : ''} ${className}`.trim()}
      disabled={disabled || busy}
      {...rest}
    >
      {busy ? (
        <span className="admin-spinner admin-spinner-sm" aria-hidden="true" />
      ) : (
        icon && <Icon name={icon} size={size === 'sm' ? 14 : 16} />
      )}
      <span>{children}</span>
    </button>
  );
}

export function IconButton({
  label,
  icon,
  onClick,
  active = false,
  spinning = false,
  className = '',
  disabled,
}: {
  label: string;
  icon: AdminIconName;
  onClick?: () => void;
  active?: boolean;
  spinning?: boolean;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={`admin-icon-btn ${active ? 'is-active' : ''} ${className}`.trim()}
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
    >
      <Icon name={icon} size={17} className={spinning ? 'admin-icon-spin' : undefined} />
    </button>
  );
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = 'md',
}: {
  options: Array<{ value: T; label: ReactNode }>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
  size?: 'sm' | 'md';
}) {
  return (
    <div
      className={`admin-segmented admin-segmented-${size}`}
      role="group"
      aria-label={ariaLabel}
    >
      {options.map(option => (
        <button
          key={option.value}
          type="button"
          className={`admin-segmented-item ${option.value === value ? 'is-active' : ''}`}
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
  required = false,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: string;
  children: ReactNode;
  required?: boolean;
}) {
  return (
    <label className={`admin-field ${error ? 'has-error' : ''}`}>
      <span className="admin-field-label">
        {label}
        {required && <span className="admin-field-required" aria-hidden="true">*</span>}
      </span>
      {children}
      {error ? (
        <span className="admin-field-error" role="alert">{error}</span>
      ) : (
        hint && <span className="admin-field-hint">{hint}</span>
      )}
    </label>
  );
}

export function TextInput({
  value,
  onChange,
  placeholder,
  type = 'text',
  disabled,
  id,
  autoComplete,
  inputMode,
  min,
  max,
  name,
  ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  type?: string;
  disabled?: boolean;
  id?: string;
  autoComplete?: string;
  inputMode?: 'text' | 'email' | 'numeric' | 'url';
  min?: number;
  max?: number;
  name?: string;
  ariaLabel?: string;
}) {
  return (
    <input
      className="admin-input"
      type={type}
      value={value}
      id={id}
      name={name}
      placeholder={placeholder}
      disabled={disabled}
      autoComplete={autoComplete}
      inputMode={inputMode}
      min={min}
      max={max}
      aria-label={ariaLabel}
      onChange={event => onChange(event.target.value)}
    />
  );
}

export function Select({
  value,
  onChange,
  options,
  ariaLabel,
  id,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string }>;
  ariaLabel?: string;
  id?: string;
  disabled?: boolean;
}) {
  return (
    <span className="admin-select-wrap">
      <select
        className="admin-select"
        value={value}
        id={id}
        aria-label={ariaLabel}
        disabled={disabled}
        onChange={event => onChange(event.target.value)}
      >
        {options.map(option => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <Icon name="chevron-down" size={14} className="admin-select-arrow" />
    </span>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={`admin-switch ${checked ? 'is-on' : ''}`}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="admin-switch-thumb" />
    </button>
  );
}

export function Modal({
  title,
  subtitle,
  onClose,
  children,
  footer,
  width = 440,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  onClose: () => void;
  children?: ReactNode;
  footer?: ReactNode;
  width?: number;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      if (previous && previous.isConnected) previous.focus?.();
    };
  }, []);

  const content = (
    <div
      className="admin-modal-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="admin-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={{ width: `min(${width}px, calc(100vw - 32px))` }}
      >
        <header className="admin-modal-head">
          <div>
            <h2 id={titleId} className="admin-modal-title">{title}</h2>
            {subtitle && <p className="admin-modal-subtitle">{subtitle}</p>}
          </div>
          <IconButton label="关闭" icon="close" onClick={onClose} />
        </header>
        {children && <div className="admin-modal-body">{children}</div>}
        {footer && <footer className="admin-modal-foot">{footer}</footer>}
      </div>
    </div>
  );
  if (typeof document === 'undefined') return content;
  return createPortal(content, document.body);
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      title={title}
      onClose={() => {
        if (!busy) onCancel();
      }}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button
            variant={danger ? 'danger' : 'primary'}
            onClick={onConfirm}
            busy={busy}
            data-testid="confirm-dialog-ok"
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p className="admin-confirm-text">{message}</p>
    </Modal>
  );
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path below.
  }
  try {
    if (typeof document === 'undefined') return false;
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function CopyButton({
  text,
  label = '复制',
  copiedLabel = '已复制',
  compact = false,
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  compact?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  async function handle(): Promise<void> {
    const ok = await copyText(text);
    if (!ok) return;
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1400);
  }
  return (
    <button
      type="button"
      className={`admin-copy-btn ${copied ? 'is-copied' : ''} ${compact ? 'is-compact' : ''}`.trim()}
      aria-label={copied ? copiedLabel : `${label} ${text}`}
      title={copied ? copiedLabel : label}
      onClick={() => void handle()}
    >
      <Icon name={copied ? 'check' : 'copy'} size={compact ? 13 : 14} />
      {!compact && <span>{copied ? copiedLabel : label}</span>}
    </button>
  );
}

export function Spinner({ size = 18 }: { size?: number }) {
  return (
    <span
      className="admin-spinner"
      style={{ width: size, height: size }}
      role="status"
      aria-label="正在加载"
    />
  );
}

export function LoadingBlock({ text = '正在加载…' }: { text?: string }) {
  return (
    <div className="admin-state admin-state-loading" role="status">
      <Spinner />
      <span>{text}</span>
    </div>
  );
}

export function ErrorBlock({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div className="admin-state admin-state-error" role="alert">
      <span className="admin-state-icon" aria-hidden="true">
        <Icon name="alert" size={18} />
      </span>
      <span className="admin-state-text">{message}</span>
      {onRetry && (
        <Button variant="secondary" size="sm" icon="refresh" onClick={onRetry}>
          重试
        </Button>
      )}
    </div>
  );
}

export function EmptyBlock({
  icon = 'folder',
  title,
  hint,
  action,
}: {
  icon?: AdminIconName;
  title: string;
  hint?: string;
  action?: ReactNode;
}) {
  return (
    <div className="admin-state admin-state-empty">
      <span className="admin-state-icon" aria-hidden="true">
        <Icon name={icon} size={20} />
      </span>
      <div className="admin-state-title">{title}</div>
      {hint && <div className="admin-state-hint">{hint}</div>}
      {action}
    </div>
  );
}

export function ThemeToggle() {
  const [theme, chooseTheme] = useState<ThemePreference>(readStoredTheme);
  const options: Array<{ value: ThemePreference; label: string; icon: AdminIconName }> = [
    { value: 'light', label: '浅色', icon: 'sun' },
    { value: 'dark', label: '深色', icon: 'moon' },
    { value: 'system', label: '跟随系统', icon: 'monitor' },
  ];
  function pick(value: ThemePreference): void {
    chooseTheme(value);
    setTheme(value);
  }
  return (
    <div className="admin-theme-toggle" role="group" aria-label="外观主题">
      {options.map(option => (
        <button
          key={option.value}
          type="button"
          className="admin-theme-button"
          aria-label={option.label}
          title={option.label}
          aria-pressed={theme === option.value}
          onClick={() => pick(option.value)}
        >
          <Icon name={option.icon} size={15} />
        </button>
      ))}
    </div>
  );
}

export function BrandMark({ size = 32 }: { size?: number }) {
  return (
    <span className="admin-brand-mark" style={{ width: size, height: size, fontSize: size * 0.52 }} aria-hidden="true">
      Z
    </span>
  );
}
