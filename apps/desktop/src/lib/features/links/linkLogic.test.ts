// Unit tests for the wiki-link pure logic (N17): trigger detection,
// completion insertion, backlink grouping, alias display and excerpts.

import { describe, expect, it } from 'vitest';
import type { BacklinkDto, LinkCompletionDto, OutlinkDto } from '../../ipc/bindings';
import {
  applyCompletion,
  backlinkEntries,
  backlinkOpenTarget,
  countLabel,
  displayLinkText,
  excerpt,
  findLinkTrigger,
  findWikiLinks,
  groupBacklinks,
  groupOutlinks,
  outgoingLinkCount,
  outlinkGroupOpenTarget,
  outlinkOpenTarget,
  parseWikiLinkInner,
  rankCompletions,
  unresolvedSummary,
  unresolvedTargets,
} from './linkLogic';

function backlink(noteId: number, title: string, target: string): BacklinkDto {
  return {
    note_id: noteId,
    note_title: title,
    target,
    block_uid: 'b',
    snippet: '',
    heading: null,
    heading_level: null,
    block_id: null,
  };
}

describe('findLinkTrigger', () => {
  it('detects an open [[ fragment at the caret', () => {
    const text = '参见 [[项目';
    expect(findLinkTrigger(text, text.length)).toEqual({ start: 3, query: '项目' });
  });

  it('works inside an embed and with an empty query', () => {
    const text = '前文 ![[';
    expect(findLinkTrigger(text, text.length)).toEqual({ start: 4, query: '' });
  });

  it('ignores closed links, newlines and missing brackets', () => {
    const closed = '参见 [[项目]] 之后';
    expect(findLinkTrigger(closed, closed.length)).toBeNull();
    const nextLine = '[[项目\n普通文本';
    expect(findLinkTrigger(nextLine, nextLine.length)).toBeNull();
    expect(findLinkTrigger('没有链接', 4)).toBeNull();
  });
});

describe('applyCompletion', () => {
  it('replaces the open fragment and places the caret after it', () => {
    const text = '参见 [[项';
    const trigger = findLinkTrigger(text, text.length);
    const result = applyCompletion(text, text.length, trigger, '项目计划');
    expect(result.text).toBe('参见 [[项目计划]]');
    expect(result.caret).toBe(result.text.length);
  });

  it('keeps trailing text intact', () => {
    const text = '[[项]] 尾巴';
    // Caret right after "[[项" — a `]]` follows but is outside the caret.
    const trigger = findLinkTrigger(text, 3);
    const result = applyCompletion(text, 3, trigger, '项目');
    expect(result.text).toBe('[[项目]]]] 尾巴');
  });

  it('is a no-op without a trigger', () => {
    const text = '纯文本';
    expect(applyCompletion(text, text.length, null, '项目')).toEqual({
      text,
      caret: text.length,
    });
  });
});

