import { createRoot } from 'react-dom/client';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import BacklinksPanel from './BacklinksPanel';
import type { LinksApi } from './linksApi';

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

function fakeApi(overrides: Partial<LinksApi> = {}): LinksApi {
  return {
    listBacklinks: vi.fn(async () => []),
    listUnresolvedLinks: vi.fn(async () => []),
    listOutlinks: vi.fn(async () => []),
    listUnlinkedMentions: vi.fn(async () => []),
    completeLinks: vi.fn(async () => []),
    retargetLinks: vi.fn(async () => 0),
    notePreview: vi.fn(async (_dbPath: string, id: number) => ({ id, title: '预览', excerpt: '正文' })),
    ...overrides,
  };
}

function backlinkRow(
  noteId: number,
  title: string,
  target: string,
  extra: {
    block_uid?: string;
    snippet?: string;
    heading?: string | null;
    heading_level?: number | null;
    block_id?: string | null;
  } = {},
) {
  return {
    note_id: noteId,
    note_title: title,
    target,
    block_uid: extra.block_uid ?? 'b1',
    snippet: extra.snippet ?? '',
    heading: extra.heading ?? null,
    heading_level: extra.heading_level ?? null,
    block_id: extra.block_id ?? null,
  };
}

async function mountPanel(
  api: LinksApi,
  options: { noteId?: number | null; onopen?: (id: number) => void } = {},
): Promise<Harness> {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() =>
    instance.render(
      createElement(BacklinksPanel, {
        dbPath: '/vault.db',
        noteId: options.noteId === undefined ? 5 : options.noteId,
        api,
        onopen: options.onopen,
      }),
    ),
  );
  const harness = {
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function section(target: HTMLElement, label: string): HTMLElement {
  const found = target.querySelector<HTMLElement>(`section[aria-label="${label}"]`);
  if (!found) throw new Error(`missing section ${label}`);
  return found;
}

describe('BacklinksPanel links report', () => {
  it('renders 入链 / 出链 / 未解析链接 / 未链接提及 with counts', async () => {
    const api = fakeApi({
      listBacklinks: vi.fn(async () => [
        backlinkRow(1, '来源甲', '当前笔记', { snippet: '开头提到 当前笔记' }),
        backlinkRow(1, '来源甲', '当前笔记#小节', {
          snippet: '小节里提到 当前笔记',
          heading: '小节',
          heading_level: 2,
        }),
        backlinkRow(2, '来源乙', '当前笔记', {
          snippet: '带块标记的一段',
          block_id: 'blk-1',
        }),
      ]),
      listUnresolvedLinks: vi.fn(async () => [
        { target: '未创建', block_uid: 'b1' },
        { target: '未创建', block_uid: 'b2' },
      ]),
      listOutlinks: vi.fn(async () => [
        { target: '计划', note_id: 9, note_title: '项目计划', block_uid: 'b3' },
        { target: '项目计划', note_id: 9, note_title: '项目计划', block_uid: 'b4' },
        { target: '未创建', note_id: null, note_title: null, block_uid: 'b1' },
      ]),
      listUnlinkedMentions: vi.fn(async () => [
        { note_id: 11, note_title: '周记', snippet: '今天讨论了 当前笔记 的进度' },
      ]),
    });
    const h = await mountPanel(api);

    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.backlinks-section').length).toBe(4);
      expect(h.target.querySelector('.backlinks-counts')?.textContent).toContain('入链 3');
      expect(h.target.querySelector('.backlinks-counts')?.textContent).toContain('出链 3');
    });

    expect(api.listOutlinks).toHaveBeenCalledWith('/vault.db', 5);
    expect(api.listUnlinkedMentions).toHaveBeenCalledWith('/vault.db', 5);

    // Header shows incoming / outgoing counts: 2 source notes in, 2 distinct
    // targets out (计划/项目计划 -> one note group, plus 未创建).
    expect(h.target.querySelector('.backlinks-counts')?.textContent).toContain('入链 3');
    expect(h.target.querySelector('.backlinks-counts')?.textContent).toContain('出链 3');

    const incoming = section(h.target, '入链');
    expect(incoming.textContent).toContain('来源甲');
    expect(incoming.textContent).toContain('来源乙');
    expect(incoming.textContent).toContain('开头提到 当前笔记');
    expect(incoming.textContent).toContain('带块标记的一段');
    const headingTag = incoming.querySelector('.backlinks-heading-tag');
    expect(headingTag?.textContent).toBe('#小节');
    expect(headingTag?.getAttribute('data-level')).toBe('2');
    expect(incoming.querySelectorAll('button.backlinks-copy')).toHaveLength(0);

    const outgoing = section(h.target, '出链');
    expect(outgoing.textContent).toContain('项目计划');
    expect(outgoing.textContent).toContain('计划, 项目计划');

    const unresolved = section(h.target, '未解析链接');
    expect(unresolved.querySelectorAll('li')).toHaveLength(1);
    expect(unresolved.textContent).toContain('未创建');

    const mentions = section(h.target, '未链接提及');
    expect(mentions.textContent).toContain('周记');
    expect(mentions.textContent).toContain('今天讨论了 当前笔记 的进度');
  });

  it('opens backlinks, outlinks and unlinked mentions through onopen', async () => {
    const api = fakeApi({
      listBacklinks: vi.fn(async () => [
        backlinkRow(1, '来源甲', '当前笔记', { heading: '小节', heading_level: 2, snippet: '见 当前笔记' }),
      ]),
      listOutlinks: vi.fn(async () => [
        { target: '计划', note_id: 9, note_title: '项目计划', block_uid: 'b3' },
      ]),
      listUnlinkedMentions: vi.fn(async () => [
        { note_id: 11, note_title: '周记', snippet: '提到 当前笔记' },
      ]),
    });
    const onopen = vi.fn();
    const h = await mountPanel(api, { onopen });
    await vi.waitFor(() => {
      expect(h.target.querySelectorAll('.backlinks-section').length).toBe(4);
      expect(section(h.target, '出链').textContent).toContain('项目计划');
    });

    const clickButton = (container: HTMLElement, text: string): void => {
      const button = Array.from(container.querySelectorAll('button')).find((el) =>
        el.textContent?.includes(text),
      );
      if (!button) throw new Error(`no button containing ${text}`);
      flushSync(() => button.click());
    };

    clickButton(section(h.target, '入链'), '来源甲');
    clickButton(section(h.target, '出链'), '项目计划');
    clickButton(section(h.target, '未链接提及'), '周记');
    expect(onopen.mock.calls.map(([id]) => id)).toEqual([1, 9, 11]);
    expect(onopen.mock.calls[0][1]).toEqual({
      heading: '小节',
      snippet: '见 当前笔记',
    });
    expect(onopen.mock.calls[1][1]).toEqual({});
  });

  it('shows empty states and tolerates APIs without the optional methods', async () => {
    const api = fakeApi({
      listOutlinks: undefined,
      listUnlinkedMentions: undefined,
    });
    const h = await mountPanel(api);

    await vi.waitFor(() => {
      expect(api.listBacklinks).toHaveBeenCalled();
      expect(h.target.querySelectorAll('.backlinks-section').length).toBe(4);
    });
    expect(section(h.target, '入链').textContent).toContain('还没有笔记链接到这里');
    expect(section(h.target, '出链').textContent).toContain('还没有引用其他笔记');
    expect(section(h.target, '未解析链接').textContent).toContain('没有未解析的链接');
    expect(section(h.target, '未链接提及').textContent).toContain('没有未链接的提及');
    expect(h.target.querySelector('.backlinks-counts')?.textContent).toContain('入链 0');
    expect(h.target.querySelector('.backlinks-counts')?.textContent).toContain('出链 0');
  });

  it('asks for a note when none is selected', async () => {
    const api = fakeApi();
    const h = await mountPanel(api, { noteId: null });
    await vi.waitFor(() => {
      expect(h.target.textContent).toContain('选择一条笔记查看链接');
    });
    expect(api.listBacklinks).not.toHaveBeenCalled();
  });

  it('surfaces backend errors in the status line', async () => {
    const api = fakeApi({
      listBacklinks: vi.fn(async () => {
        throw new Error('数据库不可用');
      }),
    });
    const h = await mountPanel(api);
    await vi.waitFor(() => {
      expect(h.target.textContent).toContain('数据库不可用');
    });
  });
});
