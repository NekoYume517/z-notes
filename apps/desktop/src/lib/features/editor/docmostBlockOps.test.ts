import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from './schema';
import {
  backspaceInDocmostBlock,
  exitCalloutOnEnter,
  isEmptyCallout,
  isEmptyDetailsBody,
} from './docmostBlockOps';

function paragraph(text = ''): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function callout(...blocks: PMNode[]): PMNode {
  return editorSchema.node('callout', { type: 'info' }, blocks);
}

function details(summary: PMNode | null, body: PMNode[], open = false): PMNode {
  return editorSchema.node('details', { open }, [
    editorSchema.node('details_summary', null, summary ? [summary] : []),
    editorSchema.node('details_content', null, body),
  ]);
}

function docOf(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}

function stateAt(doc: PMNode, from: number, to = from): EditorState {
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, from, to)));
}

function textPos(doc: PMNode, needle: string, offset = 0): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (node.isText && node.text) {
      const index = node.text.indexOf(needle);
      if (index >= 0) found = pos + index + offset;
    }
    return true;
  });
  if (found < 0) throw new Error(`text not found: ${needle}`);
  return found;
}

function nodePos(doc: PMNode, predicate: (node: PMNode) => boolean): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (predicate(node)) {
      found = pos;
      return false;
    }
    return true;
  });
  if (found < 0) throw new Error('node not found');
  return found;
}

const emptyParagraph = (): PMNode => editorSchema.node('paragraph', null, []);

describe('Docmost block emptiness helpers', () => {
  it('recognises empty callouts and empty details bodies', () => {
    expect(isEmptyCallout(callout(emptyParagraph()))).toBe(true);
    expect(isEmptyCallout(callout(paragraph('x')))).toBe(false);
    expect(isEmptyCallout(callout(emptyParagraph(), emptyParagraph()))).toBe(false);
    expect(isEmptyCallout(paragraph(''))).toBe(false);

    const content = editorSchema.node('details_content', null, [emptyParagraph()]);
    expect(isEmptyDetailsBody(content)).toBe(true);
    expect(isEmptyDetailsBody(null)).toBe(true);
    expect(
      isEmptyDetailsBody(editorSchema.node('details_content', null, [paragraph('x')])),
    ).toBe(false);
    expect(
      isEmptyDetailsBody(
        editorSchema.node('details_content', null, [emptyParagraph(), emptyParagraph()]),
      ),
    ).toBe(false);
  });
});

describe('backspace in toggle details', () => {
  it('unwraps a titled toggle into a paragraph followed by all body blocks', () => {
    const body = [paragraph('正文'), editorSchema.node('bullet_list', null, [
      editorSchema.node('list_item', null, [paragraph('项')]),
    ])];
    const doc = docOf(details(editorSchema.text('标题'), body));
    const summaryStart = 2; // details@0, summary@1, summary content@2
    const state = stateAt(doc, summaryStart);
    const tr = backspaceInDocmostBlock(state);
    expect(tr).not.toBeNull();
    const next = state.apply(tr!);
    expect(() => next.doc.check()).not.toThrow();
    expect(next.doc.childCount).toBe(3);
    expect(next.doc.child(0).type.name).toBe('paragraph');
    expect(next.doc.child(0).textContent).toBe('标题');
    expect(next.doc.child(1).textContent).toBe('正文');
    expect(next.doc.child(2).type.name).toBe('bullet_list');
    expect(next.selection.$from.parent.type.name).toBe('paragraph');
  });

  it('keeps inline formatting when the summary becomes a paragraph', () => {
    const strong = editorSchema.marks.strong.create();
    const doc = docOf(details(editorSchema.text('标题', [strong]), [paragraph('正文')]));
    const state = stateAt(doc, 2);
    const next = state.apply(backspaceInDocmostBlock(state)!);
    const summaryParagraph = next.doc.firstChild!;
    expect(summaryParagraph.type.name).toBe('paragraph');
    expect(summaryParagraph.firstChild!.marks[0]?.type.name).toBe('strong');
    expect(summaryParagraph.textContent).toBe('标题');
  });

  it('drops an empty summary and keeps the body blocks', () => {
    const doc = docOf(details(null, [paragraph('正文')]));
    const state = stateAt(doc, 2);
    const next = state.apply(backspaceInDocmostBlock(state)!);
    expect(next.doc.childCount).toBe(1);
    expect(next.doc.firstChild!.type.name).toBe('paragraph');
    expect(next.doc.textContent).toBe('正文');
    expect(next.selection.$from.parent.type.name).toBe('paragraph');
  });

  it('deletes an entirely empty toggle cleanly', () => {
    const doc = docOf(details(null, [emptyParagraph()]));
    const state = stateAt(doc, 2);
    const next = state.apply(backspaceInDocmostBlock(state)!);
    expect(() => next.doc.check()).not.toThrow();
    expect(next.doc.childCount).toBe(1);
    expect(next.doc.firstChild!.type.name).toBe('paragraph');
    expect(next.doc.firstChild!.content.size).toBe(0);
    expect(next.selection.$from.parent.type.name).toBe('paragraph');
  });

  it('removes an empty toggle between blocks and places the caret near the previous block', () => {
    const doc = docOf(paragraph('前'), details(null, [emptyParagraph()]), paragraph('后'));
    const togglePos = nodePos(doc, (node) => node.type.name === 'details');
    const state = stateAt(doc, togglePos + 2);
    const next = state.apply(backspaceInDocmostBlock(state)!);
    expect(next.doc.childCount).toBe(2);
    expect(next.doc.textContent).toBe('前后');
    expect(next.selection.from).toBeLessThanOrEqual(paragraph('前').nodeSize);
  });

  it('defers to normal editing when text is selected or the caret is not at the start', () => {
    const doc = docOf(details(editorSchema.text('标题'), [paragraph('正文')]));
    expect(backspaceInDocmostBlock(stateAt(doc, 2, 4))).toBeNull();
    expect(backspaceInDocmostBlock(stateAt(doc, 3))).toBeNull();
  });
});

