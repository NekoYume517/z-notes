/**
 * Outline extraction tests (node N15, contract item 2).
 *
 * Headings come from the document tree, so the tests build ProseMirror
 * documents directly: levels, text, positions, nesting across skipped levels
 * and flattening for rendering.
 */
import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from '../schema';
import {
  buildOutlineTree,
  clampHeadingLevel,
  extractHeadings,
  flattenOutline,
  outlineContainsId,
  outlineOf,
} from './headings';

function heading(level: number, text: string): PMNode {
  return editorSchema.nodes.heading.create(
    { level },
    text.length > 0 ? [editorSchema.text(text)] : [],
  );
}

function paragraph(text: string): PMNode {
  return editorSchema.nodes.paragraph.create(null, [editorSchema.text(text)]);
}

function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.nodes.doc.create(null, blocks);
}

describe('extractHeadings', () => {
  it('returns headings in document order with level, text and position', () => {
    const root = doc(
      heading(1, '一'),
      paragraph('正文'),
      heading(2, '一.一'),
      heading(1, '二'),
    );
    const headings = extractHeadings(root);

    expect(headings.map((item) => [item.level, item.text])).toEqual([
      [1, '一'],
      [2, '一.一'],
      [1, '二'],
    ]);
    expect(headings[0].pos).toBe(0);
    const positions = headings.map((item) => item.pos);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(new Set(headings.map((item) => item.id)).size).toBe(headings.length);
  });

  it('collapses whitespace in heading text (including CJK spacing)', () => {
    const root = doc(heading(1, '  标题   一  '));
    expect(extractHeadings(root)[0].text).toBe('标题 一');
  });

  it('keeps empty headings so the outline reflects the document', () => {
    const root = doc(heading(2, ''), paragraph('body'));
    const headings = extractHeadings(root);
    expect(headings).toHaveLength(1);
    expect(headings[0].text).toBe('');
  });

  it('finds headings nested inside containers and lists', () => {
    const root = doc(
      editorSchema.nodes.blockquote.create(null, [heading(3, '引用内')]),
      editorSchema.nodes.bullet_list.create(null, [
        editorSchema.nodes.list_item.create(null, [
          paragraph('x'),
          heading(4, '列表内'),
        ]),
      ]),
    );
    expect(extractHeadings(root).map((item) => item.text)).toEqual(['引用内', '列表内']);
  });

  it('returns an empty outline for a document without headings', () => {
    expect(extractHeadings(doc(paragraph('only prose')))).toEqual([]);
  });

  it('clamps out-of-range levels', () => {
    expect(clampHeadingLevel(0)).toBe(1);
    expect(clampHeadingLevel(9)).toBe(6);
    expect(clampHeadingLevel(Number.NaN)).toBe(1);
  });
});

describe('buildOutlineTree', () => {
  it('nests children under the last shallower heading', () => {
    const tree = outlineOf(
      doc(heading(1, 'A'), heading(2, 'A.1'), heading(3, 'A.1.a'), heading(2, 'A.2'), heading(1, 'B')),
    );
    expect(tree.map((item) => item.text)).toEqual(['A', 'B']);
    expect(tree[0].children.map((item) => item.text)).toEqual(['A.1', 'A.2']);
    expect(tree[0].children[0].children.map((item) => item.text)).toEqual(['A.1.a']);
    expect(tree[1].children).toEqual([]);
  });

  it('nests a skipped level directly under the shallower heading', () => {
    const tree = buildOutlineTree(extractHeadings(doc(heading(1, 'A'), heading(3, 'C'))));
    expect(tree[0].children.map((item) => item.text)).toEqual(['C']);
    expect(tree[0].children[0].level).toBe(3);
  });

  it('treats a leading deep heading as a root', () => {
    const tree = buildOutlineTree(extractHeadings(doc(heading(3, 'C'), heading(4, 'D'))));
    expect(tree.map((item) => item.text)).toEqual(['C']);
    expect(tree[0].children.map((item) => item.text)).toEqual(['D']);
  });
});

describe('flattenOutline', () => {
  it('emits depth-first rows with their depth', () => {
    const tree = outlineOf(doc(heading(1, 'A'), heading(2, 'A.1'), heading(1, 'B')));
    const rows = flattenOutline(tree);
    expect(rows.map((row) => [row.item.text, row.depth])).toEqual([
      ['A', 0],
      ['A.1', 1],
      ['B', 0],
    ]);
  });

  it('flattens an empty tree to nothing', () => {
    expect(flattenOutline([])).toEqual([]);
  });

  it('omits descendants of collapsed headings but keeps the heading itself', () => {
    const tree = outlineOf(doc(heading(1, 'A'), heading(2, 'A.1'), heading(3, 'A.1.1'), heading(1, 'B')));
    const rows = flattenOutline(tree, new Set([tree[0].children[0].id]));
    expect(rows.map((row) => row.item.text)).toEqual(['A', 'A.1', 'B']);
    // Unknown ids and leaves collapse nothing.
    expect(flattenOutline(tree, new Set(['missing']))).toHaveLength(4);
  });

  it('reports whether a heading id sits below another heading', () => {
    const tree = outlineOf(doc(heading(1, 'A'), heading(2, 'A.1'), heading(3, 'A.1.1'), heading(1, 'B')));
    expect(outlineContainsId(tree[0], tree[0].children[0].children[0].id)).toBe(true);
    expect(outlineContainsId(tree[0], tree[0].id)).toBe(false);
    expect(outlineContainsId(tree[1], tree[0].children[0].id)).toBe(false);
    expect(outlineContainsId(tree[0], null)).toBe(false);
  });
});
