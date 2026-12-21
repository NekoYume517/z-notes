import { describe, expect, it } from 'vitest';
import { EditorState } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from './schema';
import { markdownToEditorDoc } from './md/toEditor';
import { remoteDocumentDiff } from './remoteDocDiff';

function paragraph(...children: PMNode[]): PMNode {
  return editorSchema.node('paragraph', null, children);
}

function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}

function applyDiff(before: PMNode, after: PMNode): PMNode {
  const diff = remoteDocumentDiff(before, after);
  if (!diff) return before;
  const tr = EditorState.create({ doc: before }).tr.replace(diff.from, diff.to, diff.slice);
  return tr.doc;
}

describe('remoteDocumentDiff', () => {
  it('returns null for identical documents', () => {
    const a = doc(paragraph(editorSchema.text('same')));
    const b = doc(paragraph(editorSchema.text('same')));
    expect(remoteDocumentDiff(a, a)).toBeNull();
    expect(remoteDocumentDiff(a, b)).toBeNull();
  });

  it('replaces only the changed text range inside one paragraph', () => {
    const before = doc(paragraph(editorSchema.text('hello world')));
    const after = doc(paragraph(editorSchema.text('hello brave world')));
    const diff = remoteDocumentDiff(before, after)!;
    expect(diff).not.toBeNull();
    // "hello " is shared, " world" is the shared suffix; only "brave " is new.
    expect(diff.from).toBe(7);
    expect(diff.to).toBe(7);
    expect(applyDiff(before, after).eq(after)).toBe(true);
  });

  it('keeps untouched top-level blocks as the same node objects', () => {
    const first = paragraph(editorSchema.text('first'));
    const second = paragraph(editorSchema.text('second'));
    const third = paragraph(editorSchema.text('third'));
    const before = doc(first, second, third);
    const after = doc(
      first,
      paragraph(editorSchema.text('second edited')),
      third,
    );
    const result = applyDiff(before, after);
    expect(result.eq(after)).toBe(true);
    expect(result.child(0)).toBe(first);
    expect(result.child(2)).toBe(third);
    expect(result.child(1)).not.toBe(second);
  });

  it('handles ambiguous repeated-character insertions and deletions', () => {
    const aaa = doc(paragraph(editorSchema.text('aaa')));
    const aaaa = doc(paragraph(editorSchema.text('aaaa')));
    expect(applyDiff(aaa, aaaa).eq(aaaa)).toBe(true);
    expect(applyDiff(aaaa, aaa).eq(aaa)).toBe(true);

    const ab = doc(paragraph(editorSchema.text('abc')));
    const abx = doc(paragraph(editorSchema.text('abXbc')));
    expect(applyDiff(ab, abx).eq(abx)).toBe(true);
    expect(applyDiff(abx, ab).eq(ab)).toBe(true);
  });

  it('handles start/end edits, empty paragraphs and whole-document replacement', () => {
    const cases: Array<[string, string]> = [
      ['abc', 'xbc'],
      ['abc', 'abx'],
      ['abc', 'ab'],
      ['ab', 'abc'],
      ['abc', ''],
      ['', 'abc'],
      ['', ''],
      ['one\n\ntwo', 'one\n\ntwo three'],
      ['one\n\ntwo', 'zero\n\none\n\ntwo'],
      ['one\n\ntwo', 'one'],
      ['one', 'one\n\ntwo\n\nthree'],
      ['a\n\nb\n\nc', 'a\n\nc'],
    ];
    for (const [left, right] of cases) {
      const before = markdownToEditorDoc(left).doc;
      const after = markdownToEditorDoc(right).doc;
      expect(applyDiff(before, after).eq(after), `${left} -> ${right}`).toBe(true);
    }
  });

  it('preserves marks and nested blocks through a minimal replacement', () => {
    const strong = editorSchema.marks.strong.create();
    const link = editorSchema.marks.link.create({ href: 'https://example.com' });
    const before = doc(
      paragraph(editorSchema.text('plain '), editorSchema.text('bold', [strong])),
      paragraph(editorSchema.text('link', [link])),
    );
    const after = doc(
      paragraph(editorSchema.text('plain '), editorSchema.text('bolder', [strong])),
      paragraph(editorSchema.text('link', [link])),
    );
    const result = applyDiff(before, after);
    expect(result.eq(after)).toBe(true);
    // The untouched second paragraph (with its link mark) is reused.
    expect(result.child(1)).toBe(before.child(1));
  });

  it('handles headings, lists, callouts, details, code blocks and tables', () => {
    const beforeMd = [
      '# Title',
      '',
      '- one',
      '- two',
      '',
      '> quote',
      '',
      '```js',
      'const a = 1;',
      '```',
      '',
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      ':::info',
      'callout body',
      ':::',
      '',
      '<details markdown="1">',
      '<summary>More</summary>',
      '',
      'inside',
      '',
      '</details>',
    ].join('\n');
    const afterMd = beforeMd
      .replace('const a = 1;', 'const a = 2;')
      .replace('| 1 | 2 |', '| 1 | 3 |')
      .replace('callout body', 'callout edited')
      .replace('inside', 'inside edited')
      .replace('- two', '- two changed');
    const before = markdownToEditorDoc(beforeMd).doc;
    const after = markdownToEditorDoc(afterMd).doc;
    expect(before.eq(after)).toBe(false);
    const result = applyDiff(before, after);
    expect(result.eq(after)).toBe(true);
    // The heading before the first edit stays the same node object.
    expect(result.child(0)).toBe(before.child(0));
  });
});
