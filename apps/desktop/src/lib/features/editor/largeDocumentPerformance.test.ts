/**
 * Performance regression guard for large rich-text notes (~110k chars with
 * hundreds of H2/H3 headings, matching a real reported article).
 *
 * jsdom has no layout engine, so these tests bound the JavaScript work that
 * runs on open (Markdown conversion, normalization, outline extraction, word
 * count, ProseMirror mount and outline panel rendering) and assert DOM node
 * counts stay linear. Layout/style-invalidation regressions (the AI column's
 * former :has() selector) are covered by the CSS contract tests instead.
 */
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import { markdownToEditorDoc } from './md/toEditor';
import { normalizeAttachmentDoc } from './attachmentLayout';
import { ensureTrailingEmptyParagraph } from './trailingParagraph';
import { flattenOutline, outlineOf } from './outline/headings';
import { countDocument } from './outline/word-count';
import OutlinePanel from './outline/OutlinePanel';
import Editor from './Editor';

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () => [new DOMRect(8, 20, 40, 18)] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(8, 20, 40, 18);
}
if (typeof window !== 'undefined') window.scrollBy = () => {};
if (typeof Element !== 'undefined') Element.prototype.scrollIntoView = () => {};

function buildLargeArticle(): string {
  const parts: string[] = ['# 大型文章\n'];
  let chapter = 0;
  while (parts.join('').length < 109_000) {
    chapter += 1;
    parts.push(`## 第 ${chapter} 章 章节标题 ${'标题'.repeat(3)}\n`);
    parts.push(
      `这是第 ${chapter} 章的开头段落，包含一些**粗体**和*斜体*文字以及 \`inline code\`，` +
        `用来模拟真实的长文档内容。${'内容'.repeat(20)}\n`,
    );
    for (let section = 0; section < 4; section += 1) {
      parts.push(`### ${chapter}.${section + 1} 小节标题\n`);
      parts.push(`小节正文 ${'这是一段用于测试性能的长段落文字。'.repeat(12)}\n`);
      parts.push(`- 列表项一 ${'项目内容 '.repeat(8)}\n- 列表项二 ${'项目内容 '.repeat(8)}\n`);
    }
  }
  return parts.join('\n');
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function mountElement(element: React.ReactElement): HTMLElement {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() => root.render(element));
  cleanups.push(() => {
    root.unmount();
    target.remove();
  });
  return target;
}

describe('large document open path (~110k chars, hundreds of headings)', () => {
  it('converts, normalizes, outlines and counts quickly with a linear DOM', () => {
    const markdown = buildLargeArticle();
    expect(markdown.length).toBeGreaterThan(100_000);

    const started = performance.now();
    const parsed = markdownToEditorDoc(markdown);
    const doc = ensureTrailingEmptyParagraph(normalizeAttachmentDoc(parsed.doc));
    const outline = outlineOf(doc);
    const rows = flattenOutline(outline);
    const words = countDocument(doc);
    const elapsed = performance.now() - started;

    expect(rows.length).toBeGreaterThan(300);
    expect(words.characters).toBeGreaterThan(20_000);
    expect(doc.nodeSize).toBeGreaterThan(50_000);
    // Typically ~50 ms in jsdom; the threshold only catches algorithmic
    // regressions (quadratic scans, repeated full-document conversions).
    expect(elapsed).toBeLessThan(1500);

    const target = mountElement(createElement(OutlinePanel, { items: outline, activeId: null }));
    const renderedRows = target.querySelectorAll('.outline-row');
    expect(renderedRows.length).toBe(rows.length);
    // Linear DOM: a handful of elements per heading row.
    expect(target.querySelectorAll('*').length).toBeLessThan(rows.length * 8 + 50);
  });

  it('mounts the rich editor once within a bounded time and keeps rerenders cheap', () => {
    const markdown = buildLargeArticle();
    const doc: PMNode = ensureTrailingEmptyParagraph(
      normalizeAttachmentDoc(markdownToEditorDoc(markdown).doc),
    );

    const target = document.createElement('div');
    document.body.appendChild(target);
    const root = createRoot(target);
    cleanups.push(() => {
      root.unmount();
      target.remove();
    });

    const mountStarted = performance.now();
    flushSync(() => root.render(createElement(Editor as never, { initialDoc: doc } as never)));
    const mountElapsed = performance.now() - mountStarted;
    expect(target.querySelector('.ProseMirror')).not.toBeNull();
    expect(target.querySelectorAll('*').length).toBeLessThan(5000);
    expect(mountElapsed).toBeLessThan(3000);

    // Re-rendering the editor with unchanged props (e.g. an unrelated shell
    // publish) must not rebuild the document.
    const surface = target.querySelector('.ProseMirror');
    const rerenderTimes: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      const started = performance.now();
      flushSync(() =>
        root.render(createElement(Editor as never, { initialDoc: doc } as never)),
      );
      rerenderTimes.push(performance.now() - started);
    }
    expect(target.querySelector('.ProseMirror')).toBe(surface);
    expect(Math.max(...rerenderTimes)).toBeLessThan(1000);
  });

  it('does not read toolbar slot geometry on unrelated editor rerenders', () => {
    const markdown = buildLargeArticle();
    const doc: PMNode = ensureTrailingEmptyParagraph(
      normalizeAttachmentDoc(markdownToEditorDoc(markdown).doc),
    );
    const target = document.createElement('div');
    const slot = document.createElement('div');
    slot.className = 'editor-header-toolbar-slot';
    document.body.append(target, slot);
    const root = createRoot(target);
    cleanups.push(() => {
      root.unmount();
      target.remove();
      slot.remove();
    });
    let widthReads = 0;
    Object.defineProperty(slot, 'clientWidth', {
      configurable: true,
      get: () => {
        widthReads += 1;
        return 700;
      },
    });
    flushSync(() =>
      root.render(createElement(Editor as never, { initialDoc: doc, toolbarSlot: slot } as never)),
    );
    // The initial render/mount measures once and caches the slot width.
    widthReads = 0;
    for (let index = 0; index < 3; index += 1) {
      flushSync(() =>
        root.render(createElement(Editor as never, { initialDoc: doc, toolbarSlot: slot } as never)),
      );
    }
    // Re-rendering must not force a synchronous layout of the large document
    // by reading clientWidth during render.
    expect(widthReads).toBe(0);
  });

  it('renders a large outline panel within a bounded time', () => {
    const markdown = buildLargeArticle();
    const doc = ensureTrailingEmptyParagraph(
      normalizeAttachmentDoc(markdownToEditorDoc(markdown).doc),
    );
    const items = outlineOf(doc);
    const started = performance.now();
    const target = mountElement(createElement(OutlinePanel, { items, activeId: null }));
    const elapsed = performance.now() - started;
    expect(target.querySelectorAll('.outline-row').length).toBe(flattenOutline(items).length);
    expect(elapsed).toBeLessThan(2000);
  });
});
