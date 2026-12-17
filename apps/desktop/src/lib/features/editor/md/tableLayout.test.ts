import { describe, expect, it } from 'vitest';
import { DOMSerializer, DOMParser as PMDOMParser } from 'prosemirror-model';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from '../schema';
import { parseMarkdown } from './parse';
import { serializeMarkdown } from './serialize';
import { editorDocToMarkdown, markdownToEditorDoc, mdDocToEditorDoc } from './toEditor';
import {
  MIN_COL_WIDTH,
  MIN_ROW_HEIGHT,
  fitColumnWidths,
  normalizeColWidths,
  normalizeRowHeights,
  parseTableSidecar,
  tableSidecarFor,
} from '../tableLayout';
import {
  editorDocToSourceMarkdown,
  sourceMarkdownToEditorDoc,
} from '../source/convert';

const PLAIN = '| A | B |\n| --- | --- |\n| 1 | 2 |\n';
const LAYOUT = '| A | B |\n| --- | --- |\n| 1 | 2 |\n<!-- znotes-table {"cols":[120,200],"rows":[44]} -->\n';

function tableNode(attrs: Record<string, unknown> = {}): PMNode {
  const cell = (text: string, header: boolean) =>
    editorSchema.node(header ? 'table_header' : 'table_cell', null, [
      editorSchema.node('paragraph', null, [editorSchema.text(text)]),
    ]);
  return editorSchema.node('table', attrs, [
    editorSchema.node('table_row', null, [cell('A', true), cell('B', true)]),
    editorSchema.node('table_row', null, [cell('1', false), cell('2', false)]),
  ]);
}

function editorDoc(table: PMNode): PMNode {
  return editorSchema.nodes.doc.create(null, [table]);
}

function tableOf(doc: PMNode): PMNode {
  const table = doc.firstChild;
  if (!table || table.type.name !== 'table') throw new Error('expected table first');
  return table;
}

describe('table layout sidecar helpers', () => {
  it('formats only stored dimensions and trims trailing nulls', () => {
    expect(tableSidecarFor(null, null)).toBeNull();
    expect(tableSidecarFor([120, null], null)).toBe('<!-- znotes-table {"cols":[120]} -->');
    expect(tableSidecarFor(null, [null, 48])).toBe('<!-- znotes-table {"rows":[null,48]} -->');
    expect(tableSidecarFor([120, 200], [44])).toBe(
      '<!-- znotes-table {"cols":[120,200],"rows":[44]} -->',
    );
  });

  it('parses a valid sidecar and rejects malformed ones', () => {
    expect(parseTableSidecar('<!-- znotes-table {"cols":[120,200],"rows":[44]} -->')).toEqual({
      colWidths: [120, 200],
      rowHeights: [44],
    });
    expect(parseTableSidecar('<!-- znotes-table {"rows":[null,64]} -->')).toEqual({
      colWidths: null,
      rowHeights: [null, 64],
    });
    expect(parseTableSidecar('<!-- znotes-table {not json} -->')).toBeNull();
    expect(parseTableSidecar('<!-- znotes-table {"cols":"bad"} -->')).toBeNull();
    expect(parseTableSidecar('<!-- znotes-table {"cols":[]} -->')).toBeNull();
    expect(parseTableSidecar('<!-- something else -->')).toBeNull();
    expect(parseTableSidecar(null)).toBeNull();
  });

  it('clamps stored dimensions to the minimum sizes', () => {
    expect(MIN_COL_WIDTH).toBe(60);
    expect(MIN_ROW_HEIGHT).toBe(32);
    expect(normalizeColWidths([10, 5000, null])).toEqual([60, 2400]);
    expect(normalizeRowHeights([1, 99])).toEqual([32, 99]);
    expect(normalizeColWidths('bad')).toBeNull();
  });
});

describe('ordinary GFM tables stay byte-identical', () => {
  it('writes no sidecar when the table has no layout', () => {
    expect(editorDocToMarkdown(editorDoc(tableNode())).markdown).toBe(PLAIN);
    expect(markdownToEditorDoc(PLAIN).doc.firstChild?.attrs.colWidths).toBeNull();
    expect(markdownToEditorDoc(PLAIN).doc.firstChild?.attrs.rowHeights).toBeNull();
  });

  it('does not attach a sidecar to the parsed md document', () => {
    const mdDoc = parseMarkdown(PLAIN);
    expect(serializeMarkdown(mdDoc)).toBe(PLAIN);
    const { doc, issues } = mdDocToEditorDoc(mdDoc);
    expect(issues).toEqual([]);
    expect(tableOf(doc).attrs.colWidths).toBeNull();
    expect(editorDocToMarkdown(doc).markdown).toBe(PLAIN);
  });
});

