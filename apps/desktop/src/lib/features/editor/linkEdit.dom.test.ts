import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorView } from 'prosemirror-view';
import { flushSync, mount, tick, unmount } from './testEditor';
import { linkAtSelection } from './commands/marks';
import { editorSchema } from './schema';
import { EditorState, TextSelection } from 'prosemirror-state';

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () => [] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
}
if (typeof Element !== 'undefined') {
  Element.prototype.scrollIntoView = () => {};
}

import Editor from './Editor';

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  instance: { scrollToPosition?: (pos: number) => void; selectRange?: (from: number, to: number) => void };
  destroy: () => void;
}

const mounted: Harness[] = [];
let pointerResult: { pos: number; inside: number; affinity: -1 | 0 | 1 } | null = null;
let posSpy: { mockRestore(): void } | null = null;

beforeEach(() => {
  pointerResult = null;
  posSpy = vi.spyOn(EditorView.prototype, 'posAtCoords').mockImplementation(() => pointerResult);
});
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  posSpy?.mockRestore();
  posSpy = null;
});

function mountEditor(doc: ReturnType<typeof linkedDoc>): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(Editor as never, { target, props: { initialDoc: doc } as never });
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

function linkedDoc() {
  const link = editorSchema.text('官网', [
    editorSchema.marks.link.create({ href: 'https://old.example', title: null }),
  ]);
  const before = editorSchema.text('访问 ');
  return editorSchema.node('doc', null, [
    editorSchema.node('paragraph', null, [before, link, editorSchema.text(' 结束')]),
  ]);
}

function openMenu(h: Harness, pos: number): HTMLElement {
  pointerResult = { pos, inside: pos, affinity: 0 };
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX: 30,
    clientY: 40,
    button: 2,
  });
  flushSync(() => h.surface.dispatchEvent(event));
  const menu = h.target.querySelector<HTMLElement>('.znote-context-menu');
  if (!menu) throw new Error('context menu did not open');
  return menu;
}

function setInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  flushSync(() => {
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('linkAtSelection', () => {
  it('expands a collapsed caret to the whole link run and preserves href/title', () => {
    const doc = linkedDoc();
    const base = EditorState.create({ schema: editorSchema, doc });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 5)));
    const link = linkAtSelection(state, editorSchema)!;
    expect(link.href).toBe('https://old.example');
    expect(link.text).toBe('官网');
    expect(doc.textBetween(link.from, link.to)).toBe('官网');
  });
});

describe('link context menu actions', () => {
  it('shows link actions inside a link and removes the link mark', () => {
    const h = mountEditor(linkedDoc());
    h.instance.scrollToPosition!(5); // inside "官网"
    const menu = openMenu(h, 5);
    const group = menu.querySelector('[role="group"][aria-label="链接"]');
    expect(group).not.toBeNull();
    const remove = menu.querySelector<HTMLButtonElement>('[data-context-command="remove-link"]')!;
    expect(remove).not.toBeNull();
    flushSync(() => remove.click());
    expect(h.surface.querySelector('a')).toBeNull();
    expect(h.surface.textContent).toBe('访问 官网 结束');
  });

  it('opens the edit-link dialog prefilled with the current link and saves new address/text', async () => {
    const h = mountEditor(linkedDoc());
    h.instance.scrollToPosition!(5);
    const menu = openMenu(h, 5);
    const edit = menu.querySelector<HTMLButtonElement>('[data-context-command="edit-link"]')!;
    flushSync(() => edit.click());
    await tick();
    expect(h.target.querySelector('[role="dialog"]')).not.toBeNull();
    const fields = Array.from(h.target.querySelectorAll<HTMLInputElement>('input.dialog-field'));
    expect(fields).toHaveLength(2);
    expect(fields[0].value).toBe('https://old.example');
    expect(fields[1].value).toBe('官网');
    setInput(fields[0], 'https://new.example');
    setInput(fields[1], '新官网');
    const submit = h.target.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    flushSync(() => submit.click());
    await tick();
    const anchor = h.surface.querySelector('a');
    expect(anchor?.getAttribute('href')).toBe('https://new.example');
    expect(anchor?.textContent).toBe('新官网');
    expect(h.surface.textContent).toBe('访问 新官网 结束');
  });

  it('does not show the link group outside a link', () => {
    const h = mountEditor(linkedDoc());
    h.instance.scrollToPosition!(2); // inside "访问 "
    const menu = openMenu(h, 2);
    expect(menu.querySelector('[role="group"][aria-label="链接"]')).toBeNull();
  });
});
