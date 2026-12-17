/**
 * Pure editing helpers for `code_block` content.
 *
 * ProseMirror owns the code text; these functions turn lightweight-IDE input
 * gestures (Enter auto-indent, multi-line Tab/Shift-Tab, bracket/quote pairing,
 * pair Backspace and leading-closing-bracket dedent) into ordinary transactions,
 * so undo/redo, saving and Markdown serialization keep working unchanged.
 *
 * Nothing here touches the DOM or an EditorView: callers dispatch the returned
 * transaction. Non-code-block selections always return `null`/`false` so the
 * editor's normal paragraph/list behaviour stays intact.
 */
import type { Node as PMNode } from 'prosemirror-model';
import { TextSelection, type EditorState, type Transaction } from 'prosemirror-state';

import { findLanguagePreset, languageFromParams } from './codeLanguages';

/** Opening character → automatic closing character. */
export const CODE_PAIRS: Readonly<Record<string, string>> = {
  '(': ')',
  '[': ']',
  '{': '}',
  '"': '"',
  "'": "'",
  '`': '`',
};

/** Closing characters that can skip over an already-inserted pair. */
const CLOSERS = new Set<string>([')', ']', '}', '"', "'", '`']);

export interface CodeBlockContext {
  node: PMNode;
  /** Absolute doc position of the code block node itself. */
  nodeStart: number;
  /** Absolute doc position where the code block's text content starts. */
  contentStart: number;
  language: string;
  text: string;
  /** Selection offsets relative to the code block text. */
  fromOffset: number;
  toOffset: number;
}

/** Resolve the selection's code block when both ends sit inside the same one. */
export function codeBlockContext(state: EditorState): CodeBlockContext | null {
  const { selection } = state;
  const $from = selection.$from;
  const $to = selection.$to;
  if ($from.parent.type.name !== 'code_block') return null;
  if (!$from.sameParent($to)) return null;
  const node = $from.parent;
  const contentStart = $from.start($from.depth);
  return {
    node,
    nodeStart: contentStart - 1,
    contentStart,
    language: languageFromParams(node.attrs.params),
    text: node.textContent,
    fromOffset: selection.from - contentStart,
    toOffset: selection.to - contentStart,
  };
}

/** Indent unit inserted for a code block language (Python uses 4 spaces). */
export function indentUnitForLanguage(language: string | null | undefined): string {
  return findLanguagePreset(language)?.id === 'python' ? '    ' : '  ';
}

