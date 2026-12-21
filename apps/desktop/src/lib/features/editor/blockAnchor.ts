/**
 * Stable block anchors for `[[Note#^anchor]]` links.
 *
 * Headings are addressed by their text (`[[Note#Heading]]`); every other
 * top-level block gets a short anchor computed from its normalised text:
 *
 * - an explicit Obsidian-style `^id` marker at the end of the block wins;
 * - otherwise `b-<8 hex>` is an FNV-1a hash over the block type + whitespace
 *   normalised text, so copy and locate always agree on the same function;
 * - duplicate blocks in the same note get `-2`, `-3`, … suffixes in document
 *   order so each one stays individually addressable.
 *
 * Everything here is pure and works on a ProseMirror document; the editor
 * uses `blockAnchorAt` when copying a block link and `findBlockByAnchor` when
 * following `[[Note#^anchor]]`.
 */
import type { Node as PMNode } from 'prosemirror-model';

export const BLOCK_ANCHOR_PREFIX = 'b-';

/** Original (unnormalised) block text. */
export function blockAnchorText(node: PMNode): string {
  return node.textContent ?? '';
}

/** Collapse all whitespace runs and trim, keeping CJK and punctuation. */
export function normalizeBlockAnchorText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Deterministic 8-hex-char FNV-1a hash over Unicode code points. */
export function hashBlockAnchorText(text: string): string {
  let hash = 0x811c9dc5;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    hash ^= cp & 0xffff;
    hash = Math.imul(hash, 0x01000193);
    if (cp > 0xffff) {
      hash ^= cp >>> 16;
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Block kinds that may carry an explicit trailing `^id` marker. */
const EXPLICIT_ID_TYPES = new Set([
  'paragraph',
  'heading',
  'blockquote',
  'bullet_list',
  'ordered_list',
  'task_list',
  'callout',
  'details',
]);

/**
 * Explicit `^id` marker at the end of a block's plain text.
 *
 * The marker must be the last whitespace-separated token, either alone (`^id`)
 * or after whitespace (`text ^id`). Mirrors Rust `embed::extract_block`.
 */
export function explicitBlockIdFromText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  let tokenStart = 0;
  for (let index = trimmed.length - 1; index >= 0; index -= 1) {
    if (/\s/.test(trimmed[index])) {
      tokenStart = index + 1;
      break;
    }
  }
  const token = trimmed.slice(tokenStart);
  if (!token.startsWith('^') || token.length < 2) return null;
  const id = token.slice(1);
  if (/\s/.test(id)) return null;
  return id;
}

/** Explicit `^id` of a block node, when the block kind supports markers. */
export function explicitBlockId(node: PMNode | null | undefined): string | null {
  if (!node || !EXPLICIT_ID_TYPES.has(node.type.name)) return null;
  return explicitBlockIdFromText(blockAnchorText(node));
}

/**
 * Base anchor for one block (without duplicate suffixes):
 * explicit marker → `id`, else `b-<hash>`, else `null` for empty blocks.
 */
export function nodeBlockAnchor(node: PMNode | null | undefined): string | null {
  if (!node) return null;
  const explicit = explicitBlockId(node);
  if (explicit) return explicit;
  const normalized = normalizeBlockAnchorText(blockAnchorText(node));
  if (!normalized) return null;
  return `${BLOCK_ANCHOR_PREFIX}${hashBlockAnchorText(`${node.type.name}\u0001${normalized}`)}`;
}

export interface TopBlockAnchor {
  /** Top-level document position of the block. */
  pos: number;
  node: PMNode;
  /** Final anchor (with `-2`, `-3` disambiguation suffixes), or `null`. */
  anchor: string | null;
}

/** Anchors for every top-level block in document order. */
export function topLevelAnchors(doc: PMNode): TopBlockAnchor[] {
  const counts = new Map<string, number>();
  const out: TopBlockAnchor[] = [];
  doc.forEach((node, offset) => {
    const explicit = explicitBlockId(node);
    let anchor: string | null;
    if (explicit) {
      anchor = explicit;
    } else {
      const base = nodeBlockAnchor(node);
      if (!base) {
        anchor = null;
      } else {
        const seen = (counts.get(base) ?? 0) + 1;
        counts.set(base, seen);
        anchor = seen === 1 ? base : `${base}-${seen}`;
      }
    }
    out.push({ pos: offset, node, anchor });
  });
  return out;
}

/** Anchor of the top-level block containing `pos`, or `null`. */
export function blockAnchorAt(doc: PMNode, pos: number): string | null {
  for (const entry of topLevelAnchors(doc)) {
    if (pos >= entry.pos && pos < entry.pos + entry.node.nodeSize) {
      return entry.anchor;
    }
  }
  return null;
}

/** Locate the top-level block whose anchor matches `anchor`. */
export function findBlockByAnchor(doc: PMNode, anchor: string): TopBlockAnchor | null {
  const wanted = anchor.trim().replace(/^\^/, '');
  if (!wanted) return null;
  const blocks = topLevelAnchors(doc);
  // Explicit ids take part directly in the anchor list; scan in document order.
  for (const entry of blocks) {
    if (entry.anchor === wanted) return entry;
  }
  return null;
}
