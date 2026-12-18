/**
 * Block-level operations on top-level document blocks.
 *
 * These power the block gutter handle, its menu and the Alt+ArrowUp/Down
 * shortcuts. Every builder is pure: it takes an `EditorState` plus the
 * document position of a block and returns a single `Transaction` (or `null`
 * when the operation does not apply), so one undo reverts the whole change.
 * All functions are unit-tested without a DOM; `Editor.tsx` only dispatches
 * the returned transactions.
 */
import type { Node as PMNode, Schema } from 'prosemirror-model';
import {
  TextSelection,
  type Command,
  type EditorState,
  type Transaction,
} from 'prosemirror-state';

import { hasNonTextInline } from './commands/block';
import { markStructuralMotion } from './motionMeta';

/** A top-level block (a direct child of the document). */
export interface TopBlock {
  /** Position immediately before the block node. */
  pos: number;
  /** End position (`pos + node.nodeSize`). */
  end: number;
  /** Index among the document's top-level children. */
  index: number;
  node: PMNode;
}

/** Kinds the block menu can convert a block into. */
export type BlockConvertTarget =
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'quote'
  | 'code'
  | 'callout'
  | 'details';

/** Locate the top-level block containing `pos`. */
export function topBlockAt(doc: PMNode, pos: number): TopBlock | null {
  if (doc.childCount === 0) return null;
  const limit = doc.content.size;
  const target = Math.max(0, Math.min(limit, Math.trunc(pos)));
  let offset = 0;
  for (let index = 0; index < doc.childCount; index += 1) {
    const node = doc.child(index);
    const start = offset;
    const end = start + node.nodeSize;
    if (target < end || index === doc.childCount - 1) {
      return { pos: start, end, index, node };
    }
    offset += node.nodeSize;
  }
  return null;
}

/** Locate the top-level block containing the current selection start. */
export function topBlockAtSelection(state: EditorState): TopBlock | null {
  return topBlockAt(state.doc, state.selection.from);
}

/** Locate the top-level block by index, or null when out of range. */
export function topBlockByIndex(doc: PMNode, index: number): TopBlock | null {
  if (index < 0 || index >= doc.childCount) return null;
  let offset = 0;
  for (let i = 0; i < index; i += 1) offset += doc.child(i).nodeSize;
  const node = doc.child(index);
  const pos = offset;
  return { pos, end: pos + node.nodeSize, index, node };
}

/** A textblock position at the start of the block starting at `blockPos`. */
function firstTextblockPos(tr: Transaction, blockPos: number): number {
  let found = blockPos + 1;
  tr.doc.nodesBetween(blockPos, tr.doc.content.size, (node, pos) => {
    if (pos < blockPos) return true;
    if (node.isTextblock) {
      found = pos + 1;
      return false;
    }
    return true;
  });
  return Math.max(0, Math.min(tr.doc.content.size, found));
}

function setCaretInto(tr: Transaction, blockPos: number): void {
  const pos = firstTextblockPos(tr, blockPos);
  try {
    tr.setSelection(TextSelection.near(tr.doc.resolve(pos), 1));
  } catch {
    // Keep the existing selection when the position is not resolvable.
  }
}

/**
 * Move the top-level block at `pos` one sibling up or down.
 *
 * The block is removed and reinserted before its previous sibling (up) or
 * after its next sibling (down). A selection that was inside the moved block
 * follows it; other selections map through the edit.
 */
export function moveBlock(state: EditorState, pos: number, direction: -1 | 1): Transaction | null {
  const block = topBlockAt(state.doc, pos);
  if (!block) return null;
  const targetIndex = block.index + direction;
  if (targetIndex < 0 || targetIndex >= state.doc.childCount) return null;
  const target = topBlockByIndex(state.doc, targetIndex);
  if (!target) return null;
  return moveBlockTo(state, block.pos, target.pos, direction < 0);
}

/**
 * Move the block at `fromPos` before or after the target block at `targetPos`.
 * Dropping a block onto itself or onto its own range is ignored.
 */
