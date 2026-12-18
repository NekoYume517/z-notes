import { flushSync, mount, unmount } from './testEditor';

// jsdom has no layout/WAAPI: record animate calls and fake text/vertical rects
// from the block's alignment so slide keyframes get realistic deltas.
interface RecordedAnimation {
  el: HTMLElement;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  cancelled: boolean;
}
const animations: RecordedAnimation[] = [];

function styleValue(el: Element, prop: 'text-align' | 'vertical-align'): string {
  const style = el as HTMLElement;
  try {
    const value = style.style?.getPropertyValue(prop);
    if (value) return value;
  } catch {
    // ignore
  }
  const raw = el.getAttribute('style') ?? '';
  const match = new RegExp(`${prop}\\s*:\\s*([^;]+)`).exec(raw);
  return match ? match[1].trim() : '';
}

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
rangeProto.getBoundingClientRect = function rect(this: Range): DOMRect {
  let el: Element | null =
    this.startContainer instanceof Element
      ? this.startContainer
      : this.startContainer.parentElement;
  const block = el?.closest('td,th,h1,h2,h3,p') ?? el;
  let left = 100;
  let top = 50;
  if (block) {
    const cell = block.closest('td,th');
    const alignOwner = cell ?? block;
    const align = (alignOwner as HTMLElement).getAttribute('data-align') || styleValue(alignOwner, 'text-align');
    if (align === 'center') left = 200;
    else if (align === 'right') left = 300;
    if (cell) {
      const va = styleValue(cell, 'vertical-align');
      if (va === 'top') top = 40;
      else if (va === 'bottom') top = 60;
    }
  }
  return new DOMRect(left, top, 40, 18);
};
rangeProto.getClientRects = function rects(this: Range): DOMRectList {
  return [rangeProto.getBoundingClientRect!.call(this)] as unknown as DOMRectList;
};
if (typeof window !== 'undefined') {
  window.scrollBy = () => {};
}
if (typeof Element !== 'undefined') {
  Element.prototype.scrollIntoView = () => {};
}
const originalAnimate = HTMLElement.prototype.animate;
function installAnimateStub(): void {
  (HTMLElement.prototype as unknown as { animate: unknown }).animate = function animate(
    this: HTMLElement,
    keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ): Animation {
    const record: RecordedAnimation = {
      el: this,
      keyframes: Array.isArray(keyframes) ? (keyframes as Keyframe[]) : [],
      options: typeof options === 'number' ? { duration: options } : (options ?? {}),
      cancelled: false,
    };
    animations.push(record);
    return {
      cancel: () => {
        record.cancelled = true;
      },
      addEventListener: () => {},
    } as unknown as Animation;
  };
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection, type Command, type Transaction } from 'prosemirror-state';

import Editor from './Editor';
import { editorSchema } from './schema';
import {
  STRUCTURAL_MOTION_META,
  markStructuralMotion,
  readStructuralMotion,
  withMotionKind,
} from './motionMeta';
import { setHeading } from './commands/block';
import { toggleBulletList } from './commands/lists';
import { indentBlock } from './commands/indent';
import { setTableAlignmentCommand, setTextAlignmentCommand } from './commands/align';
import { buildBlockTransform } from './blockTransform';
import {
  ALIGN_DURATION,
  HEADING_DURATION,
  INDENT_DURATION,
  LIST_DURATION,
  MOTION_EASE,
  MOVE_DURATION,
  playStructuralMotion,
  prepareStructuralMotion,
} from './structuralMotion';
import { moveBlockTo } from './blockOps';
import type { EditorView } from 'prosemirror-view';

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  docs: PMNode[];
  instance: {
    typeText?: (text: string) => void;
    selectRange?: (a: number, b: number) => void;
  };
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  animations.length = 0;
  vi.restoreAllMocks();
  if (originalAnimate === undefined) {
    delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
  } else {
    HTMLElement.prototype.animate = originalAnimate;
  }
});

function paragraph(text = ''): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function doc(...blocks: PMNode[]): PMNode {
  return editorSchema.node('doc', null, blocks);
}

