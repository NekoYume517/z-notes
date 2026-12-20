/**
 * Floating "管理面板" entry shown in the browser workspace (bottom-right)
 * only when the signed-in account has administrator permission. Desktop
 * builds never mount this component (it lives in the browser App entry).
 */

import { useEffect, useState } from 'react';
import { defaultAdminApi, type AdminApi } from '../lib/adminApi';
import { loadSession, type Session } from '../lib/auth';
import { Icon } from './icons';
import './AdminEntry.css';

export interface AdminEntryProps {
  session?: Session | null;
  api?: AdminApi;
}

export default function AdminEntry({ session, api }: AdminEntryProps) {
  const activeSession = session ?? loadSession();
  const activeApi = api ?? defaultAdminApi();
  const [allowed, setAllowed] = useState(false);
  const userId = activeSession?.userId ?? '';
  const serverUrl = activeSession?.serverUrl ?? '';

  useEffect(() => {
    let active = true;
    setAllowed(false);
    if (!userId) return;
    void activeApi
      .checkAccess()
      .then(ok => {
        if (active && ok) setAllowed(true);
      })
      .catch(() => {
        // Non-admins and offline sessions simply never see the button.
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeApi, userId, serverUrl]);

  if (!allowed) return null;

  return (
    <a
      className="admin-entry-fab"
      href="/admin"
      aria-label="打开管理面板"
      title="管理面板"
      data-testid="admin-entry-fab"
    >
      <span className="admin-entry-icon" aria-hidden="true">
        <Icon name="admin" size={18} />
      </span>
      <span className="admin-entry-label">管理面板</span>
    </a>
  );
}
