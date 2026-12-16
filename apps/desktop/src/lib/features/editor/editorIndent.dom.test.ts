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
if (typeof window !== 'undefined') window.scrollBy = () => {};
if (typeof Element !== 'undefined') Element.prototype.scrollIntoView = () => {};

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorView } from 'prosemirror-view';

import Editor from './Editor';
import { editorSchema } from './schema';

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  instance: {
    scrollToPosition?: (pos: number) => void;
    selectRange?: (from: number, to: number) => void;
  };
  destroy: () => void;
}

const mounted: Harness[] = [];
const cleanups: Array<() => void> = [];
let posSpy: { mockRestore(): void } | null = null;
let pointerResult: { pos: number; inside: number; affinity: 0 } | null = null;
afterEach(() => {
  while (mounted.length) mounted.pop()?.destroy();
  while (cleanups.length) cleanups.pop()?.();
  posSpy?.mockRestore();
  posSpy = null;
  pointerResult = null;
});

function paragraph(text: string): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}
function listItem(text: string): PMNode {
  return editorSchema.node('list_item', null, [paragraph(text)]);
}
function taskItem(text: string): PMNode {
  return editorSchema.node('task_item', { checked: false }, [paragraph(text)]);
}
function bulletList(...items: PMNode[]): PMNode {
  return editorSchema.node('bullet_list', null, items);
}
function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}
function textPos(root: PMNode, needle: string): number {
  let found = -1;
  root.descendants((node, pos) => {
    if (found >= 0) return false;
    if (node.isText && node.text?.includes(needle)) found = pos + node.text.indexOf(needle);
    return true;
  });
  return found;
}

