/**
 * Splits very long textblocks (paragraphs, headings, code blocks) into many
 * inline `<span>` chunks via ProseMirror inline decorations.
 *
 * Chromium re-lays out an entire single-text-node paragraph/code block on
 * every edit (~50–100 ms for a 100k-character block). Once the text lives in
 * many inline boxes, an edit only invalidates the edited box's inline segment
 * and layout drops to ~1–3 ms while the visual wrapping/line breaks are
 * unchanged. The ProseMirror model stays a single textblock: positions,
 * selection, copy, undo, search and Markdown save are untouched.
 */
import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';

export const LONG_TEXT_CHUNK_THRESHOLD = 3_000;
export const LONG_TEXT_CHUNK_SIZE = 1_200;
export const LONG_TEXT_CHUNK_CLASS = 'znote-text-chunk';

interface ChunkState {
  decos: DecorationSet;
  docSize: number;
}

const BREAK_CHARS = new Set([
  ' ', '\n', '\t', '，', '。', '、', '；', ',', '.', ';', ':', '）', ')', '】', ']', '}', '>',
]);

function chunkRanges(text: string): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  let from = 0;
  while (from < text.length) {
    let to = Math.min(text.length, from + LONG_TEXT_CHUNK_SIZE);
    if (to < text.length) {
      for (let i = to - 1; i >= Math.max(from, to - 200); i -= 1) {
        if (BREAK_CHARS.has(text[i])) {
          to = i + 1;
          break;
        }
      }
    }
    if (to <= from) to = Math.min(text.length, from + LONG_TEXT_CHUNK_SIZE);
    ranges.push({ from, to });
    from = to;
  }
  return ranges;
}

function buildChunkDecorations(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (node.content.size <= LONG_TEXT_CHUNK_THRESHOLD) return false;
    // Inline atoms (attachments, math, images) make text offsets differ from
    // document positions; leave those blocks to the normal renderer.
    let hasAtom = false;
    node.forEach((child) => {
      if (!child.isText) hasAtom = true;
    });
    if (hasAtom) return false;
    const text = node.textContent;
    const base = pos + 1;
    for (const range of chunkRanges(text)) {
      if (range.to > range.from) {
        decorations.push(
          Decoration.inline(base + range.from, base + range.to, {
            class: LONG_TEXT_CHUNK_CLASS,
          }),
        );
      }
    }
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

export const longTextChunksKey = new PluginKey<ChunkState>('znotesLongTextChunks');

export const longTextChunksPlugin = new Plugin<ChunkState>({
  key: longTextChunksKey,
  state: {
    init(_config, state): ChunkState {
      return { decos: buildChunkDecorations(state.doc), docSize: state.doc.content.size };
    },
    apply(tr: Transaction, previous: ChunkState): ChunkState {
      if (!tr.docChanged) return previous;
      const docSize = tr.doc.content.size;
      const hadChunks = previous.decos.find().length > 0;
      // Rebuild only when huge blocks first appear/disappear or a large paste
      // / delete changes the document size; ordinary typing maps the existing
      // chunk spans (O(chunks)) so the edited span's DOM stays in place.
      if (!hadChunks || Math.abs(docSize - previous.docSize) > LONG_TEXT_CHUNK_THRESHOLD / 2) {
        return { decos: buildChunkDecorations(tr.doc), docSize };
      }
      const mapped = previous.decos.map(tr.mapping, tr.doc);
      if (mapped.find().length === 0) {
        return { decos: buildChunkDecorations(tr.doc), docSize };
      }
      return { decos: mapped, docSize };
    },
  },
  props: {
    decorations(state) {
      return longTextChunksKey.getState(state)?.decos ?? null;
    },
  },
});
