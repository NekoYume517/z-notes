/**
 * Rich-text clipboard tests (schema parseDOM + clipboard helpers).
 *
 * Exercises HTML -> ProseMirror conversion through the same parser the editor
 * installs for paste, the HTML produced by `DOMSerializer` for copy, and the
 * plain-text flavour of a copy.
 */
import { describe, expect, it } from 'vitest';
import { DOMSerializer, type Node as PMNode } from 'prosemirror-model';

import { clipboardText, parsePastedHtml } from './clipboard';
import { editorSchema } from './schema';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function allNodes(root: PMNode): PMNode[] {
  const out: PMNode[] = [];
  root.descendants((node) => {
    out.push(node);
    return true;
  });
  return out;
}

function nodesOfType(root: PMNode, name: string): PMNode[] {
  return allNodes(root).filter((node) => node.type.name === name);
}

function textNodes(root: PMNode): PMNode[] {
  return allNodes(root).filter((node) => node.isText);
}

function textWithMark(root: PMNode, text: string): PMNode | undefined {
  return textNodes(root).find((node) => node.text === text);
}

function hasMark(node: PMNode, name: string): boolean {
  return node.marks.some((mark) => mark.type.name === name);
}

function parse(html: string): PMNode {
  const doc = parsePastedHtml(editorSchema, html);
  expect(() => doc.check()).not.toThrow();
  return doc;
}

function serialize(doc: PMNode): HTMLElement {
  const fragment = DOMSerializer.fromSchema(editorSchema).serializeFragment(doc.content);
  const host = document.createElement('div');
  host.appendChild(fragment);
  return host;
}

/* -------------------------------------------------------------------------- */
/* HTML -> ProseMirror                                                         */
/* -------------------------------------------------------------------------- */

