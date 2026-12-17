import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from './schema';
import { blockHeadingRef, buildBlockEmbed, buildBlockLink } from './blockRef';

function heading(text: string, level = 2): PMNode {
  return editorSchema.node('heading', { level }, text ? [editorSchema.text(text)] : []);
}

function paragraph(text: string): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

describe('block reference builders', () => {
  it('builds heading links and embeds with sanitized heading text', () => {
    expect(buildBlockLink('项目计划', heading('  阶段 一 | 目标#A  '))).toBe(
      '[[项目计划#阶段 一 目标 A]]',
    );
    expect(buildBlockEmbed('项目计划', heading('阶段一', 3))).toBe('![[项目计划#阶段一]]');
    expect(blockHeadingRef(heading('   '))).toBeNull();
  });

  it('falls back to the note-level link for non-heading blocks', () => {
    expect(buildBlockLink('项目计划', paragraph('正文'))).toBe('[[项目计划]]');
    expect(buildBlockEmbed('项目计划', paragraph('正文'))).toBe('![[项目计划]]');
    expect(buildBlockLink('项目计划', null)).toBe('[[项目计划]]');
  });

  it('sanitizes note titles and falls back when the title is empty', () => {
    expect(buildBlockLink('  A | B ', paragraph('x'))).toBe('[[A B]]');
    expect(buildBlockEmbed('', paragraph('x'))).toBe('![[未命名]]');
    expect(buildBlockLink('多行\n标题', null)).toBe('[[多行 标题]]');
  });
});
