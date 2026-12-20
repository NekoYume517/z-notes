/**
 * Z-Notes administration panel (`/admin`).
 *
 * Independent layout (sidebar + topbar) sharing the Z-Notes design tokens.
 * Requires a signed-in administrator account: `checkAccess` gates the shell,
 * non-admins get a 403/no-permission screen with a link back to the workspace.
 */

import { useEffect, useRef, useState } from 'react';
import {
  adminErrorMessage,
  defaultAdminApi,
  type AdminApi,
} from '../lib/adminApi';
import { clearSession, loadSession, logoutSession, type Session } from '../lib/auth';
import { BrandMark, Button, LoadingBlock, Spinner, ThemeToggle } from './components';
import { Icon, type AdminIconName } from './icons';
import { initialOf } from './format';
import DashboardSection from './sections/DashboardSection';
import UsersSection from './sections/UsersSection';
import RegistrationSection from './sections/RegistrationSection';
import AttachmentsSection from './sections/AttachmentsSection';
import SystemSection from './sections/SystemSection';
import ActivitySection from './sections/ActivitySection';
import './admin.css';

export type AdminSectionId =
  | 'overview'
  | 'users'
  | 'registration'
  | 'attachments'
  | 'system'
  | 'activity';

interface NavItem {
  id: AdminSectionId;
  label: string;
  description: string;
  icon: AdminIconName;
}

export const ADMIN_NAV_ITEMS: NavItem[] = [
  { id: 'overview', label: '概览', description: '数据总览与实时监控', icon: 'overview' },
  { id: 'users', label: '用户管理', description: '账号、角色与状态', icon: 'users' },
  { id: 'registration', label: '注册与邀请', description: '注册方式、邀请码与 SMTP 邮件', icon: 'shield' },
  { id: 'attachments', label: '附件与清理', description: '未引用附件、保留期与去重存储', icon: 'paperclip' },
  { id: 'system', label: '系统监控', description: 'CPU、内存与运行信息', icon: 'pulse' },
  { id: 'activity', label: '活动与设置', description: '最近活动记录与系统设置', icon: 'activity' },
];

