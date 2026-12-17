/**
 * Block conversions used by the Markdown input rules and the `/` slash menu
 * (N95).
 *
 * Both features start from an otherwise-empty paragraph: the input rules fire
 * while the user types a Markdown trigger at the start of a line, and the slash
 * menu fires when the user picks an item from a menu they opened with `/`. In
 * both cases the block holds nothing but the trigger text, so "converting" means
 * deleting that text and re-shaping the now-empty paragraph into a heading,
 * quote, list, code block, table or rule — all in a single transaction so one
 * undo reverts the whole thing.
 *
 * Everything here is a pure function returning a `Transaction` (or `null`); it
 * never dispatches, so it is directly unit-testable.
 */
import { Fragment, type Node as PMNode, type Schema } from 'prosemirror-model';
import { NodeSelection, TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import { hasNonTextInline } from './commands/block';
import {
  DEFAULT_MATH_BLOCK_SOURCE,
  DEFAULT_MATH_INLINE_SOURCE,
} from './mathCompletion';
import { requestMathEditor } from './mathEditorOpen';
import { markStructuralMotion, type StructuralMotionKind } from './motionMeta';

/** The block targets an input rule or slash-menu entry can produce. */
export type BlockTarget =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'quote'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'code'
  | 'callout'
  | 'details'
  | 'math-block'
  | 'math-inline'
  | 'table'
  | 'hr';

/** Heading level for the heading targets. */
const HEADING_LEVEL: Record<'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6', number> = {
  h1: 1,
  h2: 2,
  h3: 3,
  h4: 4,
  h5: 5,
  h6: 6,
};

/** A rows×cols table whose first row is a header row (mirrors `insertTable`). */
function createTable(schema: Schema, rows = 3, cols = 3): PMNode {
  const rowNodes: PMNode[] = [];
  for (let r = 0; r < rows; r += 1) {
    const cells: PMNode[] = [];
    for (let c = 0; c < cols; c += 1) {
      const cellType = r === 0 ? schema.nodes.table_header : schema.nodes.table_cell;
      cells.push(cellType.create(null, schema.nodes.paragraph.create()));
    }
    rowNodes.push(schema.nodes.table_row.create(null, cells));
  }
  return schema.nodes.table.create(null, rowNodes);
}

/**
 * Park the caret in the first empty textblock at or after `fromPos`.
 *
 * After a conversion the editable target may be nested (a heading itself, the
 * paragraph inside a list item, the first table cell, the paragraph after a
 * horizontal rule), so rather than hard-code an offset we scan the freshly
 * built document for the first empty textblock.
 */
function caretIntoFirstEmptyTextblock(tr: Transaction, fromPos: number): void {
  let target = -1;
  tr.doc.nodesBetween(fromPos, tr.doc.content.size, (node, pos) => {
    if (target > -1) return false;
    if (node.isTextblock && node.content.size === 0) {
      target = pos + 1;
      return false;
    }
    return true;
  });
  if (target > -1) {
    tr.setSelection(TextSelection.near(tr.doc.resolve(target)));
  }
}

/**
 * Replace the empty paragraph at `paraPos` with the node shape `target` needs.
 *
 * `tr` must already hold an empty paragraph at `paraPos` (its content removed).
 * The same transaction is returned for chaining; `null` means the node there is
 * not a paragraph (a defensive guard, never hit by the callers).
 */
function shapeEmptyParagraph(
  tr: Transaction,
  paraPos: number,
  target: BlockTarget,
  schema: Schema,
): Transaction | null {
  const para = tr.doc.nodeAt(paraPos);
  // Paragraphs are the normal source; an existing heading can also be
  // re-shaped (e.g. an H2 switched to H1, a list or a quote from `/`).
  if (
    !para ||
    (para.type !== schema.nodes.paragraph && para.type !== schema.nodes.heading)
  ) {
    return null;
  }
  const end = paraPos + para.nodeSize;
  const freshParagraph = (): PMNode => schema.nodes.paragraph.create();
  let caretFrom = paraPos;

  switch (target) {
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
      tr.setBlockType(paraPos, end, schema.nodes.heading, { level: HEADING_LEVEL[target] });
      break;
    case 'quote': {
      // Consecutive quotes merge: typing `> ` directly below an existing
      // blockquote appends the new empty paragraph inside that quote instead
      // of creating a second adjacent quote.
      const $inside = tr.doc.resolve(Math.min(tr.doc.content.size, paraPos + 1));
      const depth = $inside.depth;
      const parent = depth >= 1 ? $inside.node(depth - 1) : null;
      const index = depth >= 1 ? $inside.index(depth - 1) : 0;
      const previous = parent && index > 0 ? parent.child(index - 1) : null;
      if (previous && previous.type === schema.nodes.blockquote) {
        const prevPos = paraPos - previous.nodeSize;
        const merged = schema.nodes.blockquote.create(
          previous.attrs,
          previous.content.append(Fragment.from(freshParagraph())),
        );
        tr.replaceWith(prevPos, end, merged);
        caretFrom = prevPos;
      } else {
        tr.replaceWith(
          paraPos,
          end,
          schema.nodes.blockquote.create(null, freshParagraph()),
        );
      }
      break;
    }
    case 'bullet':
      tr.replaceWith(
        paraPos,
        end,
        schema.nodes.bullet_list.create(
          null,
          schema.nodes.list_item.create(null, freshParagraph()),
        ),
      );
      break;
    case 'ordered':
      tr.replaceWith(
        paraPos,
        end,
        schema.nodes.ordered_list.create(
          { start: 1 },
          schema.nodes.list_item.create(null, freshParagraph()),
        ),
      );
      break;
    case 'task':
      tr.replaceWith(
        paraPos,
        end,
        schema.nodes.task_list.create(
          null,
          schema.nodes.task_item.create({ checked: false }, freshParagraph()),
        ),
      );
      break;
    case 'code':
      if (hasNonTextInline(para)) {
        // Keep an attachment/image/math-bearing paragraph intact and put the
        // new code block after it instead of dropping the inline atoms.
        tr.insert(end, schema.nodes.code_block.create());
      } else {
        tr.setBlockType(paraPos, end, schema.nodes.code_block, {});
      }
      break;
    case 'callout':
      tr.replaceWith(
        paraPos,
        end,
        schema.nodes.callout.create({ type: 'info' }, freshParagraph()),
      );
      break;
    case 'details':
      tr.replaceWith(
        paraPos,
        end,
        schema.nodes.details.create({ open: true }, [
          schema.nodes.details_summary.create(),
          schema.nodes.details_content.create(null, freshParagraph()),
        ]),
      );
      break;
    case 'math-block':
      tr.replaceWith(
        paraPos,
        end,
        schema.nodes.math_block.create({ source: DEFAULT_MATH_BLOCK_SOURCE }),
      );
      tr.setSelection(NodeSelection.create(tr.doc, paraPos));
      requestMathEditor(tr, paraPos);
      break;
    case 'math-inline':
      tr.replaceWith(
        paraPos,
        end,
        schema.nodes.paragraph.create(null, [
          schema.nodes.math_inline.create({ source: DEFAULT_MATH_INLINE_SOURCE }),
        ]),
      );
      tr.setSelection(NodeSelection.create(tr.doc, paraPos + 1));
      requestMathEditor(tr, paraPos + 1);
      break;
    case 'table':
      tr.replaceWith(paraPos, end, [createTable(schema), freshParagraph()]);
      break;
    case 'hr':
      tr.replaceWith(paraPos, end, [schema.nodes.hr.create(), freshParagraph()]);
      break;
    default:
      return null;
  }

  caretIntoFirstEmptyTextblock(tr, caretFrom);
  return tr;
}

/**
 * Build a single transaction that deletes `[deleteFrom, deleteTo)` and reshapes
 * the paragraph it leaves behind into `target`.
 *
 * Both callers guarantee the paragraph holds nothing beyond the trigger, so the
 * deletion empties it. Returns `null` when the block is not a paragraph or the
 * range is not the paragraph's whole content — in which case nothing should
 * happen.
 */
export function buildBlockTransform(
  state: EditorState,
  deleteFrom: number,
  deleteTo: number,
  target: BlockTarget,
  schema: Schema = state.schema,
): Transaction | null {
  const $from = state.doc.resolve(deleteFrom);
  const parent = $from.parent;
  if (
    !parent.isTextblock ||
    (parent.type !== schema.nodes.paragraph && parent.type !== schema.nodes.heading)
  ) {
    return null;
  }
  // The deletion must consume the block's entire content, so the paragraph we
  // reshape is empty (otherwise we would silently drop real text).
  if (deleteFrom !== $from.start() || deleteTo !== $from.start() + parent.content.size) {
    return null;
  }
  if (target === 'code' && hasNonTextInline(parent)) {
    // Never reshape an attachment/image/math-bearing paragraph into a code
    // block in place: keep the original block and insert the code block after
    // it, with the caret inside.
    const insertPos = $from.after($from.depth);
    const tr = state.tr.insert(insertPos, schema.nodes.code_block.create());
    tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + 1), 1));
    return tr;
  }
  const tr = state.tr.delete(deleteFrom, deleteTo);
  const reshaped = shapeEmptyParagraph(tr, deleteFrom - 1, target, schema);
  if (reshaped) {
    const motion = motionKindForTarget(target);
    if (motion) markStructuralMotion(reshaped, motion);
  }
  return reshaped;
}

/** Structural motion for the slash-menu block targets that animate. */
function motionKindForTarget(target: BlockTarget): StructuralMotionKind | null {
  if (target === 'h1' || target === 'h2' || target === 'h3' || target === 'h4' || target === 'h5' || target === 'h6') {
    return 'heading';
  }
  if (target === 'bullet' || target === 'ordered' || target === 'task') return 'list';
  return null;
}
