import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

import { editorSchema } from './schema';
import {
  blockDragPlugin,
  blockDragState,
  blockSelectionPlugin,
  createBlockHandleController,
  resolveDropTarget,
  selectedBlockPos,
  type BlockHandleSnapshot,
  type DropCandidate,
} from './blockHandle';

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

interface BlockSpec {
  text: string;
  r: DOMRect;
  placeholder?: boolean;
}

interface Fake {
  view: EditorView;
  dom: HTMLDivElement;
  snapshot: () => BlockHandleSnapshot;
  setPointerPos: (pos: number | null) => void;
  setState: (state: EditorState) => void;
}

function fakeView(
  spec: BlockSpec[] = [
    { text: 'one', r: rect(10, 0, 200, 20) },
    { text: 'two', r: rect(10, 40, 200, 20) },
  ],
): Fake {
  const nodes = spec.map((item) =>
    editorSchema.node(
      'paragraph',
      item.placeholder ? { placeholder: true } : null,
      item.text ? [editorSchema.text(item.text)] : [],
    ),
  );
  const doc = editorSchema.node('doc', null, nodes);
  const base = EditorState.create({
    schema: editorSchema,
    doc,
    plugins: [blockSelectionPlugin, blockDragPlugin],
  });
  let state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 2)));
  const dom = document.createElement('div');
  document.body.appendChild(dom);
  const blocks = new Map<number, HTMLElement>();
  let offset = 0;
  spec.forEach((item, index) => {
    const el = document.createElement('p');
    el.textContent = item.text;
    el.getBoundingClientRect = () => item.r;
    blocks.set(offset, el);
    offset += nodes[index]?.nodeSize ?? 0;
  });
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
  it('shows the handle over the hovered top-level block and selects the whole block on click', () => {
    const fake = fakeView();
    const onChange = vi.fn();
    const controller = createBlockHandleController(fake.view, {
      onChange,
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
    // The click selects every character of the block ("two" spans 6..9).
    expect(selectedBlockPos(fake.view.state)).toBe(5);
    expect(fake.view.state.selection.from).toBe(6);
    expect(fake.view.state.selection.to).toBe(9);
    expect(fake.view.state.selection.empty).toBe(false);
  });

  it('lifts the dragged block with the pointer in real time and commits one move on drop', () => {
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
    const controller = createBlockHandleController(fake.view, {
      onChange: (snap) => {
        current = snap;
      },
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
    // The dragged block follows the pointer (dx=40, dy=-45) through the drag
    // decoration; the drop line tracks the target.
    expect(blockDragState(fake.view.state)).toEqual({ pos: 5, dx: 40, dy: -45 });
    window.dispatchEvent(pointerEvent('pointerup', 50, 5));
    expect(blockDragState(fake.view.state)).toBeNull();
    expect(fake.view.state.doc.child(0).textContent).toBe('two');
    expect(fake.view.state.doc.child(1).textContent).toBe('one');
    expect(current.dragging).toBe(false);
  });

  it('Escape cancels a drag, drops the lift and leaves the document unchanged', () => {
    const fake = fakeView();
    const controller = createBlockHandleController(fake.view, {
      onChange: () => {},
    });
    cleanup = () => {
      controller.destroy();
      fake.dom.remove();
    };
    fake.setPointerPos(7);
    fake.dom.dispatchEvent(pointerEvent('pointermove', 50, 50));
    const button = document.createElement('button');
    (button as unknown as { setPointerCapture: () => void }).setPointerCapture = () => {};
    controller.handlePointerDown(pointerEvent('pointerdown', 10, 50), button);
    window.dispatchEvent(pointerEvent('pointermove', 50, 5));
    expect(blockDragState(fake.view.state)).toEqual({ pos: 5, dx: 40, dy: -45 });
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(blockDragState(fake.view.state)).toBeNull();
    expect(fake.view.state.doc.child(0).textContent).toBe('one');
    expect(fake.view.state.doc.child(1).textContent).toBe('two');
  });

  it('reorders downward while the pointer stays in the left gutter and posAtCoords returns null', () => {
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
    const controller = createBlockHandleController(fake.view, {
      onChange: (snap) => {
        current = snap;
      },
    });
    cleanup = () => {
      controller.destroy();
      fake.dom.remove();
    };
    fake.setPointerPos(2); // hover "one" (block at pos 0)
    fake.dom.dispatchEvent(pointerEvent('pointermove', 12, 10));
    const button = document.createElement('button');
    (button as unknown as { setPointerCapture: () => void }).setPointerCapture = () => {};
    // Grab the handle at x=12 (the gutter lane, left of the blocks at x=10)…
    controller.handlePointerDown(pointerEvent('pointerdown', 12, 10), button);
    // …and drag straight down below the second block's midpoint. Even if the
    // pointer never enters the editable surface (posAtCoords returns null),
    // the block rects still resolve the drop target.
    fake.setPointerPos(null);
    window.dispatchEvent(pointerEvent('pointermove', 12, 70));
    expect(current.dragging).toBe(true);
    expect(current.dropTop).toBe(60);
    expect(current.dropLeft).toBe(10);
    expect(current.dropWidth).toBe(200);
    expect(blockDragState(fake.view.state)).toEqual({ pos: 0, dx: 0, dy: 60 });
    window.dispatchEvent(pointerEvent('pointerup', 12, 70));
    expect(fake.view.state.doc.child(0).textContent).toBe('two');
    expect(fake.view.state.doc.child(1).textContent).toBe('one');
    expect(blockDragState(fake.view.state)).toBeNull();
  });

  it('drops at the bottom before the trailing placeholder blank line', () => {
    const fake = fakeView([
      { text: 'one', r: rect(10, 0, 200, 20) },
      { text: 'two', r: rect(10, 40, 200, 20) },
      { text: '', r: rect(10, 80, 200, 20), placeholder: true },
    ]);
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
    const controller = createBlockHandleController(fake.view, {
      onChange: (snap) => {
        current = snap;
      },
    });
    cleanup = () => {
      controller.destroy();
      fake.dom.remove();
    };
    fake.setPointerPos(2);
    fake.dom.dispatchEvent(pointerEvent('pointermove', 12, 10));
    const button = document.createElement('button');
    (button as unknown as { setPointerCapture: () => void }).setPointerCapture = () => {};
    controller.handlePointerDown(pointerEvent('pointerdown', 12, 10), button);
    fake.setPointerPos(null);
    // Far below the trailing placeholder blank line.
    window.dispatchEvent(pointerEvent('pointermove', 12, 140));
    // Target is the last real block, not the placeholder.
    expect(current.dragging).toBe(true);
    expect(current.dropTop).toBe(60);
    window.dispatchEvent(pointerEvent('pointerup', 12, 140));
    expect(fake.view.state.doc.childCount).toBe(3);
    expect(fake.view.state.doc.child(0).textContent).toBe('two');
    expect(fake.view.state.doc.child(1).textContent).toBe('one');
    expect(fake.view.state.doc.child(2).textContent).toBe('');
    expect(fake.view.state.doc.child(2).attrs.placeholder).toBe(true);
  });

  it('hides the drop line when the boundary would be a no-op', () => {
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
    const controller = createBlockHandleController(fake.view, {
      onChange: (snap) => {
        current = snap;
      },
    });
    cleanup = () => {
      controller.destroy();
      fake.dom.remove();
    };
    fake.setPointerPos(2);
    fake.dom.dispatchEvent(pointerEvent('pointermove', 12, 10));
    const button = document.createElement('button');
    (button as unknown as { setPointerCapture: () => void }).setPointerCapture = () => {};
    controller.handlePointerDown(pointerEvent('pointerdown', 12, 10), button);
    // Dragging the first block into the top half of its next sibling would
    // drop it back where it started; no indicator line is shown.
    window.dispatchEvent(pointerEvent('pointermove', 12, 45));
    expect(current.dragging).toBe(true);
    expect(current.dropTop).toBeNull();
    window.dispatchEvent(pointerEvent('pointerup', 12, 45));
    expect(fake.view.state.doc.child(0).textContent).toBe('one');
    expect(fake.view.state.doc.child(1).textContent).toBe('two');
  });
});

describe('resolveDropTarget', () => {
  const doc = editorSchema.node('doc', null, [p('a'), p('b'), p('c')]);
  const candidates: DropCandidate[] = [];
  let offset = 0;
  [0, 40, 80].forEach((top, index) => {
    const node = doc.child(index);
    candidates.push({
      block: { pos: offset, end: offset + node.nodeSize, index, node },
      top,
      bottom: top + 20,
      left: 10,
      width: 200,
    });
    offset += node.nodeSize;
  });

  it('resolves above-first, top/bottom halves, gaps and below-last by vertical position', () => {
    const above = resolveDropTarget(candidates, -5)!;
    expect(above.block.index).toBe(0);
    expect(above.before).toBe(true);
    expect(above.lineTop).toBe(0);

    const topOfMiddle = resolveDropTarget(candidates, 45)!;
    expect(topOfMiddle.block.index).toBe(1);
    expect(topOfMiddle.before).toBe(true);
    expect(topOfMiddle.lineTop).toBe(40);

    // Bottom half of the first block is the boundary before the second block
    // (in the gap between them the indicator sits at the next block's top).
    const bottomOfFirst = resolveDropTarget(candidates, 15)!;
    expect(bottomOfFirst.block.index).toBe(1);
    expect(bottomOfFirst.before).toBe(true);
    expect(bottomOfFirst.lineTop).toBe(40);

    const gap = resolveDropTarget(candidates, 70)!;
    expect(gap.block.index).toBe(2);
    expect(gap.before).toBe(true);
    expect(gap.lineTop).toBe(80);

    const below = resolveDropTarget(candidates, 105)!;
    expect(below.block.index).toBe(2);
    expect(below.before).toBe(false);
    expect(below.lineTop).toBe(100);
    expect(below.lineLeft).toBe(10);
    expect(below.lineWidth).toBe(200);
  });

  it('returns null when there are no other real blocks', () => {
    expect(resolveDropTarget([], 10)).toBeNull();
  });
});
