/**
 * Block-structure commands for the Z-Notes editor (N13).
 *
 * Heading / paragraph / blockquote / code-block toggles plus `hr` and `table`
 * insertion. Everything is a pure ProseMirror `Command` so it can be unit
 * tested against a `prosemirror-state` transaction without a DOM.
 */
import { setBlockType, wrapIn } from 'prosemirror-commands';
import type { Node as PMNode, Schema } from 'prosemirror-model';
import { NodeSelection, TextSelection, type Command } from 'prosemirror-state';
import {
  DEFAULT_MATH_BLOCK_SOURCE,
  DEFAULT_MATH_INLINE_SOURCE,
} from '../mathCompletion';
import { requestMathEditor } from '../mathEditorOpen';
import { withMotionKind } from '../motionMeta';

/** Turn the current block into a heading of the given level (1–6). */
export function setHeading(schema: Schema, level: number): Command {
  const command: Command = (state, dispatch, view) => {
    const { $from } = state.selection;
    // Paragraph/heading alignment is kept when switching the block type.
    const align = $from.parent.attrs.align ?? null;
    const asHeading = setBlockType(schema.nodes.heading, { level, align });
    const asParagraph = setBlockType(schema.nodes.paragraph, { align });
    // Clicking the heading level the caret already sits in toggles it back to
    // a normal paragraph (same behaviour as bold/italic and the H1–H3 buttons).
    if ($from.parent.type === schema.nodes.heading && $from.parent.attrs.level === level) {
      return asParagraph(state, dispatch, view);
    }
    return asHeading(state, dispatch, view);
  };
  return withMotionKind(command, 'heading');
}

export function setParagraph(schema: Schema): Command {
  return (state, dispatch, view) => {
    const { $from } = state.selection;
    const align = $from.parent.attrs.align ?? null;
    return setBlockType(schema.nodes.paragraph, { align })(state, dispatch, view);
  };
}

/** Find the innermost blockquote ancestor of the selection. */
function blockquoteAtSelection(
  state: Parameters<Command>[0],
  schema: Schema,
): { pos: number; node: PMNode; depth: number } | null {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth);
    if (node.type === schema.nodes.blockquote) {
      return { pos: $from.before(depth), node, depth };
    }
  }
  return null;
}

/**
 * Toggle a blockquote around the selection.
 *
 * A paragraph directly below an existing blockquote merges into that quote
 * (typing `> ` below a quote continues it instead of opening a second one).
 * Running the command inside a quote lifts the selected blocks back out.
 */
export function toggleBlockquote(schema: Schema): Command {
  return (state, dispatch, view) => {
    const existing = blockquoteAtSelection(state, schema);
    if (existing) {
      if (dispatch) {
        const { pos, node } = existing;
        const innerFrom = state.selection.from - pos - 1;
        const tr = state.tr.replaceWith(pos, pos + node.nodeSize, node.content);
        const target = Math.max(0, Math.min(tr.doc.content.size, pos + Math.max(0, innerFrom)));
        tr.setSelection(TextSelection.near(tr.doc.resolve(target), 1));
        dispatch(tr.scrollIntoView());
      }
      return true;
    }
    const { $from, $to } = state.selection;
    const range = $from.blockRange($to);
    if (!range) return false;
    if (range.startIndex > 0) {
      const previous = range.parent.child(range.startIndex - 1);
      if (previous.type === schema.nodes.blockquote) {
        if (dispatch) {
          const prevStart = range.start - previous.nodeSize;
          const slice = state.doc.slice(range.start, range.end).content;
          const merged = schema.nodes.blockquote.create(
            previous.attrs,
            previous.content.append(slice),
          );
          const tr = state.tr.replaceWith(prevStart, range.end, merged);
          const caret = prevStart + 1 + previous.content.size + 1;
          tr.setSelection(
            TextSelection.near(tr.doc.resolve(Math.min(tr.doc.content.size, caret)), 1),
          );
          dispatch(tr.scrollIntoView());
        }
        return true;
      }
    }
    return wrapIn(schema.nodes.blockquote)(state, dispatch, view);
  };
}

/**
 * Whether a textblock contains inline atoms (attachment cards, images, math,
 * hard breaks) that a `code_block` cannot hold (`content: text*`). Converting
 * such a block in place would silently discard those nodes.
 */
export function hasNonTextInline(node: PMNode): boolean {
  let atomic = false;
  node.forEach((child) => {
    if (!child.isText) atomic = true;
  });
  return atomic;
}

