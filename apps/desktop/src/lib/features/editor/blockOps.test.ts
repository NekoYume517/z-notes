import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from './schema';
import {
  convertBlockAt,
  deleteBlockAt,
  duplicateBlockAt,
  insertParagraphAt,
  moveBlock,
  moveBlockDown,
  moveBlockTo,
  moveBlockUp,
  topBlockAt,
  topBlockByIndex,
} from './blockOps';

function p(text: string, attrs: Record<string, unknown> = {}): PMNode {
  return editorSchema.node(
    'paragraph',
    attrs,
    text.length > 0 ? [editorSchema.text(text)] : [],
  );
}

function heading(level: number, text: string): PMNode {
  return editorSchema.node('heading', { level }, text.length > 0 ? [editorSchema.text(text)] : []);
}

function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}

function stateAt(d: PMNode, pos: number): EditorState {
  const base = EditorState.create({ schema: editorSchema, doc: d });
  return base.apply(base.tr.setSelection(TextSelection.near(base.doc.resolve(pos), 1)));
}

function texts(d: PMNode): string[] {
  const out: string[] = [];
  d.forEach((child) => out.push(child.textContent));
  return out;
}

function types(d: PMNode): string[] {
  const out: string[] = [];
  d.forEach((child) => out.push(child.type.name));
  return out;
}

describe('topBlockAt / topBlockByIndex', () => {
  it('locates the containing top-level block with 0-based positions', () => {
    const d = doc(p('one'), p('two'), heading(2, 'three'));
    expect(topBlockAt(d, 0)).toMatchObject({ index: 0, pos: 0, end: 5 });
    expect(topBlockAt(d, 2)).toMatchObject({ index: 0, pos: 0 });
    expect(topBlockAt(d, 6)).toMatchObject({ index: 1, pos: 5 });
    expect(topBlockAt(d, 10)).toMatchObject({ index: 2, pos: 10 });
    expect(topBlockAt(d, d.content.size)).toMatchObject({ index: 2 });
    expect(topBlockByIndex(d, 1)).toMatchObject({ pos: 5, index: 1 });
    expect(topBlockByIndex(d, 9)).toBeNull();
  });
});

describe('moveBlock / moveBlockTo', () => {
  it('swaps a block with its neighbour and keeps the caret inside the moved block', () => {
    const d = doc(p('one'), p('two'), p('three'));
    const state = stateAt(d, 6); // inside "two"
    const up = moveBlock(state, 6, -1)!;
    expect(texts(up.doc)).toEqual(['two', 'one', 'three']);
    const afterUp = state.apply(up);
    expect(afterUp.doc.textBetween(afterUp.selection.from, afterUp.selection.from, ' ')).toBe('');
    expect(afterUp.selection.from).toBeGreaterThanOrEqual(1);
    expect(afterUp.selection.from).toBeLessThanOrEqual(5);

    const state2 = stateAt(d, 6);
    const down = moveBlock(state2, 6, 1)!;
    expect(texts(down.doc)).toEqual(['one', 'three', 'two']);
  });

  it('returns null at the first/last block boundaries', () => {
    const d = doc(p('one'), p('two'));
    expect(moveBlock(stateAt(d, 2), 2, -1)).toBeNull();
    expect(moveBlock(stateAt(d, 7), 7, 1)).toBeNull();
  });

  it('moves a block before or after an arbitrary target without dropping it into itself', () => {
    const d = doc(p('a'), p('b'), p('c'));
    const state = stateAt(d, 2);
    const before = moveBlockTo(state, 0, 8, true)!; // a before c
    expect(texts(before.doc)).toEqual(['b', 'a', 'c']);
    const after = moveBlockTo(state, 0, 8, false)!; // a after c
    expect(texts(after.doc)).toEqual(['b', 'c', 'a']);
    // Dropping onto itself is ignored.
    expect(moveBlockTo(state, 0, 0, true)).toBeNull();
    expect(moveBlockTo(state, 0, 1, false)).toBeNull();
  });

  it('moves containers and atom blocks (lists, hr, tables) too', () => {
    const list = editorSchema.node('bullet_list', null, [
      editorSchema.node('list_item', null, [p('item')]),
    ]);
    const d = doc(p('top'), list, editorSchema.node('hr'));
    const moved = moveBlock(stateAt(d, 2), 6, 1)!;
    expect(types(moved.doc)).toEqual(['paragraph', 'hr', 'bullet_list']);
  });
});

