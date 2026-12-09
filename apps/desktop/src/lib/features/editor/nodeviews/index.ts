/**
 * Node-view registry for the Z-Notes editor (N13).
 *
 * Maps node type names to ProseMirror node-view constructors. Editor.svelte
 * passes this straight into `new EditorView({ nodeViews })`. Nodes without a
 * custom view fall back to the schema's `toDOM`.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView, NodeView, NodeViewConstructor } from 'prosemirror-view';

import { createAttachmentNodeView } from './attachment';
import { createTaskItemNodeView } from './taskItem';

export type EditorNodeViewConstructor = (
  node: PMNode,
  view: EditorView,
  getPos: () => number | undefined,
) => NodeView;

export const nodeViews: Record<string, NodeViewConstructor> = {
  task_item: createTaskItemNodeView,
  attachment: createAttachmentNodeView,
};

export { createAttachmentNodeView, createTaskItemNodeView };
