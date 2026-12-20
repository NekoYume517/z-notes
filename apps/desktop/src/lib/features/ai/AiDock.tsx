/**
 * Lazy dock for the right-hand AI assistant column.
 *
 * Docked as the rightmost workspace column (a normal flex sibling of the
 * workspace stage, with the shared Splitter on its left edge), so opening it
 * narrows the content/editor area instead of covering it. Its width lives in
 * LayoutStore (`aiWidth`, persisted with the other column widths).
 *
 * Subscribes only to the AI panel store (and the AI width slice of the layout
 * store); memoized so AppShell re-renders for unrelated state (save status,
 * presence, navigation, typing) do not re-render the panel or its Markdown
 * history. The heavy AiPanel chunk (markdown-it + highlight.js) is imported
 * only when the column is first opened.
 */
import { memo, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useStore } from '../../stores/externalStore';
import {
  AI_MAX_WIDTH,
  AI_MIN_WIDTH,
  type LayoutStore,
} from '../../stores/layout';
import { Splitter } from '../shell/PaneControls';
import type { AiPanelStore } from './aiPanelStore';

export interface AiDockProps {
  store: AiPanelStore;
  /** Layout store owning the persisted AI column width (`aiWidth`). */
  layout: LayoutStore;
  /** Upper bound for the docked column (keeps room for the workspace). */
  maxWidth?: number;
  activeNoteId: number | null;
  activeNoteTitle: string;
  /** Stable callback reading the current editor Markdown. */
  getNoteMarkdown: () => string | null;
  onOpenSettings: () => void;
  onNotesMutated: (noteIds: number[]) => void | Promise<void>;
  revision: number;
}

type AiPanelComponent = typeof import('./AiPanel').default;

/** Matches the closing transition duration in AiPanel.css. */
const AI_DOCK_CLOSE_ANIMATION_MS = 200;

/**
 * Whether the dock should animate open/close. Environments without
 * matchMedia (jsdom tests) and users asking for reduced motion get instant
 * show/hide with no timers or animation frames.
 */
function dockMotionAllowed(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches !== true;
  } catch {
    return false;
  }
}

function nextFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(() => callback());
    return () => cancelAnimationFrame(id);
  }
  const id = window.setTimeout(callback, 16);
  return () => window.clearTimeout(id);
}

export const AiDock = memo(function AiDock({
  store,
  layout,
  maxWidth,
  activeNoteId,
  activeNoteTitle,
  getNoteMarkdown,
  onOpenSettings,
  onNotesMutated,
  revision,
}: AiDockProps) {
  useStore(store);
  // Read only the AI width slice so unrelated layout changes (rail/content
  // resizing, viewport updates) do not re-render the heavy panel.
  const storedWidth = useSyncExternalStore(layout.subscribe, () => layout.aiWidth);
  const [dragging, setDragging] = useState(false);
  const handleResize = useCallback(
    (width: number, commit: boolean) => {
      layout.setAiWidth(width, { persist: commit });
    },
    [layout],
  );
  const handleDragChange = useCallback((active: boolean) => {
    setDragging(active);
  }, []);
  const [Panel, setPanel] = useState<AiPanelComponent | null>(null);
  const [loadError, setLoadError] = useState('');

  // Smooth show/hide state machine. `entered` flips the dock from its
  // zero-width closed layout to its open class one frame after mounting so the
  // first open transitions in; `closing` keeps the splitter mounted while the
  // column animates back to width 0, then unmounts it and resets `entered`.
  // Rapid toggles reverse the CSS transitions from the current frame.
  const open = store.open;
  const motion = dockMotionAllowed();
  const [entered, setEntered] = useState(!motion);
  const [closing, setClosing] = useState(false);
  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setClosing(false);
    } else if (motion && entered) {
      setClosing(true);
    }
  }

  useEffect(() => {
    if (!open || entered || !motion) return;
    let cancelInner: (() => void) | null = null;
    const cancelOuter = nextFrame(() => {
      cancelInner = nextFrame(() => {
        cancelInner = null;
        setEntered(true);
      });
    });
    return () => {
      cancelOuter();
      cancelInner?.();
    };
  }, [open, entered, motion]);

  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => {
      setClosing(false);
      setEntered(false);
    }, AI_DOCK_CLOSE_ANIMATION_MS);
    return () => window.clearTimeout(timer);
  }, [closing]);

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

  // Warm the heavy AiPanel chunk while idle so the first open is immediate.
  useEffect(() => {
    if (Panel || store.open) return;
    let active = true;
    const preload = () => {
      void import('./AiPanel')
        .then((module) => {
          if (active) setPanel(() => module.default);
        })
        .catch(() => {
          // Opening later retries and surfaces the error.
        });
    };
    const idleWindow = window as unknown as {
      requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof idleWindow.requestIdleCallback === 'function') {
      const id = idleWindow.requestIdleCallback(preload, { timeout: 2500 });
      return () => {
        active = false;
        idleWindow.cancelIdleCallback?.(id);
      };
    }
    const timer = setTimeout(preload, 1800);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [Panel, store.open]);

  if (!store.visible) return null;

  const max = Math.max(AI_MIN_WIDTH, Math.min(AI_MAX_WIDTH, maxWidth ?? AI_MAX_WIDTH));
  const width = Math.max(AI_MIN_WIDTH, Math.min(storedWidth, max));
  // Visual open state: closed during the one startup frame before `entered`
  // flips (without motion, or when closed, it simply follows `open`).
  const visualOpen = open && (entered || !motion);
  const showSplitter = open || closing;

  return (
    <>
      {showSplitter && (
        <Splitter
          className={
            'ai-splitter' + (visualOpen ? ' open' : '') + (closing ? ' closing' : '')
          }
          inert={!visualOpen}
          ariaHidden={!visualOpen}
          value={width}
          min={AI_MIN_WIDTH}
          max={max}
          label="调整 AI 助手宽度"
          invert
          resize={handleResize}
          onDragChange={handleDragChange}
        />
      )}
      <aside
        className={
          'ai-sheet' +
          (visualOpen ? ' open' : '') +
          (closing ? ' closing' : '') +
          (dragging ? ' dragging' : '')
        }
        style={{ width: visualOpen ? width : 0 }}
        aria-label="AI 助手"
        aria-hidden={!open}
        inert={!open}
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
    </>
  );
});

export default AiDock;
