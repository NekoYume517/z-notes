/**
 * Node view for `wiki_embed` (`![[…]]` transclusions).
 *
 * Resolves the target through a host-supplied resolver (the shell wraps the
 * backend `resolve_wiki_embed` command) and renders one of:
 *
 *  * a note card (title + excerpt / heading section / `^block` paragraph) that
 *    opens the note on click (scrolling to the heading through the shell);
 *  * an image or file card for a source-note attachment;
 *  * a warning card for a missing target.
 *
 * The card refreshes itself when a note is saved (`znotes:note-saved` window
 * event), when the window regains focus and when the page becomes visible
 * again, so embedded content stays in step with its source without reopening
 * the note. Stale async resolutions are discarded with a sequence counter.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView, NodeView } from 'prosemirror-view';

import { ICONS, type IconName } from '../../../design/icon/icons';
import { cardMeta } from '../attachment';
import { onAttachmentsUpdated } from '../attachmentEvents';
import { resolveAssetSrc, type NodeViewAssetOptions } from './assets';
import type { WikiEmbedResolution } from '../wikiEmbed';
import { observeNearViewport } from '../lazyVisibility';

const SVG_NS = 'http://www.w3.org/2000/svg';

function iconSvg(name: IconName, size: number): SVGSVGElement {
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
  for (const d of ICONS[name].paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

export interface WikiEmbedNodeViewOptions extends NodeViewAssetOptions {
  /** Resolve one raw `![[…]]` token; resolves `missing` when unavailable. */
  resolveEmbed?: (raw: string) => Promise<WikiEmbedResolution>;
  /** Open the embedded note (with heading/block metadata) on click. */
  onOpenNote?: (
    noteId: number,
    target?: { heading?: string | null; block?: string | null },
  ) => void;
  /** Open an embedded attachment's resolved URL (or stored href). */
  openUrl?: (url: string) => void;
}

function makeSpan(className: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = className;
  return span;
}

