/**
 * Markdown text paste -> rich blocks.
 *
 * Pasting plain text that clearly carries Markdown block syntax (`# ` heading,
 * lists, quote, fence, table, rule, task marker, callout/toggle, math block,
 * image reference) parses it with the same Markdown pipeline the editor uses
 * for notes and inserts the resulting blocks as one undoable transaction.
 * Ordinary prose, URLs and single lines stay plain text.
 */
import type { Node as PMNode } from 'prosemirror-model';
import { TextSelection, type EditorState, type Transaction } from 'prosemirror-state';

import { markdownToEditorDoc } from './md/toEditor';
import { topBlockAt } from './blockOps';

/** Clear block-level Markdown signals (inline-only emphasis does not count). */
export function looksLikeMarkdownBlocks(text: string): boolean {
  if (text.trim().length === 0) return false;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blockLine = /^(?:#{1,6} |[-*+] |\d+[.)] |> |```|~~~|\|.*\||:::[\w-]+|<details[\s>]|\$\$|\[[ xX]?\] |---\s*$|\*\*\*\s*$)/;
  if (lines.some((line) => blockLine.test(line))) return true;
  if (/!\[[^\]]*\]\([^)]+\)/.test(text)) return true;
  return false;
}

/** Convert pasted Markdown text into editor blocks, or `null` when not Markdown. */
export function markdownBlocksFromText(text: string): PMNode[] | null {
  if (!looksLikeMarkdownBlocks(text)) return null;
  try {
    const converted = markdownToEditorDoc(text.replace(/\r\n?/g, '\n').trim());
    const blocks: PMNode[] = [];
    converted.doc.forEach((child) => blocks.push(child));
    const useful = blocks.filter(
      (block) => !(block.type.name === 'paragraph' && block.childCount === 0),
    );
    return useful.length > 0 ? blocks : null;
  } catch {
    return null;
  }
}

function firstTextblockPos(tr: Transaction, from: number): number {
  let found = -1;
  tr.doc.nodesBetween(from, tr.doc.content.size, (node, pos) => {
    if (found >= 0) return false;
    if (pos < from) return true;
    if (node.isTextblock) {
      found = pos + 1;
      return false;
    }
    return true;
  });
  if (found >= 0) return found;
  return Math.max(0, Math.min(tr.doc.content.size, from + 1));
}

/**
 * Insert parsed Markdown blocks at the selection in one transaction.
 *
 * An empty paragraph is replaced in place; otherwise the selected text is
 * removed and the blocks are inserted after the containing top-level block
 * (the caret lands in the first inserted textblock).
 */
export function insertMarkdownBlocks(
  state: EditorState,
  blocks: readonly PMNode[],
): Transaction | null {
  if (blocks.length === 0) return null;
  const selection = state.selection;
  const block = topBlockAt(state.doc, selection.from);
  if (!block) return null;
  const tr = state.tr;

  const isEmptyParagraph =
    block.node.type.name === 'paragraph' &&
    block.node.content.size === 0 &&
    selection.from >= block.pos &&
    selection.to <= block.end;
  if (isEmptyParagraph) {
    tr.replaceWith(block.pos, block.end, blocks as PMNode[]);
    const caret = firstTextblockPos(tr, block.pos);
    tr.setSelection(TextSelection.near(tr.doc.resolve(caret), 1));
    return tr;
  }

  if (!selection.empty) {
    tr.delete(selection.from, selection.to);
  }
  const insertAt = tr.mapping.map(block.end, -1);
  const clamped = Math.max(0, Math.min(insertAt, tr.doc.content.size));
  tr.insert(clamped, blocks as PMNode[]);
  const caret = firstTextblockPos(tr, clamped);
  tr.setSelection(TextSelection.near(tr.doc.resolve(caret), 1));
  return tr;
}