/**
 * Toggle the current block between a code block and a paragraph.
 *
 * A paragraph/heading holding attachments, images or math cannot be reshaped
 * into a `code_block` without losing those nodes, so when that happens the
 * original block is left intact and a fresh code block is inserted right after
 * it with the caret inside.
 */
export function toggleCodeBlock(schema: Schema): Command {
  return (state, dispatch) => {
    const { $from, $to } = state.selection;
    if ($from.parent.type === schema.nodes.code_block) {
      return setBlockType(schema.nodes.paragraph)(state, dispatch);
    }
    const range = $from.blockRange($to);
    let atomic = $from.parent.isTextblock && hasNonTextInline($from.parent);
    if (!atomic && range) {
      state.doc.nodesBetween(range.start, range.end, (node) => {
        if (node.isTextblock && hasNonTextInline(node)) {
          atomic = true;
          return false;
        }
        return true;
      });
    }
    if (atomic) {
      if (dispatch) {
        const insertPos = range ? range.end : $from.after($from.depth);
        const tr = state.tr.insert(insertPos, schema.nodes.code_block.create());
        tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + 1), 1));
        dispatch(tr.scrollIntoView());
      }
      return true;
    }
    return setBlockType(schema.nodes.code_block)(state, dispatch);
  };
}

/** The innermost callout ancestor of the current selection, if any. */
export function calloutAtSelection(
  state: Parameters<Command>[0],
  schema: Schema,
): { pos: number; node: PMNode } | null {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth);
    if (node.type === schema.nodes.callout) {
      return { pos: $from.before(depth), node };
    }
  }
  return null;
}

/**
 * Wrap the selected block(s) in a callout, or lift a callout the selection is
 * already inside (keeping its content). Mirrors `toggleBlockquote`'s toolbar
 * toggle semantics but also supports multi-block selections.
 */
