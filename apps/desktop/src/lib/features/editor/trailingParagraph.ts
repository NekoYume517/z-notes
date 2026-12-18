/**
 * Trailing empty paragraph invariant.
 *
 * The rich-text editor document always ends with an empty paragraph
 * (`paragraph` with no content) so there is always a clickable/keyboard-
 * reachable blank line below the last block to keep writing in.
 *
 * The auto-added paragraph is marked with the editor-only `placeholder`
 * attribute. Markdown conversion skips that one trailing placeholder
 * paragraph, so the auto blank line never becomes an extra Markdown blank
 * line and existing notes keep their exact saved bytes. An empty paragraph
 * that came from the note itself (for example `A\n\n`) has no placeholder
 * flag and stays byte-stable as before.
 */
import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey, TextSelection, type Transaction } from 'prosemirror-state';

export const TRAILING_PARAGRAPH_KEY = new PluginKey('znotes-trailing-paragraph');

/** True for an empty paragraph node (regardless of the placeholder flag). */
export function isEmptyParagraph(node: PMNode | null | undefined): boolean {
  return node != null && node.type.name === 'paragraph' && node.childCount === 0;
}

/** True for the auto-added trailing paragraph marker. */
export function isTrailingPlaceholder(node: PMNode | null | undefined): boolean {
  return isEmptyParagraph(node) && node?.attrs.placeholder === true;
}

/** Append the auto trailing blank paragraph when the doc does not end with one. */
export function ensureTrailingEmptyParagraph(doc: PMNode): PMNode {
  const last = doc.lastChild;
  if (isEmptyParagraph(last)) return doc;
  const paragraph = doc.type.schema.nodes.paragraph.create({ placeholder: true });
  return doc.type.create(doc.attrs, doc.content.append(Fragment.from(paragraph)));
}

/**
 * Remove the auto-added trailing placeholder paragraph from an editor doc so
 * it can be compared with (or converted into) a Markdown document.
 */
export function stripTrailingPlaceholder(doc: PMNode): PMNode {
  const last = doc.lastChild;
  if (!isTrailingPlaceholder(last)) return doc;
  if (doc.childCount > 1) {
    const children: PMNode[] = [];
    for (let i = 0; i < doc.childCount - 1; i += 1) children.push(doc.child(i));
    return doc.type.create(doc.attrs, children);
  }
  return doc.type.create(doc.attrs, [doc.type.schema.nodes.paragraph.create()]);
}

function appendPlaceholder(tr: Transaction): void {
  const doc = tr.doc;
  const paragraph = doc.type.schema.nodes.paragraph.create({ placeholder: true });
  const insertPos = doc.content.size;
  tr.insert(insertPos, paragraph);
  // A selection that sat at the end of the previous block maps past the newly
  // appended paragraph to the document boundary (depth 0). The browser then
  // draws the caret on the new blank line while typing still resolves to the
  // previous textblock (for example right after an inline formula). Pull such
  // a selection back into the nearest textblock before the new placeholder so
  // the visible caret and the insertion point always agree.
  if (tr.selection instanceof TextSelection && tr.selection.$from.depth === 0) {
    tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos), -1));
  }
  tr.setMeta('addToHistory', false);
}

/**
 * Keeps "the document ends with an empty paragraph" true after every change:
 * typing at the end, deleting the last paragraph, Backspace in the trailing
 * blank line, undo/redo, remote fold-ins. One append is enough (the next state
 * already ends with an empty paragraph), so no transaction loop can occur.
 */
export const trailingParagraphPlugin = new Plugin({
  key: TRAILING_PARAGRAPH_KEY,
  appendTransaction(transactions, _oldState, newState) {
    if (!transactions.some((tr) => tr.docChanged)) return null;
    if (isEmptyParagraph(newState.doc.lastChild)) return null;
    const tr = newState.tr;
    appendPlaceholder(tr);
    return tr;
  },
});
