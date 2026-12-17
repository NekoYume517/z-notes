import { flushSync, mount, unmount } from './testEditor';

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () =>
    [new DOMRect(8, 20, 40, 18)] as unknown as DOMRectList;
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

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorView } from '@codemirror/view';
import {
  acceptCompletion,
  completionStatus,
  currentCompletions,
  deleteBracketPair,
  insertBracket,
  startCompletion,
} from '@codemirror/autocomplete';

import Editor from './Editor';
import { editorDocToMarkdown, markdownToEditorDoc } from './md/toEditor';

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  docs: PMNode[];
  instance: {
    typeText?: (text: string) => void;
    selectRange?: (from: number, to: number) => void;
    scrollToPosition?: (pos: number) => void;
  };
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  document.querySelectorAll('.znote-math-editor, .cm-tooltip').forEach((node) => node.remove());
  vi.restoreAllMocks();
});

function mountEditor(markdownOrDoc: string | PMNode): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const initialDoc =
    typeof markdownOrDoc === 'string'
      ? markdownToEditorDoc(markdownOrDoc).doc
      : markdownOrDoc;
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

function press(target: EventTarget, key: string, init: KeyboardEventInit = {}): void {
  flushSync(() => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

function editorPanel(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.znote-math-editor');
}

function openMathByClick(h: Harness, selector: string): HTMLElement {
  const node = h.surface.querySelector<HTMLElement>(selector);
  if (!node) throw new Error(`missing math node: ${selector}`);
  flushSync(() => node.click());
  const panel = editorPanel();
  if (!panel) throw new Error('math editor did not open');
  return panel;
}

/** The CodeMirror view mounted inside the floating math editor. */
function mathView(): EditorView {
  const host = editorPanel()?.querySelector<HTMLElement>('.cm-editor');
  if (!host) throw new Error('math CodeMirror editor missing');
  const view = EditorView.findFromDOM(host);
  if (!view) throw new Error('CodeMirror view not found');
  return view;
}

function setMathDoc(view: EditorView, value: string, caret = value.length): void {
  flushSync(() => {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: value },
      selection: { anchor: caret },
    });
  });
}

async function waitForKatex(container: ParentNode): Promise<void> {
  await vi.waitFor(() => {
    expect(container.querySelector('.katex')).not.toBeNull();
  });
}

describe('math node rendering (KaTeX)', () => {
  it('renders inline and block formulas with KaTeX instead of raw $ source', async () => {
    const h = mountEditor('公式 $x^2$ 与\n\n$$\n\\frac{a}{b}\n$$\n');
    const inline = h.surface.querySelector<HTMLElement>('.znote-math-inline');
    const block = h.surface.querySelector<HTMLElement>('.znote-math-block');
    expect(inline).not.toBeNull();
    expect(block).not.toBeNull();
    expect(inline!.dataset.source).toBe('x^2');
    expect(block!.dataset.source).toBe('\\frac{a}{b}');
    await waitForKatex(inline!);
    await waitForKatex(block!);
    expect(block!.querySelector('.katex-html')).not.toBeNull();
    // KaTeX ships MathML alongside HTML; the HTML layer carries the visual glyphs.
    expect(block!.querySelector('.katex-html')?.textContent ?? '').not.toContain('\\frac');
  });

  it('renders matrices, cases, aligned and Chinese text through KaTeX', async () => {
    const h = mountEditor(
      '$$\n\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}\n$$\n\n$$\n\\begin{cases} a & x>0 \\\\ b & x\\le 0 \\end{cases}\n$$\n\n$$\n\\begin{aligned} x &= 1 \\\\ y &= 2 \\end{aligned}\n$$\n\n文字 $\\text{中文}$ 结尾\n',
    );
    const blocks = Array.from(h.surface.querySelectorAll<HTMLElement>('.znote-math-block'));
    expect(blocks).toHaveLength(3);
    for (const block of blocks) await waitForKatex(block);
    const inline = h.surface.querySelector<HTMLElement>('.znote-math-inline')!;
    await waitForKatex(inline);
    expect(inline.textContent).toContain('中文');
  });

  it('shows KaTeX official error output for invalid LaTeX and recovers after editing', async () => {
    const h = mountEditor('$$\n\\frac{\n$$\n');
    const block = h.surface.querySelector<HTMLElement>('.znote-math-block')!;
    await vi.waitFor(() => {
      expect(block.querySelector('.znote-math-render .katex-error')).not.toBeNull();
      expect(block.querySelector('.znote-math-render')?.classList.contains('znote-math-error')).toBe(
        true,
      );
    });
    openMathByClick(h, '.znote-math-block');
    const view = mathView();
    const preview = editorPanel()!.querySelector<HTMLElement>('.znote-math-editor-preview')!;
    await vi.waitFor(() => expect(preview.classList.contains('znote-math-error')).toBe(true));
    expect(preview.querySelector('.katex-error')?.textContent).toContain('\\frac{');
    setMathDoc(view, '\\frac{a}{b}');
    await vi.waitFor(() => {
      expect(preview.classList.contains('znote-math-error')).toBe(false);
      expect(preview.querySelector('.katex')).not.toBeNull();
    });
  });
});

