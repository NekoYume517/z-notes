import { lazy, Suspense, useEffect, useState } from 'react';
import type { ComponentType } from 'react';

import Login from './Login';
import { currentSession, flushOutbox, markSessionRestored } from './lib/bridge';
import type { Session } from './lib/auth';
import SetupGate from './admin/SetupGate';
import AdminEntry from './admin/AdminEntry';

export type AppRoute = 'share' | 'authorize' | 'admin' | 'app';

/** Pure route classification so the browser entry and tests agree. */
export function routeFor(pathname: string): AppRoute {
  if (
    pathname === '/share' ||
    pathname.startsWith('/share/') ||
    pathname === '/api/shared/doc'
  ) {
    return 'share';
  }
  if (pathname === '/authorize') return 'authorize';
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return 'admin';
  return 'app';
}

const ShareView = lazy(() => import('./ShareView'));
const AuthorizeView = lazy(() => import('./Authorize'));
const AdminApp = lazy(() => import('./admin/AdminApp'));

function currentPath(): string {
  return typeof location === 'undefined' ? '/' : location.pathname;
}

export default function App() {
  const [path, setPath] = useState(currentPath);
  const route = routeFor(path);
  const shareMode = route === 'share';
  const authorizeMode = route === 'authorize';
  const adminMode = route === 'admin';
  const [session, setSession] = useState<Session | null>(() =>
    shareMode || authorizeMode ? null : currentSession(),
  );
  const [Page, setPage] = useState<ComponentType | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (shareMode || authorizeMode || adminMode || !session) return;
    let active = true;
    const reload = () => location.reload();
    if (session) {
      markSessionRestored();
      void flushOutbox();
      window.addEventListener('znotes:session-lost', reload);
      window.addEventListener('znotes:web-session-lost', reload);
    }
    void import('../../desktop/src/lib/features/shell/AppShell').then((module) => {
      if (active) setPage(() => module.default);
    }).catch((cause: unknown) => {
      const detail = cause instanceof Error ? cause.message : String(cause);
      if (active) setError(`${shareMode ? '分享页' : '工作区'}加载失败：${detail}`);
    });
    return () => {
      active = false;
      window.removeEventListener('znotes:session-lost', reload);
      window.removeEventListener('znotes:web-session-lost', reload);
    };
  }, [session, shareMode, authorizeMode, adminMode]);

  // A failed admin token refresh clears the stored session; drop back to login
  // while staying on /admin so the next login returns to the panel.
  useEffect(() => {
    if (!adminMode || !session) return;
    const onLost = () => setSession(null);
    window.addEventListener('znotes:web-session-lost', onLost);
    return () => window.removeEventListener('znotes:web-session-lost', onLost);
  }, [adminMode, session]);

  function handleSetupComplete(next: Session): void {
    setSession(next);
    setPath('/admin');
    try {
      history.replaceState(null, '', '/admin');
    } catch {
      // Ignore history failures.
    }
  }

  let content: React.ReactNode;
  if (authorizeMode) {
    content = (
      <Suspense fallback={<p className="boot">正在打开授权页…</p>}>
        <AuthorizeView />
      </Suspense>
    );
  } else if (shareMode) {
    content = (
      <Suspense fallback={<p className="boot">正在打开分享…</p>}>
        <ShareView />
      </Suspense>
    );
  } else if (adminMode) {
    if (!session) {
      content = (
        <Login
          serverUrl={location.origin}
          notice="请使用管理员账号登录后进入管理面板。"
          onlogin={setSession}
        />
      );
    } else {
      content = (
        <Suspense fallback={<p className="boot">正在加载管理面板…</p>}>
          <AdminApp
            session={session}
            onSessionLost={() => setSession(null)}
            onLogout={() => setSession(null)}
          />
        </Suspense>
      );
    }
  } else if (!session) {
    content = <Login serverUrl={location.origin} onlogin={setSession} />;
  } else if (error) {
    content = <p className="boot boot-error">{error}</p>;
  } else if (Page) {
    content = (
      <>
        <Page />
        <AdminEntry session={session} />
      </>
    );
  } else {
    content = <p className="boot">正在加载工作区…</p>;
  }

  if (shareMode) return content;

  return <SetupGate onSetupComplete={handleSetupComplete}>{content}</SetupGate>;
}
