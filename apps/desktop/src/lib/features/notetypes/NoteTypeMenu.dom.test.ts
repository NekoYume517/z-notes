/**
 * Note-type menu → command → UI integration (node N84).
 *
 * Mounts the real `NoteTypeMenu` through `NoteTypeMenuHarness.svelte` over the
 * real `createNoteTypeApi` seam and a fake backend, then drives it with actual
 * DOM events:
 *
 * * choosing 任务 calls `set_note_type`, and the returned type + migrated blocks
 *   update the badge and the rendered content;
 * * choosing the lossy 看板 target asks for confirmation first (no command),
 *   then calls the command only after the user confirms, and surfaces the
 *   returned warning;
 * * the whiteboard entry stays disabled for a note without headings.
 */
// Vitest resolves bare `svelte` through its server entry, where `mount` is
// unavailable. Point the component's own import at the client runtime so it
// mounts for real in jsdom (same technique as TagsPanel.dom.test.ts).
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
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NodeDto, NoteBlockDto, NoteDto } from '../../ipc/bindings';
import { createNoteTypeApi, type NoteTypeCommands } from './api';
import NoteTypeMenuHarness from './NoteTypeMenuHarness.svelte';
import type { NoteType } from './types';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

function node(id = 1, title = '笔记'): NodeDto {
  return {
    id,
    uid: `uid-${id}`,
    parent_id: null,
    node_type: 'note',
    title,
    icon: null,
    sort: 0,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-02T00:00:00.000Z',
    deleted: false,
  };
}

function block(
  id: number,
  blockType: string,
  content: string,
  props = '{}',
): NoteBlockDto {
  return {
    id,
    uid: `block-${id}`,
    block_type: blockType,
    sort: id,
    content,
    props,
    parent_block_id: null,
  };
}

function note(blocks: NoteBlockDto[], title = '笔记'): NoteDto {
  return { node: node(1, title), blocks };
}

function ok<T>(data: T) {
  return { status: 'ok' as const, data };
}

function createBackend(overrides: Partial<NoteTypeCommands> = {}) {
  const backend: NoteTypeCommands = {
    getNoteType: vi.fn(async () => ok('text')),
    setNoteType: vi.fn(async (_dbPath, _id, noteType) =>
      ok({
        from: 'text',
        to: noteType,
        warnings: [],
        note: note([]),
      }),
    ),
    ...overrides,
  };
  return backend;
}

interface Harness {
  target: HTMLElement;
  destroy: () => void;
}

const mounted: Harness[] = [];

afterEach(() => {
  while (mounted.length > 0) {
    mounted.pop()?.destroy();
  }
});

function mountMenu(
  backend: NoteTypeCommands,
  initialType: NoteType,
  initialBlocks: NoteBlockDto[],
): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(NoteTypeMenuHarness as never, {
    target,
    props: {
      api: createNoteTypeApi(backend),
      dbPath: '/vault/.znotes/index.db',
      noteId: 1,
      initialType,
      initialBlocks,
    } as never,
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
  return harness;
}

function openMenu(target: HTMLElement): void {
  const trigger = target.querySelector<HTMLButtonElement>('.note-type-trigger');
  if (!trigger) throw new Error('note-type trigger not rendered');
  flushSync(() => trigger.click());
}

function option(target: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll<HTMLButtonElement>('.note-type-option')).find(
    (button) => button.textContent?.trim().startsWith(label),
  );
  if (!found) throw new Error(`no note-type option labelled ${label}`);
  return found;
}

function badgeText(target: HTMLElement): string {
  return target.querySelector('.note-type-badge')?.textContent?.trim() ?? '';
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

describe('note-type menu wiring', () => {
  it('switches through set_note_type and applies the returned type and content', async () => {
    const migrated = note([
      block(0, 'task', '牛奶', '{"checked":true}'),
      block(1, 'task', '面包', '{"checked":false}'),
    ]);
    const backend = createBackend({
      setNoteType: vi.fn(async () =>
        ok({ from: 'text', to: 'task', warnings: [], note: migrated }),
      ),
    });
    const h = mountMenu(backend, 'text', [block(0, 'paragraph', '- [x] 牛奶\n- [ ] 面包')]);

    openMenu(h.target);
    const taskOption = option(h.target, '任务');
    expect(taskOption.disabled).toBe(false);
    flushSync(() => taskOption.click());

    await vi.waitFor(() => {
      expect(backend.setNoteType).toHaveBeenCalledWith(
        '/vault/.znotes/index.db',
        1,
        'task',
      );
    });
    await vi.waitFor(() => {
      expect(badgeText(h.target)).toContain('任务');
      expect(h.target.querySelector('[data-testid="content"]')?.textContent).toBe('牛奶|面包');
      expect(h.target.querySelector('[data-testid="warning"]')?.textContent).toBe('');
    });
  });

  it('asks for confirmation before a lossy switch and surfaces the backend warning', async () => {
    const migrated = note([
      block(0, 'task', 'todo', '{"checked":false}'),
      block(1, 'task', 'done', '{"checked":true}'),
    ]);
    const backend = createBackend({
      setNoteType: vi.fn(async () =>
        ok({
          from: 'task',
          to: 'board',
          warnings: [
            {
              code: 'order_lost',
              message: '看板会按完成状态重新分列，手写顺序无法恢复。',
            },
          ],
          note: migrated,
        }),
      ),
    });
    const h = mountMenu(backend, 'task', [
      block(0, 'task', 'done', '{"checked":true}'),
      block(1, 'task', 'todo', '{"checked":false}'),
    ]);

    openMenu(h.target);
    flushSync(() => option(h.target, '看板').click());

    // The in-app confirmation renders the warning; the command has not run yet.
    expect(backend.setNoteType).not.toHaveBeenCalled();
    const dialog = h.target.querySelector('.dialog');
    expect(dialog?.textContent).toContain('看板按完成状态分列');
    const submit = h.target.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (!submit) throw new Error('confirmation dialog not rendered');
    flushSync(() => submit.click());

    await vi.waitFor(() => {
      expect(backend.setNoteType).toHaveBeenCalledWith(
        '/vault/.znotes/index.db',
        1,
        'board',
      );
    });
    await vi.waitFor(() => {
      expect(badgeText(h.target)).toContain('看板');
      expect(h.target.querySelector('[data-testid="content"]')?.textContent).toBe('todo|done');
      expect(h.target.querySelector('[data-testid="warning"]')?.textContent).toContain(
        '手写顺序无法恢复',
      );
    });
  });

  it('disables the whiteboard option for a note without headings', () => {
    const backend = createBackend();
    const h = mountMenu(backend, 'text', [block(0, 'paragraph', '只是正文')]);

    openMenu(h.target);
    const whiteboard = option(h.target, '白板');
    expect(whiteboard.disabled).toBe(true);
    expect(backend.setNoteType).not.toHaveBeenCalled();
  });
});