function mountEditor(initialDoc: PMNode, extraProps: Record<string, unknown> = {}): Harness {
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

function press(h: Harness, key: string, init: KeyboardEventInit = {}): void {
  h.surface.focus();
  flushSync(() => {
    h.surface.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

function button(h: Harness, role: string): HTMLButtonElement {
  return h.target.querySelector<HTMLButtonElement>(`.znote-toolbar [data-role="${role}"]`)!;
}

function openContextMenu(h: Harness, pos: number): HTMLElement {
  pointerResult = { pos, inside: pos, affinity: 0 };
  posSpy = vi
    .spyOn(EditorView.prototype, 'posAtCoords')
    .mockImplementation(() => pointerResult as never);
  flushSync(() => {
    h.surface.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 40,
        clientY: 60,
        button: 2,
      }),
    );
  });
  posSpy.mockRestore();
  posSpy = null;
  return h.target.querySelector<HTMLElement>('.znote-context-menu')!;
}

function contextCommand(menu: HTMLElement, id: string): HTMLButtonElement {
  return menu.querySelector<HTMLButtonElement>(`[data-context-command="${id}"]`)!;
}

describe('list indentation in the mounted editor', () => {
  it('does not indent paragraphs and explains why the tools are disabled', () => {
    const initial = doc(paragraph('hello'));
    const h = mountEditor(initial);
    h.instance.scrollToPosition!(2);
    flushSync();

    expect(button(h, 'outdent').disabled).toBe(true);
    expect(button(h, 'indent').disabled).toBe(true);
    expect(button(h, 'outdent').title).toContain('仅在列表中可用');
    expect(button(h, 'indent').title).toContain('仅在列表中可用');

    press(h, ']', { ctrlKey: true });
    press(h, '[', { ctrlKey: true });
    expect(h.surface.querySelector('p')?.textContent).toBe('hello');
    expect(h.surface.querySelector('[data-indent]')).toBeNull();

    const menu = openContextMenu(h, 2);
    for (const id of ['outdent', 'indent']) {
      const row = contextCommand(menu, id);
      expect(row.disabled, id).toBe(true);
      expect(row.getAttribute('aria-disabled'), id).toBe('true');
      expect(row.getAttribute('title'), id).toContain('仅在列表中可用');
    }
  });

  it('nests and lifts a list item with shortcuts and toolbar buttons', () => {
    const initial = doc(bulletList(listItem('one'), listItem('two')));
    const h = mountEditor(initial);
    h.instance.selectRange!(textPos(initial, 'two'), textPos(initial, 'two'));
    flushSync();

    expect(button(h, 'indent').disabled).toBe(false);
    expect(button(h, 'outdent').disabled).toBe(false);
    expect(button(h, 'indent').title).toBe('增加缩进 (Ctrl+])');

    press(h, ']', { ctrlKey: true });
    expect(h.surface.querySelector('ul ul')).not.toBeNull();
    expect(h.surface.querySelector('ul > li')?.textContent).toContain('one');
    expect(h.surface.querySelector('[data-indent]')).toBeNull();

    flushSync(() => button(h, 'outdent').click());
    expect(h.surface.querySelector('ul ul')).toBeNull();
    expect(h.surface.querySelectorAll('ul > li').length).toBe(2);

    flushSync(() => button(h, 'indent').click());
    expect(h.surface.querySelector('ul ul')).not.toBeNull();
    press(h, '[', { ctrlKey: true });
    expect(h.surface.querySelector('ul ul')).toBeNull();

    press(h, 'Tab');
    expect(h.surface.querySelector('ul ul')).not.toBeNull();
    press(h, 'Tab', { shiftKey: true });
    expect(h.surface.querySelector('ul ul')).toBeNull();
  });

  it('disables indent on the first item with a specific reason', () => {
    const initial = doc(bulletList(listItem('one'), listItem('two')));
    const h = mountEditor(initial);
    h.instance.selectRange!(textPos(initial, 'one'), textPos(initial, 'one'));
    flushSync();

    expect(button(h, 'indent').disabled).toBe(true);
    expect(button(h, 'indent').title).toContain('第一项无法缩进');
    // A top-level item can still be lifted out of its list.
    expect(button(h, 'outdent').disabled).toBe(false);
  });

  it('nests the rest under the first item when a multi-item selection starts there', () => {
    const initial = doc(
      bulletList(listItem('one'), listItem('two'), listItem('three')),
    );
    const h = mountEditor(initial);
    h.instance.selectRange!(textPos(initial, 'one'), textPos(initial, 'two'));
    flushSync();

    expect(button(h, 'indent').disabled).toBe(false);
    press(h, ']', { ctrlKey: true });

    const topList = h.surface.querySelector('ul')!;
    const topItems = Array.from(topList.children).filter((child) => child.tagName === 'LI');
    expect(topItems.length).toBe(2);
    const nested = topItems[0].querySelector('ul li');
    expect(nested?.textContent).toBe('two');
    expect(topItems[1].textContent).toBe('three');
    expect(h.surface.querySelector('[data-indent]')).toBeNull();
  });

  it('indents task list items as nested task lists', () => {
    const initial = doc(
      editorSchema.node('task_list', null, [taskItem('one'), taskItem('two')]),
    );
    const h = mountEditor(initial);
    h.instance.selectRange!(textPos(initial, 'two'), textPos(initial, 'two'));
    flushSync();

    expect(button(h, 'indent').disabled).toBe(false);
    press(h, ']', { ctrlKey: true });
    expect(h.surface.querySelector('.znote-task-list .znote-task-list')).not.toBeNull();
    expect(h.surface.querySelectorAll('.znote-task-list').length).toBe(2);

    press(h, '[', { ctrlKey: true });
    expect(h.surface.querySelectorAll('.znote-task-list').length).toBe(1);
  });

  it('offers enabled indent and outdent rows in the context menu inside a list', () => {
    const initial = doc(bulletList(listItem('one'), listItem('two')));
    const h = mountEditor(initial);
    const menu = openContextMenu(h, textPos(initial, 'two'));
    expect(contextCommand(menu, 'indent').disabled).toBe(false);
    expect(contextCommand(menu, 'outdent').disabled).toBe(false);
    flushSync(() => contextCommand(menu, 'indent').click());
    expect(h.surface.querySelector('ul ul')).not.toBeNull();
    expect(h.surface.querySelector('[data-indent]')).toBeNull();
  });

  it('adds the display-only first-line indent class without touching the editable surface classes', () => {
    const h = mountEditor(doc(paragraph('body')), { firstLineIndent: true });
    expect(h.target.querySelector('.znote-editor.first-line-indent')).not.toBeNull();
    expect(h.surface.classList.contains('ProseMirror')).toBe(true);
    expect(h.surface.classList.contains('first-line-indent')).toBe(false);
    const plain = mountEditor(doc(paragraph('body')));
    expect(plain.target.querySelector('.znote-editor.first-line-indent')).toBeNull();

    // Changing the setting at runtime toggles the wrapper class and must not
    // redecorate the surface element ProseMirror itself manages.
    const target = document.createElement('div');
    document.body.appendChild(target);
    const root = createRoot(target);
    cleanups.push(() => {
      flushSync(() => root.unmount());
      target.remove();
    });
    const initial = doc(paragraph('body'));
    const render = (firstLineIndent: boolean) =>
      flushSync(() =>
        root.render(createElement(Editor, { initialDoc: initial, firstLineIndent } as never)),
      );
    render(false);
    const surface = target.querySelector<HTMLElement>('.ProseMirror')!;
    expect(surface.classList.contains('ProseMirror')).toBe(true);
    expect(target.querySelector('.znote-editor.first-line-indent')).toBeNull();
    render(true);
    expect(surface.classList.contains('ProseMirror')).toBe(true);
    expect(target.querySelector('.znote-editor.first-line-indent')).not.toBeNull();

    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(resolve(here, 'Editor.css'), 'utf8');
    expect(css).toMatch(
      /\.znote-editor\.first-line-indent\s+\.znote-surface\s*>\s*p\s*\{[^}]*text-indent:\s*2em/,
    );
  });
});
