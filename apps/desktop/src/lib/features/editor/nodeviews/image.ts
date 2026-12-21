/**
 * Node view for `image` (N45, width handle N-new).
 *
 * The document keeps the note-relative `src` (so Markdown export stays
 * portable), while the rendered `<img>` gets a resolved `asset:` URL.
 *
 * The backend normalises attachments when a note is opened: a file left in an
 * old directory is copied next to the note, and HEIC/HEIF photos are converted
 * to JPEG. This view therefore only has to deal with two failures:
 *
 * * the resolver rejects the href (`../` escape, missing note directory) —
 *   the original "图片无法显示" placeholder is shown;
 * * the file exists but the webview cannot decode it — the browser's broken
 *   image icon is replaced by a compact card with an "打开" action, which the
 *   editor routes through `openUrl` to the OS default application.
 *
 * Display width
 * -------------
 * A user-chosen width is stored on the *document attribute* as a trailing
 * `#znotes-w=<px>` fragment (`assets/a.jpg#znotes-w=420`), so Markdown remains
 * an ordinary image link and any other viewer ignores the fragment. A thin
 * separator on the right edge previews the new width while dragging and
 * commits one `setNodeMarkup` transaction on pointerup, keeping undo history
 * clean. Without a stored width the CSS default (`min(100%, 720px)`) applies,
 * so a large photo is not forced to fill the whole reading column.
 *
 * Styling lives in Editor.css behind `.znote-image`.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView, NodeView } from 'prosemirror-view';

import { parseWidthRef, withWidthRef } from '../md/attachment-markdown';
import { onAttachmentsUpdated } from '../attachmentEvents';
import { resolveAssetSrc, type NodeViewAssetOptions } from './assets';
import { observeNearViewport } from '../lazyVisibility';
import {
  attachWidthResizer,
  DEFAULT_MAX_WIDTH,
  measureContentWidth,
  MIN_IMAGE_WIDTH,
} from './resize';

export interface ImageNodeViewOptions extends NodeViewAssetOptions {
  /** "打开" handler for the fallback card; the default is a plain anchor. */
  openUrl?: (url: string) => void;
}

