import type { Node as PMNode, Slice } from 'prosemirror-model';

/**
 * Smallest single transaction replacement that turns `before` into `after`.
 *
 * A realtime fold-in used to swap the whole document content, which made
 * ProseMirror rebuild every top-level node and its NodeViews (images, code
 * blocks, tables, callouts…) for every remote keystroke. Diffing the top-level
 * content instead keeps every unchanged block's node and DOM element in place:
 * a one-character edit inside one paragraph replaces only that paragraph's
 * changed text range.
 */
export interface RemoteDocDiff {
  /** First differing position in `before` (document coordinates). */
  from: number;
  /** End (exclusive) of the replaced range in `before`. */
  to: number;
  /** Replacement slice taken from `after`. */
  slice: Slice;
}

/**
 * Compute the minimal replace range for folding `after` into `before`, or
 * `null` when the two documents are already equal.
 *
 * `findDiffEnd` can overlap `findDiffStart` when the edit is ambiguous (e.g.
 * inserting repeated characters); those overlaps are resolved the same way
 * ProseMirror's own diff does so `from <= to` and the slice stays in bounds.
 */
export function remoteDocumentDiff(before: PMNode, after: PMNode): RemoteDocDiff | null {
  if (before === after || before.eq(after)) return null;
  const start = before.content.findDiffStart(after.content);
  if (start === null) return null;
  const end = before.content.findDiffEnd(after.content);
  if (!end) return null;
  let endA = end.a;
  let endB = end.b;
  if (endA < start && before.content.size < after.content.size) {
    // Overlap on an insertion: move the suffix start past the shared prefix.
    endB = start + (endB - endA);
    endA = start;
  } else if (endB < start) {
    // Overlap on a deletion: move the old end past the shared prefix.
    endA = start + (endA - endB);
    endB = start;
  }
  const from = Math.max(0, Math.min(before.content.size, start));
  const to = Math.max(from, Math.min(before.content.size, endA));
  const sliceFrom = Math.max(0, Math.min(after.content.size, start));
  const sliceTo = Math.max(sliceFrom, Math.min(after.content.size, endB));
  return { from, to, slice: after.slice(sliceFrom, sliceTo) };
}
