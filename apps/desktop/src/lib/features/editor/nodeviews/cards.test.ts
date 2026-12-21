/**
 * N45 card rendering — node-view tests.
 *
 * These mount the real node-view constructors against jsdom and assert the
 * rendered element for each attachment kind (PDF preview + open action, native
 * audio/video controls, file chip) plus image resolution and the missing-image
 * fallback. The asset resolver is injected, so no Tauri host is involved.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, type Transaction } from 'prosemirror-state';
import { DecorationSet, type EditorView } from 'prosemirror-view';

import { editorSchema } from '../schema';
import { createAssetResolver } from '../attachment';
import { emitAttachmentsUpdated } from '../attachmentEvents';
import { createAttachmentNodeView, type AttachmentNodeViewOptions } from './attachment';
import { createImageNodeView } from './image';
import { createNodeViews, nodeViews } from './index';

const convert = (path: string): string => `asset://localhost/${path}`;

/** The real resolver, rooted at a fixed vault, so containment rules are exercised. */
const resolveAsset = createAssetResolver('C:/vault/.znotes/index.db', null, convert);

function attachment(attrs: Record<string, unknown>): PMNode {
  return editorSchema.nodes.attachment.create({
    href: '',
    filename: 'file.bin',
    mime: '',
    size: null,
    ...attrs,
  });
}

function view(node: PMNode, options: AttachmentNodeViewOptions = {}) {
  return createAttachmentNodeView(node, null, null, options);
}

/** A minimal host: real editor state so `setNodeMarkup` actually applies. */
function hostFor(node: PMNode): { view: EditorView; state: () => EditorState } {
  const doc = editorSchema.nodes.doc.create(null, [
    editorSchema.nodes.paragraph.create(null, [node]),
  ]);
  let state = EditorState.create({ schema: editorSchema, doc });
  const host = {
    get state() {
      return state;
    },
    dispatch(transaction: Transaction) {
      state = state.apply(transaction);
    },
  } as unknown as EditorView;
  return { view: host, state: () => state };
}

function drag(handle: Element, fromX: number, toX: number): void {
  handle.dispatchEvent(
    new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: fromX }),
  );
  handle.dispatchEvent(
    new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: toX }),
  );
  handle.dispatchEvent(
    new MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: toX }),
  );
}