/** Whether a (resolved) URL points at a HEIC/HEIF asset. */
export function isHeicSrc(src: string | null | undefined): boolean {
  const raw = (src ?? '').trim();
  if (raw.length === 0) return false;
  return /\.(?:heic|heif)(?:[?#]|$)/i.test(raw);
}

export function createImageNodeView(
  node: PMNode,
  view: EditorView | null,
  getPos: (() => number | undefined) | null,
  options: ImageNodeViewOptions = {},
): NodeView {
  let current = node;
  let src: string | null = null;
  let altText = '';
  let state: 'ok' | 'missing' | 'error' = 'missing';
  let near = false;

  const dom = document.createElement('span');
  dom.className = 'znote-image';

  const img = document.createElement('img');
  img.className = 'znote-image-el';
  img.loading = 'lazy';
  img.decoding = 'async';

  const missing = document.createElement('span');
  missing.className = 'znote-image-missing';

  const fallback = document.createElement('span');
  fallback.className = 'znote-image-fallback';
  const fallbackText = document.createElement('span');
  fallbackText.className = 'znote-image-fallback-text';
  fallback.append(fallbackText);

  const resizeHandle = document.createElement('span');
  resizeHandle.className = 'znote-resize-handle';
  resizeHandle.setAttribute('role', 'separator');
  resizeHandle.setAttribute('aria-label', '调整图片宽度');
  resizeHandle.setAttribute('aria-orientation', 'vertical');
  resizeHandle.setAttribute('title', '拖动调整图片宽度');
  resizeHandle.draggable = false;
  resizeHandle.hidden = true;

  let fallbackAction: HTMLElement | null = null;
  let actionUrl: string | null = null;

  dom.append(img, missing, fallback, resizeHandle);

  const storedSrc = (): string => String(current.attrs.src ?? '');

  /** Only assign `src` (and start downloading) once the image is near the viewport. */
  const syncImageSrc = (): void => {
    if (src === null || state !== 'ok') return;
    if (near) {
      if (img.getAttribute('src') !== src) img.src = src;
      img.dataset.lazy = 'false';
    } else {
      if (img.hasAttribute('src')) img.removeAttribute('src');
      img.dataset.lazy = 'true';
    }
  };

  /** Apply a width to the rendered image only (never the stored attribute). */
  const applyWidth = (width: number | null): void => {
    if (width === null) {
      img.style.width = '';
    } else {
      img.style.width = `${Math.round(width)}px`;
    }
  };

  /** Width the next drag starts from, in CSS pixels. */
  const currentDisplayWidth = (): number => {
    const stored = parseWidthRef(storedSrc());
    if (stored !== null) return stored;
    const rect = img.getBoundingClientRect().width;
    if (rect > 0) return rect;
    const natural = img.naturalWidth || 0;
    if (natural > 0) return natural;
    return DEFAULT_MAX_WIDTH;
  };

  const commitWidth = (width: number): void => {
    const pos = getPos?.();
    if (view === null || pos === undefined) return;
    const before = storedSrc();
    const next = withWidthRef(before, width);
    if (next === before) return;
    view.dispatch(
      view.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, src: next }),
    );
  };

  const disposeResizer = attachWidthResizer({
    handle: resizeHandle,
    container: dom,
    min: MIN_IMAGE_WIDTH,
    max: () => measureContentWidth(dom, view?.dom ?? null),
    currentWidth: currentDisplayWidth,
    preview: applyWidth,
    commit: commitWidth,
    cancel: () => applyWidth(parseWidthRef(storedSrc())),
  });

  const setState = (next: typeof state): void => {
    state = next;
    if (next === 'error') {
      dom.setAttribute('data-image-error', 'true');
    } else {
      dom.removeAttribute('data-image-error');
    }
    // Only a visible image can be resized.
    resizeHandle.hidden = next !== 'ok';
    if (next === 'ok') {
      img.hidden = false;
      missing.hidden = true;
      fallback.hidden = true;
      dom.removeAttribute('data-missing');
    } else if (next === 'missing') {
      img.hidden = true;
      missing.hidden = false;
      fallback.hidden = true;
      dom.setAttribute('data-missing', 'true');
    } else {
      img.hidden = true;
      missing.hidden = true;
      fallback.hidden = false;
      dom.removeAttribute('data-missing');
    }
  };

  const openLabel = (): string => (altText.length > 0 ? `打开 ${altText}` : '打开图片');

  /** One open action per failed source (button when the host wires it). */
  const renderFallbackAction = (url: string): void => {
    if (fallbackAction !== null && actionUrl === url) return;
    fallbackAction?.remove();
    actionUrl = url;
    if (options.openUrl) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'znote-image-open';
      button.textContent = '打开';
      button.setAttribute('aria-label', openLabel());
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        options.openUrl?.(url);
      });
      fallback.append(button);
      fallbackAction = button;
      return;
    }
    const link = document.createElement('a');
    link.className = 'znote-image-open';
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    fallback.append(link);
    fallbackAction = link;
  };

  const showFallback = (): void => {
    const target = src;
    if (target === null) return;
    fallbackText.textContent = isHeicSrc(target)
      ? 'HEIC 图片无法直接预览'
      : '图片无法预览';
    fallback.title = altText.length > 0 ? `${altText} — ${fallbackText.textContent}` : '';
    renderFallbackAction(target);
    setState('error');
  };

  const render = (next: PMNode): void => {
    const nextAlt = String(next.attrs.alt ?? '');
    const title = next.attrs.title == null ? '' : String(next.attrs.title);
    const href = String(next.attrs.src ?? '');
    // The resolver gets the plain path (the width fragment is editor state);
    // the stored attribute keeps `#znotes-w=…` so a save writes it back.
    const nextSrc = resolveAssetSrc(options.resolveAsset, href);

    altText = nextAlt;
    img.alt = nextAlt;
    applyWidth(parseWidthRef(href));
    if (title.length > 0) {
      img.title = title;
    } else {
      img.removeAttribute('title');
    }

    if (nextAlt.length > 0) {
      dom.setAttribute('data-alt', nextAlt);
    } else {
      dom.removeAttribute('data-alt');
    }

    src = nextSrc;
    fallbackAction?.remove();
    fallbackAction = null;
    actionUrl = null;

    if (nextSrc === null) {
      img.removeAttribute('src');
      missing.textContent = nextAlt.length > 0 ? `图片无法显示：${nextAlt}` : '图片无法显示';
      setState('missing');
      return;
    }

    setState('ok');
    syncImageSrc();
  };

  img.addEventListener('error', () => {
    if (src === null || state !== 'ok') return;
    // Never surface the browser's broken-image icon: replace it with the
    // compact card and the open action.
    showFallback();
  });

  let destroyedNodeView = false;
  // A synced attachment may have just arrived on disk, or a browser session
  // token may have rotated: retry images that previously failed to load by
  // re-resolving the stored href (the old resolved URL may carry a stale
  // token). Unrelated healthy images are left untouched.
  const unsubscribeAttachments = onAttachmentsUpdated(() => {
    if (destroyedNodeView) return;
    if (state !== 'error' && state !== 'missing') return;
    const nextSrc = resolveAssetSrc(options.resolveAsset, String(current.attrs.src ?? ''));
    if (nextSrc === null) return;
    img.removeAttribute('src');
    render(current);
  });
  const visibility = observeNearViewport(
    dom,
    () => {
      if (destroyedNodeView || near) return;
      near = true;
      syncImageSrc();
    },
    { rootMargin: '900px 0px' },
  );

  render(current);

  return {
    dom,
    update(updated: PMNode): boolean {
      if (updated.type !== current.type) return false;
      const unchanged =
        updated.attrs.src === current.attrs.src &&
        updated.attrs.alt === current.attrs.alt &&
        updated.attrs.title === current.attrs.title;
      current = updated;
      // Unrelated transaction updates must not reset the error state.
      if (!unchanged) render(updated);
      return true;
    },
    ignoreMutation(): boolean {
      return true;
    },
    stopEvent(event: Event): boolean {
      // Let the resize handle and the "打开" action receive their events
      // instead of ProseMirror selecting the node.
      const target = event.target;
      if (!(target instanceof Element)) return false;
      return (
        target.closest('.znote-resize-handle') !== null ||
        target.closest('.znote-image-fallback') !== null
      );
    },
    destroy(): void {
      destroyedNodeView = true;
      unsubscribeAttachments();
      visibility.destroy();
      disposeResizer();
      fallbackAction?.remove();
    },
  };
}
