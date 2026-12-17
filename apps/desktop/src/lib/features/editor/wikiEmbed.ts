/**
 * Wiki embed (`![[…]]`) helpers shared by the Markdown bridges and the editor.
 *
 * The Markdown schema keeps `![[…]]` as ordinary text so note bytes stay
 * byte-exact; only the editor document splits text runs into `wiki_embed`
 * inline atoms, and converts them back to their raw Markdown spelling on the
 * way out.
 */
import type { Mark, Node as PMNode, Schema } from 'prosemirror-model';
import { findWikiLinks } from '../links/linkLogic';

/** Attachment details returned by `resolve_wiki_embed`. */
export interface WikiEmbedAttachment {
  href: string;
  filename: string;
  mime: string | null;
  size: number;
  attachment_kind: string;
}

/** Resolution payload for one embed target (mirrors `WikiEmbedDto`). */
export interface WikiEmbedResolution {
  /** `note` | `attachment` | `missing` (kept as string for forward compat). */
  kind: string;
  target: string;
  title: string;
  note_id: number | null;
  heading: string | null;
  block: string | null;
  excerpt: string;
  updated_at: string | null;
  attachment: WikiEmbedAttachment | null;
}

/** One `![[…]]` token inside a text run, with string offsets (raw includes `!`). */
export interface WikiEmbedTextToken {
  raw: string;
  target: string;
  heading: string | null;
  block: string | null;
  start: number;
  end: number;
}

/**
 * Find every `![[…]]` token in `text`.
 *
 * Escaped `\![[…]]` stays ordinary text; tokens with an empty target are
 * ignored so no dead atom is created.
 */
export function findWikiEmbedTokens(text: string): WikiEmbedTextToken[] {
  const out: WikiEmbedTextToken[] = [];
  for (const token of findWikiLinks(text)) {
    if (!token.embed || token.target.trim().length === 0) continue;
    const start = token.start - 1;
    if (start < 0 || text[start] !== '!') continue;
    if (start > 0 && text[start - 1] === '\\') continue;
    out.push({
      raw: text.slice(start, token.end),
      target: token.target,
      heading: token.heading,
      block: token.block,
      start,
      end: token.end,
    });
  }
  return out;
}

/** Split a text run into plain text and embed raw pieces. */
export type WikiEmbedSplitPart =
  | { kind: 'text'; text: string }
  | { kind: 'embed'; raw: string };

export function splitTextForWikiEmbeds(text: string): WikiEmbedSplitPart[] {
  const tokens = findWikiEmbedTokens(text);
  if (tokens.length === 0) return [{ kind: 'text', text }];
  const parts: WikiEmbedSplitPart[] = [];
  let cursor = 0;
  for (const token of tokens) {
    if (token.start > cursor) {
      parts.push({ kind: 'text', text: text.slice(cursor, token.start) });
    }
    parts.push({ kind: 'embed', raw: token.raw });
    cursor = token.end;
  }
  if (cursor < text.length) {
    parts.push({ kind: 'text', text: text.slice(cursor) });
  }
  return parts;
}

/**
 * Convert a text run into editor inline nodes: plain text plus `wiki_embed`
 * atoms for `![[…]]` tokens. Inline code stays literal text.
 */
export function editorNodesWithWikiEmbeds(
  schema: Schema,
  text: string,
  marks: readonly Mark[],
): PMNode[] {
  if (text.length === 0) return [];
  if (marks.some((mark) => mark.type.name === 'code')) {
    return [schema.text(text, marks)];
  }
  const embedType = schema.nodes.wiki_embed;
  if (!embedType) return [schema.text(text, marks)];
  const parts = splitTextForWikiEmbeds(text);
  if (parts.length === 1 && parts[0].kind === 'text') {
    return [schema.text(text, marks)];
  }
  const out: PMNode[] = [];
  for (const part of parts) {
    if (part.kind === 'text') {
      if (part.text.length > 0) out.push(schema.text(part.text, marks));
    } else {
      out.push(embedType.create({ raw: part.raw }, null, marks));
    }
  }
  return out;
}
