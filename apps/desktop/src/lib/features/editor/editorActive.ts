/**
 * Active-mark snapshot helpers for the format toolbar, floating toolbar and
 * context menu. Pure reads over the current ProseMirror editor state.
 */
import { NodeSelection, type EditorState } from 'prosemirror-state';
import { editorSchema } from './schema';
import { isSelectionInLink } from './commands/marks';
import { indentBlock, outdentBlock, selectionInsideList } from './commands/indent';
import { alignmentStateAt } from './commands/align';
import { findTableContext } from './commands/table';

export function markActive(
  state: EditorState,
  name: 'strong' | 'em' | 'strike' | 'code',
): boolean {
  const selection = state.selection;
  const type = editorSchema.marks[name];
  if (selection.empty) {
    return type.isInSet(state.storedMarks ?? selection.$from.marks()) != null;
  }
  return state.doc.rangeHasMark(selection.from, selection.to, type);
}

function inNode(state: EditorState, name: string): boolean {
  const from = state.selection.$from;
  for (let depth = from.depth; depth > 0; depth -= 1) {
    if (from.node(depth).type === editorSchema.nodes[name]) return true;
  }
  return false;
}

function headingActive(state: EditorState, level: number): boolean {
  const from = state.selection.$from;
  return from.parent.type === editorSchema.nodes.heading && Number(from.parent.attrs.level) === level;
}

export function computeActiveState(state: EditorState): Record<string, boolean> {
  const selected =
    state.selection instanceof NodeSelection ? state.selection.node.type.name : '';
  const alignment = alignmentStateAt(state);
  const aligned = alignment.kind !== 'none';
  const table = findTableContext(state);
  return {
    bold: markActive(state, 'strong'),
    italic: markActive(state, 'em'),
    strike: markActive(state, 'strike'),
    code: markActive(state, 'code'),
    link: isSelectionInLink(state, editorSchema),
    paragraph: state.selection.$from.parent.type === editorSchema.nodes.paragraph,
    h1: headingActive(state, 1),
    h2: headingActive(state, 2),
    h3: headingActive(state, 3),
    h4: headingActive(state, 4),
    h5: headingActive(state, 5),
    h6: headingActive(state, 6),
    'table-header': table !== null && table.table.attrs.headerRow !== false,
    blockquote: inNode(state, 'blockquote'),
    callout: inNode(state, 'callout'),
    details: inNode(state, 'details'),
    math: selected === 'math_inline' || selected === 'math_block',
    bullet: inNode(state, 'bullet_list'),
    ordered: inNode(state, 'ordered_list'),
    task: inNode(state, 'task_list'),
    codeblock: inNode(state, 'code_block'),
    // Availability for the indent / outdent tools (dry-run the commands).
    inList: selectionInsideList(state, editorSchema),
    canIndent: indentBlock(editorSchema)(state),
    canOutdent: outdentBlock(editorSchema)(state),
    // Alignment: 3 body-text values + 2 independent axes for table cells.
    'in-table': table !== null,
    'can-align': aligned,
    'align-left': aligned && alignment.align === 'left',
    'align-center': aligned && alignment.align === 'center',
    'align-right': aligned && alignment.align === 'right',
    'valign-top': alignment.kind === 'table' && alignment.valign === 'top',
    'valign-middle': alignment.kind === 'table' && alignment.valign === 'middle',
    'valign-bottom': alignment.kind === 'table' && alignment.valign === 'bottom',
  };
}