describe('parsePastedHtml: common rich-text tags', () => {
  it('parses headings, paragraphs, inline marks, links, blockquote and lists', () => {
    const doc = parse(`
      <h1>标题</h1>
      <p>普通 <strong>粗体</strong>、<em>斜体</em>、<s>删除</s>、<code>code()</code>
        和 <a href="https://example.com/a" title="示例">链接</a>。</p>
      <blockquote><p>引用</p></blockquote>
      <ul><li><p>甲</p></li><li><p>乙</p></li></ul>
      <ol start="3"><li><p>丙</p></li></ol>
    `);

    const heading = nodesOfType(doc, 'heading')[0];
    expect(heading.attrs.level).toBe(1);
    expect(heading.textContent).toBe('标题');

    expect(hasMark(textWithMark(doc, '粗体')!, 'strong')).toBe(true);
    expect(hasMark(textWithMark(doc, '斜体')!, 'em')).toBe(true);
    expect(hasMark(textWithMark(doc, '删除')!, 'strike')).toBe(true);
    expect(hasMark(textWithMark(doc, 'code()')!, 'code')).toBe(true);

    const link = textWithMark(doc, '链接')!;
    const linkMark = link.marks.find((mark) => mark.type.name === 'link');
    expect(linkMark?.attrs.href).toBe('https://example.com/a');
    expect(linkMark?.attrs.title).toBe('示例');

    expect(nodesOfType(doc, 'blockquote')[0].textContent).toBe('引用');

    const bullet = nodesOfType(doc, 'bullet_list')[0];
    expect(bullet.childCount).toBe(2);
    expect(bullet.textContent).toBe('甲乙');

    const ordered = nodesOfType(doc, 'ordered_list')[0];
    expect(ordered.attrs.start).toBe(3);
    expect(ordered.textContent).toBe('丙');
  });

  it('parses code blocks with language params and preserved newlines', () => {
    const doc = parse(
      '<pre><code class="language-ts">const a = 1;\nconst b = 2;\n</code></pre>',
    );
    const code = nodesOfType(doc, 'code_block')[0];
    expect(code).toBeDefined();
    expect(code.attrs.params).toBe('ts');
    expect(code.textContent).toBe('const a = 1;\nconst b = 2;\n');
  });

  it('parses hard breaks, images, hr and tables with alignment', () => {
    const doc = parse(`
      <p>前<br>后<img src="assets/a.png" alt="图" title="标题"></p>
      <hr>
      <table>
        <thead><tr><th style="text-align:center">头</th></tr></thead>
        <tbody><tr><td align="right"><p>值</p></td></tr></tbody>
      </table>
    `);

    expect(nodesOfType(doc, 'hard_break')).toHaveLength(1);
    const image = nodesOfType(doc, 'image')[0];
    expect(image.attrs).toMatchObject({
      src: 'assets/a.png',
      alt: '图',
      title: '标题',
    });
    expect(nodesOfType(doc, 'hr')).toHaveLength(1);

    const rows = nodesOfType(doc, 'table_row');
    expect(rows).toHaveLength(2);
    const header = nodesOfType(doc, 'table_header')[0];
    expect(header.attrs.align).toBe('center');
    expect(header.textContent).toBe('头');
    const cell = nodesOfType(doc, 'table_cell')[0];
    expect(cell.attrs.align).toBe('right');
    expect(cell.textContent).toBe('值');
  });

  it('parses task lists, including exported GitHub/TipTap markup', () => {
    const own = parse(`
      <ul class="znote-task-list">
        <li class="znote-task-item" data-checked="true"><p>完成</p></li>
        <li class="znote-task-item" data-checked="false"><p>待办</p></li>
      </ul>
    `);
    const ownItems = nodesOfType(own, 'task_item');
    expect(ownItems.map((item) => item.attrs.checked)).toEqual([true, false]);
    expect(ownItems.map((item) => item.textContent)).toEqual(['完成', '待办']);

    const external = parse(
      '<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" checked> 勾选</li></ul>',
    );
    const item = nodesOfType(external, 'task_item')[0];
    expect(item).toBeDefined();
    expect(item.attrs.checked).toBe(true);
    expect(item.textContent).toContain('勾选');
  });

  it('round-trips attachment metadata through HTML attributes', () => {
    const doc = parse(
      '<p><span class="znote-attachment" data-href="assets/r.pdf" data-filename="r.pdf" data-mime="application/pdf" data-caption="说明" data-size="1234">r.pdf</span></p>',
    );
    const attachment = nodesOfType(doc, 'attachment')[0];
    expect(attachment).toBeDefined();
    expect(attachment.attrs).toEqual({
      href: 'assets/r.pdf',
      filename: 'r.pdf',
      mime: 'application/pdf',
      caption: '说明',
      size: 1234,
    });
  });
});

