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
let posSpy: { mockRestore(): void } | null = null;
afterEach(() => {
  while (mounted.length) mounted.pop()?.destroy();
  posSpy?.mockRestore();
  posSpy = null;
});

function paragraph(text: string): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}
function heading(text: string): PMNode {
  return editorSchema.node('heading', { level: 1 }, [editorSchema.text(text)]);
}
function listItem(text: string): PMNode {
  return editorSchema.node('list_item', null, [paragraph(text)]);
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

function mountEditor(initialDoc: PMNode): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(Editor as never, { target, props: { initialDoc } as never });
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

function indentOf(el: Element | null): string | null {
  return el?.getAttribute('data-indent') ?? null;
}

describe('paragraph and heading indentation in the mounted editor', () => {
  it('indents and outdents the current paragraph with Ctrl+] and Ctrl+[', () => {
    const h = mountEditor(doc(paragraph('hello')));
    h.instance.scrollToPosition!(2);

    press(h, ']', { ctrlKey: true });
    let p = h.surface.querySelector('p')!;
    expect(indentOf(p)).toBe('1');
    expect((p as HTMLElement).style.paddingInlineStart).toBe('2em');

    press(h, ']', { ctrlKey: true });
    p = h.surface.querySelector('p')!;
    expect(indentOf(p)).toBe('2');
    expect((p as HTMLElement).style.paddingInlineStart).toBe('4em');

    press(h, '[', { ctrlKey: true });
    expect(indentOf(h.surface.querySelector('p'))).toBe('1');
    press(h, '[', { ctrlKey: true });
    expect(indentOf(h.surface.querySelector('p'))).toBeNull();
  });

  it('indents headings as well', () => {
    const h = mountEditor(doc(heading('Title')));
    h.instance.scrollToPosition!(2);
    press(h, ']', { ctrlKey: true });
    const h1 = h.surface.querySelector('h1')!;
    expect(indentOf(h1)).toBe('1');
    expect((h1 as HTMLElement).style.paddingInlineStart).toBe('2em');
  });

  it('wires the toolbar indent/outdent buttons and their disabled state', () => {
    const h = mountEditor(doc(paragraph('hello')));
    h.instance.scrollToPosition!(2);
    flushSync();

    expect(button(h, 'outdent').disabled).toBe(true);
    expect(button(h, 'indent').disabled).toBe(false);
    expect(button(h, 'indent').title).toBe('增加缩进 (Ctrl+])');

    flushSync(() => button(h, 'indent').click());
    expect(indentOf(h.surface.querySelector('p'))).toBe('1');
    expect(button(h, 'outdent').disabled).toBe(false);

    flushSync(() => button(h, 'outdent').click());
    expect(indentOf(h.surface.querySelector('p'))).toBeNull();
    expect(button(h, 'outdent').disabled).toBe(true);
  });

  it('keeps list indentation on the list level via toolbar and shortcut', () => {
    const initial = doc(
      editorSchema.node('bullet_list', null, [listItem('one'), listItem('two')]),
    );
    const h = mountEditor(initial);
    h.instance.selectRange!(textPos(initial, 'two'), textPos(initial, 'two'));
    flushSync();

    expect(button(h, 'indent').disabled).toBe(false);
    flushSync(() => button(h, 'indent').click());
    expect(h.surface.querySelector('ul ul')).not.toBeNull();
    expect(h.surface.querySelector('li [data-indent]')).toBeNull();

    press(h, '[', { ctrlKey: true });
    expect(h.surface.querySelector('ul ul')).toBeNull();
    expect(h.surface.querySelectorAll('ul > li').length).toBe(2);
  });

  it('offers indent in the context menu and disables outdent until indented', () => {
    posSpy = vi
      .spyOn(EditorView.prototype, 'posAtCoords')
      .mockImplementation(() => ({ pos: 2, inside: 2, affinity: 0 }) as never);
    const h = mountEditor(doc(paragraph('hello')));
    const openMenu = () => {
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
      return h.target.querySelector<HTMLElement>('.znote-context-menu')!;
    };
    const command = (menu: HTMLElement, id: string) =>
      menu.querySelector<HTMLButtonElement>(`[data-context-command="${id}"]`)!;

    let menu = openMenu();
    expect(command(menu, 'indent').disabled).toBe(false);
    expect(command(menu, 'outdent').disabled).toBe(true);
    expect(command(menu, 'outdent').getAttribute('aria-disabled')).toBe('true');
    flushSync(() => command(menu, 'indent').click());
    expect(indentOf(h.surface.querySelector('p'))).toBe('1');

    h.instance.scrollToPosition!(2);
    menu = openMenu();
    expect(command(menu, 'outdent').disabled).toBe(false);
    flushSync(() => command(menu, 'outdent').click());
    expect(indentOf(h.surface.querySelector('p'))).toBeNull();
  });
});