function mountEditor(initialDoc: PMNode): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const docs: PMNode[] = [];
  const instance = mount(Editor as never, {
    target,
    props: { initialDoc, onchange: (next: PMNode) => docs.push(next) } as never,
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

function press(h: Harness, key: string, init: KeyboardEventInit = {}): void {
  h.surface.focus();
  flushSync(() => {
    h.surface.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

function clickTool(h: Harness, role: string): void {
  const button = h.target.querySelector<HTMLButtonElement>(`.znote-tool[data-role="${role}"]`);
  if (!button) throw new Error(`toolbar button not found: ${role}`);
  flushSync(() => button.click());
}

function makeCapturingState(document: PMNode): EditorState {
  return EditorState.create({ schema: editorSchema, doc: document });
}

function captureCommand(state: EditorState, command: Command): Transaction | null {
  let captured: Transaction | null = null;
  command(state, (tr) => {
    captured = tr;
  });
  return captured;
}

describe('structural motion transaction markers', () => {
  it('tags heading, list, indent, text-align and table-align commands; typing stays untagged', () => {
    const paraState = makeCapturingState(doc(paragraph('hello')));
    expect(readStructuralMotion(captureCommand(paraState, setHeading(editorSchema, 1))!)).toBe(
      'heading',
    );
    expect(readStructuralMotion(captureCommand(paraState, toggleBulletList(editorSchema))!)).toBe(
      'list',
    );
    expect(readStructuralMotion(captureCommand(paraState, setTextAlignmentCommand('center'))!)).toBe(
      'align',
    );
    // Typing is a plain transaction: no marker.
    expect(readStructuralMotion(paraState.tr.insertText('x', 1))).toBeNull();

    const listDoc = doc(
      editorSchema.node('bullet_list', null, [
        editorSchema.node('list_item', null, [paragraph('a')]),
        editorSchema.node('list_item', null, [paragraph('b')]),
      ]),
    );
    const base = EditorState.create({ schema: editorSchema, doc: listDoc });
    let bPos = 1;
    base.doc.descendants((node, pos) => {
      if (node.isText && node.text === 'b') bPos = pos;
      return true;
    });
    const listState = base.apply(base.tr.setSelection(TextSelection.create(base.doc, bPos)));
    expect(readStructuralMotion(captureCommand(listState, indentBlock(editorSchema))!)).toBe(
      'indent',
    );

    const tableDoc = doc(
      editorSchema.node('table', null, [
        editorSchema.node('table_row', null, [
          editorSchema.node('table_header', null, [paragraph('A')]),
        ]),
      ]),
    );
    const tableState = EditorState.create({ schema: editorSchema, doc: tableDoc }).apply(
      EditorState.create({ schema: editorSchema, doc: tableDoc }).tr.setSelection(
        TextSelection.create(tableDoc, 3),
      ),
    );
    expect(
      readStructuralMotion(captureCommand(tableState, setTableAlignmentCommand('center', 'top'))!),
    ).toBe('align');
  });

  it('buildBlockTransform tags heading and list targets for slash entries', () => {
    const state = makeCapturingState(doc(paragraph('')));
    const slashFrom = 1;
    const slashTo = 1;
    expect(readStructuralMotion(buildBlockTransform(state, slashFrom, slashTo, 'h2')!)).toBe(
      'heading',
    );
    expect(readStructuralMotion(buildBlockTransform(state, slashFrom, slashTo, 'bullet')!)).toBe(
      'list',
    );
    expect(
      readStructuralMotion(buildBlockTransform(state, slashFrom, slashTo, 'quote')!),
    ).toBeNull();
  });

  it('tags block moves (drag drop / Alt+Arrow / block menu) for the WAAPI FLIP', () => {
    const state = makeCapturingState(doc(paragraph('a'), paragraph('b')));
    const targetPos = state.doc.child(0).nodeSize;
    const tr = moveBlockTo(state, 0, targetPos, false);
    expect(tr).not.toBeNull();
    expect(readStructuralMotion(tr!)).toBe('move');
    expect(tr!.getMeta(STRUCTURAL_MOTION_META)).toEqual({ kind: 'move' });
  });

  it('withMotionKind wraps third-party commands and mark/read round-trip', () => {
    const tr = makeCapturingState(doc(paragraph('x'))).tr.insertText('y', 1);
    markStructuralMotion(tr, 'list');
    expect(readStructuralMotion(tr)).toBe('list');
    expect(tr.getMeta(STRUCTURAL_MOTION_META)).toEqual({ kind: 'list' });

    const state = makeCapturingState(doc(paragraph('x')));
    const wrapped = withMotionKind((s, d) => {
      d?.(s.tr.insertText('!', 1));
      return true;
    }, 'indent');
    expect(readStructuralMotion(captureCommand(state, wrapped)!)).toBe('indent');
  });
});

describe('structural motion in the mounted editor (WAAPI)', () => {
  it('slides a paragraph when its alignment changes', () => {
    installAnimateStub();
    const h = mountEditor(doc(paragraph('hello')));
    h.instance.selectRange!(2, 2);
    animations.length = 0;
    clickTool(h, 'align-center');
    expect(h.surface.querySelector('p')?.getAttribute('data-align')).toBe('center');
    expect(animations.length).toBeGreaterThan(0);
    const slide = animations.find(
      (entry) => entry.el.tagName === 'P' && String(entry.keyframes[0]?.transform ?? '').includes('translate'),
    );
    expect(slide).toBeDefined();
    // Old left (100) − new center (200) = -100px slide into place.
    expect(String(slide!.keyframes[0].transform)).toContain('-100px');
    expect(String(slide!.keyframes[1]?.transform ?? '')).toContain('translate(0px, 0px)');
    expect(slide!.options.duration).toBe(ALIGN_DURATION);
    expect(ALIGN_DURATION).toBeGreaterThanOrEqual(160);
    expect(ALIGN_DURATION).toBeLessThanOrEqual(220);
  });

  it('does not animate ordinary typing', () => {
    installAnimateStub();
    const h = mountEditor(doc(paragraph('hello')));
    h.instance.selectRange!(2, 2);
    animations.length = 0;
    flushSync(() => h.instance.typeText!('x'));
    expect(animations).toHaveLength(0);
  });

  it('interpolates font-size / line-height / font-weight when switching paragraph ↔ heading', () => {
    installAnimateStub();
    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation(((el: Element, pseudo?: string | null) => {
      const base = originalGetComputedStyle(el, pseudo ?? undefined);
      const tag = el.tagName;
      const size = tag === 'H1' ? '32px' : tag === 'H2' ? '24px' : tag === 'H3' ? '20px' : '16px';
      const heading = /^H[1-6]$/.test(tag);
      return new Proxy(base, {
        get(target, prop) {
          if (prop === 'fontSize') return size;
          if (prop === 'fontWeight') return heading ? '700' : '400';
          if (prop === 'lineHeight') return heading ? '1.25' : '1.75';
          const value = (target as unknown as Record<string | symbol, unknown>)[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as CSSStyleDeclaration;
    }) as typeof window.getComputedStyle);
    const h = mountEditor(doc(paragraph('Title')));
    h.instance.selectRange!(2, 2);
    animations.length = 0;
    clickTool(h, 'h1');
    expect(h.surface.querySelector('h1')).not.toBeNull();
    const fontAnim = animations.find(
      (entry) =>
        entry.el.tagName === 'H1' &&
        entry.keyframes[0] !== undefined &&
        'fontSize' in (entry.keyframes[0] as object),
    );
    expect(fontAnim).toBeDefined();
    expect(fontAnim!.keyframes[0].fontSize).toBe('16px');
    expect(fontAnim!.keyframes[1].fontSize).toBe('32px');
    expect(fontAnim!.keyframes[0].fontWeight).toBe('400');
    expect(fontAnim!.keyframes[1].fontWeight).toBe('700');
    expect(fontAnim!.options.duration).toBe(HEADING_DURATION);
  });

  it('fades/slides when switching paragraph ↔ list', () => {
    installAnimateStub();
    const h = mountEditor(doc(paragraph('item')));
    h.instance.selectRange!(2, 2);
    animations.length = 0;
    clickTool(h, 'bullet');
    expect(h.surface.querySelector('ul li')).not.toBeNull();
    const appear = animations.find(
      (entry) => entry.keyframes[0] !== undefined && 'opacity' in (entry.keyframes[0] as object),
    );
    expect(appear).toBeDefined();
    expect(appear!.keyframes[0].opacity).toBe(0);
    expect(appear!.keyframes[1].opacity).toBe(1);
    expect(String(appear!.keyframes[0].transform)).toContain('translateY(6px)');
    expect(appear!.options.duration).toBe(LIST_DURATION);
  });

  it('FLIPs the indented item and the following content on indent', () => {
    installAnimateStub();
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ): DOMRect {
      const listDepth = (() => {
        let depth = 0;
        let parent: Element | null = this.parentElement;
        while (parent) {
          if (parent.tagName === 'UL' || parent.tagName === 'OL') depth += 1;
          parent = parent.parentElement;
        }
        return depth;
      })();
      const left = (this.tagName === 'LI' || this.tagName === 'P' ? 10 * listDepth : 0) || 5;
      const surface = this.closest('.znote-surface');
      const order = surface
        ? Array.from(surface.querySelectorAll('li, p')).indexOf(this)
        : 0;
      const top = 20 + (order >= 0 ? order : 0) * 30;
      return new DOMRect(left, top, 120, 24);
    } as typeof HTMLElement.prototype.getBoundingClientRect);
    try {
      const listDoc = doc(
        editorSchema.node('bullet_list', null, [
          editorSchema.node('list_item', null, [paragraph('one')]),
          editorSchema.node('list_item', null, [paragraph('two')]),
        ]),
        paragraph('after'),
      );
      const h = mountEditor(listDoc);
      // Caret inside the second item's text "two".
      let twoPos = -1;
      listDoc.descendants((node, pos) => {
        if (node.isText && node.text === 'two') twoPos = pos;
        return true;
      });
      expect(twoPos).toBeGreaterThan(0);
      h.instance.selectRange!(twoPos, twoPos);
      animations.length = 0;
      press(h, 'Tab');
      expect(h.surface.querySelectorAll('ul ul li').length).toBe(1);
      expect(animations.length).toBeGreaterThan(0);
      const flip = animations.find((entry) =>
        String(entry.keyframes[0]?.transform ?? '').includes('translate('),
      );
      expect(flip).toBeDefined();
      expect(flip!.options.duration).toBe(INDENT_DURATION);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    }
  });

  it('FLIPs top-level blocks with a smooth slide when Alt+ArrowDown reorders them', () => {
    installAnimateStub();
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ): DOMRect {
      if (this.tagName === 'P' && this.parentElement?.classList.contains('znote-surface')) {
        const paragraphs = Array.from(this.parentElement.children).filter(
          (child) => child.tagName === 'P',
        );
        const index = paragraphs.indexOf(this);
        return new DOMRect(100, 20 + (index >= 0 ? index : 0) * 60, 400, 24);
      }
      return originalRect.call(this);
    } as typeof HTMLElement.prototype.getBoundingClientRect);
    try {
      const h = mountEditor(doc(paragraph('alpha'), paragraph('beta')));
      h.instance.selectRange!(2, 2);
      animations.length = 0;
      press(h, 'ArrowDown', { altKey: true });
      const paragraphs = Array.from(h.surface.children).filter(
        (child): child is HTMLElement => child.tagName === 'P',
      );
      expect(paragraphs.slice(0, 2).map((p) => p.textContent)).toEqual(['beta', 'alpha']);
      expect(animations).toHaveLength(2);
      const alpha = animations.find((entry) => entry.el.textContent === 'alpha');
      const beta = animations.find((entry) => entry.el.textContent === 'beta');
      expect(alpha).toBeDefined();
      expect(beta).toBeDefined();
      expect(alpha!.keyframes[0].transform).toBe('translate(0px, -60px)');
      expect(alpha!.keyframes[1].transform).toBe('translate(0px, 0px)');
      expect(beta!.keyframes[0].transform).toBe('translate(0px, 60px)');
      expect(alpha!.options.duration).toBe(MOVE_DURATION);
      expect(alpha!.options.easing).toBe(MOTION_EASE);
      expect(beta!.options.duration).toBe(MOVE_DURATION);
      expect(MOVE_DURATION).toBeGreaterThanOrEqual(200);
      expect(MOVE_DURATION).toBeLessThanOrEqual(240);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    }
  });

  it('starts a dragged block from its lifted rect and compensates scroll changes for unchanged blocks', () => {
    installAnimateStub();
    const scrollHost = document.createElement('div');
    scrollHost.className = 'editor-scroll';
    const surface = document.createElement('div');
    surface.className = 'znote-surface';
    scrollHost.appendChild(surface);
    document.body.appendChild(scrollHost);
    const makeEl = (text: string, left: number, top: number) => {
      const el = document.createElement('p');
      el.textContent = text;
      el.getBoundingClientRect = () => new DOMRect(left, top, 400, 24);
      return el;
    };
    const placeholder = editorSchema.node('paragraph', { placeholder: true }, []);
    const oldDoc = doc(
      paragraph('A'),
      paragraph('B'),
      paragraph('C'),
      paragraph('X'),
      placeholder,
    );
    const oldState = EditorState.create({ schema: editorSchema, doc: oldDoc });
    // New order is B, C, A, X (placeholder skipped).
    const contentTops: Record<string, number> = { B: 0, C: 30, A: 60, X: 150, '': 180 };
    // Old viewport rects: A is dragged/lifted (+45px) and the scroll offset is 0.
    const oldViewportTops: Record<string, number> = { A: 45, B: 30, C: 60, X: 150, '': 180 };
    const oldElements = new Map<number, HTMLElement>();
    oldDoc.forEach((node, offset) => {
      const text = node.textContent;
      const el = makeEl(text, 100, oldViewportTops[text] ?? 0);
      if (text === 'A') el.style.transform = 'translate(0px, 45px)';
      surface.appendChild(el);
      oldElements.set(offset, el);
    });
    let nodeMap = oldElements;
    const view = {
      dom: surface,
      nodeDOM: (pos: number) => nodeMap.get(pos) ?? null,
    } as unknown as EditorView;
    let cPos = 0;
    oldDoc.forEach((node, offset) => {
      if (node.textContent === 'C') cPos = offset;
    });
    const newState = oldState.apply(moveBlockTo(oldState, 0, cPos, false)!);
    const prepared = prepareStructuralMotion(oldState, view, 'move');
    expect(prepared?.moveFlips).toHaveLength(4);

    // Simulate a scrollIntoView jump during the drop: scrollTop goes 0 → 20,
    // so every unchanged block moves up 20px in viewport coordinates.
    scrollHost.scrollTop = 20;
    surface.replaceChildren();
    const newElements = new Map<number, HTMLElement>();
    newState.doc.forEach((node, offset) => {
      const text = node.textContent;
      const el = makeEl(text, 100, (contentTops[text] ?? 0) - 20);
      surface.appendChild(el);
      newElements.set(offset, el);
    });
    nodeMap = newElements;
    animations.length = 0;
    playStructuralMotion(view, prepared!, newState);

    const byText = new Map<string, RecordedAnimation>();
    for (const animation of animations) byText.set(animation.el.textContent ?? '', animation);
    expect(Array.from(byText.keys()).sort()).toEqual(['A', 'B', 'C']);
    // A glides from its lifted position (content y=45) to its final slot (60).
    expect(byText.get('A')!.keyframes[0].transform).toBe('translate(0px, -15px)');
    expect(byText.get('B')!.keyframes[0].transform).toBe('translate(0px, 30px)');
    expect(byText.get('C')!.keyframes[0].transform).toBe('translate(0px, 30px)');
    // X stayed put in content coordinates: zero delta even after the scroll jump.
    expect(byText.get('X')).toBeUndefined();
    expect(byText.get('A')!.options.duration).toBe(MOVE_DURATION);
    expect(byText.get('A')!.options.easing).toBe(MOTION_EASE);
    surface.remove();
    scrollHost.remove();
  });

  it('slides table cell content on alignment change and supports the 3×3 toolbar popover', () => {
    installAnimateStub();
    const tableDoc = doc(
      editorSchema.node('table', null, [
        editorSchema.node('table_row', null, [
          editorSchema.node('table_header', null, [paragraph('A')]),
          editorSchema.node('table_header', null, [paragraph('B')]),
        ]),
        editorSchema.node('table_row', null, [
          editorSchema.node('table_cell', null, [paragraph('1')]),
          editorSchema.node('table_cell', null, [paragraph('2')]),
        ]),
      ]),
    );
    const h = mountEditor(tableDoc);
    // Caret in the first body cell (row 1, col 0): 3 + 1 + 1 = 6? compute via DOM/PM positions.
    let cellPos = -1;
    tableDoc.descendants((node, pos) => {
      if (node.type.name === 'table_cell' && cellPos < 0) cellPos = pos;
      return true;
    });
    const paraPos = cellPos + 2; // into cell, into paragraph start (text at +1)
    h.instance.selectRange!(paraPos + 1, paraPos + 1);
    // Toolbar now offers the table-align popover trigger.
    const trigger = h.target.querySelector<HTMLButtonElement>('.znote-tool[data-role="table-align"]');
    expect(trigger).not.toBeNull();
    flushSync(() => trigger!.click());
    const popover = document.querySelector<HTMLElement>('.znote-align-popover');
    expect(popover).not.toBeNull();
    expect(popover!.querySelectorAll('.znote-align-option')).toHaveLength(9);
    const current = popover!.querySelector('.znote-align-option[aria-checked="true"]');
    expect(current?.getAttribute('data-align')).toBe('left');
    expect(current?.getAttribute('data-valign')).toBe('middle');
    animations.length = 0;
    const option = popover!.querySelector<HTMLButtonElement>(
      '.znote-align-option[data-align="center"][data-valign="top"]',
    )!;
    flushSync(() => option.click());
    expect(document.querySelector('.znote-align-popover')).toBeNull();
    const cell = h.surface.querySelector('td')!;
    expect(cell.getAttribute('style') ?? '').toContain('text-align: center');
    expect(cell.getAttribute('style') ?? '').toContain('vertical-align: top');
    const slide = animations.find((entry) => entry.el.tagName === 'P');
    expect(slide).toBeDefined();
    expect(String(slide!.keyframes[0].transform)).toContain('translate(-100px, 10px)');
    expect(slide!.options.duration).toBe(ALIGN_DURATION);
  });

  it('does not animate block moves under prefers-reduced-motion but still reorders', () => {
    installAnimateStub();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    try {
      const h = mountEditor(doc(paragraph('alpha'), paragraph('beta')));
      h.instance.selectRange!(2, 2);
      animations.length = 0;
      press(h, 'ArrowDown', { altKey: true });
      const texts = Array.from(h.surface.children)
        .filter((child): child is HTMLElement => child.tagName === 'P')
        .slice(0, 2)
        .map((p) => p.textContent);
      expect(texts).toEqual(['beta', 'alpha']);
      expect(animations).toHaveLength(0);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('respects prefers-reduced-motion: no animations play', () => {
    installAnimateStub();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    try {
      const h = mountEditor(doc(paragraph('hello')));
      h.instance.selectRange!(2, 2);
      animations.length = 0;
      clickTool(h, 'align-center');
      clickTool(h, 'h1');
      // The document changes still happened …
      expect(h.surface.querySelector('h1')).not.toBeNull();
      expect(h.surface.querySelector('h1')?.getAttribute('data-align')).toBe('center');
      // … but no WAAPI animation was started.
      expect(animations).toHaveLength(0);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('cancels a still-running animation before starting the next one', () => {
    installAnimateStub();
    const h = mountEditor(doc(paragraph('hello')));
    h.instance.selectRange!(2, 2);
    animations.length = 0;
    clickTool(h, 'align-center');
    const first = animations[0];
    expect(first).toBeDefined();
    clickTool(h, 'align-right');
    expect(first.cancelled).toBe(true);
    expect(animations.length).toBeGreaterThan(1);
  });
});
