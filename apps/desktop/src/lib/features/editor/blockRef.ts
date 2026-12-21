/**
 * Block reference / embed source builders for the block handle menu and the
 * heading copy-link button.
 *
 * A heading block produces `[[Title#Heading]]` / `![[Title#Heading]]`. Any
 * other block produces a block anchor link `[[Title#^anchor]]`: the explicit
 * `^id` marker when present, otherwise the stable hash anchor from
 * `blockAnchor.ts` (the same function the editor uses to locate the block).
 * `null` or empty blocks fall back to the note-level `[[Title]]`.
 */
import type { Node as PMNode } from 'prosemirror-model';
import { nodeBlockAnchor } from './blockAnchor';
import { sanitizeLinkTitle } from '../explorer/linkTitle';

/** Clean a note title or heading for use inside `[[…]]`. */
function cleanRefText(value: string): string {
  return sanitizeLinkTitle(value)
    .replace(/[|#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Sanitised heading text of a heading block, or `null` for other blocks. */
export function blockHeadingRef(node: PMNode | null | undefined): string | null {
  if (!node || node.type.name !== 'heading') return null;
  const text = cleanRefText(node.textContent ?? '');
  return text.length > 0 ? text : null;
}

function noteTitleRef(noteTitle: string): string {
  return cleanRefText(noteTitle) || '未命名';
}

/**
 * Markdown block link for the block: `[[Title#Heading]]` for headings,
 * `[[Title#^anchor]]` for other blocks (explicit `anchor` or hashed text), or
 * `[[Title]]` when the block is missing/empty.
 */
export function buildBlockLink(
  noteTitle: string,
  node: PMNode | null | undefined,
  anchor?: string | null,
): string {
  const title = noteTitleRef(noteTitle);
  const heading = blockHeadingRef(node);
  if (heading) return `[[${title}#${heading}]]`;
  if (!node) return `[[${title}]]`;
  const id = (anchor ?? '').trim().replace(/^\^/, '') || nodeBlockAnchor(node);
  return id ? `[[${title}#^${id}]]` : `[[${title}]]`;
}

/** Markdown embed for the block: `![[Title#Heading]]`, `![[Title#^anchor]]` or `![[Title]]`. */
export function buildBlockEmbed(
  noteTitle: string,
  node: PMNode | null | undefined,
  anchor?: string | null,
): string {
  return `!${buildBlockLink(noteTitle, node, anchor)}`;
}

function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  if (typeof document.execCommand !== 'function') return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-9999px';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

/** Copy text to the clipboard; resolves whether anything was written. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy execCommand path.
  }
  return legacyCopy(text);
}