export function moveBlockTo(
  state: EditorState,
  fromPos: number,
  targetPos: number,
  before: boolean,
): Transaction | null {
  const source = topBlockAt(state.doc, fromPos);
  const target = topBlockAt(state.doc, targetPos);
  if (!source || !target) return null;
  if (source.pos === target.pos) return null;
  if (source.pos <= target.pos && target.pos < source.end) return null;
  if (target.pos <= source.pos && source.pos < target.end) return null;

  const insertAtOriginal = before ? target.pos : target.end;
  const tr = state.tr.delete(source.pos, source.end);
  const insertAt = insertAtOriginal >= source.end
    ? insertAtOriginal - source.node.nodeSize
    : insertAtOriginal;
  if (insertAt < 0 || insertAt > tr.doc.content.size) return null;
  tr.insert(insertAt, source.node);

  // Keep a selection that lived inside the moved block attached to it.
  const selFrom = state.selection.from;
  const selTo = state.selection.to;
  if (selFrom >= source.pos && selTo <= source.end) {
    const offsetFrom = selFrom - source.pos;
    const offsetTo = selTo - source.pos;
    const from = Math.min(insertAt + source.node.nodeSize, insertAt + offsetFrom);
    const to = Math.min(insertAt + source.node.nodeSize, insertAt + offsetTo);
    tr.setSelection(TextSelection.between(tr.doc.resolve(from), tr.doc.resolve(to)));
  } else {
    const mapped = tr.mapping.map(state.selection.from, -1);
    tr.setSelection(TextSelection.near(tr.doc.resolve(mapped), 1));
  }
  // Block reordering (gutter drag drop, Alt+Arrow, block menu) gets a short
  // WAAPI FLIP in the editor: the moved block glides from its last position
  // (including any drag-lift transform) and the siblings slide to make room.
  markStructuralMotion(tr, 'move');
  return tr;
}

/** Delete a top-level block; keeps a valid document when it is the only child. */
export function deleteBlockAt(state: EditorState, pos: number): Transaction | null {
  const block = topBlockAt(state.doc, pos);
  if (!block) return null;
  const tr = state.tr;
  if (state.doc.childCount === 1) {
    tr.replaceWith(block.pos, block.end, state.schema.nodes.paragraph.create());
    setCaretInto(tr, block.pos);
    return tr;
  }
  tr.delete(block.pos, block.end);
  const resolvePos = state.doc.resolve(Math.max(0, block.pos));
  const parent = resolvePos.parent;
  const index = Math.min(block.index, parent.childCount - 1);
  let caret = state.doc.content.size;
  if (index >= 0 && index < parent.childCount) {
    let offset = 0;
    for (let i = 0; i < index; i += 1) offset += parent.child(i).nodeSize;
    caret = 1 + offset;
  }
  try {
    tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(caret, tr.doc.content.size)), -1));
  } catch {
    // Leave selection to the mapping when resolution fails.
  }
  return tr;
}

/** Duplicate a top-level block directly below itself. */
export function duplicateBlockAt(state: EditorState, pos: number): Transaction | null {
  const block = topBlockAt(state.doc, pos);
  if (!block) return null;
  const tr = state.tr.insert(block.end, block.node);
  setCaretInto(tr, block.end);
  return tr;
}

/** Insert an empty paragraph before or after the block at `pos`. */
export function insertParagraphAt(
  state: EditorState,
  pos: number,
  where: 'before' | 'after',
): Transaction | null {
  const block = topBlockAt(state.doc, pos);
  if (!block) return null;
  const at = where === 'before' ? block.pos : block.end;
  const tr = state.tr.insert(at, state.schema.nodes.paragraph.create());
  setCaretInto(tr, at);
  return tr;
}

/* -------------------------------------------------------------------------- */
/* Block conversion                                                            */
/* -------------------------------------------------------------------------- */

function textblockToParagraph(node: PMNode, schema: Schema): PMNode {
  if (node.type === schema.nodes.paragraph) return node;
  const align = node.attrs.align ?? null;
  return schema.nodes.paragraph.create({ align }, node.content, node.marks);
}

function textblockToHeading(node: PMNode, schema: Schema, level: number): PMNode {
  return schema.nodes.heading.create(
    { level, align: node.attrs.align ?? null },
    node.content,
    node.marks,
  );
}

/**
 * Flatten a container block into plain paragraph blocks, preserving inline
 * content and marks. Returns `null` when a child cannot be represented as a
 * textblock (for example a table).
 */
