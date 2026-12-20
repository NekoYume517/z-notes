/**
 * Lazy dock for the right-hand AI assistant column.
 *
 * Subscribes only to the AI panel store; memoized so AppShell re-renders for
 * unrelated state (save status, presence, navigation, typing) do not re-render
 * the panel or its Markdown history. The heavy AiPanel chunk (markdown-it +
 * highlight.js) is imported only when the column is first opened.
 */
import { memo, useEffect, useState } from 'react';
import { useStore } from '../../stores/externalStore';
import type { AiPanelStore } from './aiPanelStore';

export interface AiDockProps {
  store: AiPanelStore;
  activeNoteId: number | null;
  activeNoteTitle: string;
  /** Stable callback reading the current editor Markdown. */
  getNoteMarkdown: () => string | null;
  onOpenSettings: () => void;
  onNotesMutated: (noteIds: number[]) => void | Promise<void>;
  revision: number;
}

type AiPanelComponent = typeof import('./AiPanel').default;

export const AiDock = memo(function AiDock({
  store,
  activeNoteId,
  activeNoteTitle,
  getNoteMarkdown,
  onOpenSettings,
  onNotesMutated,
  revision,
}: AiDockProps) {
  useStore(store);
  const [Panel, setPanel] = useState<AiPanelComponent | null>(null);
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    if (!store.open || Panel) return;
    let active = true;
    setLoadError('');
    void import('./AiPanel')
      .then((module) => {
        if (active) setPanel(() => module.default);
      })
      .catch((error) => {
        if (active) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      active = false;
    };
  }, [store, store.open, Panel]);

  if (!store.visible) return null;

  return (
    <aside
      className={'ai-sheet' + (store.open ? ' open' : '')}
      aria-label="AI 助手"
      aria-hidden={!store.open}
      inert={!store.open}
    >
      {Panel ? (
        <Panel
          activeNote={activeNoteId !== null ? { id: activeNoteId, title: activeNoteTitle } : null}
          getNoteMarkdown={getNoteMarkdown}
          onClose={store.close}
          onOpenSettings={onOpenSettings}
          onNotesMutated={onNotesMutated}
          revision={revision}
          open={store.open}
        />
      ) : (
        <p className="ai-sheet-loading">
          {loadError ? `AI 助手加载失败：${loadError}` : '正在加载 AI 助手…'}
        </p>
      )}
    </aside>
  );
});

export default AiDock;
