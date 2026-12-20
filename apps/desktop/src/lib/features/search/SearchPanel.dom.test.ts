import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SearchHitDto, SearchPageDto, TreeEntryDto } from '../../ipc/bindings';
import SearchPanel from './SearchPanel';
import type { SearchApi } from './searchApi';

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
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
      deleted: false,
    },
  };
}

const TREE: TreeEntryDto[] = [
  entry(1, null, 'folder', '默认'),
  entry(2, 1, 'folder', '子目录', 1),
  entry(10, 1, 'note', '未命名笔记', 1),
  entry(11, 2, 'note', '使用教程（随便改）', 2),
  entry(12, 1, 'note', '只有标题命中', 1),
];

function hit(
  nodeId: number,
  title: string,
  matched: string,
  targets: string[],
  snippet = targets[0] ?? '',
  anchors?: number[],
): SearchHitDto {
  return {
    node_id: nodeId,
    uid: `uid-${nodeId}`,
    title,
    matched,
    snippet,
    targets: targets.map((text, index) => ({ snippet: text, anchor: anchors?.[index] ?? 0 })),
    rank: 0,
  };
}

const PAGE: SearchPageDto = {
  items: [
    hit(
      10,
      '未命名笔记',
      'body',
      [
        '[你好] [你好][你好][你好][你好][你好]…',
        '另一段 [别的词] 后 [你好] 才是锚点…',
        '第三段也有 [你好] 这个词…',
      ],
      undefined,
      [0, 1, 0],
    ),
    hit(11, '使用教程（随便改）', 'body', ['……js function hello(name) { return "[你好]，" + …']),
    hit(12, '只有标题命中', 'title', ['只有[标题]命中']),
  ],
  has_more: false,
  next_cursor: null,
  mode: 'prefix',
};

