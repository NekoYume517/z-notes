/**
 * Node-view registry for the Z-Notes editor (N13, asset-aware from N45).
 *
 * Maps node type names to ProseMirror node-view constructors. Editor.svelte
 * calls {@link createNodeViews} with an asset resolver bound to the open vault;
 * `nodeViews` remains the resolver-free default for static rendering and the
 * existing structural tests.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView, NodeView, NodeViewConstructor } from 'prosemirror-view';

import { createAttachmentNodeView } from './attachment';
import { createCalloutNodeView } from './callout';
import { createCodeBlockNodeView } from './codeBlock';
import { createDetailsNodeView } from './details';
import { createImageNodeView } from './image';
import { createMathBlockNodeView, createMathInlineNodeView } from './math';
import { createTableNodeView, createTableRowNodeView } from './table';
import { createTaskItemNodeView } from './taskItem';
import { createWikiEmbedNodeView } from './wikiEmbed';
import type { NodeViewAssetOptions } from './assets';
import type { WikiEmbedResolution } from '../wikiEmbed';

export type EditorNodeViewConstructor = (
  node: PMNode,
  view: EditorView,
  getPos: () => number | undefined,
) => NodeView;

export interface NodeViewOptions extends NodeViewAssetOptions {
  /** Custom "open" handler for attachment cards; defaults to a plain anchor. */
  openUrl?: (url: string) => void;
  /** Reveal an attachment in the system file manager. */
  revealUrl?: (url: string, filename: string) => void;
  /** Export an attachment to a user-chosen path. */
  exportAttachment?: (url: string, filename: string) => void | Promise<void>;
  /** Resolve a reopened attachment's byte size from the vault database. */
  resolveAttachmentSize?: (href: string, filename: string) => number | null;
  /** Resolve an `![[…]]` embed target for the open note. */
  resolveEmbed?: (raw: string) => Promise<WikiEmbedResolution>;
  /** Open the note behind a clicked embed card (with heading/block metadata). */
  onOpenWikiEmbedNote?: (
    noteId: number,
    target?: { heading?: string | null; block?: string | null },
  ) => void;
}

/** Build a registry whose attachment/image views resolve `asset:` URLs. */
export function createNodeViews(options: NodeViewOptions = {}): Record<string, NodeViewConstructor> {
  return {
    task_item: createTaskItemNodeView,
    attachment: (node, view, getPos) =>
      createAttachmentNodeView(node, view, getPos, options),
    code_block: createCodeBlockNodeView,
    callout: createCalloutNodeView,
    details: createDetailsNodeView,
    image: (node, view, getPos) => createImageNodeView(node, view, getPos, options),
    math_inline: createMathInlineNodeView,
    math_block: createMathBlockNodeView,
    table: createTableNodeView,
    table_row: createTableRowNodeView,
    wiki_embed: (node, view, getPos) =>
      createWikiEmbedNodeView(node, view, getPos, {
        resolveAsset: options.resolveAsset,
        resolveEmbed: options.resolveEmbed,
        onOpenNote: options.onOpenWikiEmbedNote,
        openUrl: options.openUrl,
      }),
  };
}

/** Resolver-free default registry (relative hrefs render as-is). */
export const nodeViews: Record<string, NodeViewConstructor> = createNodeViews();

export {
  createAttachmentNodeView,
  createCalloutNodeView,
  createCodeBlockNodeView,
  createDetailsNodeView,
  createImageNodeView,
  createMathBlockNodeView,
  createMathInlineNodeView,
  createTableNodeView,
  createTableRowNodeView,
  createTaskItemNodeView,
  createWikiEmbedNodeView,
};
