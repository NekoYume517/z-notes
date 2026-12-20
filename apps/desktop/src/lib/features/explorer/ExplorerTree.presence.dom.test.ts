import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  NodeDto,
  NoteDto,
  NotePageDto,
  NoteSummaryDto,
  TreeEntryDto,
} from '../../ipc/bindings';
import { NotesStore } from '../../stores/notes';
import ExplorerTree, { BROWSE_MODE_STORAGE_KEY } from './ExplorerTree';
import type { ExplorerApi } from './treeApi';
import type { NotePresencePeer } from '../collab/notePresence';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function node(
  id: number,
  parentId: number | null,
  nodeType: string,
  title: string,
): NodeDto {
  return {
    id,
    uid: `uid-${id}`,
    parent_id: parentId,
    node_type: nodeType,
    title,
    icon: null,
    sort: 0,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
    deleted: false,
  };
}

function entry(
  id: number,
  parentId: number | null,
  nodeType: string,
  title: string,
  depth = 0,
): TreeEntryDto {
  return { node: node(id, parentId, nodeType, title), depth };
}

function summary(id: number, title: string): NoteSummaryDto {
  return {
    id,
    uid: `uid-${id}`,
    parent_id: null,
    title,
    sort: 0,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-02T00:00:00.000Z',
  };
}

function noteDto(id: number, title: string): NoteDto {
  return { node: node(id, null, 'note', title), blocks: [] };
}

function peer(overrides: Partial<NotePresencePeer> = {}): NotePresencePeer {
  return {
    clientId: 21,
    noteUid: 'uid-3',
    name: 'alice@example.com',
    device: 'DESKTOP-X · Z-Notes · Windows',
    color: '#0091ff',
    atMs: 1_000,
    ...overrides,
  };
}

interface Harness {
  target: HTMLElement;
  spies: {
    onselectnote: ReturnType<typeof vi.fn>;
    onfolder: ReturnType<typeof vi.fn>;
  };
  destroy: () => void;
}

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
  document.body.innerHTML = '';
  window.localStorage.removeItem(BROWSE_MODE_STORAGE_KEY);
});

function mount(options: {
  tree: TreeEntryDto[];
  presence?: NotePresencePeer[];
  selectedNodeId?: number | null;
}): Harness {
  const tree = options.tree.map((row) => ({ ...row, node: { ...row.node } }));
  const api: ExplorerApi = {
    listTree: vi.fn(async () => tree),
    createNode: vi.fn(async () => node(90, null, 'folder', 'x')),
    renameNode: vi.fn(async (_db, id, title) => node(id, null, 'folder', title)),
    moveNode: vi.fn(async (_db, id, parentId) => node(id, parentId, 'folder', 'x')),
    reorderNode: vi.fn(async (_db, id, sort) => node(id, null, 'folder', `sort-${sort}`)),
    deleteNode: vi.fn(async () => true),
    createNote: vi.fn(async (_db, _parentId, title) => noteDto(20, title)),
    getNote: vi.fn(async (_db, id) => noteDto(id, 'Loaded')),
    updateNoteTitle: vi.fn(async (_db, id, title) => noteDto(id, title)),
    listNotes: vi.fn(async (): Promise<NotePageDto> => ({
      notes: [summary(3, '计划')],
      next_cursor: null,
      has_more: false,
    })),
  };
  const store = new NotesStore(api);
  store.dbPath = 'db';
  store.tree = tree;
  store.selectedNodeId = options.selectedNodeId ?? null;
  const onfolder = vi.fn();
  const oncreate = vi.fn();
  const onselectnote = vi.fn();
  const onmutate = vi.fn();
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  act(() => {
    root.render(
      createElement(ExplorerTree, {
        store,
        onfolder,
        oncreate,
        onselectnote,
        onmutate,
        presence: options.presence ?? [],
      }),
    );
  });
  const destroy = () => {
    act(() => root.unmount());
    target.remove();
  };
  cleanup = destroy;
  return { target, spies: { onselectnote, onfolder }, destroy };
}

