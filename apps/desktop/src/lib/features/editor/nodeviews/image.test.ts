/**
 * Image node view — broken-image fallback.
 *
 * The backend converts HEIC files when a note opens, so the node view only has
 * to replace any image the webview still cannot render with a compact card
 * (and an "打开" action) instead of leaving the browser's broken-image icon.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { DecorationSet } from 'prosemirror-view';

import { editorSchema } from '../schema';
import { createAssetResolver } from '../attachment';
import { createImageNodeView, isHeicSrc, type ImageNodeViewOptions } from './image';

const convertPath = (path: string): string => `asset://localhost/${path}`;
/** The real resolver, rooted at a fixed vault, so containment rules apply. */
const resolveAsset = createAssetResolver('C:/vault/.znotes/index.db', null, convertPath);

function image(attrs: Record<string, unknown>): PMNode {
  return editorSchema.nodes.image.create({ src: '', alt: '', title: null, ...attrs });
}

function view(node: PMNode, options: ImageNodeViewOptions = { resolveAsset }) {
  // The view/getPos arguments are unused by the image node view.
  return createImageNodeView(node, null, null, options);
}

describe('isHeicSrc', () => {
  it('recognises HEIC/HEIF sources only', () => {
    expect(isHeicSrc('assets/IMG_0001.heic')).toBe(true);
    expect(isHeicSrc('asset://localhost/C%3A/vault/photo.HEIF')).toBe(true);
    expect(isHeicSrc('assets/photo.heic?download=1')).toBe(true);
    expect(isHeicSrc('assets/photo.jpg')).toBe(false);
    expect(isHeicSrc('')).toBe(false);
    expect(isHeicSrc(null)).toBe(false);
  });
});

describe('image error fallback', () => {
  it('replaces a broken image with a compact card and an open action', () => {
    const openUrl = vi.fn();
    const { dom } = view(image({ src: 'assets/photo.jpg', alt: 'photo.jpg' }), {
      resolveAsset,
      openUrl,
    });
    const img = dom.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/photo.jpg');
    expect(dom.querySelector<HTMLElement>('.znote-image-fallback')!.hidden).toBe(true);

    img.dispatchEvent(new Event('error'));

    const fallback = dom.querySelector<HTMLElement>('.znote-image-fallback')!;
    expect(fallback.hidden).toBe(false);
    expect(fallback.textContent).toContain('图片无法预览');
    expect(img.hidden).toBe(true);
    expect(dom.getAttribute('data-image-error')).toBe('true');

    const button = fallback.querySelector<HTMLButtonElement>('button.znote-image-open')!;
    expect(button.textContent).toBe('打开');
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(openUrl).toHaveBeenCalledWith('asset://localhost/C:/vault/assets/photo.jpg');
  });

  it('labels a failed HEIC card explicitly', () => {
    const openUrl = vi.fn();
    const { dom } = view(image({ src: 'assets/IMG_0001.heic', alt: 'IMG_0001.heic' }), {
      resolveAsset,
      openUrl,
    });
    const img = dom.querySelector('img')!;
    img.dispatchEvent(new Event('error'));

    const fallback = dom.querySelector<HTMLElement>('.znote-image-fallback')!;
    expect(fallback.textContent).toContain('HEIC 图片无法直接预览');
    expect(fallback.querySelector('button.znote-image-open')?.textContent).toBe('打开');
  });

  it('keeps the existing missing placeholder when the href cannot be resolved', () => {
    const openUrl = vi.fn();
    const { dom } = view(image({ src: '../outside.png', alt: 'lost.png' }), {
      resolveAsset,
      openUrl,
    });

    expect(dom.getAttribute('data-missing')).toBe('true');
    const missing = dom.querySelector<HTMLElement>('.znote-image-missing')!;
    expect(missing.hidden).toBe(false);
    expect(missing.textContent).toContain('lost.png');
    expect(dom.querySelector<HTMLElement>('.znote-image-fallback')!.hidden).toBe(true);
    expect(dom.querySelector('button.znote-image-open')).toBeNull();
    expect(openUrl).not.toHaveBeenCalled();
  });

  it('updates in place and resets the error state for a new source', () => {
    const nodeView = view(image({ src: 'assets/a.jpg', alt: 'a' }), { resolveAsset });
    const img = nodeView.dom.querySelector('img')!;
    img.dispatchEvent(new Event('error'));
    expect(nodeView.dom.getAttribute('data-image-error')).toBe('true');

    const next = image({ src: 'assets/b.png', alt: 'b' });
    expect(nodeView.update?.(next, [], DecorationSet.empty)).toBe(true);
    expect(nodeView.dom.getAttribute('data-image-error')).toBeNull();
    expect(nodeView.dom.querySelector<HTMLElement>('.znote-image-fallback')!.hidden).toBe(true);
    expect(img.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/b.png');
  });
});
