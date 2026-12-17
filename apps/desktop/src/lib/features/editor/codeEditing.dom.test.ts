/**
 * Code block editing integration through the mounted Editor: bracket/quote
 * pairing, smart Enter/Tab/Backspace, the language completion popup and
 * Markdown persistence.
 */
import { flushSync, mount, unmount } from './testEditor';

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
if (typeof Element !== 'undefined') {
  Element.prototype.scrollIntoView = () => {};
}
if (typeof window !== 'undefined') {
  window.scrollBy = () => {};
}

import { afterEach, describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import Editor from './Editor';
import { editorDocToMarkdown } from './md/toEditor';
import { editorSchema } from './schema';

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  docs: PMNode[];
  instance: {
    typeText?: (text: string) => void;
    selectRange?: (from: number, to: number) => void;
  };
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  document.querySelectorAll('.znote-code-complete').forEach((node) => node.remove());
});

function codeBlock(text: string, params = 'js'): PMNode {
  return editorSchema.nodes.code_block.create(
    { params, fence: '```' },
    text ? [editorSchema.text(text)] : [],
  );
}

function docOf(...blocks: PMNode[]): PMNode {
  return editorSchema.nodes.doc.create(null, blocks);
}

function paragraph(text: string): PMNode {
  return editorSchema.nodes.paragraph.create(null, text ? [editorSchema.text(text)] : []);
}