describe('attachment card kinds', () => {
  it('retries media sources when synced attachments are updated', () => {
    const pdfView = view(
      attachment({ href: 'assets/paper.pdf', filename: 'paper.pdf', mime: 'application/pdf', size: 10 }),
      { resolveAsset },
    );
    const embed = pdfView.dom.querySelector('embed')!;
    const embedRemove = vi.spyOn(embed, 'removeAttribute');

    const videoView = view(
      attachment({ href: 'assets/clip.mp4', filename: 'clip.mp4', mime: 'video/mp4', size: 4096 }),
      { resolveAsset },
    );
    const video = videoView.dom.querySelector('video')!;
    const videoRemove = vi.spyOn(video, 'removeAttribute');

    emitAttachmentsUpdated();

    expect(embedRemove).toHaveBeenCalledWith('src');
    expect(embed.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/paper.pdf');
    expect(videoRemove).toHaveBeenCalledWith('src');
    expect(video.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/clip.mp4');
    pdfView.destroy?.();
    videoView.destroy?.();
  });

  it('re-resolves rotated browser tokens when retrying media sources', () => {
    let token = 'old';
    const resolveWithToken = (href: string | null | undefined): string | null =>
      href ? `https://notes.test/${href}?token=${token}` : null;
    const pdfView = view(
      attachment({ href: 'assets/paper.pdf', filename: 'paper.pdf', mime: 'application/pdf', size: 10 }),
      { resolveAsset: resolveWithToken },
    );
    const videoView = view(
      attachment({ href: 'assets/clip.mp4', filename: 'clip.mp4', mime: 'video/mp4', size: 4096 }),
      { resolveAsset: resolveWithToken },
    );
    const embed = pdfView.dom.querySelector('embed')!;
    const video = videoView.dom.querySelector('video')!;
    expect(embed.getAttribute('src')).toContain('token=old');

    token = 'new';
    emitAttachmentsUpdated();

    expect(embed.getAttribute('src')).toBe('https://notes.test/assets/paper.pdf?token=new');
    expect(video.getAttribute('src')).toBe('https://notes.test/assets/clip.mp4?token=new');
    pdfView.destroy?.();
    videoView.destroy?.();
  });

  it('renders a PDF preview plus an open action', () => {
    const node = attachment({
      href: 'assets/paper.pdf',
      filename: 'paper.pdf',
      mime: 'application/pdf',
      size: 2048,
    });
    const { dom } = view(node, { resolveAsset });

    expect(dom.getAttribute('data-kind')).toBe('pdf');
    const embed = dom.querySelector('embed');
    expect(embed).not.toBeNull();
    expect(embed?.getAttribute('type')).toBe('application/pdf');
    expect(embed?.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/paper.pdf');
    const open = dom.querySelector('a.znote-attachment-open');
    expect(open?.getAttribute('href')).toBe('asset://localhost/C:/vault/assets/paper.pdf');
    expect(dom.textContent).toContain('paper.pdf');
    expect(dom.textContent).toContain('PDF · 2.0 KB');
  });

  it('renders native audio controls', () => {
    const node = attachment({
      href: 'assets/voice.m4a',
      filename: 'voice.m4a',
      mime: 'audio/mp4',
      size: 512,
    });
    const { dom } = view(node, { resolveAsset });

    expect(dom.getAttribute('data-kind')).toBe('audio');
    const audio = dom.querySelector('audio');
    expect(audio).not.toBeNull();
    expect(audio?.hasAttribute('controls')).toBe(true);
    expect(audio?.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/voice.m4a');
    expect(dom.textContent).toContain('音频 · 512 B');
  });

  it('renders native video controls', () => {
    const node = attachment({
      href: 'assets/clip.mp4',
      filename: 'clip.mp4',
      mime: 'video/mp4',
      size: 4096,
    });
    const { dom } = view(node, { resolveAsset });

    expect(dom.getAttribute('data-kind')).toBe('video');
    const video = dom.querySelector('video');
    expect(video).not.toBeNull();
    expect(video?.hasAttribute('controls')).toBe(true);
    expect(video?.hasAttribute('playsinline')).toBe(true);
    expect(video?.getAttribute('preload')).toBe('metadata');
    expect(video?.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/clip.mp4');
    expect(dom.textContent).toContain('视频 · 4.0 KB');
  });

  it('renders a video player when the link carries no mime title', () => {
    // The Markdown title is optional; the file extension still classifies the
    // card, so `[clip.mp4](assets/clip.mp4)` must preview, not show a chip.
    const node = attachment({ href: 'assets/clip.mp4', filename: 'clip.mp4' });
    const { dom } = view(node, { resolveAsset });

    expect(dom.getAttribute('data-kind')).toBe('video');
    const video = dom.querySelector('video');
    expect(video).not.toBeNull();
    expect(video?.hasAttribute('controls')).toBe(true);
    expect(video?.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/clip.mp4');
  });

  it('renders a video imported under a content-hash name', () => {
    // Docmost/folder imports store the bytes as `a-23de8590.mp4` but keep the
    // link label `a.mp4`; the card must still be a player, not a file chip.
    const node = attachment({
      href: 'assets/a54917b7cad4cd88b7876327a1e6ed2e-23de8590.mp4',
      filename: 'a54917b7cad4cd88b7876327a1e6ed2e.mp4',
    });
    const { dom } = view(node, { resolveAsset });

    expect(dom.getAttribute('data-kind')).toBe('video');
    const video = dom.querySelector('video');
    expect(video).not.toBeNull();
    expect(video?.hasAttribute('controls')).toBe(true);
    expect(video?.getAttribute('src')).toBe(
      'asset://localhost/C:/vault/assets/a54917b7cad4cd88b7876327a1e6ed2e-23de8590.mp4',
    );
  });

  it('falls back to a file chip for unknown kinds', () => {
    const node = attachment({
      href: 'assets/archive.zip',
      filename: 'archive.zip',
      mime: 'application/zip',
      size: 5,
    });
    const { dom } = view(node, { resolveAsset });

    expect(dom.getAttribute('data-kind')).toBe('file');
    expect(dom.querySelector('embed, audio, video')).toBeNull();
    expect(dom.querySelector('a.znote-attachment-open')).not.toBeNull();
    expect(dom.textContent).toContain('5 B');
  });

  it('derives the kind from the MIME type when no kind attribute exists', () => {
    // The document stores only mime; cardMeta classifies it (no dead metadata).
    const node = attachment({
      href: 'assets/song.flac',
      filename: 'song.flac',
      mime: 'audio/flac',
      size: 10,
    });
    expect(view(node, { resolveAsset }).dom.getAttribute('data-kind')).toBe('audio');
  });

  it('restores a reopened attachment size from the database resolver', () => {
    const resolveAttachmentSize = vi.fn((href: string, filename: string) =>
      href.startsWith('assets/') && filename === 'vulkan-1-3144b302.dll' ? 944_128 : null,
    );
    const node = attachment({
      href: 'assets/vulkan-1-3144b302.dll',
      filename: 'vulkan-1-3144b302.dll',
      mime: '',
      size: null,
    });
    const { dom } = view(node, { resolveAsset, resolveAttachmentSize });
    expect(resolveAttachmentSize).toHaveBeenCalledWith(
      'assets/vulkan-1-3144b302.dll',
      'vulkan-1-3144b302.dll',
    );
    expect(dom.querySelector('.znote-attachment-meta')?.textContent).toBe('922.0 KB');
    expect(dom.textContent).not.toContain('0 B');

    const pdf = attachment({
      href: 'assets/paper.pdf',
      filename: 'paper.pdf',
      mime: 'application/pdf',
      size: null,
    });
    const pdfView = view(pdf, {
      resolveAsset,
      resolveAttachmentSize: () => 2048,
    });
    expect(pdfView.dom.querySelector('.znote-attachment-meta')?.textContent).toBe(
      'PDF · 2.0 KB',
    );
  });

  it('shows no 0 B when a reopened attachment has no resolvable size', () => {
    const node = attachment({
      href: 'assets/legacy.bin',
      filename: 'legacy.bin',
      mime: '',
      size: null,
    });
    const { dom } = view(node, { resolveAsset, resolveAttachmentSize: () => null });
    expect(dom.querySelector('.znote-attachment-meta')?.textContent).toBe('文件');
    expect(dom.textContent).not.toContain('0 B');
  });

  it('prefers the node size over the database resolver', () => {
    const resolveAttachmentSize = vi.fn(() => 999);
    const node = attachment({
      href: 'assets/fresh.bin',
      filename: 'fresh.bin',
      size: 48,
    });
    const { dom } = view(node, { resolveAsset, resolveAttachmentSize });
    expect(dom.querySelector('.znote-attachment-meta')?.textContent).toBe('48 B');
    expect(resolveAttachmentSize).not.toHaveBeenCalled();
  });

  it('omits the open action when the href cannot be resolved', () => {
    const node = attachment({
      href: '../../escape.pdf',
      filename: 'escape.pdf',
      mime: 'application/pdf',
      size: 1,
    });
    const { dom } = view(node, { resolveAsset });
    expect(dom.querySelector('a.znote-attachment-open')).toBeNull();
    expect(dom.querySelector('embed')?.hasAttribute('src')).toBe(false);
  });

  it('updates in place when the node attributes change', () => {
    const node = attachment({ href: 'assets/a.pdf', filename: 'a.pdf', mime: 'application/pdf' });
    const nodeView = view(node, { resolveAsset });
    const next = attachment({ href: 'assets/b.mp3', filename: 'b.mp3', mime: 'audio/mpeg' });

    expect(nodeView.update?.(next, [], DecorationSet.empty)).toBe(true);
    expect(nodeView.dom.getAttribute('data-kind')).toBe('audio');
    expect(nodeView.dom.querySelector('audio')).not.toBeNull();
  });

  it('keeps media and links clickable instead of selecting the node', () => {
    const node = attachment({ href: 'assets/a.mp3', filename: 'a.mp3', mime: 'audio/mpeg' });
    const nodeView = view(node, { resolveAsset });
    const audio = nodeView.dom.querySelector('audio')!;
    const link = nodeView.dom.querySelector('a.znote-attachment-open')!;
    expect(nodeView.stopEvent?.({ target: audio } as unknown as Event)).toBe(true);
    expect(nodeView.stopEvent?.({ target: link } as unknown as Event)).toBe(true);
  });

  it('renders icon-only reveal, open and export actions in that order and wires callbacks', () => {
    const node = attachment({
      href: 'assets/vulkan-1.dll',
      filename: 'vulkan-1.dll',
      size: 944_128,
    });
    const revealUrl = vi.fn();
    const openUrl = vi.fn();
    const exportAttachment = vi.fn();
    const nodeView = createAttachmentNodeView(node, null, null, {
      resolveAsset,
      revealUrl,
      openUrl,
      exportAttachment,
    });
    const dom = nodeView.dom;
    const actions = dom.querySelector<HTMLElement>('.znote-attachment-actions');
    expect(actions).not.toBeNull();
    const buttons = Array.from(actions!.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons).toHaveLength(3);
    expect(buttons.map((button) => button.classList.contains('znote-attachment-reveal'))).toEqual([
      true,
      false,
      false,
    ]);
    expect(buttons.map((button) => button.classList.contains('znote-attachment-open'))).toEqual([
      false,
      true,
      false,
    ]);
    expect(buttons.map((button) => button.classList.contains('znote-attachment-export'))).toEqual([
      false,
      false,
      true,
    ]);
    const resolved = 'asset://localhost/C:/vault/assets/vulkan-1.dll';
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
      '在文件夹中打开 vulkan-1.dll',
      '打开 vulkan-1.dll',
      '导出 vulkan-1.dll',
    ]);
    expect(buttons.map((button) => button.title)).toEqual([
      '在文件夹中打开',
      '打开',
      '导出',
    ]);
    for (const button of buttons) {
      expect(button.type).toBe('button');
      expect(button.textContent).toBe('');
      expect(button.querySelector('svg')).not.toBeNull();
    }

    buttons[0].click();
    expect(revealUrl).toHaveBeenCalledWith(resolved, 'vulkan-1.dll');
    buttons[1].click();
    expect(openUrl).toHaveBeenCalledWith(resolved);
    buttons[2].click();
    expect(exportAttachment).toHaveBeenCalledWith(resolved, 'vulkan-1.dll');
    for (const button of buttons) {
      expect(nodeView.stopEvent?.({ target: button } as unknown as Event)).toBe(true);
    }
    // The visible card text is only the filename/metadata, no action labels.
    expect(dom.querySelector('.znote-attachment-actions')?.textContent).toBe('');
  });

  it('omits the whole action group when the attachment URL cannot be resolved', () => {
    const node = attachment({
      href: '../../escape.zip',
      filename: 'escape.zip',
      size: 10,
    });
    const { dom } = view(node, { resolveAsset });
    expect(dom.querySelector('.znote-attachment-actions')).toBeNull();
    expect(dom.querySelector('.znote-attachment-action')).toBeNull();
  });
});

describe('attachment caption', () => {
  it('shows a read-only caption line under the card metadata', () => {
    const node = attachment({
      href: 'assets/report.pdf',
      filename: 'report.pdf',
      mime: '',
      caption: 'Weekly report',
    });
    const { dom } = view(node, { resolveAsset });

    const caption = dom.querySelector('.znote-attachment-caption');
    expect(caption?.textContent).toBe('Weekly report');
    // Exposed on the element too, so tests can assert the caption actually
    // reached the view (not just the DOM text).
    expect(dom.getAttribute('data-caption')).toBe('Weekly report');
    expect(dom.title).toBe('report.pdf — Weekly report');
    expect(dom.textContent).toContain('report.pdf');
  });

  it('renders a CJK caption', () => {
    const node = attachment({
      href: 'assets/周报.pdf',
      filename: '周报.pdf',
      mime: '',
      caption: '第一周进展',
    });
    const { dom } = view(node, { resolveAsset });

    expect(dom.querySelector('.znote-attachment-caption')?.textContent).toBe('第一周进展');
    expect(dom.getAttribute('data-caption')).toBe('第一周进展');
    expect(dom.title).toBe('周报.pdf — 第一周进展');
  });

  it('renders a long caption with no spaces intact', () => {
    const longCaption = '长'.repeat(200);
    const node = attachment({
      href: 'assets/long.pdf',
      filename: 'long.pdf',
      caption: longCaption,
    });
    const { dom } = view(node, { resolveAsset });

    const caption = dom.querySelector('.znote-attachment-caption');
    expect(caption?.textContent).toBe(longCaption);
    expect(caption?.textContent).toHaveLength(200);
    expect(dom.getAttribute('data-caption')).toBe(longCaption);
  });

  it('leaves the card markup unchanged when there is no caption', () => {
    const node = attachment({ href: 'assets/a.zip', filename: 'a.zip' });
    const { dom } = view(node, { resolveAsset });

    expect(dom.querySelector('.znote-attachment-caption')).toBeNull();
    expect(dom.hasAttribute('data-caption')).toBe(false);
    expect(dom.title).toBe('a.zip');
  });

  it('updates the caption in place when the node changes', () => {
    const node = attachment({ href: 'assets/a.pdf', filename: 'a.pdf', caption: '旧说明' });
    const nodeView = view(node);
    const next = attachment({ href: 'assets/a.pdf', filename: 'a.pdf', caption: '新说明' });

    expect(nodeView.update?.(next, [], DecorationSet.empty)).toBe(true);
    expect(nodeView.dom.querySelector('.znote-attachment-caption')?.textContent).toBe(
      '新说明',
    );
    expect(nodeView.dom.getAttribute('data-caption')).toBe('新说明');

    const cleared = attachment({ href: 'assets/a.pdf', filename: 'a.pdf' });
    expect(nodeView.update?.(cleared, [], DecorationSet.empty)).toBe(true);
    expect(nodeView.dom.querySelector('.znote-attachment-caption')).toBeNull();
  });
});

describe('video width resizing', () => {
  it('renders a separator handle only for videos', () => {
    const videoCard = view(
      attachment({ href: 'assets/clip.mp4', filename: 'clip.mp4', mime: 'video/mp4' }),
      { resolveAsset },
    );
    const handle = videoCard.dom.querySelector<HTMLElement>('.znote-resize-handle')!;
    expect(handle.getAttribute('role')).toBe('separator');
    expect(handle.getAttribute('aria-label')).toBe('调整视频宽度');
    expect(handle.hidden).toBe(false);
    expect(videoCard.dom.getAttribute('data-resizable')).toBe('true');

    const audioCard = view(
      attachment({ href: 'assets/a.mp3', filename: 'a.mp3', mime: 'audio/mpeg' }),
      { resolveAsset },
    );
    expect(audioCard.dom.querySelector('.znote-resize-handle')).toBeNull();
    expect(audioCard.dom.hasAttribute('data-resizable')).toBe(false);
  });

  it('applies a stored width to the player', () => {
    const node = attachment({
      href: 'assets/clip.mp4#znotes-w=420',
      filename: 'clip.mp4',
      mime: 'video/mp4',
    });
    const { dom } = view(node, { resolveAsset });
    const video = dom.querySelector('video')!;

    expect(dom.getAttribute('data-kind')).toBe('video');
    expect(video.style.width).toBe('420px');
    // The fragment never reaches the asset URL.
    expect(video.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/clip.mp4');
    expect(dom.querySelector('.znote-attachment-name')?.textContent).toBe('clip.mp4');
  });

  it('previews the drag and commits the width into the href', () => {
    const node = attachment({
      href: 'assets/clip.mp4#znotes-w=300',
      filename: 'clip.mp4',
      mime: 'video/mp4',
    });
    const { view: host, state } = hostFor(node);
    const nodeView = createAttachmentNodeView(node, host, () => 1, { resolveAsset });
    const video = nodeView.dom.querySelector('video')!;
    const handle = nodeView.dom.querySelector('.znote-resize-handle')!;

    handle.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 100 }),
    );
    handle.dispatchEvent(
      new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 260 }),
    );
    expect(video.style.width).toBe('460px');
    expect(state().doc.child(0).child(0).attrs.href).toBe('assets/clip.mp4#znotes-w=300');

    handle.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 260 }),
    );
    expect(state().doc.child(0).child(0).attrs.href).toBe('assets/clip.mp4#znotes-w=460');
    expect(nodeView.dom.hasAttribute('data-resizing')).toBe(false);
  });

  it('clamps the video width to the 160px minimum', () => {
    const node = attachment({
      href: 'assets/clip.mp4#znotes-w=300',
      filename: 'clip.mp4',
      mime: 'video/mp4',
    });
    const { view: host, state } = hostFor(node);
    const nodeView = createAttachmentNodeView(node, host, () => 1, { resolveAsset });
    const handle = nodeView.dom.querySelector('.znote-resize-handle')!;

    drag(handle, 400, -400);
    expect(state().doc.child(0).child(0).attrs.href).toBe('assets/clip.mp4#znotes-w=160');
  });
});

