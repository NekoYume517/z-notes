import { describe, expect, it } from 'vitest';
import { editorSchema } from './schema';
import { estimateBlockHeight, lazyBlocksKey, lazyBlocksPlugin } from './lazyBlocks';
import { EditorState } from 'prosemirror-state';

function paragraph(text: string) {
  return editorSchema.nodes.paragraph.create(null, text ? editorSchema.text(text) : []);
}

describe('lazy block height estimates', () => {
  it('keeps deterministic per-type estimates and grows with content length', () => {
    const short = estimateBlockHeight(paragraph('短段落'));
    const long = estimateBlockHeight(paragraph('长段落'.repeat(80)));
    expect(short).toBeGreaterThanOrEqual(27);
    expect(long).toBeGreaterThan(short * 3);
    expect(estimateBlockHeight(editorSchema.nodes.hr.create())).toBe(13);
    expect(estimateBlockHeight(editorSchema.nodes.heading.create({ level: 1 }, editorSchema.text('标题'))))
      .toBeGreaterThan(
        estimateBlockHeight(editorSchema.nodes.heading.create({ level: 3 }, editorSchema.text('标题'))),
      );
    const code = editorSchema.nodes.code_block.create(
      { params: 'ts' },
      editorSchema.text('const a = 1;\nconst b = 2;\nconst c = 3;'),
    );
    expect(estimateBlockHeight(code)).toBeGreaterThan(80);
    const list = editorSchema.nodes.bullet_list.create(null, [
      editorSchema.nodes.list_item.create(null, [paragraph('一'), paragraph('二'), paragraph('三')]),
    ]);
    expect(estimateBlockHeight(list)).toBeGreaterThan(80);
  });

  it('registers the ProseMirror viewport-window plugin without touching the model', () => {
    const state = EditorState.create({
      schema: editorSchema,
      doc: editorSchema.nodes.doc.create(null, [paragraph('hello')]),
      plugins: [lazyBlocksPlugin],
    });
    expect(state.plugins).toContain(lazyBlocksPlugin);
    expect(lazyBlocksKey).toBeDefined();
    expect(state.doc.textContent).toBe('hello');
  });
});
