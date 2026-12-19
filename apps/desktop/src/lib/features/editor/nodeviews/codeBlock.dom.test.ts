/**
 * Code block NodeView integration through the mounted Editor:
 * card/header structure, language presets + custom types, syntax token spans,
 * copy feedback, editing survival and Markdown fence persistence.
 */
import { flushSync, mount, unmount } from '../testEditor';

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

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import Editor from '../Editor';
import { showToast } from '../../../components/toast';
import { CODE_LANGUAGE_PRESETS } from '../codeLanguages';
import { editorDocToMarkdown } from '../md/toEditor';
import { editorSchema } from '../schema';

vi.mock('../../../components/toast', () => ({ showToast: vi.fn() }));

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  docs: PMNode[];
  instance: {
    insertPlainText?: (text: string) => void;
    selectRange?: (from: number, to: number) => void;
  };
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  document.querySelectorAll('.znote-code-lang-menu').forEach((node) => node.remove());
  vi.restoreAllMocks();
  vi.mocked(showToast).mockClear();
});

function codeBlock(text: string, params = ''): PMNode {
  return editorSchema.nodes.code_block.create(
    { params, fence: '```' },
    text ? [editorSchema.text(text)] : [],
  );
}

function docOf(...blocks: PMNode[]): PMNode {
  return editorSchema.nodes.doc.create(null, blocks);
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

function blockOf(h: Harness): HTMLElement {
  const block = h.surface.querySelector<HTMLElement>('.znote-code-block');
  if (!block) throw new Error('code block not rendered');
  return block;
}

function langButtonOf(h: Harness): HTMLButtonElement {
  const button = blockOf(h).querySelector<HTMLButtonElement>('.znote-code-lang');
  if (!button) throw new Error('language button missing');
  return button;
}

function openLanguageMenu(h: Harness): HTMLElement {
  langButtonOf(h).click();
  flushSync();
  const menu = document.querySelector<HTMLElement>('.znote-code-lang-menu');
  if (!menu) throw new Error('language menu did not open');
  return menu;
}

function typeQuery(menu: HTMLElement, value: string): HTMLInputElement {
  const search = menu.querySelector<HTMLInputElement>('.znote-code-lang-search')!;
  search.value = value;
  search.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  return search;
}

function optionValues(menu: HTMLElement): string[] {
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('.znote-code-lang-option')).map(
    (button) => button.dataset.language ?? '',
  );
}

