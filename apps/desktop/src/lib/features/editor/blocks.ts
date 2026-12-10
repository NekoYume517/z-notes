/**
 * Stored block tree -> Markdown (node N63).
 *
 * A note is stored as a list of blocks, each with an optional `parent_block_id`
 * and a `sort` among its siblings. `blocks_for_node` returns them ordered by
 * `(parent_block_id, sort, id)` — NULL parents first, so every top-level block
 * precedes every child. Rendering that list sequentially therefore flattens
 * the document and moves all children to the end.
 *
 * This module rebuilds the tree first (`parent_block_id`), orders siblings by
 * `(sort, id)` and only then spells each block as Markdown:
 *
 * * a list item's children are indented to the item's content column;
 * * a quote's content and children share one `>`-prefixed block;
 * * tables are emitted as their stored GFM source (the Markdown layer models a
 *   table as a `raw_block`, so there is nothing to re-derive);
 * * task state, heading level and code language come from `props`.
 *
 * Degradation is total, never throwing and never dropping content: a child
 * whose parent is not in the note, and a parent chain that loops, are promoted
 * to the top level and reported as {@link BlockTreeIssue}s.
 *
 * Module boundary: pure string/data logic with no ProseMirror or markdown-it
 * import, so the shell may statically import it without pulling the lazy
 * editor chunk into the first-paint bundle.
 */

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The subset of a stored block this module needs. `NoteBlockDto` (the IPC
 * shape) is structurally assignable, and tests can build one without a `uid`
 * or node id.
 */
export interface StoredBlock {
  /** Rowid; used for the tree edges and as the final sort tie-breaker. */
  id: number;
  /** Block kind (`paragraph`, `heading`, `code`, `task`, `quote`, …). */
  block_type: string;
  /** Position among siblings (same value falls back to `id`). */
  sort: number;
  /** Block body: Markdown for a paragraph, plain text otherwise. */
  content: string;
  /** JSON object of block properties (`{}` when empty). */
  props?: string | null;
  /** Rowid of the parent block within the note; absent/null is top level. */
  parent_block_id?: number | null;
}

/** Why a block could not keep its place in the tree. */
export type BlockTreeIssueKind = 'missing_parent' | 'parent_cycle';

/**
 * One recorded degradation. A block with an issue is still rendered — as a
 * top-level block — so the caller loses no text.
 */
export interface BlockTreeIssue {
  kind: BlockTreeIssueKind;
  /** The block that was promoted to the top level. */
  blockId: number;
  /** The parent it named (missing, or the ancestor that closed a cycle). */
  parentId: number | null;
  /** Human-readable diagnostic. */
  message: string;
}

/** Markdown for the whole tree plus the degradations encountered. */
export interface BlockTreeMarkdown {
  markdown: string;
  issues: BlockTreeIssue[];
}

interface TreeNode {
  block: StoredBlock;
  children: TreeNode[];
}

/* -------------------------------------------------------------------------- */
/* Block kinds                                                                 */
/* -------------------------------------------------------------------------- */

const QUOTE_TYPES = new Set(['quote', 'blockquote']);
const TASK_TYPES = new Set(['task', 'task_item']);
const BULLET_TYPES = new Set(['bullet', 'list_item']);
const ORDERED_TYPES = new Set(['ordered', 'ordered_list']);
/** Container spellings that may carry the list marker themselves. */
const LIST_CONTAINER_TYPES = new Set(['bullet_list', 'ordered_list', 'task_list']);

function isOrdered(type: string): boolean {
  return ORDERED_TYPES.has(type);
}

function isListBlock(type: string): boolean {
  return (
    BULLET_TYPES.has(type) ||
    TASK_TYPES.has(type) ||
    isOrdered(type) ||
    LIST_CONTAINER_TYPES.has(type)
  );
}

/* -------------------------------------------------------------------------- */
/* Props                                                                       */
/* -------------------------------------------------------------------------- */

function propsObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // A corrupt props blob degrades to defaults instead of failing the open.
  }
  return {};
}

/* -------------------------------------------------------------------------- */
/* Tree construction                                                           */
/* -------------------------------------------------------------------------- */

/** Document order of siblings: `sort`, then `id` for a deterministic tie. */
function comparePosition(a: StoredBlock, b: StoredBlock): number {
  const aSort = Number.isFinite(a.sort) ? a.sort : 0;
  const bSort = Number.isFinite(b.sort) ? b.sort : 0;
  if (aSort !== bSort) return aSort - bSort;
  return a.id - b.id;
}

/**
 * Rebuild the tree and record degradations.
 *
 * The edges are collected before the nodes are attached, so a child that
 * precedes its parent in the input (or arrives out of `blocks_for_node` order)
 * still lands under it. Cycles are broken by dropping the edge that closes the
 * loop, which promotes that one block to the top level while its descendants
 * stay attached.
 */
function buildTree(blocks: readonly StoredBlock[]): {
  roots: TreeNode[];
  issues: BlockTreeIssue[];
} {
  const issues: BlockTreeIssue[] = [];

  // Duplicate rowids cannot describe two different blocks; keep the first.
  const seenIds = new Set<number>();
  const unique = blocks
    .filter((block) => {
      if (seenIds.has(block.id)) return false;
      seenIds.add(block.id);
      return true;
    })
    .sort(comparePosition);
  const byId = new Map(unique.map((block) => [block.id, block]));

  const parentOf = new Map<number, number>();
  for (const block of unique) {
    const parentId = block.parent_block_id;
    if (parentId == null) continue;
    if (!byId.has(parentId)) {
      issues.push({
        kind: 'missing_parent',
        blockId: block.id,
        parentId,
        message: `block ${block.id} references missing parent ${parentId}; promoted to top level`,
      });
      continue;
    }
    parentOf.set(block.id, parentId);
  }

  // Break parent chains that never reach a root. Walking in document order
  // makes the promoted node deterministic.
  for (const block of unique) {
    const visited = new Set<number>();
    let current = block.id;
    while (parentOf.has(current)) {
      if (visited.has(current)) {
        const parentId = parentOf.get(current) ?? null;
        parentOf.delete(current);
        issues.push({
          kind: 'parent_cycle',
          blockId: current,
          parentId,
          message: `block ${current} is part of a parent cycle; promoted to top level`,
        });
        break;
      }
      visited.add(current);
      current = parentOf.get(current)!;
    }
  }

  // Every node exists before any edge is followed, so attachment order is free.
  const nodes = new Map<number, TreeNode>();
  for (const block of unique) nodes.set(block.id, { block, children: [] });

  const roots: TreeNode[] = [];
  for (const block of unique) {
    const node = nodes.get(block.id)!;
    const parentId = parentOf.get(block.id);
    if (parentId === undefined) {
      roots.push(node);
    } else {
      nodes.get(parentId)!.children.push(node);
    }
  }

  return { roots, issues };
}

/* -------------------------------------------------------------------------- */
/* Rendering                                                                   */
/* -------------------------------------------------------------------------- */

/** Join non-empty parts with the conventional blank line between blocks. */
function joinParts(parts: readonly string[]): string {
  return parts.filter((part) => part.trim().length > 0).join('\n\n');
}

function indentLines(text: string, pad: string): string {
  return text
    .split('\n')
    .map((line) => (line.length === 0 ? line : pad + line))
    .join('\n');
}

/** Prefix every line, spelling a blank line as a bare `>` (not `> `). */
function prefixQuote(text: string): string {
  if (text.trim().length === 0) return '';
  return text
    .split('\n')
    .map((line) => (line.length === 0 ? '>' : `> ${line}`))
    .join('\n');
}

/**
 * A fence longer than any backtick run in the body, so code that itself
 * contains a fence stays intact.
 */
