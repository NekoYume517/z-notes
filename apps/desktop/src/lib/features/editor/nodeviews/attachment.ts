/**
 * Node view for `attachment` (N13, media cards N45, video width handle N-new).
 *
 * The node is an inline atom carrying `href` / `filename` / `mime` / `caption`
 * / `size`. The view derives the card kind from those attributes (via
 * `cardMeta`; the file extension is the fallback when the Markdown title was
 * not a MIME type) and renders:
 *
 * * PDF   — an `<embed type="application/pdf">` preview plus an "打开" link;
 * * audio — a native `<audio controls>` element;
 * * video — a native `<video controls playsinline preload="metadata">` player,
 *           so a video plays inline instead of showing only a file chip;
 * * other — the compact file chip used before N45.
 *
 * Video width
 * -----------
 * A video card can be resized with the separator on its right edge. The width
 * is persisted on the stored `href` as a trailing `#znotes-w=<px>` fragment
 * (`assets/clip.mp4#znotes-w=600`), exactly like images, so the Markdown
 * destination stays an ordinary file link. The live drag previews the width on
 * the `<video>` element; one `setNodeMarkup` transaction commits it on
 * pointerup. Audio/PDF cards keep their fixed layout.
 *
 * A non-empty `caption` (the non-MIME Markdown title, N48/N54) is shown as a
 * read-only line under the card metadata, so it is visible while editing and
 * on hover rather than only living in the document JSON.
 *
 * The stored `href` stays relative; only the rendered element gets the resolved
 * `asset:` URL (the resolver strips the width fragment before joining a path).
 * Styling lives in Editor.css behind `.znote-attachment`.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView, NodeView } from 'prosemirror-view';

import { ICONS, type IconName } from '../../../design/icon/icons';
import { basename, cardMeta, type AttachmentKind } from '../attachment';
import { parseWidthRef, stripWidthRef, withWidthRef } from '../md/attachment-markdown';
import { onAttachmentsUpdated } from '../attachmentEvents';
import { resolveAssetSrc, type NodeViewAssetOptions } from './assets';
import { observeNearViewport } from '../lazyVisibility';
import {
  attachWidthResizer,
  DEFAULT_MAX_WIDTH,
  measureContentWidth,
  MIN_VIDEO_WIDTH,
} from './resize';

export interface AttachmentNodeViewOptions extends NodeViewAssetOptions {
  /** Custom "open" handler; the default is a plain anchor. */
  openUrl?: (url: string) => void;
  /** Reveal the attachment file in the system file manager. */
  revealUrl?: (url: string, filename: string) => void;
  /** Export the attachment to a user-chosen path. */
  exportAttachment?: (url: string, filename: string) => void | Promise<void>;
  /** Resolve a reopened attachment's byte size from the vault database. */
  resolveAttachmentSize?: (href: string, filename: string) => number | null;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function iconSvg(name: IconName, size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.flex = 'none';
  for (const d of ICONS[name].paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

const KIND_ICON: Record<AttachmentKind, string> = {
  image: '\u{1F5BC}',
  pdf: '\u{1F4C4}',
  audio: '\u{1F3B5}',
  video: '\u{1F3AC}',
  file: '\u{1F4CE}',
};

function mediaElement(kind: AttachmentKind): HTMLElement | null {
  if (kind === 'pdf') {
    const preview = document.createElement('span');
    preview.className = 'znote-attachment-preview';
    const embed = document.createElement('embed');
    embed.className = 'znote-attachment-pdf';
    embed.setAttribute('type', 'application/pdf');
    preview.appendChild(embed);
    return preview;
  }
  if (kind === 'audio') {
    const audio = document.createElement('audio');
    audio.className = 'znote-attachment-audio';
    audio.controls = true;
    audio.preload = 'none';
    return audio;
  }
  if (kind === 'video') {
    const video = document.createElement('video');
    video.className = 'znote-attachment-video';
    video.controls = true;
    // `playsinline` keeps iOS/WebView media playing inside the note instead of
    // going full screen; the src/preload are only activated when the card is
    // near the viewport so offscreen media is not downloaded or decoded.
    video.setAttribute('playsinline', '');
    video.preload = 'none';
    return video;
  }
  return null;
}

function mediaTarget(kind: AttachmentKind, media: HTMLElement): HTMLElement {
  if (kind === 'pdf') return media.querySelector('embed') ?? media;
  return media;
}

type AttachmentActionHandler = () => void | Promise<void>;

function actionButton(
  className: string,
  icon: IconName,
  ariaLabel: string,
  hint: string,
  handler: AttachmentActionHandler,
): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `znote-attachment-action ${className}`;
  button.setAttribute('aria-label', ariaLabel);
  button.title = hint;
  button.appendChild(iconSvg(icon));
  button.addEventListener('click', (event) => {
    event.preventDefault();
    try {
      const result = handler();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => {});
      }
    } catch {
      // The host callback owns user-facing error reporting.
    }
  });
  return button;
}

