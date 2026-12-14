/**
 * Attachment Markdown round-trip (node N48).
 *
 * The contract: an attachment reference is ordinary CommonMark, and
 * `parse → serialize → parse` is stable for every shape the backend can hand
 * the editor (`assets/x.png`, `../a/assets/x.pdf`, CJK names, spaces,
 * parentheses, `[`/`]` in names, a MIME title or none).
 *
 * These tests drive the real parser and serializer (not a copy of the rule),
 * so a regression in either half fails here.
 */
import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import { mdSchema, parseMarkdown } from './parse';
import { serializeMarkdown } from './serialize';
import {
  escapeLinkText,
  escapeTitle,
  hasUnbalancedParens,
  isAttachmentHref,
  mimeFromTitle,
  needsAngleDestination,
  parseWidthRef,
  renderAttachmentMarkdown,
  renderDestination,
  renderImageMarkdown,
  renderLinkMarkdown,
  stripWidthRef,
  withWidthRef,
} from './attachment-markdown';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

/** Inline nodes of the document's first paragraph. */
function firstParagraph(doc: PMNode): PMNode[] {
  const out: PMNode[] = [];
  doc.child(0).forEach((child) => out.push(child));
  return out;
}

/** The attachment nodes anywhere in the document, in order. */
function attachments(doc: PMNode): PMNode[] {
  const out: PMNode[] = [];
  doc.descendants((node) => {
    if (node.type.name === 'attachment') out.push(node);
    return true;
  });
  return out;
}

/** Parse, serialize, parse again; returns both docs and the middle text. */
function roundtrip(source: string): { first: PMNode; text: string; second: PMNode } {
  const first = parseMarkdown(source);
  const text = serializeMarkdown(first);
  const second = parseMarkdown(text);
  return { first, text, second };
}

/* -------------------------------------------------------------------------- */
/* Pure rendering rules                                                        */
/* -------------------------------------------------------------------------- */

