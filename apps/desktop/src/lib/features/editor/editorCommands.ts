/**
 * Command dispatch for the editor's own menus (context menu, floating
 * selection toolbar). The caller owns the ProseMirror view and focus/close
 * side effects; these helpers only translate ids into editor commands.
 */
import { undo, redo } from 'prosemirror-history';
import { selectAll } from 'prosemirror-commands';
import type { Command, EditorState } from 'prosemirror-state';
import { editorSchema } from './schema';
import { toggleBold, toggleItalic, toggleStrike, toggleInlineCode, removeLink } from './commands/marks';
import {
  setHeading,
  setParagraph,
  toggleBlockquote,
  toggleCodeBlock,
  insertHr,
  insertTable,
  toggleCallout,
  insertDetails,
  setCalloutType,
  insertMathBlock,
  insertMathInline,
} from './commands/block';
import {
  insertRowAbove,
  insertRowBelow,
  insertColumnLeft,
  insertColumnRight,
  toggleTableHeader,
  deleteRow,
  deleteColumn,
  deleteTable,
} from './commands/table';
import { toggleBulletList, toggleOrderedList, toggleTaskList } from './commands/lists';
import { indentBlock, outdentBlock } from './commands/indent';
import {
  setTableAlignmentCommand,
  setTableValignCommand,
  setTextAlignmentCommand,
} from './commands/align';
import {
  tableAlignOptionFromCommand,
  type TableValign,
  type TextAlign,
} from './alignment';
import { calloutTypeFromCommand, type EditorContextMenuCommand } from './contextMenu';
import type { TableCommandId } from './tableCommands';
import type { FloatingCommandId } from './floatingToolbar';
import { markActive } from './editorActive';
import { isSelectionInLink } from './commands/marks';

function runTableCommand(id: TableCommandId, exec: (command: Command) => void): void {
  switch (id) {
    case 'insert-row-above':
      exec(insertRowAbove(editorSchema));
      break;
    case 'insert-row-below':
      exec(insertRowBelow(editorSchema));
      break;
    case 'insert-col-left':
      exec(insertColumnLeft(editorSchema));
      break;
    case 'insert-col-right':
      exec(insertColumnRight(editorSchema));
      break;
    case 'toggle-header':
      exec(toggleTableHeader(editorSchema));
      break;
    case 'delete-row':
      exec(deleteRow(editorSchema));
      break;
    case 'delete-col':
      exec(deleteColumn(editorSchema));
      break;
    case 'delete-table':
      exec(deleteTable(editorSchema));
      break;
  }
}

export interface ContextCommandDeps {
  exec: (command: Command) => void;
  runLink: () => void;
  editLink?: () => void;
  pickAttachment: () => void;
  copy?: () => void;
  cut?: () => void;
  paste?: () => void;
}

