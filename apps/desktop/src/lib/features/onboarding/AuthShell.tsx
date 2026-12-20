/**
 * Split-screen authentication layout shared by the desktop login gate and the
 * browser login / device-authorization pages.
 *
 * Left: dark Z-Notes brand panel (mark, brand line, slogan, description,
 * feature line). Right: centred content supplied by the caller plus a compact
 * light/dark/system theme toggle in the top-right corner.
 */

import { useState, type ReactNode } from 'react';
import { readStoredTheme, setTheme, type ThemePreference } from '../../design/theme';
import './AuthShell.css';

interface Props {
  children: ReactNode;
}

const THEME_OPTIONS: Array<{ value: ThemePreference; label: string; icon: ReactNode }> = [
  {
    value: 'light',
    label: '浅色',
    icon: (
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
        strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
      </svg>
    ),
  },
  {
    value: 'dark',
    label: '深色',
    icon: (
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
        strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.5 6.5 0 0 0 9.8 9.8Z" />
      </svg>
    ),
  },
  {
    value: 'system',
    label: '跟随系统',
    icon: (
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
        strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="4" width="18" height="12" rx="2" />
        <path d="M8 20h8M12 16v4" />
      </svg>
    ),
  },
];

export default function AuthShell({ children }: Props) {
  const [theme, chooseTheme] = useState<ThemePreference>(readStoredTheme);

  function pick(value: ThemePreference): void {
    chooseTheme(value);
    setTheme(value);
  }

  return (
    <div className="auth-shell">
      <aside className="auth-brand" aria-label="Z-Notes">
        <div className="auth-brand-inner">
          <span className="auth-brand-mark" aria-hidden="true">Z</span>
          <p className="auth-brand-line">Z-NOTES · 本地优先的笔记工作区</p>
          <h2 className="auth-brand-slogan">
            笔记有序，
            <br />
            思考有着落。
          </h2>
          <p className="auth-brand-desc">
            记录、整理并同步你的想法。桌面端与浏览器实时同步，离线也能继续写作。
          </p>
          <div className="auth-brand-divider" aria-hidden="true" />
          <p className="auth-brand-features">记录笔记 / 整理知识 / 同步协作</p>
        </div>
      </aside>
      <main className="auth-main">
        <div className="auth-theme-toggle" role="group" aria-label="外观主题">
          {THEME_OPTIONS.map(option => (
            <button
              key={option.value}
              type="button"
              className="auth-theme-button"
              aria-label={option.label}
              title={option.label}
              aria-pressed={theme === option.value}
              onClick={() => pick(option.value)}
            >
              {option.icon}
            </button>
          ))}
        </div>
        <div className="auth-panel">{children}</div>
      </main>
    </div>
  );
}
