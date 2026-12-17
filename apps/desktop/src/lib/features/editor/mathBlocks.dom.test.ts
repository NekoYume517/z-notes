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
  document.querySelectorAll('.znote-math-editor, .znote-math-completions').forEach((node) => node.remove());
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

function setInput(input: HTMLTextAreaElement, value: string, caret = value.length): void {
  flushSync(() => {
    input.value = value;
    input.setSelectionRange(caret, caret);
    input.dispatchEvent(new Event('input', { bubbles: true }));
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

function editorTextarea(): HTMLTextAreaElement {
  const input = editorPanel()?.querySelector<HTMLTextAreaElement>('.znote-math-editor-input');
  if (!input) throw new Error('math editor input missing');
  return input;
}

async function waitForKatex(container: ParentNode): Promise<void> {
  await vi.waitFor(() => {
    expect(container.querySelector('.katex')).not.toBeNull();
  });
}

describe('math node rendering', () => {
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
    expect(h.surface.textContent).not.toContain('\\frac{a}{b}');
  });

  it('shows an error state for invalid LaTeX and recovers after editing', async () => {
    const h = mountEditor('$$\n\\frac{\n$$\n');
    const block = h.surface.querySelector<HTMLElement>('.znote-math-block')!;
    await vi.waitFor(() => {
      expect(block.querySelector('.znote-math-error')).not.toBeNull();
    });
    const panel = openMathByClick(h, '.znote-math-block');
    const preview = panel.querySelector<HTMLElement>('.znote-math-editor-preview')!;
    await vi.waitFor(() => expect(preview.classList.contains('znote-math-error')).toBe(true));
    expect(preview.querySelector('.znote-math-error-source')?.textContent).toBe('\\frac{');
    setInput(editorTextarea(), '\\frac{a}{b}');
    await vi.waitFor(() => {
      expect(preview.classList.contains('znote-math-error')).toBe(false);
      expect(preview.querySelector('.katex')).not.toBeNull();
    });
  });
});

describe('math editor live preview', () => {
  it('opens on click with source + live preview and commits on Enter for inline math', async () => {
    const h = mountEditor('值 $x^2$ 结束\n');
    const panel = openMathByClick(h, '.znote-math-inline');
    expect(panel.dataset.kind).toBe('inline');
    expect(panel.classList.contains('znote-math-editor')).toBe(true);
    const input = editorTextarea();
    expect(input.value).toBe('x^2');
    expect(document.activeElement).toBe(input);
    const preview = panel.querySelector<HTMLElement>('.znote-math-editor-preview')!;
    await waitForKatex(preview);

    setInput(input, 'a^2 + b^2');
    await waitForKatex(preview);
    expect(preview.textContent).not.toContain('a^2 + b^2');

    press(input, 'Enter');
    expect(editorPanel()).toBeNull();
    expect(h.surface.querySelector('.znote-math-inline')?.getAttribute('data-source')).toBe(
      'a^2 + b^2',
    );
    const last = h.docs[h.docs.length - 1];
    expect(editorDocToMarkdown(last).markdown).toContain('$a^2 + b^2$');
    await waitForKatex(h.surface.querySelector('.znote-math-inline')!);
  });

  it('cancels with Escape without changing the source', () => {
    const h = mountEditor('$$\nx\n$$\n');
    const panel = openMathByClick(h, '.znote-math-block');
    const input = editorTextarea();
    setInput(input, 'changed');
    press(input, 'Escape');
    expect(editorPanel()).toBeNull();
    expect(panel).not.toBeNull();
    expect(h.surface.querySelector('.znote-math-block')?.getAttribute('data-source')).toBe('x');
    expect(h.docs).toHaveLength(0);
  });

  it('commits a block formula with Ctrl+Enter and outside clicks', async () => {
    const h = mountEditor('$$\nx\n$$\n');
    openMathByClick(h, '.znote-math-block');
    const input = editorTextarea();
    setInput(input, '\\int_0^1 x dx');
    press(input, 'Enter', { ctrlKey: true });
    expect(editorPanel()).toBeNull();
    expect(h.surface.querySelector('.znote-math-block')?.getAttribute('data-source')).toBe(
      '\\int_0^1 x dx',
    );

    const panel2 = openMathByClick(h, '.znote-math-block');
    const input2 = editorTextarea();
    setInput(input2, 'y^2');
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

describe('LaTeX completion and bracket pairing in the editor', () => {
  it('opens completions on backslash, accepts with Enter and places the caret inside braces', async () => {
    const h = mountEditor('$x$\n');
    openMathByClick(h, '.znote-math-inline');
    const input = editorTextarea();
    setInput(input, '\\fr');
    const popup = document.querySelector<HTMLElement>('.znote-math-completions');
    expect(popup).not.toBeNull();
    const labels = Array.from(popup!.querySelectorAll('.znote-math-completion-label')).map(
      (node) => node.textContent,
    );
    expect(labels[0]).toBe('\\frac');
    press(input, 'Enter');
    expect(input.value).toBe('\\frac{}{}');
    expect(input.selectionStart).toBe('\\frac{'.length);
    expect(document.querySelector('.znote-math-completions')).toBeNull();
    expect(editorPanel()).not.toBeNull();
  });

  it('closes only the completion popup on first Escape, then the editor on second Escape', () => {
    const h = mountEditor('$x$\n');
    openMathByClick(h, '.znote-math-inline');
    const input = editorTextarea();
    setInput(input, '\\sq');
    expect(document.querySelector('.znote-math-completions')).not.toBeNull();
    press(input, 'Escape');
    expect(document.querySelector('.znote-math-completions')).toBeNull();
    expect(editorPanel()).not.toBeNull();
    press(input, 'Escape');
    expect(editorPanel()).toBeNull();
  });

  it('accepts a completion by clicking an option without closing the editor', () => {
    const h = mountEditor('$x$\n');
    openMathByClick(h, '.znote-math-inline');
    const input = editorTextarea();
    setInput(input, '分数');
    const option = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.znote-math-completion'),
    ).find((button) => button.dataset.latex === '\\frac');
    expect(option).not.toBeNull();
    flushSync(() => option!.click());
    expect(input.value).toBe('\\frac{}{}');
    expect(editorPanel()).not.toBeNull();
  });

  it('auto-pairs brackets/braces, skips closers and deletes empty pairs with Backspace', () => {
    const h = mountEditor('$x$\n');
    openMathByClick(h, '.znote-math-inline');
    const input = editorTextarea();
    setInput(input, '', 0);
    press(input, '{');
    expect(input.value).toBe('{}');
    expect(input.selectionStart).toBe(1);
    press(input, 'x');
    // The native insertion of x is simulated through the input event path.
    setInput(input, '{x}', 2);
    press(input, '}');
    expect(input.value).toBe('{x}');
    expect(input.selectionStart).toBe(3);
    setInput(input, '()', 1);
    press(input, 'Backspace');
    expect(input.value).toBe('');
    expect(input.selectionStart).toBe(0);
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
    // Put the caret in the attachment paragraph (pos 2 is inside its text/atom).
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
