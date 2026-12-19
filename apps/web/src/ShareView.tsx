import { lazy, Suspense } from 'react';

const ShareEditorPage = lazy(() => import('../../desktop/src/lib/features/share/ShareEditorPage'));

/**
 * Browser entry for `/share?token=…`.
 *
 * The share editor itself is the shared desktop component
 * (`apps/desktop/src/lib/features/share/ShareEditorPage.tsx`): this shell only
 * reads the token from the address and renders it, so the browser and a future
 * desktop `/share` entry use one implementation.
 */
export default function ShareView() {
  const token = new URLSearchParams(location.search).get('token') || '';
  return (
    <Suspense fallback={<p className="boot">正在打开分享…</p>}>
      <ShareEditorPage token={token} />
    </Suspense>
  );
}