function attachmentActions(
  url: string,
  title: string,
  options: AttachmentNodeViewOptions,
): HTMLElement {
  const actions = document.createElement('span');
  actions.className = 'znote-attachment-actions';

  actions.appendChild(
    actionButton(
      'znote-attachment-reveal',
      'open-in-folder',
      `在文件夹中打开 ${title}`,
      '在文件夹中打开',
      () => options.revealUrl?.(url, title),
    ),
  );

  if (options.openUrl) {
    actions.appendChild(
      actionButton(
        'znote-attachment-open',
        'open-external',
        `打开 ${title}`,
        '打开',
        () => options.openUrl?.(url),
      ),
    );
  } else {
    const link = document.createElement('a');
    link.className = 'znote-attachment-action znote-attachment-open';
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.setAttribute('aria-label', `打开 ${title}`);
    link.title = '打开';
    link.appendChild(iconSvg('open-external'));
    actions.appendChild(link);
  }

  actions.appendChild(
    actionButton(
      'znote-attachment-export',
      'export',
      `导出 ${title}`,
      '导出',
      () => options.exportAttachment?.(url, title),
    ),
  );

  return actions;
}

export function createAttachmentNodeView(
  node: PMNode,
  view: EditorView | null,
  getPos: (() => number | undefined) | null,
  options: AttachmentNodeViewOptions = {},
): NodeView {
  let current = node;
  let videoEl: HTMLVideoElement | null = null;
  let mediaEl: HTMLElement | null = null;
  let mediaKind: AttachmentKind | null = null;
  let mediaUrl: string | null = null;
  let near = false;
  let destroyedNodeView = false;
  /** Width read from the stored href; the drag preview does not change it. */
  let explicitWidth: number | null = null;

  const dom = document.createElement('span');
  dom.className = 'znote-attachment';

  const resizeHandle = document.createElement('span');
  resizeHandle.className = 'znote-resize-handle';
  resizeHandle.setAttribute('role', 'separator');
  resizeHandle.setAttribute('aria-label', '调整视频宽度');
  resizeHandle.setAttribute('aria-orientation', 'vertical');
  resizeHandle.setAttribute('title', '拖动调整视频宽度');
  resizeHandle.draggable = false;
  resizeHandle.hidden = true;

  const storedHref = (): string => String(current.attrs.href ?? '');

  /** Attach or detach media sources based on viewport proximity. */
  const syncMediaSource = (): void => {
    if (!mediaEl || !mediaKind || mediaUrl === null) return;
    const target = mediaTarget(mediaKind, mediaEl);
    if (near) {
      if (target.getAttribute('src') !== mediaUrl) target.setAttribute('src', mediaUrl);
      if (mediaKind === 'audio' || mediaKind === 'video') {
        mediaEl.setAttribute('preload', 'metadata');
      }
      mediaEl.dataset.lazy = 'false';
    } else {
      if (target.hasAttribute('src')) target.removeAttribute('src');
      if (mediaKind === 'audio' || mediaKind === 'video') {
        mediaEl.setAttribute('preload', 'none');
      }
      mediaEl.dataset.lazy = 'true';
    }
  };

  const visibility = observeNearViewport(
    dom,
    () => {
      if (destroyedNodeView || near) return;
      near = true;
      syncMediaSource();
    },
    { rootMargin: '900px 0px' },
  );

  // A synced attachment may have just arrived on disk, or a browser session
  // token may have rotated: re-resolve the stored href before re-assigning the
  // media source so a failed player does not keep retrying a stale token URL.
  const unsubscribeAttachments = onAttachmentsUpdated(() => {
    if (destroyedNodeView || near === false || !mediaEl || !mediaKind) return;
    const nextUrl = resolveAssetSrc(options.resolveAsset, String(current.attrs.href ?? ''));
    if (nextUrl === null) return;
    mediaUrl = nextUrl;
    const target = mediaTarget(mediaKind, mediaEl);
    target.removeAttribute('src');
    syncMediaSource();
  });

  /** Size the rendered player only; the stored href is untouched until commit. */
  const applyVideoWidth = (width: number | null): void => {
    const video = videoEl;
    if (video === null) return;
    if (width === null) {
      video.style.width = '';
      video.style.maxWidth = '';
      // Let the stylesheet's `flex: 1 1 100%` take over again.
      video.style.flex = '';
    } else {
      video.style.width = `${Math.round(width)}px`;
      video.style.maxWidth = '100%';
      // An explicit width must beat the flex-basis: 100% default, otherwise
      // the player would keep filling the card.
      video.style.flex = '0 0 auto';
    }
  };

  const currentVideoWidth = (): number => {
    if (explicitWidth !== null) return explicitWidth;
    const rect = videoEl?.getBoundingClientRect().width ?? 0;
    if (rect > 0) return rect;
    return DEFAULT_MAX_WIDTH;
  };

  const commitWidth = (width: number): void => {
    const pos = getPos?.();
    if (view === null || pos === undefined) return;
    const before = storedHref();
    const next = withWidthRef(before, width);
    if (next === before) return;
    // Keep the local model in step even if the host does not echo updates.
    explicitWidth = width;
    view.dispatch(
      view.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, href: next }),
    );
  };

  /**
   * The width a player can actually occupy: the reading column minus the card's
   * padding and border, so `video.style.width === storedWidth` at every step.
   * Measured once — the card chrome is fixed by the stylesheet.
   */
  let chromeInset: number | null = null;
  const maxVideoWidth = (): number => {
    const available = measureContentWidth(dom, view?.dom ?? null);
    if (chromeInset === null) {
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(dom) : null;
      const px = (value: string | undefined): number => Number.parseFloat(value ?? '') || 0;
      chromeInset = style
        ? px(style.paddingLeft) +
          px(style.paddingRight) +
          px(style.borderLeftWidth) +
          px(style.borderRightWidth)
        : 0;
    }
    return Math.max(MIN_VIDEO_WIDTH, Math.round(available - chromeInset));
  };

  const disposeResizer = attachWidthResizer({
    handle: resizeHandle,
    container: dom,
    min: MIN_VIDEO_WIDTH,
    max: maxVideoWidth,
    currentWidth: currentVideoWidth,
    preview: applyVideoWidth,
    commit: commitWidth,
    cancel: () => applyVideoWidth(explicitWidth),
  });

  const render = (next: PMNode): void => {
    const rawFilename = String(next.attrs.filename ?? '');
    const mime = String(next.attrs.mime ?? '');
    const href = String(next.attrs.href ?? '');
    const caption = String(next.attrs.caption ?? '');
    const rawSize = next.attrs.size;
    // A missing filename falls back to the path's last segment (with the
    // width fragment removed) so the card never displays `clip.mp4#znotes-w=…`.
    const filename = rawFilename || basename(stripWidthRef(href)) || '附件';
    // Size is not stored in Markdown: prefer the node's own value (fresh
    // import / HTML paste), then the shell's database-backed lookup for a
    // reopened note, and finally leave it unknown (never a fake `0 B`).
    let size: number | null =
      typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0
        ? rawSize
        : null;
    if (size === null) {
      const resolved = options.resolveAttachmentSize?.(href, filename);
      if (typeof resolved === 'number' && Number.isFinite(resolved) && resolved >= 0) {
        size = resolved;
      }
    }
    const meta = cardMeta({ filename, mime, size, href: stripWidthRef(href) });
    const url = resolveAssetSrc(options.resolveAsset, href);

    dom.dataset.kind = meta.kind;
    dom.dataset.filename = filename;
    if (caption.length > 0) dom.dataset.caption = caption;
    else delete dom.dataset.caption;
    dom.title = caption.length > 0 ? `${filename} — ${caption}` : filename;

    const icon = document.createElement('span');
    icon.className = 'znote-attachment-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = KIND_ICON[meta.kind];

    const body = document.createElement('span');
    body.className = 'znote-attachment-body';

    const name = document.createElement('span');
    name.className = 'znote-attachment-name';
    name.textContent = meta.title;

    const subtitle = document.createElement('span');
    subtitle.className = 'znote-attachment-meta';
    subtitle.textContent = meta.subtitle;

    body.append(name, subtitle);

    if (caption.length > 0) {
      const captionEl = document.createElement('span');
      captionEl.className = 'znote-attachment-caption';
      captionEl.textContent = caption;
      body.append(captionEl);
    }

    const children: Node[] = [icon, body];
    if (url !== null) {
      children.push(attachmentActions(url, meta.title, options));
    }
    const media = mediaElement(meta.kind);
    if (media !== null) children.push(media);

    explicitWidth = meta.kind === 'video' ? parseWidthRef(href) : null;
    videoEl = meta.kind === 'video' ? (media as HTMLVideoElement | null) : null;
    const resizable = meta.kind === 'video' && url !== null;
    if (resizable) {
      children.push(resizeHandle);
      dom.dataset.resizable = 'true';
    } else {
      delete dom.dataset.resizable;
    }
    resizeHandle.hidden = !resizable;

    dom.replaceChildren(...children);
    mediaEl = media;
    mediaKind = meta.kind;
    mediaUrl = url;
    syncMediaSource();
    applyVideoWidth(explicitWidth);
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
    stopEvent(event: Event): boolean {
      // Let the media controls, the resize handle and the open link receive
      // clicks instead of ProseMirror turning them into a node selection.
      const target = event.target;
      if (!(target instanceof Element)) return false;
      return target.closest('a, button, audio, video, embed, .znote-resize-handle') !== null;
    },
    destroy(): void {
      destroyedNodeView = true;
      unsubscribeAttachments();
      visibility.destroy();
      disposeResizer();
      videoEl = null;
      mediaEl = null;
      mediaUrl = null;
    },
  };
}
