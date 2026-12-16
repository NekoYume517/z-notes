import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TreeEntryDto } from '../../ipc/bindings';
import EditorFolderPicker from './EditorFolderPicker';

function entry(
  id: number,
  parentId: number | null,
  nodeType: string,
  title: string,
  depth = 0,
): TreeEntryDto {
  return {
    depth,
    node: {
      id,
      uid: `uid-${id}`,
      parent_id: parentId,
      node_type: nodeType,
      title,
      icon: null,
      sort: id,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
      deleted: false,
    },
  };
}

const tree: TreeEntryDto[] = [
  entry(1, null, 'folder', '默认'),
  entry(2, 1, 'note', '快速想法', 1),
  entry(3, null, 'folder', '工作'),
  entry(4, 3, 'folder', '论文', 1),
  entry(5, 4, 'note', '开题', 2),
];

const cleanupFns: Array<() => void> = [];
afterEach(() => {
  while (cleanupFns.length) cleanupFns.pop()?.();
  document.body.innerHTML = '';
});

function mount(onMove = vi.fn(async () => true), currentFolderId: number | null = 1) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(EditorFolderPicker, {
        tree,
        currentFolderId,
        onMove,
      }),
    ),
  );
  cleanupFns.push(() => {
    root.unmount();
    target.remove();
  });
  return { target, onMove };
}

function trigger(target: HTMLElement): HTMLButtonElement {
  return target.querySelector<HTMLButtonElement>('.editor-folder-trigger')!;
}

function panel(target: HTMLElement): HTMLElement | null {
  return target.querySelector<HTMLElement>('.editor-folder-panel');
}

function option(target: HTMLElement, title: string): HTMLButtonElement {
  const found = Array.from(
    target.querySelectorAll<HTMLButtonElement>('.editor-folder-option'),
  ).find((button) => button.textContent?.trim() === title);
  if (!found) throw new Error(`missing folder ${title}`);
  return found;
}

describe('EditorFolderPicker', () => {
  it('shows the current folder and opens a tree of folders (no root option)', () => {
    const { target } = mount();
    expect(trigger(target).textContent?.trim()).toBe('默认');
    expect(trigger(target).getAttribute('aria-expanded')).toBe('false');

    flushSync(() => trigger(target).click());
    expect(trigger(target).getAttribute('aria-expanded')).toBe('true');
    const list = panel(target)!;
    expect(list.getAttribute('role')).toBe('menu');
    const labels = Array.from(
      list.querySelectorAll<HTMLButtonElement>('.editor-folder-option'),
    ).map((button) => button.textContent?.trim());
    expect(labels).toEqual(['默认', '工作', '论文']);
    expect(list.textContent).not.toContain('根目录');
    const selected = option(target, '默认');
    expect(selected.getAttribute('aria-checked')).toBe('true');
    expect(selected.querySelector('.editor-folder-check')).not.toBeNull();
    expect(option(target, '论文').getAttribute('aria-checked')).toBe('false');
  });

  it('indents nested folders and collapses a parent', () => {
    const { target } = mount();
    flushSync(() => trigger(target).click());
    const rowOf = (title: string) =>
      option(target, title).closest<HTMLElement>('.editor-folder-row')!;
    expect(rowOf('默认').style.paddingLeft).toBe('6px');
    expect(rowOf('论文').style.paddingLeft).toBe('22px');

    const toggle = rowOf('工作').querySelector<HTMLButtonElement>('.editor-folder-toggle')!;
    flushSync(() => toggle.click());
    expect(Array.from(target.querySelectorAll('.editor-folder-option')).map((b) => b.textContent?.trim())).toEqual([
      '默认',
      '工作',
    ]);
  });

  it('moves the note to the chosen folder and closes', async () => {
    const onMove = vi.fn(async () => true);
    const { target } = mount(onMove);
    flushSync(() => trigger(target).click());
    flushSync(() => option(target, '论文').click());
    await vi.waitFor(() => expect(onMove).toHaveBeenCalledWith(4));
    await vi.waitFor(() => expect(panel(target)).toBeNull());
  });

  it('keeps the panel open when the move fails and closes on Escape', async () => {
    const onMove = vi.fn(async () => false);
    const { target } = mount(onMove);
    flushSync(() => trigger(target).click());
    flushSync(() => option(target, '工作').click());
    await vi.waitFor(() => expect(onMove).toHaveBeenCalledWith(3));
    await vi.waitFor(() => expect(panel(target)).not.toBeNull());

    flushSync(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(panel(target)).toBeNull();
  });

  it('keeps the panel open while scrolling inside the folder list, closes on editor scroll', () => {
    const { target } = mount();
    flushSync(() => trigger(target).click());
    const list = panel(target)!;
    flushSync(() => list.dispatchEvent(new Event('scroll')));
    expect(panel(target)).not.toBeNull();

    flushSync(() => document.body.dispatchEvent(new Event('scroll')));
    expect(panel(target)).toBeNull();
  });

  it('closes on an outside pointer press and does nothing for the current folder', async () => {
    const onMove = vi.fn(async () => true);
    const { target } = mount(onMove);
    flushSync(() => trigger(target).click());
    flushSync(() => option(target, '默认').click());
    expect(onMove).not.toHaveBeenCalled();
    expect(panel(target)).toBeNull();

    flushSync(() => trigger(target).click());
    flushSync(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(panel(target)).toBeNull();
  });
});