describe('parsePastedHtml: external HTML tolerance', () => {
  it('reads Word/Google Docs inline styles and ignores normal-weight wrappers', () => {
    const doc = parse(`
      <div class="WordSection1">
        <p class="MsoNormal"><span style="font-weight:700">粗</span><span style="font-style:italic">斜</span><span style="text-decoration: line-through">删</span></p>
      </div>
      <p class="MsoHeading2">小标题</p>
      <p><b style="font-weight:normal" id="docs-internal-guid-x"><span style="font-weight:700">真粗</span>普通</b></p>
      <p><strong style="font-weight:normal">不该粗</strong></p>
    `);

    expect(hasMark(textWithMark(doc, '粗')!, 'strong')).toBe(true);
    expect(hasMark(textWithMark(doc, '斜')!, 'em')).toBe(true);
    expect(hasMark(textWithMark(doc, '删')!, 'strike')).toBe(true);

    const heading = nodesOfType(doc, 'heading')[0];
    expect(heading.attrs.level).toBe(2);
    expect(heading.textContent).toBe('小标题');

    expect(hasMark(textWithMark(doc, '真粗')!, 'strong')).toBe(true);
    expect(hasMark(textWithMark(doc, '普通')!, 'strong')).toBe(false);
    expect(hasMark(textWithMark(doc, '不该粗')!, 'strong')).toBe(false);
  });

  it('treats a simple div as a paragraph and unwraps a div that holds blocks', () => {
    const single = parse('<div>独立段落</div>');
    const paragraphs = nodesOfType(single, 'paragraph');
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0].textContent).toBe('独立段落');

    const container = parse('<div class="WordSection1"><p>一</p><p>二</p></div>');
    expect(nodesOfType(container, 'paragraph').map((node) => node.textContent)).toEqual([
      '一',
      '二',
    ]);
    expect(container.childCount).toBe(2);
  });

  it('wraps bare inline fragments and expands unknown tags instead of dropping them', () => {
    const inline = parse('<b>加粗</b>文字');
    expect(inline.childCount).toBe(1);
    expect(inline.firstChild?.type.name).toBe('paragraph');
    expect(hasMark(textWithMark(inline, '加粗')!, 'strong')).toBe(true);
    expect(textWithMark(inline, '文字')).toBeDefined();

    const unknown = parse('<custom-tag>未知标签文本</custom-tag>');
    expect(unknown.textContent).toBe('未知标签文本');

    const bareImage = parse('<img src="https://example.com/x.png" alt="x">');
    expect(bareImage.firstChild?.type.name).toBe('paragraph');
    expect(nodesOfType(bareImage, 'image')[0].attrs.src).toBe('https://example.com/x.png');

    const lazyImage = parse(
      '<p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="https://example.com/real.png" alt="懒加载"></p>',
    );
    expect(nodesOfType(lazyImage, 'image')[0].attrs.src).toBe('https://example.com/real.png');
  });

  it('strips document metadata such as meta and style blocks', () => {
    const doc = parse(
      '<meta charset="utf-8"><style>p{color:red}</style><p>正文</p>',
    );
    expect(nodesOfType(doc, 'paragraph').map((node) => node.textContent)).toEqual(['正文']);
  });
});

/* -------------------------------------------------------------------------- */
/* ProseMirror -> HTML                                                         */
/* -------------------------------------------------------------------------- */

function sampleDoc(): PMNode {
  const paragraph = editorSchema.node('paragraph', null, [
    editorSchema.text('粗', [editorSchema.marks.strong.create()]),
    editorSchema.text('斜', [editorSchema.marks.em.create()]),
    editorSchema.text('删', [editorSchema.marks.strike.create()]),
    editorSchema.text('码', [editorSchema.marks.code.create()]),
    editorSchema.text('链', [
      editorSchema.marks.link.create({ href: 'https://example.com', title: '示例' }),
    ]),
    editorSchema.node('hard_break'),
    editorSchema.node('image', { src: 'assets/a.png', alt: '图', title: '标' }),
    editorSchema.node('attachment', {
      href: 'assets/r.pdf',
      filename: 'r.pdf',
      mime: 'application/pdf',
      caption: '说明',
      size: 1234,
    }),
  ]);
  return editorSchema.node('doc', null, [
    editorSchema.node('heading', { level: 2 }, [editorSchema.text('标题')]),
    paragraph,
    editorSchema.node('blockquote', null, [
      editorSchema.node('paragraph', null, [editorSchema.text('引用')]),
    ]),
    editorSchema.node('bullet_list', null, [
      editorSchema.node('list_item', null, [
        editorSchema.node('paragraph', null, [editorSchema.text('一')]),
      ]),
    ]),
    editorSchema.node('ordered_list', { start: 3 }, [
      editorSchema.node('list_item', null, [
        editorSchema.node('paragraph', null, [editorSchema.text('二')]),
      ]),
    ]),
    editorSchema.node('task_list', null, [
      editorSchema.node('task_item', { checked: true }, [
        editorSchema.node('paragraph', null, [editorSchema.text('任务')]),
      ]),
    ]),
    editorSchema.node('code_block', { params: 'js title' }, [editorSchema.text('let x = 1;')]),
    editorSchema.node('hr'),
    editorSchema.node('html_block', { value: '<div>raw</div>' }),
    editorSchema.node('table', null, [
      editorSchema.node('table_row', null, [
        editorSchema.node('table_header', { align: 'center' }, [
          editorSchema.node('paragraph', null, [editorSchema.text('头')]),
        ]),
      ]),
      editorSchema.node('table_row', null, [
        editorSchema.node('table_cell', { align: 'right' }, [
          editorSchema.node('paragraph', null, [editorSchema.text('体')]),
        ]),
      ]),
    ]),
  ]);
}

