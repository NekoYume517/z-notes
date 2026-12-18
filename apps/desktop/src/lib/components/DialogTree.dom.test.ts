/**
 * Dialog folder-tree control (`control: 'tree'`), mounted through the real
 * Dialog so focus, keyboard and submission run for real.
 *
 * Every interaction helper flushes React synchronously and then awaits a
 * microtask so the assertions never depend on real timers or scheduler
 * timing under full-suite load.
 */
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import Dialog from './Dialog';
import { resolvePromptConfig, ROOT_OPTION_LABEL, type FolderTreeNode, type PromptDialogConfig } from './promptDialog';

const ROOT: FolderTreeNode = {
  id: null,
  title: ROOT_OPTION_LABEL,
  depth: 0,
  parentId: null,
  hasChildren: false,
};

const TREE: FolderTreeNode[] = [
  ROOT,
  { id: 1, title: '工作', depth: 0, parentId: null, hasChildren: true },
  { id: 2, title: '项目', depth: 1, parentId: 1, hasChildren: true },
  { id: 3, title: '子目录', depth: 2, parentId: 2, hasChildren: false },
  { id: 4, title: '归档', depth: 0, parentId: null, hasChildren: false },
];

interface Harness {
  target: HTMLElement;
  confirmed: string[][];
  cancels: number[];
  destroy: () => void;
  options: () => HTMLButtonElement[];
  toggles: () => HTMLButtonElement[];
  confirmButton: () => HTMLButtonElement;
  rows: () => HTMLElement[];
}

// Each test registers its own destroy so a failed assertion can never leave
// a previous dialog mounted and focused when the next test mounts.
const cleanups: Array<() => void> = [];

function mountTree(config: Partial<PromptDialogConfig> = {}): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const confirmed: string[][] = [];
  const cancels: number[] = [];
  const root = createRoot(target);
  flushSync(() => {
    root.render(
      createElement(Dialog, {
        config: resolvePromptConfig({
          title: '移动「项目」',
          label: '目标文件夹',
          confirmLabel: '移动',
          tree: TREE,
          ...config,
        }),
        onconfirm: (value: string, extra: string[]) => confirmed.push([value, ...extra]),
        oncancel: () => cancels.push(Date.now()),
      }),
    );
  });
  let destroyed = false;
  const options = () =>
    Array.from(target.querySelectorAll<HTMLButtonElement>('.dialog-tree-option'));
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    flushSync(() => root.unmount());
    target.remove();
  };
  cleanups.push(destroy);
  return {
    target,
    confirmed,
    cancels,
    destroy,
    options,
    toggles: () => Array.from(target.querySelectorAll<HTMLButtonElement>('.dialog-tree-toggle')),
    confirmButton: () => target.querySelector<HTMLButtonElement>('button[type="submit"]')!,
    rows: () => Array.from(target.querySelectorAll<HTMLElement>('.dialog-tree-row')),
  };
}

/** Flush React and let queued microtasks settle (deterministic, no timers). */
async function settle(): Promise<void> {
  flushSync(() => {});
  await Promise.resolve();
  flushSync(() => {});
}

async function key(target: EventTarget, init: KeyboardEventInit): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  flushSync(() => target.dispatchEvent(event));
  await settle();
  return event;
}

async function click(element: Element): Promise<void> {
  flushSync(() => (element as HTMLElement).click());
  await settle();
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  document.body.innerHTML = '';
});