function sectionFromHash(): AdminSectionId | null {
  if (typeof location === 'undefined') return null;
  const hash = location.hash.replace(/^#\/?/, '');
  const found = ADMIN_NAV_ITEMS.find(item => item.id === hash);
  return found ? found.id : null;
}

export interface AdminAppProps {
  api?: AdminApi;
  session?: Session | null;
  initialSection?: AdminSectionId;
  onLogout?: () => void;
  onSessionLost?: () => void;
}

type AccessState = 'checking' | 'ok' | 'forbidden' | 'error';

export default function AdminApp({
  api,
  session,
  initialSection,
  onLogout,
  onSessionLost,
}: AdminAppProps) {
  const activeApi = api ?? defaultAdminApi();
  const activeSession = session ?? loadSession();
  const [access, setAccess] = useState<AccessState>('checking');
  const [accessError, setAccessError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [section, setSection] = useState<AdminSectionId>(
    () => initialSection ?? sectionFromHash() ?? 'overview',
  );
  const [mobileOpen, setMobileOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    setAccess('checking');
    setAccessError('');
    void activeApi
      .checkAccess()
      .then(allowed => {
        if (!active) return;
        setAccess(allowed ? 'ok' : 'forbidden');
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setAccessError(adminErrorMessage(cause, '无法确认管理员权限'));
        setAccess('error');
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  useEffect(() => {
    const onLost = () => {
      if (mountedRef.current) onSessionLost?.();
    };
    window.addEventListener('znotes:web-session-lost', onLost);
    return () => window.removeEventListener('znotes:web-session-lost', onLost);
  }, [onSessionLost]);

  function selectSection(next: AdminSectionId): void {
    setSection(next);
    setMobileOpen(false);
    if (typeof history !== 'undefined' && typeof history.replaceState === 'function') {
      try {
        history.replaceState(null, '', `/admin#${next}`);
      } catch {
        // Ignore history failures (sandboxed iframes / tests).
      }
    }
  }

  async function handleLogout(): Promise<void> {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      if (activeSession) await logoutSession(activeSession);
    } catch {
      // Local session is cleared by logoutSession either way.
    }
    clearSession();
    if (onLogout) onLogout();
    else if (onSessionLost) onSessionLost();
    else if (typeof location !== 'undefined') location.assign('/');
  }

  function switchAccount(): void {
    clearSession();
    if (onLogout) onLogout();
    else if (onSessionLost) onSessionLost();
    else if (typeof location !== 'undefined') location.reload();
  }

  const email = activeSession?.email ?? '';
  const activeItem = ADMIN_NAV_ITEMS.find(item => item.id === section) ?? ADMIN_NAV_ITEMS[0];

  if (access === 'checking') {
    return (
      <div className="admin-gate-screen" data-testid="admin-checking">
        <div className="admin-gate-card">
          <BrandMark size={40} />
          <Spinner size={20} />
          <p>正在验证管理员权限…</p>
        </div>
      </div>
    );
  }

  if (access === 'error') {
    return (
      <div className="admin-gate-screen" role="alert">
        <div className="admin-gate-card">
          <span className="admin-gate-icon" aria-hidden="true">
            <Icon name="alert" size={24} />
          </span>
          <h1>无法加载管理面板</h1>
          <p>{accessError}</p>
          <div className="admin-gate-actions">
            <Button variant="primary" icon="refresh" onClick={() => setAttempt(value => value + 1)}>
              重试
            </Button>
            <a className="admin-btn admin-btn-secondary admin-btn-md" href="/">
              <span>返回工作区</span>
            </a>
          </div>
        </div>
      </div>
    );
  }

  if (access === 'forbidden') {
    return (
      <div className="admin-gate-screen" data-testid="admin-forbidden" role="alert">
        <div className="admin-gate-card admin-forbidden-card">
          <span className="admin-gate-icon is-warning" aria-hidden="true">
            <Icon name="shield" size={26} />
          </span>
          <p className="admin-gate-eyebrow">403 · 没有访问权限</p>
          <h1>当前账号没有管理员权限</h1>
          <p>
            {email ? (
              <>
                账号 <strong>{email}</strong> 是普通用户，无法访问管理面板。
              </>
            ) : (
              '当前账号无法访问管理面板。'
            )}
            <br />
            如需管理权限，请联系管理员，或切换到管理员账号登录。
          </p>
          <div className="admin-gate-actions">
            <a className="admin-btn admin-btn-primary admin-btn-md" href="/">
              <span>返回工作区</span>
            </a>
            <Button variant="secondary" icon="refresh" onClick={() => setAttempt(value => value + 1)}>
              重新检查权限
            </Button>
            <Button variant="ghost" icon="logout" onClick={switchAccount}>
              切换账号
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="admin-shell" data-testid="admin-app">
      {mobileOpen && (
        <div
          className="admin-sidebar-backdrop"
          aria-hidden="true"
          onClick={() => setMobileOpen(false)}
        />
      )}
      <aside className={`admin-sidebar ${mobileOpen ? 'is-open' : ''}`} aria-label="管理面板导航">
        <div className="admin-brand-row">
          <BrandMark size={34} />
          <div className="admin-brand-copy">
            <span className="admin-brand-title">Z-Notes</span>
            <span className="admin-brand-sub">管理面板</span>
          </div>
        </div>

        <nav className="admin-nav">
          {ADMIN_NAV_ITEMS.map(item => {
            const active = item.id === section;
            return (
              <button
                key={item.id}
                type="button"
                className={`admin-nav-item ${active ? 'is-active' : ''}`}
                aria-current={active ? 'page' : undefined}
                data-section={item.id}
                onClick={() => selectSection(item.id)}
              >
                <span className="admin-nav-icon" aria-hidden="true">
                  <Icon name={item.icon} size={18} />
                </span>
                <span className="admin-nav-label">{item.label}</span>
                <span className="admin-nav-indicator" aria-hidden="true" />
              </button>
            );
          })}
        </nav>

        <div className="admin-sidebar-foot">
          <a className="admin-workspace-link" href="/">
            <Icon name="external" size={16} />
            <span>返回工作区</span>
          </a>
          <div className="admin-account-card">
            <span className="admin-avatar is-admin" aria-hidden="true">
              {initialOf(email)}
            </span>
            <div className="admin-account-copy">
              <span className="admin-account-email" title={email}>
                {email || '管理员'}
              </span>
              <span className="admin-account-role">管理员</span>
            </div>
          </div>
        </div>
      </aside>

      <div className="admin-main">
        <header className="admin-topbar">
          <div className="admin-topbar-left">
            <button
              type="button"
              className="admin-mobile-menu"
              aria-label="打开导航"
              onClick={() => setMobileOpen(true)}
            >
              <Icon name="menu" size={20} />
            </button>
            <div className="admin-page-heading">
              <h1 className="admin-page-title">{activeItem.label}</h1>
              <p className="admin-page-subtitle">{activeItem.description}</p>
            </div>
          </div>
          <div className="admin-topbar-right">
            <a className="admin-topbar-link" href="/">
              <Icon name="overview" size={15} />
              <span>工作区</span>
            </a>
            <ThemeToggle />
            <button
              type="button"
              className="admin-icon-btn admin-logout-btn"
              aria-label="退出登录"
              title="退出登录"
              disabled={loggingOut}
              onClick={() => void handleLogout()}
            >
              <Icon name="logout" size={17} />
            </button>
          </div>
        </header>

        <main className="admin-content" aria-label={activeItem.label}>
          <div className="admin-section-enter" key={section}>
            {section === 'overview' && <DashboardSection api={activeApi} />}
            {section === 'users' && (
              <UsersSection api={activeApi} currentUserId={activeSession?.userId} />
            )}
            {section === 'registration' && <RegistrationSection api={activeApi} />}
            {section === 'attachments' && <AttachmentsSection api={activeApi} />}
            {section === 'system' && <SystemSection api={activeApi} />}
            {section === 'activity' && (
              <ActivitySection api={activeApi} onNavigate={next => selectSection(next)} />
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
