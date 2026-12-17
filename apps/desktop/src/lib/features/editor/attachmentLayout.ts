/**
 * Attachment block isolation ("one file, one line").
 *
 * `attachment` stays an inline atom in the schema (so Markdown serialization
 * and clipboard HTML are unchanged), but a document may never contain an
 * attachment paragraph mixed with anything else: no second attachment, no
 * text, no image, no formula, no hard break. The Markdown -> editor adapter
 * already splits imported content; this ProseMirror plugin keeps the
 * invariant for everything the user does afterwards — typing next to a card,
 * pasting mixed HTML, pressing Enter, dropping files — by splitting any
 * mixed paragraph into separate paragraphs as soon as a transaction creates
 * one.
 */
import type { Node as PMNode } from 'prosemirror-model';
import {
  EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from 'prosemirror-state';

export const ATTACHMENT_ISOLATION_KEY = new PluginKey('attachmentIsolation');

interface MixedParagraph {
  node: PMNode;
  pos: number;
}

function findMixedParagraph(doc: PMNode): MixedParagraph | null {
  let found: MixedParagraph | null = null;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.type.name !== 'paragraph') return true;
    let children = 0;
    let attachments = 0;
    node.forEach((child) => {
      children += 1;
      if (child.type.name === 'attachment') attachments += 1;
    });
    if (attachments > 0 && children > 1) {
      found = { node, pos };
      return false;
    }
    return true;
  });
  return found;
}

function isAttachmentParagraph(node: PMNode | null): boolean {
  return (
    node !== null &&
    node.type.name === 'paragraph' &&
    node.childCount === 1 &&
    node.firstChild?.type.name === 'attachment'
  );
}

function isWhitespaceText(node: PMNode | null): boolean {
  return node !== null && node.isText && /^\s+$/.test(node.text ?? '');
}

/**
 * Trim whitespace/newlines and hard breaks that the split left touching an
 * attachment paragraph, so the preceding line keeps its exact wording and the
 * following line starts clean. Runs until nothing changes; positions are
 * re-read from `tr.doc` after each edit.
 */
function trimBesideAttachmentParagraphs(tr: Transaction): void {
  const schema = tr.doc.type.schema;
  for (let guard = 0; guard < 200; guard += 1) {
    let edited = false;
    tr.doc.descendants((node, pos) => {
      if (edited) return false;
      if (!isAttachmentParagraph(node)) return true;
      const $pos = tr.doc.resolve(pos);
      const parent = $pos.parent;
      const index = $pos.index();

      if (index > 0) {
        const prev = parent.child(index - 1);
        if (prev.type.name === 'paragraph') {
          const prevPos = pos - prev.nodeSize;
          const last = prev.lastChild;
          if (last && (last.type.name === 'hard_break' || isWhitespaceText(last))) {
            if (prev.childCount === 1) tr.delete(prevPos, prevPos + prev.nodeSize);
            else tr.delete(prevPos + 1 + prev.content.size - last.nodeSize, prevPos + 1 + prev.content.size);
            edited = true;
            return false;
          }
          if (last && last.isText && /\s+$/.test(last.text ?? '')) {
            const text = last.text ?? '';
            const trimmed = text.replace(/\s+$/, '');
            const fromPos = prevPos + 1 + prev.content.size - text.length;
            const toPos = prevPos + 1 + prev.content.size;
            if (trimmed.length === 0) {
              if (prev.childCount === 1) tr.delete(prevPos, prevPos + prev.nodeSize);
              else tr.delete(fromPos, toPos);
            } else {
              tr.replaceWith(fromPos, toPos, schema.text(trimmed, last.marks));
            }
            edited = true;
            return false;
          }
        }
      }

      if (index + 1 < parent.childCount) {
        const next = parent.child(index + 1);
        if (next.type.name === 'paragraph') {
          const nextPos = pos + node.nodeSize;
          const first = next.firstChild;
          if (first && (first.type.name === 'hard_break' || isWhitespaceText(first))) {
            if (next.childCount === 1) tr.delete(nextPos, nextPos + next.nodeSize);
            else tr.delete(nextPos + 1, nextPos + 1 + first.nodeSize);
            edited = true;
            return false;
          }
          if (first && first.isText && /^\s+/.test(first.text ?? '')) {
            const text = first.text ?? '';
            const trimmed = text.replace(/^\s+/, '');
            const fromPos = nextPos + 1;
            const toPos = nextPos + 1 + text.length;
            if (trimmed.length === 0) {
              if (next.childCount === 1) tr.delete(nextPos, nextPos + next.nodeSize);
              else tr.delete(fromPos, toPos);
            } else {
              tr.replaceWith(fromPos, toPos, schema.text(trimmed, first.marks));
            }
            edited = true;
            return false;
          }
        }
      }
      return true;
    });
    if (!edited) break;
  }
}

/**
 * Split every paragraph that mixes an attachment with other inline content
 * into one paragraph per part. Exposed for tests; mutates `tr` in place.
 */
export function normalizeAttachmentBlocks(tr: Transaction): void {
  for (let guard = 0; guard < 200; guard += 1) {
    const found = findMixedParagraph(tr.doc);
    if (!found) break;
    let offset = 0;
    let splitPos = -1;
    const total = found.node.childCount;
    for (let i = 0; i < total; i += 1) {
      const child = found.node.child(i);
      if (child.type.name === 'attachment') {
        if (i > 0) {
          splitPos = found.pos + 1 + offset;
          break;
        }
        if (i + 1 < total) {
          splitPos = found.pos + 1 + offset + child.nodeSize;
          break;
        }
      }
      offset += child.nodeSize;
    }
    if (splitPos < 0) break;
    try {
      tr.split(splitPos);
    } catch {
      break;
    }
  }
  trimBesideAttachmentParagraphs(tr);
}

/** Keeps the "one attachment per paragraph" invariant after every change. */
export const attachmentIsolationPlugin = new Plugin({
  key: ATTACHMENT_ISOLATION_KEY,
  appendTransaction(transactions, _oldState, newState) {
    if (!transactions.some((tr) => tr.docChanged)) return null;
    if (!findMixedParagraph(newState.doc)) return null;
    const tr = newState.tr;
    normalizeAttachmentBlocks(tr);
    if (!tr.docChanged) return null;
    // A caret that sat exactly on a split boundary belongs to the text side
    // (bias -1), never to the attachment paragraph.
    if (newState.selection instanceof TextSelection) {
      const anchor = tr.mapping.map(newState.selection.anchor, -1);
      const head = tr.mapping.map(newState.selection.head, -1);
      tr.setSelection(TextSelection.create(tr.doc, anchor, head));
    }
    return tr;
  },
});

/**
 * Normalize a document before it becomes the editor's initial state (source
 * mode exit, restored drafts, ...). Returns the same node when nothing needs
 * splitting so callers can compare references.
 */
export function normalizeAttachmentDoc(doc: PMNode): PMNode {
  if (!findMixedParagraph(doc)) return doc;
  const state = EditorState.create({ schema: doc.type.schema, doc });
  const tr = state.tr;
  normalizeAttachmentBlocks(tr);
  return tr.docChanged ? tr.doc : doc;
}
