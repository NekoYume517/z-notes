/**
 * Document outline extraction (node N15).
 *
 * The outline is derived from the document itself — the `heading` nodes the
 * editor already holds — not from rendered DOM. That keeps it cheap and makes
 * the tree testable without a browser, and it means the outline and the source
 * view always describe the same document.
 *
 * * `pos` is the ProseMirror position *before* the heading node, exactly what
 *   `EditorView.nodeDOM(pos)` expects, so a click can scroll straight to it.
 * * `id` is stable for a document revision (`heading-<pos>`), which lets the
 *   panel highlight the active row without a second identity map.
 * * Nesting follows heading levels; a skipped level (h1 -> h3) nests directly
 *   under the last shallower heading instead of inventing an empty h2.
 *
 * Module boundary: pure and DOM-free; imported by the outline panel (lazily
 * loaded) and by tests. Never imported by the first-paint bundle.
 */
import type { Node as PMNode } from 'prosemirror-model';

/** One heading in document order. */
export interface OutlineHeading {
  id: string;
  /** 1–6. */
  level: number;
  /** Heading text, whitespace-collapsed; may be empty. */
  text: string;
  /** ProseMirror position before the heading node. */
  pos: number;
}

/** A heading with its nested sub-headings. */
export interface OutlineItem extends OutlineHeading {
  children: OutlineItem[];
}

/** One flattened row for rendering (depth 0 is a root). */
export interface OutlineRow {
  item: OutlineItem;
  depth: number;
}

/** Clamp any heading level into the 1–6 range the schema allows. */
export function clampHeadingLevel(level: number): number {
  if (!Number.isFinite(level)) return 1;
  return Math.min(6, Math.max(1, Math.trunc(level)));
}

function headingText(node: PMNode): string {
  return node.textContent.replace(/\s+/g, ' ').trim();
}

/** Collect every heading in document order. */
export function extractHeadings(doc: PMNode): OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return true;
    headings.push({
      id: `heading-${pos}`,
      level: clampHeadingLevel(Number(node.attrs.level)),
      text: headingText(node),
      pos,
    });
    return true;
  });
  return headings;
}

/**
 * Build the nested tree. Headings are processed in document order and a stack
 * of open ancestors decides each one's parent.
 */
export function buildOutlineTree(headings: readonly OutlineHeading[]): OutlineItem[] {
  const roots: OutlineItem[] = [];
  const stack: OutlineItem[] = [];

  for (const heading of headings) {
    const item: OutlineItem = { ...heading, children: [] };
    while (stack.length > 0 && stack[stack.length - 1].level >= item.level) {
      stack.pop();
    }
    if (stack.length === 0) roots.push(item);
    else stack[stack.length - 1].children.push(item);
    stack.push(item);
  }
  return roots;
}

/**
 * Flatten a tree into render rows, depth-first.
 *
 * `collapsed` lists heading ids whose children are hidden (the header/outline
 * collapse feature). The collapsed heading itself stays visible so it can be
 * expanded again; descendants are skipped.
 */
export function flattenOutline(
  items: readonly OutlineItem[],
  collapsed?: ReadonlySet<string>,
): OutlineRow[] {
  const rows: OutlineRow[] = [];
  const visit = (list: readonly OutlineItem[], depth: number): void => {
    for (const item of list) {
      rows.push({ item, depth });
      if (collapsed?.has(item.id)) continue;
      visit(item.children, depth + 1);
    }
  };
  visit(items, 0);
  return rows;
}

/** Whether `activeId` sits below `item` in the tree (not the item itself). */
export function outlineContainsId(item: OutlineItem, activeId: string | null): boolean {
  if (activeId === null) return false;
  return item.children.some(
    (child) => child.id === activeId || outlineContainsId(child, activeId),
  );
}

/** Extract + build in one step. */
export function outlineOf(doc: PMNode): OutlineItem[] {
  return buildOutlineTree(extractHeadings(doc));
}
