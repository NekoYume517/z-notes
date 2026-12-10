/**
 * N45 card rendering — node-view tests.
 *
 * These mount the real node-view constructors against jsdom and assert the
 * rendered element for each attachment kind (PDF preview + open action, native
 * audio/video controls, file chip) plus image resolution and the missing-image
 * fallback. The asset resolver is injected, so no Tauri host is involved.
 */
import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { DecorationSet } from 'prosemirror-view';

import { editorSchema } from '../schema';
import { createAssetResolver } from '../attachment';
import { createAttachmentNodeView } from './attachment';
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

function view(node: PMNode, options = {} as { resolveAsset?: typeof resolveAsset }) {
  // The view/getPos arguments are unused by these node views.
  return createAttachmentNodeView(node, null, null, options);
}

describe('attachment card kinds', () => {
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
    expect(video?.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/clip.mp4');
    expect(dom.textContent).toContain('视频 · 4.0 KB');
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
