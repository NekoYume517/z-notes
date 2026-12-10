/**
 * Whiteboard component integration (N35).
 *
 * Mounts the real `Whiteboard.svelte` over a fake `WhiteboardApi` and checks the
 * wiring the unit tests cannot: cards are rendered from the note's blocks, the
 * connect flow uses the cards' uids, and a card cannot be linked to itself.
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
import type { WhiteboardBlock, WhiteboardSnapshot } from './types';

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
    ...overrides,
  };
}

const BLOCKS: WhiteboardBlock[] = [
  { id: 1, uid: 'u1', block_type: 'heading', content: '# 标题一', props: '{}', parent_block_id: null, sort: 0 },
  { id: 2, uid: 'u2', block_type: 'paragraph', content: '正文二', props: '{}', parent_block_id: null, sort: 1 },
];

async function mountBoard(api: WhiteboardApi): Promise<Harness> {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(Whiteboard as never, {
    target,
    props: { dbPath: '/v.db', noteId: 1, blocks: BLOCKS, api } as never,
  });
  flushSync();
  await vi.waitFor(() => {
    expect(target.querySelectorAll('.whiteboard-card').length).toBe(BLOCKS.length);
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

beforeEach(() => {
  // The component reads layout through the injected api seam only.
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
});

describe('Whiteboard', () => {
  it('renders one card per block', async () => {
    await mountBoard(makeApi());
    const cards = [...document.querySelectorAll('.whiteboard-card')];
    expect(cards.map((card) => card.getAttribute('data-uid'))).toEqual(['u1', 'u2']);
    expect(cards[0].textContent).toContain('标题一');
  });

  it('rejects a self-link without calling the backend', async () => {
    const api = makeApi();
    const h = await mountBoard(api);

    // Enter connect mode from the toolbar, then click the same card twice.
    const connect = [...h.target.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === '连线',
    ) as HTMLButtonElement;
    flushSync(() => connect.click());

    const firstCard = h.target.querySelector<HTMLElement>('.whiteboard-card')!;
    flushSync(() => firstCard.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })));
    flushSync(() => firstCard.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })));

    expect(api.addEdge).not.toHaveBeenCalled();
    expect(h.target.textContent).toContain('不能把卡片连到它自己');
  });

  it('creates an edge between two different cards', async () => {
    const api = makeApi();
    const h = await mountBoard(api);

    const connect = [...h.target.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === '连线',
    ) as HTMLButtonElement;
    flushSync(() => connect.click());

    const cards = [...h.target.querySelectorAll<HTMLElement>('.whiteboard-card')];
    flushSync(() => cards[0].dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })));
    flushSync(() => cards[1].dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })));

    await vi.waitFor(() => expect(api.addEdge).toHaveBeenCalledTimes(1));
    expect(api.addEdge).toHaveBeenCalledWith('/v.db', 1, { from: 'u1', to: 'u2', label: null });
  });
});
