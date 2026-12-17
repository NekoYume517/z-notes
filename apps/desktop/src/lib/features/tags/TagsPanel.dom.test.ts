import { createRoot } from 'react-dom/client';
import { createElement } from 'react';
import { flushSync } from 'react-dom';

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


import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TagsPanel from './TagsPanel';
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
  const instance = createRoot(target);
  flushSync(() => instance.render(createElement(TagsPanel, { dbPath: '/vault.db', onfilter: vi.fn() })));
  const harness: Harness = {
    target,
    destroy: () => {
      instance.unmount();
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

describe('TagsPanel multi-tag match mode', () => {
  async function mountWithFilter(onfilter = vi.fn()) {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = createRoot(target);
    flushSync(() =>
      instance.render(createElement(TagsPanel, { dbPath: '/vault.db', onfilter })),
    );
    const harness = {
      target,
      onfilter,
      destroy: () => {
        instance.unmount();
        target.remove();
      },
    };
    mounted.push(harness);
    await vi.waitFor(() => {
      expect(target.querySelectorAll('li.row').length).toBe(ENTRIES.length);
    });
    return harness;
  }

  function checkbox(target: HTMLElement, label: string): HTMLInputElement {
    const input = target.querySelector<HTMLInputElement>(`input[aria-label="按 ${label} 筛选"]`);
    if (!input) throw new Error(`no checkbox for ${label}`);
    return input;
  }

  function toggle(input: HTMLInputElement): void {
    flushSync(() => input.click());
  }

  it('shows the AND/OR toggle only with two or more tags selected and passes the mode', async () => {
    api.crossFilterTags.mockResolvedValue([1, 2]);
    const h = await mountWithFilter();

    expect(h.target.querySelector('.tags-match-mode')).toBeNull();

    toggle(checkbox(h.target, 'work'));
    await vi.waitFor(() => {
      expect(api.crossFilterTags).toHaveBeenLastCalledWith('/vault.db', ['work'], null, 'all');
    });
    expect(h.target.querySelector('.tags-match-mode')).toBeNull();

    toggle(checkbox(h.target, 'work/projects'));
    await vi.waitFor(() => {
      expect(api.crossFilterTags).toHaveBeenLastCalledWith(
        '/vault.db',
        ['work', 'work/projects'],
        null,
        'all',
      );
    });
    const group = h.target.querySelector('.tags-match-mode')!;
    const allButton = buttonByText(group as HTMLElement, '同时满足');
    const anyButton = buttonByText(group as HTMLElement, '任一满足');
    expect(allButton.getAttribute('aria-pressed')).toBe('true');
    expect(anyButton.getAttribute('aria-pressed')).toBe('false');

    api.crossFilterTags.mockClear();
    api.crossFilterTags.mockResolvedValue([1, 2, 3]);
    flushSync(() => anyButton.click());
    await vi.waitFor(() => {
      expect(api.crossFilterTags).toHaveBeenLastCalledWith(
        '/vault.db',
        ['work', 'work/projects'],
        null,
        'any',
      );
    });
    await vi.waitFor(() => {
      expect(h.target.textContent).toContain('3 条笔记');
    });
    expect(h.onfilter).toHaveBeenLastCalledWith([1, 2, 3], true);
    expect(buttonByText(group as HTMLElement, '任一满足').getAttribute('aria-pressed')).toBe('true');
  });
});
