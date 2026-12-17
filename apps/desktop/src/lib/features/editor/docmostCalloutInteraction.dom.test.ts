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
import { EditorView } from 'prosemirror-view';

import Editor from './Editor';
import { editorSchema } from './schema';
import { editorDocToMarkdown, markdownToEditorDoc } from './md/toEditor';

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  doc: PMNode;
  docs: PMNode[];
  instance: {
    typeText?: (text: string) => void;
    selectRange?: (from: number, to: number) => void;
    scrollToPosition?: (pos: number) => void;
  };
  destroy: () => void;
}

const mounted: Harness[] = [];
let posSpy: { mockRestore(): void } | null = null;

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  posSpy?.mockRestore();
  posSpy = null;
  document.querySelectorAll('.znote-callout-picker').forEach((node) => node.remove());
});

function mountDocument(doc: PMNode): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const docs: PMNode[] = [];
  const instance = mount(Editor as never, {
    target,
    props: {
      initialDoc: doc,
      onchange: (next: PMNode) => docs.push(next),
    } as never,
  });
  flushSync();
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  if (!surface) throw new Error('editor surface not mounted');
  const harness: Harness = {
    target,
    surface,
    doc,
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

function mountEditor(markdown = ''): Harness {
  return mountDocument(markdownToEditorDoc(markdown).doc);
}

function press(h: Harness, key: string, init: KeyboardEventInit = {}): void {
  h.surface.focus();
  flushSync(() => {
    h.surface.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

function textPos(doc: PMNode, needle: string, offset = 0): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (node.isText && node.text) {
      const index = node.text.indexOf(needle);
      if (index >= 0) found = pos + index + offset;
    }
    return true;
  });
  if (found < 0) throw new Error(`text not found: ${needle}`);
  return found;
}

/** Cursor position inside the first empty paragraph nested in a callout. */
function emptyCalloutParagraphCursor(doc: PMNode): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (node.type.name !== 'paragraph' || node.content.size !== 0) return true;
    const $pos = doc.resolve(pos);
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      if ($pos.node(depth).type.name === 'callout') {
        found = pos + 1;
        return false;
      }
    }
    return true;
  });
  if (found < 0) throw new Error('no empty paragraph inside callout');
  return found;
}

function lastMarkdown(h: Harness): string {
  const doc = h.docs[h.docs.length - 1] ?? h.doc;
  return editorDocToMarkdown(doc).markdown;
}

function toolbarButton(h: Harness, role: string): HTMLButtonElement {
  const button = h.target.querySelector<HTMLButtonElement>(
    `[aria-label="格式工具栏"] [data-role="${role}"]`,
  );
  if (!button) throw new Error(`toolbar button not found: ${role}`);
  return button;
}

function openContextMenu(h: Harness): HTMLElement {
  flushSync(() => {
    h.surface.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 60,
        clientY: 80,
        button: 2,
      }),
    );
  });
  const menu = h.target.querySelector<HTMLElement>('.znote-context-menu');
  if (!menu) throw new Error('context menu did not open');
  return menu;
}

function clickContextCommand(h: Harness, id: string): void {
  const button = h.target.querySelector<HTMLButtonElement>(
    `[data-context-command="${id}"]`,
  );
  if (!button) throw new Error(`context command not found: ${id}`);
  flushSync(() => button.click());
}

