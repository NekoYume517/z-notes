/**
 * Block reference / embed source builders for the block handle menu.
 *
 * A heading block produces `[[Title#Heading]]` / `![[Title#Heading]]`; any
 * other block produces the note-level `[[Title]]` / `![[Title]]` (paragraph
 * anchors are not part of stored Markdown).
 */
import type { Node as PMNode } from 'prosemirror-model';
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

/** Markdown block link for the block: `[[Title#Heading]]` or `[[Title]]`. */
export function buildBlockLink(noteTitle: string, node: PMNode | null | undefined): string {
  const title = noteTitleRef(noteTitle);
  const heading = blockHeadingRef(node);
  return heading ? `[[${title}#${heading}]]` : `[[${title}]]`;
}

/** Markdown embed for the block: `![[Title#Heading]]` or `![[Title]]`. */
export function buildBlockEmbed(noteTitle: string, node: PMNode | null | undefined): string {
  return `!${buildBlockLink(noteTitle, node)}`;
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
