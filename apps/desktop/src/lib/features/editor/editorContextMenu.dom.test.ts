/**
 * Custom right-click menu in the mounted rich-text editor.
 *
 * Drives the real `Editor` with `posAtCoords` stubbed (jsdom has no layout):
 * opening from a `contextmenu` event, suppressing the native menu, hiding the
 * selection / table floating toolbars, selection vs. caret placement, commands
 * (bold, heading, table, table row insert), disabled rows, keyboard / Escape /
 * Tab / outside pointerdown / resize / scroll dismissal, reopening, read-only
 * shares, and the table command group inside vs. outside a table.
 */
import { flushSync, mount, tick, unmount } from './testEditor';

// jsdom lacks Range rects; ProseMirror queries them while syncing selection.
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
if (typeof window !== 'undefined') {
  window.scrollBy = () => {};
}
if (typeof Element !== 'undefined') {
  Element.prototype.scrollIntoView = () => {};
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorView } from 'prosemirror-view';
import type { CollabTransportHooks } from '../collab/collabClient';

import Editor from './Editor';
import { showToast } from '../../components/toast';
import { editorSchema } from './schema';
import { cellTextPosition } from './commands/table';
import { TABLE_COMMANDS } from './tableCommands';

vi.mock('../../components/toast', () => ({ showToast: vi.fn() }));

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  instance: {
    selectRange?: (from: number, to: number) => void;
    scrollToPosition?: (pos: number) => void;
    typeText?: (text: string) => void;
  };
  destroy: () => void;
}

const mounted: Harness[] = [];
let pointerResult: { pos: number; inside: number; affinity: -1 | 0 | 1 } | null = null;
let posSpy: { mockRestore(): void } | null = null;

beforeEach(() => {
  pointerResult = null;
  posSpy = vi
    .spyOn(EditorView.prototype, 'posAtCoords')
    .mockImplementation(() => pointerResult);
});

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  posSpy?.mockRestore();
  posSpy = null;
  pointerResult = null;
  vi.mocked(showToast).mockClear();
});

function pointAt(pos: number, inside = pos): void {
  pointerResult = { pos, inside, affinity: 0 };
}

function paragraph(text = ''): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function makeDoc(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}

function cell(text: string, header: boolean): PMNode {
  return editorSchema.node(header ? 'table_header' : 'table_cell', null, [paragraph(text)]);
}

function tableNode(): PMNode {
  return editorSchema.node('table', null, [
    editorSchema.node('table_row', null, [cell('A', true), cell('B', true)]),
    editorSchema.node('table_row', null, [cell('1', false), cell('2', false)]),
  ]);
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

function mountEditor(initialDoc?: PMNode, extraProps: Record<string, unknown> = {}): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(Editor as never, {
    target,
    props: { initialDoc, ...extraProps } as never,
  });
  flushSync();
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  if (!surface) throw new Error('editor surface not mounted');
  const harness: Harness = {
    target,
    surface,
    instance: instance as never,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function menuOf(h: Harness): HTMLElement | null {
  return h.target.querySelector<HTMLElement>('.znote-context-menu');
}

function openMenuAt(h: Harness, x: number, y: number): MouseEvent {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button: 2,
  });
  flushSync(() => {
    h.surface.dispatchEvent(event);
  });
  return event;
}

