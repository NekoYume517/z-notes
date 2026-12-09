/**
 * Data types shared by the Z-Notes mind-map feature (node N24).
 *
 * The tree shape below is **simple-mind-map's own node format** — the same
 * object passed to `new MindMap({ data })` and returned by
 * `mindMap.getData(false)`. We deliberately do not invent a parallel schema:
 * Markdown `#…######` / list structure <-> this tree <-> the library, both
 * directions of the boundary use exactly `{ data, children }`.
 *
 *   {
 *     data: { text: '根节点', ...library-managed props (uid, expand, style…) },
 *     children: [ … ]
 *   }
 */
export interface MindMapNodeData {
  /** The visible node label. */
  text: string;
  /** Anything else the library stores on a node (uid, expand, style, note…). */
  [key: string]: unknown;
}

export interface MindMapNode {
  data: MindMapNodeData;
  children: MindMapNode[];
}

/** Create a library-shaped leaf node. */
export function createNode(text: string): MindMapNode {
  return { data: { text }, children: [] };
}

/** The subset of the simple-mind-map instance this feature actually calls. */
export interface MindMapInstance {
  on(event: string, handler: (...args: unknown[]) => void): void;
  getData(withConfig?: boolean): MindMapNode;
  setData(data: MindMapNode): void;
  export(type: string, isDownload?: boolean, fileName?: string): Promise<unknown>;
  destroy(): void;
}
