/**
 * External-link hit-testing helpers for the link hover card.
 *
 * Ordinary links are `link` marks (`<a>` in the rendered DOM). The hover card
 * only applies to browser-openable destinations (http / https / mailto);
 * vault-relative links, fragments and attachment card actions are ignored.
 * Wiki links stay plain text and keep their own note-preview hover card.
 */
import type { MarkType, Node as PMNode, ResolvedPos } from 'prosemirror-model';
import type { EditorState, Transaction } from 'prosemirror-state';

/** Return the browser-openable URL for a link mark's `href`, or `null`. */
export function externalUrl(href: string | null | undefined): string | null {
  const raw = (href ?? '').trim();
  if (raw.length === 0) return null;
  return /^(?:https?:\/\/|mailto:)/i.test(raw) ? raw : null;
}

/**
 * Normalize user input from the URL hover card's inline editor.
 *
 * Trims whitespace; keeps an explicit http/https/mailto URL as-is; rejects
 * other schemes (`ftp://`, `javascript:`, `data:`, `tel:`, `file:`, …) and
 * prepends `https://` when no scheme is given. A host followed by a numeric
 * port (`localhost:3000`, `example.com:8080/path`) is accepted as a scheme-less
 * input. Returns `null` when the result is not a real browser-openable
 * destination (empty, bare scheme, internal whitespace, unsupported scheme).
 */
export function normalizeEditedExternalUrl(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  // A URL cannot contain internal whitespace; reject rather than encoding it.
  if (/\s/.test(trimmed)) return null;
  let candidate: string;
  if (/^(?:https?:\/\/|mailto:)/i.test(trimmed)) {
    candidate = trimmed;
  } else {
    const schemeLike = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(trimmed);
    if (schemeLike) {
      const [, prefix, rest] = schemeLike;
      // Allow only a host + numeric port (`localhost:3000`, `example.com:8080`)
      // to pass the scheme check; every other `scheme:` input is rejected.
      const host = prefix.toLowerCase() === 'localhost' || prefix.includes('.');
      if (!host || !/^\d+(?:[/?#]|$)/.test(rest)) return null;
      candidate = 'https://' + trimmed;
    } else {
      candidate = 'https://' + trimmed;
    }
  }
  if (!/^(?:https?:\/\/\S|mailto:\S)/i.test(candidate)) return null;
  return externalUrl(candidate) !== null ? candidate : null;
}

export interface ExternalLinkHit {
  /** Browser-openable URL (trimmed original href). */
  url: string;
  /** Absolute document position of the first character of the link run. */
  from: number;
  /** Absolute document position just past the last character of the run. */
  to: number;
}

interface LinkRun {
  from: number;
  to: number;
  url: string;
}

/** Collect the external link runs inside one textblock starting at `start`. */
function linkRunsIn(parent: PMNode, start: number, linkType: MarkType): LinkRun[] {
  const runs: LinkRun[] = [];
  let run: LinkRun | null = null;
  parent.forEach((child, offset) => {
    let url: string | null = null;
    if (child.isText) {
      const mark = linkType.isInSet(child.marks);
      if (mark) url = externalUrl(String(mark.attrs.href ?? ''));
    }
    if (url !== null) {
      const childFrom = start + offset;
      const childTo = childFrom + child.nodeSize;
      if (run && run.url === url && run.to === childFrom) {
        run.to = childTo;
      } else {
        if (run) runs.push(run);
        run = { from: childFrom, to: childTo, url };
      }
    } else if (run) {
      runs.push(run);
      run = null;
    }
  });
  if (run) runs.push(run);
  return runs;
}

/** All external link runs in the document, in document order. */
export function externalLinkRuns(
  doc: PMNode,
  linkType: MarkType | null | undefined,
): ExternalLinkHit[] {
  if (!linkType) return [];
  const hits: ExternalLinkHit[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (node.type.spec.code) return false;
    for (const run of linkRunsIn(node, pos + 1, linkType)) hits.push(run);
    return false;
  });
  return hits;
}

/**
 * Return the external link run only when `[from, to)` is exactly one complete
 * current run (no partial overlap, no gap, no spanning adjacent links).
 */
export function externalLinkRunAtRange(
  state: EditorState,
  from: number,
  to: number,
): ExternalLinkHit | null {
  const doc = state.doc;
  const linkType = state.schema.marks.link;
  if (!linkType) return null;
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
  if (from < 0 || to > doc.content.size || from >= to) return null;
  let $from: ResolvedPos;
  let $to: ResolvedPos;
  try {
    $from = doc.resolve(from);
    $to = doc.resolve(to);
  } catch {
    return null;
  }
  if (!$from.sameParent($to)) return null;
  const parent = $from.parent;
  if (!parent.isTextblock || parent.type.spec.code) return null;
  const run = linkRunsIn(parent, $from.start(), linkType).find(
    (candidate) => candidate.from === from && candidate.to === to,
  );
  return run ? { ...run } : null;
}

/**
 * Rewrite the external link at `[from, to)` to point at `nextUrl`, preserving
 * the mark's other attrs (e.g. `title`) and every other mark on the text.
 *
 * Requires `[from, to)` to be exactly one complete current external link run
 * whose URL equals `previousUrl`. Returns `null` for invalid/out-of-range
 * ranges, an invalid destination, or when the range no longer matches that
 * link (e.g. the document changed and shifted the link under the hover card),
 * so a stale range can never split or rewrite part of a link.
 */
export function createExternalLinkHrefTransaction(
  state: EditorState,
  from: number,
  to: number,
  previousUrl: string,
  nextUrl: string,
): Transaction | null {
  const doc = state.doc;
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
  if (from < 0 || to > doc.content.size || from >= to) return null;
  if (externalUrl(nextUrl) === null) return null;
  const linkType = state.schema.marks.link;
  if (!linkType) return null;
  const run = externalLinkRunAtRange(state, from, to);
  if (!run || run.url !== previousUrl) return null;

  const tr = state.tr;
  let changed = false;
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isText) return;
    const mark = linkType.isInSet(node.marks);
    if (!mark) return;
    if (externalUrl(String(mark.attrs.href ?? '')) !== previousUrl) return;
    const start = Math.max(from, pos);
    const end = Math.min(to, pos + node.nodeSize);
    if (start >= end) return;
    const nextMark = linkType.create({ ...mark.attrs, href: nextUrl });
    tr.removeMark(start, end, mark);
    tr.addMark(start, end, nextMark);
    changed = true;
  });
  return changed ? tr : null;
}

/**
 * Find the external `link` mark covering (or touching) a document position.
 *
 * Adjacent text nodes sharing the same `href` (e.g. bold inside a link) are
 * merged into one run so the hover card can anchor to the whole link. A
 * position strictly inside a run wins over one on a run boundary, which keeps
 * adjacent links from stealing each other's hover.
 */
export function externalLinkAt(state: EditorState, pos: number): ExternalLinkHit | null {
  const doc = state.doc;
  const linkType = state.schema.marks.link;
  if (!linkType) return null;
  const clamped = Math.max(0, Math.min(pos, doc.content.size));
  const $pos = doc.resolve(clamped);
  const parent = $pos.parent;
  if (!parent.isTextblock || parent.type.spec.code) return null;

  const runs = linkRunsIn(parent, $pos.start(), linkType);
  let boundary: LinkRun | null = null;
  for (const candidate of runs) {
    if (clamped > candidate.from && clamped < candidate.to) return { ...candidate };
    if (clamped >= candidate.from && clamped <= candidate.to && boundary === null) {
      boundary = candidate;
    }
  }
  return boundary ? { ...boundary } : null;
}