function pressMenuKey(menu: HTMLElement, key: string): void {
  flushSync(() => {
    menu.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

function clickCommand(h: Harness, id: string): void {
  const button = h.target.querySelector<HTMLButtonElement>(
    `[role="menu"] [data-context-command="${id}"]`,
  );
  if (!button) throw new Error(`no context menu item: ${id}`);
  flushSync(() => {
    button.click();
  });
}

function activeCommand(menu: HTMLElement): string | null {
  return (
    menu
      .querySelector('.znote-context-menu-item.active')
      ?.getAttribute('data-context-command') ?? null
  );
}

/** Hover a menu button the way a pointer does (React defers mouseover work a tick). */
async function hoverCommand(h: Harness, id: string): Promise<void> {
  const button = h.target.querySelector<HTMLButtonElement>(
    `[role="menu"] [data-context-command="${id}"]`,
  );
  if (!button) throw new Error(`no context menu item: ${id}`);
  button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  await tick();
  flushSync();
}

/* -------------------------------------------------------------------------- */
/* Opening, selection and commands                                             */
/* -------------------------------------------------------------------------- */

describe('editor context menu', () => {
  it('opens the custom menu and suppresses the native context menu', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(3);
    const event = openMenuAt(h, 40, 60);

    expect(event.defaultPrevented).toBe(true);
    const menu = menuOf(h);
    expect(menu).not.toBeNull();
    expect(menu?.getAttribute('role')).toBe('menu');
    expect(menu?.getAttribute('aria-label')).toBe('编辑菜单');
    expect(menu?.style.left).toBe('40px');
    expect(menu?.style.top).toBe('60px');
    expect(menu?.querySelectorAll('[data-context-command]').length).toBe(35);
    expect(document.activeElement).toBe(menu);
    expect(menu?.querySelectorAll('[role="group"]')[0]?.getAttribute('aria-label')).toBe('编辑');
  });

  it('hides the floating selection toolbar and bolds only the selected range', () => {
    const h = mountEditor(makeDoc(paragraph('hello world')));
    h.instance.selectRange!(1, 6); // "hello"
    flushSync();
    expect(h.target.querySelector('[data-floating-toolbar]')).not.toBeNull();

    pointAt(3); // inside the selection
    openMenuAt(h, 100, 80);
    expect(h.target.querySelector('[data-floating-toolbar]')).toBeNull();
    expect(menuOf(h)).not.toBeNull();

    const bold = h.target.querySelector<HTMLButtonElement>('[data-context-command="bold"]');
    expect(bold?.getAttribute('role')).toBe('menuitemcheckbox');
    expect(bold?.getAttribute('aria-checked')).toBe('false');

    clickCommand(h, 'bold');
    expect(h.surface.querySelector('strong')?.textContent).toBe('hello');
    expect(h.surface.textContent).toBe('hello world');
    expect(menuOf(h)).toBeNull();
    // The selection remains, so the floating toolbar returns after closing.
    expect(h.target.querySelector('[data-floating-toolbar]')).not.toBeNull();
  });

  it('moves the caret to the right-clicked block when outside the selection', () => {
    const first = paragraph('first');
    const second = paragraph('second');
    const doc = makeDoc(first, second);
    const h = mountEditor(doc);
    h.instance.selectRange!(1, 6); // selects "first"
    flushSync();

    pointAt(textPos(doc, 'second', 2));
    openMenuAt(h, 180, 160);
    clickCommand(h, 'h1');

    expect(h.surface.querySelector('h1')?.textContent).toBe('second');
    expect(h.surface.querySelector('p')?.textContent).toBe('first');
  });

  it('turns the right-clicked paragraph into a heading with no selection', () => {
    const doc = makeDoc(paragraph('first'), paragraph('second'));
    const h = mountEditor(doc);
    pointAt(textPos(doc, 'second', 2));
    openMenuAt(h, 180, 160);
    clickCommand(h, 'h1');

    expect(h.surface.querySelector('h1')?.textContent).toBe('second');
    expect(h.surface.querySelector('p')?.textContent).toBe('first');
  });

  it('still opens when coordinates cannot be resolved', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointerResult = null;
    const event = openMenuAt(h, 20, 20);
    expect(event.defaultPrevented).toBe(true);
    expect(menuOf(h)).not.toBeNull();
  });

  it('inserts a table from the insert group', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    clickCommand(h, 'table');
    expect(menuOf(h)).toBeNull();
    expect(h.surface.querySelector('table')).not.toBeNull();
  });

  it('uses horizontal icon rows for edit, headings, marks, alignment and lists, and labelled vertical rows for block and insert', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    const menu = menuOf(h)!;

    const groups = Array.from(menu.querySelectorAll<HTMLElement>('[role="group"]'));
    expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual([
      '编辑',
      '标题',
      '文字样式',
      '对齐',
      '块',
      '列表',
      '插入',
    ]);
    expect(groups.map((group) => group.getAttribute('data-layout'))).toEqual([
      'row',
      'row',
      'row',
      'row',
      'list',
      'row',
      'list',
    ]);
    expect(groups.map((group) => group.querySelectorAll('[data-context-command]').length)).toEqual([
      6, 7, 4, 3, 4, 5, 6,
    ]);

    const rowGroups = groups.filter((group) => group.getAttribute('data-layout') === 'row');
    expect(rowGroups.map((group) => group.getAttribute('aria-label'))).toEqual([
      '编辑',
      '标题',
      '文字样式',
      '对齐',
      '列表',
    ]);
    for (const group of rowGroups) {
      const cells = Array.from(group.children);
      expect(cells.every((cell) => cell.classList.contains('znote-context-menu-cell'))).toBe(true);
      expect(cells).toHaveLength(group.querySelectorAll('[data-context-command]').length);
      for (const button of Array.from(group.querySelectorAll<HTMLButtonElement>('button'))) {
        // Font-text glyphs inside the icon svg (H1–H6) count towards
        // textContent; strip the svg so this still asserts the button itself
        // has no visible text label.
        const clone = button.cloneNode(true) as HTMLButtonElement;
        clone.querySelector('svg')?.remove();
        expect(clone.textContent?.trim()).toBe('');
        expect(button.querySelector('svg')).not.toBeNull();
        expect(button.getAttribute('aria-label')).toBeTruthy();
        // Enabled icon buttons rely on the shared hover bubble instead of a
        // native title tooltip (which would duplicate it); disabled buttons
        // keep title so the reason is still exposed.
        if (button.disabled) expect(button.getAttribute('title')).toBeTruthy();
        else expect(button.getAttribute('title')).toBeNull();
        expect(button.querySelector('.znote-context-menu-label')).toBeNull();
        expect(button.querySelector('kbd')).toBeNull();
      }
    }
    expect(menu.querySelector('[data-context-command="bold"]')?.getAttribute('aria-label')).toBe(
      '粗体',
    );
    expect(menu.querySelector('[data-context-command="h1"]')?.getAttribute('aria-label')).toBe(
      '标题 1',
    );

    const listGroups = groups.filter((group) => group.getAttribute('data-layout') === 'list');
    expect(listGroups.map((group) => group.getAttribute('aria-label'))).toEqual([
      '块',
      '插入',
    ]);
    const groupByLabel = (label: string): HTMLElement =>
      groups.find((group) => group.getAttribute('aria-label') === label)!;
    const labelsOf = (label: string): string[] =>
      Array.from(groupByLabel(label).querySelectorAll<HTMLElement>('.znote-context-menu-label')).map(
        (element) => element.textContent ?? '',
      );
    expect(labelsOf('块')).toEqual(['代码块', '引用', '提示框', '折叠块']);
    expect(labelsOf('插入')).toEqual(['表格', '行内公式', '公式块', '分割线', '链接…', '附件']);
    for (const group of listGroups) {
      expect(group.querySelector('.znote-context-menu-cell')).toBeNull();
      for (const button of Array.from(group.querySelectorAll<HTMLButtonElement>('button'))) {
        expect(button.textContent?.trim()).not.toBe('');
        expect(button.querySelector('svg')).not.toBeNull();
        expect(button.querySelector('.znote-context-menu-label')?.textContent).toBeTruthy();
      }
    }
    // Edit is now an icon row like the other icon rows; its shortcuts show in the
    // hover tooltip instead of inline kbd hints (the insert list still shows them).
    const editGroup = groupByLabel('编辑');
    expect(editGroup.querySelectorAll('.znote-context-menu-cell')).toHaveLength(6);
    expect(Array.from(editGroup.querySelectorAll('[data-context-command]')).map((b) => b.getAttribute('data-context-command'))).toEqual(['copy', 'cut', 'paste', 'select-all', 'undo', 'redo']);
    for (const button of Array.from(editGroup.querySelectorAll<HTMLButtonElement>('button'))) {
      const clone = button.cloneNode(true) as HTMLButtonElement;
      clone.querySelector('svg')?.remove();
      expect(clone.textContent?.trim()).toBe('');
      expect(button.querySelector('.znote-context-menu-label')).toBeNull();
      expect(button.querySelector('kbd')).toBeNull();
    }
    expect(menu.querySelector('[data-context-command="copy"]')?.getAttribute('data-tooltip')).toBe(
      '复制（Ctrl+C，请先选择内容）',
    );
    expect(menu.querySelector('[data-context-command="redo"]')?.getAttribute('data-tooltip')).toBe('重做（Ctrl+Shift+Z）');
    expect(menu.querySelector('[data-context-command="bold"]')?.getAttribute('data-tooltip')).toBe('粗体（Ctrl+B）');
    const shortcutOf = (id: string): string | null =>
      menu
        .querySelector<HTMLElement>(`[data-context-command="${id}"] .znote-context-menu-shortcut`)
        ?.textContent ?? null;
    expect(shortcutOf('link')).toBe('Ctrl+K');
    expect(menu.querySelector('[data-context-command="link"]')?.getAttribute('aria-label')).toBe(
      '链接…',
    );
  });

  it('runs commands from the vertical labelled groups on click', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    clickCommand(h, 'quote');
    expect(menuOf(h)).toBeNull();
    expect(h.surface.querySelector('blockquote')?.textContent).toBe('hello');

    pointAt(2);
    openMenuAt(h, 40, 40);
    clickCommand(h, 'hr');
    expect(menuOf(h)).toBeNull();
    expect(h.surface.querySelector('hr')).not.toBeNull();
  });

  it('shows the checked state for vertical block toggles', () => {
    const h = mountEditor();
    h.instance.typeText!('> ');
    flushSync();
    pointAt(2);
    openMenuAt(h, 40, 40);
    const quote = h.target.querySelector<HTMLButtonElement>('[data-context-command="quote"]')!;
    expect(quote.getAttribute('role')).toBe('menuitemcheckbox');
    expect(quote.getAttribute('aria-checked')).toBe('true');
    expect(quote.classList.contains('checked')).toBe(true);
    expect(quote.querySelector('.znote-context-menu-check svg')).not.toBeNull();
  });

  it('shows tooltips for icon rows on hover and keyboard navigation, but not for labelled rows', async () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    const menu = menuOf(h)!;
    expect(h.target.querySelector('[role="tooltip"]')).toBeNull();

    // Edit is now an icon row too: its bubble shows name + shortcut, including
    // the disabled reason when the row is unavailable (copy/cut on a caret).
    await hoverCommand(h, 'copy');
    expect(activeCommand(menu)).toBe('copy');
    let tip = h.target.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tip?.textContent).toBe('复制（Ctrl+C，请先选择内容）');
    await hoverCommand(h, 'undo');
    expect(activeCommand(menu)).toBe('undo');
    tip = h.target.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tip?.textContent).toBe('撤销（Ctrl+Z）');

    await hoverCommand(h, 'bold');
    expect(activeCommand(menu)).toBe('bold');
    tip = h.target.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tip?.textContent).toBe('粗体（Ctrl+B）');
    expect(tip?.style.left).not.toBe('');
    expect(tip?.style.top).not.toBe('');

    await hoverCommand(h, 'h2');
    tip = h.target.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tip?.textContent).toBe('标题 2');

    // Vertical labelled rows already show their label, so no bubble appears.
    await hoverCommand(h, 'codeblock');
    expect(activeCommand(menu)).toBe('codeblock');
    expect(h.target.querySelector('[role="tooltip"]')).toBeNull();

    // Keyboard navigation inside the horizontal rows moves the highlight and shows the new name too.
    await hoverCommand(h, 'bold');
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('align-left');
    tip = h.target.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tip?.textContent).toBe('左对齐（Ctrl+Shift+L）');

    await hoverCommand(h, 'bold');
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('italic');
    tip = h.target.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tip?.textContent).toBe('斜体（Ctrl+I）');

    flushSync(() => {
      menu.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
    });
    await tick();
    flushSync();
    expect(h.target.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('marks checked toggles with aria-checked and a checked class', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    h.instance.selectRange!(1, 6);
    flushSync();
    pointAt(3);
    openMenuAt(h, 40, 40);
    const bold = h.target.querySelector<HTMLButtonElement>('[data-context-command="bold"]')!;
    expect(bold.getAttribute('role')).toBe('menuitemcheckbox');
    expect(bold.getAttribute('aria-checked')).toBe('false');
    expect(bold.classList.contains('checked')).toBe(false);
    clickCommand(h, 'bold');

    pointAt(3);
    openMenuAt(h, 40, 40);
    const reopened = menuOf(h)!;
    const checkedBold = reopened.querySelector<HTMLButtonElement>('[data-context-command="bold"]')!;
    expect(checkedBold.getAttribute('aria-checked')).toBe('true');
    expect(checkedBold.classList.contains('checked')).toBe(true);
    expect(
      reopened.querySelector('[data-context-command="h1"]')?.getAttribute('aria-checked'),
    ).toBe('false');
  });

  it('navigates the mixed layout with arrow keys', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    const menu = menuOf(h)!;

    // Copy and cut are disabled for a collapsed caret; the first enabled row is paste.
    expect(activeCommand(menu)).toBe('paste');
    // The edit group is one horizontal row: left/right walks and wraps over enabled cells.
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('select-all');
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('undo');
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('redo');
    expect(h.target.querySelector('[role="tooltip"]')?.textContent).toBe('重做（Ctrl+Shift+Z）');
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('paste');
    pressMenuKey(menu, 'ArrowLeft');
    expect(activeCommand(menu)).toBe('redo');
    // Down from column 5 (redo) lands on column 5 of the heading row (h6? see below).
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('h5');
    expect(h.target.querySelector('[role="tooltip"]')?.textContent).toBe('标题 5');
    pressMenuKey(menu, 'ArrowLeft');
    expect(activeCommand(menu)).toBe('h4');
    // Down from column 4 (h4) clamps into the mark row (code).
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('code');
    expect(h.target.querySelector('[role="tooltip"]')?.textContent).toBe('行内代码');
    // Down from column 4 clamps to the 3-cell alignment row (right).
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('align-right');
    expect(h.target.querySelector('[role="tooltip"]')?.textContent).toBe('右对齐（Ctrl+Shift+R）');
    // Leaving the horizontal row for a block-list item hides the tooltip bubble.
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('codeblock');
    expect(h.target.querySelector('[role="tooltip"]')).toBeNull();
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('quote');
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('callout');
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('details');
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('ordered');
    expect(h.target.querySelector('[role="tooltip"]')?.textContent).toBe('有序列表');
    pressMenuKey(menu, 'ArrowUp');
    expect(activeCommand(menu)).toBe('details');
    pressMenuKey(menu, 'ArrowUp');
    expect(activeCommand(menu)).toBe('callout');
    pressMenuKey(menu, 'ArrowUp');
    expect(activeCommand(menu)).toBe('quote');
  });

  it('activates the highlighted item with Enter or Space', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    let menu = menuOf(h)!;
    // Start on paste (first enabled edit row cell); two cells left is copy (disabled),
    // so go down to the heading row where h4 is enabled, then left to h1.
    expect(activeCommand(menu)).toBe('paste');
    pressMenuKey(menu, 'ArrowLeft');
    expect(activeCommand(menu)).toBe('redo');
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('h5');
    pressMenuKey(menu, 'ArrowLeft');
    pressMenuKey(menu, 'ArrowLeft');
    pressMenuKey(menu, 'ArrowLeft');
    pressMenuKey(menu, 'ArrowLeft');
    expect(activeCommand(menu)).toBe('h1');
    pressMenuKey(menu, 'Enter');
    expect(menuOf(h)).toBeNull();
    expect(h.surface.querySelector('h1')?.textContent).toBe('hello');

    const h2 = mountEditor(makeDoc(paragraph('world')));
    pointAt(2);
    openMenuAt(h2, 40, 40);
    menu = menuOf(h2)!;
    pressMenuKey(menu, 'ArrowLeft');
    pressMenuKey(menu, 'ArrowDown');
    pressMenuKey(menu, 'ArrowLeft');
    pressMenuKey(menu, 'ArrowLeft');
    pressMenuKey(menu, 'ArrowLeft');
    pressMenuKey(menu, 'ArrowLeft');
    expect(activeCommand(menu)).toBe('h1');
    pressMenuKey(menu, ' ');
    expect(menuOf(h2)).toBeNull();
    expect(h2.surface.querySelector('h1')?.textContent).toBe('world');
  });

  it('disables and ignores the link row for cross-paragraph selections', async () => {
    const doc = makeDoc(paragraph('first line'), paragraph('second line'));
    const h = mountEditor(doc);
    h.instance.selectRange!(1, textPos(doc, 'second', 0));
    flushSync();

    pointAt(textPos(doc, 'first', 1));
    openMenuAt(h, 80, 60);
    const link = h.target.querySelector<HTMLButtonElement>('[data-context-command="link"]');
    expect(link).not.toBeNull();
    expect(link!.disabled).toBe(true);
    expect(link!.getAttribute('aria-disabled')).toBe('true');
    expect(link!.getAttribute('role')).toBe('menuitemcheckbox');
    expect(link!.getAttribute('title')).toContain('跨段落选区暂不支持添加链接');
    expect(link!.querySelector('.znote-context-menu-label')?.textContent).toBe('链接…');

    // Vertical rows show their label directly (no bubble), while title keeps the reason.
    await hoverCommand(h, 'link');
    expect(h.target.querySelector('[role="tooltip"]')).toBeNull();
    expect(link!.getAttribute('title')).toContain('跨段落选区暂不支持添加链接');

    flushSync(() => link!.click());
    expect(menuOf(h)).not.toBeNull();
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();
  });

  it('skips the disabled link row when moving vertically', () => {
    const doc = makeDoc(paragraph('first line'), paragraph('second line'));
    const h = mountEditor(doc);
    h.instance.selectRange!(1, textPos(doc, 'second', 0));
    flushSync();

    pointAt(textPos(doc, 'first', 1));
    openMenuAt(h, 80, 60);
    const menu = menuOf(h)!;
    // Undo up wraps to the last visual row (attachment); up again skips the
    // disabled link row to hr; down skips it again to attachment.
    pressMenuKey(menu, 'ArrowUp');
    expect(activeCommand(menu)).toBe('attachment');
    pressMenuKey(menu, 'ArrowUp');
    expect(activeCommand(menu)).toBe('hr');
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('attachment');
  });
});