describe('backspace in callouts', () => {
  it('deletes an empty callout and leaves an empty paragraph when it is the only block', () => {
    const doc = docOf(callout(emptyParagraph()));
    const state = stateAt(doc, 2);
    const next = state.apply(backspaceInDocmostBlock(state)!);
    expect(() => next.doc.check()).not.toThrow();
    expect(next.doc.childCount).toBe(1);
    expect(next.doc.firstChild!.type.name).toBe('paragraph');
    expect(next.selection.$from.parent.type.name).toBe('paragraph');
  });

  it('deletes an empty callout between blocks without losing its neighbours', () => {
    const doc = docOf(paragraph('前'), callout(emptyParagraph()), paragraph('后'));
    const boxPos = nodePos(doc, (node) => node.type.name === 'callout');
    const state = stateAt(doc, boxPos + 2);
    const next = state.apply(backspaceInDocmostBlock(state)!);
    expect(next.doc.childCount).toBe(2);
    expect(next.doc.textContent).toBe('前后');
    expect(next.selection.from).toBeLessThanOrEqual(paragraph('前').nodeSize);
  });

  it('unwraps a non-empty callout at the start of its first block', () => {
    const doc = docOf(callout(paragraph('内容'), paragraph('第二段')));
    const state = stateAt(doc, 2);
    const next = state.apply(backspaceInDocmostBlock(state)!);
    expect(() => next.doc.check()).not.toThrow();
    expect(next.doc.childCount).toBe(2);
    expect(next.doc.child(0).type.name).toBe('paragraph');
    expect(next.doc.textContent).toBe('内容第二段');
    expect(next.selection.$from.parent.type.name).toBe('paragraph');
    expect(next.selection.$from.parentOffset).toBe(0);
  });

  it('does not intercept Backspace away from the first block start', () => {
    const doc = docOf(callout(paragraph('第一段'), paragraph('第二段')));
    const secondStart = textPos(doc, '第二段');
    expect(backspaceInDocmostBlock(stateAt(doc, secondStart))).toBeNull();
    expect(backspaceInDocmostBlock(stateAt(doc, 3))).toBeNull(); // inside 第一段
    expect(backspaceInDocmostBlock(stateAt(doc, 2, 4))).toBeNull();
  });
});

describe('enter exits a callout', () => {
  it('exits from a trailing empty paragraph and removes that empty block', () => {
    const doc = docOf(callout(paragraph('第一段'), emptyParagraph()));
    const emptyPos = nodePos(doc, (node) => node.isTextblock && node.type.name === 'paragraph' && node.content.size === 0);
    const state = stateAt(doc, emptyPos + 1);
    const tr = exitCalloutOnEnter(state);
    expect(tr).not.toBeNull();
    const next = state.apply(tr!);
    expect(() => next.doc.check()).not.toThrow();
    expect(next.doc.childCount).toBe(2);
    expect(next.doc.child(0).type.name).toBe('callout');
    expect(next.doc.child(0).childCount).toBe(1);
    expect(next.doc.child(1).type.name).toBe('paragraph');
    expect(next.selection.$from.parent.type.name).toBe('paragraph');
    expect(next.selection.from).toBeGreaterThan(next.doc.child(0).nodeSize);
  });

  it('exits an empty callout while keeping the callout intact', () => {
    const doc = docOf(callout(emptyParagraph()));
    const state = stateAt(doc, 2);
    const next = state.apply(exitCalloutOnEnter(state)!);
    expect(next.doc.childCount).toBe(2);
    expect(next.doc.child(0).type.name).toBe('callout');
    expect(next.doc.child(1).type.name).toBe('paragraph');
    expect(next.selection.$from.parent.type.name).toBe('paragraph');
    expect(next.selection.from).toBeGreaterThan(next.doc.child(0).nodeSize);
  });

  it('leaves normal Enter inside a non-empty callout paragraph alone', () => {
    const doc = docOf(callout(paragraph('内容')));
    const state = stateAt(doc, 3);
    expect(exitCalloutOnEnter(state)).toBeNull();
    const other = docOf(paragraph('普通'));
    expect(exitCalloutOnEnter(stateAt(other, 2))).toBeNull();
  });
});