describe('math editor live preview (CodeMirror source field)', () => {
  it('opens on click with a CodeMirror editor + live KaTeX preview and commits inline on Enter', async () => {
    const h = mountEditor('值 $x^2$ 结束\n');
    const panel = openMathByClick(h, '.znote-math-inline');
    expect(panel.dataset.kind).toBe('inline');
    expect(panel.classList.contains('znote-math-editor')).toBe(true);
    const view = mathView();
    expect(view.state.doc.toString()).toBe('x^2');
    expect(panel.contains(document.activeElement)).toBe(true);
    const preview = panel.querySelector<HTMLElement>('.znote-math-editor-preview')!;
    await waitForKatex(preview);

    setMathDoc(view, 'a^2 + b^2');
    await waitForKatex(preview);
    expect(preview.querySelector('.katex-html')?.textContent ?? '').not.toContain('a^2 + b^2');

    press(view.contentDOM, 'Enter');
    expect(editorPanel()).toBeNull();
    expect(h.surface.querySelector('.znote-math-inline')?.getAttribute('data-source')).toBe(
      'a^2 + b^2',
    );
    const last = h.docs[h.docs.length - 1];
    expect(editorDocToMarkdown(last).markdown).toContain('$a^2 + b^2$');
    await waitForKatex(h.surface.querySelector('.znote-math-inline')!);
  });

  it('inserts a newline with Shift+Enter on an inline formula without closing the editor', () => {
    const h = mountEditor('$x$\n');
    openMathByClick(h, '.znote-math-inline');
    const view = mathView();
    setMathDoc(view, 'a+b', 1);
    press(view.contentDOM, 'Enter', { shiftKey: true });
    expect(editorPanel()).not.toBeNull();
    expect(view.state.doc.toString()).toBe('a\n+b');
  });

  it('cancels with Escape without changing the source', () => {
    const h = mountEditor('$$\nx\n$$\n');
    const panel = openMathByClick(h, '.znote-math-block');
    const view = mathView();
    setMathDoc(view, 'changed');
    press(view.contentDOM, 'Escape');
    expect(editorPanel()).toBeNull();
    expect(panel).not.toBeNull();
    expect(h.surface.querySelector('.znote-math-block')?.getAttribute('data-source')).toBe('x');
    expect(h.docs).toHaveLength(0);
  });

  it('commits a block formula with Ctrl+Enter and outside clicks', async () => {
    const h = mountEditor('$$\nx\n$$\n');
    openMathByClick(h, '.znote-math-block');
    const view = mathView();
    setMathDoc(view, '\\int_0^1 x dx');
    press(view.contentDOM, 'Enter', { ctrlKey: true });
    expect(editorPanel()).toBeNull();
    expect(h.surface.querySelector('.znote-math-block')?.getAttribute('data-source')).toBe(
      '\\int_0^1 x dx',
    );

    const panel2 = openMathByClick(h, '.znote-math-block');
    const view2 = mathView();
    setMathDoc(view2, 'y^2');
    flushSync(() => {
      document.body.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, cancelable: true }),
      );
    });
    expect(editorPanel()).toBeNull();
    expect(h.surface.querySelector('.znote-math-block')?.getAttribute('data-source')).toBe(
      'y^2',
    );
    expect(panel2).not.toBeNull();
  });
});