describe('attachment markdown spelling', () => {
  it('renders an image reference as ![alt](href)', () => {
    expect(
      renderImageMarkdown({ href: 'assets/x-1a2b3c4d.png', text: '图', title: null }),
    ).toBe('![图](assets/x-1a2b3c4d.png)');
  });

  it('keeps an empty image alt empty', () => {
    expect(
      renderImageMarkdown({ href: 'assets/x.png', text: '', title: null }),
    ).toBe('![](assets/x.png)');
  });

  it('renders a card reference as a titled link', () => {
    expect(
      renderLinkMarkdown({
        href: 'assets/r-1a2b3c4d.pdf',
        text: 'r-1a2b3c4d.pdf',
        title: 'application/pdf',
      }),
    ).toBe('[r-1a2b3c4d.pdf](assets/r-1a2b3c4d.pdf "application/pdf")');
  });

  it('omits the title when there is none', () => {
    expect(
      renderLinkMarkdown({ href: 'assets/b.zip', text: 'b.zip', title: null }),
    ).toBe('[b.zip](assets/b.zip)');
  });

  it('wraps destinations with spaces or unbalanced parentheses in angle brackets', () => {
    expect(needsAngleDestination('assets/a b.pdf')).toBe(true);
    expect(needsAngleDestination('assets/图 1.pdf')).toBe(true);
    expect(needsAngleDestination('assets/图(1.pdf')).toBe(true);
    expect(needsAngleDestination('assets/图1).pdf')).toBe(true);
    expect(needsAngleDestination('assets/x.pdf')).toBe(false);
    expect(needsAngleDestination('../a/assets/x.pdf')).toBe(false);
    expect(needsAngleDestination('assets/报告.pdf')).toBe(false);

    expect(
      renderLinkMarkdown({ href: 'assets/季度 报告.pdf', text: '季度 报告.pdf', title: null }),
    ).toBe('[季度 报告.pdf](<assets/季度 报告.pdf>)');
  });

  it('leaves balanced parentheses and angle brackets bare', () => {
    // `<` and `>` are legal *inside* a bare destination but cannot appear
    // between the angle brackets at all, so they must not trigger `<…>`.
    expect(needsAngleDestination('a>b.md')).toBe(false);
    expect(needsAngleDestination('a<b.md')).toBe(false);
    expect(needsAngleDestination('https://en.wikipedia.org/wiki/Foo_(bar)')).toBe(false);
    expect(needsAngleDestination('a(b)c.md')).toBe(false);
    expect(renderDestination('a>b.md')).toBe('a>b.md');
    expect(renderDestination('https://en.wikipedia.org/wiki/Foo_(bar)')).toBe(
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    );
  });

  it('detects unbalanced parentheses at any prefix', () => {
    expect(hasUnbalancedParens('a)b.md')).toBe(true);
    expect(hasUnbalancedParens('a(b.md')).toBe(true);
    expect(hasUnbalancedParens('a(b)c.md')).toBe(false);
    expect(hasUnbalancedParens('Foo_(bar)')).toBe(false);
    expect(hasUnbalancedParens('a((b)).md')).toBe(false);
    expect(hasUnbalancedParens('plain.md')).toBe(false);
  });

  it('degrades whitespace + < or > lossily instead of losing the link', () => {
    // Neither spelling is exact: `<…>` cannot hold `>` and a bare destination
    // cannot hold whitespace. The whitespace is percent-encoded, so the
    // re-parsed href differs from the original — a documented loss.
    expect(needsAngleDestination('a>b c.md')).toBe(false);
    expect(renderDestination('a>b c.md')).toBe('a>b%20c.md');
    expect(renderDestination('a b>c.md')).toBe('a%20b>c.md');
    // Unbalanced parentheses alongside `<`/`>` are encoded too.
    expect(renderDestination('a)b>c.md')).toBe('a%29b>c.md');
    expect(renderDestination('a(b>c.md')).toBe('a%28b>c.md');
  });

  it('escapes only the brackets in link text and only quotes in titles', () => {
    expect(escapeLinkText('报告 [草稿]')).toBe('报告 \\[草稿\\]');
    expect(escapeLinkText('a\\b')).toBe('a\\\\b');
    expect(escapeLinkText('a*b_c`d')).toBe('a*b_c`d');
    expect(escapeTitle('a"b\\c')).toBe('a\\"b\\\\c');
    expect(renderDestination('assets/a b.pdf')).toBe('<assets/a b.pdf>');
  });

  it('classifies only relative, extension-bearing hrefs as attachments', () => {
    expect(isAttachmentHref('assets/x.pdf')).toBe(true);
    expect(isAttachmentHref('../a/assets/x.pdf')).toBe(true);
    expect(isAttachmentHref('assets/报告.pdf')).toBe(true);
    expect(isAttachmentHref('https://e.com/x.pdf')).toBe(false);
    expect(isAttachmentHref('mailto:a@b.c')).toBe(false);
    expect(isAttachmentHref('#section')).toBe(false);
    expect(isAttachmentHref('/abs/x.pdf')).toBe(false);
    expect(isAttachmentHref('notes/readme')).toBe(false);
    expect(isAttachmentHref('assets/.gitkeep')).toBe(false);
  });

  it('reads a MIME type out of a title, ignoring captions', () => {
    expect(mimeFromTitle('application/pdf')).toBe('application/pdf');
    expect(mimeFromTitle('audio/mpeg')).toBe('audio/mpeg');
    expect(mimeFromTitle('image/svg+xml')).toBe('image/svg+xml');
    expect(mimeFromTitle('系统架构')).toBeNull();
    expect(mimeFromTitle('')).toBeNull();
    expect(mimeFromTitle(null)).toBeNull();
  });

  it('routes image kinds to the image form and everything else to a link', () => {
    const ref = { href: 'assets/x-1a2b3c4d.png', text: '图', title: 'image/png' };
    expect(renderAttachmentMarkdown(ref, 'image')).toBe(
      '![图](assets/x-1a2b3c4d.png "image/png")',
    );
    for (const kind of ['pdf', 'audio', 'video', 'file', null, undefined]) {
      expect(renderAttachmentMarkdown(ref, kind)).toBe(
        '[图](assets/x-1a2b3c4d.png "image/png")',
      );
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Parse: links become attachment nodes                                        */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* Display width fragment                                                      */
/* -------------------------------------------------------------------------- */

describe('display width fragment', () => {
  it('reads a trailing integer pixel width', () => {
    expect(parseWidthRef('assets/a.jpg#znotes-w=420')).toBe(420);
    expect(parseWidthRef('assets/a.mp4#znotes-w=600')).toBe(600);
    expect(parseWidthRef('assets/a.jpg?x=1#znotes-w=300')).toBe(300);
    expect(parseWidthRef('assets/a.jpg')).toBeNull();
    expect(parseWidthRef('assets/a.jpg#znotes-w=')).toBeNull();
    expect(parseWidthRef('assets/a.jpg#znotes-w=abc')).toBeNull();
    expect(parseWidthRef('assets/a.jpg#znotes-w=0')).toBeNull();
    expect(parseWidthRef('assets/a.jpg#znotes-w=420&x=1')).toBeNull();
    expect(parseWidthRef('assets/a.jpg#other')).toBeNull();
  });

  it('strips only the exact trailing fragment, keeping other parts', () => {
    expect(stripWidthRef('assets/a.jpg#znotes-w=420')).toBe('assets/a.jpg');
    expect(stripWidthRef('assets/a.jpg?x=1#znotes-w=420')).toBe('assets/a.jpg?x=1');
    expect(stripWidthRef('assets/a.jpg#other')).toBe('assets/a.jpg#other');
    expect(stripWidthRef('assets/a.jpg')).toBe('assets/a.jpg');
    expect(stripWidthRef('assets/a.jpg#znotes-w=420&x=1')).toBe(
      'assets/a.jpg#znotes-w=420&x=1',
    );
  });

  it('writes a width, replaces an existing one, and removes it for null', () => {
    expect(withWidthRef('assets/a.jpg', 420)).toBe('assets/a.jpg#znotes-w=420');
    expect(withWidthRef('assets/a.jpg#znotes-w=300', 420.4)).toBe(
      'assets/a.jpg#znotes-w=420',
    );
    expect(withWidthRef('assets/a.jpg?x=1', 360)).toBe(
      'assets/a.jpg?x=1#znotes-w=360',
    );
    expect(withWidthRef('assets/a.jpg#znotes-w=420', null)).toBe('assets/a.jpg');
    // A non-positive width means "no explicit width" and only strips.
    expect(withWidthRef('assets/a.jpg#znotes-w=420', 0)).toBe('assets/a.jpg');
  });

  it('classifies a width-bearing reference as an attachment', () => {
    expect(isAttachmentHref('assets/clip.mp4#znotes-w=600')).toBe(true);
    expect(isAttachmentHref('assets/图.png#znotes-w=420')).toBe(true);
    expect(isAttachmentHref('https://e.com/x.mp4#znotes-w=600')).toBe(false);
  });
});

describe('parsing attachment references', () => {
  it('keeps the width fragment on href while the file name stays clean', () => {
    const doc = parseMarkdown(
      '[clip.mp4](assets/clip.mp4#znotes-w=600 "video/mp4")\n',
    );
    const [node] = attachments(doc);
    expect(node.attrs).toMatchObject({
      href: 'assets/clip.mp4#znotes-w=600',
      filename: 'clip.mp4',
      mime: 'video/mp4',
    });
  });

  it('keeps the width fragment on an untitled video link', () => {
    const doc = parseMarkdown('[clip.mp4](assets/clip.mp4#znotes-w=600)\n');
    const [node] = attachments(doc);
    expect(node.attrs).toMatchObject({
      href: 'assets/clip.mp4#znotes-w=600',
      filename: 'clip.mp4',
    });
  });

  it('keeps the width fragment on an image src', () => {
    const [node] = firstParagraph(parseMarkdown('![图](assets/图.png#znotes-w=420)\n'));
    expect(node.type.name).toBe('image');
    expect(node.attrs.src).toBe('assets/图.png#znotes-w=420');
  });

  it('turns a titled card link into one attachment atom', () => {
    const doc = parseMarkdown('[报告-1a2b3c4d.pdf](assets/报告-1a2b3c4d.pdf "application/pdf")\n');
    const nodes = firstParagraph(doc);
    expect(nodes).toHaveLength(1);
    expect(nodes[0].type.name).toBe('attachment');
    expect(nodes[0].attrs).toMatchObject({
      href: 'assets/报告-1a2b3c4d.pdf',
      filename: '报告-1a2b3c4d.pdf',
      mime: 'application/pdf',
      size: null,
    });
  });

  it('keeps the href verbatim for angle-wrapped destinations', () => {
    const doc = parseMarkdown('[季度 报告.pdf](<assets/季度 报告.pdf> "application/pdf")\n');
    const [node] = attachments(doc);
    expect(node.attrs.href).toBe('assets/季度 报告.pdf');
    expect(node.attrs.filename).toBe('季度 报告.pdf');
  });

  it('keeps a parent-relative href intact', () => {
    const doc = parseMarkdown(
      '[共享.pdf](../a/assets/共享.pdf "application/pdf")\n',
    );
    const [node] = attachments(doc);
    expect(node.attrs.href).toBe('../a/assets/共享.pdf');
  });

  it('recognises an imported attachment whose stored name carries a hash suffix', () => {
    // The Docmost/folder importer stores `a.mp4` as `a-23de8590.mp4` but
    // leaves the link label as `a.mp4`; the pair is still one attachment.
    const doc = parseMarkdown(
      '[a54917b7cad4cd88b7876327a1e6ed2e.mp4](assets/a54917b7cad4cd88b7876327a1e6ed2e-23de8590.mp4)\n',
    );
    const [node] = attachments(doc);
    expect(node.type.name).toBe('attachment');
    expect(node.attrs).toMatchObject({
      href: 'assets/a54917b7cad4cd88b7876327a1e6ed2e-23de8590.mp4',
      filename: 'a54917b7cad4cd88b7876327a1e6ed2e.mp4',
      mime: '',
    });
  });

  it('recognises a longer hash prefix and keeps the MIME title', () => {
    const doc = parseMarkdown(
      '[clip.mp4](assets/clip-0123456789abcdef0123456789abcdef.mp4 "video/mp4")\n',
    );
    const [node] = attachments(doc);
    expect(node.attrs).toMatchObject({
      filename: 'clip.mp4',
      mime: 'video/mp4',
    });
  });

  it('does not treat a hash-suffixed link with a human label as an attachment', () => {
    const doc = parseMarkdown('[点击查看](assets/report-1a2b3c4d.pdf)\n');
    expect(attachments(doc)).toHaveLength(0);
  });

  it('leaves a plain link with a human label as a link', () => {
    const doc = parseMarkdown('[点击查看报告](assets/report.pdf)\n');
    const nodes = firstParagraph(doc);
    expect(nodes.every((node) => node.type.name !== 'attachment')).toBe(true);
    expect(nodes[0].marks[0].type.name).toBe('link');
  });

  it('leaves an extension-less relative link as a link', () => {
    const doc = parseMarkdown('[说明](notes/readme)\n');
    expect(attachments(doc)).toHaveLength(0);
    expect(firstParagraph(doc)[0].marks[0].type.name).toBe('link');
  });

  it('leaves external links as links', () => {
    const doc = parseMarkdown('[a](https://e.com/x.pdf)\n');
    expect(attachments(doc)).toHaveLength(0);
  });

  it('leaves a styled link as a link', () => {
    const doc = parseMarkdown('[**报告.pdf**](assets/报告.pdf)\n');
    expect(attachments(doc)).toHaveLength(0);
    const nodes = firstParagraph(doc);
    const names = nodes.flatMap((node) => node.marks.map((mark) => mark.type.name));
    expect(names).toContain('strong');
  });

  it('leaves an image as an image node, not an attachment', () => {
    const doc = parseMarkdown('![图](assets/图.png)\n');
    const nodes = firstParagraph(doc);
    expect(nodes).toHaveLength(1);
    expect(nodes[0].type.name).toBe('image');
    expect(nodes[0].attrs).toMatchObject({ src: 'assets/图.png', alt: '图' });
  });

  it('does not fabricate a title for an untitled card link', () => {
    const doc = parseMarkdown('[bundle.zip](assets/bundle.zip)\n');
    const [node] = attachments(doc);
    expect(node.attrs.mime).toBe('');
    expect(node.attrs.caption).toBe('');
  });

  it('keeps a non-MIME link title as the attachment caption', () => {
    const doc = parseMarkdown('[report.pdf](assets/report.pdf "Weekly report")\n');
    const [node] = attachments(doc);
    expect(node.attrs).toMatchObject({
      href: 'assets/report.pdf',
      filename: 'report.pdf',
      mime: '',
      caption: 'Weekly report',
    });
  });

  it('classifies a MIME title as mime and leaves the caption empty', () => {
    const doc = parseMarkdown('[报告.pdf](assets/报告.pdf "Application/PDF")\n');
    const [node] = attachments(doc);
    expect(node.attrs.mime).toBe('application/pdf');
    expect(node.attrs.caption).toBe('');
  });

  it('keeps an angle-wrapped ordinary link destination intact', () => {
    const doc = parseMarkdown('[x](<my file.md>)\n');
    const [node] = firstParagraph(doc);
    expect(node.marks[0].attrs.href).toBe('my file.md');
  });
});

/* -------------------------------------------------------------------------- */
/* Round-trip symmetry                                                         */
/* -------------------------------------------------------------------------- */

describe('attachment markdown round-trip', () => {
  const cases: Array<{ name: string; source: string }> = [
    { name: 'image', source: '![图](assets/图-1a2b3c4d.png)\n' },
    { name: 'image with width', source: '![x](assets/a.jpg#znotes-w=420)\n' },
    {
      name: 'image with width and caption',
      source: '![架构图](assets/架构.png#znotes-w=360 "系统架构")\n',
    },
    {
      name: 'image with spaced path and width',
      source: '![图](<assets/图 1.png#znotes-w=420>)\n',
    },
    { name: 'image with caption', source: '![架构图](assets/架构.png "系统架构")\n' },
    { name: 'empty alt', source: '![](assets/x.png)\n' },
    { name: 'pdf card', source: '[报告.pdf](assets/报告.pdf "application/pdf")\n' },
    { name: 'audio card', source: '[录音.mp3](assets/录音.mp3 "audio/mpeg")\n' },
    { name: 'video card', source: '[clip.mp4](assets/clip.mp4 "video/mp4")\n' },
    {
      name: 'video card with width',
      source: '[clip.mp4](assets/clip.mp4#znotes-w=600 "video/mp4")\n',
    },
    {
      name: 'untitled video card with width',
      source: '[clip.mp4](assets/clip.mp4#znotes-w=600)\n',
    },
    { name: 'file card', source: '[数据.csv](assets/数据.csv "text/csv")\n' },
    { name: 'card without title', source: '[bundle.zip](assets/bundle.zip)\n' },
    { name: 'card with caption', source: '[report.pdf](assets/report.pdf "Weekly report")\n' },
    { name: 'card with CJK caption', source: '[周报.pdf](assets/周报.pdf "第一周进展")\n' },
    { name: 'spaces', source: '[季度 报告.pdf](<assets/季度 报告.pdf> "application/pdf")\n' },
    { name: 'balanced parentheses', source: '[图(1).png](assets/图(1).png)\n' },
    { name: 'unbalanced parentheses', source: '[图(1.png](<assets/图(1.png>)\n' },
    { name: 'angle bracket in destination', source: '[x](a>b.md)\n' },
    { name: 'parent-relative', source: '[共享.pdf](../a/assets/共享.pdf "application/pdf")\n' },
    { name: 'brackets in name', source: '[报告 \\[草稿\\].pdf](<assets/报告 [草稿].pdf> "application/pdf")\n' },
    {
      name: 'inline in a sentence',
      source: '见 [周报.pdf](assets/周报.pdf "application/pdf") 与 ![截图](assets/截图.png)。\n',
    },
    {
      name: 'two cards',
      source: '[甲.pdf](assets/甲.pdf "application/pdf") 和 [乙.pdf](assets/乙.pdf "application/pdf")\n',
    },
  ];

  for (const { name, source } of cases) {
    it(`is stable for ${name}`, () => {
      const { first, text, second } = roundtrip(source);
      // Serialization reproduces the source bytes exactly.
      expect(text).toBe(source);
      // Re-parsing yields the same document JSON, so the representation is
      // stable rather than merely re-printable.
      expect(second.toJSON()).toEqual(first.toJSON());
    });
  }

  it('is stable for a document with every shape at once', () => {
    const source = [
      '# 附件',
      '',
      '![图](assets/图.png)',
      '',
      '[报告.pdf](assets/报告.pdf "application/pdf")',
      '',
      '普通文字与 [外链](https://example.com)。',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
    ].join('\n');
    const { first, text, second } = roundtrip(source);
    expect(text).toBe(source);
    expect(second.toJSON()).toEqual(first.toJSON());
  });

  it('preserves an attachment node through build → serialize → parse', () => {
    const node = mdSchema.nodes.attachment.create({
      href: 'assets/报告-1a2b3c4d.pdf',
      filename: '报告-1a2b3c4d.pdf',
      mime: 'application/pdf',
      caption: '',
      size: 1234,
    });
    const doc = mdSchema.nodes.doc.create({ eol: '\n' }, [
      mdSchema.nodes.paragraph.create(null, [node]),
    ]);
    const text = serializeMarkdown(doc);
    expect(text).toBe('[报告-1a2b3c4d.pdf](assets/报告-1a2b3c4d.pdf "application/pdf")\n');

    const reparsed = parseMarkdown(text);
    const [back] = attachments(reparsed);
    // Size is never stored in Markdown; everything else round-trips.
    expect(back.attrs).toMatchObject({
      href: 'assets/报告-1a2b3c4d.pdf',
      filename: '报告-1a2b3c4d.pdf',
      mime: 'application/pdf',
      caption: '',
      size: null,
    });
  });

  it('round-trips an imported card whose label omits the stored hash suffix', () => {
    const doc = parseMarkdown('[clip.mp4](assets/clip-0123456789abcdef.mp4)\n');
    const text = serializeMarkdown(doc);
    expect(text).toBe('[clip.mp4](assets/clip-0123456789abcdef.mp4)\n');
    const [back] = attachments(parseMarkdown(text));
    expect(back.attrs).toMatchObject({
      href: 'assets/clip-0123456789abcdef.mp4',
      filename: 'clip.mp4',
    });
  });

  it('writes the caption when a card has no MIME type', () => {
    const node = mdSchema.nodes.attachment.create({
      href: 'assets/report.pdf',
      filename: 'report.pdf',
      mime: '',
      caption: 'Weekly report',
      size: null,
    });
    const doc = mdSchema.nodes.doc.create({ eol: '\n' }, [
      mdSchema.nodes.paragraph.create(null, [node]),
    ]);
    expect(serializeMarkdown(doc)).toBe('[report.pdf](assets/report.pdf "Weekly report")\n');

    const [back] = attachments(parseMarkdown(serializeMarkdown(doc)));
    expect(back.attrs).toMatchObject({ mime: '', caption: 'Weekly report' });
  });

  it('prefers the MIME type when a card carries both mime and caption', () => {
    const node = mdSchema.nodes.attachment.create({
      href: 'assets/report.pdf',
      filename: 'report.pdf',
      mime: 'application/pdf',
      caption: 'Weekly report',
      size: null,
    });
    const doc = mdSchema.nodes.doc.create({ eol: '\n' }, [
      mdSchema.nodes.paragraph.create(null, [node]),
    ]);
    const text = serializeMarkdown(doc);
    expect(text).toBe('[report.pdf](assets/report.pdf "application/pdf")\n');
    const [back] = attachments(parseMarkdown(text));
    expect(back.attrs).toMatchObject({ mime: 'application/pdf', caption: '' });
  });

  it('serializes an image node back to image syntax', () => {
    const image = mdSchema.nodes.image.create({
      src: 'assets/图 1.png',
      alt: '图 1',
      title: '示例',
    });
    const doc = mdSchema.nodes.doc.create({ eol: '\n' }, [
      mdSchema.nodes.paragraph.create(null, [image]),
    ]);
    expect(serializeMarkdown(doc)).toBe('![图 1](<assets/图 1.png> "示例")\n');
  });
});

/* -------------------------------------------------------------------------- */
/* Ordinary links share the destination rule                                   */
/* -------------------------------------------------------------------------- */

describe('link mark serialization', () => {
  const cases: Array<{ name: string; source: string }> = [
    { name: 'plain destination', source: '[x](https://e.com/a)\n' },
    { name: 'space destination', source: '[x](<my file.md>)\n' },
    { name: 'parenthesis destination', source: '[x](<a)b.md>)\n' },
    { name: 'angle bracket destination', source: '[x](a>b.md)\n' },
    {
      name: 'balanced parenthesis destination',
      source: '[Wikipedia](https://en.wikipedia.org/wiki/Foo_(bar))\n',
    },
    { name: 'degraded whitespace + angle bracket', source: '[x](a>b%20c.md)\n' },
    { name: 'CJK space destination', source: '[中文 链接](<notes/我的 文件.md>)\n' },
    { name: 'space destination with title', source: '[x](<my file.md> "Weekly report")\n' },
    { name: 'quoted title', source: '[x](https://e.com "say \\"hi\\"")\n' },
  ];

  for (const { name, source } of cases) {
    it(`round-trips a ${name}`, () => {
      const { first, text, second } = roundtrip(source);
      expect(text).toBe(source);
      expect(second.toJSON()).toEqual(first.toJSON());
    });
  }

  it('keeps a spaced destination attached instead of degrading to text', () => {
    // The regression this pins: `[x](<my file.md>)` used to serialize without
    // the angle brackets, so a re-parse saw `[x](my` + text and lost the link.
    const once = serializeMarkdown(parseMarkdown('[x](<my file.md>)\n'));
    const twice = parseMarkdown(once);
    const [node] = firstParagraph(twice);
    expect(node.type.name).toBe('text');
    expect(node.marks.map((mark) => mark.type.name)).toContain('link');
    expect(node.marks[0].attrs.href).toBe('my file.md');
  });

  it('keeps a destination containing a closing parenthesis whole', () => {
    const text = serializeMarkdown(parseMarkdown('[x](<a)b.md>)\n'));
    expect(text).toBe('[x](<a)b.md>)\n');
    const [node] = firstParagraph(parseMarkdown(text));
    expect(node.marks[0].attrs.href).toBe('a)b.md');
  });

  it('keeps a destination containing `>` instead of dropping the link', () => {
    // The regression this pins: `<`/`>` used to force the `<…>` form, which
    // cannot hold them, so `[x](a>b.md)` was written as `[x](<a>b.md>)` and
    // re-parsed as text — the link disappeared on save.
    const text = serializeMarkdown(parseMarkdown('[x](a>b.md)\n'));
    expect(text).toBe('[x](a>b.md)\n');
    const [node] = firstParagraph(parseMarkdown(text));
    expect(node.marks[0].attrs.href).toBe('a>b.md');
  });

  it('does not rewrite a URL with balanced parentheses', () => {
    // This used to be rewritten to the `<…>` form on every save: the href was
    // right, but the file bytes changed each time it was opened and saved.
    const source = '[Wikipedia](https://en.wikipedia.org/wiki/Foo_(bar))\n';
    expect(serializeMarkdown(parseMarkdown(source))).toBe(source);
  });

  it('degrades a destination with whitespace and `>` lossily', () => {
    // No exact spelling exists (`<…>` cannot hold `>`, bare cannot hold the
    // space), so the space is percent-encoded. Documented loss: the href that
    // comes back has `%20`, not the original space.
    const text = serializeMarkdown(parseMarkdown('[x](a>b%20c.md)\n'));
    expect(text).toBe('[x](a>b%20c.md)\n');
    const [node] = firstParagraph(parseMarkdown(text));
    expect(node.marks[0].attrs.href).toBe('a>b%20c.md');

    // Rendering the original href produces exactly that degraded spelling.
    expect(renderDestination('a>b c.md')).toBe('a>b%20c.md');
  });
});
