/**
 * First-deployment gate: asks `GET /api/setup/status` before showing login,
 * workspace, authorization or admin pages. When the server reports
 * `needs_setup: true`, the lazy-loaded setup wizard takes over the screen.
 * A missing setup endpoint (older servers → 404) passes straight through.
 */

import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import {
  adminErrorMessage,
  defaultSetupApi,
  type SetupApi,
} from '../lib/adminApi';
import type { Session } from '../lib/auth';
import { BrandMark, Button, Spinner } from './components';
import './admin.css';
import './setup-gate.css';

const SetupWizard = lazy(() => import('./SetupWizard'));

export interface SetupGateProps {
  setupApi?: SetupApi;
  onSetupComplete: (session: Session) => void;
  children: ReactNode;
}

type GateState = 'checking' | 'ready' | 'setup' | 'error';

export default function SetupGate({ setupApi, onSetupComplete, children }: SetupGateProps) {
  const api = setupApi ?? defaultSetupApi();
  const [state, setState] = useState<GateState>('checking');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setState('checking');
    setError('');
    void api
      .status()
      .then(status => {
        if (!active) return;
        setState(status.needsSetup ? 'setup' : 'ready');
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setError(adminErrorMessage(cause, '无法读取服务器初始化状态'));
        setState('error');
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  if (state === 'ready') return <>{children}</>;

  if (state === 'setup') {
    return (
      <Suspense
        fallback={
          <div className="setup-gate-screen" role="status">
            <Spinner size={22} />
            <p>正在打开初始化向导…</p>
          </div>
        }
      >
        <SetupWizard setupApi={api} onComplete={onSetupComplete} />
      </Suspense>
    );
  }

  if (state === 'error') {
    return (
      <div className="setup-gate-screen" role="alert">
        <div className="setup-gate-card">
          <div className="setup-gate-brand">
            <BrandMark size={40} />
          </div>
          <h1>无法连接服务器</h1>
          <p>{error}</p>
          <Button variant="primary" icon="refresh" onClick={() => setAttempt(value => value + 1)}>
            重试
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="setup-gate-screen" role="status">
      <Spinner size={22} />
      <p>正在检查服务器状态…</p>
    </div>
  );
}
