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
import { editorSchema } from './schema';
import { cellTextPosition } from './commands/table';
import { TABLE_COMMANDS } from './tableCommands';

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
    expect(menu?.querySelectorAll('[data-context-command]').length).toBe(18);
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

  it('renders each group as one horizontal row of icon-only buttons', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    const menu = menuOf(h)!;

    const groups = Array.from(menu.querySelectorAll<HTMLElement>('[role="group"]'));
    expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual([
      '编辑',
      '标题',
      '文字样式',
      '块',
      '列表',
      '插入',
    ]);
    expect(groups.map((group) => group.querySelectorAll('[data-context-command]').length)).toEqual([
      2, 3, 4, 2, 3, 4,
    ]);
    for (const group of groups) {
      const cells = Array.from(group.children);
      expect(cells.every((cell) => cell.classList.contains('znote-context-menu-cell'))).toBe(true);
      expect(cells).toHaveLength(group.querySelectorAll('[data-context-command]').length);
    }

    const buttons = Array.from(menu.querySelectorAll<HTMLButtonElement>('[data-context-command]'));
    expect(buttons).toHaveLength(18);
    for (const button of buttons) {
      expect(button.textContent?.trim()).toBe('');
      expect(button.querySelector('svg')).not.toBeNull();
      expect(button.getAttribute('aria-label')).toBeTruthy();
      expect(button.getAttribute('title')).toBeTruthy();
      expect(button.querySelector('.znote-context-menu-label')).toBeNull();
      expect(button.querySelector('kbd')).toBeNull();
    }
    expect(menu.querySelector('[data-context-command="bold"]')?.getAttribute('aria-label')).toBe(
      '粗体',
    );
    expect(menu.querySelector('[data-context-command="h1"]')?.getAttribute('aria-label')).toBe(
      '标题 1',
    );
    expect(menu.querySelector('[data-context-command="link"]')?.getAttribute('aria-label')).toBe(
      '链接…',
    );
  });

  it('shows the command name in a tooltip on hover and keyboard navigation', async () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    const menu = menuOf(h)!;
    expect(h.target.querySelector('[role="tooltip"]')).toBeNull();

    await hoverCommand(h, 'bold');
    expect(activeCommand(menu)).toBe('bold');
    let tip = h.target.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tip?.textContent).toBe('粗体');
    expect(tip?.style.left).not.toBe('');
    expect(tip?.style.top).not.toBe('');

    await hoverCommand(h, 'h2');
    tip = h.target.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tip?.textContent).toBe('标题 2');

    // Keyboard navigation moves the highlight and shows the new name too.
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('italic');
    tip = h.target.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tip?.textContent).toBe('斜体');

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

  it('navigates the icon grid with arrow keys and activates with Enter', () => {
    const h = mountEditor(makeDoc(paragraph('hello')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    const menu = menuOf(h)!;

    expect(activeCommand(menu)).toBe('undo');
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('redo');
    pressMenuKey(menu, 'ArrowDown');
    expect(activeCommand(menu)).toBe('h2');
    pressMenuKey(menu, 'ArrowLeft');
    expect(activeCommand(menu)).toBe('h1');
    expect(h.target.querySelector('[role="tooltip"]')?.textContent).toBe('标题 1');
    pressMenuKey(menu, 'Enter');

    expect(menuOf(h)).toBeNull();
    expect(h.surface.querySelector('h1')?.textContent).toBe('hello');
  });

  it('disables and ignores the link cell for cross-paragraph selections', async () => {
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

    // The disabled cell still explains itself on hover.
    await hoverCommand(h, 'link');
    expect(h.target.querySelector('[role="tooltip"]')?.textContent).toContain(
      '跨段落选区暂不支持添加链接',
    );

    flushSync(() => link!.click());
    expect(menuOf(h)).not.toBeNull();
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();
  });

  it('skips the disabled link cell when moving horizontally', () => {
    const doc = makeDoc(paragraph('first line'), paragraph('second line'));
    const h = mountEditor(doc);
    h.instance.selectRange!(1, textPos(doc, 'second', 0));
    flushSync();

    pointAt(textPos(doc, 'first', 1));
    openMenuAt(h, 80, 60);
    const menu = menuOf(h)!;
    // undo row -> Up wraps to the insert row col 0 (table), right -> hr,
    // right skips the disabled link -> attachment.
    pressMenuKey(menu, 'ArrowUp');
    expect(activeCommand(menu)).toBe('table');
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('hr');
    pressMenuKey(menu, 'ArrowRight');
    expect(activeCommand(menu)).toBe('attachment');
    expect(h.target.querySelector('[role="tooltip"]')?.textContent).toBe('附件');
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
    expect(tableButtons).toHaveLength(7);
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

  it('omits the table group outside a table', () => {
    const h = mountEditor(makeDoc(paragraph('plain')));
    pointAt(2);
    openMenuAt(h, 40, 40);
    const menu = menuOf(h)!;
    const labels = Array.from(menu.querySelectorAll('[role="group"]')).map((group) =>
      group.getAttribute('aria-label'),
    );
    expect(labels).toEqual(['编辑', '标题', '文字样式', '块', '列表', '插入']);
    expect(menu.querySelector('[data-context-command="insert-row-below"]')).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Read-only shares                                                            */
/* -------------------------------------------------------------------------- */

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
