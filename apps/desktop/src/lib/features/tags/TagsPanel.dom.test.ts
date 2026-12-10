/**
 * Tags panel integration (N66).
 *
 * Mounts the real `TagsPanel.svelte` over a fake `TagsApi` and drives the
 * in-app dialogs through actual DOM events:
 *
 * * creating a tag with the default "no colour" choice still creates it;
 * * a custom colour outside the fixed palette reaches the backend as-is;
 * * renaming a tag sends the old and new paths.
 *
 * The framework-free tag-tree helpers have their own tests in `tagTree.test.ts`;
 * this file pins the component-to-dialog-to-API wiring.
 */
// Vitest resolves bare `svelte` through its server entry, where lifecycle
// hooks and `mount` are unavailable. Point the component's own `svelte` import
// at the client runtime so it mounts for real in jsdom.
vi.mock('svelte', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../../node_modules/svelte/src/index-client.js');
});
// The compiler prepends this side-effect import; its server entry is a no-op,
// so point it at the client one that installs the DOM operations.
vi.mock('svelte/internal/init-operations', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../../node_modules/svelte/src/internal/init-operations.js');
});

const api = vi.hoisted(() => ({
  listTags: vi.fn(),
  createTag: vi.fn(),
  renameTag: vi.fn(),
  deleteTag: vi.fn(),
  assignTag: vi.fn(),
  unassignTag: vi.fn(),
  listNoteTags: vi.fn(),
  crossFilterTags: vi.fn(),
}));

vi.mock('./tagsApi', () => ({ tagsApi: api }));

// @ts-expect-error -- file-path import of the package's client entry
import { flushSync, mount, unmount } from '../../../../node_modules/svelte/src/index-client.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TagsPanel from './TagsPanel.svelte';
import type { TagEntryDto } from '../../ipc/bindings';

const ENTRIES: TagEntryDto[] = [
  { path: 'work', name: 'work', depth: 0, color: null, count: 2 },
  { path: 'work/projects', name: 'projects', depth: 1, color: '#e5534b', count: 1 },
];

interface Harness {
  target: HTMLElement;
  destroy: () => void;
}

const mounted: Harness[] = [];

beforeEach(() => {
  for (const spy of Object.values(api)) spy.mockReset();
  api.listTags.mockResolvedValue(ENTRIES);
  api.createTag.mockResolvedValue(ENTRIES);
  api.renameTag.mockResolvedValue(ENTRIES);
  api.crossFilterTags.mockResolvedValue([]);
});

afterEach(() => {
  while (mounted.length > 0) {
    mounted.pop()?.destroy();
  }
});

async function mountPanel(): Promise<Harness> {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(TagsPanel as never, {
    target,
    props: { dbPath: '/vault.db' } as never,
  });
  flushSync();
  const harness: Harness = {
    target,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  // The tree arrives through the async `listTags` call in onMount.
  await vi.waitFor(() => {
    expect(target.querySelectorAll('li.row').length).toBe(ENTRIES.length);
  });
  return harness;
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error(`no button labelled ${text}`);
  return found;
}

function setInput(input: HTMLInputElement, value: string): void {
  flushSync(() => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function submit(target: HTMLElement): void {
  const button = target.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!button) throw new Error('dialog submit button not rendered');
  flushSync(() => button.click());
}

/** Start "new tag" and type the path into the first prompt. */
async function enterNewTagPath(target: HTMLElement, path: string): Promise<void> {
  flushSync(() => buttonByText(target, '新建标签').click());
  const input = target.querySelector<HTMLInputElement>('input.dialog-field');
  if (!input) throw new Error('path prompt not rendered');
  setInput(input, path);
  submit(target);
  // The colour step opens from a promise continuation.
  await vi.waitFor(() => {
    expect(target.querySelector('.dialog-swatches')).not.toBeNull();
  });
}

describe('TagsPanel create flow', () => {
  it('creates a tag with no colour when the default "no colour" choice is kept', async () => {
    const h = await mountPanel();

    await enterNewTagPath(h.target, 'work');
    // The "no colour" swatch is selected by default; confirming creates it.
    submit(h.target);

    await vi.waitFor(() => {
      expect(api.createTag).toHaveBeenCalledWith('/vault.db', 'work', null);
    });
  });

  it('passes a custom colour from the native picker through to createTag', async () => {
    const h = await mountPanel();

    await enterNewTagPath(h.target, 'reading');
    const custom = h.target.querySelector<HTMLInputElement>('input.dialog-color');
    expect(custom).not.toBeNull();
    setInput(custom!, '#123456');
    submit(h.target);

    await vi.waitFor(() => {
      expect(api.createTag).toHaveBeenCalledWith('/vault.db', 'reading', '#123456');
    });
  });
});

describe('TagsPanel rename flow', () => {
  it('renames a tag with the old and new path', async () => {
    const h = await mountPanel();

    flushSync(() => buttonByText(h.target, '改名').click());
    await vi.waitFor(() => {
      expect(h.target.querySelector('input.dialog-field')).not.toBeNull();
    });
    const input = h.target.querySelector<HTMLInputElement>('input.dialog-field')!;
    expect(input.value).toBe('work');

    setInput(input, 'work/projects-2026');
    submit(h.target);

    await vi.waitFor(() => {
      expect(api.renameTag).toHaveBeenCalledWith(
        '/vault.db',
        'work',
        'work/projects-2026',
      );
    });
  });
});