describe('LaTeX completion and bracket pairing (CodeMirror + codemirror-lang-latex)', () => {
  it('offers OSS completions on backslash, accepts with Enter and uses the \\frac template', async () => {
    const h = mountEditor('$x$\n');
    openMathByClick(h, '.znote-math-inline');
    const view = mathView();
    setMathDoc(view, '\\fr');
    startCompletion(view);
    await vi.waitFor(() => {
      expect(currentCompletions(view.state).map((option) => option.label)).toContain('\\frac');
    });
    await vi.waitFor(() => {
      expect(acceptCompletion(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe('\\frac{}{}');
    expect(view.state.selection.main.head).toBe('\\frac{'.length);
    expect(editorPanel()).not.toBeNull();
  });

  it('includes math-only symbols from the OSS math command table', async () => {
    const h = mountEditor('$x$\n');
    openMathByClick(h, '.znote-math-inline');
    const view = mathView();
    setMathDoc(view, '\\pm');
    startCompletion(view);
    await vi.waitFor(() => {
      const labels = currentCompletions(view.state).map((option) => option.label);
      expect(labels).toContain('\\pm');
      expect(labels).toContain('\\pmod');
    });
    setMathDoc(view, '\\ti');
    startCompletion(view);
    await vi.waitFor(() => {
      expect(currentCompletions(view.state).map((option) => option.label)).toContain('\\times');
    });
  });

  it('supports Chinese keyword association on top of the OSS command table', async () => {
    const h = mountEditor('$x$\n');
    openMathByClick(h, '.znote-math-inline');
    const view = mathView();
    setMathDoc(view, '分数');
    startCompletion(view);
    await vi.waitFor(() => {
      expect(currentCompletions(view.state)[0]?.label).toBe('\\frac');
    });
    expect(currentCompletions(view.state)[0]?.detail).toBe('分数');
    await vi.waitFor(() => {
      expect(acceptCompletion(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe('\\frac{}{}');
    expect(view.state.selection.main.head).toBe('\\frac{'.length);
  });

  it('closes only the completion popup on first Escape, then the editor on second Escape', async () => {
    const h = mountEditor('$x$\n');
    openMathByClick(h, '.znote-math-inline');
    const view = mathView();
    setMathDoc(view, '\\sq');
    startCompletion(view);
    await vi.waitFor(() => {
      expect(completionStatus(view.state)).toBe('active');
    });
    press(view.contentDOM, 'Escape');
    expect(completionStatus(view.state)).toBeNull();
    expect(editorPanel()).not.toBeNull();
    press(view.contentDOM, 'Escape');
    expect(editorPanel()).toBeNull();
  });

  it('auto-pairs brackets via CodeMirror closeBrackets, skips closers and deletes empty pairs', () => {
    const h = mountEditor('$x$\n');
    openMathByClick(h, '.znote-math-inline');
    const view = mathView();
    setMathDoc(view, '', 0);

    const openTr = insertBracket(view.state, '{');
    expect(openTr).not.toBeNull();
    flushSync(() => view.update([openTr!]));
    expect(view.state.doc.toString()).toBe('{}');
    expect(view.state.selection.main.head).toBe(1);

    flushSync(() =>
      view.dispatch({ changes: { from: 1, insert: 'x' }, selection: { anchor: 2 } }),
    );
    expect(view.state.doc.toString()).toBe('{x}');

    const closeTr = insertBracket(view.state, '}');
    expect(closeTr).not.toBeNull();
    flushSync(() => view.update([closeTr!]));
    expect(view.state.doc.toString()).toBe('{x}');
    expect(view.state.selection.main.head).toBe(3);

    const pairTr = insertBracket(view.state, '(');
    expect(pairTr).not.toBeNull();
    flushSync(() => view.update([pairTr!]));
    expect(view.state.doc.toString()).toBe('{x}()');
    flushSync(() => {
      expect(deleteBracketPair(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe('{x}');
  });

  it('inserts two spaces on Tab when no completion is open', () => {
    const h = mountEditor('$x$\n');
    openMathByClick(h, '.znote-math-inline');
    const view = mathView();
    setMathDoc(view, 'ab', 1);
    press(view.contentDOM, 'Tab');
    expect(view.state.doc.toString()).toBe('a  b');
    expect(view.state.selection.main.head).toBe(3);
  });
});

describe('formula insertion entry points', () => {
  it('inserts a block formula from the toolbar and opens its editor', async () => {
    const h = mountEditor('');
    const button = h.surface.parentElement?.querySelector<HTMLButtonElement>(
      '[data-role="math"], button[aria-label="公式"], button[title^="公式"]',
    );
    const targetButton =
      button ??
      h.target.querySelector<HTMLButtonElement>(
        '[data-role="math"], button[aria-label="公式"], button[title^="公式"]',
      );
    expect(targetButton).not.toBeNull();
    flushSync(() => targetButton!.click());
    expect(h.surface.querySelector('.znote-math-block')).not.toBeNull();
    await vi.waitFor(() => expect(editorPanel()?.dataset.kind).toBe('block'));
  });

  it('inserts inline/block math from the slash menu and opens the editor', async () => {
    const h = mountEditor('');
    h.instance.typeText!('/公式');
    flushSync();
    const menu = document.querySelector<HTMLElement>('.znote-slash-menu');
    expect(menu).not.toBeNull();
    const options = Array.from(menu!.querySelectorAll<HTMLButtonElement>('.znote-slash-option'));
    const blockOption = options.find((option) => option.dataset.slashId === 'math-block');
    const inlineOption = options.find((option) => option.dataset.slashId === 'math-inline');
    expect(blockOption).toBeDefined();
    expect(inlineOption).toBeDefined();
    flushSync(() => blockOption!.click());
    expect(h.surface.querySelector('.znote-math-block')).not.toBeNull();
    await vi.waitFor(() => expect(editorPanel()?.dataset.kind).toBe('block'));
  });

  it('offers inline and block formula rows in the right-click menu', async () => {
    const h = mountEditor('段落');
    h.instance.selectRange!(1, 2);
    flushSync(() => {
      h.surface.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
      );
    });
    const menu = document.querySelector<HTMLElement>('.znote-context-menu');
    expect(menu).not.toBeNull();
    const inline = menu!.querySelector<HTMLButtonElement>('[data-context-command="math-inline"]');
    const block = menu!.querySelector<HTMLButtonElement>('[data-context-command="math-block"]');
    expect(inline).not.toBeNull();
    expect(block).not.toBeNull();
    flushSync(() => block!.click());
    expect(h.surface.querySelector('.znote-math-block')).not.toBeNull();
    await vi.waitFor(() => expect(editorPanel()?.dataset.kind).toBe('block'));
  });
});

describe('code block conversion keeps attached inline atoms', () => {
  it('does not eat an attachment when the paragraph is converted to a code block', () => {
    const source = '[report.pdf](assets/report.pdf "application/pdf")\n\n```\nx\n```\n';
    const doc = markdownToEditorDoc(source).doc;
    const h = mountEditor(doc);
    expect(h.surface.querySelector('.znote-attachment')).not.toBeNull();
    h.instance.selectRange!(1, 2);
    flushSync();
    const codeButton = h.target.querySelector<HTMLButtonElement>('[data-role="codeblock"]');
    if (codeButton) flushSync(() => codeButton.click());
    expect(h.surface.querySelector('.znote-attachment')).not.toBeNull();
    expect(h.surface.querySelectorAll('.znote-code-block').length).toBeGreaterThanOrEqual(1);
  });
});