describe('deleteBlockAt / duplicateBlockAt / insertParagraphAt', () => {
  it('deletes a block and keeps the document valid', () => {
    const d = doc(p('a'), p('b'), p('c'));
    const next = stateAt(d, 4).apply(deleteBlockAt(stateAt(d, 4), 4)!);
    expect(texts(next.doc)).toEqual(['a', 'c']);
    const only = doc(p('only'));
    const replaced = stateAt(only, 2).apply(deleteBlockAt(stateAt(only, 2), 2)!);
    expect(replaced.doc.childCount).toBe(1);
    expect(replaced.doc.firstChild?.type.name).toBe('paragraph');
    expect(replaced.doc.firstChild?.textContent).toBe('');
  });

  it('duplicates a block directly below itself', () => {
    const d = doc(p('a'), p('b'));
    const next = stateAt(d, 2).apply(duplicateBlockAt(stateAt(d, 2), 2)!);
    expect(texts(next.doc)).toEqual(['a', 'a', 'b']);
  });

  it('inserts an empty paragraph before or after a block', () => {
    const d = doc(p('a'), p('b'));
    const before = stateAt(d, 2).apply(insertParagraphAt(stateAt(d, 2), 2, 'before')!);
    expect(texts(before.doc)).toEqual(['', 'a', 'b']);
    const after = stateAt(d, 2).apply(insertParagraphAt(stateAt(d, 2), 2, 'after')!);
    expect(texts(after.doc)).toEqual(['a', '', 'b']);
  });
});

