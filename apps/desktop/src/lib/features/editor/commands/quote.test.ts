import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { editorSchema } from '../schema';
import { toggleBlockquote } from './block';

function p(text: string): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function run(doc: PMNode, from: number, to = from): { ok: boolean; doc: PMNode | null } {
  const base = EditorState.create({ schema: editorSchema, doc });
  const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, from, to)));
  let nextDoc: PMNode | null = null;
  const ok = toggleBlockquote(editorSchema)(state, (tr) => {
    nextDoc = state.apply(tr).doc;
  });
  return { ok, doc: nextDoc };
}

describe('toggleBlockquote', () => {
  it('wraps a paragraph in a blockquote and lifts it back out', () => {
    const doc = editorSchema.node('doc', null, [p('hello')]);
    const wrapped = run(doc, 2);
    expect(wrapped.ok).toBe(true);
    expect(wrapped.doc!.firstChild?.type.name).toBe('blockquote');
    expect(wrapped.doc!.firstChild?.textContent).toBe('hello');

    const quoteDoc = editorSchema.node('doc', null, [
      editorSchema.node('blockquote', null, [p('hello')]),
    ]);
    const lifted = run(quoteDoc, 2);
    expect(lifted.ok).toBe(true);
    expect(lifted.doc!.firstChild?.type.name).toBe('paragraph');
    expect(lifted.doc!.firstChild?.textContent).toBe('hello');
  });

  it('merges a paragraph below an existing quote into that quote', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('blockquote', null, [p('first')]),
      p('second'),
    ]);
    const merged = run(doc, 11);
    expect(merged.ok).toBe(true);
    expect(merged.doc!.childCount).toBe(1);
    expect(merged.doc!.firstChild?.type.name).toBe('blockquote');
    expect(merged.doc!.firstChild?.childCount).toBe(2);
    expect(merged.doc!.firstChild?.textContent).toBe('firstsecond');
  });
});
