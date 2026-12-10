/**
 * Node view for `image` (N45).
 *
 * The document keeps the note-relative `src` (so Markdown export stays
 * portable), while the rendered `<img>` gets a resolved `asset:` URL. When the
 * resolver rejects the href, a visible "image unavailable" placeholder is
 * rendered instead of a broken-image icon.
 *
 * Styling lives in Editor.svelte behind `.znote-image`.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { NodeView } from 'prosemirror-view';

import {
  resolveAssetSrc,
  type NodeViewAssetOptions,
} from './assets';

export type ImageNodeViewOptions = NodeViewAssetOptions;

export function createImageNodeView(
  node: PMNode,
  _view: unknown,
  _getPos: unknown,
  options: ImageNodeViewOptions = {},
): NodeView {
  let current = node;

  const dom = document.createElement('span');
  dom.className = 'znote-image';

  const img = document.createElement('img');
  img.className = 'znote-image-el';

  const missing = document.createElement('span');
  missing.className = 'znote-image-missing';

  dom.append(img, missing);

  const render = (next: PMNode): void => {
    const alt = String(next.attrs.alt ?? '');
    const title = next.attrs.title == null ? '' : String(next.attrs.title);
    const href = String(next.attrs.src ?? '');
    const src = resolveAssetSrc(options.resolveAsset, href);

    img.alt = alt;
    if (title.length > 0) {
      img.title = title;
    } else {
      img.removeAttribute('title');
    }

    if (src !== null) {
      img.src = src;
      img.hidden = false;
      missing.hidden = true;
      dom.removeAttribute('data-missing');
    } else {
      img.removeAttribute('src');
      img.hidden = true;
      missing.hidden = false;
      missing.textContent = alt.length > 0 ? `图片无法显示：${alt}` : '图片无法显示';
      dom.setAttribute('data-missing', 'true');
    }

    if (alt.length > 0) {
      dom.setAttribute('data-alt', alt);
    } else {
      dom.removeAttribute('data-alt');
    }
  };

  render(current);

  return {
    dom,
    update(updated: PMNode): boolean {
      if (updated.type !== current.type) return false;
      current = updated;
      render(updated);
      return true;
    },
    ignoreMutation(): boolean {
      return true;
    },
  };
}
