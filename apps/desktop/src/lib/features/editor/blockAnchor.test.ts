import { describe, expect, it } from 'vitest';

import { editorSchema } from './schema';
import {
  blockAnchorAt,
  explicitBlockIdFromText,
  findBlockByAnchor,
  hashBlockAnchorText,
  normalizeBlockAnchorText,
  topLevelAnchors,
} from './blockAnchor';

function docFrom(...blocks: ReturnType<typeof editorSchema.node>[]) {
  return editorSchema.node('doc', null, blocks);
}

function p(text: string) {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

function h(level: number, text: string) {
  return editorSchema.node('heading', { level }, text ? [editorSchema.text(text)] : []);
}

describe('block anchors', () => {
  it('normalises whitespace and hashes CJK and latin deterministically', () => {
    expect(normalizeBlockAnchorText('  你好\n  世界  ')).toBe('你好 世界');
    const a = hashBlockAnchorText('你好 世界');
    expect(a).toMatch(/^[0-9a-f]{8}$/);
    expect(hashBlockAnchorText('你好 世界')).toBe(a);
    expect(hashBlockAnchorText('hello')).not.toBe(hashBlockAnchorText('你好 世界'));
  });

  it('reads explicit trailing ^block-id markers with the same rules as embeds', () => {
    expect(explicitBlockIdFromText('一段话 ^abc')).toBe('abc');
    expect(explicitBlockIdFromText('^solo')).toBe('solo');
    expect(explicitBlockIdFromText('没有空格^abc')).toBeNull();
    expect(explicitBlockIdFromText('普通段落')).toBeNull();
    expect(explicitBlockIdFromText('  ')).toBeNull();
  });

  it('assigns stable anchors and disambiguates duplicate blocks in order', () => {
    const doc = docFrom(h(1, '标题'), p('重复内容'), p('重复内容'), p('结尾 ^tail'));
    const anchors = topLevelAnchors(doc);
    expect(anchors).toHaveLength(4);
    expect(anchors[0].anchor).toMatch(/^b-[0-9a-f]{8}$/);
    expect(anchors[1].anchor).toMatch(/^b-[0-9a-f]{8}$/);
    expect(anchors[2].anchor).toBe(`${anchors[1].anchor}-2`);
    expect(anchors[3].anchor).toBe('tail');
  });

  it('locates the block for a copied anchor and ignores the marker text', () => {
    const doc = docFrom(h(1, '标题'), p('第一段'), p('要点内容 ^point-a'), p('第一段'));
    const anchors = topLevelAnchors(doc);
    const point = findBlockByAnchor(doc, 'point-a');
    expect(point?.pos).toBe(anchors[2].pos);
    expect(findBlockByAnchor(doc, anchors[1].anchor!)?.pos).toBe(anchors[1].pos);
    expect(findBlockByAnchor(doc, anchors[3].anchor!)?.pos).toBe(anchors[3].pos);
    expect(findBlockByAnchor(doc, '^point-a')?.pos).toBe(anchors[2].pos);
    expect(findBlockByAnchor(doc, 'b-00000000')).toBeNull();
    expect(blockAnchorAt(doc, anchors[2].pos)).toBe('point-a');
  });

  it('leaves empty blocks unanchored so they fall back to note-level links', () => {
    const doc = docFrom(p('内容'), p(''));
    const anchors = topLevelAnchors(doc);
    expect(anchors[0].anchor).toMatch(/^b-/);
    expect(anchors[1].anchor).toBeNull();
  });
});
