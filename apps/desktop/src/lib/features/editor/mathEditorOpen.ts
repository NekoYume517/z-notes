/**
 * Small bridge between math insertion commands and the math node views.
 *
 * Commands insert a math atom and tag the transaction with the new node's
 * position (`MATH_OPEN_META`). `mathOpenPlugin` watches for that marker after
 * the document view has created the node view, then dispatches a DOM event on
 * the node's DOM element so the node view opens its floating editor. This
 * keeps commands pure and avoids auto-opening the editor merely because a
 * math node happens to be selected on load.
 */
import { Plugin, PluginKey, type Transaction } from 'prosemirror-state';

export const MATH_OPEN_META = 'znotes:open-math-editor';
export const MATH_OPEN_EVENT = 'znotes:open-math-editor';

interface OpenState {
  pos: number | null;
}

export const mathOpenPluginKey = new PluginKey<OpenState>('znotes-math-open');

/** Tag a transaction so the freshly inserted math node opens its editor. */
export function requestMathEditor(tr: Transaction, pos: number): void {
  tr.setMeta(MATH_OPEN_META, pos);
}

export const mathOpenPlugin = new Plugin<OpenState>({
  key: mathOpenPluginKey,
  state: {
    init: () => ({ pos: null }),
    apply(tr, prev) {
      const meta = tr.getMeta(MATH_OPEN_META);
      if (meta === null) return { pos: null };
      if (typeof meta === 'number') return { pos: meta };
      return prev;
    },
  },
  view() {
    return {
      update(view) {
        const state = mathOpenPluginKey.getState(view.state);
        if (!state || state.pos === null) return;
        const pos = state.pos;
        queueMicrotask(() => {
          if (view.isDestroyed) return;
          try {
            const nodeDom = view.nodeDOM(pos);
            if (nodeDom instanceof HTMLElement) {
              nodeDom.dispatchEvent(new CustomEvent(MATH_OPEN_EVENT, { bubbles: false }));
            }
            view.dispatch(view.state.tr.setMeta(MATH_OPEN_META, null));
          } catch {
            // The node may have been removed by a newer transaction.
          }
        });
      },
    };
  },
});