describe('image node view', () => {
  function image(attrs: Record<string, unknown>): PMNode {
    return editorSchema.nodes.image.create({ src: '', alt: '', title: null, ...attrs });
  }

  it('renders a resolved asset URL and keeps the relative src in the doc', () => {
    const node = image({ src: 'assets/photo.png', alt: 'photo' });
    expect(node.attrs.src).toBe('assets/photo.png');

    const { dom } = createImageNodeView(node, null, null, { resolveAsset });
    const img = dom.querySelector('img');
    expect(img?.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/photo.png');
    expect(img?.getAttribute('alt')).toBe('photo');
    expect(dom.querySelector('.znote-image-missing')?.hasAttribute('hidden')).toBe(true);
  });

  it('shows a visible placeholder when the image cannot be resolved', () => {
    const node = image({ src: '../outside.png', alt: 'lost.png' });
    const { dom } = createImageNodeView(node, null, null, { resolveAsset });
    const missing = dom.querySelector('.znote-image-missing');
    expect(dom.getAttribute('data-missing')).toBe('true');
    expect(missing?.hasAttribute('hidden')).toBe(false);
    expect(missing?.textContent).toContain('lost.png');
  });
});

describe('node-view registry', () => {
  it('registers image, attachment and task item views', () => {
    const registry = createNodeViews({ resolveAsset });
    expect(registry.image).toBeTypeOf('function');
    expect(registry.attachment).toBeTypeOf('function');
    expect(registry.task_item).toBeTypeOf('function');
    expect(nodeViews.image).toBeTypeOf('function');
  });
});