describe('copy HTML serialization', () => {
  it('serializes nodes and marks from toDOM with href/src/structure intact', () => {
    const host = serialize(sampleDoc());

    expect(host.querySelector('h2')?.textContent).toBe('标题');
    expect(host.querySelector('strong')?.textContent).toBe('粗');
    expect(host.querySelector('em')?.textContent).toBe('斜');
    expect(host.querySelector('s')?.textContent).toBe('删');
    expect(host.querySelector('code')?.textContent).toBe('码');
    const link = host.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://example.com');
    expect(link?.getAttribute('title')).toBe('示例');
    expect(host.querySelector('br')).not.toBeNull();
    const image = host.querySelector('img');
    expect(image?.getAttribute('src')).toBe('assets/a.png');
    expect(image?.getAttribute('alt')).toBe('图');
    expect(image?.getAttribute('title')).toBe('标');

    expect(host.querySelector('blockquote p')?.textContent).toBe('引用');
    expect(host.querySelector('ul > li > p')?.textContent).toBe('一');
    expect(host.querySelector('ol')?.getAttribute('start')).toBe('3');
    expect(host.querySelector('ul.znote-task-list li.znote-task-item')?.getAttribute('data-checked')).toBe('true');
    expect(host.querySelector('pre > code')?.className).toBe('language-js');
    expect(host.querySelector('pre > code')?.getAttribute('data-params')).toBe('js title');
    expect(host.querySelector('hr')).not.toBeNull();
    expect(host.querySelector('pre.znote-html-block')?.textContent).toBe('<div>raw</div>');
    expect(host.querySelector('table th')?.textContent).toBe('头');
    expect(host.querySelector('table td')?.textContent).toBe('体');

    const attachment = host.querySelector('span.znote-attachment');
    expect(attachment?.getAttribute('data-href')).toBe('assets/r.pdf');
    expect(attachment?.getAttribute('data-filename')).toBe('r.pdf');
    expect(attachment?.getAttribute('data-mime')).toBe('application/pdf');
    expect(attachment?.getAttribute('data-caption')).toBe('说明');
    expect(attachment?.getAttribute('data-size')).toBe('1234');
  });

  it('round-trips a copied document back through the paste parser', () => {
    const doc = sampleDoc();
    const host = serialize(doc);
    const parsed = parse(host.innerHTML);
    expect(parsed.eq(doc)).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Plain-text clipboard                                                        */
/* -------------------------------------------------------------------------- */

describe('clipboardText', () => {
  it('keeps readable text without duplicating and includes leaf labels', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [
        editorSchema.text('hello '),
        editorSchema.text('world', [editorSchema.marks.strong.create()]),
        editorSchema.node('hard_break'),
        editorSchema.text('again'),
      ]),
      editorSchema.node('paragraph', null, [
        editorSchema.text('链接', [
          editorSchema.marks.link.create({ href: 'https://example.com' }),
        ]),
        editorSchema.node('image', { src: 'assets/p.png', alt: '图片' }),
        editorSchema.node('attachment', { href: 'assets/a.pdf', filename: 'a.pdf' }),
      ]),
    ]);
    const text = clipboardText(doc.slice(0));

    for (const needle of ['hello', 'world', 'again', '链接', '图片', 'a.pdf']) {
      expect(text.split(needle).length - 1, `occurrences of ${needle}`).toBe(1);
    }
    const lines = text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines[0]).toBe('hello world');
    expect(lines).toContain('again');
    expect(lines.join('')).toContain('链接图片a.pdf');
  });
});
