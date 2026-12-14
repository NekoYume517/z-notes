/**
 * Node view for `image` (N45, HEIC preview fallback).
 *
 * The document keeps the note-relative `src` (so Markdown export stays
 * portable), while the rendered `<img>` gets a resolved `asset:` URL. When the
 * resolver rejects the href, a visible "image unavailable" placeholder is
 * rendered instead of a broken-image icon.
 *
 * WebView2 / Chromium cannot decode HEIC/HEIF, so those assets are converted:
 * the bytes are read from the `asset:` URL, decoded on demand by a dynamically
 * imported browser-side decoder (`heic-decode`, a separate chunk that never
 * loads for ordinary images) and drawn to a JPEG blob URL. The decoded URL is
 * cached per source for the session, so the same photo is converted once.
 *
 * When conversion or decoding still fails, an image `error` event (or the
 * failed decode) replaces the broken-image icon with a compact card that names
 * the problem and offers an "打开" action, which the editor routes through
 * `openUrl` to the OS default application.
 *
 * Styling lives in Editor.css behind `.znote-image`.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { NodeView } from 'prosemirror-view';

import {
  resolveAssetSrc,
  type NodeViewAssetOptions,
} from './assets';

export interface ImageNodeViewOptions extends NodeViewAssetOptions {
  /** "打开" handler for the fallback card; the default is a plain anchor. */
  openUrl?: (url: string) => void;
}

