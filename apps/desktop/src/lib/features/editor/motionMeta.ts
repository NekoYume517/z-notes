/**
 * Transaction marker for user-triggered structural edits whose DOM change gets
 * a short WAAPI transition (alignment, heading / paragraph switch, list
 * toggle, list indent, block move). Ordinary typing, note opening and remote
 * collaboration fold-ins carry no marker and therefore never animate.
 */
import type { Command, Transaction } from 'prosemirror-state';

export const STRUCTURAL_MOTION_META = 'znotes-structural-motion';

export type StructuralMotionKind = 'align' | 'heading' | 'list' | 'indent' | 'move';

export function markStructuralMotion(tr: Transaction, kind: StructuralMotionKind): Transaction {
  tr.setMeta(STRUCTURAL_MOTION_META, { kind });
  return tr;
}

export function readStructuralMotion(tr: Transaction): StructuralMotionKind | null {
  const meta = tr.getMeta(STRUCTURAL_MOTION_META) as { kind?: unknown } | undefined;
  const kind = meta?.kind;
  return kind === 'align' ||
    kind === 'heading' ||
    kind === 'list' ||
    kind === 'indent' ||
    kind === 'move'
    ? kind
    : null;
}

/**
 * Wrap a command so the transaction it dispatches is tagged with `kind`.
 * Works for third-party commands (`wrapInList`, `liftListItem`, `setBlockType`)
 * that call `dispatch(tr)` themselves.
 */
export function withMotionKind(command: Command, kind: StructuralMotionKind): Command {
  return (state, dispatch, view) => {
    if (!dispatch) return command(state, dispatch, view);
    return command(
      state,
      (tr) => {
        if (tr.docChanged) markStructuralMotion(tr, kind);
        dispatch(tr);
      },
      view,
    );
  };
}
