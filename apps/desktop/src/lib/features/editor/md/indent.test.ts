import { describe, expect, it } from 'vitest';
import { parseMarkdown } from './parse';
import { serializeMarkdown } from './serialize';
import { editorDocToMarkdown, markdownToEditorDoc } from './toEditor';
import { editorSchema } from '../schema';
import { editorDocToSourceMarkdown, sourceMarkdownToEditorDoc } from '../source/convert';

function editorSchemaParagraph(text: string, indent: number) {
  return editorSchema.node('doc', null, [
    editorSchema.node('paragraph', { indent }, [editorSchema.text(text)]),
  ]);
}

describe('block indentation round-trip', () => {
  it('parses and writes a paragraph indented by two spaces per level', () => {
    for (const source of ['  hello\n', '    hello\n', '      hello\n']) {
      const doc = parseMarkdown(source);
      expect(doc.childCount).toBe(1);
      const paragraph = doc.firstChild!;
      expect(paragraph.type.name).toBe('paragraph');
      expect(paragraph.attrs.indent).toBe(source.indexOf('hello') / 2);
      expect(paragraph.textContent).toBe('hello');
      expect(serializeMarkdown(doc)).toBe(source);
    }
  });

  it('keeps every line of a multi-line indented paragraph at the same prefix', () => {
    const source = '    first line\n    second line\n';
    const doc = parseMarkdown(source);
    expect(doc.firstChild?.textContent).toBe('first line\nsecond line');
    expect(serializeMarkdown(doc)).toBe(source);
    expect(editorDocToMarkdown(markdownToEditorDoc(source).doc).markdown).toBe(source);
  });

  it('preserves inline formatting and escaping inside an indented paragraph', () => {
    const source = '  **bold** and [link](https://example.org)\n';
    expect(serializeMarkdown(parseMarkdown(source))).toBe(source);
    expect(editorDocToMarkdown(markdownToEditorDoc(source).doc).markdown).toBe(source);

    const paragraphDoc = markdownToEditorDoc('    \\# not a heading\n').doc;
    expect(paragraphDoc.firstChild?.type.name).toBe('paragraph');
    expect(paragraphDoc.firstChild?.attrs.indent).toBe(2);
    expect(editorDocToMarkdown(paragraphDoc).markdown).toBe('    \\# not a heading\n');
    const escaped = editorDocToMarkdown(
      editorSchemaParagraph('# not a heading', 2),
    ).markdown;
    expect(escaped).toBe('    \\# not a heading\n');
    expect(markdownToEditorDoc(escaped).doc.firstChild?.type.name).toBe('paragraph');
    expect(markdownToEditorDoc(escaped).doc.firstChild?.attrs.indent).toBe(2);
  });

  it('indents headings with the same two-space prefix', () => {
    for (const source of ['  # Title\n', '    ## Sub title\n']) {
      const doc = parseMarkdown(source);
      const heading = doc.firstChild!;
      expect(heading.type.name).toBe('heading');
      expect(heading.textContent).toBe(source.includes('Title') ? 'Title' : 'Sub title');
      expect(serializeMarkdown(doc)).toBe(source);
      expect(editorDocToMarkdown(markdownToEditorDoc(source).doc).markdown).toBe(source);
    }
  });

  it('keeps the two-space prefix when an indented paragraph follows another block', () => {
    const source = 'intro\n\n    indented paragraph\n';
    const doc = parseMarkdown(source);
    expect(doc.childCount).toBe(2);
    expect(doc.child(1).type.name).toBe('paragraph');
    expect(doc.child(1).attrs.indent).toBe(2);
    expect(serializeMarkdown(doc)).toBe(source);
  });

  it('shows two spaces per level in the source view and round-trips edits', () => {
    const doc = editorSchemaParagraph('moved right', 2);
    const source = editorDocToSourceMarkdown(doc).markdown;
    expect(source).toBe('    moved right\n');
    const back = sourceMarkdownToEditorDoc(source).doc;
    expect(back.childCount).toBe(1);
    expect(back.firstChild?.attrs.indent).toBe(2);
    expect(back.textContent).toBe('moved right');
    expect(editorSchema.nodes.paragraph.spec.attrs?.indent?.default).toBe(0);
  });
});
