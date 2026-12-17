// @vitest-environment jsdom
// jsdom lacks Range client rects, which ProseMirror queries while syncing DOM
// selection (same shim as linkPlugin.test.ts).
const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () => [] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
}

import { afterEach, describe, expect, it, vi } from 'vitest';

import Editor from './Editor';
import { editorSchema } from './schema';
import { mount, unmount } from './testEditor';
import type { WikiEmbedResolution } from './wikiEmbed';

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()?.();
});

describe('Editor wiki embed wiring', () => {
  it('renders embed atoms through the injected resolver and opens notes on click', async () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [
        editorSchema.text('前文 '),
        editorSchema.node('wiki_embed', { raw: '![[目标#小节]]' }),
        editorSchema.text(' 后文'),
      ]),
    ]);
    const resolveWikiEmbed = vi.fn(
      async (): Promise<WikiEmbedResolution> => ({
        kind: 'note',
        target: '目标',
        title: '目标笔记',
        note_id: 12,
        heading: '小节',
        block: null,
        excerpt: '嵌入的内容预览',
        updated_at: null,
        attachment: null,
      }),
    );
    const onopenlink = vi.fn();
    const instance = mount(Editor as never, {
      target,
      props: {
        initialDoc: doc,
        resolveWikiEmbed,
        onopenlink,
      } as never,
    });
    cleanup.push(() => {
      unmount(instance);
      target.remove();
    });

    await vi.waitFor(
      () => {
        expect(target.querySelector('.znote-wiki-embed-excerpt')?.textContent).toBe(
          '嵌入的内容预览',
        );
      },
      { timeout: 3000 },
    );
    expect(resolveWikiEmbed).toHaveBeenCalledWith('![[目标#小节]]');
    const card = target.querySelector<HTMLElement>('.znote-wiki-embed-card')!;
    card.click();
    expect(onopenlink).toHaveBeenCalledWith(12, { heading: '小节', block: null });
  });
});