export function runContextMenuCommand(
  id: EditorContextMenuCommand,
  deps: ContextCommandDeps,
): void {
  switch (id) {
    case 'copy':
      deps.copy?.();
      break;
    case 'cut':
      deps.cut?.();
      break;
    case 'paste':
      deps.paste?.();
      break;
    case 'select-all':
      deps.exec(selectAll);
      break;
    case 'undo':
      deps.exec(undo);
      break;
    case 'redo':
      deps.exec(redo);
      break;
    case 'paragraph':
      deps.exec(setParagraph(editorSchema));
      break;
    case 'h1':
      deps.exec(setHeading(editorSchema, 1));
      break;
    case 'h2':
      deps.exec(setHeading(editorSchema, 2));
      break;
    case 'h3':
      deps.exec(setHeading(editorSchema, 3));
      break;
    case 'h4':
      deps.exec(setHeading(editorSchema, 4));
      break;
    case 'h5':
      deps.exec(setHeading(editorSchema, 5));
      break;
    case 'h6':
      deps.exec(setHeading(editorSchema, 6));
      break;
    case 'edit-link':
      deps.editLink?.();
      break;
    case 'remove-link':
      deps.exec(removeLink(editorSchema));
      break;
    case 'bold':
      deps.exec(toggleBold(editorSchema));
      break;
    case 'italic':
      deps.exec(toggleItalic(editorSchema));
      break;
    case 'strike':
      deps.exec(toggleStrike(editorSchema));
      break;
    case 'code':
      deps.exec(toggleInlineCode(editorSchema));
      break;
    case 'codeblock':
      deps.exec(toggleCodeBlock(editorSchema));
      break;
    case 'quote':
      deps.exec(toggleBlockquote(editorSchema));
      break;
    case 'callout':
      deps.exec(toggleCallout(editorSchema));
      break;
    case 'details':
      deps.exec(insertDetails(editorSchema));
      break;
    case 'math-inline':
      deps.exec(insertMathInline(editorSchema));
      break;
    case 'math-block':
      deps.exec(insertMathBlock(editorSchema));
      break;
    case 'ordered':
      deps.exec(toggleOrderedList(editorSchema));
      break;
    case 'bullet':
      deps.exec(toggleBulletList(editorSchema));
      break;
    case 'task':
      deps.exec(toggleTaskList(editorSchema));
      break;
    case 'outdent':
      deps.exec(outdentBlock(editorSchema));
      break;
    case 'indent':
      deps.exec(indentBlock(editorSchema));
      break;
    case 'table':
      deps.exec(insertTable(editorSchema));
      break;
    case 'hr':
      deps.exec(insertHr(editorSchema));
      break;
    case 'link':
      deps.runLink();
      break;
    case 'attachment':
      deps.pickAttachment();
      break;
    case 'align-left':
    case 'align-center':
    case 'align-right':
      // Inside a table this sets only the cell's horizontal alignment and keeps
      // its vertical alignment; in body text it aligns the paragraphs.
      deps.exec(setTextAlignmentCommand(id.slice('align-'.length) as TextAlign));
      break;
    case 'valign-top':
    case 'valign-middle':
    case 'valign-bottom':
      // Vertical row alignment only: the cell's horizontal alignment stays put.
      deps.exec(setTableValignCommand(id.slice('valign-'.length) as TableValign));
      break;
    case 'insert-row-above':
    case 'insert-row-below':
    case 'insert-col-left':
    case 'insert-col-right':
    case 'toggle-header':
    case 'delete-row':
    case 'delete-col':
    case 'delete-table':
      runTableCommand(id, deps.exec);
      break;
    default: {
      const tableAlign = tableAlignOptionFromCommand(id);
      if (tableAlign) {
        deps.exec(setTableAlignmentCommand(tableAlign.align, tableAlign.valign));
        break;
      }
      const calloutType = calloutTypeFromCommand(id);
      if (calloutType) deps.exec(setCalloutType(editorSchema, calloutType));
      break;
    }
  }
}

export function runFloatingCommand(
  id: FloatingCommandId,
  deps: { exec: (command: Command) => void; runLink: () => void },
): void {
  switch (id) {
    case 'bold':
      deps.exec(toggleBold(editorSchema));
      break;
    case 'italic':
      deps.exec(toggleItalic(editorSchema));
      break;
    case 'strike':
      deps.exec(toggleStrike(editorSchema));
      break;
    case 'code':
      deps.exec(toggleInlineCode(editorSchema));
      break;
    case 'link':
      deps.runLink();
      break;
  }
}

export interface FloatingBarState {
  visible: boolean;
  left: number;
  top: number;
  active: Record<string, boolean>;
  disabled: Partial<Record<FloatingCommandId, string>>;
}

/** State payload for the floating selection toolbar from a live selection. */
export function floatingBarForSelection(
  state: EditorState,
  anchor: { left: number; top: number },
): FloatingBarState {
  const singleBlock = state.selection.$from.sameParent(state.selection.$to);
  return {
    visible: true,
    left: anchor.left,
    top: anchor.top,
    active: {
      bold: markActive(state, 'strong'),
      italic: markActive(state, 'em'),
      strike: markActive(state, 'strike'),
      code: markActive(state, 'code'),
      link: isSelectionInLink(state, editorSchema),
    },
    disabled: singleBlock
      ? {}
      : { link: '跨段落选区暂不支持添加链接' },
  };
}
