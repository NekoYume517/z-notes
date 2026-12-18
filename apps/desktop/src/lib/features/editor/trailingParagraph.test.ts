import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';

import { editorSchema } from './schema';
import {
  ensureTrailingEmptyParagraph,
  isEmptyParagraph,
  isTrailingPlaceholder,
  stripTrailingPlaceholder,
  trailingParagraphPlugin,
} from './trailingParagraph';

function paragraph(text = '', placeholder = false): PMNode {
  return editorSchema.node(
    'paragraph',
    { placeholder },
    text ? [editorSchema.text(text)] : [],
  );
}

function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}

const table = (): PMNode =>
  editorSchema.node('table', null, [
    editorSchema.node('table_row', null, [
      editorSchema.node('table_header', null, [paragraph('A')]),
    ]),
  ]);
const code = (): PMNode =>
  editorSchema.node('code_block', null, [editorSchema.text('x')]);
const list = (): PMNode =>
  editorSchema.node('bullet_list', null, [
    editorSchema.node('list_item', null, [paragraph('item')]),
  ]);
const math = (): PMNode => editorSchema.node('math_block', { source: 'x^2' });
const callout = (): PMNode =>
  editorSchema.node('callout', { type: 'info' }, [paragraph('note')]);
const hr = (): PMNode => editorSchema.node('hr');

describe('ensureTrailingEmptyParagraph', () => {
  const blockEndings: Array<[string, PMNode]> = [
    ['paragraph with text', paragraph('hello')],
    ['heading', editorSchema.node('heading', { level: 2 }, [editorSchema.text('H')])],
    ['table', table()],
    ['code block', code()],
    ['list', list()],
    ['math block', math()],
    ['callout', callout()],
    ['hr', hr()],
  ];

  for (const [label, block] of blockEndings) {
    it(`appends exactly one placeholder paragraph when the doc ends with a ${label}`, () => {
      const result = ensureTrailingEmptyParagraph(doc(block));
      expect(result.childCount).toBe(2);
      const last = result.lastChild!;
      expect(last.type.name).toBe('paragraph');
      expect(last.childCount).toBe(0);
      expect(isTrailingPlaceholder(last)).toBe(true);
      // Idempotent: a second call changes nothing.
      expect(ensureTrailingEmptyParagraph(result)).toBe(result);
    });
  }

  it('keeps an existing plain empty paragraph untouched (no duplicate blank line)', () => {
    const input = doc(paragraph('A'), editorSchema.nodes.paragraph.create());
    const result = ensureTrailingEmptyParagraph(input);
    expect(result).toBe(input);
    expect(isTrailingPlaceholder(result.lastChild)).toBe(false);
  });

  it('keeps an existing placeholder paragraph untouched', () => {
    const input = doc(paragraph('A'), paragraph('', true));
    expect(ensureTrailingEmptyParagraph(input)).toBe(input);
  });
});

describe('stripTrailingPlaceholder', () => {
  it('removes exactly one trailing placeholder paragraph', () => {
    const withPlaceholder = doc(paragraph('A'), paragraph('', true));
    const stripped = stripTrailingPlaceholder(withPlaceholder);
    expect(stripped.childCount).toBe(1);
    expect(stripped.firstChild?.textContent).toBe('A');
    // A plain empty paragraph is content and stays.
    const plainEmpty = doc(paragraph('A'), editorSchema.nodes.paragraph.create());
    expect(stripTrailingPlaceholder(plainEmpty)).toBe(plainEmpty);
  });

  it('turns a doc consisting only of the placeholder into one plain empty paragraph', () => {
    const only = doc(paragraph('', true));
    const stripped = stripTrailingPlaceholder(only);
    expect(stripped.childCount).toBe(1);
    expect(isEmptyParagraph(stripped.firstChild)).toBe(true);
    expect(isTrailingPlaceholder(stripped.firstChild)).toBe(false);
  });
});

describe('trailingParagraphPlugin', () => {
  function stateOf(document: PMNode): EditorState {
    return EditorState.create({ schema: editorSchema, plugins: [trailingParagraphPlugin], doc: document });
  }

  it('appends a trailing empty paragraph after editing that leaves the doc on a non-empty block', () => {
    const base = stateOf(doc(paragraph('A')));
    const next = base.apply(base.tr.insertText('B', 2));
    expect(next.doc.childCount).toBe(2);
    expect(isTrailingPlaceholder(next.doc.lastChild)).toBe(true);
    // The normalizing transaction is not an undo step.
    const tr = base.tr.insertText('B', 2);
    const applied = base.apply(tr);
    expect(applied.doc.lastChild?.type.name).toBe('paragraph');
  });

  it('re-adds the trailing blank line after Backspace merges it into the previous paragraph', () => {
    // [p('A'), p_empty(placeholder)] with the caret at the start of the blank line.
    const start = stateOf(doc(paragraph('A'), paragraph('', true)));
    // Position inside the trailing empty paragraph: 3.
    const withCaret = start.apply(start.tr.setSelection(TextSelection.create(start.doc, 3)));
    // Simulate the deletion of the empty paragraph (joining backwards).
    const merged = withCaret.apply(withCaret.tr.delete(2, 3));
    expect(merged.doc.lastChild?.type.name).toBe('paragraph');
    expect(merged.doc.lastChild?.childCount).toBe(0);
    expect(merged.doc.lastChild?.attrs.placeholder).toBe(true);
    expect(merged.selection.from).toBeLessThanOrEqual(merged.doc.content.size);
    expect(merged.doc.eq(ensureTrailingEmptyParagraph(merged.doc))).toBe(true);
  });

  it('pulls a caret that landed on the document boundary back into the previous paragraph', () => {
    const start = stateOf(doc(paragraph('A'), paragraph('', true)));
    // Caret inside the trailing placeholder; delete that paragraph (the doc now
    // ends with p('A') and the plugin re-adds a fresh placeholder).
    const withCaret = start.apply(start.tr.setSelection(TextSelection.create(start.doc, 4)));
    const next = withCaret.apply(withCaret.tr.delete(3, 5));
    expect(next.doc.childCount).toBe(2);
    expect(isTrailingPlaceholder(next.doc.lastChild)).toBe(true);
    // Selection stays inside p('A') at its end instead of mapping to the
    // document boundary past the new placeholder.
    expect(next.selection.$from.depth).toBe(1);
    expect(next.selection.$from.parent.type.name).toBe('paragraph');
    expect(next.selection.from).toBe(2);
  });

  it('keeps a trailing blank line after deleting the last content paragraph', () => {
    const base = stateOf(doc(paragraph('A'), paragraph('', true)));
    // Delete the whole first paragraph (keeping the schema valid).
    const next = base.apply(base.tr.delete(0, 3));
    expect(next.doc.lastChild?.type.name).toBe('paragraph');
    expect(isEmptyParagraph(next.doc.lastChild)).toBe(true);
  });

  it('does not append forever: the normalized state is a fixed point', () => {
    const base = stateOf(doc(paragraph('A')));
    const once = base.apply(base.tr.insertText('B', 2));
    const again = once.apply(once.tr.insertText('C', 2));
    expect(again.doc.lastChild?.type.name).toBe('paragraph');
    expect(again.doc.childCount).toBe(2);
  });
});