describe('callout/toggle insertion commands', () => {
  it('inserts a callout and a toggle from the format toolbar', () => {
    const h = mountEditor();
    expect(toolbarButton(h, 'callout').getAttribute('aria-label')).toBe('提示框');
    expect(toolbarButton(h, 'details-toggle').getAttribute('aria-label')).toBe('折叠块');

    flushSync(() => toolbarButton(h, 'callout').click());
    expect(h.surface.querySelector('.znote-callout')).not.toBeNull();
    expect(lastMarkdown(h)).toContain(':::info');
    h.instance.typeText?.('信息内容');
    expect(
      h.surface.querySelector('.znote-callout-content')?.textContent,
    ).toBe('信息内容');

    flushSync(() => toolbarButton(h, 'details-toggle').click());
    expect(h.surface.querySelectorAll('.znote-details').length).toBeGreaterThan(0);
    expect(h.surface.querySelector('.znote-details-summary')).not.toBeNull();
    h.instance.typeText?.('折叠标题');
    expect(h.surface.querySelector('.znote-details-summary')?.textContent).toContain(
      '折叠标题',
    );
    h.docs.slice();
    expect(lastMarkdown(h)).toMatch(/<details markdown="1"( open)?>/);
  });

  it('creates callout and toggle from the / slash menu', () => {
    const callout = mountEditor();
    callout.instance.typeText?.('/提示框');
    flushSync();
    press(callout, 'Enter');
    expect(callout.surface.querySelector('.znote-callout')).not.toBeNull();
    expect(callout.surface.textContent).not.toContain('/提示框');

    const toggle = mountEditor();
    toggle.instance.typeText?.('/折叠块');
    flushSync();
    press(toggle, 'Enter');
    expect(toggle.surface.querySelector('.znote-details')).not.toBeNull();
    expect(toggle.surface.querySelector('.znote-details-summary')).not.toBeNull();
  });

  it('inserts callout and toggle from the editor context menu', () => {
    const h = mountEditor('hello\n');
    h.instance.selectRange?.(2, 2);
    openContextMenu(h);
    clickContextCommand(h, 'callout');
    expect(h.surface.querySelector('.znote-callout')?.textContent).toBe('hello');
    expect(lastMarkdown(h)).toContain(':::info');

    const second = mountEditor('world\n');
    second.instance.selectRange?.(2, 2);
    openContextMenu(second);
    clickContextCommand(second, 'details');
    expect(second.surface.querySelector('.znote-details')).not.toBeNull();
    expect(
      second.surface.querySelector('.znote-details-content')?.textContent,
    ).toBe('world');
  });
});

describe('callout type picker near the mouse', () => {
  it('opens near the click point, switches type, and keeps content', () => {
    const h = mountEditor(':::info\n信息\n:::\n');
    const card = h.surface.querySelector<HTMLElement>('.znote-callout')!;
    const button = card.querySelector<HTMLButtonElement>('.znote-callout-icon')!;
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');

    flushSync(() => {
      button.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 200, clientY: 150 }),
      );
    });
    const picker = document.querySelector<HTMLElement>('.znote-callout-picker');
    expect(picker).not.toBeNull();
    expect(picker?.getAttribute('role')).toBe('menu');
    expect(picker?.style.position).toBe('');
    expect(picker?.style.left).toBe('184px');
    expect(picker?.style.top).toBe('158px');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const options = Array.from(
      picker!.querySelectorAll<HTMLButtonElement>('.znote-callout-picker-option'),
    );
    expect(options.map((option) => option.dataset.calloutType)).toEqual([
      'info',
      'note',
      'success',
      'warning',
      'danger',
      'default',
    ]);
    expect(options.map((option) => option.getAttribute('aria-label'))).toEqual([
      '信息',
      '笔记',
      '成功',
      '警告',
      '危险',
      '默认',
    ]);
    expect(options.filter((o) => o.getAttribute('aria-checked') === 'true').map((o) => o.dataset.calloutType)).toEqual(['info']);
    expect(options[0].classList.contains('active')).toBe(true);

    const note = options.find((option) => option.dataset.calloutType === 'note')!;
    flushSync(() => note.click());
    expect(document.querySelector('.znote-callout-picker')).toBeNull();
    expect(card.dataset.calloutType).toBe('note');
    expect(card.dataset.calloutKind).toBe('note');
    expect(card.querySelector('.znote-callout-content')?.textContent).toBe('信息');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(lastMarkdown(h)).toContain(':::note\n信息\n:::');
  });

  it('closes on Escape or an outside pointer press without changing the type', () => {
    const h = mountEditor(':::warning\n提醒\n:::\n');
    const card = h.surface.querySelector<HTMLElement>('.znote-callout')!;
    const button = card.querySelector<HTMLButtonElement>('.znote-callout-icon')!;
    flushSync(() => button.click());
    expect(document.querySelector('.znote-callout-picker')).not.toBeNull();
    flushSync(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('.znote-callout-picker')).toBeNull();
    expect(card.dataset.calloutKind).toBe('warning');
    expect(button.getAttribute('aria-expanded')).toBe('false');

    flushSync(() => button.click());
    expect(document.querySelector('.znote-callout-picker')).not.toBeNull();
    flushSync(() => {
      document.body.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector('.znote-callout-picker')).toBeNull();
    expect(card.dataset.calloutKind).toBe('warning');
  });
});