describe('Dialog folder tree', () => {
  it('renders indented rows with folder icons, chevrons only for parents and a root row', async () => {
    const h = mountTree();
    await settle();
    expect(h.target.querySelector('.dialog-tree')).not.toBeNull();
    expect(h.target.querySelector('.dialog-tree[role="listbox"]')).not.toBeNull();

    const labels = h.options().map((b) => b.querySelector('.dialog-tree-label')?.textContent);
    expect(labels).toEqual([ROOT_OPTION_LABEL, '工作', '项目', '子目录', '归档']);
    expect(h.rows()).toHaveLength(5);

    // Indentation follows depth (16px per level + 6px base).
    expect(h.rows().map((r) => r.style.paddingLeft)).toEqual(['6px', '6px', '22px', '38px', '6px']);

    // Chevrons appear only on rows that have folder children.
    expect(h.toggles().map((b) => b.getAttribute('aria-label'))).toEqual([
      '折叠「工作」',
      '折叠「项目」',
    ]);
    expect(h.toggles().map((b) => b.getAttribute('aria-expanded'))).toEqual(['true', 'true']);
    // Leaves and the root row keep an aligning spacer instead of a chevron.
    expect(h.target.querySelectorAll('.dialog-tree-toggle-spacer')).toHaveLength(3);

    // Each option is a button with a glyph and an aria-selected state.
    expect(h.options().every((b) => b.getAttribute('role') === 'option')).toBe(true);
    expect(h.options()[0].querySelector('svg')).not.toBeNull();
    expect(h.options()[1].querySelector('svg path')?.getAttribute('d')).toContain('M');
  });

  it('selects the first row by default and highlights the chosen row', async () => {
    const h = mountTree();
    await settle();
    expect(h.options()[0].getAttribute('aria-selected')).toBe('true');
    expect(h.rows()[0].classList.contains('selected')).toBe(true);
    expect(h.confirmButton().disabled).toBe(false);

    const project = h.options().find((b) => b.textContent?.includes('项目'))!;
    await click(project);
    expect(project.getAttribute('aria-selected')).toBe('true');
    expect(h.rows()[3].classList.contains('selected')).toBe(false);
    expect(h.rows()[2].classList.contains('selected')).toBe(true);
    expect(h.options()[0].getAttribute('aria-selected')).toBe('false');
  });

  it('collapses and re-expands children from the chevron without changing selection or submitting', async () => {
    const h = mountTree();
    await settle();

    // Collapsing 工作 hides 项目, 子目录 (and its own chevron) but not 归档.
    await click(h.toggles()[0]);
    expect(h.options().map((b) => b.querySelector('.dialog-tree-label')?.textContent)).toEqual([
      ROOT_OPTION_LABEL,
      '工作',
      '归档',
    ]);
    // Only 工作's own (now collapsed) chevron remains; the hidden children's
    // chevrons are gone.
    expect(h.toggles()).toHaveLength(1);
    expect(h.toggles()[0].getAttribute('aria-expanded')).toBe('false');
    expect(h.toggles()[0].getAttribute('aria-label')).toBe('展开「工作」');
    expect(h.confirmed).toHaveLength(0);
    expect(h.cancels).toHaveLength(0);
    // The preselected root row stays selected.
    expect(h.target.querySelector('.dialog-tree-option[aria-selected="true"]')?.textContent).toContain(
      ROOT_OPTION_LABEL,
    );

    // Re-expanding shows the subtree again.
    await click(h.toggles()[0]);
    expect(h.options()).toHaveLength(5);
    expect(h.toggles()).toHaveLength(2);

    // A collapsed selection stays selected (and comes back highlighted).
    const project = h.options().find((b) => b.textContent?.includes('项目'))!;
    await click(project);
    await click(h.toggles()[0]);
    expect(h.confirmed).toHaveLength(0);
    await click(h.toggles()[0]);
    expect(
      h.options().find((b) => b.textContent?.includes('项目'))?.getAttribute('aria-selected'),
    ).toBe('true');
  });

  it('confirms the picked folder id, or the empty root sentinel for the root row', async () => {
    const h = mountTree();
    await settle();

    const archive = h.options().find((b) => b.textContent?.includes('归档'))!;
    await click(archive);
    await click(h.confirmButton());
    expect(h.confirmed).toEqual([['4']]);

    // Root row: its value is '' — the caller maps that to `null` (top level).
    const root = h.options()[0];
    await click(root);
    await click(h.confirmButton());
    expect(h.confirmed).toEqual([['4'], ['']]);
  });

  it('moves focus with arrow keys and confirms with Enter on a row', async () => {
    const h = mountTree();
    await settle();

    // Initial focus lands on the first option (the root row).
    const first = h.options()[0];
    expect(document.activeElement).toBe(first);

    await key(first, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(h.options()[1]);
    await key(h.options()[1], { key: 'ArrowDown' });
    const project = h.options()[2];
    expect(document.activeElement).toBe(project);

    // ArrowLeft collapses 项目; ArrowRight expands it again.
    await key(project, { key: 'ArrowLeft' });
    expect(h.options().map((b) => b.textContent)).toEqual([
      ROOT_OPTION_LABEL,
      '工作',
      '项目',
      '归档',
    ]);
    await key(document.activeElement!, { key: 'ArrowRight' });
    expect(h.options()).toHaveLength(5);

    await key(document.activeElement!, { key: 'End' });
    expect(document.activeElement).toBe(h.options()[4]);
    await key(document.activeElement!, { key: 'Home' });
    expect(document.activeElement).toBe(h.options()[0]);

    // Enter on a focused row both selects it and submits that id.
    await key(project, { key: 'Enter' });
    expect(h.confirmed).toEqual([['2']]);
    expect(project.getAttribute('aria-selected')).toBe('true');
  });

  it('cancels on Escape from inside the tree', async () => {
    const h = mountTree();
    await settle();
    await key(h.options()[1], { key: 'Escape' });
    expect(h.cancels).toHaveLength(1);
    expect(h.confirmed).toHaveLength(0);
  });

  it('shows an empty hint and disables confirm when there is nowhere to move', async () => {
    const h = mountTree({ tree: [] });
    await settle();
    expect(h.target.querySelector('.dialog-tree-empty')?.textContent).toBe('没有可移动到的文件夹');
    expect(h.confirmButton().disabled).toBe(true);
  });
});
