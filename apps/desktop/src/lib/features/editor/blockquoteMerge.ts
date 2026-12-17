/**
 * Keeps consecutive sibling blockquotes merged into one.
 *
 * Markdown has a single quote construct: two `>` blocks separated only by a
 * blank line are still one logical quote, and turning a paragraph below an
 * existing quote into a quote should continue that quote instead of creating
 * a second adjacent blockquote. `toggleBlockquote` and the `> ` input rule
 * already merge in their own transaction; this plugin catches the remaining
 * paths (pastes, deletes, conversions) and folds adjacent siblings in one
 * extra transaction so the document never shows two quotes back to back.
 */
import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey, type Transaction } from 'prosemirror-state';

export const BLOCKQUOTE_MERGE_KEY = new PluginKey('znotes-blockquote-merge');

function normalizeNode(node: PMNode, blockquoteType: PMNode['type']): { node: PMNode; changed: boolean } {
  if (node.isLeaf || node.childCount === 0) return { node, changed: false };
  let changed = false;
  const next: PMNode[] = [];
  node.forEach((child) => {
    let resolved = child;
    if (!child.isLeaf && child.childCount > 0) {
      const inner = normalizeNode(child, blockquoteType);
      if (inner.changed) {
        resolved = child.copy(inner.node.content);
        changed = true;
      }
    }
    const last = next.length > 0 ? next[next.length - 1] : null;
    if (last && last.type === blockquoteType && resolved.type === blockquoteType) {
      next[next.length - 1] = blockquoteType.create(
        last.attrs,
        last.content.append(resolved.content),
      );
      changed = true;
      return;
    }
    next.push(resolved);
  });
  if (!changed) return { node, changed: false };
  return { node: node.copy(Fragment.fromArray(next)), changed: true };
}

/** Fold every pair of adjacent sibling blockquotes into one (pure). */
export function mergeAdjacentBlockquotes(doc: PMNode): PMNode {
  const blockquoteType = doc.type.schema.nodes.blockquote;
  if (!blockquoteType) return doc;
  const result = normalizeNode(doc, blockquoteType);
  return result.changed ? result.node : doc;
}

export const blockquoteMergePlugin = new Plugin({
  key: BLOCKQUOTE_MERGE_KEY,
  appendTransaction(transactions: readonly Transaction[], _old, newState) {
    if (!transactions.some((tr) => tr.docChanged)) return null;
    const merged = mergeAdjacentBlockquotes(newState.doc);
    if (merged === newState.doc || merged.eq(newState.doc)) return null;
    return newState.tr.replaceWith(0, newState.doc.content.size, merged.content);
  },
});
