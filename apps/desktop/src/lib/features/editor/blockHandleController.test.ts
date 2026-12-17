import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

import { editorSchema } from './schema';
import { createBlockHandleController, type BlockHandleSnapshot } from './blockHandle';

function p(text: string) {
  return editorSchema.node('paragraph', null, [editorSchema.text(text)]);
}

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function pointerEvent(type: string, x: number, y: number, pointerId = 1): PointerEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  Object.defineProperty(event, 'button', { value: 0 });
  return event as unknown as PointerEvent;
}

interface Fake {
  view: EditorView;
  dom: HTMLDivElement;
  snapshot: () => BlockHandleSnapshot;
  setPointerPos: (pos: number | null) => void;
  setState: (state: EditorState) => void;
}

function fakeView(): Fake {
  const doc = editorSchema.node('doc', null, [p('one'), p('two')]);
  const base = EditorState.create({ schema: editorSchema, doc });
  let state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 7)));
  const dom = document.createElement('div');
  document.body.appendChild(dom);
  const blocks = new Map<number, HTMLElement>();
  const make = (r: DOMRect) => {
    const el = document.createElement('p');
    el.getBoundingClientRect = () => r;
    return el;
  };
  blocks.set(0, make(rect(10, 0, 200, 20)));
  blocks.set(5, make(rect(10, 40, 200, 20)));
  let pointerPos: number | null = null;
  let currentSnapshot: BlockHandleSnapshot | null = null;
  const view = {
    dom,
    get state() {
      return state;
    },
    posAtCoords: () => (pointerPos === null ? null : { pos: pointerPos, inside: pointerPos, affinity: 0 }),
    nodeDOM: (pos: number) => blocks.get(pos) ?? null,
    dispatch(tr: import('prosemirror-state').Transaction) {
      state = state.apply(tr);
    },
  } as unknown as EditorView;
  return {
    view,
    dom,
    snapshot: () => currentSnapshot!,
    setPointerPos: (pos) => {
      pointerPos = pos;
    },
    setState: (next) => {
      state = next;
    },
  };
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe('createBlockHandleController', () => {
  it('shows the handle over the hovered top-level block and opens the menu on click', () => {
    const fake = fakeView();
    const onChange = vi.fn();
    const onOpenMenu = vi.fn();
    const controller = createBlockHandleController(fake.view, {
      onChange,
      onOpenMenu,
    });
    cleanup = () => {
      controller.destroy();
      fake.dom.remove();
    };
    fake.setPointerPos(7); // inside "two"
    fake.dom.dispatchEvent(pointerEvent('pointermove', 50, 50));
    expect(controller.snapshot()).toMatchObject({
      visible: true,
      blockPos: 5,
      left: 10,
      top: 40,
      width: 200,
      height: 20,
    });

    const button = document.createElement('button');
    button.getBoundingClientRect = () => rect(5, 42, 22, 24);
    (button as unknown as { setPointerCapture: () => void }).setPointerCapture = () => {};
    const down = pointerEvent('pointerdown', 10, 50);
    controller.handlePointerDown(down, button);
    window.dispatchEvent(pointerEvent('pointerup', 10, 50));
    expect(onOpenMenu).toHaveBeenCalledTimes(1);
    expect(onOpenMenu.mock.calls[0][0]).toBe(5);
    expect(onOpenMenu.mock.calls[0][1]).toMatchObject({ left: 5, top: 42 });
  });

  it('drags a block above its neighbour and commits one move transaction', () => {
    const fake = fakeView();
    let current: BlockHandleSnapshot = {
      visible: false,
      left: 0,
      top: 0,
      width: 0,
      height: 0,
      blockPos: 0,
      dragging: false,
      dropTop: null,
      dropLeft: 0,
      dropWidth: 0,
    };
    const onOpenMenu = vi.fn();
    const controller = createBlockHandleController(fake.view, {
      onChange: (snap) => {
        current = snap;
      },
      onOpenMenu,
    });
    cleanup = () => {
      controller.destroy();
      fake.dom.remove();
    };
    fake.setPointerPos(7); // hover "two" (block at pos 5)
    fake.dom.dispatchEvent(pointerEvent('pointermove', 50, 50));
    const button = document.createElement('button');
    (button as unknown as { setPointerCapture: () => void }).setPointerCapture = () => {};
    controller.handlePointerDown(pointerEvent('pointerdown', 10, 50), button);
    // Drag upward over the top half of the first block (pos 2).
    fake.setPointerPos(2);
    window.dispatchEvent(pointerEvent('pointermove', 50, 5));
    expect(current.dragging).toBe(true);
    expect(current.dropTop).toBe(0);
    window.dispatchEvent(pointerEvent('pointerup', 50, 5));
    expect(onOpenMenu).not.toHaveBeenCalled();
    expect(fake.view.state.doc.child(0).textContent).toBe('two');
    expect(fake.view.state.doc.child(1).textContent).toBe('one');
    expect(current.dragging).toBe(false);
  });
});
