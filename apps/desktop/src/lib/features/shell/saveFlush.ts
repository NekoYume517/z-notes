/**
 * "Save on leaving" wiring for the editor session (checklist: 失焦保存).
 *
 * The autosave controller already owns the debounce, snapshot and flush
 * semantics; this module only decides *when* a blur / hidden-tab should ask it
 * to flush. Keeping the decision here (instead of inline in the pane) makes the
 * "never write when clean or paused" rules unit-testable without mounting the
 * whole shell.
 */
import { isSavePending, type Autosave } from '../editor/autosave';

/**
 * Flush `controller` when it actually has pending work.
 *
 * Returns whether a flush was requested. A clean note never triggers a write;
 * a conflicted or failed note stays paused until the user resolves the
 * banner/dialog (a blind flush would only repeat the same failure).
 */
export function flushPendingSave(controller: Autosave | null | undefined): boolean {
  if (!controller) return false;
  const state = controller.state;
  if (state.status === 'conflict' || state.status === 'error') return false;
  if (!isSavePending(state)) return false;
  void controller.flush();
  return true;
}

/**
 * Whether a `focusout` moved focus completely out of `container`.
 *
 * Focus moving between the editor surface, toolbar, title and meta row stays
 * inside the pane and must not trigger a save; leaving for the sidebar, search
 * results or another window does. A `null` relatedTarget (window lost focus or
 * focus moved to the document body) counts as leaving.
 */
export function focusLeftContainer(
  container: { contains(node: Node | null): boolean },
  related: EventTarget | null,
): boolean {
  return !(related instanceof Node && container.contains(related));
}

/** Minimal surface the global listeners need, injectable in tests. */
export interface SaveFlushWindow {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface SaveFlushDocument extends SaveFlushWindow {
  readonly visibilityState: DocumentVisibilityState;
}

export interface SaveFlushTargets {
  windowTarget: SaveFlushWindow;
  documentTarget: SaveFlushDocument;
}

/**
 * Flush pending edits when the window loses focus or the page is hidden
 * (switching apps, minimising, closing a laptop lid). Returns a cleanup that
 * detaches both listeners.
 */
export function attachSaveFlushListeners(
  getController: () => Autosave | null,
  targets: SaveFlushTargets = {
    windowTarget: window,
    documentTarget: document,
  },
): () => void {
  const onWindowBlur = (): void => {
    flushPendingSave(getController());
  };
  const onVisibilityChange = (): void => {
    if (targets.documentTarget.visibilityState === 'hidden') {
      flushPendingSave(getController());
    }
  };
  targets.windowTarget.addEventListener('blur', onWindowBlur);
  targets.documentTarget.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    targets.windowTarget.removeEventListener('blur', onWindowBlur);
    targets.documentTarget.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
