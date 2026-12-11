/**
 * Enter / Shift+Enter block behaviour (N95) — pure command tests.
 *
 * The bug being fixed was that only list-item Enter was wired; paragraphs,
 * headings, quotes and code blocks had no Enter handler. The fix installs
 * `baseKeymap` after the custom keymap. These tests pin the resulting command
 * behaviour directly (the mounted keydown path is covered in
 * `editorInteraction.dom.test.ts`).
 */
import { describe, expect, it } from 'vitest';
import { baseKeymap } from 'prosemirror-commands';
import { EditorState, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from './schema';
import { buildKeymap } from './commands/keymap';
import { insertHardBreak } from './commands/hardBreak';

function capture(command: Command, state: EditorState): { ok: boolean; tr?: Transaction } {
  let tr: Transaction | undefined;
  const ok = command(state, (t) => {
    tr = t;
  });
  return { ok, tr };
}

function stateAt(doc: PMNode, pos: number): EditorState {
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, pos)));
}

function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}
function paragraph(text = ''): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}
function listItem(...blocks: PMNode[]): PMNode {
  return editorSchema.node('list_item', null, blocks);
}

describe('baseKeymap Enter — block newlines', () => {
  it('splits a paragraph in two', () => {
    const docNode = doc(paragraph('ab'));
    const { ok, tr } = capture(baseKeymap.Enter, stateAt(docNode, 2));
    expect(ok).toBe(true);
    expect(tr!.doc.childCount).toBe(2);
    expect(tr!.doc.firstChild!.textContent).toBe('a');
    expect(tr!.doc.lastChild!.textContent).toBe('b');
    expect(() => tr!.doc.check()).not.toThrow();
  });

  it('splits a heading and makes the new block a paragraph', () => {
    const heading = editorSchema.node('heading', { level: 1 }, [editorSchema.text('Title')]);
    const { ok, tr } = capture(baseKeymap.Enter, stateAt(doc(heading), 6));
    expect(ok).toBe(true);
    expect(tr!.doc.childCount).toBe(2);
    expect(tr!.doc.firstChild!.type).toBe(editorSchema.nodes.heading);
    expect(tr!.doc.lastChild!.type).toBe(editorSchema.nodes.paragraph);
  });

  it('splits a paragraph inside a blockquote', () => {
    const quote = editorSchema.node('blockquote', null, [paragraph('x')]);
    // blockquote@0 content1, paragraph@1 content2, text "x" @2, end 3.
    const { ok, tr } = capture(baseKeymap.Enter, stateAt(doc(quote), 3));
    expect(ok).toBe(true);
    expect(tr!.doc.firstChild!.type).toBe(editorSchema.nodes.blockquote);
    expect(tr!.doc.firstChild!.childCount).toBe(2);
  });

  it('inserts a newline inside a code block', () => {
    const code = editorSchema.node('code_block', null, [editorSchema.text('x')]);
    // code_block@0 content1, text "x" @1, end 2.
    const { ok, tr } = capture(baseKeymap.Enter, stateAt(doc(code), 2));
    expect(ok).toBe(true);
    expect(tr!.doc.firstChild!.type).toBe(editorSchema.nodes.code_block);
    expect(tr!.doc.firstChild!.textContent).toBe('x\n');
  });
});

describe('baseKeymap Enter — empty list item exit', () => {
  it('lifts an empty top-level list item back to a paragraph', () => {
    const list = editorSchema.node('bullet_list', null, [listItem(paragraph())]);
    // bullet_list@0 content1, list_item@1 content2, paragraph@2 content3 (empty).
    const { ok, tr } = capture(baseKeymap.Enter, stateAt(doc(list), 3));
    expect(ok).toBe(true);
    expect(tr!.doc.firstChild!.type).toBe(editorSchema.nodes.paragraph);
  });
});

describe('custom keymap Enter — list split', () => {
  it('splits a list item into a new item', () => {
    const list = editorSchema.node('bullet_list', null, [
      listItem(paragraph('a')),
      listItem(paragraph('b')),
    ]);
    // bullet@0 content1; li1@1 content2; p@2 content3; "a"@3; end 4.
    const { ok, tr } = capture(buildKeymap(editorSchema).Enter, stateAt(doc(list), 4));
    expect(ok).toBe(true);
    // Splitting item 1 at its end yields a new empty item: 3 items total.
    expect(tr!.doc.firstChild!.childCount).toBe(3);
  });

  it('declines outside a list so baseKeymap takes over', () => {
    const { ok } = capture(buildKeymap(editorSchema).Enter, stateAt(doc(paragraph('ab')), 2));
    expect(ok).toBe(false);
  });
});

describe('Shift+Enter — soft break', () => {
  it('inserts a hard_break in a paragraph', () => {
    const { ok, tr } = capture(insertHardBreak(editorSchema), stateAt(doc(paragraph('ab')), 3));
    expect(ok).toBe(true);
    const p = tr!.doc.firstChild!;
    const last = p.lastChild;
    expect(last!.type).toBe(editorSchema.nodes.hard_break);
    expect(() => tr!.doc.check()).not.toThrow();
  });

  it('is inert inside a code block (no hard_break allowed)', () => {
    const code = editorSchema.node('code_block', null, [editorSchema.text('x')]);
    const { ok } = capture(insertHardBreak(editorSchema), stateAt(doc(code), 2));
    expect(ok).toBe(false);
  });
});