describe('callout type row in the context menu', () => {
  it('prepends a six-option type row inside a callout and switches type on click', () => {
    const h = mountEditor(':::info\n信息\n:::\n');
    const contentPos = textPos(h.doc, '信息', 1);
    h.instance.selectRange?.(contentPos, contentPos);
    const menu = openContextMenu(h);
    const firstGroup = menu.querySelector<HTMLElement>('[role="group"]')!;
    expect(firstGroup.getAttribute('aria-label')).toBe('提示框类型');
    const buttons = Array.from(firstGroup.querySelectorAll<HTMLButtonElement>('[data-context-command]'));
    expect(buttons.map((button) => button.getAttribute('data-context-command'))).toEqual([
      'callout-info',
      'callout-note',
      'callout-success',
      'callout-warning',
      'callout-danger',
      'callout-default',
    ]);
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
      '信息',
      '笔记',
      '成功',
      '警告',
      '危险',
      '默认',
    ]);
    expect(buttons.map((button) => button.dataset.calloutType)).toEqual([
      'info',
      'note',
      'success',
      'warning',
      'danger',
      'default',
    ]);
    expect(buttons.filter((button) => button.getAttribute('aria-checked') === 'true').map((button) => button.getAttribute('data-context-command'))).toEqual([
      'callout-info',
    ]);
    expect(buttons[0].classList.contains('callout-option')).toBe(true);

    clickContextCommand(h, 'callout-danger');
    const card = h.surface.querySelector<HTMLElement>('.znote-callout')!;
    expect(card.dataset.calloutKind).toBe('danger');
    expect(card.dataset.calloutType).toBe('danger');
    expect(card.querySelector('.znote-callout-content')?.textContent).toBe('信息');
    expect(lastMarkdown(h)).toContain(':::danger\n信息\n:::');
  });

  it('does not show the callout type row outside a callout', () => {
    const h = mountEditor('plain\n');
    h.instance.selectRange?.(2, 2);
    const menu = openContextMenu(h);
    expect(menu.querySelector('[aria-label="提示框类型"]')).toBeNull();
    expect(menu.querySelector('[data-context-command^="callout-"]')).toBeNull();
  });

  it('resolves the callout at right-click coordinates even when the selection is elsewhere', () => {
    const h = mountEditor(':::note\n信息\n:::\n');
    const inside = textPos(h.doc, '信息');
    posSpy = vi
      .spyOn(EditorView.prototype, 'posAtCoords')
      .mockImplementation(() => ({ pos: inside, inside, affinity: 0 }));
    const menu = openContextMenu(h);
    expect(menu.querySelector('[aria-label="提示框类型"]')).not.toBeNull();
    expect(
      menu
        .querySelector('[data-context-command="callout-note"]')
        ?.getAttribute('aria-checked'),
    ).toBe('true');
  });

  it('shows the type row when right-clicking the callout type button itself', () => {
    const h = mountEditor(':::warning\n信息\n:::\n');
    const inside = textPos(h.doc, '信息');
    posSpy = vi
      .spyOn(EditorView.prototype, 'posAtCoords')
      .mockImplementation(() => ({ pos: inside, inside, affinity: 0 }));
    const icon = h.surface.querySelector<HTMLButtonElement>('.znote-callout-icon')!;
    flushSync(() => {
      icon.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 60,
          clientY: 80,
          button: 2,
        }),
      );
    });
    const menu = h.target.querySelector<HTMLElement>('.znote-context-menu');
    expect(menu).not.toBeNull();
    expect(menu?.querySelector('[aria-label="提示框类型"]')).not.toBeNull();
    expect(
      menu?.querySelector('[data-context-command="callout-warning"]')?.getAttribute('aria-checked'),
    ).toBe('true');
  });
});

