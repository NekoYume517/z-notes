import { describe, expect, it } from 'vitest';
import { EditorState } from 'prosemirror-state';
import {
  LONG_TEXT_CHUNK_CLASS,
  LONG_TEXT_CHUNK_SIZE,
  LONG_TEXT_CHUNK_THRESHOLD,
  longTextChunksKey,
  longTextChunksPlugin,
} from './longTextChunks';
import { editorSchema } from './schema';

function paragraphWith(text: string) {
  return editorSchema.nodes.paragraph.create(null, editorSchema.text(text));
}

function stateFor(doc = editorSchema.nodes.doc.create(null, [paragraphWith('short')])) {
  return EditorState.create({ schema: editorSchema, doc, plugins: [longTextChunksPlugin] });
}

function chunkDecorations(state: EditorState) {
  return longTextChunksKey.getState(state)!.decos.find();
}

describe('long text chunk decorations', () => {
  it('splits a huge paragraph and huge code block into inline chunk spans', () => {
    const longText = '这是一段很长的正文。'.repeat(500);
    const longCode = 'const value = compute(123);\n'.repeat(300);
    const doc = editorSchema.nodes.doc.create(null, [
      paragraphWith(longText),
      editorSchema.nodes.code_block.create({ params: 'js' }, editorSchema.text(longCode)),
      paragraphWith('short'),
    ]);
    const state = stateFor(doc);
    const decos = chunkDecorations(state);
    expect(decos.length).toBeGreaterThan(8);
    expect(
      decos.every(
        (d) =>
          (d as unknown as { type: { attrs: Record<string, unknown> } }).type.attrs.class ===
          LONG_TEXT_CHUNK_CLASS,
      ),
    ).toBe(true);
    const firstChunk = decos[0];
    expect(firstChunk.from).toBe(1);
    expect(firstChunk.to - firstChunk.from).toBeLessThanOrEqual(LONG_TEXT_CHUNK_SIZE);
    expect(decos.length).toBeLessThan(100);
  });

  it('leaves normal-length blocks untouched and only chunks above the threshold', () => {
    const below = 'a'.repeat(LONG_TEXT_CHUNK_THRESHOLD);
    const above = 'a'.repeat(LONG_TEXT_CHUNK_THRESHOLD + 1);
    expect(chunkDecorations(stateFor(editorSchema.nodes.doc.create(null, [paragraphWith(below)])))).toHaveLength(0);
    expect(
      chunkDecorations(stateFor(editorSchema.nodes.doc.create(null, [paragraphWith(above)]))).length,
    ).toBeGreaterThan(2);
  });

  it('maps existing chunk spans across small edits instead of rebuilding the DOM', () => {
    const text = 'word '.repeat(2000);
    const doc = editorSchema.nodes.doc.create(null, [paragraphWith(text)]);
    const state = stateFor(doc);
    const before = chunkDecorations(state);
    const lastBefore = before[before.length - 1];
    const next = state.apply(state.tr.insertText('X', 1));
    const after = chunkDecorations(next);
    expect(after.length).toBe(before.length);
    expect(after[0].from).toBe(2);
    expect(after[after.length - 1].to).toBe(lastBefore.to + 1);
  });

  it('skips textblocks containing inline atoms (positions are not pure text offsets)', () => {
    const math = editorSchema.nodes.math_inline.create({ source: 'x^2' });
    const huge = 'a'.repeat(LONG_TEXT_CHUNK_THRESHOLD + 500);
    const p = editorSchema.nodes.paragraph.create(null, [math, editorSchema.text(huge)]);
    const doc = editorSchema.nodes.doc.create(null, [p]);
    expect(chunkDecorations(stateFor(doc))).toHaveLength(0);
  });
});