describe('layout sidecar round-trip', () => {
  it('parses a table + comment into one table node with layout attrs', () => {
    // The Markdown layer keeps the table as a raw_block and the comment as an
    // html_block, without misreading the comment as an empty paragraph.
    const mdDoc = parseMarkdown(LAYOUT);
    const names: string[] = [];
    mdDoc.forEach((child) => names.push(child.type.name));
    expect(names).toEqual(['raw_block', 'html_block']);
    expect(serializeMarkdown(mdDoc)).toBe(LAYOUT);

    const { doc, issues } = markdownToEditorDoc(LAYOUT);
    expect(issues).toEqual([]);
    expect(doc.childCount).toBe(1);
    const table = tableOf(doc);
    expect(table.attrs.colWidths).toEqual([120, 200]);
    expect(table.attrs.rowHeights).toEqual([44]);
  });

  it('re-saves the same Markdown bytes across repeated saves', () => {
    const first = editorDocToMarkdown(markdownToEditorDoc(LAYOUT).doc).markdown;
    expect(first).toBe(LAYOUT);
    const reopened = markdownToEditorDoc(first).doc;
    expect(tableOf(reopened).attrs.colWidths).toEqual([120, 200]);
    expect(tableOf(reopened).attrs.rowHeights).toEqual([44]);
    expect(editorDocToMarkdown(reopened).markdown).toBe(LAYOUT);
  });

  it('emits a sidecar for a resized table and keeps it stable', () => {
    const markdown = editorDocToMarkdown(
      editorDoc(tableNode({ colWidths: [100, 160], rowHeights: [null, 52] })),
    ).markdown;
    expect(markdown).toBe(
      '| A | B |\n| --- | --- |\n| 1 | 2 |\n<!-- znotes-table {"cols":[100,160],"rows":[null,52]} -->\n',
    );
    const reopened = markdownToEditorDoc(markdown).doc;
    expect(tableOf(reopened).attrs.colWidths).toEqual([100, 160]);
    expect(tableOf(reopened).attrs.rowHeights).toEqual([null, 52]);
    expect(editorDocToMarkdown(reopened).markdown).toBe(markdown);
  });

  it('keeps surrounding paragraphs and blank lines intact around a sidecar table', () => {
    const source =
      'Before\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n<!-- znotes-table {"cols":[120,200]} -->\n\n\nAfter\n';
    const { doc, issues } = markdownToEditorDoc(source);
    expect(issues).toEqual([]);
    const types: string[] = [];
    doc.forEach((child) => types.push(child.type.name));
    expect(types).toEqual(['paragraph', 'table', 'paragraph', 'paragraph']);
    expect(editorDocToMarkdown(doc).markdown).toBe(source);
    // The Markdown layer keeps the raw table, the comment and the extra blank
    // lines (one empty paragraph) as separate blocks.
    const mdTypes: string[] = [];
    parseMarkdown(source).forEach((child) => mdTypes.push(child.type.name));
    expect(mdTypes).toEqual(['paragraph', 'raw_block', 'html_block', 'paragraph', 'paragraph']);
    expect(serializeMarkdown(parseMarkdown(source))).toBe(source);
  });

  it('leaves an invalid sidecar-looking comment as an ordinary HTML block', () => {
    const source = '| A | B |\n| --- | --- |\n| 1 | 2 |\n<!-- znotes-table {bad} -->\n';
    const { doc, issues } = markdownToEditorDoc(source);
    expect(issues).toEqual([]);
    const types: string[] = [];
    doc.forEach((child) => types.push(child.type.name));
    expect(types).toEqual(['table', 'html_block']);
    // The comment is kept as an ordinary editor HTML block (normal block spacing).
    const saved = editorDocToMarkdown(doc).markdown;
    expect(saved).toBe('| A | B |\n| --- | --- |\n| 1 | 2 |\n\n<!-- znotes-table {bad} -->\n');
    expect(editorDocToMarkdown(markdownToEditorDoc(saved).doc).markdown).toBe(saved);
  });

  it('keeps a layout table stable through the source-mode bridge', () => {
    const parsed = sourceMarkdownToEditorDoc(LAYOUT);
    expect(parsed.issues).toEqual([]);
    expect(tableOf(parsed.doc).attrs.colWidths).toEqual([120, 200]);
    expect(tableOf(parsed.doc).attrs.rowHeights).toEqual([44]);
    const saved = editorDocToSourceMarkdown(parsed.doc);
    expect(saved.markdown).toBe(LAYOUT);
    expect(saved.issues).toEqual([]);
    // A programmatically built table with layout has no original spelling,
    // but the canonical output must still carry the sidecar and be a fixed point.
    const canonical = editorDocToSourceMarkdown(
      editorDoc(tableNode({ colWidths: [90, 90], rowHeights: [40] })),
    );
    expect(canonical.markdown).toContain('<!-- znotes-table {"cols":[90,90],"rows":[40]} -->');
    expect(sourceMarkdownToEditorDoc(canonical.markdown).doc.eq(editorDoc(tableNode({ colWidths: [90, 90], rowHeights: [40] })))).toBe(true);
  });
});