describe('deleting Docmost blocks from the keyboard', () => {
  it('unwraps a details toggle from the start of its summary', () => {
    const source = `<details markdown="1">
<summary>标题</summary>

正文

</details>
`;
    const h = mountEditor(source);
    const summaryStart = textPos(h.doc, '标题');
    h.instance.selectRange?.(summaryStart, summaryStart);
    press(h, 'Backspace');
    expect(h.surface.querySelector('.znote-details')).toBeNull();
    const paragraphs = Array.from(h.surface.querySelectorAll('p')).map((p) => p.textContent);
    expect(paragraphs).toEqual(['标题', '正文', '']);
  });

  it('drops an empty summary and deletes a completely empty toggle', () => {
    const h = mountEditor('<details markdown="1">\n<summary></summary>\n\n正文\n\n</details>\n');
    h.instance.selectRange?.(2, 2);
    press(h, 'Backspace');
    expect(h.surface.querySelector('.znote-details')).toBeNull();
    expect(h.surface.querySelector('p')?.textContent).toBe('正文');

    const empty = mountEditor('<details markdown="1">\n<summary></summary>\n\n\n\n</details>\n');
    empty.instance.selectRange?.(2, 2);
    press(empty, 'Backspace');
    expect(empty.surface.querySelector('.znote-details')).toBeNull();
    expect(empty.surface.querySelector('p')).not.toBeNull();
  });

  it('deletes an empty callout and unwraps a non-empty one at its first block start', () => {
    const empty = mountEditor(':::info\n:::\n');
    const emptyPos = 2;
    empty.instance.selectRange?.(emptyPos, emptyPos);
    press(empty, 'Backspace');
    expect(empty.surface.querySelector('.znote-callout')).toBeNull();
    expect(empty.surface.querySelector('p')).not.toBeNull();

    const filled = mountEditor(':::warning\n提醒内容\n:::\n');
    const start = textPos(filled.doc, '提醒内容');
    filled.instance.selectRange?.(start, start);
    press(filled, 'Backspace');
    expect(filled.surface.querySelector('.znote-callout')).toBeNull();
    expect(filled.surface.querySelector('p')?.textContent).toBe('提醒内容');
  });

  it('exits a callout to a fresh paragraph on Enter in a trailing empty paragraph', () => {
    const paragraph = (text: string): PMNode =>
      editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('callout', { type: 'info' }, [paragraph('第一段'), paragraph('')]),
    ]);
    const h = mountDocument(doc);
    expect(h.surface.querySelectorAll('.znote-callout-content p').length).toBe(2);
    const emptyPos = emptyCalloutParagraphCursor(h.doc);
    h.instance.selectRange?.(emptyPos, emptyPos);
    press(h, 'Enter');
    expect(h.surface.querySelector('.znote-callout')).not.toBeNull();
    expect(h.surface.querySelectorAll('.znote-callout-content p').length).toBe(1);
    // Fresh exit paragraph plus the auto trailing blank paragraph.
    expect(h.surface.querySelectorAll(':scope > p').length).toBe(2);
  });
});
