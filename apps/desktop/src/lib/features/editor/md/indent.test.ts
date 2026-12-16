import { describe, expect, it } from 'vitest';
import { parseMarkdown } from './parse';
import { serializeMarkdown } from './serialize';
import { editorDocToMarkdown, markdownToEditorDoc } from './toEditor';
import { editorSchema } from '../schema';
import { editorDocToSourceMarkdown, sourceMarkdownToEditorDoc } from '../source/convert';

function paragraph(text: string) {
  return editorSchema.node('paragraph', null, [editorSchema.text(text)]);
}
function listItem(...blocks: ReturnType<typeof paragraph>[]) {
  return editorSchema.node('list_item', null, blocks);
}
function taskItem(text: string, children: unknown[] = []) {
  const content = [paragraph(text), ...(children as never[])];
  return editorSchema.node('task_item', { checked: false }, content);
}

describe('standard Markdown indentation semantics', () => {
  it('does not store leading spaces on ordinary paragraphs as block indentation', () => {
    for (const source of ['  hello\n', '   hello\n']) {
      const doc = parseMarkdown(source);
      expect(doc.childCount).toBe(1);
      expect(doc.firstChild?.type.name).toBe('paragraph');
      expect(doc.firstChild?.attrs.indent).toBeUndefined();
      expect(doc.firstChild?.textContent).toBe('hello');
      // CommonMark strips the optional 1-3 leading spaces on output.
      expect(serializeMarkdown(doc)).toBe('hello\n');
    }
  });

  it('restores four-space indented code blocks at a block start', () => {
    const input = '    const a = 1;\n    let b = 2;\n';
    const doc = parseMarkdown(input);
    expect(doc.firstChild?.type.name).toBe('code_block');
    expect(serializeMarkdown(doc)).toBe('```\nconst a = 1;\nlet b = 2;\n```\n');
    expect(editorDocToMarkdown(markdownToEditorDoc(input).doc).markdown).toBe(
      '```\nconst a = 1;\nlet b = 2;\n```\n',
    );
  });

  it('does not read a four-space ATX line as a heading', () => {
    const doc = parseMarkdown('    # not a heading\n');
    expect(doc.firstChild?.type.name).toBe('code_block');
  });

  it('round-trips nested bullet lists with the two-space content column', () => {
    const input = '- parent\n  - child\n';
    expect(serializeMarkdown(parseMarkdown(input))).toBe(input);
    const editorDoc = markdownToEditorDoc(input).doc;
    expect(editorDocToMarkdown(editorDoc).markdown).toBe(input);
  });

  it('round-trips nested ordered lists using the parent content column', () => {
    const input = '1. parent\n   - child\n';
    expect(serializeMarkdown(parseMarkdown(input))).toBe(input);
    const editorDoc = markdownToEditorDoc(input).doc;
    expect(editorDocToMarkdown(editorDoc).markdown).toBe(input);
  });

  it('writes nested lists produced by list commands at the content column', () => {
    const bulletDoc = editorSchema.node('doc', null, [
      editorSchema.node('bullet_list', null, [
        listItem(paragraph('one'), editorSchema.node('bullet_list', null, [listItem(paragraph('two'))])),
      ]),
    ]);
    expect(editorDocToMarkdown(bulletDoc).markdown).toBe('- one\n  - two\n');

    const orderedDoc = editorSchema.node('doc', null, [
      editorSchema.node('ordered_list', null, [
        listItem(paragraph('one'), editorSchema.node('bullet_list', null, [listItem(paragraph('two'))])),
      ]),
    ]);
    expect(editorDocToMarkdown(orderedDoc).markdown).toBe('1. one\n   - two\n');
  });

  it('writes nested task lists as GFM task items with the parent content column', () => {
    const nested = editorSchema.node('task_list', null, [
      taskItem('child') as never,
    ]);
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('task_list', null, [taskItem('parent', [nested]) as never]),
    ]);
    expect(editorDocToMarkdown(doc).markdown).toBe('- [ ] parent\n  - [ ] child\n');
  });

  it('shows only list nesting in the source view and round-trips it', () => {
    const doc = editorSchema.node('doc', null, [
      paragraph('plain'),
      editorSchema.node('bullet_list', null, [
        listItem(paragraph('one'), editorSchema.node('bullet_list', null, [listItem(paragraph('two'))])),
      ]),
    ]);
    const source = editorDocToSourceMarkdown(doc).markdown;
    expect(source).toBe('plain\n\n- one\n  - two\n');
    const back = sourceMarkdownToEditorDoc(source).doc;
    expect(back.child(0).type.name).toBe('paragraph');
    expect(back.child(0).textContent).toBe('plain');
    expect(back.child(1).type.name).toBe('bullet_list');
    expect(back.child(1).firstChild?.lastChild?.type.name).toBe('bullet_list');
    expect(back.child(1).firstChild?.lastChild?.textContent).toBe('two');
  });
});
