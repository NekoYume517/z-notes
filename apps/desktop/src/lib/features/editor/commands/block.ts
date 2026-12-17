/**
 * Block-structure commands for the Z-Notes editor (N13).
 *
 * Heading / paragraph / blockquote / code-block toggles plus `hr` and `table`
 * insertion. Everything is a pure ProseMirror `Command` so it can be unit
 * tested against a `prosemirror-state` transaction without a DOM.
 */
import { setBlockType, wrapIn } from 'prosemirror-commands';
import type { Node as PMNode, Schema } from 'prosemirror-model';
import { TextSelection, type Command } from 'prosemirror-state';

/** Turn the current block into a heading of the given level (1–6). */
export function setHeading(schema: Schema, level: number): Command {
  const asHeading = setBlockType(schema.nodes.heading, { level });
  const asParagraph = setBlockType(schema.nodes.paragraph);
  return (state, dispatch, view) => {
    const { $from } = state.selection;
    // Clicking the heading level the caret already sits in toggles it back to
    // a normal paragraph (same behaviour as bold/italic and the H1–H3 buttons).
    if ($from.parent.type === schema.nodes.heading && $from.parent.attrs.level === level) {
      return asParagraph(state, dispatch, view);
    }
    return asHeading(state, dispatch, view);
  };
}

export function setParagraph(schema: Schema): Command {
  return setBlockType(schema.nodes.paragraph);
}

export function toggleBlockquote(schema: Schema): Command {
  return wrapIn(schema.nodes.blockquote);
}

/** Toggle the current block between a code block and a paragraph. */
export function toggleCodeBlock(schema: Schema): Command {
  return (state, dispatch) => {
    const { $from } = state.selection;
    if ($from.parent.type === schema.nodes.code_block) {
      return setBlockType(schema.nodes.paragraph)(state, dispatch);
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