function click(element: Element): void {
  act(() => (element as HTMLElement).click());
}

function dblclick(element: Element): void {
  act(() =>
    element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })),
  );
}

function contextmenu(element: Element, x = 40, y = 60): void {
  act(() =>
    element.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }),
    ),
  );
}

function hover(element: Element): void {
  act(() => {
    element.dispatchEvent(
      new MouseEvent('mouseover', { bubbles: true, cancelable: true, relatedTarget: document.body }),
    );
  });
}

function unhover(element: Element, relatedTarget: EventTarget = document.body): void {
  act(() => {
    element.dispatchEvent(
      new MouseEvent('mouseout', { bubbles: true, cancelable: true, relatedTarget }),
    );
  });
}

function keydown(target: EventTarget, key: string): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

const markerOn = (target: HTMLElement, id: number) =>
  target.querySelector<HTMLElement>(`[data-presence-marker="${id}"]`);

const cardFor = (id: number) =>
  document.body.querySelector<HTMLElement>(`[data-presence-card="${id}"]`);

const sampleTree = (): TreeEntryDto[] => [
  entry(1, null, 'folder', '工作'),
  entry(2, 1, 'folder', '项目', 1),
  entry(3, 2, 'note', '计划', 2),
  entry(4, 1, 'note', '周报', 1),
];