export function createWikiEmbedNodeView(
  node: PMNode,
  _view: EditorView | null,
  _getPos: (() => number | undefined) | null,
  options: WikiEmbedNodeViewOptions = {},
): NodeView {
  let current = node;
  let destroyed = false;
  let seq = 0;
  let resolved: WikiEmbedResolution | null = null;
  let near = false;

  const dom = document.createElement('span');
  dom.className = 'znote-wiki-embed';
  dom.setAttribute('contenteditable', 'false');
  dom.setAttribute('data-wiki-embed', String(current.attrs.raw ?? ''));

  const rawOf = (): string => String(current.attrs.raw ?? '');

  function clear(): void {
    dom.replaceChildren();
    dom.removeAttribute('data-embed-kind');
    dom.removeAttribute('data-target');
    dom.removeAttribute('role');
    dom.removeAttribute('tabindex');
    dom.removeAttribute('title');
  }

  function activate(): void {
    if (!resolved) return;
    if (resolved.kind === 'note' && typeof resolved.note_id === 'number') {
      options.onOpenNote?.(resolved.note_id, {
        heading: resolved.heading ?? null,
        block: resolved.block ?? null,
      });
      return;
    }
    if (resolved.kind === 'attachment' && resolved.attachment) {
      const url =
        resolveAssetSrc(options.resolveAsset, resolved.attachment.href) ??
        resolved.attachment.href;
      options.openUrl?.(url);
    }
  }

  function activateProps(): void {
    dom.setAttribute('role', 'link');
    dom.setAttribute('tabindex', '0');
  }

  function renderLoading(): void {
    clear();
    dom.setAttribute('data-embed-kind', 'loading');
    dom.setAttribute('aria-busy', 'true');
    const loading = makeSpan('znote-wiki-embed-loading');
    loading.textContent = '正在加载嵌入内容…';
    dom.appendChild(loading);
  }

  function renderMissing(target: string): void {
    clear();
    dom.removeAttribute('aria-busy');
    dom.setAttribute('data-embed-kind', 'missing');
    dom.setAttribute('data-target', target);
    dom.setAttribute('title', `未找到嵌入的笔记或附件《${target}》`);
    const card = makeSpan('znote-wiki-embed-missing');
    card.appendChild(iconSvg('file', 15));
    const text = makeSpan('znote-wiki-embed-missing-text');
    text.textContent = `未找到嵌入的笔记或附件《${target}》`;
    card.appendChild(text);
    dom.appendChild(card);
  }

  function renderNote(result: WikiEmbedResolution): void {
    clear();
    dom.removeAttribute('aria-busy');
    dom.setAttribute('data-embed-kind', 'note');
    dom.setAttribute('data-target', result.target);
    dom.setAttribute('title', '点击打开笔记');
    activateProps();

    const card = makeSpan('znote-wiki-embed-card');
    const head = makeSpan('znote-wiki-embed-head');
    head.appendChild(iconSvg('file', 15));
    const title = makeSpan('znote-wiki-embed-title');
    title.textContent = result.title || result.target;
    head.appendChild(title);
    const anchor = result.heading
      ? `#${result.heading}`
      : result.block
        ? `^${result.block}`
        : '';
    if (anchor) {
      const anchorEl = makeSpan('znote-wiki-embed-anchor');
      anchorEl.textContent = anchor;
      head.appendChild(anchorEl);
    }
    card.appendChild(head);

    const body = makeSpan('znote-wiki-embed-excerpt');
    body.textContent = result.excerpt.trim().length > 0 ? result.excerpt : '（空笔记）';
    card.appendChild(body);

    const hint = makeSpan('znote-wiki-embed-hint');
    hint.textContent = '点击打开';
    card.appendChild(hint);
    dom.appendChild(card);
  }

  function renderAttachment(result: WikiEmbedResolution): void {
    clear();
    dom.removeAttribute('aria-busy');
    const attachment = result.attachment!;
    const kind = attachment.attachment_kind || 'file';
    dom.setAttribute('data-embed-kind', kind);
    dom.setAttribute('data-target', result.target);
    dom.setAttribute('title', '点击打开附件');
    activateProps();

    if (kind === 'image') {
      const src = resolveAssetSrc(options.resolveAsset, attachment.href);
      if (src) {
        const img = document.createElement('img');
        img.className = 'znote-wiki-embed-image';
        img.src = src;
        img.alt = result.target || attachment.filename;
        img.loading = 'lazy';
        dom.appendChild(img);
        return;
      }
    }

    const meta = cardMeta({
      filename: result.target || attachment.filename,
      mime: attachment.mime,
      size: attachment.size,
      kind,
      href: attachment.href,
    });
    const card = makeSpan('znote-wiki-embed-file');
    const iconBox = makeSpan('znote-wiki-embed-file-icon');
    iconBox.appendChild(iconSvg(kind === 'file' ? 'attachment' : 'file', 16));
    card.appendChild(iconBox);
    const info = makeSpan('znote-wiki-embed-file-info');
    const name = makeSpan('znote-wiki-embed-file-name');
    name.textContent = meta.title;
    const subtitle = makeSpan('znote-wiki-embed-file-meta');
    subtitle.textContent = meta.subtitle;
    info.append(name, subtitle);
    card.appendChild(info);
    dom.appendChild(card);
  }

  function renderResolution(result: WikiEmbedResolution): void {
    resolved = result;
    if (result.kind === 'note') {
      if (typeof result.note_id === 'number') {
        renderNote(result);
      } else {
        renderMissing(result.target);
      }
      return;
    }
    if (result.kind === 'attachment' && result.attachment) {
      renderAttachment(result);
      return;
    }
    renderMissing(result.target || rawOf());
  }

  async function resolve(showLoading: boolean): Promise<void> {
    const raw = rawOf();
    const mySeq = ++seq;
    if (showLoading) renderLoading();
    if (!options.resolveEmbed) {
      if (mySeq === seq && !destroyed) renderMissing(raw);
      return;
    }
    try {
      const result = await options.resolveEmbed(raw);
      if (destroyed || mySeq !== seq) return;
      renderResolution(result);
    } catch {
      if (destroyed || mySeq !== seq) return;
      renderMissing(raw);
    }
  }

  function refresh(): void {
    // Only embeds that have actually been mounted near the viewport refresh
    // on focus / save / visibility events; offscreen cards stay untouched.
    if (destroyed || !resolved || !near) return;
    void resolve(false);
  }

  function onClick(event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    activate();
  }
  function onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      activate();
    }
  }
  function onSaved(): void {
    refresh();
  }
  function onFocus(): void {
    refresh();
  }
  function onVisibility(): void {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') refresh();
  }

  function onAttachmentsRefreshed(): void {
    if (destroyed || !resolved || resolved.kind !== 'attachment' || !resolved.attachment) return;
    const img = dom.querySelector<HTMLImageElement>('img.znote-wiki-embed-image');
    if (!img) return;
    const src = resolveAssetSrc(options.resolveAsset, resolved.attachment.href);
    if (!src) return;
    img.removeAttribute('src');
    img.src = src;
  }

  dom.addEventListener('click', onClick);
  dom.addEventListener('keydown', onKeyDown);
  const unsubscribeAttachments = onAttachmentsUpdated(onAttachmentsRefreshed);
  if (typeof window !== 'undefined') {
    window.addEventListener('znotes:note-saved', onSaved);
    window.addEventListener('focus', onFocus);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }

  renderLoading();
  const visibility = observeNearViewport(
    dom,
    () => {
      if (destroyed || near) return;
      near = true;
      if (!resolved) void resolve(true);
    },
    { rootMargin: '900px 0px' },
  );

  return {
    dom,
    update(updated: PMNode): boolean {
      if (updated.type !== current.type) return false;
      const before = rawOf();
      current = updated;
      if (rawOf() !== before) {
        dom.setAttribute('data-wiki-embed', rawOf());
        resolved = null;
        if (near) {
          void resolve(true);
        } else {
          renderLoading();
        }
      }
      return true;
    },
    stopEvent(event: Event): boolean {
      return event.target instanceof Node && dom.contains(event.target);
    },
    ignoreMutation(): boolean {
      return true;
    },
    destroy(): void {
      destroyed = true;
      seq += 1;
      unsubscribeAttachments();
      visibility.destroy();
      dom.removeEventListener('click', onClick);
      dom.removeEventListener('keydown', onKeyDown);
      if (typeof window !== 'undefined') {
        window.removeEventListener('znotes:note-saved', onSaved);
        window.removeEventListener('focus', onFocus);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    },
  };
}

export default createWikiEmbedNodeView;
