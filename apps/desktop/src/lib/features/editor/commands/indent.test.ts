import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { editorSchema } from '../schema';
import { indentBlock, outdentBlock, MAX_BLOCK_INDENT } from './indent';

function paragraph(text: string, indent = 0): PMNode {
  return editorSchema.node(
    'paragraph',
    indent > 0 ? { indent } : null,
    text ? [editorSchema.text(text)] : [],
  );
}
function heading(level: number, text: string): PMNode {
  return editorSchema.node('heading', { level }, [editorSchema.text(text)]);
}
function listItem(...blocks: PMNode[]): PMNode {
  return editorSchema.node('list_item', null, blocks);
}
function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}
function textPos(state: EditorState, needle: string): number {
  let found = -1;
  state.doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (node.isText && node.text?.includes(needle)) found = pos + node.text.indexOf(needle);
    return true;
  });
  return found;
}
function capture(command: Command, state: EditorState): { ok: boolean; tr?: Transaction } {
  let tr: Transaction | undefined;
  const ok = command(state, (next) => {
    tr = next;
  });
  return { ok, tr };
}

describe('block indent commands', () => {
  it('indents a paragraph by one level and reports applicability without a dispatch', () => {
    const base = EditorState.create({ schema: editorSchema, doc: doc(paragraph('hello')) });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 2)));

    expect(indentBlock(editorSchema)(state)).toBe(true);
    expect(outdentBlock(editorSchema)(state)).toBe(false);
    expect(state.doc.firstChild?.attrs.indent).toBe(0);

    const { ok, tr } = capture(indentBlock(editorSchema), state);
    expect(ok).toBe(true);
    expect(tr?.doc.firstChild?.attrs.indent).toBe(1);
    expect(() => tr!.doc.check()).not.toThrow();

    const next = state.apply(tr!);
    const out = capture(outdentBlock(editorSchema), next);
    expect(out.ok).toBe(true);
    expect(out.tr?.doc.firstChild?.attrs.indent).toBe(0);
  });

  it('indents every selected top-level paragraph and heading', () => {
    const base = EditorState.create({
      schema: editorSchema,
      doc: doc(paragraph('first'), heading(2, 'second'), paragraph('third')),
    });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 1, base.doc.content.size - 1)));
    const { ok, tr } = capture(indentBlock(editorSchema), state);
    expect(ok).toBe(true);
    expect(tr?.doc.child(0).attrs.indent).toBe(1);
    expect(tr?.doc.child(1).attrs.indent).toBe(1);
    expect(tr?.doc.child(2).attrs.indent).toBe(1);
  });

  it('clamps indentation between 0 and MAX_BLOCK_INDENT', () => {
    const base = EditorState.create({
      schema: editorSchema,
      doc: doc(paragraph('deep', MAX_BLOCK_INDENT)),
    });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 2)));
    expect(indentBlock(editorSchema)(state)).toBe(false);
    expect(outdentBlock(editorSchema)(state)).toBe(true);

    const shallow = EditorState.create({ schema: editorSchema, doc: doc(paragraph('top')) });
    expect(outdentBlock(editorSchema)(shallow)).toBe(false);
  });

  it('indents and outdents list items by list nesting instead of the indent attr', () => {
    const base = EditorState.create({
      schema: editorSchema,
      doc: doc(
        editorSchema.node('bullet_list', null, [
          listItem(paragraph('one')),
          listItem(paragraph('two')),
        ]),
      ),
    });
    const atTwo = textPos(base, 'two');
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, atTwo)));
    const indented = capture(indentBlock(editorSchema), state);
    expect(indented.ok).toBe(true);
    const outer = indented.tr!.doc.firstChild!;
    expect(outer.childCount).toBe(1);
    const firstItem = outer.child(0);
    expect(firstItem.child(firstItem.childCount - 1).type.name).toBe('bullet_list');
    expect(indented.tr!.doc.firstChild?.attrs.indent).toBeUndefined();

    const nestedState = state.apply(indented.tr!);
    const outdented = capture(outdentBlock(editorSchema), nestedState);
    expect(outdented.ok).toBe(true);
    expect(outdented.tr!.doc.firstChild?.childCount).toBe(2);
    expect(outdented.tr!.doc.firstChild?.child(1).firstChild?.type.name).toBe('paragraph');
  });

  it('does nothing inside a non-indentable block such as a code block', () => {
    const base = EditorState.create({
      schema: editorSchema,
      doc: doc(editorSchema.node('code_block', null, [editorSchema.text('code')])),
    });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 2)));
    expect(indentBlock(editorSchema)(state)).toBe(false);
    expect(outdentBlock(editorSchema)(state)).toBe(false);
  });
});