describe('code block NodeView', () => {
  it('renders a language header, copy button and syntax-highlighted code spans', () => {
    const code = 'const x = "hi"; // note\nfunction f(a) { return 42; }';
    const h = mountEditor(docOf(codeBlock(code, 'js')));
    const block = blockOf(h);
    expect(block.getAttribute('data-language')).toBe('js');
    const header = block.querySelector<HTMLElement>('.znote-code-header');
    expect(header?.getAttribute('contenteditable')).toBe('false');
    expect(header?.getAttribute('role')).toBe('toolbar');
    expect(block.querySelector('.znote-code-lang-label')?.textContent).toBe('JavaScript');
    expect(langButtonOf(h).getAttribute('aria-label')).toBe('代码语言：JavaScript');
    expect(langButtonOf(h).getAttribute('aria-expanded')).toBe('false');
    expect(block.querySelector('.znote-code-copy-label')?.textContent).toBe('复制');

    const codeEl = block.querySelector<HTMLElement>('code.znote-code-content');
    expect(codeEl).not.toBeNull();
    expect(codeEl?.className).toContain('language-js');
    expect(codeEl?.className).toContain('hljs');
    expect(codeEl?.textContent).toBe(code);
    expect(codeEl?.querySelector('.hljs-keyword')?.textContent).toBe('const');
    expect(codeEl?.querySelector('.hljs-string')?.textContent).toBe('"hi"');
    expect(codeEl?.querySelector('.hljs-comment')?.textContent).toBe('// note');
    expect(codeEl?.querySelector('.hljs-number')?.textContent).toBe('42');
    expect(codeEl?.querySelector('.hljs-title')?.textContent).toBe('f');
    expect(codeEl?.querySelectorAll('span.hljs-keyword').length).toBeGreaterThanOrEqual(2);
  });

  it('renders plain text and unknown custom languages without breaking', () => {
    const plain = mountEditor(docOf(codeBlock('const x = 1;', '')));
    expect(blockOf(plain).querySelector('.znote-code-lang-label')?.textContent).toBe('纯文本');
    expect(blockOf(plain).querySelector('.znote-code-content .hljs-keyword')).toBeNull();

    const custom = mountEditor(docOf(codeBlock('let x = 1;', 'my-lang')));
    expect(blockOf(custom).querySelector('.znote-code-lang-label')?.textContent).toBe('my-lang');
    expect(blockOf(custom).querySelector('.znote-code-content .hljs-keyword')).toBeNull();
    expect(blockOf(custom).querySelector('code.znote-code-content')?.textContent).toBe('let x = 1;');
  });

  it('opens the preset menu, searches, puts an exact match first and switches language', () => {
    const h = mountEditor(docOf(codeBlock('const x = 1;', '')));
    const menu = openLanguageMenu(h);
    expect(langButtonOf(h).getAttribute('aria-expanded')).toBe('true');
    expect(menu.getAttribute('role')).toBe('menu');
    expect(menu.querySelector('.znote-code-lang-search')?.getAttribute('placeholder')).toBe(
      '搜索或输入自定义类型…',
    );
    const allOptions = menu.querySelectorAll<HTMLButtonElement>('.znote-code-lang-option');
    expect(allOptions.length).toBe(CODE_LANGUAGE_PRESETS.length);
    expect(allOptions[0].dataset.language).toBe('');
    expect(allOptions[0].getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(menu.querySelector('.znote-code-lang-search'));

    typeQuery(menu, 'java');
    expect(optionValues(menu)[0]).toBe('java');
    expect(optionValues(menu)).toContain('js');

    // Switch plain text → JavaScript: label, DOM class, document attrs and
    // decorations all refresh.
    menu.querySelector<HTMLButtonElement>('.znote-code-lang-option[data-language="js"]')!.click();
    flushSync();
    expect(document.querySelector('.znote-code-lang-menu')).toBeNull();
    expect(langButtonOf(h).getAttribute('aria-expanded')).toBe('false');
    expect(blockOf(h).querySelector('.znote-code-lang-label')?.textContent).toBe('JavaScript');
    expect(blockOf(h).querySelector('code.znote-code-content')?.className).toContain('language-js');
    expect(blockOf(h).querySelector('.znote-code-content .hljs-keyword')?.textContent).toBe('const');
    const afterJs = h.docs[h.docs.length - 1];
    expect(afterJs.firstChild?.attrs.params).toBe('js');
    expect(editorDocToMarkdown(afterJs).markdown).toContain('```js\nconst x = 1;\n```');

    // Search and switch to Python.
    const second = openLanguageMenu(h);
    typeQuery(second, 'pyth');
    expect(optionValues(second)[0]).toBe('python');
    second.querySelector<HTMLButtonElement>('.znote-code-lang-option[data-language="python"]')!.click();
    flushSync();
    expect(blockOf(h).querySelector('.znote-code-lang-label')?.textContent).toBe('Python');
    expect(blockOf(h).querySelector('code.znote-code-content')?.className).toContain('language-python');
    expect(h.docs[h.docs.length - 1].firstChild?.attrs.params).toBe('python');
  });

  it('supports custom language types and preserves extra fence params', () => {
    const custom = mountEditor(docOf(codeBlock('print("hi")', '')));
    const menu = openLanguageMenu(custom);
    const search = typeQuery(menu, 'My Lang');
    expect(search.value).toBe('My Lang');
    const customOption = menu.querySelector<HTMLButtonElement>('.znote-code-lang-option.custom');
    expect(customOption?.textContent).toContain('使用自定义类型 “My-Lang”');
    expect(customOption?.dataset.language).toBe('My-Lang');
    customOption!.click();
    flushSync();
    expect(blockOf(custom).querySelector('.znote-code-lang-label')?.textContent).toBe('My-Lang');
    expect(custom.docs[custom.docs.length - 1].firstChild?.attrs.params).toBe('My-Lang');
    expect(editorDocToMarkdown(custom.docs[custom.docs.length - 1]).markdown).toContain(
      '```My-Lang\nprint("hi")\n```',
    );

    const extra = mountEditor(docOf(codeBlock('const x = 1;', 'ts title="a"')));
    expect(blockOf(extra).querySelector('.znote-code-lang-label')?.textContent).toBe('TypeScript');
    const extraMenu = openLanguageMenu(extra);
    typeQuery(extraMenu, 'python');
    extraMenu.querySelector<HTMLButtonElement>('.znote-code-lang-option[data-language="python"]')!.click();
    flushSync();
    expect(extra.docs[extra.docs.length - 1].firstChild?.attrs.params).toBe('python title="a"');
    expect(editorDocToMarkdown(extra.docs[extra.docs.length - 1]).markdown).toContain(
      '```python title="a"',
    );
  });

  it('closes on Escape, outside pointerdown, resize and scroll; ignores internal scroll', () => {
    const h = mountEditor(docOf(codeBlock('const x = 1;', 'js')));
    let menu = openLanguageMenu(h);
    // Scrolling inside the options list keeps the menu open.
    const list = menu.querySelector<HTMLElement>('.znote-code-lang-options')!;
    flushSync(() => list.dispatchEvent(new Event('scroll')));
    expect(document.querySelector('.znote-code-lang-menu')).toBe(menu);
    // Scrolling the editor closes it.
    flushSync(() => document.body.dispatchEvent(new Event('scroll')));
    expect(document.querySelector('.znote-code-lang-menu')).toBeNull();

    menu = openLanguageMenu(h);
    // Pointerdown inside the menu keeps it open; outside closes it.
    flushSync(() =>
      menu.querySelector<HTMLElement>('.znote-code-lang-search')!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true }),
      ),
    );
    expect(document.querySelector('.znote-code-lang-menu')).toBe(menu);
    flushSync(() =>
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })),
    );
    expect(document.querySelector('.znote-code-lang-menu')).toBeNull();

    menu = openLanguageMenu(h);
    flushSync(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    );
    expect(document.querySelector('.znote-code-lang-menu')).toBeNull();
    expect(langButtonOf(h).getAttribute('aria-expanded')).toBe('false');

    menu = openLanguageMenu(h);
    flushSync(() => window.dispatchEvent(new Event('resize')));
    expect(document.querySelector('.znote-code-lang-menu')).toBeNull();
  });

  it('moves the active option with arrow keys and activates it with Enter', () => {
    const h = mountEditor(docOf(codeBlock('const x = 1;', '')));
    const menu = openLanguageMenu(h);
    const search = menu.querySelector<HTMLInputElement>('.znote-code-lang-search')!;
    flushSync(() =>
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })),
    );
    expect(menu.querySelector('.znote-code-lang-option.active')?.getAttribute('data-language')).toBe(
      'js',
    );
    flushSync(() =>
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    );
    expect(document.querySelector('.znote-code-lang-menu')).toBeNull();
    expect(blockOf(h).querySelector('.znote-code-lang-label')?.textContent).toBe('JavaScript');
  });

  it('copies the raw code and shows copied feedback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const code = 'const x = 1;\nconst y = 2;';
    const h = mountEditor(docOf(codeBlock(code, 'js')));
    const copy = blockOf(h).querySelector<HTMLButtonElement>('.znote-code-copy')!;
    copy.click();
    await Promise.resolve();
    await Promise.resolve();
    flushSync();
    expect(writeText).toHaveBeenCalledWith(code);
    expect(copy.querySelector('.znote-code-copy-label')?.textContent).toBe('已复制');
    expect(copy.getAttribute('aria-label')).toBe('已复制');
    expect(copy.classList.contains('copied')).toBe(true);
    // Copy feedback is also routed to the global bottom-left toast.
    expect(showToast).toHaveBeenCalledWith('已复制代码', 'success');
  });

  it('reports a clipboard failure through the toast and keeps the copy label', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const originalExec = document.execCommand;
    document.execCommand = () => false;
    try {
      const h = mountEditor(docOf(codeBlock('const x = 1;', 'js')));
      const copy = blockOf(h).querySelector<HTMLButtonElement>('.znote-code-copy')!;
      copy.click();
      await Promise.resolve();
      await Promise.resolve();
      flushSync();
      expect(showToast).toHaveBeenCalledWith('复制失败，请检查剪贴板权限', 'error');
      expect(copy.querySelector('.znote-code-copy-label')?.textContent).toBe('复制');
      expect(copy.classList.contains('copied')).toBe(false);
    } finally {
      document.execCommand = originalExec;
    }
  });

  it('keeps editing inside the code block and preserves the NodeView and highlighting', () => {
    const h = mountEditor(docOf(codeBlock('const x = 1;', 'js')));
    const blockBefore = blockOf(h);
    h.instance.selectRange!(1, 1);
    flushSync(() => h.instance.insertPlainText!('let '));
    expect(blockOf(h)).toBe(blockBefore);
    expect(blockOf(h).querySelector('code.znote-code-content')?.textContent).toBe(
      'let const x = 1;',
    );
    expect(blockOf(h).querySelector('.znote-code-lang-label')?.textContent).toBe('JavaScript');
    expect(blockOf(h).querySelectorAll('.znote-code-content .hljs-keyword').length).toBeGreaterThanOrEqual(2);
    expect(h.docs[h.docs.length - 1].firstChild?.textContent).toBe('let const x = 1;');
  });
});
