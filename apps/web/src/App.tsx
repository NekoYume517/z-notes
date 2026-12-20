import { lazy, Suspense, useEffect, useState } from 'react';
import type { ComponentType } from 'react';

import Login from './Login';
import { currentSession, flushOutbox, markSessionRestored } from './lib/bridge';

const shareMode = location.pathname === '/share' ||
  location.pathname.startsWith('/share/') || location.pathname === '/api/shared/doc';
const authorizeMode = location.pathname === '/authorize';

const ShareView = lazy(() => import('./ShareView'));
const AuthorizeView = lazy(() => import('./Authorize'));

export default function App() {
  const [session, setSession] = useState(() => (shareMode || authorizeMode) ? null : currentSession());
  const [Page, setPage] = useState<ComponentType | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (shareMode || authorizeMode || !session) return;
    let active = true;
    const reload = () => location.reload();
    if (session) {
      markSessionRestored();
      void flushOutbox();
      window.addEventListener('znotes:session-lost', reload);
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
    };
  }, [session]);

  if (authorizeMode) return <Suspense fallback={<p className="boot">正在打开授权页…</p>}><AuthorizeView /></Suspense>;
  if (shareMode) return <Suspense fallback={<p className="boot">正在打开分享…</p>}><ShareView /></Suspense>;
  if (!session) return <Login serverUrl={location.origin} onlogin={setSession} />;
  if (error) return <p className="boot boot-error">{error}</p>;
  if (Page) return <Page />;
  return <p className="boot">{shareMode ? '正在打开分享…' : '正在加载工作区…'}</p>;
}