export function toggleCallout(schema: Schema, type = 'info'): Command {
  return (state, dispatch) => {
    const existing = calloutAtSelection(state, schema);
    if (existing) {
      if (dispatch) {
        const { pos, node } = existing;
        const tr = state.tr.replaceWith(pos, pos + node.nodeSize, node.content);
        const clamp = (value: number): number =>
          Math.max(0, Math.min(tr.doc.content.size, value));
        const from = clamp(state.selection.from - 1);
        const to = clamp(state.selection.to - 1);
        tr.setSelection(
          TextSelection.between(tr.doc.resolve(Math.min(from, to)), tr.doc.resolve(Math.max(from, to))),
        );
        dispatch(tr.scrollIntoView());
      }
      return true;
    }

    const { $from, $to } = state.selection;
    const range = $from.blockRange($to);
    if (!range) return false;
    const callout = schema.nodes.callout.create({ type }, state.doc.slice(range.start, range.end).content);
    if (!range.parent.canReplaceWith(range.startIndex, range.endIndex, callout.type)) {
      return false;
    }
    if (dispatch) {
      const tr = state.tr.replaceWith(range.start, range.end, callout);
      tr.setSelection(
        TextSelection.near(
          tr.doc.resolve(Math.min(tr.doc.content.size, state.selection.from + 1)),
          1,
        ),
      );
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/** Change the type of the callout surrounding the selection. */
export function setCalloutType(schema: Schema, type: string): Command {
  return (state, dispatch) => {
    const found = calloutAtSelection(state, schema);
    if (!found) return false;
    if (dispatch) {
      dispatch(
        state.tr
          .setNodeMarkup(found.pos, undefined, { ...found.node.attrs, type })
          .scrollIntoView(),
      );
    }
    return true;
  };
}

/**
 * Insert a Docmost toggle/details block at the selection. Selected blocks move
 * into the body (`details_content`) and the caret lands in the empty summary so
 * the user can type the toggle title immediately.
 */
export function insertDetails(schema: Schema): Command {
  return (state, dispatch) => {
    const { $from, $to } = state.selection;
    const range = $from.blockRange($to);
    if (!range) return false;
    const selected = state.doc.slice(range.start, range.end).content;
    const body =
      selected.childCount > 0
        ? selected
        : schema.nodes.paragraph.create();
    const details = schema.nodes.details.create({ open: true }, [
      schema.nodes.details_summary.create(),
      schema.nodes.details_content.create(null, body),
    ]);
    if (!range.parent.canReplaceWith(range.startIndex, range.endIndex, details.type)) {
      return false;
    }
    if (dispatch) {
      const tr = state.tr.replaceWith(range.start, range.end, details);
      tr.setSelection(
        TextSelection.near(tr.doc.resolve(Math.min(tr.doc.content.size, range.start + 2)), 1),
      );
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/**
 * Insert a display LaTeX formula. On an empty paragraph the paragraph is
 * replaced; elsewhere a fresh math block is inserted after the current block.
 * The new node is selected (NodeSelection), which opens its live editor.
 */
export function insertMathBlock(
  schema: Schema,
  source = DEFAULT_MATH_BLOCK_SOURCE,
): Command {
  return (state, dispatch) => {
    const { selection } = state;
    const { $from } = selection;
    if ($from.parent.type === schema.nodes.code_block) return false;
    const node = schema.nodes.math_block.create({ source });
    if (dispatch) {
      const tr = state.tr;
      if (
        selection.empty &&
        $from.parent.type === schema.nodes.paragraph &&
        $from.parent.content.size === 0
      ) {
        const pos = $from.before($from.depth);
        tr.replaceWith(pos, pos + $from.parent.nodeSize, node);
        tr.setSelection(NodeSelection.create(tr.doc, pos));
        requestMathEditor(tr, pos);
      } else {
        const pos = $from.after($from.depth);
        tr.insert(pos, node);
        tr.setSelection(NodeSelection.create(tr.doc, pos));
        requestMathEditor(tr, pos);
      }
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/**
 * Insert an inline LaTeX formula. A non-empty single-block selection becomes
 * its LaTeX source; otherwise the default template is inserted at the caret.
 */
export function insertMathInline(
  schema: Schema,
  source = DEFAULT_MATH_INLINE_SOURCE,
): Command {
  return (state, dispatch) => {
    const { selection } = state;
    const { $from, $to } = selection;
    if ($from.parent.type === schema.nodes.code_block) return false;
    if (!$from.sameParent($to)) return false;
    const chosen =
      !selection.empty
        ? state.doc.textBetween(selection.from, selection.to, ' ').trim() ||
          DEFAULT_MATH_INLINE_SOURCE
        : source;
    const node = schema.nodes.math_inline.create({ source: chosen });
    if (dispatch) {
      let pos: number;
      const tr = state.tr;
      if (!selection.empty) {
        pos = selection.from;
        tr.replaceWith(selection.from, selection.to, node);
      } else {
        pos = selection.from;
        tr.insert(pos, node);
      }
      tr.setSelection(NodeSelection.create(tr.doc, pos));
      requestMathEditor(tr, pos);
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/** Toolbar formula action: selected text → inline formula, otherwise block. */
export function insertMath(schema: Schema): Command {
  return (state, dispatch, view) => {
    const { selection } = state;
    if (
      !selection.empty &&
      selection.$from.sameParent(selection.$to) &&
      selection.$from.parent.type !== schema.nodes.code_block
    ) {
      return insertMathInline(schema)(state, dispatch, view);
    }
    return insertMathBlock(schema)(state, dispatch, view);
  };
}

/** Insert a horizontal rule after the current block, keeping a trailing paragraph. */
export function insertHr(schema: Schema): Command {
  return (state, dispatch) => {
    const { $from } = state.selection;
    const insertPos = $from.after($from.depth);
    if (dispatch) {
      const tr = state.tr.insert(insertPos, schema.nodes.hr.create());
      tr.insert(insertPos + 1, schema.nodes.paragraph.create());
      dispatch(tr);
    }
    return true;
  };
}

/** Insert a rows×cols table (first row is a header row) after the current block. */
export function insertTable(schema: Schema, rows = 3, cols = 3): Command {
  return (state, dispatch) => {
    const { $from } = state.selection;
    const rowNodes: PMNode[] = [];
    for (let r = 0; r < rows; r += 1) {
      const cells: PMNode[] = [];
      for (let c = 0; c < cols; c += 1) {
        const cellType = r === 0 ? schema.nodes.table_header : schema.nodes.table_cell;
        cells.push(cellType.create(null, schema.nodes.paragraph.create()));
      }
      rowNodes.push(schema.nodes.table_row.create(null, cells));
    }
    const table = schema.nodes.table.create(null, rowNodes);
    const insertPos = $from.after($from.depth);
    if (dispatch) {
      const tr = state.tr.insert(insertPos, table);
      tr.insert(insertPos + table.nodeSize, schema.nodes.paragraph.create());
      dispatch(tr);
    }
    return true;
  };
}
