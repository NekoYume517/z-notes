import { describe, expect, it } from 'vitest';
import {
  EditorState,
  NodeSelection,
  TextSelection,
  type Command,
  type Transaction,
} from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from './schema';
import {
  insertMath,
  insertMathBlock,
  insertMathInline,
  toggleCodeBlock,
} from './commands/block';
import { buildBlockTransform } from './blockTransform';
import { MATH_OPEN_META } from './mathEditorOpen';
import {
  DEFAULT_MATH_BLOCK_SOURCE,
  DEFAULT_MATH_INLINE_SOURCE,
  filterLatexCompletions,
} from './latexCompletions';

function capture(command: Command, state: EditorState): { ok: boolean; tr?: Transaction } {
  let tr: Transaction | undefined;
  const ok = command(state, (transaction) => {
    tr = transaction;
  });
  return { ok, tr };
}

function paragraph(...children: PMNode[]): PMNode {
  return editorSchema.node('paragraph', null, children);
}

function docOf(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}

function stateOf(doc: PMNode, from: number, to = from): EditorState {
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, from, to)));
}

function attachment(): PMNode {
  return editorSchema.node('attachment', {
    href: 'assets/report.pdf',
    filename: 'report.pdf',
    mime: 'application/pdf',
  });
}

describe('insertMathBlock', () => {
  it('replaces an empty paragraph with a block formula and requests its editor', () => {
    const state = stateOf(docOf(paragraph()), 1);
    const { ok, tr } = capture(insertMathBlock(editorSchema), state);
    expect(ok).toBe(true);
    expect(tr!.getMeta(MATH_OPEN_META)).toBe(0);
    const next = state.apply(tr!);
    expect(() => next.doc.check()).not.toThrow();
    expect(next.doc.firstChild!.type.name).toBe('math_block');
    expect(next.doc.firstChild!.attrs.source).toBe(DEFAULT_MATH_BLOCK_SOURCE);
    expect(next.selection).toBeInstanceOf(NodeSelection);
  });

  it('inserts a block formula after a non-empty paragraph', () => {
    const state = stateOf(docOf(paragraph(editorSchema.text('abc'))), 2);
    const { ok, tr } = capture(insertMathBlock(editorSchema), state);
    expect(ok).toBe(true);
    const next = state.apply(tr!);
    expect(next.doc.childCount).toBe(2);
    expect(next.doc.child(0).textContent).toBe('abc');
    expect(next.doc.child(1).type.name).toBe('math_block');
  });
});

describe('insertMathInline', () => {
  it('wraps selected text into an inline formula using the text as source', () => {
    const doc = docOf(paragraph(editorSchema.text('a + b')));
    const state = stateOf(doc, 1, 6);
    const { ok, tr } = capture(insertMathInline(editorSchema), state);
    expect(ok).toBe(true);
    const next = state.apply(tr!);
    const inline = next.doc.firstChild!.firstChild!;
    expect(inline.type.name).toBe('math_inline');
    expect(inline.attrs.source).toBe('a + b');
    expect(next.selection).toBeInstanceOf(NodeSelection);
  });

  it('inserts the default template at a collapsed caret', () => {
    const doc = docOf(paragraph(editorSchema.text('值 ')));
    const state = stateOf(doc, 3);
    const { ok, tr } = capture(insertMathInline(editorSchema), state);
    expect(ok).toBe(true);
    const next = state.apply(tr!);
    const inline = next.doc.firstChild!.child(1);
    expect(inline.type.name).toBe('math_inline');
    expect(inline.attrs.source).toBe(DEFAULT_MATH_INLINE_SOURCE);
  });

  it('declines inside a code block', () => {
    const doc = docOf(editorSchema.node('code_block', null, [editorSchema.text('x')]));
    const state = stateOf(doc, 2);
    expect(insertMathInline(editorSchema)(state)).toBe(false);
    expect(insertMathBlock(editorSchema)(state)).toBe(false);
  });
});

describe('insertMath toolbar action', () => {
  it('uses a block formula when nothing is selected and inline when text is selected', () => {
    const empty = stateOf(docOf(paragraph()), 1);
    const block = capture(insertMath(editorSchema), empty);
    expect(empty.apply(block.tr!).doc.firstChild!.type.name).toBe('math_block');

    const doc = docOf(paragraph(editorSchema.text('x^2')));
    const selected = stateOf(doc, 1, 4);
    const inline = capture(insertMath(editorSchema), selected);
    const next = selected.apply(inline.tr!);
    expect(next.doc.firstChild!.firstChild!.type.name).toBe('math_inline');
    expect(next.doc.firstChild!.firstChild!.attrs.source).toBe('x^2');
  });
});