function codeFence(content: string): string {
  const runs = content.match(/`+/g) ?? [];
  let longest = 0;
  for (const run of runs) longest = Math.max(longest, run.length);
  return '`'.repeat(Math.max(3, longest + 1));
}

/** The Markdown spelling of a block's own content, without its children. */
function renderLeaf(block: StoredBlock): string {
  const content = block.content ?? '';
  const props = propsObject(block.props);
  switch (block.block_type) {
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(props.level) || 1));
      return `${'#'.repeat(level)} ${content}`;
    }
    case 'code': {
      const language =
        typeof props.language === 'string'
          ? props.language
          : typeof props.lang === 'string'
            ? props.lang
            : '';
      const fence = codeFence(content);
      // An info string may not contain a backtick (it would end the fence).
      return `${fence}${language.replace(/`/g, '')}\n${content}\n${fence}`;
    }
    case 'task':
    case 'task_item': {
      const checked = props.checked === true ? 'x' : ' ';
      return content
        .split('\n')
        .map((line) => `- [${checked}] ${line}`)
        .join('\n');
    }
    case 'bullet':
    case 'list_item':
    case 'bullet_list':
      return content
        .split('\n')
        .map((line) => `- ${line}`)
        .join('\n');
    case 'ordered':
    case 'ordered_list':
      return content
        .split('\n')
        .map((line, index) => `${index + 1}. ${line}`)
        .join('\n');
    // Tables are stored as their GFM source (the Markdown model treats them as
    // a raw block), so the content is already the serialized form.
    case 'table':
      return content;
    default:
      // paragraph, quote content, html_block, raw_block and unknown kinds.
      return content;
  }
}

/** Content-column indent for a list item's children. */
function listPad(type: string, content: string): string {
  if (isOrdered(type)) {
    // `1. ` is 3 columns; a tenth item widens the marker to 4.
    const items = Math.max(1, content.split('\n').length);
    return ' '.repeat(String(items).length + 2);
  }
  // `- ` and `- [ ] ` both put the content at column 2 (the task box is text).
  return '  ';
}

function renderChildren(node: TreeNode, pad: string): string {
  const text = joinParts(node.children.map(renderNode));
  return pad.length > 0 ? indentLines(text, pad) : text;
}

function renderNode(node: TreeNode): string {
  const type = node.block.block_type;

  if (QUOTE_TYPES.has(type)) {
    // The quote's own content and its children share the same `>` block.
    const inner = joinParts([node.block.content ?? '', renderChildren(node, '')]);
    return prefixQuote(inner);
  }

  if (LIST_CONTAINER_TYPES.has(type) && !node.block.content.trim()) {
    // A bare container contributes no marker; its item children already carry
    // their own (`- …`, `1. …`, `- [ ] …`).
    return renderChildren(node, '');
  }

  const own = renderLeaf(node.block);
  const pad = isListBlock(type) ? listPad(type, node.block.content ?? '') : '';
  return joinParts([own, renderChildren(node, pad)]);
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Rebuild the block tree and spell it as Markdown, also returning the
 * degradations so a caller can log or surface them.
 */
export function blocksToMarkdownWithIssues(
  blocks: readonly StoredBlock[],
): BlockTreeMarkdown {
  const { roots, issues } = buildTree(blocks);
  return { markdown: joinParts(roots.map(renderNode)), issues };
}

/**
 * Rebuild the block tree from `blocks` and return the note body as Markdown.
 *
 * A note saved through the editor is one paragraph holding the whole Markdown
 * body, so that path comes back byte-for-byte. A structured note is spelled
 * back into Markdown with its nesting intact. Parent problems never throw:
 * see {@link blocksToMarkdownWithIssues} for the recorded issues.
 */
export function blocksToMarkdown(blocks: readonly StoredBlock[]): string {
  return blocksToMarkdownWithIssues(blocks).markdown;
}
