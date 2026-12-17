import { describe, expect, it } from 'vitest';
import { DOMParser, Slice, type Node as PMNode } from 'prosemirror-model';

import { editorSchema } from '../schema';
import { clipboardText } from '../clipboard';
import { editorDocToSourceMarkdown, sourceMarkdownToEditorDoc } from '../source/convert';
import { editorDocToMarkdown, markdownToEditorDoc } from './toEditor';

function nodesOfType(doc: PMNode, name: string): PMNode[] {
  const out: PMNode[] = [];
  doc.descendants((node) => {
    if (node.type.name === name) out.push(node);
    return true;
  });
  return out;
}

describe('wiki embed Markdown round-trip', () => {
  it('converts ![[…]] text into wiki_embed atoms and back byte-identically', () => {
    const markdown = '前文 ![[目标笔记#小节|别名]] 后文\n\n![[photo.png]]\n';
    const { doc, issues } = markdownToEditorDoc(markdown);
    expect(issues).toEqual([]);
    const embeds = nodesOfType(doc, 'wiki_embed');
    expect(embeds.map((node) => node.attrs.raw)).toEqual([
      '![[目标笔记#小节|别名]]',
      '![[photo.png]]',
    ]);
    expect(doc.textContent).toBe('前文  后文');

    const back = editorDocToMarkdown(doc);
    expect(back.markdown).toBe(markdown);
    const again = markdownToEditorDoc(back.markdown);
    expect(again.doc.eq(doc)).toBe(true);
  });

  it('keeps embeds inside headings, lists and marked text', () => {
    const markdown = '# 标题 ![[甲]]\n\n- 项目 ![[乙]]\n\n**粗体 ![[丙]]**\n';
    const { doc } = markdownToEditorDoc(markdown);
    const embeds = nodesOfType(doc, 'wiki_embed');
    expect(embeds.map((node) => node.attrs.raw)).toEqual(['![[甲]]', '![[乙]]', '![[丙]]']);
    expect(editorDocToMarkdown(doc).markdown).toBe(markdown);
  });

  it('does not convert embeds inside code spans or fenced code blocks', () => {
    const markdown = '`![[inline]]`\n\n```\n![[block]]\n```\n';
    const { doc } = markdownToEditorDoc(markdown);
    expect(nodesOfType(doc, 'wiki_embed')).toEqual([]);
    expect(doc.textContent).toContain('![[inline]]');
    expect(doc.textContent).toContain('![[block]]');
  });

  it('leaves empty embeds as literal text', () => {
    const markdown = '![[]] 与 ![[]]\n';
    const { doc } = markdownToEditorDoc(markdown);
    expect(nodesOfType(doc, 'wiki_embed')).toEqual([]);
  });

  it('round-trips through the source-mode bridge without lossy issues', () => {
    const markdown = '说明 ![[目标笔记#介绍]] 结束\n';
    const source = sourceMarkdownToEditorDoc(markdown);
    expect(nodesOfType(source.doc, 'wiki_embed').map((node) => node.attrs.raw)).toEqual([
      '![[目标笔记#介绍]]',
    ]);
    const back = editorDocToSourceMarkdown(source.doc, markdown);
    expect(back.issues.filter((issue) => issue.kind === 'lossy_roundtrip')).toEqual([]);
    expect(back.markdown).toBe(markdown);
    expect(editorDocToSourceMarkdown(source.doc).markdown).toBe(markdown);
  });

  it('writes the raw spelling to clipboard plain text', () => {
    const { doc } = markdownToEditorDoc('前 ![[目标]] 后\n');
    const slice = new Slice(doc.content, 0, 0);
    expect(clipboardText(slice)).toContain('![[目标]]');
  });

  it('parses clipboard HTML back into a wiki_embed atom', () => {
    const dom = document.createElement('div');
    dom.innerHTML =
      '<p><span class="znote-wiki-embed" data-wiki-embed="![[目标]]">![[目标]]</span></p>';
    const parsed = DOMParser.fromSchema(editorSchema).parse(dom);
    expect(nodesOfType(parsed, 'wiki_embed').map((node) => node.attrs.raw)).toEqual([
      '![[目标]]',
    ]);
  });
});
