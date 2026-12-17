import { describe, expect, it } from 'vitest';

import { parseMarkdown } from './parse';
import { serializeMarkdown } from './serialize';
import { editorDocToMarkdown, markdownToEditorDoc } from './toEditor';

const roundtrip = (markdown: string): string =>
  serializeMarkdown(parseMarkdown(markdown));

describe('Docmost callouts', () => {
  it('round-trips a canonical callout byte-for-byte', () => {
    const source = ':::info\n信息\n:::\n';
    expect(roundtrip(source)).toBe(source);
    const doc = parseMarkdown(source);
    expect(doc.firstChild?.type.name).toBe('callout');
    expect(doc.firstChild?.attrs.type).toBe('info');
    expect(doc.firstChild?.textContent).toBe('信息');
    expect(editorDocToMarkdown(markdownToEditorDoc(source).doc).markdown).toBe(source);
  });

  it('supports all Docmost callout types and unknown types', () => {
    for (const type of ['default', 'info', 'note', 'success', 'warning', 'danger', 'custom']) {
      const source = `:::${type}\n内容 ${type}\n:::\n`;
      expect(roundtrip(source)).toBe(source);
      expect(parseMarkdown(source).firstChild?.attrs.type).toBe(type);
    }
  });

  it('accepts a one-line callout and keeps block content inside', () => {
    const source = ':::info 信息 :::\n';
    expect(roundtrip(source)).toBe(':::info\n信息\n:::\n');
    const multi = ':::note\n第一段\n\n- 一\n- 二\n\n> 引用\n\n```js\nconst x = 1;\n```\n:::\n';
    expect(roundtrip(multi)).toBe(multi);
    const block = parseMarkdown(multi).firstChild!;
    expect(block.type.name).toBe('callout');
    expect(block.childCount).toBe(4);
    expect(block.child(1).type.name).toBe('bullet_list');
    expect(block.child(3).type.name).toBe('code_block');
  });

  it('ignores ::: inside code fences and supports nested callouts', () => {
    const fenced = ':::info\n```md\n:::warning\nnot a callout\n:::\n```\n:::\n';
    expect(roundtrip(fenced)).toBe(fenced);
    const nested = ':::info\n外层\n:::note\n内层\n:::\n:::\n';
    expect(roundtrip(nested)).toBe(nested);
    const outer = parseMarkdown(nested).firstChild!;
    expect(outer.type.name).toBe('callout');
    expect(outer.lastChild?.type.name).toBe('callout');
  });

  it('keeps blank-line spacing around callouts', () => {
    const source = '前文\n\n:::info\n信息\n:::\n\n后文\n';
    expect(roundtrip(source)).toBe(source);
    const doc = parseMarkdown(source);
    expect(doc.child(0).type.name).toBe('paragraph');
    expect(doc.child(1).type.name).toBe('callout');
    expect(doc.child(1).attrs.blankBefore).toBe(true);
    expect(doc.child(2).type.name).toBe('paragraph');
  });
});

describe('Docmost toggle details', () => {
  const canonical = `<details markdown="1">
<summary>还有一个事。</summary>

事情内容

</details>
`;

  it('parses canonical details into summary + content and round-trips exactly', () => {
    expect(roundtrip(canonical)).toBe(canonical);
    const doc = parseMarkdown(canonical);
    const details = doc.firstChild!;
    expect(details.type.name).toBe('details');
    expect(details.attrs.open).toBe(false);
    expect(details.child(0).type.name).toBe('details_summary');
    expect(details.child(0).textContent).toBe('还有一个事。');
    expect(details.child(1).type.name).toBe('details_content');
    expect(details.child(1).textContent).toBe('事情内容');
    expect(editorDocToMarkdown(markdownToEditorDoc(canonical).doc).markdown).toBe(canonical);
  });

  it('supports open attribute, inline summary markdown and multiple body blocks', () => {
    const source = `<details markdown="1" open>
<summary>**标题** 与 \`代码\`</summary>

第一段

- 列表

</details>
`;
    expect(roundtrip(source)).toBe(source);
    const details = parseMarkdown(source).firstChild!;
    expect(details.attrs.open).toBe(true);
    expect(details.child(0).childCount).toBeGreaterThan(1);
    expect(details.child(1).childCount).toBe(2);
  });

  it('supports nested details, code fences containing tags, and callouts in body', () => {
    const nested = `<details markdown="1">
<summary>外层</summary>

\`\`\`html
<details>
</details>
\`\`\`

:::note
嵌套提示
:::

<details markdown="1">
<summary>内层</summary>

内层正文

</details>

</details>
`;
    expect(roundtrip(nested)).toBe(nested);
    const outer = parseMarkdown(nested).firstChild!;
    expect(outer.type.name).toBe('details');
    const names: string[] = [];
    outer.child(1).forEach((child) => names.push(child.type.name));
    expect(names).toEqual(['code_block', 'callout', 'details']);
  });

  it('handles plain <details> without markdown attr and missing summary/body', () => {
    const doc = parseMarkdown('<details>\n<summary>标题</summary>\n\n正文\n</details>');
    expect(doc.firstChild?.type.name).toBe('details');
    expect(doc.firstChild?.child(0).textContent).toBe('标题');
    const output = roundtrip('<details>\n<summary>标题</summary>\n\n正文\n</details>');
    expect(output).toBe('<details markdown="1">\n<summary>标题</summary>\n\n正文\n\n</details>\n');
    const empty = parseMarkdown('<details markdown="1">\n</details>\n');
    expect(empty.firstChild?.type.name).toBe('details');
    expect(roundtrip('<details markdown="1">\n</details>\n')).toContain('<details markdown="1">');
  });

  it('does not treat <details> inside code fences as a toggle', () => {
    const source = '```html\n<details>\n<summary>x</summary>\n</details>\n```\n';
    expect(roundtrip(source)).toBe(source);
    expect(parseMarkdown(source).firstChild?.type.name).toBe('code_block');
  });

  it('keeps raw unknown HTML blocks preserved', () => {
    const source = '<section>raw</section>\n';
    expect(roundtrip(source)).toBe(source);
    expect(parseMarkdown(source).firstChild?.type.name).toBe('html_block');
  });
});