describe('backlink panel helpers', () => {
  it('groups rows by source note and dedupes targets', () => {
    const groups = groupBacklinks([
      backlink(1, '来源甲', '目标'),
      backlink(1, '来源甲', '目标'),
      backlink(1, '来源甲', '别名目标'),
      backlink(2, '来源乙', '目标'),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual({
      noteId: 1,
      noteTitle: '来源甲',
      targets: ['目标', '别名目标'],
    });
    expect(groups[1].noteTitle).toBe('来源乙');
  });

  it('formats counts and unresolved summaries', () => {
    expect(countLabel(0)).toBe('0');
    expect(countLabel(7)).toBe('7');
    expect(countLabel(120)).toBe('99+');
    expect(unresolvedSummary([])).toBeNull();
    expect(
      unresolvedSummary([{ target: '尚未创建', block_uid: 'b1' }]),
    ).toBe('1 个未解析链接：尚未创建');
    expect(
      unresolvedSummary([
        { target: '甲', block_uid: 'b1' },
        { target: '乙', block_uid: 'b2' },
      ]),
    ).toBe('2 个未解析链接');
  });
});

describe('backlink context helpers', () => {
  it('maps backend rows to entries and prefers heading → block → snippet', () => {
    const entries = backlinkEntries([
      {
        note_id: 1,
        note_title: '来源',
        target: '目标',
        block_uid: 'u1',
        snippet: ' 见 目标 了解 ',
        heading: ' 小节 ',
        heading_level: 2,
        block_id: 'blk-1',
      },
      {
        note_id: 1,
        note_title: '来源',
        target: '目标',
        block_uid: 'u1',
        snippet: '',
        heading: '',
        heading_level: null,
        block_id: null,
      },
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      noteId: 1,
      noteTitle: '来源',
      target: '目标',
      blockUid: 'u1',
      snippet: '见 目标 了解',
      heading: '小节',
      headingLevel: 2,
      blockId: 'blk-1',
    });
    expect(backlinkOpenTarget(entries[0])).toEqual({
      heading: '小节',
      block: 'blk-1',
      snippet: '见 目标 了解',
    });
    expect(backlinkOpenTarget(entries[1])).toEqual({});
  });

  it('parses outlink targets into heading or block jumps', () => {
    expect(outlinkOpenTarget('目标#小节')).toEqual({ heading: '小节' });
    expect(outlinkOpenTarget('目标#^blk-1')).toEqual({ block: 'blk-1' });
    expect(outlinkOpenTarget('目标')).toEqual({});
    expect(outlinkGroupOpenTarget(['目标', '目标#^blk-1'])).toEqual({ block: 'blk-1' });
    expect(outlinkGroupOpenTarget(['目标', '另一个'])).toEqual({});
  });
});

describe('alias display and excerpts', () => {
  it('prefers the alias but falls back to the target', () => {
    expect(displayLinkText('原始标题', '显示名')).toBe('显示名');
    expect(displayLinkText('原始标题', '  ')).toBe('原始标题');
    expect(displayLinkText('原始标题', null)).toBe('原始标题');
  });

  it('collapses whitespace and truncates long text', () => {
    expect(excerpt('  第一行\n\n第二行  ')).toBe('第一行 第二行');
    const long = '字'.repeat(200);
    const short = excerpt(long, 20);
    expect(short.length).toBeLessThanOrEqual(20);
    expect(short.endsWith('…')).toBe(true);
  });
});

describe('rankCompletions', () => {
  it('orders exact, prefix and substring matches before fuzzy ones', () => {
    const items: LinkCompletionDto[] = [
      { note_id: 4, title: '年度项目总结' },
      { note_id: 1, title: '项目' },
      { note_id: 2, title: '项目计划' },
      { note_id: 3, title: '其他' },
    ];
    const ranked = rankCompletions(items, '项目');
    expect(ranked.map((item) => item.title)).toEqual([
      '项目',
      '项目计划',
      '年度项目总结',
      '其他',
    ]);
  });
});

describe('parseWikiLinkInner / findWikiLinks', () => {
  it('splits target, alias, heading and block anchors like the Rust parser', () => {
    expect(parseWikiLinkInner('项目计划')).toEqual({
      target: '项目计划',
      alias: null,
      heading: null,
      block: null,
    });
    expect(parseWikiLinkInner(' 项目计划 # 小节 | 别名 ')).toEqual({
      target: '项目计划',
      alias: ' 别名 ',
      heading: ' 小节 ',
      block: null,
    });
    expect(parseWikiLinkInner('项目计划#里程碑|显示名')).toEqual({
      target: '项目计划',
      alias: '显示名',
      heading: '里程碑',
      block: null,
    });
    expect(parseWikiLinkInner('项目计划#^block-7')).toEqual({
      target: '项目计划',
      alias: null,
      heading: null,
      block: 'block-7',
    });
    expect(parseWikiLinkInner('#只有标题')).toEqual({
      target: '',
      alias: null,
      heading: '只有标题',
      block: null,
    });
  });

  it('finds every single-line link token with offsets and embed flags', () => {
    const text = '前 [[A]] 中 ![[B|别名]] 与 [[C#小节]] 尾';
    const tokens = findWikiLinks(text);
    expect(tokens.map((token) => [token.target, token.embed, token.heading])).toEqual([
      ['A', false, null],
      ['B', true, null],
      ['C', false, '小节'],
    ]);
    expect(text.slice(tokens[0].start, tokens[0].end)).toBe('[[A]]');
    expect(tokens[1].alias).toBe('别名');
    expect(text.slice(tokens[1].start - 1, tokens[1].end)).toBe('![[B|别名]]');
  });

  it('rejects spans crossing a newline or containing nested brackets', () => {
    expect(findWikiLinks('前 [[未闭合')).toEqual([]);
    expect(findWikiLinks('[[跨\n行]]')).toEqual([]);
    expect(findWikiLinks('[[a [[b]]')).toEqual([
      expect.objectContaining({ inner: 'b', start: 4, end: 9 }),
    ]);
  });
});

describe('outlink grouping helpers', () => {
  function outlink(target: string, noteId: number | null, title: string | null): OutlinkDto {
    return { target, note_id: noteId, note_title: title, block_uid: 'b1' };
  }

  it('groups resolved targets by note and dedupes unresolved spellings', () => {
    const grouped = groupOutlinks([
      outlink('计划', 7, '项目计划'),
      outlink('不存在', null, null),
      outlink('项目计划', 7, '项目计划'),
      outlink('不存在', null, null),
      outlink('另一个未解析', null, null),
    ]);
    expect(grouped.resolved).toEqual([
      { noteId: 7, noteTitle: '项目计划', targets: ['计划', '项目计划'] },
    ]);
    expect(grouped.unresolved).toEqual(['不存在', '另一个未解析']);
    expect(outgoingLinkCount(grouped)).toBe(4);
  });

  it('dedupes unresolved-link rows by target', () => {
    expect(
      unresolvedTargets([
        { target: '甲', block_uid: 'a' },
        { target: '甲', block_uid: 'b' },
        { target: '乙', block_uid: 'c' },
      ]),
    ).toEqual(['甲', '乙']);
  });
});