function mountEditor(initialDoc: PMNode): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const docs: PMNode[] = [];
  const instance = mount(Editor as never, {
    target,
    props: {
      initialDoc,
      onchange: (doc: PMNode) => docs.push(doc),
    } as never,
  });
  flushSync();
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  if (!surface) throw new Error('editor surface not mounted');
  const harness: Harness = {
    target,
    surface,
    docs,
    instance: instance as never,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function press(h: Harness, key: string, init: KeyboardEventInit = {}): void {
  h.surface.focus();
  flushSync(() => {
    h.surface.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

function codeText(h: Harness): string {
  return h.surface.querySelector('.znote-code-content')?.textContent ?? '';
}

function selectCode(h: Harness, offset: number, end = offset): void {
  h.instance.selectRange!(1 + offset, 1 + end);
  flushSync();
}

function popup(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.znote-code-complete');
}

function popupLabels(): string[] {
  return Array.from(popup()?.querySelectorAll('.znote-code-complete-label') ?? []).map(
    (node) => node.textContent ?? '',
  );
}

describe('bracket pairing in code blocks', () => {
  it('auto-pairs, types inside, and skips over the closing bracket', () => {
    const h = mountEditor(docOf(codeBlock('', 'js')));
    selectCode(h, 0);
    h.instance.typeText!('(');
    expect(codeText(h)).toBe('()');
    h.instance.typeText!('x');
    expect(codeText(h)).toBe('(x)');
    h.instance.typeText!(')');
    expect(codeText(h)).toBe('(x)');
    h.instance.typeText!(';');
    expect(codeText(h)).toBe('(x);');
  });

  it('wraps a selection and deletes an empty pair with one Backspace', () => {
    const h = mountEditor(docOf(codeBlock('abc', 'js')));
    selectCode(h, 0, 3);
    h.instance.typeText!('(');
    expect(codeText(h)).toBe('(abc)');
    h.instance.typeText!('X');
    expect(codeText(h)).toBe('(X)');

    const empty = mountEditor(docOf(codeBlock('', 'js')));
    selectCode(empty, 0);
    empty.instance.typeText!('(');
    expect(codeText(empty)).toBe('()');
    press(empty, 'Backspace');
    expect(codeText(empty)).toBe('');
  });

  it('does not auto-close quotes inside words (don\'t)', () => {
    const h = mountEditor(docOf(codeBlock('don', 'js')));
    selectCode(h, 3);
    h.instance.typeText!("'t");
    expect(codeText(h)).toBe("don't");
  });

  it('pairs only when the right side is end-of-line, semicolon or an opener', () => {
    const atSemicolon = mountEditor(docOf(codeBlock(';', 'js')));
    selectCode(atSemicolon, 0);
    atSemicolon.instance.typeText!('(');
    expect(codeText(atSemicolon)).toBe('();');

    const atOpener = mountEditor(docOf(codeBlock('(', 'js')));
    selectCode(atOpener, 0);
    atOpener.instance.typeText!('(');
    expect(codeText(atOpener)).toBe('()(');

    const beforeCloser = mountEditor(docOf(codeBlock(')', 'js')));
    selectCode(beforeCloser, 0);
    beforeCloser.instance.typeText!('(');
    expect(codeText(beforeCloser)).toBe('()');

    const beforeComma = mountEditor(docOf(codeBlock(',', 'js')));
    selectCode(beforeComma, 0);
    beforeComma.instance.typeText!('(');
    expect(codeText(beforeComma)).toBe('(,');

    const beforeWord = mountEditor(docOf(codeBlock('foo', 'js')));
    selectCode(beforeWord, 0);
    beforeWord.instance.typeText!('(');
    expect(codeText(beforeWord)).toBe('(foo');

    const quoteBeforeSemicolon = mountEditor(docOf(codeBlock(';', 'js')));
    selectCode(quoteBeforeSemicolon, 0);
    quoteBeforeSemicolon.instance.typeText!('"');
    expect(codeText(quoteBeforeSemicolon)).toBe('"";');

    const quoteBeforeCloser = mountEditor(docOf(codeBlock(')', 'js')));
    selectCode(quoteBeforeCloser, 0);
    quoteBeforeCloser.instance.typeText!('"');
    expect(codeText(quoteBeforeCloser)).toBe('")');
  });

  it('leaves ordinary paragraphs untouched', () => {
    const h = mountEditor(docOf(paragraph('')));
    selectCode(h, 0);
    h.instance.typeText!('(');
    expect(h.surface.querySelector('p')?.textContent).toBe('(');
  });
});

describe('auto-indent and Tab in code blocks', () => {
  it('indents after an opener and dedents a closing bracket line', () => {
    const h = mountEditor(docOf(codeBlock('if (x) {', 'js')));
    selectCode(h, 8);
    press(h, 'Enter');
    expect(codeText(h)).toBe('if (x) {\n  ');
    h.instance.typeText!('x');
    press(h, 'Enter');
    expect(codeText(h)).toBe('if (x) {\n  x\n  ');
    h.instance.typeText!('}');
    expect(codeText(h)).toBe('if (x) {\n  x\n}');
  });

  it('splits an empty pair into three lines and supports Python 4-space indent', () => {
    const pairs = mountEditor(docOf(codeBlock('{}', 'js')));
    selectCode(pairs, 1);
    press(pairs, 'Enter');
    expect(codeText(pairs)).toBe('{\n  \n}');
    pairs.instance.typeText!('x');
    expect(codeText(pairs)).toBe('{\n  x\n}');

    const python = mountEditor(docOf(codeBlock('def f():', 'python')));
    selectCode(python, 8);
    press(python, 'Enter');
    expect(codeText(python)).toBe('def f():\n    ');
    python.instance.typeText!('pass');
    expect(codeText(python)).toBe('def f():\n    pass');
  });

  it('dedents one level after Python return/break while other languages keep indent', () => {
    const returned = 'def f():\n    if x:\n        return 1';
    const python = mountEditor(docOf(codeBlock(returned, 'python')));
    selectCode(python, returned.length);
    press(python, 'Enter');
    expect(codeText(python)).toBe(`${returned}\n    `);

    const broken = '    break';
    const loop = mountEditor(docOf(codeBlock(broken, 'python')));
    selectCode(loop, broken.length);
    press(loop, 'Enter');
    expect(codeText(loop)).toBe(`${broken}\n`);

    const jsLine = '  return x';
    const js = mountEditor(docOf(codeBlock(jsLine, 'js')));
    selectCode(js, jsLine.length);
    press(js, 'Enter');
    expect(codeText(js)).toBe(`${jsLine}\n  `);

    const last = python.docs[python.docs.length - 1];
    expect(editorDocToMarkdown(last).markdown).toContain(`${returned}\n    \n`);
  });

  it('indents and outdents selected lines with Tab / Shift-Tab and Mod-] / Mod-[', () => {
    const h = mountEditor(docOf(codeBlock('a\nb\nc', 'js')));
    selectCode(h, 0, 3);
    press(h, 'Tab');
    expect(codeText(h)).toBe('  a\n  b\nc');
    press(h, 'Tab', { shiftKey: true });
    expect(codeText(h)).toBe('a\nb\nc');
    press(h, ']', { ctrlKey: true });
    expect(codeText(h)).toBe('  a\n  b\nc');
    press(h, '[', { ctrlKey: true });
    expect(codeText(h)).toBe('a\nb\nc');
  });
});

describe('completion popup', () => {
  it('opens while typing, moves with arrows and accepts with Enter', () => {
    const h = mountEditor(docOf(codeBlock('', 'js')));
    selectCode(h, 0);
    h.instance.typeText!('con');
    expect(popup()).not.toBeNull();
    const labels = popupLabels();
    expect(labels[0]).toBe('const');
    expect(labels).toContain('console.log()');
    expect(popup()?.getAttribute('role')).toBe('listbox');
    expect(popup()?.querySelector('.znote-code-complete-hint')?.textContent).toContain('Enter/Tab');

    press(h, 'ArrowDown');
    expect(
      popup()?.querySelector('.znote-code-complete-option.active .znote-code-complete-label')
        ?.textContent,
    ).toBe(labels[1]);
    press(h, 'Enter');
    expect(codeText(h)).toBe(labels[1]);
    expect(popup()).toBeNull();
  });

  it('accepts with Tab, places the caret inside a snippet and does not reopen', () => {
    const tabbed = mountEditor(docOf(codeBlock('', 'js')));
    selectCode(tabbed, 0);
    tabbed.instance.typeText!('con');
    press(tabbed, 'Tab');
    expect(codeText(tabbed)).toBe('const');
    expect(popup()).toBeNull();
    tabbed.instance.typeText!(' ');
    expect(codeText(tabbed)).toBe('const ');

    const h = mountEditor(docOf(codeBlock('', 'js')));
    selectCode(h, 0);
    h.instance.typeText!('con');
    const option = Array.from(
      popup()?.querySelectorAll<HTMLButtonElement>('.znote-code-complete-option') ?? [],
    ).find(
      (button) =>
        button.querySelector('.znote-code-complete-label')?.textContent === 'console.log()',
    );
    expect(option).toBeDefined();
    flushSync(() => option!.click());
    expect(codeText(h)).toBe('console.log()');
    expect(popup()).toBeNull();
    h.instance.typeText!('1');
    expect(codeText(h)).toBe('console.log(1)');
  });

  it('closes on Escape and keeps the partial word', () => {
    const h = mountEditor(docOf(codeBlock('', 'js')));
    selectCode(h, 0);
    h.instance.typeText!('con');
    expect(popup()).not.toBeNull();
    press(h, 'Escape');
    expect(popup()).toBeNull();
    expect(codeText(h)).toBe('con');
    h.instance.typeText!('s');
    expect(codeText(h)).toBe('cons');
    expect(popup()).toBeNull();
  });

  it('uses language-specific candidates and stays silent in comments/strings', () => {
    const python = mountEditor(docOf(codeBlock('', 'python')));
    selectCode(python, 0);
    python.instance.typeText!('pri');
    expect(popupLabels()).toContain('print');
    expect(popupLabels()).toContain('print()');
    press(python, 'Escape');
    expect(popup()).toBeNull();

    const comment = mountEditor(docOf(codeBlock('', 'js')));
    selectCode(comment, 0);
    comment.instance.typeText!('// con');
    expect(popup()).toBeNull();
    expect(codeText(comment)).toBe('// con');

    const string = mountEditor(docOf(codeBlock('', 'js')));
    selectCode(string, 0);
    string.instance.typeText!('"con');
    expect(codeText(string)).toBe('"con"');
    expect(popup()).toBeNull();
  });

  it('stays quiet for plain text and preserves indentation in Markdown', () => {
    const plain = mountEditor(docOf(codeBlock('con', '')));
    selectCode(plain, 3);
    plain.instance.typeText!('s');
    expect(popup()).toBeNull();

    const h = mountEditor(docOf(codeBlock('', 'js')));
    selectCode(h, 0);
    h.instance.typeText!('if (x) {');
    press(h, 'Enter');
    h.instance.typeText!('y');
    const last = h.docs[h.docs.length - 1];
    expect(editorDocToMarkdown(last).markdown).toContain('if (x) {\n  y\n');
  });
});
