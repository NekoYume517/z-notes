/**
 * Whiteboard component integration (N35 rework).
 *
 * Mounts the real `Whiteboard.svelte` over a fake `WhiteboardApi` and checks the
 * wiring the unit tests cannot: cards are rendered from the note's *sections*,
 * the connect flow uses section anchors, a card cannot be linked to itself, and
 * — the regression that motivated the rework — dragging an auto-placed card
 * actually persists its new position (it is seeded into `placements` even though
 * it was never stored).
 *
 * The gesture maths (coordinate transforms, marquee hits, throttling) are pinned
 * in `camera.test.ts`, `scene.test.ts`, `layout.test.ts` and `scheduler.test.ts`.
 */
// Vitest resolves bare `svelte` through its server entry, where lifecycle hooks
// and `mount` are unavailable. Point the component's own `svelte` import at the
// client runtime so it mounts for real in jsdom.
vi.mock('svelte', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../../node_modules/svelte/src/index-client.js');
});
vi.mock('svelte/internal/init-operations', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../../node_modules/svelte/src/internal/init-operations.js');
});

// @ts-expect-error -- file-path import of the package's client entry
import { flushSync, mount, unmount } from '../../../../node_modules/svelte/src/index-client.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Whiteboard from './Whiteboard.svelte';
import type { WhiteboardApi } from './whiteboardApi';
import type { WhiteboardSnapshot } from './types';

interface Harness {
  target: HTMLElement;
  destroy: () => void;
}

const mounted: Harness[] = [];

function makeApi(overrides: Partial<WhiteboardApi> = {}): WhiteboardApi {
  return {
    load: vi.fn(async (): Promise<WhiteboardSnapshot> => ({
      viewport: { zoom: 1, panX: 0, panY: 0 },
      cards: [],
      edges: [],
      orphans: [],
    })),
    saveCards: vi.fn(async () => {}),
    saveViewport: vi.fn(async () => {}),
    addEdge: vi.fn(async () => {}),
    removeEdge: vi.fn(async () => {}),
    pruneOrphans: vi.fn(async () => []),
    ...overrides,
  };
}

// Two top-level sections -> two cards, with stable anchors.
const MARKDOWN = '# 标题一\n正文一\n# 标题二\n正文二';
const ANCHOR_ONE = 'section:1:标题一#0';
const ANCHOR_TWO = 'section:1:标题二#0';

async function mountBoard(api: WhiteboardApi): Promise<Harness> {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(Whiteboard as never, {
    target,
    props: { dbPath: '/v.db', noteId: 1, markdown: MARKDOWN, api } as never,
  });
  flushSync();
  await vi.waitFor(() => {
    expect(target.querySelectorAll('.whiteboard-card').length).toBe(2);
  });
  const harness: Harness = {
    target,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function pointer(type: string, clientX: number, clientY: number): MouseEvent {
  return new MouseEvent(type, { bubbles: true, clientX, clientY, button: 0 });
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    top: 0,
    left: 0,
    right: 800,
    bottom: 600,
    toJSON: () => ({}),
  } as DOMRect);
});

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Whiteboard', () => {
  it('renders one card per section', async () => {
    await mountBoard(makeApi());
    const cards = [...document.querySelectorAll('.whiteboard-card')];
    expect(cards.map((card) => card.getAttribute('data-anchor'))).toEqual([
      ANCHOR_ONE,
      ANCHOR_TWO,
    ]);
    expect(cards[0].textContent).toContain('标题一');
  });

  it('rejects a self-link without calling the backend', async () => {
    const api = makeApi();
    const h = await mountBoard(api);

    const connect = [...h.target.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === '连线',
    ) as HTMLButtonElement;
    flushSync(() => connect.click());

    const firstCard = h.target.querySelector<HTMLElement>('.whiteboard-card')!;
    flushSync(() => firstCard.dispatchEvent(pointer('pointerdown', 10, 10)));
    flushSync(() => firstCard.dispatchEvent(pointer('pointerdown', 10, 10)));

    expect(api.addEdge).not.toHaveBeenCalled();
    expect(h.target.textContent).toContain('不能把卡片连到它自己');
  });

  it('creates an edge between two different sections', async () => {
    const api = makeApi();
    const h = await mountBoard(api);

    const connect = [...h.target.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === '连线',
    ) as HTMLButtonElement;
    flushSync(() => connect.click());

    const cards = [...h.target.querySelectorAll<HTMLElement>('.whiteboard-card')];
    flushSync(() => cards[0].dispatchEvent(pointer('pointerdown', 10, 10)));
    flushSync(() => cards[1].dispatchEvent(pointer('pointerdown', 10, 10)));

    await vi.waitFor(() => expect(api.addEdge).toHaveBeenCalledTimes(1));
    expect(api.addEdge).toHaveBeenCalledWith('/v.db', 1, {
      from: ANCHOR_ONE,
      to: ANCHOR_TWO,
      label: null,
    });
  });

  it('persists the new position of an auto-placed card after a drag', async () => {
    // The snapshot has no stored cards, so every card is auto-placed. Before the
    // rework, such a card was not in `placements` and the pointerup save was a
    // no-op; now the seed guarantees a row to update.
    const api = makeApi();
    const h = await mountBoard(api);

    const first = h.target.querySelector<HTMLElement>('.whiteboard-card')!;
    // Start at (100,100), drag to (160,100): +60 world px at zoom 1.
    flushSync(() => first.dispatchEvent(pointer('pointerdown', 100, 100)));
    const stage = h.target.querySelector<HTMLElement>('.whiteboard-stage')!;
    flushSync(() => stage.dispatchEvent(pointer('pointermove', 160, 100)));
    flushSync(() => stage.dispatchEvent(pointer('pointerup', 160, 100)));

    await vi.waitFor(() => expect(api.saveCards).toHaveBeenCalled(), { timeout: 2000 });
    const saved = (api.saveCards as ReturnType<typeof vi.fn>).mock.calls.at(-1)!;
    const cards = saved[2] as Array<{ anchor: string; x: number }>;
    const moved = cards.find((card) => card.anchor === ANCHOR_ONE)!;
    expect(moved).toBeTruthy();
    expect(typeof moved.x).toBe('number');
  });
});