describe('convertBlockAt', () => {
  it('converts between paragraphs and headings H1–H6 preserving alignment and marks', () => {
    const strong = editorSchema.marks.strong.create();
    const d = doc(
      editorSchema.node('paragraph', { align: 'center' }, [editorSchema.text('title', [strong])]),
    );
    const state = stateAt(d, 3);
    const h4 = state.apply(convertBlockAt(state, 0, 'h4')!);
    expect(h4.doc.firstChild?.type.name).toBe('heading');
    expect(h4.doc.firstChild?.attrs.level).toBe(4);
    expect(h4.doc.firstChild?.attrs.align).toBe('center');
    expect(h4.doc.firstChild?.firstChild?.marks[0].type.name).toBe('strong');
    const back = h4.apply(convertBlockAt(h4, 0, 'paragraph')!);
    expect(back.doc.firstChild?.type.name).toBe('paragraph');
    expect(back.doc.firstChild?.attrs.align).toBe('center');
    expect(back.doc.firstChild?.firstChild?.marks[0].type.name).toBe('strong');
  });

  it('converts paragraphs into each list kind and between list kinds', () => {
    const state = stateAt(doc(p('item')), 3);
    const bullet = state.apply(convertBlockAt(state, 0, 'bullet')!);
    expect(bullet.doc.firstChild?.type.name).toBe('bullet_list');
    expect(bullet.doc.firstChild?.firstChild?.type.name).toBe('list_item');
    expect(bullet.doc.firstChild?.textContent).toBe('item');

    const ordered = bullet.apply(convertBlockAt(bullet, 0, 'ordered')!);
    expect(ordered.doc.firstChild?.type.name).toBe('ordered_list');
    const task = ordered.apply(convertBlockAt(ordered, 0, 'task')!);
    expect(task.doc.firstChild?.type.name).toBe('task_list');
    expect(task.doc.firstChild?.firstChild?.type.name).toBe('task_item');
    expect(task.doc.firstChild?.firstChild?.attrs.checked).toBe(false);
    const back = task.apply(convertBlockAt(task, 0, 'paragraph')!);
    expect(back.doc.firstChild?.type.name).toBe('paragraph');
    expect(back.doc.firstChild?.textContent).toBe('item');
  });

  it('converts a heading to a list by turning it into a paragraph first', () => {
    const state = stateAt(doc(heading(2, 'head')), 2);
    const task = state.apply(convertBlockAt(state, 0, 'task')!);
    expect(task.doc.firstChild?.type.name).toBe('task_list');
    expect(task.doc.firstChild?.textContent).toBe('head');
  });

  it('wraps/unwraps quotes, callouts and details, and converts to code', () => {
    const state = stateAt(doc(p('text')), 3);
    const quote = state.apply(convertBlockAt(state, 0, 'quote')!);
    expect(quote.doc.firstChild?.type.name).toBe('blockquote');
    const unquoted = quote.apply(convertBlockAt(quote, 0, 'paragraph')!);
    expect(unquoted.doc.firstChild?.type.name).toBe('paragraph');
    expect(unquoted.doc.firstChild?.textContent).toBe('text');

    const callout = state.apply(convertBlockAt(state, 0, 'callout')!);
    expect(callout.doc.firstChild?.type.name).toBe('callout');
    expect(callout.doc.firstChild?.attrs.type).toBe('info');
    const details = state.apply(convertBlockAt(state, 0, 'details')!);
    expect(details.doc.firstChild?.type.name).toBe('details');
    expect(details.doc.firstChild?.attrs.open).toBe(true);

    const code = state.apply(convertBlockAt(state, 0, 'code')!);
    expect(code.doc.firstChild?.type.name).toBe('code_block');
    expect(code.doc.firstChild?.textContent).toBe('text');
    const backFromCode = code.apply(convertBlockAt(code, 0, 'paragraph')!);
    expect(backFromCode.doc.firstChild?.type.name).toBe('paragraph');
    expect(backFromCode.doc.firstChild?.textContent).toBe('text');
  });

  it('keeps a paragraph with an attachment intact when converting to code', () => {
    const attach = editorSchema.node('attachment', {
      href: 'assets/a.pdf',
      filename: 'a.pdf',
      mime: 'application/pdf',
    });
    const d = doc(editorSchema.node('paragraph', null, [attach]));
    const state = stateAt(d, 1);
    const next = state.apply(convertBlockAt(state, 0, 'code')!);
    expect(types(next.doc)).toEqual(['paragraph', 'code_block']);
    expect(next.doc.firstChild?.firstChild?.type.name).toBe('attachment');
  });

  it('returns null for no-op conversions and unsupported blocks', () => {
    const paraState = stateAt(doc(p('x')), 2);
    expect(convertBlockAt(paraState, 0, 'paragraph')).toBeNull();
    const h1State = stateAt(doc(heading(1, 'x')), 2);
    expect(convertBlockAt(h1State, 0, 'h1')).toBeNull();
    const table = editorSchema.node('table', null, [
      editorSchema.node('table_row', null, [
        editorSchema.node('table_header', null, [p('A')]),
      ]),
    ]);
    const tableState = stateAt(doc(table), 1);
    expect(convertBlockAt(tableState, 0, 'paragraph')).toBeNull();
  });
});

describe('moveBlockUp / moveBlockDown commands', () => {
  it('runs through the command interface and reports boundaries', () => {
    const d = doc(p('a'), p('b'));
    const state = stateAt(d, 4);
    let afterDoc: PMNode | null = null;
    expect(
      moveBlockUp()(state, (tr) => {
        afterDoc = state.apply(tr).doc;
      }),
    ).toBe(true);
    expect(afterDoc && texts(afterDoc)).toEqual(['b', 'a']);
    expect(moveBlockUp()(stateAt(d, 2))).toBe(false);
    let downDoc: PMNode | null = null;
    expect(
      moveBlockDown()(stateAt(d, 2), (tr) => {
        downDoc = stateAt(d, 2).apply(tr).doc;
      }),
    ).toBe(true);
    expect(downDoc && texts(downDoc)).toEqual(['b', 'a']);
    expect(moveBlockDown()(stateAt(d, 4))).toBe(false);
  });
});