function flattenToParagraphs(node: PMNode, schema: Schema): PMNode[] | null {
  const name = node.type.name;
  if (name === 'paragraph' || name === 'heading') return [textblockToParagraph(node, schema)];
  if (name === 'code_block') {
    const text = node.textContent;
    return [schema.nodes.paragraph.create(null, text.length > 0 ? schema.text(text) : null)];
  }
  if (name === 'bullet_list' || name === 'ordered_list') {
    const out: PMNode[] = [];
    node.forEach((item) => {
      item.forEach((child) => {
        const flattened = flattenToParagraphs(child, schema);
        if (!flattened) return;
        out.push(...flattened);
      });
    });
    return out.length > 0 ? out : null;
  }
  if (name === 'task_list') {
    const out: PMNode[] = [];
    node.forEach((item) => {
      item.forEach((child) => {
        const flattened = flattenToParagraphs(child, schema);
        if (!flattened) return;
        out.push(...flattened);
      });
    });
    return out.length > 0 ? out : null;
  }
  if (name === 'blockquote' || name === 'callout') {
    const out: PMNode[] = [];
    node.forEach((child) => {
      const flattened = flattenToParagraphs(child, schema);
      if (!flattened) return;
      out.push(...flattened);
    });
    return out.length > 0 ? out : null;
  }
  if (name === 'details') {
    const out: PMNode[] = [];
    node.forEach((child) => {
      if (child.type.name === 'details_summary') {
        out.push(schema.nodes.paragraph.create(null, child.content));
        return;
      }
      if (child.type.name === 'details_content') {
        child.forEach((inner) => {
          const flattened = flattenToParagraphs(inner, schema);
          if (flattened) out.push(...flattened);
        });
      }
    });
    return out.length > 0 ? out : null;
  }
  return null;
}

function listItemType(schema: Schema, kind: 'bullet' | 'ordered' | 'task') {
  return kind === 'task' ? schema.nodes.task_item : schema.nodes.list_item;
}

function listType(schema: Schema, kind: 'bullet' | 'ordered' | 'task') {
  if (kind === 'task') return schema.nodes.task_list;
  return kind === 'ordered' ? schema.nodes.ordered_list : schema.nodes.bullet_list;
}

function makeList(schema: Schema, kind: 'bullet' | 'ordered' | 'task', items: PMNode[]): PMNode {
  const itemType = listItemType(schema, kind);
  const attrs =
    kind === 'ordered'
      ? { start: 1, delimiter: '.' }
      : kind === 'bullet'
        ? { marker: '-' }
        : null;
  return listType(schema, kind).create(
    attrs,
    items.map((child) => {
      if (child.type === itemType) return child;
      if (child.type.name === 'list_item' || child.type.name === 'task_item') {
        const blocks: PMNode[] = [];
        child.forEach((block) => blocks.push(block));
        return itemType.create(
          kind === 'task' ? { checked: child.attrs.checked === true } : null,
          blocks,
        );
      }
      // Any other block becomes a single-item list entry with a leading
      // paragraph (both item types require `paragraph block*`).
      const blocks = flattenToParagraphs(child, schema);
      const content =
        blocks && blocks.length > 0
          ? blocks
          : [schema.nodes.paragraph.create(null, child.isTextblock ? child.content : null)];
      return itemType.create(kind === 'task' ? { checked: false } : null, content);
    }),
  );
}

function convertToList(
  state: EditorState,
  block: TopBlock,
  kind: 'bullet' | 'ordered' | 'task',
): Transaction | null {
  const schema = state.schema;
  const name = block.node.type.name;
  if (name === 'bullet_list' || name === 'ordered_list' || name === 'task_list') {
    const items: PMNode[] = [];
    block.node.forEach((item) => items.push(item));
    if (items.length === 0) return null;
    const next = makeList(schema, kind, items);
    const tr = state.tr.replaceWith(block.pos, block.end, next);
    setCaretInto(tr, block.pos);
    return tr;
  }
  if (name === 'paragraph' || name === 'heading' || name === 'code_block') {
    const paragraph = textblockToParagraph(block.node, schema);
    const itemType = listItemType(schema, kind);
    const item = itemType.create(kind === 'task' ? { checked: false } : null, [paragraph]);
    const list = listType(schema, kind).create(
      kind === 'ordered' ? { start: 1, delimiter: '.' } : kind === 'bullet' ? { marker: '-' } : null,
      [item],
    );
    const tr = state.tr.replaceWith(block.pos, block.end, list);
    setCaretInto(tr, block.pos);
    return tr;
  }
  const converted = flattenToParagraphs(block.node, schema);
  if (!converted) return null;
  const list = makeList(schema, kind, converted);
  const tr = state.tr.replaceWith(block.pos, block.end, list);
  setCaretInto(tr, block.pos);
  return tr;
}