describe('Explorer presence markers: tree mode', () => {
  it('frames the note row with the peer colour and a 75%-opaque dot', () => {
    const h = mount({ tree: sampleTree(), presence: [peer()] });
    const row = h.target.querySelector('[data-node="3"]')!;
    const marker = markerOn(h.target, 3)!;
    expect(marker).not.toBeNull();
    expect(row.contains(marker)).toBe(true);
    expect(marker.dataset.presenceAggregated).toBe('false');
    expect(marker.style.getPropertyValue('--presence-color')).toBe('#0091ff');
    expect(marker.querySelector('.row-presence-frame')).not.toBeNull();
    const dot = marker.querySelector<HTMLButtonElement>('.row-presence-dot')!;
    expect(dot.getAttribute('aria-haspopup')).toBe('dialog');
    expect(dot.getAttribute('aria-expanded')).toBe('false');
    expect(dot.getAttribute('aria-label')).toBe(
      '正在查看这个笔记的人：alice@example.com（DESKTOP-X · Z-Notes · Windows）',
    );
    // Other rows carry no marker.
    expect(markerOn(h.target, 1)).toBeNull();
    expect(markerOn(h.target, 4)).toBeNull();
  });

  it('aggregates hidden descendants onto the collapsed folder and moves down when expanded', () => {
    const h = mount({ tree: sampleTree(), presence: [peer()] });
    // Collapse 工作: the note's marker now frames the folder row.
    click(h.target.querySelector('[data-node="1"] .toggle')!);
    expect(markerOn(h.target, 3)).toBeNull();
    const folderMarker = markerOn(h.target, 1)!;
    expect(folderMarker).not.toBeNull();
    expect(folderMarker.dataset.presenceAggregated).toBe('true');

    // Expand 工作: the inner folder 项目 is still expanded, so the marker lands
    // directly on the note row again.
    click(h.target.querySelector('[data-node="1"] .toggle')!);
    expect(markerOn(h.target, 1)).toBeNull();
    expect(markerOn(h.target, 3)).not.toBeNull();

    // Collapse 工作 then expand 工作 after collapsing 项目: first landing is 项目.
    click(h.target.querySelector('[data-node="1"] .toggle')!);
    expect(markerOn(h.target, 1)).not.toBeNull();
    click(h.target.querySelector('[data-node="1"] .toggle')!);
    click(h.target.querySelector('[data-node="2"] .toggle')!);
    expect(markerOn(h.target, 2)).not.toBeNull();
    expect(markerOn(h.target, 2)!.dataset.presenceAggregated).toBe('true');
  });

  it('glides a marker from the folder row to the revealed note row with WAAPI', () => {
    type AnimateCall = {
      target: Element;
      keyframes: Keyframe[] | PropertyIndexedKeyframes;
      options: KeyframeAnimationOptions;
    };
    const calls: AnimateCall[] = [];
    const originalAnimate = HTMLElement.prototype.animate;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.animate = function (
      this: HTMLElement,
      keyframes: Keyframe[] | PropertyIndexedKeyframes,
      options?: number | KeyframeAnimationOptions,
    ) {
      calls.push({
        target: this,
        keyframes,
        options: typeof options === 'number' ? { duration: options } : options ?? {},
      });
      return { cancel() {}, finish() {}, pause() {}, play() {} } as unknown as Animation;
    } as typeof HTMLElement.prototype.animate;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const row = this.dataset?.presenceMarker;
      if (row === '1') return { left: 0, top: 0, width: 200, height: 40, right: 200, bottom: 40, x: 0, y: 0, toJSON() {} } as DOMRect;
      if (row === '3') return { left: 20, top: 100, width: 200, height: 40, right: 220, bottom: 140, x: 20, y: 100, toJSON() {} } as DOMRect;
      return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
    };
    try {
      const h = mount({ tree: sampleTree(), presence: [peer()] });
      click(h.target.querySelector('[data-node="1"] .toggle')!);
      expect(markerOn(h.target, 1)).not.toBeNull();
      calls.length = 0;
      click(h.target.querySelector('[data-node="1"] .toggle')!);
      expect(markerOn(h.target, 1)).toBeNull();
      const target = markerOn(h.target, 3)!;
      const flight = calls.find((call) => call.target === target);
      expect(flight).toBeDefined();
      // Folder centre (100, 20) → note centre (120, 120).
      expect((flight!.keyframes as Keyframe[])[0]).toMatchObject({
        transform: 'translate(-20px, -100px)',
      });
      expect((flight!.keyframes as Keyframe[])[1]).toMatchObject({
        transform: 'translate(0px, 0px)',
      });
      expect(flight!.options.duration).toBe(220);
      expect(flight!.options.easing).toBe('cubic-bezier(0.16, 1, 0.3, 1)');
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    }
  });

  it('skips the move animation when reduced motion is requested', () => {
    const calls: Element[] = [];
    const originalAnimate = HTMLElement.prototype.animate;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const originalMatch = window.matchMedia;
    HTMLElement.prototype.animate = function (
      this: HTMLElement,
      _keyframes: Keyframe[] | PropertyIndexedKeyframes,
      _options?: number | KeyframeAnimationOptions,
    ) {
      calls.push(this);
      return { cancel() {}, finish() {}, pause() {}, play() {} } as unknown as Animation;
    } as typeof HTMLElement.prototype.animate;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const row = this.dataset?.presenceMarker;
      if (row === '1') return { left: 0, top: 0, width: 200, height: 40, right: 200, bottom: 40, x: 0, y: 0, toJSON() {} } as DOMRect;
      if (row === '3') return { left: 20, top: 100, width: 200, height: 40, right: 220, bottom: 140, x: 20, y: 100, toJSON() {} } as DOMRect;
      return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
    };
    window.matchMedia = ((query: string) => ({
      matches: query.includes('prefers-reduced-motion: reduce'),
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false;
      },
    })) as typeof window.matchMedia;
    try {
      const h = mount({ tree: sampleTree(), presence: [peer()] });
      click(h.target.querySelector('[data-node="1"] .toggle')!);
      calls.length = 0;
      click(h.target.querySelector('[data-node="1"] .toggle')!);
      expect(markerOn(h.target, 3)).not.toBeNull();
      expect(calls).toEqual([]);
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      window.matchMedia = originalMatch;
    }
  });
});