/** Whether a (resolved) URL points at a HEIC/HEIF asset. */
export function isHeicSrc(src: string | null | undefined): boolean {
  const raw = (src ?? '').trim();
  if (raw.length === 0) return false;
  // The percent-encoded asset path keeps the extension at the end; a query or
  // hash is tolerated so `photo.heic?x` is still recognised.
  return /\.(?:heic|heif)(?:[?#]|$)/i.test(raw);
}

interface HeicDecoded {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

type HeicDecoder = (input: { buffer: Uint8Array }) => Promise<HeicDecoded>;

/** One JPEG object URL per resolved HEIC source, reused for the session. */
const heicUrlCache = new Map<string, string>();

/** In-flight conversions, so two views of one photo share the work. */
const heicPending = new Map<string, Promise<string | null>>();

async function loadHeicDecoder(): Promise<HeicDecoder | null> {
  try {
    // Dynamic import keeps the ~2 MB decoder out of the first-screen bundle;
    // Vite emits it as a separate chunk loaded only when a HEIC is seen.
    const mod = (await import('heic-decode')) as {
      default?: HeicDecoder;
    } & HeicDecoder;
    const decode = typeof mod.default === 'function' ? mod.default : mod;
    return typeof decode === 'function' ? decode : null;
  } catch {
    return null;
  }
}

async function readAssetBytes(src: string): Promise<Blob | null> {
  try {
    const response = await fetch(src);
    if (!response.ok) return null;
    const blob = await response.blob();
    return blob.size > 0 ? blob : null;
  } catch {
    // A CSP-blocked or missing asset never breaks the editor; the caller shows
    // the fallback card instead.
    return null;
  }
}

/** Draw the decoded RGBA pixels onto a canvas and encode a JPEG. */
async function pixelsToJpeg(decoded: HeicDecoded): Promise<Blob | null> {
  const { width, height, data } = decoded;
  if (!width || !height) return null;
  const full = document.createElement('canvas');
  full.width = width;
  full.height = height;
  const context = full.getContext('2d');
  if (!context) return null;
  // The decoder may hand back a SharedArrayBuffer-backed view; ImageData
  // requires an ArrayBuffer-backed one, so copy into a fresh view.
  const pixels = new Uint8ClampedArray(data.length);
  pixels.set(data);
  context.putImageData(new ImageData(pixels, width, height), 0, 0);

  // Phones produce 12+ MP photos; cap the preview's long edge so a single
  // HEIC does not hold a 50 MB canvas for the whole session.
  const maxEdge = 2400;
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  let output = full;
  if (scale < 1) {
    const small = document.createElement('canvas');
    small.width = Math.max(1, Math.round(width * scale));
    small.height = Math.max(1, Math.round(height * scale));
    const smallContext = small.getContext('2d');
    if (!smallContext) return null;
    smallContext.drawImage(full, 0, 0, small.width, small.height);
    output = small;
  }
  const jpeg = await new Promise<Blob | null>((resolve) => {
    output.toBlob(resolve, 'image/jpeg', 0.85);
  });
  full.width = 0;
  full.height = 0;
  if (output !== full) {
    output.width = 0;
    output.height = 0;
  }
  return jpeg;
}

/**
 * Decode one HEIC asset into a JPEG object URL.
 *
 * Successes are cached for the session; failures are not cached, so a later
 * mount can retry (e.g. after the file finishes syncing). Never throws.
 */
export function decodeHeicToJpeg(src: string): Promise<string | null> {
  const cached = heicUrlCache.get(src);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = heicPending.get(src);
  if (pending) return pending;

  const job = (async (): Promise<string | null> => {
    const blob = await readAssetBytes(src);
    if (blob === null) return null;
    const decode = await loadHeicDecoder();
    if (decode === null) return null;
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const decoded = await decode({ buffer: bytes });
      const jpeg = await pixelsToJpeg(decoded);
      if (!jpeg) return null;
      const url = URL.createObjectURL(jpeg);
      heicUrlCache.set(src, url);
      return url;
    } catch {
      return null;
    }
  })().finally(() => heicPending.delete(src));

  heicPending.set(src, job);
  return job;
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
  let disposed = false;
  /** Bumped when the desired src changes, so a late decode is discarded. */
  let token = 0;
  /**
   * What the card currently shows. `img` errors only matter in `ok`: while
   * loading / missing the image is hidden, and an error from a stale load must
   * not replace a newer state.
   */
  let state: 'ok' | 'loading' | 'error' | 'missing' = 'missing';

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
    if (next === 'error') dom.setAttribute('data-image-error', 'true');
    else dom.removeAttribute('data-image-error');
    if (next === 'loading') dom.setAttribute('data-image-loading', 'true');
    else dom.removeAttribute('data-image-loading');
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
    link.textContent = '打开';
    link.setAttribute('aria-label', openLabel());
    fallback.append(link);
    fallbackAction = link;
  };

  const showFallback = (loading: boolean): void => {
    const target = src;
    if (target === null) return;
    const heic = isHeicSrc(target);
    fallbackText.textContent = loading
      ? '正在加载 HEIC 图片…'
      : heic
        ? 'HEIC 图片无法直接预览'
        : '图片无法预览';
    fallback.title = altText.length > 0 ? `${altText} — ${fallbackText.textContent}` : '';
    if (loading) {
      fallbackAction?.remove();
      fallbackAction = null;
      actionUrl = null;
    } else {
      renderFallbackAction(target);
    }
    setState(loading ? 'loading' : 'error');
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

    const changed = nextSrc !== src;
    src = nextSrc;
    if (changed) token += 1;

    if (nextSrc !== null && isHeicSrc(nextSrc)) {
      dom.setAttribute('data-heic', 'true');
    } else {
      dom.removeAttribute('data-heic');
    }

    if (nextSrc === null) {
      img.removeAttribute('src');
      fallbackAction?.remove();
      fallbackAction = null;
      actionUrl = null;
      missing.textContent = nextAlt.length > 0 ? `图片无法显示：${nextAlt}` : '图片无法显示';
      setState('missing');
      return;
    }

    if (!isHeicSrc(nextSrc)) {
      fallbackAction?.remove();
      fallbackAction = null;
      actionUrl = null;
      img.src = nextSrc;
      setState('ok');
      return;
    }

    // HEIC: show a decoded copy when the session cache has one, otherwise keep
    // the img hidden (a native decode can only produce a broken icon) and
    // convert on demand.
    const cached = heicUrlCache.get(nextSrc);
    if (cached !== undefined) {
      img.src = cached;
      setState('ok');
      return;
    }

    showFallback(true);
    if (!changed && heicPending.has(nextSrc)) return;
    const requestToken = token;
    void decodeHeicToJpeg(nextSrc).then((url) => {
      if (disposed || requestToken !== token || src !== nextSrc) return;
      if (url !== null) {
        img.src = url;
        setState('ok');
      } else {
        showFallback(false);
      }
    });
  };

  img.addEventListener('error', () => {
    if (disposed || src === null || state !== 'ok') return;
    // Never surface the browser's broken-image icon: replace it with the
    // compact card (HEIC-aware text) and the open action.
    showFallback(false);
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
      // Unrelated transaction updates must not reset the error/decoded state.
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
    destroy(): void {
      disposed = true;
      token += 1;
      // Decoded object URLs stay in the session cache on purpose: other images
      // with the same source reuse them, and revoking here would break those.
    },
  };
}
