/**
 * Pure keyboard transactions for Docmost block containers (details/callout).
 *
 * Backspace at the beginning of a toggle summary unwraps the toggle (or drops
 * an empty toggle entirely); Backspace in an empty callout removes it, and at
 * the start of a non-empty callout lifts its content out. Enter on a trailing
 * empty paragraph inside a callout exits to a fresh paragraph below. Keeping
 * these as plain transaction builders makes the edge cases testable without a
 * mounted editor and leaves undo/redo entirely on ProseMirror's history.
 */
import type { Node as PMNode, Schema } from 'prosemirror-model';
import { Selection, TextSelection, type EditorState, type Transaction } from 'prosemirror-state';

export function isEmptyParagraph(node: PMNode | null | undefined): boolean {
  return !!node && node.type.name === 'paragraph' && node.content.size === 0;
}

/** A callout whose only child is one empty paragraph. */
export function isEmptyCallout(node: PMNode): boolean {
  return node.type.name === 'callout' && node.childCount === 1 && isEmptyParagraph(node.firstChild);
}

/** A details body that holds at most one empty paragraph. */
export function isEmptyDetailsBody(node: PMNode | null | undefined): boolean {
  if (!node) return true;
  if (node.childCount === 0) return true;
  return node.childCount === 1 && isEmptyParagraph(node.firstChild);
}

/**
 * Remove a whole block from its parent, leaving a legal empty paragraph when
 * the parent requires at least one block (doc / table cell / callout / etc.).
 */
function deleteBlockAt(
  state: EditorState,
  depth: number,
  blockPos: number,
  block: PMNode,
): Transaction {
  const { $from } = state.selection;
  const schema: Schema = state.schema;
  const parent = $from.node(depth - 1);
  const tr = state.tr;
  if (parent.childCount === 1) {
    tr.replaceWith(blockPos, blockPos + block.nodeSize, schema.nodes.paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, blockPos + 1));
    return tr;
  }
  tr.delete(blockPos, blockPos + block.nodeSize);
  const anchor = Math.max(0, Math.min(blockPos, tr.doc.content.size));
  tr.setSelection(Selection.near(tr.doc.resolve(anchor), blockPos > 0 ? -1 : 1));
  return tr;
}

function backspaceInDetails(
  state: EditorState,
  $from: EditorState['selection']['$from'],
  detailsDepth: number,
  details: PMNode,
): Transaction {
  const schema = state.schema;
  const detailsPos = $from.before(detailsDepth);
  const summary = details.firstChild;
  const content = details.childCount > 1 ? details.child(1) : null;
  const summaryEmpty = !summary || summary.content.size === 0;
  const bodyEmpty = isEmptyDetailsBody(content);
  const bodyBlocks: PMNode[] = [];
  content?.forEach((child) => bodyBlocks.push(child));

  if (summaryEmpty && bodyEmpty) {
    return deleteBlockAt(state, detailsDepth, detailsPos, details);
  }

  const replacement: PMNode[] = [];
  // A non-empty summary becomes a normal paragraph, keeping inline marks.
  if (!summaryEmpty && summary) {
    replacement.push(schema.nodes.paragraph.create(null, summary.content));
  }
  replacement.push(...bodyBlocks);
  if (replacement.length === 0) replacement.push(schema.nodes.paragraph.create());

  const tr = state.tr.replaceWith(detailsPos, detailsPos + details.nodeSize, replacement);
  tr.setSelection(
    Selection.near(tr.doc.resolve(Math.min(detailsPos, tr.doc.content.size)), 1),
  );
  return tr;
}

/**
 * Backspace for Docmost toggle/callout blocks. Returns `null` for every other
 * context so ordinary editing keeps ProseMirror's default behavior.
 */
export function backspaceInDocmostBlock(state: EditorState): Transaction | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;

  // Cursor at the very start of a toggle summary: unwrap or drop the toggle.
  if ($from.parent.type.name === 'details_summary' && $from.parentOffset === 0) {
    const detailsDepth = $from.depth - 1;
    const details = $from.node(detailsDepth);
    if (details.type.name === 'details') {
      return backspaceInDetails(state, $from, detailsDepth, details);
    }
  }

  // Callout: empty card deletes wholesale; start of the first block lifts the
  // wrapper while keeping every content block.
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    const node = $from.node(depth);
    if (node.type.name !== 'callout') continue;
    const calloutPos = $from.before(depth);
    if (isEmptyCallout(node)) {
      return deleteBlockAt(state, depth, calloutPos, node);
    }
    const childIndex = $from.index(depth);
    if (childIndex === 0 && $from.parentOffset === 0) {
      const tr = state.tr.replaceWith(calloutPos, calloutPos + node.nodeSize, node.content);
      tr.setSelection(
        Selection.near(tr.doc.resolve(Math.min(calloutPos, tr.doc.content.size)), 1),
      );
      return tr;
    }
    return null;
  }
  return null;
}

/**
 * Enter inside a callout's trailing empty paragraph exits to a fresh paragraph
 * after the callout (matching Docmost). Returns `null` elsewhere.
 */
export function exitCalloutOnEnter(state: EditorState): Transaction | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  if ($from.parent.type.name !== 'paragraph' || $from.parent.content.size !== 0) return null;

  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    const node = $from.node(depth);
    if (node.type.name !== 'callout') continue;
    if ($from.depth !== depth + 1) return null;
    const childIndex = $from.index(depth);
    if (childIndex !== node.childCount - 1) return null;

    const calloutPos = $from.before(depth);
    const calloutEnd = calloutPos + node.nodeSize;
    const tr = state.tr;
    if (node.childCount > 1) {
      tr.delete($from.before($from.depth), $from.after($from.depth));
    }
    const insertAt = tr.mapping.map(calloutEnd);
    tr.insert(insertAt, state.schema.nodes.paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, insertAt + 1));
    return tr;
  }
  return null;
}
