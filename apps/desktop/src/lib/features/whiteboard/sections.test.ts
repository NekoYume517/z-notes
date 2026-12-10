// Unit tests for the section parser (N35 rework). The anchor strings here are a
// cross-language contract: the core `sections_of` tests assert the SAME values,
// so a drift on either side fails a test.

import { describe, expect, it } from 'vitest';
import { BODY_ANCHOR, sectionsOf } from './sections';

describe('sectionsOf', () => {
  it('has no heading -> one body section', () => {
    const sections = sectionsOf('只有正文\n第二行');
    expect(sections).toEqual([
      { anchor: BODY_ANCHOR, level: 0, title: '正文', text: '只有正文\n第二行' },
    ]);
    expect(BODY_ANCHOR).toBe('section:body#0');
  });

  it('tracks multiple levels and heading paths', () => {
    const md = '# 工作\n任务一\n## 子项\n细节\n# 生活\n休息';
    const sections = sectionsOf(md);
    expect(sections.map((section) => section.anchor)).toEqual([
      'section:1:工作#0',
      'section:1:工作\u001f2:子项#0',
      'section:1:生活#0',
    ]);
    expect(sections.map((section) => section.text)).toEqual(['任务一', '细节', '休息']);
    expect(sections.map((section) => section.level)).toEqual([1, 2, 1]);
  });

  it('disambiguates repeated headings by occurrence', () => {
    const sections = sectionsOf('# 笔记\nA\n# 笔记\nB');
    expect(sections.map((section) => section.anchor)).toEqual([
      'section:1:笔记#0',
      'section:1:笔记#1',
    ]);
    expect(sections.map((section) => section.text)).toEqual(['A', 'B']);
  });

  it('handles Chinese headings', () => {
    const sections = sectionsOf('## 项目计划\n内容');
    expect(sections[0].anchor).toBe('section:2:项目计划#0');
    expect(sections[0].title).toBe('项目计划');
  });

  it('keeps an empty heading section', () => {
    const sections = sectionsOf('# 空');
    expect(sections).toHaveLength(1);
    expect(sections[0]).toEqual({
      anchor: 'section:1:空#0',
      level: 1,
      title: '空',
      text: '',
    });
  });

  it('emits a leading body section before the first heading', () => {
    const sections = sectionsOf('引言\n# 标题\n内容');
    expect(sections[0]).toMatchObject({ anchor: BODY_ANCHOR, text: '引言' });
    expect(sections[1]).toMatchObject({ anchor: 'section:1:标题#0', text: '内容' });
  });

  it('skips a leading frontmatter block', () => {
    const sections = sectionsOf('---\ntitle: x\n---\n# 标题\n内容');
    expect(sections).toHaveLength(1);
    expect(sections[0].anchor).toBe('section:1:标题#0');
  });
});