describe('Explorer presence markers: directory mode', () => {
  it('aggregates onto the folder row and moves the frame to the note row on open', () => {
    type AnimateCall = {
      target: Element;
      keyframes: Keyframe[] | PropertyIndexedKeyframes;
      options: KeyframeAnimationOptions;
    };
    const calls: AnimateCall[] = [];
    const originalAnimate = HTMLElement.prototype.animate;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.animate = function (
      this: HTMLElement,
      keyframes: Keyframe[] | PropertyIndexedKeyframes,
      options?: number | KeyframeAnimationOptions,
    ) {
      calls.push({
        target: this,
        keyframes,
        options: typeof options === 'number' ? { duration: options } : options ?? {},
      });
      return { cancel() {}, finish() {}, pause() {}, play() {} } as unknown as Animation;
    } as typeof HTMLElement.prototype.animate;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const row = this.dataset?.presenceMarker;
      if (row === '1') return { left: 0, top: 0, width: 300, height: 44, right: 300, bottom: 44, x: 0, y: 0, toJSON() {} } as DOMRect;
      if (row === '2') return { left: 10, top: 80, width: 300, height: 44, right: 310, bottom: 124, x: 10, y: 80, toJSON() {} } as DOMRect;
      return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
    };
    try {
      const h = mount({
        tree: [
          entry(1, null, 'folder', '工作'),
          entry(2, 1, 'folder', '项目', 1),
          entry(3, 2, 'note', '计划', 2),
          entry(4, 1, 'note', '周报', 1),
        ],
        presence: [peer()],
      });
      click(h.target.querySelector('.browse-mode-toggle')!);
      // Root listing shows the 工作 folder with an aggregated marker.
      expect(markerOn(h.target, 1)).not.toBeNull();
      expect(markerOn(h.target, 1)!.dataset.presenceAggregated).toBe('true');
      expect(markerOn(h.target, 3)).toBeNull();

      calls.length = 0;
      click(h.target.querySelector('[data-node="1"] .label')!);
      // Entering 工作 lists 项目 (aggregated) and 周报 (no marker).
      expect(h.target.querySelector('[data-node="1"]')).toBeNull();
      const folderMarker = markerOn(h.target, 2)!;
      expect(folderMarker).not.toBeNull();
      expect(folderMarker.dataset.presenceAggregated).toBe('true');
      expect(markerOn(h.target, 4)).toBeNull();
      // The frame glides from the 工作 row centre (150, 22) to 项目 centre (160, 102).
      const flight = calls.find((call) => call.target === folderMarker);
      expect(flight).toBeDefined();
      expect((flight!.keyframes as Keyframe[])[0]).toMatchObject({
        transform: 'translate(-10px, -80px)',
      });
      expect(flight!.options.duration).toBe(220);

      // Open 项目 too: its note 计划 now carries a direct (non-aggregated) marker.
      click(h.target.querySelector('[data-node="2"] .label')!);
      expect(markerOn(h.target, 3)).not.toBeNull();
      expect(markerOn(h.target, 3)!.dataset.presenceAggregated).toBe('false');
      expect(markerOn(h.target, 2)).toBeNull();
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    }
  });
});