/* -------------------------------------------------------------------------- */
/* Dismissal                                                                   */
/* -------------------------------------------------------------------------- */

describe('editor context menu dismissal', () => {
  it('closes on Escape and returns focus to the editor', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    h.surface.focus();
    pointAt(2);
    openMenuAt(h, 40, 40);
    const menu = menuOf(h)!;
    expect(document.activeElement).toBe(menu);

    pressMenuKey(menu, 'Escape');
    expect(menuOf(h)).toBeNull();
    expect(document.activeElement).toBe(h.surface);
  });

  it('closes on Tab', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    pressMenuKey(menuOf(h)!, 'Tab');
    expect(menuOf(h)).toBeNull();
  });

  it('closes on an outside pointer press', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    flushSync(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(menuOf(h)).toBeNull();
  });

  it('closes on window resize and on editor scroll', async () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 60);
    flushSync(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(menuOf(h)).toBeNull();

    openMenuAt(h, 40, 60);
    const section = h.target.querySelector<HTMLElement>('.znote-surface');
    flushSync(() => section!.dispatchEvent(new Event('scroll')));
    await tick();
    flushSync();
    expect(menuOf(h)).toBeNull();
  });

  it('closes when the shared .editor-scroll container scrolls', () => {
    const target = document.createElement('div');
    const scroll = document.createElement('div');
    scroll.className = 'editor-scroll';
    target.appendChild(scroll);
    document.body.appendChild(target);
    const instance = mount(Editor as never, {
      target: scroll,
      props: { initialDoc: makeDoc(paragraph('hello')) } as never,
    });
    flushSync();
    const surface = target.querySelector<HTMLElement>('.ProseMirror');
    if (!surface) throw new Error('editor surface not mounted');
    const h: Harness = {
      target,
      surface,
      instance: instance as never,
      destroy: () => {
        unmount(instance);
        target.remove();
      },
    };
    mounted.push(h);
    pointAt(2);
    openMenuAt(h, 40, 60);
    expect(menuOf(h)).not.toBeNull();
    flushSync(() => scroll.dispatchEvent(new Event('scroll')));
    expect(menuOf(h)).toBeNull();
  });

  it('reopens at the new pointer position on a second right-click', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 60);
    const first = menuOf(h);
    expect(first?.style.left).toBe('40px');

    openMenuAt(h, 120, 140);
    const menus = h.target.querySelectorAll<HTMLElement>('.znote-context-menu');
    expect(menus).toHaveLength(1);
    expect(menus[0].style.left).toBe('120px');
    // The 602px fallback height leaves enough room for 140px in the 768px jsdom viewport.
    expect(menus[0].style.top).toBe('140px');
    expect(menus[0]).not.toBe(first);
  });
});

