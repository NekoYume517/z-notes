/**
 * External-link hit-testing helpers for the link hover card.
 *
 * Ordinary links are `link` marks (`<a>` in the rendered DOM). The hover card
 * only applies to browser-openable destinations (http / https / mailto);
 * vault-relative links, fragments and attachment card actions are ignored.
 * Wiki links stay plain text and keep their own note-preview hover card.
 */
import type { EditorState } from 'prosemirror-state';

/** Return the browser-openable URL for a link mark's `href`, or `null`. */
export function externalUrl(href: string | null | undefined): string | null {
  const raw = (href ?? '').trim();
  if (raw.length === 0) return null;
  return /^(?:https?:\/\/|mailto:)/i.test(raw) ? raw : null;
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

  const start = $pos.start();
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

  let boundary: LinkRun | null = null;
  for (const candidate of runs) {
    if (clamped > candidate.from && clamped < candidate.to) return { ...candidate };
    if (clamped >= candidate.from && clamped <= candidate.to && boundary === null) {
      boundary = candidate;
    }
  }
  return boundary ? { ...boundary } : null;
}