/**
 * Convert the top-level block at `pos` into `target`, preserving inline
 * content/marks where the target can hold them. Returns a single transaction.
 */
export function convertBlockAt(
  state: EditorState,
  pos: number,
  target: BlockConvertTarget,
): Transaction | null {
  const block = topBlockAt(state.doc, pos);
  if (!block) return null;
  const schema = state.schema;
  const name = block.node.type.name;

  if (target === 'paragraph') {
    if (name === 'paragraph') return null;
    const blocks = flattenToParagraphs(block.node, schema);
    if (!blocks) return null;
    const tr = state.tr.replaceWith(block.pos, block.end, blocks);
    setCaretInto(tr, block.pos);
    return tr;
  }

  if (/^h[1-6]$/.test(target)) {
    const level = Number(target.slice(1));
    if (name === 'heading' && Number(block.node.attrs.level) === level) return null;
    if (name === 'paragraph' || name === 'heading') {
      const heading = textblockToHeading(block.node, schema, level);
      const tr = state.tr.replaceWith(block.pos, block.end, heading);
      setCaretInto(tr, block.pos);
      return tr;
    }
    const blocks = flattenToParagraphs(block.node, schema);
    if (!blocks || blocks.length === 0) return null;
    blocks[0] = textblockToHeading(blocks[0], schema, level);
    const tr = state.tr.replaceWith(block.pos, block.end, blocks);
    setCaretInto(tr, block.pos);
    return tr;
  }

  if (target === 'bullet' || target === 'ordered' || target === 'task') {
    return convertToList(state, block, target);
  }

  if (target === 'quote') {
    if (name === 'blockquote') {
      const children: PMNode[] = [];
      block.node.forEach((child) => children.push(child));
      if (children.length === 0) return null;
      const tr = state.tr.replaceWith(block.pos, block.end, children);
      setCaretInto(tr, block.pos);
      return tr;
    }
    const tr = state.tr.replaceWith(
      block.pos,
      block.end,
      schema.nodes.blockquote.create(null, block.node),
    );
    setCaretInto(tr, block.pos);
    return tr;
  }

  if (target === 'code') {
    if (name === 'code_block') return null;
    if ((name === 'paragraph' || name === 'heading') && hasNonTextInline(block.node)) {
      // Like the code toggle: keep attachment/image-bearing paragraphs intact.
      const tr = state.tr.insert(block.end, schema.nodes.code_block.create());
      setCaretInto(tr, block.end);
      return tr;
    }
    const text = block.node.textContent;
    const code = schema.nodes.code_block.create(
      { params: '', fence: '```' },
      text.length > 0 ? schema.text(text) : null,
    );
    const tr = state.tr.replaceWith(block.pos, block.end, code);
    setCaretInto(tr, block.pos);
    return tr;
  }

  if (target === 'callout') {
    if (name === 'callout') return null;
    const tr = state.tr.replaceWith(
      block.pos,
      block.end,
      schema.nodes.callout.create({ type: 'info' }, block.node),
    );
    setCaretInto(tr, block.pos);
    return tr;
  }

  if (target === 'details') {
    if (name === 'details') return null;
    const details = schema.nodes.details.create({ open: true }, [
      schema.nodes.details_summary.create(),
      schema.nodes.details_content.create(null, block.node),
    ]);
    const tr = state.tr.replaceWith(block.pos, block.end, details);
    setCaretInto(tr, block.pos);
    return tr;
  }

  return null;
}

/** Alt+ArrowUp: move the current top-level block one sibling up. */
export function moveBlockUp(): Command {
  return (state, dispatch) => {
    const block = topBlockAtSelection(state);
    if (!block) return false;
    const tr = moveBlock(state, block.pos, -1);
    if (!tr) return false;
    if (dispatch) dispatch(tr.scrollIntoView());
    return true;
  };
}

/** Alt+ArrowDown: move the current top-level block one sibling down. */
export function moveBlockDown(): Command {
  return (state, dispatch) => {
    const block = topBlockAtSelection(state);
    if (!block) return false;
    const tr = moveBlock(state, block.pos, 1);
    if (!tr) return false;
    if (dispatch) dispatch(tr.scrollIntoView());
    return true;
  };
}
