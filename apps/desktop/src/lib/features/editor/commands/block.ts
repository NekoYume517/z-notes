/**
 * Block-structure commands for the Z-Notes editor (N13).
 *
 * Heading / paragraph / blockquote / code-block toggles plus `hr` and `table`
 * insertion. Everything is a pure ProseMirror `Command` so it can be unit
 * tested against a `prosemirror-state` transaction without a DOM.
 */
import { setBlockType, wrapIn } from 'prosemirror-commands';
import type { Node as PMNode, Schema } from 'prosemirror-model';
import type { Command } from 'prosemirror-state';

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