describe('fitColumnWidths', () => {
  it('scales columns proportionally to percentages summing to 100% when they overflow', () => {
    const fitted = fitColumnWidths([233, 233, 193], 597);
    expect(fitted).not.toBeNull();
    expect(fitted).toHaveLength(3);
    expect(fitted![0].endsWith('%')).toBe(true);
    const values = fitted!.map((entry) => Number.parseFloat(entry));
    expect(values[0]).toBeCloseTo((233 / 659) * 100, 3);
    expect(values[1]).toBeCloseTo((233 / 659) * 100, 3);
    expect(values[2]).toBeCloseTo((193 / 659) * 100, 3);
    expect(values[0] + values[1] + values[2]).toBeCloseTo(100, 6);
  });

  it('keeps exact pixel widths when the table already fits or the container is unmeasured', () => {
    expect(fitColumnWidths([120, 200], 400)).toBeNull();
    expect(fitColumnWidths([120, 200], 320)).toBeNull();
    expect(fitColumnWidths([120, 200], 0)).toBeNull();
    expect(fitColumnWidths([], 100)).toBeNull();
  });
});

describe('clipboard HTML carries table layout', () => {
  it('serializes layout data attributes and parses them back', () => {
    const node = tableNode({ colWidths: [120, 200], rowHeights: [44] });
    const serializer = DOMSerializer.fromSchema(editorSchema);
    const fragment = serializer.serializeFragment(
      editorSchema.nodes.doc.create(null, [node]).content,
    );
    const host = document.createElement('div');
    host.appendChild(fragment);
    const htmlTable = host.querySelector('table')!;
    expect(htmlTable.getAttribute('data-col-widths')).toBe('[120,200]');
    expect(htmlTable.getAttribute('data-row-heights')).toBe('[44]');

    const parser = PMDOMParser.fromSchema(editorSchema);
    const parsed = parser.parse(host);
    const table = tableOf(parsed);
    expect(table.attrs.colWidths).toEqual([120, 200]);
    expect(table.attrs.rowHeights).toEqual([44]);
  });

  it('does not crash on a table without layout attributes', () => {
    const host = document.createElement('div');
    host.innerHTML = '<table><tbody><tr><td>x</td></tr></tbody></table>';
    const parsed = PMDOMParser.fromSchema(editorSchema).parse(host);
    expect(tableOf(parsed).attrs.colWidths).toBeNull();
    expect(tableOf(parsed).attrs.rowHeights).toBeNull();
  });
});


describe('table header row sidecar', () => {
  it('writes header:false only when the first row is not a header and round-trips it', () => {
    const cell = (text: string) =>
      editorSchema.node('table_cell', null, [
        editorSchema.node('paragraph', null, [editorSchema.text(text)]),
      ]);
    const table = editorSchema.node('table', { headerRow: false }, [
      editorSchema.node('table_row', null, [cell('A'), cell('B')]),
      editorSchema.node('table_row', null, [cell('1'), cell('2')]),
    ]);
    const gfm = serializerOf(table);
    expect(gfm).toContain('"header":false');
    const lines = gfm.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const sidecar = parseTableSidecar(lines[lines.length - 1]);
    expect(sidecar?.headerRow).toBe(false);
    const back = markdownToEditorDoc(gfm).doc;
    const restored = back.firstChild!;
    expect(restored.type.name).toBe('table');
    expect(restored.attrs.headerRow).toBe(false);
    expect(restored.child(0).child(0).type.name).toBe('table_cell');
    expect(restored.child(0).child(1).type.name).toBe('table_cell');

    // Default header tables keep writing no header key.
    const plain = serializerOf(tableNode());
    expect(plain).not.toContain('"header"');
  });
});

function serializerOf(table: PMNode): string {
  const doc = editorSchema.nodes.doc.create(null, [table]);
  return editorDocToMarkdown(doc).markdown;
}
