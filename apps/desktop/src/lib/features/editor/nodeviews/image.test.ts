/**
 * Image node view — broken-image fallback.
 *
 * The backend converts HEIC files when a note opens, so the node view only has
 * to replace any image the webview still cannot render with a compact card
 * (and an "打开" action) instead of leaving the browser's broken-image icon.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, type Transaction } from 'prosemirror-state';
import { DecorationSet, type EditorView } from 'prosemirror-view';

import { editorSchema } from '../schema';
import { createAssetResolver } from '../attachment';
import { emitAttachmentsUpdated } from '../attachmentEvents';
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

/**
 * A minimal host for the node view: real editor state (so `setNodeMarkup`
 * actually applies) and a dispatch that keeps `state` current.
 */
function hostFor(node: PMNode): { view: EditorView; state: () => EditorState } {
  const doc = editorSchema.nodes.doc.create(null, [
    editorSchema.nodes.paragraph.create(null, [node]),
  ]);
  let state = EditorState.create({ schema: editorSchema, doc });
  const view = {
    get state() {
      return state;
    },
    dispatch(transaction: Transaction) {
      state = state.apply(transaction);
    },
  } as unknown as EditorView;
  return { view, state: () => state };
}

/** Fire the three pointer events a drag consists of. */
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

describe('image width resizing', () => {
  it('renders a separator handle with an accessible label', () => {
    const { dom } = view(image({ src: 'assets/photo.jpg' }), { resolveAsset });
    const handle = dom.querySelector('.znote-resize-handle')!;
    expect(handle.getAttribute('role')).toBe('separator');
    expect(handle.getAttribute('aria-label')).toBe('调整图片宽度');
    expect(handle.getAttribute('title')).toBe('拖动调整图片宽度');
  });

  it('previews the drag width and commits it into src on pointerup', () => {
    const node = image({ src: 'assets/photo.jpg#znotes-w=300', alt: 'photo' });
    const { view: host, state } = hostFor(node);
    const nodeView = createImageNodeView(node, host, () => 1, { resolveAsset });
    const img = nodeView.dom.querySelector('img')!;
    const handle = nodeView.dom.querySelector('.znote-resize-handle')!;

    handle.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 100 }),
    );
    expect(nodeView.dom.getAttribute('data-resizing')).toBe('true');
    expect(document.body.classList.contains('znote-width-resizing')).toBe(true);

    handle.dispatchEvent(
      new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 220 }),
    );
    // Live preview without touching the document yet.
    expect(img.style.width).toBe('420px');
    expect(state().doc.child(0).child(0).attrs.src).toBe('assets/photo.jpg#znotes-w=300');

    handle.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 220 }),
    );
    expect(state().doc.child(0).child(0).attrs.src).toBe('assets/photo.jpg#znotes-w=420');
    expect(nodeView.dom.hasAttribute('data-resizing')).toBe(false);
    expect(document.body.classList.contains('znote-width-resizing')).toBe(false);
  });

  it('clamps the width to the 80px minimum', () => {
    const node = image({ src: 'assets/photo.jpg#znotes-w=120' });
    const { view: host, state } = hostFor(node);
    const nodeView = createImageNodeView(node, host, () => 1, { resolveAsset });
    const handle = nodeView.dom.querySelector('.znote-resize-handle')!;

    drag(handle, 300, -500);
    expect(state().doc.child(0).child(0).attrs.src).toBe('assets/photo.jpg#znotes-w=80');
  });

  it('does not write a width when the handle is merely clicked', () => {
    const node = image({ src: 'assets/photo.jpg' });
    const { view: host, state } = hostFor(node);
    const nodeView = createImageNodeView(node, host, () => 1, { resolveAsset });
    const handle = nodeView.dom.querySelector('.znote-resize-handle')!;

    drag(handle, 100, 100);
    expect(state().doc.child(0).child(0).attrs.src).toBe('assets/photo.jpg');
  });

  it('releases the drag state when the view is destroyed mid-drag', () => {
    const node = image({ src: 'assets/photo.jpg#znotes-w=300' });
    const nodeView = view(node, { resolveAsset });
    const handle = nodeView.dom.querySelector('.znote-resize-handle')!;

    handle.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 100 }),
    );
    expect(document.body.classList.contains('znote-width-resizing')).toBe(true);
    nodeView.destroy?.();
    expect(document.body.classList.contains('znote-width-resizing')).toBe(false);
    expect(nodeView.dom.hasAttribute('data-resizing')).toBe(false);
  });

  it('hides the handle when the image cannot be displayed', () => {
    const { dom } = view(image({ src: '../outside.png', alt: 'lost.png' }), {
      resolveAsset,
    });
    expect(dom.querySelector<HTMLElement>('.znote-resize-handle')!.hidden).toBe(true);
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

  it('retries a failed image when synced attachments are updated', () => {
    const nodeView = view(image({ src: 'assets/synced.jpg', alt: 'synced.jpg' }), {
      resolveAsset,
    });
    const img = nodeView.dom.querySelector('img')!;
    img.dispatchEvent(new Event('error'));
    expect(nodeView.dom.getAttribute('data-image-error')).toBe('true');
    expect(nodeView.dom.querySelector<HTMLElement>('.znote-image-fallback')!.hidden).toBe(false);

    const removeSpy = vi.spyOn(img, 'removeAttribute');
    emitAttachmentsUpdated();

    expect(removeSpy).toHaveBeenCalledWith('src');
    expect(nodeView.dom.getAttribute('data-image-error')).toBeNull();
    expect(nodeView.dom.querySelector<HTMLElement>('.znote-image-fallback')!.hidden).toBe(true);
    expect(img.hidden).toBe(false);
    expect(img.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/synced.jpg');
    nodeView.destroy?.();
  });

  it('stops listening for attachment updates after destroy', () => {
    const nodeView = view(image({ src: 'assets/gone.jpg', alt: 'gone.jpg' }), { resolveAsset });
    const img = nodeView.dom.querySelector('img')!;
    img.dispatchEvent(new Event('error'));
    nodeView.destroy?.();
    const removeSpy = vi.spyOn(img, 'removeAttribute');
    emitAttachmentsUpdated();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(nodeView.dom.getAttribute('data-image-error')).toBe('true');
  });

  it('re-resolves a rotated browser token when retrying a failed image', () => {
    let token = 'token-old';
    const resolveWithToken = (href: string | null | undefined): string | null => {
      const name = String(href ?? '').replace(/^assets\//, '');
      return name ? `https://notes.test/api/vault/attachments/${name}?token=${token}` : null;
    };
    const nodeView = view(image({ src: 'assets/photo.png', alt: 'photo.png' }), {
      resolveAsset: resolveWithToken,
    });
    const img = nodeView.dom.querySelector('img')!;
    expect(img.getAttribute('src')).toContain('token=token-old');
    img.dispatchEvent(new Event('error'));
    expect(nodeView.dom.getAttribute('data-image-error')).toBe('true');

    token = 'token-new';
    emitAttachmentsUpdated();

    expect(nodeView.dom.getAttribute('data-image-error')).toBeNull();
    expect(img.getAttribute('src')).toBe(
      'https://notes.test/api/vault/attachments/photo.png?token=token-new',
    );
    nodeView.destroy?.();
  });

  it('retries a missing image once the resolver becomes available', () => {
    let ready = false;
    const resolveWhenReady = (href: string | null | undefined): string | null =>
      ready && href ? `https://notes.test/${href}?token=t` : null;
    const nodeView = view(image({ src: 'assets/photo.png', alt: 'photo.png' }), {
      resolveAsset: resolveWhenReady,
    });
    expect(nodeView.dom.getAttribute('data-missing')).toBe('true');

    ready = true;
    emitAttachmentsUpdated();

    expect(nodeView.dom.getAttribute('data-missing')).toBeNull();
    expect(nodeView.dom.querySelector('img')!.getAttribute('src')).toBe(
      'https://notes.test/assets/photo.png?token=t',
    );
    nodeView.destroy?.();
  });
});
