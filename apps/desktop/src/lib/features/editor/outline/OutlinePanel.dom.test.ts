import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import OutlinePanel from './OutlinePanel';
import type { OutlineItem } from './headings';

const cleanupFns: Array<() => void> = [];
afterEach(() => {
  while (cleanupFns.length) cleanupFns.pop()?.();
  document.body.innerHTML = '';
});

function heading(id: string, level: number, text: string, pos: number, children: OutlineItem[] = []): OutlineItem {
  return { id, level, text, pos, children };
}

const tree: OutlineItem[] = [
  heading('h-a', 1, '第一章', 0, [
    heading('h-a1', 2, '1.1 小节', 10, [heading('h-a1a', 3, '1.1.1 细节', 20)]),
    heading('h-a2', 2, '1.2 小节', 30),
  ]),
  heading('h-b', 1, '第二章', 40),
];

function mount(items: OutlineItem[] = tree, activeId: string | null = null, onselect = vi.fn()) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(OutlinePanel, { items, activeId, onselect }),
    ),
  );
  cleanupFns.push(() => {
    root.unmount();
    target.remove();
  });
  const rerender = (nextActive: string | null) => {
    flushSync(() => root.render(createElement(OutlinePanel, { items, activeId: nextActive, onselect })));
  };
  return { target, onselect, rerender };
}

function labels(target: HTMLElement): string[] {
  return Array.from(target.querySelectorAll('.outline-label span')).map((el) => el.textContent ?? '');
}

function toggle(target: HTMLElement, name: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll<HTMLButtonElement>('.outline-toggle')).find(
    (button) => button.getAttribute('aria-label')?.includes(`「${name}」`),
  );
  if (!found) throw new Error(`toggle for ${name} not found`);
  return found;
}

describe('OutlinePanel DOM', () => {
  it('renders the heading tree with levels and selects a row', () => {
    const { target, onselect } = mount();
    expect(labels(target)).toEqual(['第一章', '1.1 小节', '1.1.1 细节', '1.2 小节', '第二章']);
    expect(target.querySelectorAll('.outline-label small')[0].textContent).toBe('H1');
    expect(target.querySelector('.outline header small')?.textContent).toBe('5');

    const row = target.querySelectorAll<HTMLButtonElement>('.outline-label')[2];
    flushSync(() => row.click());
    expect(onselect).toHaveBeenCalledWith(tree[0].children[0].children[0]);
  });

  it('marks the active heading and keeps the highlight when re-rendered', () => {
    const { target, rerender } = mount(tree, 'h-a2');
    const active = target.querySelector('.outline-label[aria-current="location"]');
    expect(active?.textContent).toContain('1.2 小节');
    rerender('h-b');
    expect(target.querySelector('.outline-label[aria-current="location"]')?.textContent).toContain('第二章');
  });

  it('collapses and expands a heading subtree with a rotating chevron', () => {
    const { target } = mount();
    const firstToggle = toggle(target, '第一章');
    expect(firstToggle.getAttribute('aria-expanded')).toBe('true');
    expect(firstToggle.classList.contains('open')).toBe(true);

    flushSync(() => firstToggle.click());
    expect(labels(target)).toEqual(['第一章', '第二章']);
    expect(toggle(target, '第一章').getAttribute('aria-expanded')).toBe('false');
    expect(toggle(target, '第一章').classList.contains('open')).toBe(false);
    // Total count still reflects all headings.
    expect(target.querySelector('.outline header small')?.textContent).toBe('5');

    flushSync(() => toggle(target, '第一章').click());
    expect(labels(target)).toEqual(['第一章', '1.1 小节', '1.1.1 细节', '1.2 小节', '第二章']);
  });

  it('collapses nested branches independently', () => {
    const { target } = mount();
    flushSync(() => toggle(target, '1.1 小节').click());
    expect(labels(target)).toEqual(['第一章', '1.1 小节', '1.2 小节', '第二章']);
    flushSync(() => toggle(target, '第一章').click());
    expect(labels(target)).toEqual(['第一章', '第二章']);
    flushSync(() => toggle(target, '第一章').click());
    // The nested branch stays collapsed.
    expect(labels(target)).toEqual(['第一章', '1.1 小节', '1.2 小节', '第二章']);
  });

  it('marks a collapsed ancestor of the active heading and restores aria-current when expanded', () => {
    const { target, rerender } = mount(tree, 'h-a1a');
    flushSync(() => toggle(target, '第一章').click());
    const row = target.querySelector('.outline-row.contains-active');
    expect(row?.textContent).toContain('第一章');
    expect(target.querySelector('.outline-label[aria-current="location"]')).toBeNull();

    rerender('h-a1a');
    flushSync(() => toggle(target, '第一章').click());
    const active = target.querySelector('.outline-label[aria-current="location"]');
    expect(active?.textContent).toContain('1.1.1 细节');
  });

  it('leaves leaf headings without a toggle and shows the empty state', () => {
    const { target } = mount([heading('leaf', 2, '孤立标题', 0)]);
    expect(target.querySelectorAll('.outline-toggle')).toHaveLength(0);
    expect(target.querySelectorAll('.outline-toggle-spacer')).toHaveLength(1);
    const { target: emptyTarget } = mount([]);
    expect(emptyTarget.textContent).toContain('还没有标题');
  });
});