/** Leading horizontal whitespace of a line. */
export function leadingWhitespace(line: string): string {
  return /^[ \t]*/.exec(line)?.[0] ?? '';
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

/** Start offset of the line containing `offset` in `text`. */
export function lineStartAt(text: string, offset: number): number {
  if (offset <= 0) return 0;
  const newline = text.lastIndexOf('\n', offset - 1);
  return newline === -1 ? 0 : newline + 1;
}

/**
 * Whether a line just before the caret opens a deeper indentation level for
 * `Enter`: brackets, Python/YAML colons, C-style case/default labels and
 * shell control keywords.
 */
export function lineOpensBlock(language: string | null | undefined, beforeLine: string): boolean {
  const trimmed = beforeLine.trim();
  if (/[{[(]$/.test(trimmed)) return true;
  const presetId = findLanguagePreset(language)?.id;
  if ((presetId === 'python' || presetId === 'yaml') && trimmed.endsWith(':')) return true;
  if (/^(?:case\b.*|default)\s*:$/i.test(trimmed)) return true;
  if (presetId === 'bash' && /(?:\bthen|\bdo)$/.test(trimmed)) return true;
  return false;
}

function matchingCloser(opener: string): string | undefined {
  return opener === '{' ? '}' : opener === '[' ? ']' : opener === '(' ? ')' : undefined;
}

/**
 * Python control-flow statements that finish their block, so Enter after them
 * steps out one indentation level instead of staying inside the block.
 */
export function pythonDedentsAfter(
  language: string | null | undefined,
  beforeLine: string,
): boolean {
  if (findLanguagePreset(language)?.id !== 'python') return false;
  return /^(?:return|break|continue|raise|pass)\b/.test(beforeLine.trim());
}

/**
 * Enter inside a code block: keep the current line's indentation, add one
 * unit after an opening line, outdent one level after Python control-flow
 * statements, and split `{|}` into a three-line block with the caret on the
 * indented middle line and the closer aligned to the base.
 */
export function enterInCodeBlock(
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const ctx = codeBlockContext(state);
  if (!ctx) return false;
  const { text, language, contentStart, fromOffset, toOffset } = ctx;
  const lineStart = lineStartAt(text, fromOffset);
  const lineBefore = text.slice(lineStart, fromOffset);
  const baseIndent = leadingWhitespace(lineBefore);
  const opens = lineOpensBlock(language, lineBefore);
  const dedentsAfter = pythonDedentsAfter(language, lineBefore);
  const unit = indentUnitForLanguage(language);
  const collapsed = fromOffset === toOffset;

  let insertText: string;
  let cursorWithin: number;
  if (collapsed && opens) {
    const newlineAfter = text.indexOf('\n', toOffset);
    const afterLine = text.slice(toOffset, newlineAfter === -1 ? text.length : newlineAfter);
    const opener = lineBefore.trimEnd().slice(-1);
    const closer = matchingCloser(opener);
    const nextNonSpace = afterLine.replace(/^[ \t]*/, '')[0];
    if (closer !== undefined && nextNonSpace === closer) {
      const innerIndent = baseIndent + unit;
      insertText = `\n${innerIndent}\n${baseIndent}`;
      cursorWithin = 1 + innerIndent.length;
    } else {
      const nextIndent = baseIndent + unit;
      insertText = `\n${nextIndent}`;
      cursorWithin = insertText.length;
    }
  } else {
    const nextIndent =
      dedentsAfter && !opens
        ? dedentWhitespace(baseIndent, unit.length)
        : baseIndent + (opens ? unit : '');
    insertText = `\n${nextIndent}`;
    cursorWithin = insertText.length;
  }

  if (!dispatch) return true;
  // A multi-line selection is replaced by the newline + the indentation of
  // the line where the selection started (the selected code is intentionally
  // replaced, matching Enter's usual behaviour outside code blocks).
  const tr = state.tr.replaceWith(
    contentStart + fromOffset,
    contentStart + toOffset,
    state.schema.text(insertText),
  );
  tr.setSelection(TextSelection.create(tr.doc, contentStart + fromOffset + cursorWithin));
  dispatch(tr.scrollIntoView());
  return true;
}

interface LineEdit {
  start: number;
  remove: number;
  insert: string;
}

/** Line starts touched by a selection (trailing line-at-selection-end excluded). */
function affectedLineStarts(text: string, from: number, to: number): number[] {
  const starts: number[] = [];
  let pos = lineStartAt(text, from);
  for (;;) {
    if (pos === to && to > from) break;
    starts.push(pos);
    const newline = text.indexOf('\n', pos);
    if (newline === -1 || newline >= to) break;
    pos = newline + 1;
    if (pos > to) break;
  }
  return starts;
}

function dedentAmount(line: string, unitLength: number): number {
  if (line.startsWith('\t')) return 1;
  const spaces = /^ +/.exec(line)?.[0].length ?? 0;
  return Math.min(spaces, unitLength);
}

function mapOffsetAfterEdits(offset: number, edits: readonly LineEdit[]): number {
  let result = offset;
  for (const edit of edits) {
    if (edit.remove === 0) {
      if (edit.start <= offset) result += edit.insert.length;
    } else if (offset >= edit.start + edit.remove) {
      result -= edit.remove;
    } else if (offset > edit.start) {
      result -= offset - edit.start;
    }
  }
  return result;
}

/**
 * Tab / Shift-Tab (also Mod-] / Mod-[) inside a code block.
 *
 * A collapsed Tab inserts one indent unit at the caret. Selections indent or
 * outdent every touched line, leaving the selected text selected. Returns
 * `null` when outdenting lines that have no leading whitespace to remove.
 */
export function indentCodeBlockLines(
  state: EditorState,
  direction: 1 | -1,
): Transaction | null {
  const ctx = codeBlockContext(state);
  if (!ctx) return null;
  const unit = indentUnitForLanguage(ctx.language);
  const { text, contentStart, fromOffset, toOffset } = ctx;

  if (direction === 1 && fromOffset === toOffset) {
    const tr = state.tr.insert(contentStart + fromOffset, state.schema.text(unit));
    tr.setSelection(TextSelection.create(tr.doc, contentStart + fromOffset + unit.length));
    return tr;
  }

  const starts = affectedLineStarts(text, fromOffset, toOffset);
  const edits: LineEdit[] = [];
  for (const start of starts) {
    if (direction === 1) {
      edits.push({ start, remove: 0, insert: unit });
    } else {
      const lineEnd = text.indexOf('\n', start);
      const line = text.slice(start, lineEnd === -1 ? text.length : lineEnd);
      const remove = dedentAmount(line, unit.length);
      if (remove > 0) edits.push({ start, remove, insert: '' });
    }
  }
  if (edits.length === 0) return null;

  const anchor = state.selection.anchor - contentStart;
  const head = state.selection.head - contentStart;
  const mappedAnchor = mapOffsetAfterEdits(anchor, edits);
  const mappedHead = mapOffsetAfterEdits(head, edits);

  const tr = state.tr;
  const descending = [...edits].sort((a, b) => b.start - a.start);
  for (const edit of descending) {
    const abs = contentStart + edit.start;
    if (edit.remove > 0) tr.delete(abs, abs + edit.remove);
    if (edit.insert.length > 0) tr.insert(abs, state.schema.text(edit.insert));
  }
  tr.setSelection(
    TextSelection.create(tr.doc, contentStart + mappedAnchor, contentStart + mappedHead),
  );
  return tr;
}

/** Remove one indentation level from a leading whitespace run. */
function dedentWhitespace(whitespace: string, unitLength: number): string {
  if (whitespace.startsWith('\t')) return whitespace.slice(1);
  const spaces = /^ +/.exec(whitespace)?.[0].length ?? 0;
  return whitespace.slice(Math.min(spaces, unitLength));
}

/**
 * Backspace inside a code block: delete an empty auto-inserted pair in one
 * stroke, and remove one indentation level when the caret sits at the end of
 * a line's leading whitespace. Returns `null` for ordinary Backspace.
 */
export function backspaceInCodeBlock(state: EditorState): Transaction | null {
  const ctx = codeBlockContext(state);
  if (!ctx) return null;
  if (ctx.fromOffset !== ctx.toOffset) return null;
  const { text, language, contentStart, fromOffset } = ctx;
  const before = text[fromOffset - 1];
  const after = text[fromOffset];
  if (before !== undefined && after !== undefined && CODE_PAIRS[before] === after) {
    const pos = contentStart + fromOffset;
    const tr = state.tr.delete(pos - 1, pos + 1);
    tr.setSelection(TextSelection.create(tr.doc, pos - 1));
    return tr;
  }
  const lineStart = lineStartAt(text, fromOffset);
  const beforeLine = text.slice(lineStart, fromOffset);
  if (beforeLine.length === 0 || !/^[ \t]+$/.test(beforeLine)) return null;
  const unit = indentUnitForLanguage(language);
  let remove = 0;
  if (beforeLine.endsWith('\t')) {
    remove = 1;
  } else {
    const spaces = / +$/.exec(beforeLine)?.[0].length ?? 0;
    remove = Math.min(spaces, unit.length);
  }
  if (remove === 0) return null;
  const pos = contentStart + fromOffset;
  const tr = state.tr.delete(pos - remove, pos);
  tr.setSelection(TextSelection.create(tr.doc, pos - remove));
  return tr;
}

/**
 * Whether an opening bracket/quote typed at `offset` may auto-insert its
 * closing partner. Only safe right-hand contexts qualify: end of the line or
 * block (including trailing horizontal whitespace), a semicolon, or another
 * opening bracket. Before a closer, comma, word or other operand the typed
 * character is inserted alone instead of producing a second closing symbol.
 */
export function pairingAllowedAt(text: string, offset: number): boolean {
  const after = text.slice(offset);
  if (/^[ \t]*(?:\r?\n|$)/.test(after)) return true;
  const next = after[0];
  return next === ';' || next === '(' || next === '[' || next === '{';
}

/**
 * Handle one typed character inside a code block: auto-pair brackets/quotes,
 * wrap a selection, skip over an existing closer, and dedent a whitespace-only
 * line when a closing bracket is typed on it.
 */
export function codeTextInput(
  state: EditorState,
  from: number,
  to: number,
  text: string,
): Transaction | null {
  if (text.length !== 1) return null;
  const $from = state.doc.resolve(from);
  const $to = state.doc.resolve(to);
  if ($from.parent.type.name !== 'code_block' || !$from.sameParent($to)) return null;
  const node = $from.parent;
  const contentStart = $from.start($from.depth);
  const codeText = node.textContent;
  const fromOffset = from - contentStart;
  const toOffset = to - contentStart;
  const language = languageFromParams(node.attrs.params);
  const open = CODE_PAIRS[text];
  const collapsed = fromOffset === toOffset;
  const nextChar = codeText[fromOffset];
  const prevChar = codeText[fromOffset - 1];

  // Typing a closer that is already right after the caret steps over it.
  if (collapsed && CLOSERS.has(text) && nextChar === text) {
    const tr = state.tr.setSelection(TextSelection.create(state.doc, from + 1));
    return tr;
  }

  if (open !== undefined) {
    if (!collapsed) {
      const selected = state.doc.textBetween(from, to, '\n', '\n');
      const insert = text + selected + open;
      const tr = state.tr.replaceWith(from, to, state.schema.text(insert));
      tr.setSelection(TextSelection.create(tr.doc, from + 1, from + 1 + selected.length));
      return tr;
    }
    const quote = text === '"' || text === "'" || text === '`';
    if (quote && (isWordChar(prevChar) || isWordChar(nextChar))) return null;
    if (!pairingAllowedAt(codeText, fromOffset)) return null;
    const insert = text + open;
    const tr = state.tr.replaceWith(from, to, state.schema.text(insert));
    tr.setSelection(TextSelection.create(tr.doc, from + 1));
    return tr;
  }

  if (text === ')' || text === ']' || text === '}') {
    const lineStart = lineStartAt(codeText, fromOffset);
    const beforeLine = codeText.slice(lineStart, fromOffset);
    if (beforeLine.length === 0 || !/^[ \t]+$/.test(beforeLine)) return null;
    const unit = indentUnitForLanguage(language);
    const dedented = dedentWhitespace(beforeLine, unit.length);
    if (dedented === beforeLine) return null;
    const startAbs = contentStart + lineStart;
    const tr = state.tr.replaceWith(
      startAbs,
      from,
      state.schema.text(dedented + text),
    );
    tr.setSelection(TextSelection.create(tr.doc, startAbs + dedented.length + 1));
    return tr;
  }
  return null;
}
