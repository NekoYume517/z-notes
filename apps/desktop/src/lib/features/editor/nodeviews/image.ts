/**
 * Node view for `image` (N45).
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
 * Styling lives in Editor.css behind `.znote-image`.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { NodeView } from 'prosemirror-view';

import { resolveAssetSrc, type NodeViewAssetOptions } from './assets';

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
  _view: unknown,
  _getPos: unknown,
  options: ImageNodeViewOptions = {},
): NodeView {
  let current = node;
  let src: string | null = null;
  let altText = '';
  let state: 'ok' | 'missing' | 'error' = 'missing';

  const dom = document.createElement('span');
  dom.className = 'znote-image';

  const img = document.createElement('img');
  img.className = 'znote-image-el';

  const missing = document.createElement('span');
  missing.className = 'znote-image-missing';

  const fallback = document.createElement('span');
  fallback.className = 'znote-image-fallback';
  const fallbackText = document.createElement('span');
  fallbackText.className = 'znote-image-fallback-text';
  fallback.append(fallbackText);

  let fallbackAction: HTMLElement | null = null;
  let actionUrl: string | null = null;

  dom.append(img, missing, fallback);

  const setState = (next: typeof state): void => {
    state = next;
    if (next === 'error') {
      dom.setAttribute('data-image-error', 'true');
    } else {
      dom.removeAttribute('data-image-error');
    }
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
    const nextSrc = resolveAssetSrc(options.resolveAsset, href);

    altText = nextAlt;
    img.alt = nextAlt;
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

    img.src = nextSrc;
    setState('ok');
  };

  img.addEventListener('error', () => {
    if (src === null || state !== 'ok') return;
    // Never surface the browser's broken-image icon: replace it with the
    // compact card and the open action.
    showFallback();
  });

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
      // Let the "打开" action receive clicks instead of selecting the node.
      const target = event.target;
      return target instanceof Element && target.closest('.znote-image-fallback') !== null;
    },
  };
}
