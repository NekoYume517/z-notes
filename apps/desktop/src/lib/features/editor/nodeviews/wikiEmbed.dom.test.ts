// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { editorSchema } from '../schema';
import type { WikiEmbedResolution } from '../wikiEmbed';
import { emitAttachmentsUpdated } from '../attachmentEvents';
import { createWikiEmbedNodeView } from './wikiEmbed';

function embedNode(raw: string) {
  return editorSchema.node('wiki_embed', { raw });
}

function noteResolution(overrides: Partial<WikiEmbedResolution> = {}): WikiEmbedResolution {
  return {
    kind: 'note',
    target: '目标笔记',
    title: '目标笔记',
    note_id: 7,
    heading: null,
    block: null,
    excerpt: '第一段内容',
    updated_at: '2026-12-18T00:00:00Z',
    attachment: null,
    ...overrides,
  };
}

function attachmentResolution(overrides: Partial<WikiEmbedResolution> = {}): WikiEmbedResolution {
  return {
    kind: 'attachment',
    target: 'photo.png',
    title: 'photo.png',
    note_id: null,
    heading: null,
    block: null,
    excerpt: '',
    updated_at: null,
    attachment: {
      href: 'assets/photo-1a2b3c4d.png',
      filename: 'photo-1a2b3c4d.png',
      mime: 'image/png',
      size: 2048,
      attachment_kind: 'image',
    },
    ...overrides,
  };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('wiki embed node view', () => {
  it('shows loading then a note card and opens the note with its heading', async () => {
    const resolveEmbed = vi.fn(async () =>
      noteResolution({ heading: '小节', excerpt: '小节内容' }),
    );
    const onOpenNote = vi.fn();
    const view = createWikiEmbedNodeView(
      embedNode('![[目标笔记#小节]]'),
      null,
      null,
      { resolveEmbed, onOpenNote },
    );
    document.body.appendChild(view.dom);
    expect(view.dom.querySelector('.znote-wiki-embed-loading')?.textContent).toContain(
      '正在加载嵌入内容',
    );
    await settle();
    expect(resolveEmbed).toHaveBeenCalledWith('![[目标笔记#小节]]');
    expect(view.dom.getAttribute('data-embed-kind')).toBe('note');
    expect(view.dom.querySelector('.znote-wiki-embed-title')?.textContent).toBe('目标笔记');
    expect(view.dom.querySelector('.znote-wiki-embed-anchor')?.textContent).toBe('#小节');
    expect(view.dom.querySelector('.znote-wiki-embed-excerpt')?.textContent).toBe('小节内容');

    (view.dom.querySelector('.znote-wiki-embed-card') as HTMLElement).click();
    expect(onOpenNote).toHaveBeenCalledWith(7, { heading: '小节', block: null });
    view.destroy?.();
  });

  it('renders attachment images through the asset resolver and opens on click', async () => {
    const openUrl = vi.fn();
    const view = createWikiEmbedNodeView(embedNode('![[photo.png]]'), null, null, {
      resolveEmbed: async () => attachmentResolution(),
      resolveAsset: (href) => `asset://vault/${href}`,
      openUrl,
    });
    document.body.appendChild(view.dom);
    await settle();
    const img = view.dom.querySelector<HTMLImageElement>('.znote-wiki-embed-image')!;
    expect(img).not.toBeNull();
    expect(img.getAttribute('src')).toBe('asset://vault/assets/photo-1a2b3c4d.png');
    expect(view.dom.getAttribute('data-embed-kind')).toBe('image');
    img.click();
    expect(openUrl).toHaveBeenCalledWith('asset://vault/assets/photo-1a2b3c4d.png');
    view.destroy?.();
  });

  it('retries an embedded image when synced attachments are updated', async () => {
    const view = createWikiEmbedNodeView(embedNode('![[photo.png]]'), null, null, {
      resolveEmbed: async () => attachmentResolution(),
      resolveAsset: (href) => `asset://vault/${href}`,
    });
    document.body.appendChild(view.dom);
    await settle();
    const img = view.dom.querySelector<HTMLImageElement>('.znote-wiki-embed-image')!;
    const removeSpy = vi.spyOn(img, 'removeAttribute');
    emitAttachmentsUpdated();
    expect(removeSpy).toHaveBeenCalledWith('src');
    expect(img.getAttribute('src')).toBe('asset://vault/assets/photo-1a2b3c4d.png');
    view.destroy?.();
  });

  it('renders a file card for non-image attachments with meta text', async () => {
    const openUrl = vi.fn();
    const view = createWikiEmbedNodeView(embedNode('![[report.pdf]]'), null, null, {
      resolveEmbed: async () =>
        attachmentResolution({
          target: 'report.pdf',
          attachment: {
            href: 'assets/report-9f8e7d6c.pdf',
            filename: 'report-9f8e7d6c.pdf',
            mime: 'application/pdf',
            size: 2048,
            attachment_kind: 'pdf',
          },
        }),
      resolveAsset: (href) => `asset://vault/${href}`,
      openUrl,
    });
    document.body.appendChild(view.dom);
    await settle();
    expect(view.dom.getAttribute('data-embed-kind')).toBe('pdf');
    expect(view.dom.querySelector('.znote-wiki-embed-file-name')?.textContent).toBe('report.pdf');
    expect(view.dom.querySelector('.znote-wiki-embed-file-meta')?.textContent).toBe('PDF · 2.0 KB');
    (view.dom.querySelector('.znote-wiki-embed-file') as HTMLElement).click();
    expect(openUrl).toHaveBeenCalledWith('asset://vault/assets/report-9f8e7d6c.pdf');
    view.destroy?.();
  });

  it('shows a warning card for missing targets and does nothing on click', async () => {
    const onOpenNote = vi.fn();
    const view = createWikiEmbedNodeView(embedNode('![[不存在]]'), null, null, {
      resolveEmbed: async () => ({
        ...noteResolution(),
        kind: 'missing',
        target: '不存在',
        title: '不存在',
        note_id: null,
        excerpt: '',
      }),
      onOpenNote,
    });
    document.body.appendChild(view.dom);
    await settle();
    expect(view.dom.getAttribute('data-embed-kind')).toBe('missing');
    expect(view.dom.textContent).toContain('未找到嵌入的笔记或附件《不存在》');
    view.dom.click();
    expect(onOpenNote).not.toHaveBeenCalled();
    view.destroy?.();
  });

  it('refreshes when a note is saved, the window regains focus or becomes visible', async () => {
    let excerpt = '旧内容';
    const resolveEmbed = vi.fn(async () => noteResolution({ excerpt }));
    const view = createWikiEmbedNodeView(embedNode('![[目标笔记]]'), null, null, {
      resolveEmbed,
    });
    document.body.appendChild(view.dom);
    await settle();
    expect(view.dom.querySelector('.znote-wiki-embed-excerpt')?.textContent).toBe('旧内容');

    excerpt = '新内容';
    window.dispatchEvent(new CustomEvent('znotes:note-saved', { detail: { noteId: 7 } }));
    await settle();
    expect(view.dom.querySelector('.znote-wiki-embed-excerpt')?.textContent).toBe('新内容');

    excerpt = '聚焦刷新';
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(view.dom.querySelector('.znote-wiki-embed-excerpt')?.textContent).toBe('聚焦刷新');

    excerpt = '可见刷新';
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(view.dom.querySelector('.znote-wiki-embed-excerpt')?.textContent).toBe('可见刷新');
    expect(resolveEmbed).toHaveBeenCalledTimes(4);
    view.destroy?.();
  });

  it('removes listeners on destroy and re-resolves when the node attrs change', async () => {
    const resolveEmbed = vi
      .fn()
      .mockResolvedValueOnce(noteResolution({ title: '甲', excerpt: '甲内容' }))
      .mockResolvedValueOnce(noteResolution({ title: '乙', note_id: 8, excerpt: '乙内容' }));
    const onOpenNote = vi.fn();
    const view = createWikiEmbedNodeView(embedNode('![[甲]]'), null, null, {
      resolveEmbed,
      onOpenNote,
    });
    document.body.appendChild(view.dom);
    await settle();
    expect(view.dom.querySelector('.znote-wiki-embed-title')?.textContent).toBe('甲');

    view.update?.(embedNode('![[乙]]'), [], undefined as never);
    await settle();
    expect(view.dom.querySelector('.znote-wiki-embed-title')?.textContent).toBe('乙');
    view.dom.click();
    expect(onOpenNote).toHaveBeenCalledWith(8, { heading: null, block: null });

    const callsBefore = resolveEmbed.mock.calls.length;
    view.destroy?.();
    window.dispatchEvent(new CustomEvent('znotes:note-saved', { detail: { noteId: 8 } }));
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(resolveEmbed.mock.calls.length).toBe(callsBefore);
  });

  it('ignores stale async resolutions', async () => {
    let resolveFirst!: (value: WikiEmbedResolution) => void;
    let resolveSecond!: (value: WikiEmbedResolution) => void;
    const first = new Promise<WikiEmbedResolution>((resolve) => {
      resolveFirst = resolve;
    });
    const second = new Promise<WikiEmbedResolution>((resolve) => {
      resolveSecond = resolve;
    });
    const resolveEmbed = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    const view = createWikiEmbedNodeView(embedNode('![[甲]]'), null, null, { resolveEmbed });
    document.body.appendChild(view.dom);
    view.update?.(embedNode('![[乙]]'), [], undefined as never);
    resolveSecond(noteResolution({ title: '乙', excerpt: '新' }));
    await settle();
    resolveFirst(noteResolution({ title: '甲', excerpt: '旧' }));
    await settle();
    expect(view.dom.querySelector('.znote-wiki-embed-title')?.textContent).toBe('乙');
    expect(view.dom.querySelector('.znote-wiki-embed-excerpt')?.textContent).toBe('新');
    view.destroy?.();
  });
});
