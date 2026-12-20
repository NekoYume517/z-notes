import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView } from 'prosemirror-view';
import { blankClickBlock, topLevelBlockRects } from './editorViewOps';
import { editorSchema } from './schema';

function paragraph(text: string): PMNode {
  return editorSchema.node('paragraph', null, editorSchema.text(text));
}

describe('topLevelBlockRects with lazy blocks', () => {
  it('reads only rendered top-level DOM children and skips lazy-off blocks without touching them', () => {
    const doc = editorSchema.node('doc', null, [paragraph('one'), paragraph('two'), paragraph('three')]);
    const first = document.createElement('p');
    first.className = 'znote-lazy-off';
    let firstRectReads = 0;
    first.getBoundingClientRect = () => {
      firstRectReads += 1;
      return new DOMRect(0, 0, 100, 20);
    };
    const second = document.createElement('p');
    second.getBoundingClientRect = () => new DOMRect(100, 200, 500, 30);
    const third = document.createElement('p');
    third.getBoundingClientRect = () => new DOMRect(100, 242, 500, 30);
    const dom = document.createElement('div');
    dom.append(first, second, third);
    let nodeDomCalls = 0;
    const view = {
      state: { doc },
      dom,
      nodeDOM: () => {
        nodeDomCalls += 1;
        return null;
      },
    } as unknown as EditorView;

    const rects = topLevelBlockRects(view);
    expect(nodeDomCalls).toBe(0);
    expect(firstRectReads).toBe(0);
    expect(rects).toHaveLength(2);
    expect(rects[0].pos).toBe(doc.child(0).nodeSize);
    expect(rects[0].top).toBe(200);
    expect(rects[1].pos).toBe(doc.child(0).nodeSize + doc.child(1).nodeSize);
    // Blank-area hit testing still works on the rendered subset.
    const hit = blankClickBlock(rects, { x: 300, y: 234 });
    expect(hit).not.toBeNull();
    expect(hit!.pos).toBe(rects[0].pos);
    expect(hit!.where).toBe('end');
  });
});