describe('Explorer presence dot popover', () => {
  it('expands a portal card on hover with the exact heading, people and note titles', async () => {
    const h = mount({
      tree: sampleTree(),
      presence: [
        peer({ clientId: 30, name: 'carol@example.com', device: '浏览器', color: '#e5484d', noteUid: 'uid-4' }),
        peer({ clientId: 21, name: 'alice@example.com', color: '#0091ff', noteUid: 'uid-3' }),
      ],
    });
    click(h.target.querySelector('[data-node="1"] .toggle')!);
    const marker = markerOn(h.target, 1)!;
    expect(marker.dataset.presenceAggregated).toBe('true');
    const dot = marker.querySelector<HTMLButtonElement>('.row-presence-dot')!;
    expect(dot.getAttribute('aria-expanded')).toBe('false');
    expect(dot.getAttribute('aria-label')).toContain('alice@example.com');
    expect(dot.getAttribute('aria-label')).toContain('carol@example.com');
    expect(cardFor(1)).toBeNull();

    hover(dot);
    const card = cardFor(1)!;
    expect(card).not.toBeNull();
    // Portaled to body, outside the explorer tree.
    expect(card.parentElement).toBe(document.body);
    expect(card.getAttribute('role')).toBe('dialog');
    expect(card.querySelector('.row-presence-card-title')?.textContent).toBe(
      '正在查看这个笔记的人：',
    );
    expect(dot.getAttribute('aria-expanded')).toBe('true');
    const names = Array.from(card.querySelectorAll('.row-presence-person-name')).map(
      (el) => el.textContent,
    );
    expect(names).toEqual(['alice@example.com', 'carol@example.com']);
    const devices = Array.from(card.querySelectorAll('.row-presence-person-device')).map(
      (el) => el.textContent,
    );
    expect(devices).toEqual(['DESKTOP-X · Z-Notes · Windows', '浏览器']);
    const notes = Array.from(card.querySelectorAll('.row-presence-person-note')).map(
      (el) => el.textContent,
    );
    expect(notes).toEqual(['笔记：计划', '笔记：周报']);

    // Leaving the dot closes after the short grace delay.
    unhover(dot);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
    });
    expect(cardFor(1)).toBeNull();
    expect(dot.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens on keyboard focus and closes on Escape and outside pointerdown', () => {
    const h = mount({ tree: sampleTree(), presence: [peer()] });
    const dot = markerOn(h.target, 3)!.querySelector<HTMLButtonElement>('.row-presence-dot')!;
    act(() => dot.focus());
    expect(cardFor(3)).not.toBeNull();
    expect(cardFor(3)!.querySelector('.row-presence-card-title')?.textContent).toBe(
      '正在查看这个笔记的人：',
    );
    // Only the direct note's card lists no note title line.
    expect(cardFor(3)!.querySelector('.row-presence-person-note')).toBeNull();

    keydown(window, 'Escape');
    expect(cardFor(3)).toBeNull();
    expect(dot.getAttribute('aria-expanded')).toBe('false');

    act(() => dot.blur());
    hover(dot);
    expect(cardFor(3)).not.toBeNull();
    act(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(cardFor(3)).toBeNull();
  });

  it('keeps the card open while the pointer moves from the dot into the card', async () => {
    const h = mount({ tree: sampleTree(), presence: [peer()] });
    const dot = markerOn(h.target, 3)!.querySelector<HTMLButtonElement>('.row-presence-dot')!;
    hover(dot);
    const card = cardFor(3)!;
    expect(card).not.toBeNull();
    unhover(dot, card);
    hover(card);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
    });
    expect(cardFor(3)).not.toBeNull();
    unhover(card);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
    });
    expect(cardFor(3)).toBeNull();
  });

  it('clicking, double-clicking or right-clicking the dot never selects, opens, renames or menus the row', () => {
    const h = mount({ tree: sampleTree(), presence: [peer()] });
    const dot = markerOn(h.target, 3)!.querySelector<HTMLButtonElement>('.row-presence-dot')!;
    click(dot);
    click(dot);
    expect(h.spies.onselectnote).not.toHaveBeenCalled();
    dblclick(dot);
    expect(h.target.querySelector('input.inline-rename-input')).toBeNull();
    expect(h.spies.onselectnote).not.toHaveBeenCalled();
    contextmenu(dot);
    expect(h.target.querySelector('[role="menu"]')).toBeNull();
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it('in directory mode the dot does not enter the folder on click or double-click', () => {
    const h = mount({ tree: sampleTree(), presence: [peer()] });
    click(h.target.querySelector('.browse-mode-toggle')!);
    const marker = markerOn(h.target, 1)!;
    expect(marker).not.toBeNull();
    const dot = marker.querySelector<HTMLButtonElement>('.row-presence-dot')!;
    click(dot);
    dblclick(dot);
    // Still at root: the folder row remains and no breadcrumb child appeared.
    expect(h.target.querySelector('[data-node="1"]')).not.toBeNull();
    const crumbs = Array.from(
      h.target.querySelectorAll('.explorer-breadcrumb .crumb:not(.ghost)'),
    ).map((el) => el.textContent?.trim());
    expect(crumbs).toEqual(['主目录']);
    expect(h.spies.onfolder).not.toHaveBeenCalled();
  });
});
