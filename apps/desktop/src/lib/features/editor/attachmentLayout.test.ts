import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from './schema';
import {
  attachmentIsolationPlugin,
  normalizeAttachmentBlocks,
  normalizeAttachmentDoc,
} from './attachmentLayout';
import { splitAttachmentParagraph } from './md/toEditor';

function attachment(filename: string): PMNode {
  return editorSchema.nodes.attachment.create({
    href: `assets/${filename}`,
    filename,
    mime: 'application/pdf',
  });
}

function paragraph(...children: PMNode[]): PMNode {
  return editorSchema.nodes.paragraph.create(null, children);
}

function docOf(...blocks: PMNode[]): PMNode {
  return editorSchema.nodes.doc.create(null, blocks);
}

function stateOf(doc: PMNode): EditorState {
  return EditorState.create({
    schema: editorSchema,
    doc,
    plugins: [attachmentIsolationPlugin],
  });
}

function cursorState(doc: PMNode, pos: number): EditorState {
  const state = stateOf(doc);
  return state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos)));
}

function blockSummary(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((block) => {
    if (block.childCount === 1 && block.firstChild?.type.name === 'attachment') {
      out.push(`att:${block.firstChild.attrs.filename}`);
    } else {
      out.push(`p:${block.textContent}`);
    }
  });
  return out;
}

describe('attachment isolation plugin', () => {
  it('splits text typed after an attachment into its own paragraph', () => {
    const state = cursorState(docOf(paragraph(attachment('a.pdf'))), 2);
    const tr = state.tr.insertText('x');
    const next = state.apply(tr);
    expect(blockSummary(next.doc)).toEqual(['att:a.pdf', 'p:x']);
    // The caret stays in the text paragraph, not on the attachment.
    expect(next.selection.head).toBeGreaterThan(3);
  });

  it('splits text typed before an attachment into its own paragraph', () => {
    const state = cursorState(docOf(paragraph(attachment('a.pdf'))), 1);
    const tr = state.tr.insertText('a');
    const next = state.apply(tr);
    expect(blockSummary(next.doc)).toEqual(['p:a', 'att:a.pdf']);
    expect(next.selection.head).toBe(2);
  });

  it('splits a second attachment inserted next to an existing one', () => {
    const state = stateOf(docOf(paragraph(attachment('a.pdf'))));
    const tr = state.tr.insert(2, attachment('b.pdf'));
    const next = state.apply(tr);
    expect(blockSummary(next.doc)).toEqual(['att:a.pdf', 'att:b.pdf']);
  });

  it('splits an attachment inserted at the end of a text paragraph', () => {
    const state = stateOf(docOf(paragraph(editorSchema.text('hi'))));
    const tr = state.tr.insert(3, attachment('a.pdf'));
    const next = state.apply(tr);
    expect(blockSummary(next.doc)).toEqual(['p:hi', 'att:a.pdf']);
  });

  it('splits mixed text and attachment paragraphs and trims boundary whitespace', () => {
    const state = cursorState(docOf(paragraph(attachment('a.pdf'))), 2);
    const next = state.apply(state.tr.insertText(' x'));
    expect(blockSummary(next.doc)).toEqual(['att:a.pdf', 'p:x']);
  });

  it('does not touch a paragraph that already holds exactly one attachment', () => {
    const state = stateOf(docOf(paragraph(attachment('a.pdf'))));
    const next = state.apply(state.tr.insertText('', 2));
    expect(blockSummary(next.doc)).toEqual(['att:a.pdf']);
  });

  it('normalizes a pre-existing mixed paragraph and drops boundary breaks', () => {
    const mixed = docOf(
      paragraph(
        editorSchema.text('before '),
        attachment('a.pdf'),
        editorSchema.nodes.hard_break.create(),
        editorSchema.text(' after'),
        editorSchema.nodes.hard_break.create(),
        attachment('b.pdf'),
      ),
    );
    const state = EditorState.create({ schema: editorSchema, doc: mixed });
    const tr = state.tr;
    normalizeAttachmentBlocks(tr);
    const next = state.apply(tr);
    expect(next.doc.childCount).toBe(4);
    expect(blockSummary(next.doc)).toEqual(['p:before', 'att:a.pdf', 'p:after', 'att:b.pdf']);
  });
});

describe('normalizeAttachmentDoc (editor initial state)', () => {
  it('splits mixed initial paragraphs without changing clean documents', () => {
    const mixed = docOf(
      paragraph(attachment('a.pdf'), attachment('b.pdf')),
      paragraph(editorSchema.text('tail')),
    );
    const normalized = normalizeAttachmentDoc(mixed);
    expect(blockSummary(normalized)).toEqual(['att:a.pdf', 'att:b.pdf', 'p:tail']);

    const clean = docOf(paragraph(attachment('a.pdf')));
    expect(normalizeAttachmentDoc(clean)).toBe(clean);
  });

  it('drops whitespace-only paragraphs between attachments (source-bridge path)', () => {
    const mixed = docOf(
      paragraph(
        attachment('a.pdf'),
        editorSchema.text(String.fromCharCode(10)),
        attachment('b.pdf'),
        editorSchema.text(String.fromCharCode(10)),
        attachment('c.pdf'),
      ),
    );
    const normalized = normalizeAttachmentDoc(mixed);
    expect(blockSummary(normalized)).toEqual(['att:a.pdf', 'att:b.pdf', 'att:c.pdf']);
  });
});

describe('splitAttachmentParagraph (Markdown -> editor)', () => {
  it('trims soft-break newlines around attachments and keeps text marks', () => {
    const paragraphNode = paragraph(
      editorSchema.text('第一行\n'),
      attachment('a.pdf'),
      editorSchema.text('\n第二行'),
    );
    const blocks = splitAttachmentParagraph(editorSchema, paragraphNode);
    expect(blocks).toHaveLength(3);
    expect(blocks[0].textContent).toBe('第一行');
    expect(blocks[1].firstChild?.type.name).toBe('attachment');
    expect(blocks[2].textContent).toBe('第二行');
  });

  it('leaves a paragraph without attachments untouched', () => {
    const node = paragraph(editorSchema.text('plain'));
    const blocks = splitAttachmentParagraph(editorSchema, node);
    expect(blocks).toEqual([node]);
  });
});