describe('blockTransform math targets', () => {
  it('builds a math block and an inline math paragraph from a slash trigger', () => {
    const state = stateOf(docOf(paragraph(editorSchema.text('/'))), 2);
    const blockTr = buildBlockTransform(state, 1, 2, 'math-block', editorSchema)!;
    expect(blockTr).not.toBeNull();
    expect(blockTr.getMeta(MATH_OPEN_META)).toBe(0);
    const afterBlock = state.apply(blockTr);
    expect(afterBlock.doc.firstChild!.type.name).toBe('math_block');
    expect(afterBlock.selection).toBeInstanceOf(NodeSelection);

    const inlineTr = buildBlockTransform(state, 1, 2, 'math-inline', editorSchema)!;
    expect(inlineTr).not.toBeNull();
    const afterInline = state.apply(inlineTr);
    expect(afterInline.doc.firstChild!.type.name).toBe('paragraph');
    expect(afterInline.doc.firstChild!.firstChild!.type.name).toBe('math_inline');
  });
});

describe('toggleCodeBlock keeps inline atoms', () => {
  it('inserts a new code block after an attachment paragraph instead of dropping the attachment', () => {
    const doc = docOf(paragraph(attachment()));
    const state = stateOf(doc, 1);
    const { ok, tr } = capture(toggleCodeBlock(editorSchema), state);
    expect(ok).toBe(true);
    const next = state.apply(tr!);
    expect(() => next.doc.check()).not.toThrow();
    expect(next.doc.childCount).toBe(2);
    expect(next.doc.child(0).firstChild!.type.name).toBe('attachment');
    expect(next.doc.child(0).firstChild!.attrs.filename).toBe('report.pdf');
    expect(next.doc.child(1).type.name).toBe('code_block');
    expect(next.selection.$from.parent.type.name).toBe('code_block');
  });

  it('inserts a new code block after an image paragraph', () => {
    const image = editorSchema.node('image', { src: 'assets/a.png', alt: 'a', title: null });
    const state = stateOf(docOf(paragraph(image)), 1);
    const { ok, tr } = capture(toggleCodeBlock(editorSchema), state);
    expect(ok).toBe(true);
    const next = state.apply(tr!);
    expect(next.doc.child(0).firstChild!.type.name).toBe('image');
    expect(next.doc.child(1).type.name).toBe('code_block');
  });

  it('keeps an attachment when a multi-block selection spans a plain paragraph', () => {
    const doc = docOf(paragraph(editorSchema.text('plain')), paragraph(attachment()));
    const state = stateOf(doc, 1, doc.content.size - 1);
    const { ok, tr } = capture(toggleCodeBlock(editorSchema), state);
    expect(ok).toBe(true);
    const next = state.apply(tr!);
    expect(next.doc.child(0).type.name).toBe('paragraph');
    expect(next.doc.child(1).firstChild!.type.name).toBe('attachment');
    expect(next.doc.child(2).type.name).toBe('code_block');
  });

  it('keeps the existing toggle behavior for plain text paragraphs', () => {
    const state = stateOf(docOf(paragraph(editorSchema.text('hello'))), 2);
    const { ok, tr } = capture(toggleCodeBlock(editorSchema), state);
    expect(ok).toBe(true);
    const next = state.apply(tr!);
    expect(next.doc.childCount).toBe(1);
    expect(next.doc.firstChild!.type.name).toBe('code_block');
    expect(next.doc.firstChild!.textContent).toBe('hello');
  });

  it('preserves an attachment-bearing paragraph and inserts the code block after it', () => {
    const doc = docOf(paragraph(attachment(), editorSchema.text('/code')));
    const state = stateOf(doc, 7);
    const tr = buildBlockTransform(state, 1, 7, 'code', editorSchema);
    expect(tr).not.toBeNull();
    const next = state.apply(tr!);
    expect(() => next.doc.check()).not.toThrow();
    expect(next.doc.childCount).toBe(2);
    expect(next.doc.child(0).firstChild!.type.name).toBe('attachment');
    expect(next.doc.child(1).type.name).toBe('code_block');
  });
});

describe('math completion catalog sanity', () => {
  it('finds matrix and cases environments by prefix', () => {
    expect(filterLatexCompletions('begin{mat').some((e) => e.label === '\\begin{matrix}')).toBe(
      true,
    );
    expect(filterLatexCompletions('cases')[0]?.label).toBe('\\begin{cases}');
  });
});
