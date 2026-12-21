import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from './schema';
import { blockHeadingRef, buildBlockEmbed, buildBlockLink } from './blockRef';
import { nodeBlockAnchor } from './blockAnchor';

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

  it('links other blocks with a locatable block anchor (hash or explicit ^id)', () => {
    const body = paragraph('正文');
    const anchor = nodeBlockAnchor(body);
    expect(anchor).toMatch(/^b-[0-9a-f]{8}$/);
    expect(buildBlockLink('项目计划', body)).toBe(`[[项目计划#^${anchor}]]`);
    expect(buildBlockEmbed('项目计划', body)).toBe(`![[项目计划#^${anchor}]]`);
    // The same content always yields the same anchor.
    expect(nodeBlockAnchor(paragraph('  正文  '))).toBe(anchor);
    // A document-aware anchor (duplicate suffix) overrides the base hash.
    expect(buildBlockLink('项目计划', body, 'b-12345678-2')).toBe('[[项目计划#^b-12345678-2]]');
    // Explicit trailing ^id markers win over the content hash.
    expect(buildBlockLink('项目计划', paragraph('一段话 ^my-block'))).toBe(
      '[[项目计划#^my-block]]',
    );
  });

  it('falls back to the note-level link for missing or empty blocks', () => {
    expect(buildBlockLink('项目计划', paragraph('   '))).toBe('[[项目计划]]');
    expect(buildBlockEmbed('项目计划', paragraph(''))).toBe('![[项目计划]]');
    expect(buildBlockLink('项目计划', null)).toBe('[[项目计划]]');
  });

  it('sanitizes note titles and falls back when the title is empty', () => {
    expect(buildBlockLink('  A | B ', paragraph('x'))).toMatch(/^\[\[A B#\^b-[0-9a-f]{8}\]\]$/);
    expect(buildBlockEmbed('', paragraph('x'))).toMatch(/^!\[\[未命名#\^b-[0-9a-f]{8}\]\]$/);
    expect(buildBlockLink('多行\n标题', null)).toBe('[[多行 标题]]');
  });
});