/* -------------------------------------------------------------------------- */
/* Table group                                                                 */
/* -------------------------------------------------------------------------- */

describe('editor context menu table commands', () => {
  it('shows the table group at the top inside a table and inserts a row below', async () => {
    const before = paragraph('before');
    const table = tableNode();
    const doc = makeDoc(before, table);
    const h = mountEditor(doc);
    const tablePos = before.nodeSize;
    const cellPos = cellTextPosition(tablePos, table, 1, 0);
    h.instance.selectRange!(cellPos, cellPos);
    flushSync();
    // Table commands live only in the right-click menu; selecting a cell no
    // longer raises a floating table toolbar.
    expect(h.target.querySelector('[data-table-toolbar]')).toBeNull();

    pointAt(cellPos);
    openMenuAt(h, 80, 90);
    const menu = menuOf(h)!;
    expect(menu).not.toBeNull();

    const groups = menu.querySelectorAll('[role="group"]');
    expect(groups[0].getAttribute('aria-label')).toBe('表格');
    expect(groups[0].getAttribute('data-layout')).toBe('row');
    expect(menu.querySelectorAll('[role="group"]')[0].getAttribute('aria-label')).toBe('表格');
    expect(
      Array.from(groups[0].querySelectorAll('[data-context-command]')).map((element) =>
        element.getAttribute('data-context-command'),
      ),
    ).toEqual(TABLE_COMMANDS.map((command) => command.id));
    expect(
      groups[0]
        .querySelector('[data-context-command="delete-table"]')
        ?.classList.contains('danger'),
    ).toBe(true);
    const tableButtons = Array.from(groups[0].querySelectorAll<HTMLButtonElement>('button'));
    expect(tableButtons).toHaveLength(8);
    for (const button of tableButtons) {
      expect(button.textContent?.trim()).toBe('');
      expect(button.querySelector('svg')).not.toBeNull();
    }
    const deleteTable = groups[0].querySelector<HTMLButtonElement>(
      '[data-context-command="delete-table"]',
    )!;
    expect(deleteTable.getAttribute('aria-label')).toBe('删除整个表格');
    await hoverCommand(h, 'delete-table');
    expect(h.target.querySelector('[role="tooltip"]')?.textContent).toBe('删除整个表格');
    expect(activeCommand(menu)).toBe('delete-table');

    expect(h.surface.querySelectorAll('table tr').length).toBe(2);
    clickCommand(h, 'insert-row-below');
    expect(menuOf(h)).toBeNull();
    expect(h.surface.querySelectorAll('table tr').length).toBe(3);
    // Still no floating table toolbar after the command.
    expect(h.target.querySelector('[data-table-toolbar]')).toBeNull();
  });

  it('opens the table group when right-clicking a cell from outside the table', () => {
    const before = paragraph('before');
    const table = tableNode();
    const doc = makeDoc(before, table);
    const h = mountEditor(doc);
    const tablePos = before.nodeSize;
    const cellPos = cellTextPosition(tablePos, table, 1, 0);
    h.instance.selectRange!(1, 1);
    flushSync();

    pointAt(cellPos);
    openMenuAt(h, 80, 90);
    const menu = menuOf(h)!;
    expect(menu.querySelectorAll('[role="group"]')[0].getAttribute('aria-label')).toBe('表格');
    expect(menu.querySelector('[data-context-command="insert-row-below"]')).not.toBeNull();
  });

  it('closes the table menu on Escape without raising a floating toolbar', () => {
    const before = paragraph('before');
    const table = tableNode();
    const doc = makeDoc(before, table);
    const h = mountEditor(doc);
    const cellPos = cellTextPosition(before.nodeSize, table, 1, 0);
    h.instance.selectRange!(cellPos, cellPos);
    flushSync();

    pointAt(cellPos);
    openMenuAt(h, 80, 90);
    expect(menuOf(h)).not.toBeNull();
    pressMenuKey(menuOf(h)!, 'Escape');
    expect(menuOf(h)).toBeNull();
    expect(h.target.querySelector('[data-table-toolbar]')).toBeNull();
  });

  it('shows the six-button alignment row inside a table and applies each axis independently', async () => {
    const before = paragraph('before');
    const table = tableNode();
    const doc = makeDoc(before, table);
    const h = mountEditor(doc);
    const tablePos = before.nodeSize;
    const cellPos = cellTextPosition(tablePos, table, 1, 0);
    h.instance.selectRange!(cellPos, cellPos);
    flushSync();
    pointAt(cellPos);
    openMenuAt(h, 80, 90);
    const menu = menuOf(h)!;
    // No 3×3 grid any more: one horizontal strip of six icon buttons.
    expect(menu.querySelector('[data-layout="grid"]')).toBeNull();
    const row = Array.from(menu.querySelectorAll<HTMLElement>('[role="group"]')).find(
      (group) => group.getAttribute('aria-label') === '表格对齐',
    )!;
    expect(row).not.toBeNull();
    expect(row.getAttribute('data-layout')).toBe('row');
    const buttons = Array.from(row.querySelectorAll<HTMLButtonElement>('[data-context-command]'));
    expect(buttons.map((button) => button.getAttribute('data-context-command'))).toEqual([
      'align-left',
      'align-center',
      'align-right',
      'valign-top',
      'valign-middle',
      'valign-bottom',
    ]);
    expect(buttons.every((button) => button.getAttribute('role') === 'menuitemcheckbox')).toBe(true);
    expect(buttons.every((button) => button.querySelector('svg') !== null)).toBe(true);
    // A default cell is left-aligned and middle-aligned: one checked button per axis.
    expect(
      buttons
        .filter((button) => button.getAttribute('aria-checked') === 'true')
        .map((button) => button.getAttribute('data-context-command')),
    ).toEqual(['align-left', 'valign-middle']);
    await hoverCommand(h, 'align-center');
    expect(h.target.querySelector('[role="tooltip"]')?.textContent).toBe('表格居中（Ctrl+Shift+E）');
    // Horizontal button: sets text-align only, vertical alignment stays default (middle).
    clickCommand(h, 'align-center');
    expect(menuOf(h)).toBeNull();
    const td = h.surface.querySelector('td')!;
    expect(td.getAttribute('style') ?? '').toContain('text-align: center');
    expect(td.getAttribute('style') ?? '').not.toContain('vertical-align');
    // Reopen on the same cell: the horizontal check moved, the vertical one did not.
    pointAt(cellPos);
    openMenuAt(h, 80, 90);
    const reopened = menuOf(h)!;
    const checked = (menuEl: HTMLElement): string[] => {
      const alignRow = Array.from(menuEl.querySelectorAll<HTMLElement>('[role="group"]')).find(
        (group) => group.getAttribute('aria-label') === '表格对齐',
      )!;
      return Array.from(
        alignRow.querySelectorAll<HTMLButtonElement>('[aria-checked="true"]'),
      ).map((button) => button.getAttribute('data-context-command') ?? '');
    };
    expect(checked(reopened)).toEqual(['align-center', 'valign-middle']);
    await hoverCommand(h, 'valign-top');
    expect(h.target.querySelector('[role="tooltip"]')?.textContent).toBe('表格顶部对齐（Ctrl+Alt+Shift+T）');
    // Vertical button: sets vertical-align only, keeping the horizontal alignment.
    clickCommand(h, 'valign-top');
    expect(menuOf(h)).toBeNull();
    const tdAfter = h.surface.querySelector('td')!;
    expect(tdAfter.getAttribute('style') ?? '').toContain('text-align: center');
    expect(tdAfter.getAttribute('style') ?? '').toContain('vertical-align: top');
    // Reopen again: now center + top are checked.
    pointAt(cellPos);
    openMenuAt(h, 80, 90);
    expect(checked(menuOf(h)!)).toEqual(['align-center', 'valign-top']);
    clickCommand(h, 'valign-bottom');
    const tdBottom = h.surface.querySelector('td')!;
    expect(tdBottom.getAttribute('style') ?? '').toContain('text-align: center');
    expect(tdBottom.getAttribute('style') ?? '').toContain('vertical-align: bottom');
  });

  it('walks the six-button alignment row with the arrow keys inside a table', () => {
    const before = paragraph('before');
    const table = tableNode();
    const doc = makeDoc(before, table);
    const h = mountEditor(doc);
    const cellPos = cellTextPosition(before.nodeSize, table, 1, 0);
    h.instance.selectRange!(cellPos, cellPos);
    flushSync();
    pointAt(cellPos);
    openMenuAt(h, 80, 90);
    const menu = menuOf(h)!;
    const tip = (): string | null | undefined =>
      h.target.querySelector('[role="tooltip"]')?.textContent;
    // First enabled item is the first table command; move to column 1 of the table row,
    // then drop into the alignment row at the same column (centre).
    expect(activeCommand(menu)).toBe('insert-row-above');
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('insert-row-below');
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('align-center');
    expect(tip()).toBe('表格居中（Ctrl+Shift+E）');
    // Left walks the row (alignment row) to the first cell; the 6-button row wraps.
    pressMenuKey(menu, 'ArrowLeft');
    expect(activeCommand(menu)).toBe('align-left');
    expect(tip()).toBe('表格左对齐（Ctrl+Shift+L）');
    pressMenuKey(menu, 'ArrowLeft');
    expect(activeCommand(menu)).toBe('valign-bottom');
    expect(tip()).toBe('表格底部对齐（Ctrl+Alt+Shift+B）');
    // Right walks across all six buttons and wraps back to the first.
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('align-left');
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('align-center');
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('align-right');
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('valign-top');
    expect(tip()).toBe('表格顶部对齐（Ctrl+Alt+Shift+T）');
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('valign-middle');
    expect(tip()).toBe('表格中部对齐（Ctrl+Alt+Shift+M）');
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('valign-bottom');
    // Up from the alignment row keeps the column in the 8-cell table row.
    pressMenuKey(menu, 'ArrowUp');
    expect(activeCommand(menu)).toBe('delete-row');
    // Back down lands on the alignment row again (column clamped), then the
    // edit row at the same column: redo, whose icon bubble shows the shortcut.
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('valign-bottom');
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('redo');
    expect(tip()).toBe('重做（Ctrl+Shift+Z）');
    // Down keeps column 5 into the heading row (h5), then clamps to the
    // mark row's last cell and into the vertical block list, which hides the bubble.
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('h5');
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('code');
    // In table mode the body alignment row is replaced; the next row is the
    // vertical block list, whose rows hide the bubble.
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('codeblock');
    expect(h.target.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('omits the table group outside a table', () => {
    const h = mountEditor(makeDoc(paragraph('plain')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    const menu = menuOf(h)!;
    const labels = Array.from(menu.querySelectorAll('[role="group"]')).map((group) =>
      group.getAttribute('aria-label'),
    );
    expect(labels).toEqual(['编辑', '标题', '文字样式', '对齐', '块', '列表', '插入']);
    expect(menu.querySelector('[data-context-command="insert-row-below"]')).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Read-only shares                                                            */
/* -------------------------------------------------------------------------- */

describe('editor context menu clipboard commands', () => {
  function stubExecCommand(fn: (command: string) => boolean): () => void {
    const target = document as unknown as { execCommand?: (command: string) => boolean };
    const had = Object.prototype.hasOwnProperty.call(target, 'execCommand');
    const previous = target.execCommand;
    target.execCommand = fn;
    return () => {
      if (had) target.execCommand = previous;
      else delete target.execCommand;
    };
  }

  function stubNavigatorClipboard(clipboard: unknown): () => void {
    const target = navigator as unknown as { clipboard?: unknown };
    const had = Object.prototype.hasOwnProperty.call(target, 'clipboard');
    const previous = target.clipboard;
    Object.defineProperty(target, 'clipboard', {
      value: clipboard,
      configurable: true,
      writable: true,
    });
    return () => {
      if (had) {
        Object.defineProperty(target, 'clipboard', {
          value: previous,
          configurable: true,
          writable: true,
        });
      } else {
        delete target.clipboard;
      }
    };
  }

  function browserClipboardEvent(
    h: Harness,
    command: string,
    sink: Array<[string, string]>,
  ): boolean {
    const event = new Event(command, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        clearData: () => {},
        setData: (type: string, value: string) => sink.push([type, value]),
        getData: () => '',
        files: [],
        items: [],
      },
    });
    flushSync(() => {
      h.surface.dispatchEvent(event);
    });
    return event.defaultPrevented;
  }

  function blobOf(text: string, type: string): Blob {
    return { text: async () => text, type } as unknown as Blob;
  }

  it('shows copy/cut/paste/select-all at the top of the edit group and disables copy/cut without a selection', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    const menu = menuOf(h)!;
    const editGroup = menu.querySelector<HTMLElement>('[role="group"][aria-label="编辑"]')!;
    // Edit is a horizontal icon row: no inline labels, shortcuts live in the tooltip.
    expect(editGroup.getAttribute('data-layout')).toBe('row');
    expect(editGroup.querySelectorAll('.znote-context-menu-label')).toHaveLength(0);
    expect(
      Array.from(editGroup.querySelectorAll('[data-context-command]')).map((el) =>
        el.getAttribute('data-context-command'),
      ),
    ).toEqual(['copy', 'cut', 'paste', 'select-all', 'undo', 'redo']);
    const button = (id: string) =>
      menu.querySelector<HTMLButtonElement>(`[data-context-command="${id}"]`)!;
    expect(button('copy').getAttribute('aria-label')).toBe('复制');
    expect(button('copy').disabled).toBe(true);
    expect(button('cut').disabled).toBe(true);
    expect(button('copy').getAttribute('title')).toContain('请先选择内容');
    expect(button('cut').getAttribute('title')).toContain('请先选择内容');
    expect(button('copy').getAttribute('data-tooltip')).toBe('复制（Ctrl+C，请先选择内容）');
    expect(button('paste').getAttribute('data-tooltip')).toBe('粘贴（Ctrl+V）');
    expect(button('redo').getAttribute('data-tooltip')).toBe('重做（Ctrl+Shift+Z）');
    expect(button('paste').disabled).toBe(false);
    expect(button('select-all').disabled).toBe(false);
    expect(button('copy').querySelector('svg')).not.toBeNull();
    expect(button('cut').querySelector('svg')).not.toBeNull();
    expect(button('paste').querySelector('svg')).not.toBeNull();
    expect(button('select-all').querySelector('svg')).not.toBeNull();

    // Right-clicking inside an existing selection keeps it, enabling copy/cut.
    h.instance.selectRange!(1, 6);
    flushSync();
    pointAt(3);
    openMenuAt(h, 100, 80);
    const selectedMenu = menuOf(h)!;
    expect(
      selectedMenu.querySelector<HTMLButtonElement>('[data-context-command="copy"]')!.disabled,
    ).toBe(false);
    expect(
      selectedMenu.querySelector<HTMLButtonElement>('[data-context-command="cut"]')!.disabled,
    ).toBe(false);
  });

  it('copies rich HTML and plain text, cuts removably, and undoes the cut', () => {
    const doc = makeDoc(
      editorSchema.node('paragraph', null, [
        editorSchema.text('hello', [editorSchema.marks.strong.create()]),
        editorSchema.text(' world'),
      ]),
    );
    const h = mountEditor(doc);
    const sink: Array<[string, string]> = [];
    const restore = stubExecCommand((command) => browserClipboardEvent(h, command, sink));
    try {
      h.instance.selectRange!(1, 6);
      flushSync();
      pointAt(3);
      openMenuAt(h, 100, 80);
      clickCommand(h, 'copy');
      expect(sink.find(([type]) => type === 'text/plain')?.[1]).toBe('hello');
      expect(sink.find(([type]) => type === 'text/html')?.[1]).toContain('<strong>hello</strong>');
      expect(h.surface.textContent).toBe('hello world');

      sink.length = 0;
      pointAt(3);
      openMenuAt(h, 100, 80);
      clickCommand(h, 'cut');
      expect(sink.find(([type]) => type === 'text/plain')?.[1]).toBe('hello');
      expect(h.surface.textContent).toBe(' world');

      pointAt(2);
      openMenuAt(h, 60, 60);
      clickCommand(h, 'undo');
      expect(h.surface.textContent).toBe('hello world');
      expect(h.surface.querySelector('strong')?.textContent).toBe('hello');
    } finally {
      restore();
    }
  });

  it('pastes Markdown blocks, bare URLs and rich HTML through the normal paste pipeline', async () => {
    const h = mountEditor(makeDoc(paragraph('')));
    const restore = stubNavigatorClipboard({ readText: async () => '# 标题\n- 项一\n- 项二' });
    try {
      pointAt(1);
      openMenuAt(h, 40, 40);
      clickCommand(h, 'paste');
      await vi.waitFor(() => {
        expect(h.surface.querySelector('h1')?.textContent).toBe('标题');
      });
      expect(
        Array.from(h.surface.querySelectorAll('li')).map((li) => li.textContent),
      ).toEqual(['项一', '项二']);
    } finally {
      restore();
    }
    h.destroy();
    mounted.pop();

    const url = mountEditor(makeDoc(paragraph('')));
    const restoreUrl = stubNavigatorClipboard({ readText: async () => 'https://example.com/x' });
    try {
      pointAt(1);
      openMenuAt(url, 40, 40);
      clickCommand(url, 'paste');
      await vi.waitFor(() => {
        expect(url.surface.querySelector('a')?.getAttribute('href')).toBe(
          'https://example.com/x',
        );
      });
    } finally {
      restoreUrl();
    }
    url.destroy();
    mounted.pop();

    const rich = mountEditor(makeDoc(paragraph('')));
    const restoreRich = stubNavigatorClipboard({
      read: async () => [
        {
          types: ['text/html', 'text/plain'],
          getType: async (type: string) =>
            type === 'text/html'
              ? blobOf('<p><strong>粗体</strong> <em>斜体</em></p>', type)
              : blobOf('粗体 斜体', type),
        },
      ],
    });
    try {
      pointAt(1);
      openMenuAt(rich, 40, 40);
      clickCommand(rich, 'paste');
      await vi.waitFor(() => {
        expect(rich.surface.querySelector('strong')?.textContent).toBe('粗体');
      });
      expect(rich.surface.querySelector('em')?.textContent).toBe('斜体');
    } finally {
      restoreRich();
    }
  });

  it('reports an unavailable clipboard instead of failing silently', async () => {
    const h = mountEditor(makeDoc(paragraph('')));
    const restoreClipboard = stubNavigatorClipboard({
      read: async () => {
        throw new Error('NotAllowedError');
      },
      readText: async () => {
        throw new Error('NotAllowedError');
      },
    });
    const restoreExec = stubExecCommand(() => false);
    try {
      pointAt(1);
      openMenuAt(h, 40, 40);
      clickCommand(h, 'paste');
      await vi.waitFor(() => {
        expect(showToast).toHaveBeenCalledWith('无法读取剪贴板，请按 Ctrl+V 粘贴', 'error');
      });
    } finally {
      restoreExec();
      restoreClipboard();
    }
  });

  it('selects the whole document with 全选', () => {
    const h = mountEditor(makeDoc(paragraph('first'), paragraph('second')));
    const sink: Array<[string, string]> = [];
    const restore = stubExecCommand((command) => browserClipboardEvent(h, command, sink));
    try {
      pointAt(2);
      openMenuAt(h, 40, 40);
      clickCommand(h, 'select-all');
      expect(menuOf(h)).toBeNull();

      // The menu now sees a non-empty document selection and copying it yields both paragraphs.
      pointAt(2);
      openMenuAt(h, 40, 40);
      const copy = h.target.querySelector<HTMLButtonElement>('[data-context-command="copy"]')!;
      expect(copy.disabled).toBe(false);
      clickCommand(h, 'copy');
      const text = sink.find(([type]) => type === 'text/plain')?.[1] ?? '';
      expect(text).toContain('first');
      expect(text).toContain('second');
    } finally {
      restore();
    }
  });
});

describe('editor context menu in read-only mode', () => {
  it('leaves the native context menu alone in a read-only collaboration share', () => {
    const collab = {
      docId: 'note-1',
      serverUrl: 'ws://hub',
      token: 'tok',
      role: 'read',
      displayName: 'alice',
      clientId: 1,
      heartbeatMs: 0,
      autoReconnect: false,
      now: () => 1_000,
      transportFactory: (_url: string, _token: string, hooks: CollabTransportHooks) => {
        hooks.onOpen();
        return {
          send: () => {},
          close: () => hooks.onClose('closed'),
        };
      },
    };
    const collabBridge = {
      async applyRemoteUpdate(docId: string) {
        return { doc_id: docId, note_id: 1, changed: false };
      },
    };
    const h = mountEditor(makeDoc(paragraph('hello')), { collab, collabBridge });
    pointAt(2);
    const event = openMenuAt(h, 40, 60);
    expect(event.defaultPrevented).toBe(false);
    expect(menuOf(h)).toBeNull();
  });
});
