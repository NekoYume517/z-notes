/**
 * Node view for `attachment` (N13, media cards N45).
 *
 * The node is an inline atom carrying `href` / `filename` / `mime` / `caption`
 * / `size`. The view derives the card kind from those attributes (via
 * `cardMeta`) and renders:
 *
 * * PDF   — an `<embed type="application/pdf">` preview plus an "打开" link;
 * * audio — a native `<audio controls>` element;
 * * video — a native `<video controls>` element;
 * * other — the compact file chip used before N45.
 *
 * A non-empty `caption` (the non-MIME Markdown title, N48/N54) is shown as a
 * read-only line under the card metadata, so it is visible while editing and
 * on hover rather than only living in the document JSON.
 *
 * The stored `href` stays relative; only the rendered element gets the resolved
 * `asset:` URL. Styling lives in Editor.svelte behind `.znote-attachment`.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { NodeView } from 'prosemirror-view';

import { cardMeta, type AttachmentKind } from '../attachment';
import { resolveAssetSrc, type NodeViewAssetOptions } from './assets';

export interface AttachmentNodeViewOptions extends NodeViewAssetOptions {
  /** Custom "open" handler; the default is a plain anchor. */
  openUrl?: (url: string) => void;
}

const KIND_ICON: Record<AttachmentKind, string> = {
  image: '\u{1F5BC}',
  pdf: '\u{1F4C4}',
  audio: '\u{1F3B5}',
  video: '\u{1F3AC}',
  file: '\u{1F4CE}',
};

function mediaElement(kind: AttachmentKind, url: string | null): HTMLElement | null {
  if (kind === 'pdf') {
    const preview = document.createElement('span');
    preview.className = 'znote-attachment-preview';
    const embed = document.createElement('embed');
    embed.className = 'znote-attachment-pdf';
    embed.setAttribute('type', 'application/pdf');
    if (url !== null) embed.setAttribute('src', url);
    preview.appendChild(embed);
    return preview;
  }
  if (kind === 'audio') {
    const audio = document.createElement('audio');
    audio.className = 'znote-attachment-audio';
    audio.controls = true;
    audio.preload = 'metadata';
    if (url !== null) audio.setAttribute('src', url);
    return audio;
  }
  if (kind === 'video') {
    const video = document.createElement('video');
    video.className = 'znote-attachment-video';
    video.controls = true;
    video.preload = 'metadata';
    if (url !== null) video.setAttribute('src', url);
    return video;
  }
  return null;
}

function openAction(
  url: string,
  title: string,
  options: AttachmentNodeViewOptions,
): HTMLElement {
  if (options.openUrl) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'znote-attachment-open';
    button.textContent = '打开';
    button.setAttribute('aria-label', `打开 ${title}`);
    button.addEventListener('click', (event) => {
      event.preventDefault();
      options.openUrl?.(url);
    });
    return button;
  }
  const link = document.createElement('a');
  link.className = 'znote-attachment-open';
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = '打开';
  link.setAttribute('aria-label', `打开 ${title}`);
  return link;
}

export function createAttachmentNodeView(
  node: PMNode,
  _view: unknown,
  _getPos: unknown,
  options: AttachmentNodeViewOptions = {},
): NodeView {
  let current = node;

  const dom = document.createElement('span');
  dom.className = 'znote-attachment';

  const render = (next: PMNode): void => {
    const filename = String(next.attrs.filename ?? '') || '附件';
    const mime = String(next.attrs.mime ?? '');
    const href = String(next.attrs.href ?? '');
    const caption = String(next.attrs.caption ?? '');
    const rawSize = next.attrs.size;
    const size = typeof rawSize === 'number' ? rawSize : null;
    const meta = cardMeta({ filename, mime, size, href });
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
    const media = mediaElement(meta.kind, url);
    if (media !== null) children.push(media);
    if (url !== null) children.push(openAction(url, meta.title, options));

    dom.replaceChildren(...children);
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
      // Let the media controls and the open link receive clicks instead of
      // ProseMirror turning them into a node selection.
      const target = event.target;
      if (!(target instanceof Element)) return false;
      return target.closest('a, audio, video, embed') !== null;
    },
  };
}