const cleanupFns: Array<() => void> = [];
afterEach(() => {
  while (cleanupFns.length) cleanupFns.pop()?.();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

interface Harness {
  target: HTMLElement;
  onopen: ReturnType<typeof vi.fn>;
  search: ReturnType<typeof vi.fn>;
  destroy: () => void;
}

function mount(apiHits: SearchHitDto[] = PAGE.items as SearchHitDto[]): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const onopen = vi.fn();
  const onclose = vi.fn();
  const search = vi.fn(async (): Promise<SearchPageDto> => ({
    ...PAGE,
    items: apiHits,
  }));
  const api: SearchApi = { search };
  const root = createRoot(target);
  flushSync(() =>
    root.render(
      createElement(SearchPanel, {
        dbPath: '/vault.db',
        tree: TREE,
        onopen,
        onclose,
        embedded: true,
        active: true,
        api,
        debounceMs: 1,
      }),
    ),
  );
  const destroy = () => {
    flushSync(() => root.unmount());
    target.remove();
  };
  cleanupFns.push(destroy);
  return { target, onopen, search, destroy };
}

function setInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )?.set;
  flushSync(() => {
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function pressKey(element: HTMLElement, key: string, init: KeyboardEventInit = {}): void {
  flushSync(() => {
    element.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

async function searchFor(h: Harness, query: string): Promise<void> {
  const input = h.target.querySelector<HTMLInputElement>('.search-panel input')!;
  input.focus();
  setInput(input, query);
  await vi.waitFor(() =>
    expect(h.target.querySelectorAll('[data-search-option]').length).toBeGreaterThan(0),
  );
}

function options(h: Harness): HTMLElement[] {
  return Array.from(h.target.querySelectorAll<HTMLElement>('[data-search-option]'));
}

function activeId(h: Harness): string | null {
  const input = h.target.querySelector<HTMLInputElement>('.search-panel input')!;
  const id = input.getAttribute('aria-activedescendant');
  return id ? document.getElementById(id)?.getAttribute('data-search-option') ?? null : null;
}

describe('SearchPanel multi-target tree', () => {
  it('renders one note row per hit and a collapsible target tree only for multi-target notes', async () => {
    const h = mount();
    await searchFor(h, '你好');

    // One header per note: 3 notes, and the first note has 3 targets + a toggle.
    const noteRows = h.target.querySelectorAll('[data-search-option="note"]');
    expect(noteRows).toHaveLength(3);
    const first = noteRows[0] as HTMLElement;
    expect(first.textContent).toContain('未命名笔记');
    expect(first.textContent).toContain('默认');
    expect(first.textContent).toContain('正文');
    expect(first.textContent).toContain('3 个匹配');
    const toggle = first.querySelector<HTMLButtonElement>('.search-target-toggle')!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-label')).toBe('折叠匹配');

    const targets = Array.from(h.target.querySelectorAll('[data-search-option="target"]'));
    expect(targets).toHaveLength(3);
    expect(targets.map((row) => row.textContent)).toEqual([
      expect.stringContaining('你好 你好你好你好你好你好'),
      expect.stringContaining('另一段 别的词 后 你好 才是锚点'),
      expect.stringContaining('第三段也有 你好 这个词'),
    ]);
    // Display drops the engine's trailing ellipsis (a left-clip ellipsis and
    // inner ellipses stay); the raw snippets above still end with `…`.
    expect(targets[0].textContent?.endsWith('…')).toBe(false);
    expect(targets[2].textContent?.endsWith('…')).toBe(false);
    expect(targets[0].querySelectorAll('mark.search-match').length).toBeGreaterThanOrEqual(5);
    expect(targets[1].closest('ul')?.getAttribute('role')).toBe('group');

    // Single-target notes keep their inline snippet and have no toggle/tree.
    const tutorial = noteRows[1] as HTMLElement;
    expect(tutorial.querySelector('.search-target-toggle')).toBeNull();
    expect(tutorial.querySelector('.search-snippet')?.textContent).toContain('function hello');
    // Leading `……` stays (clip on the left); the trailing `…` is dropped.
    expect(tutorial.querySelector('.search-snippet')?.textContent?.startsWith('……js')).toBe(true);
    expect(tutorial.querySelector('.search-snippet')?.textContent?.endsWith('…')).toBe(false);
    // Title hit renders its highlighted title snippet inline as well.
    const titleHit = noteRows[2] as HTMLElement;
    expect(titleHit.querySelector('.search-snippet')?.textContent).toBe('只有标题命中');
    expect(titleHit.querySelector('mark.search-match')?.textContent).toBe('标题');
    expect(titleHit.querySelector('.search-target-toggle')).toBeNull();

    // Highlight runs are real marks inside the target snippets (not bold CSS here).
    expect(targets[0].querySelectorAll('mark.search-match').length).toBeGreaterThan(0);
    // No hover preview card in the result area.
    expect(h.target.querySelector('.hover-card')).toBeNull();
    expect(h.target.textContent).not.toContain('123');

    // Every option id is unique and matches aria-activedescendant targets.
    const ids = options(h).map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    // 3 note headers (multi-target, single-target, title) + 3 targets of the first note.
    expect(h.target.querySelectorAll('[data-search-option]')).toHaveLength(3 + 3);
  });

  it('opens the clicked target with its index and falls back to the first target for a note row', async () => {
    const h = mount();
    await searchFor(h, '你好');
    const targets = Array.from(h.target.querySelectorAll<HTMLElement>('[data-search-option="target"]'));

    flushSync(() => targets[2].click());
    expect(h.onopen).toHaveBeenCalledTimes(1);
    expect(h.onopen).toHaveBeenLastCalledWith(
      expect.objectContaining({ node_id: 10 }),
      { snippet: '第三段也有 [你好] 这个词…', anchor: 0 },
      2,
    );
    // The anchor travels with the clicked target (target 1 anchors its 2nd
    // highlighted span — the window's leading match is not the target).
    flushSync(() => targets[1].click());
    expect(h.onopen).toHaveBeenLastCalledWith(
      expect.objectContaining({ node_id: 10 }),
      { snippet: '另一段 [别的词] 后 [你好] 才是锚点…', anchor: 1 },
      1,
    );

    flushSync(() => targets[0].click());
    expect(h.onopen).toHaveBeenLastCalledWith(
      expect.objectContaining({ node_id: 10 }),
      { snippet: '[你好] [你好][你好][你好][你好][你好]…', anchor: 0 },
      0,
    );

    // Clicking the note header opens the note at its first target.
    const noteRow = h.target.querySelector<HTMLElement>('[data-search-option="note"]')!;
    flushSync(() => noteRow.click());
    expect(h.onopen).toHaveBeenLastCalledWith(
      expect.objectContaining({ node_id: 10 }),
      { snippet: '[你好] [你好][你好][你好][你好][你好]…', anchor: 0 },
      0,
    );

    // A single-target note opens with its only target.
    const single = h.target.querySelectorAll<HTMLElement>('[data-search-option="note"]')[1];
    flushSync(() => single.click());
    expect(h.onopen).toHaveBeenLastCalledWith(
      expect.objectContaining({ node_id: 11 }),
      { snippet: '……js function hello(name) { return "[你好]，" + …', anchor: 0 },
      0,
    );
  });

  it('collapses and expands a target tree from the chevron without opening the note', async () => {
    const h = mount();
    await searchFor(h, '你好');
    const toggle = h.target.querySelector<HTMLButtonElement>('.search-target-toggle')!;
    expect(h.target.querySelectorAll('[data-search-option="target"]')).toHaveLength(3);

    flushSync(() => toggle.click());
    expect(h.onopen).not.toHaveBeenCalled();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe('展开匹配');
    expect(h.target.querySelectorAll('[data-search-option="target"]')).toHaveLength(0);
    const fold = h.target.querySelector<HTMLElement>('.search-target-fold')!;
    expect(fold.hasAttribute('inert')).toBe(true);
    expect(fold.getAttribute('aria-hidden')).toBe('true');
    expect(fold.querySelectorAll('[data-option-index]')).toHaveLength(0);
    // The collapsed note header still shows the match count.
    expect(toggle.closest('.search-note-row')?.textContent).toContain('3 个匹配');
    expect(options(h)).toHaveLength(3);

    flushSync(() => toggle.click());
    expect(h.target.querySelector('.search-target-fold')).toBe(fold);
    expect(fold.hasAttribute('inert')).toBe(false);
    expect(fold.getAttribute('aria-hidden')).toBe('false');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(h.target.querySelectorAll('[data-search-option="target"]')).toHaveLength(3);
    expect(h.onopen).not.toHaveBeenCalled();
  });

  it('moves the keyboard selection across note rows and target rows and opens with Enter', async () => {
    const h = mount();
    await searchFor(h, '你好');
    const input = h.target.querySelector<HTMLInputElement>('.search-panel input')!;

    // Flat order: note0, t0, t1, t2, note1, note2.
    expect(activeId(h)).toBe('note');
    pressKey(input, 'ArrowDown');
    expect(activeId(h)).toBe('target');
    expect(document.activeElement).toBe(input);
    pressKey(input, 'ArrowDown');
    pressKey(input, 'ArrowDown');
    const activeRow = document.getElementById(input.getAttribute('aria-activedescendant')!)!;
    expect(activeRow.textContent).toContain('第三段也有 你好 这个词');

    pressKey(input, 'Enter');
    expect(h.onopen).toHaveBeenLastCalledWith(
      expect.objectContaining({ node_id: 10 }),
      { snippet: '第三段也有 [你好] 这个词…', anchor: 0 },
      2,
    );

    pressKey(input, 'End');
    let row = document.getElementById(input.getAttribute('aria-activedescendant')!)!;
    expect(row.textContent).toContain('只有标题命中');
    pressKey(input, 'Enter');
    expect(h.onopen).toHaveBeenLastCalledWith(
      expect.objectContaining({ node_id: 12 }),
      { snippet: '只有[标题]命中', anchor: 0 },
      0,
    );

    pressKey(input, 'Home');
    row = document.getElementById(input.getAttribute('aria-activedescendant')!)!;
    expect(row.getAttribute('data-search-option')).toBe('note');
    // Wrap-around: the flat option list cycles as one ring.
    pressKey(input, 'ArrowUp');
    row = document.getElementById(input.getAttribute('aria-activedescendant')!)!;
    expect(row.textContent).toContain('只有标题命中');
    pressKey(input, 'ArrowDown');
    row = document.getElementById(input.getAttribute('aria-activedescendant')!)!;
    expect(row.textContent).toContain('未命名笔记');

    // Move onto a target row, then collapse its tree: the highlight falls back
    // to the note header instead of pointing at a removed row.
    pressKey(input, 'ArrowDown');
    row = document.getElementById(input.getAttribute('aria-activedescendant')!)!;
    expect(row.getAttribute('data-search-option')).toBe('target');
    const toggle = h.target.querySelector<HTMLButtonElement>('.search-target-toggle')!;
    flushSync(() => toggle.click());
    row = document.getElementById(input.getAttribute('aria-activedescendant')!)!;
    expect(row.getAttribute('data-search-option')).toBe('note');
    expect(row.textContent).toContain('未命名笔记');
    // DOM id of the active descendant always resolves.
    expect(h.target.querySelector('#' + row.id) ?? row).toBeTruthy();
  });

  it('clears the input with Escape in embedded mode and never shows a hover preview', async () => {
    const h = mount();
    await searchFor(h, '你好');
    const input = h.target.querySelector<HTMLInputElement>('.search-panel input')!;
    pressKey(input, 'Escape');
    expect(input.value).toBe('');
    await vi.waitFor(() =>
      expect(h.target.querySelectorAll('[data-search-option]')).toHaveLength(0),
    );
    expect(h.target.querySelector('.hover-card')).toBeNull();
  });

  it('falls back to the single snippet for legacy payloads without targets', async () => {
    const legacy = {
      node_id: 10,
      uid: 'uid-10',
      title: '旧数据',
      matched: 'body',
      snippet: '旧版 [你好] 摘要',
      rank: 0,
    } as unknown as SearchHitDto;
    const h = mount([legacy]);
    await searchFor(h, '你好');
    const noteRow = h.target.querySelector<HTMLElement>('[data-search-option="note"]')!;
    expect(noteRow.querySelector('.search-snippet')?.textContent).toBe('旧版 你好 摘要');
    expect(noteRow.querySelector('.search-target-toggle')).toBeNull();
    expect(h.target.querySelectorAll('[data-search-option="target"]')).toHaveLength(0);
    flushSync(() => noteRow.click());
    expect(h.onopen).toHaveBeenCalledWith(legacy, { snippet: '旧版 [你好] 摘要', anchor: 0 }, 0);
  });
});

describe('SearchPanel option bar (sort + match-mode chips)', () => {
  function searchCalls(h: Harness): unknown[][] {
    return h.search.mock.calls.map((args) => [...args]);
  }

  function sortTrigger(h: Harness): HTMLButtonElement {
    const trigger = h.target.querySelector<HTMLButtonElement>(
      '.search-sort-select .znote-select-trigger',
    )!;
    if (!trigger) throw new Error('missing sort trigger');
    return trigger;
  }

  function openSortList(h: Harness): HTMLElement {
    flushSync(() => sortTrigger(h).click());
    const list = document.body.querySelector<HTMLElement>('.znote-select-panel[role="listbox"]')!;
    if (!list) throw new Error('missing sort listbox');
    return list;
  }

  function chooseSort(h: Harness, value: string): void {
    const trigger = sortTrigger(h);
    if (trigger.getAttribute('aria-expanded') !== 'true') flushSync(() => trigger.click());
    const option = document.body.querySelector<HTMLElement>(
      `[role="option"][data-value="${value}"]`,
    )!;
    if (!option) throw new Error('missing sort option ' + value);
    flushSync(() => option.click());
  }

  it('starts on relevance with all four match modes selected and sends sort + fields with the query', async () => {
    const h = mount();
    const trigger = sortTrigger(h);
    expect(trigger.getAttribute('aria-label')).toBe('排序方式');
    expect(trigger.getAttribute('role')).toBe('combobox');
    expect(trigger.getAttribute('aria-haspopup')).toBe('listbox');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.textContent).toContain('相关度');
    expect(h.target.querySelector('.search-sort-select .znote-select-value')?.textContent).toBe(
      '相关度',
    );
    const list = openSortList(h);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(trigger.getAttribute('aria-controls')).toBe(list.id);
    expect(
      Array.from(list.querySelectorAll<HTMLElement>('[role="option"]')).map((option) => [
        option.dataset.value,
        option.textContent,
      ]),
    ).toEqual([
      ['relevance', '相关度'],
      ['updated', '最近更新'],
      ['created', '最近创建'],
    ]);
    // Close again so the rest of the test sees the resting state.
    flushSync(() => trigger.click());
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    const chips = Array.from(h.target.querySelectorAll<HTMLButtonElement>('.search-field-chip'));
    expect(chips.map((chip) => [chip.dataset.field, chip.textContent, chip.getAttribute('aria-pressed')])).toEqual([
      ['body', '正文', 'true'],
      ['title', '标题', 'true'],
      ['tag', '标签', 'true'],
      ['attachment', '附件', 'true'],
    ]);
    expect(chips[0].closest('[role="group"]')?.getAttribute('aria-label')).toBe('匹配模式');

    // The hand-written syntax hint stays visible (as a quiet line in the bar)
    // and the query text itself is never rewritten by the controls.
    expect(h.target.querySelector('.search-controls .search-syntax')?.textContent).toContain('tag:工作');

    await searchFor(h, 'tag:工作 你好');
    expect(searchCalls(h)).toHaveLength(1);
    expect(searchCalls(h)[0]).toEqual([
      '/vault.db',
      'tag:工作 你好',
      50,
      null,
      { sort: 'relevance', fields: ['body', 'title', 'tag', 'attachment'] },
    ]);
  });

  it('re-queries immediately when the sort changes', async () => {
    const h = mount();
    await searchFor(h, '你好');
    expect(searchCalls(h)).toHaveLength(1);

    chooseSort(h, 'updated');
    await vi.waitFor(() => expect(searchCalls(h)).toHaveLength(2));
    expect(searchCalls(h)[1]).toEqual([
      '/vault.db',
      '你好',
      50,
      null,
      { sort: 'updated', fields: ['body', 'title', 'tag', 'attachment'] },
    ]);
    expect(h.target.querySelector('.search-sort-select .znote-select-value')?.textContent).toBe(
      '最近更新',
    );

    chooseSort(h, 'created');
    await vi.waitFor(() => expect(searchCalls(h)).toHaveLength(3));
    expect((searchCalls(h)[2] as unknown[])[4]).toEqual({
      sort: 'created',
      fields: ['body', 'title', 'tag', 'attachment'],
    });
    // The query text is untouched by option changes.
    expect(h.target.querySelector<HTMLInputElement>('.search-panel input')!.value).toBe('你好');
  });

  it('toggles match-mode chips (multi-select) and re-queries with the selected fields in display order', async () => {
    const h = mount();
    await searchFor(h, '你好');
    const chip = (field: string) =>
      h.target.querySelector<HTMLButtonElement>(`.search-field-chip[data-field="${field}"]`)!;

    // Turn 标签 off: remaining fields keep their display order.
    flushSync(() => chip('tag').click());
    expect(chip('tag').getAttribute('aria-pressed')).toBe('false');
    expect(chip('tag').classList.contains('active')).toBe(false);
    await vi.waitFor(() => expect(searchCalls(h)).toHaveLength(2));
    expect((searchCalls(h)[1] as unknown[])[4]).toEqual({
      sort: 'relevance',
      fields: ['body', 'title', 'attachment'],
    });

    // Turn 标题 off too.
    flushSync(() => chip('title').click());
    await vi.waitFor(() => expect(searchCalls(h)).toHaveLength(3));
    expect((searchCalls(h)[2] as unknown[])[4]).toEqual({
      sort: 'relevance',
      fields: ['body', 'attachment'],
    });

    // Turn 标签 back on: it slots back between 正文 and 附件 (标题 stays off).
    flushSync(() => chip('tag').click());
    await vi.waitFor(() => expect(searchCalls(h)).toHaveLength(4));
    expect((searchCalls(h)[3] as unknown[])[4]).toEqual({
      sort: 'relevance',
      fields: ['body', 'tag', 'attachment'],
    });
  });

  it('keeps the last selected match mode on: an empty selection is impossible', async () => {
    const h = mount();
    await searchFor(h, '你好');
    const chip = (field: string) =>
      h.target.querySelector<HTMLButtonElement>(`.search-field-chip[data-field="${field}"]`)!;

    let expectedCalls = 1;
    for (const field of ['tag', 'attachment', 'title']) {
      flushSync(() => chip(field).click());
      expectedCalls += 1;
      await vi.waitFor(() => expect(searchCalls(h)).toHaveLength(expectedCalls));
    }
    const lastCall = searchCalls(h)[expectedCalls - 1] as unknown[];
    expect(lastCall[4]).toEqual({ sort: 'relevance', fields: ['body'] });

    // Clicking the only remaining chip does nothing: it stays pressed and no
    // new query is issued.
    flushSync(() => chip('body').click());
    expect(chip('body').getAttribute('aria-pressed')).toBe('true');
    expect(chip('body').classList.contains('active')).toBe(true);
    expect(searchCalls(h)).toHaveLength(expectedCalls);
  });

  it('does not query when options change with an empty query, and keeps options across re-queries', async () => {
    const h = mount();
    chooseSort(h, 'updated');
    const chipTag = h.target.querySelector<HTMLButtonElement>('.search-field-chip[data-field="tag"]')!;
    flushSync(() => chipTag.click());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(searchCalls(h)).toHaveLength(0);

    await searchFor(h, '你好');
    await vi.waitFor(() => expect(searchCalls(h)).toHaveLength(1));
    expect(searchCalls(h)[0]).toEqual([
      '/vault.db',
      '你好',
      50,
      null,
      { sort: 'updated', fields: ['body', 'title', 'attachment'] },
    ]);
    expect(h.target.querySelector('.search-sort-select .znote-select-value')?.textContent).toBe(
      '最近更新',
    );
    expect(chipTag.getAttribute('aria-pressed')).toBe('false');
  });
});
